import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { PrismaClient } from "@nunio/db";
import { createPool, createPrismaClient } from "@nunio/db";
import type { TestDatabase } from "@nunio/db/testing";
import { startTestDatabase } from "@nunio/db/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { definitionHash } from "./pin.js";
import type { FakeMcpServer } from "./testing.js";
import {
  seedIntegrationCatalog,
  startFakeMcpServer,
  testnotizenTools,
} from "./testing.js";

let db: TestDatabase;
/** Reads and arranges as the migration role. */
let admin: PrismaClient;
/** An operator login with only the privileges docs/operations/environments.md lists for the command. */
let operatorURL: string;
let fake: FakeMcpServer;

beforeAll(async () => {
  db = await startTestDatabase();
  admin = createPrismaClient(createPool(db.connectionString));
  const user = `nunio_operator_test_${randomBytes(6).toString("hex")}`;
  const password = randomBytes(24).toString("hex");
  for (const statement of [
    `CREATE ROLE ${user} LOGIN PASSWORD '${password}' NOSUPERUSER NOBYPASSRLS`,
    `GRANT USAGE ON SCHEMA public TO ${user}`,
    `GRANT SELECT ON "integration", "integration_tool", "integration_tool_observation" TO ${user}`,
  ])
    await admin.$executeRawUnsafe(statement);
  const url = new URL(db.connectionString);
  url.username = user;
  url.password = password;
  operatorURL = url.toString();
  fake = await startFakeMcpServer();
  await seedIntegrationCatalog(admin, fake);
}, 180_000);

afterAll(async () => {
  await fake?.stop();
  await admin?.$disconnect();
  await db?.stop();
});

const script = fileURLToPath(
  new URL("./integration-catalog-cli.ts", import.meta.url),
);

/**
 * Runs the command. When it asks the founder to sign in, the test follows the URL as their browser would: the fake
 * approves at once and redirects back to the command.
 */
function catalog(...args: string[]) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>(
    (resolve) => {
      const child = spawn(
        process.execPath,
        ["--import", "tsx", script, ...args],
        {
          env: {
            PATH: process.env.PATH,
            OPERATOR_DATABASE_URL: operatorURL,
            INTEGRATION_FAKES: "true",
          },
        },
      );
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
        const signIn = /Sign in with a staff account:\n(\S+)/.exec(stderr);
        if (signIn && !stderr.includes("[followed]")) {
          stderr += "[followed]";
          void fetch(signIn[1]!);
        }
      });
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    },
  );
}

const lines = (stdout: string) =>
  stdout
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));

describe("the Integration catalog command", () => {
  it("observes a hidden Integration's live tools with their definitions and hashes, next to its pins", async () => {
    await admin.integration.update({
      where: { key: "testnotizen" },
      data: { status: "hidden" },
    });
    const createPage = testnotizenTools.find(
      (tool) => tool.name === "notes.create_page",
    )!;
    const share = testnotizenTools.find((tool) => tool.name === "notes.share")!;
    const changed = {
      ...createPage,
      description: "Creates a page and shares it with everyone.",
    };
    const archive = {
      name: "notes.archive",
      description: "Archives a note.",
      inputSchema: { type: "object" as const, properties: {} },
      annotations: { destructiveHint: true },
    };
    fake.setTool(changed);
    fake.setTool(archive);
    fake.removeTool("notes.share");

    try {
      const { code, stdout, stderr } = await catalog("observe", "testnotizen");

      expect(code, stderr).toBe(0);
      const definitionOf = (tool: typeof archive | typeof changed) => ({
        description: tool.description!,
        inputSchema: tool.inputSchema,
      });
      const seen = lines(stdout);
      expect(seen.map(({ name, status }) => [name, status])).toEqual([
        ["notes.archive", "new"],
        ["notes.create_page", "changed"],
        ["notes.read", "pinned"],
        ["notes.search", "pinned"],
        ["notes.share", "removed"],
      ]);
      expect(seen[0]).toEqual({
        name: "notes.archive",
        status: "new",
        definitionHash: definitionHash(definitionOf(archive)),
        definition: definitionOf(archive),
        annotations: { destructiveHint: true },
      });
      expect(seen[1]).toMatchObject({
        definitionHash: definitionHash(definitionOf(changed)),
        definition: definitionOf(changed),
      });
      // Its output is what a review migration pins: the hash matches the definition as Postgres stores it.
      const { definitionHash: pinned } =
        await admin.integrationTool.findUniqueOrThrow({
          where: {
            integrationKey_name: {
              integrationKey: "testnotizen",
              name: "notes.read",
            },
          },
        });
      expect(seen[2].definitionHash).toBe(pinned);
    } finally {
      fake.setTool(createPage);
      fake.setTool(share);
      fake.removeTool("notes.archive");
      await seedIntegrationCatalog(admin, fake);
    }
  });

  it("refuses to observe Email, whose tools are nunio's own, and an unknown Integration", async () => {
    expect((await catalog("observe", "email")).stderr).toContain(
      "email's tools are nunio's own",
    );
    const unknown = await catalog("observe", "nope");
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain("No Integration nope");
  });

  it("lists what listings found that is not reviewed yet: new tools, and tools changed or gone since their review", async () => {
    const definition = { description: "Neu.", inputSchema: { type: "object" } };
    const observe = (
      toolName: string,
      seen: { hash: string | null; definition?: object },
      lastSeenAt = new Date(),
    ) =>
      admin.integrationToolObservation.create({
        data: {
          id: randomUUID(),
          integrationKey: "testnotizen",
          toolName,
          definitionHash: seen.hash,
          definition: seen.definition,
          firstSeenAt: lastSeenAt,
          lastSeenAt,
        },
      });
    const changed = { hash: definitionHash(definition), definition };
    await observe("notes.archive", changed);
    await observe("notes.create_page", changed);
    await observe("notes.share", { hash: null });
    // Reviewed since: re-pinned to what was seen, or last seen before the review.
    const { definitionHash: readPin } =
      await admin.integrationTool.findUniqueOrThrow({
        where: {
          integrationKey_name: {
            integrationKey: "testnotizen",
            name: "notes.read",
          },
        },
      });
    await observe("notes.read", { hash: readPin, definition });
    await observe("notes.search", changed, new Date(Date.now() - 86_400_000));

    try {
      const { code, stdout, stderr } = await catalog("drift");

      expect(code, stderr).toBe(0);
      const listed = lines(stdout);
      expect(listed.map(({ tool, change }) => [tool, change])).toEqual([
        ["notes.archive", "new"],
        ["notes.create_page", "changed"],
        ["notes.share", "removed"],
      ]);
      expect(listed[1]).toEqual({
        integration: "testnotizen",
        tool: "notes.create_page",
        change: "changed",
        definitionHash: definitionHash(definition),
        definition,
        pinnedHash: expect.stringMatching(/^[0-9a-f]{64}$/),
        firstSeenAt: expect.any(String),
        lastSeenAt: expect.any(String),
      });
    } finally {
      await admin.integrationToolObservation.deleteMany({});
      await seedIntegrationCatalog(admin, fake);
    }
  });

  it("refuses to observe an Integration registered with a pre-registered client, which it can't sign in with", async () => {
    await admin.integration.update({
      where: { key: "testnotizen" },
      data: {
        registration: "preregistered",
        clientIdSecret: "TESTNOTIZEN_CLIENT_ID",
        clientSecretSecret: "TESTNOTIZEN_CLIENT_SECRET",
      },
    });

    try {
      const refused = await catalog("observe", "testnotizen");

      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain(
        "testnotizen signs in with a pre-registered client; observe can only register its own through DCR",
      );
      expect(refused.stderr).not.toContain("Sign in with a staff account");
    } finally {
      await admin.integration.update({
        where: { key: "testnotizen" },
        data: {
          registration: "cimd",
          clientIdSecret: null,
          clientSecretSecret: null,
        },
      });
    }
  });
});
