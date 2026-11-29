import { randomBytes, randomUUID } from "node:crypto";
import type { PrismaClient } from "@nunio/db";
import { createPool, createPrismaClient } from "@nunio/db";
import type { TestDatabase } from "@nunio/db/testing";
import { startTestDatabase } from "@nunio/db/testing";
import { principal, withOwner } from "@nunio/delegation";
import { createConnectionCredentialKeys, createSourceKeys } from "@nunio/keys";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { OAuthCredential } from "./access.js";
import {
  connectionAccess,
  NeedsReconnection,
  setConnected,
  Unavailable,
} from "./access.js";
import { tokensFrom } from "./testing/access-token.js";
import type { FakeMcpServer } from "./testing.js";
import { seedIntegrationCatalog, startFakeMcpServer } from "./testing.js";

let db: TestDatabase;
let admin: PrismaClient;
let runtime: PrismaClient;
let fake: FakeMcpServer;
const keys = createSourceKeys({
  activeVersion: "v1",
  masters: { v1: randomBytes(32) },
});
const credentials = createConnectionCredentialKeys({
  activeVersion: "v1",
  masters: { v1: randomBytes(32) },
});

beforeAll(async () => {
  fake = await startFakeMcpServer();
  db = await startTestDatabase();
  admin = createPrismaClient(createPool(db.connectionString));
  runtime = createPrismaClient(createPool(db.runtimeConnectionString));
  await seedIntegrationCatalog(admin, fake);
}, 180_000);

afterAll(async () => {
  await runtime?.$disconnect();
  await admin?.$disconnect();
  await db?.stop();
  await fake?.stop();
});

/**
 * A student's Testnotizen Connection holding fresh tokens from the fake, its access token stored as `expiresAt`: a
 * public client, or a confidential one with the methods the token endpoint advertised at connect.
 */
async function connection(
  expiresAt: string | null,
  {
    confidential = false,
    authMethods,
  }: { confidential?: boolean; authMethods?: string[] } = {},
) {
  const studentId = randomUUID(),
    connectionId = randomUUID();
  await admin.user.create({
    data: {
      id: studentId,
      name: "Student",
      email: `${studentId}@example.com`,
      emailVerified: true,
    },
  });
  const tokens = await tokensFrom(fake, { confidential });
  const credential: OAuthCredential = {
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    expiresAt,
    scopes: ["notes"],
    server: {
      issuer: fake.url,
      authorizationServerUrl: fake.url,
      tokenEndpoint: `${fake.url}/token`,
    },
    client: {
      client_id: tokens.clientId,
      ...(tokens.clientSecret && {
        client_secret: tokens.clientSecret,
        token_endpoint_auth_method: "client_secret_basic",
      }),
    },
    ...(authMethods && { tokenEndpointAuthMethods: authMethods }),
    resource: fake.mcpUrl,
  };
  const sealed = credentials.seal(connectionId, JSON.stringify(credential));
  const { wrapped } = keys.generateConnectionKey(connectionId);
  await admin.connection.create({
    data: {
      id: connectionId,
      studentId,
      integrationKey: "testnotizen",
      accountLabel: "Testnotizen",
      keyVersion: wrapped.version,
      keyCiphertext: wrapped.ciphertext,
      credential: {
        create: { keyVersion: sealed.version, ciphertext: sealed.ciphertext },
      },
    },
  });
  const p = principal.fromSession({ studentId });
  return {
    connectionId,
    studentId,
    credential,
    p,
    /** A fresh access, as a Chat turn in the API or a Run step in the worker opens one. */
    access: () =>
      connectionAccess(
        { db: runtime, credentials, fakes: true },
        p,
        connectionId,
      ),
    async stored() {
      const row = await admin.connection.findUniqueOrThrow({
        where: { id: connectionId },
        include: { credential: true },
      });
      return {
        row,
        credential: JSON.parse(
          credentials.open(connectionId, {
            version: row.credential!.keyVersion,
            ciphertext: row.credential!.ciphertext,
          }),
        ) as OAuthCredential,
      };
    },
  };
}

const refreshes = () =>
  fake.tokenRequests.filter((r) => r.grantType === "refresh_token").length;
const past = () => new Date(Date.now() - 1000).toISOString();
const later = () => new Date(Date.now() + 3600_000).toISOString();

describe("a Connection's access to its MCP server", () => {
  it("hands out the stored token while its expiry hasn't passed", async () => {
    const c = await connection(later());
    const before = refreshes();

    const server = await c.access().server();

    expect(server).toEqual({
      mcpUrl: fake.mcpUrl,
      transport: "http",
      accessToken: c.credential.accessToken,
    });
    expect(refreshes()).toBe(before);
  });

  it("refreshes an expired token before handing it out, once for calls at the same time", async () => {
    const c = await connection(past());
    const before = refreshes();

    const servers = await Promise.all(
      Array.from({ length: 5 }, () => c.access().server()),
    );

    expect(refreshes() - before).toBe(1);
    const { credential } = await c.stored();
    expect(credential.accessToken).not.toBe(c.credential.accessToken);
    expect(credential.refreshToken).not.toBe(c.credential.refreshToken);
    expect(Date.parse(credential.expiresAt!)).toBeGreaterThan(Date.now());
    for (const server of servers)
      expect(server.accessToken).toBe(credential.accessToken);
    expect(fake.tokenRequests.at(-1)).toEqual({
      grantType: "refresh_token",
      clientId: c.credential.client.client_id,
      authMethod: "none",
      resource: fake.mcpUrl,
    });
  });

  it("refreshes once after concurrent 401s, the API's and the worker's, and the later one takes its token", async () => {
    const c = await connection(later());
    const stale = await c.access().server();
    const before = refreshes();

    const [api, worker] = await Promise.all([
      c.access().refreshed(stale),
      c.access().refreshed(stale),
    ]);

    expect(refreshes() - before).toBe(1);
    expect(api.accessToken).not.toBe(stale.accessToken);
    expect(worker.accessToken).toBe(api.accessToken);
    expect((await c.stored()).credential.accessToken).toBe(api.accessToken);
  });

  it("sets Needs reconnection when the refresh token is refused (invalid_grant), keeping the tokens", async () => {
    const c = await connection(past());
    fake.invalidateRefreshTokens();

    await expect(c.access().server()).rejects.toThrow(NeedsReconnection);

    const { row, credential } = await c.stored();
    expect(row).toMatchObject({
      state: "needs_reconnection",
      stateCause: "invalid_grant",
    });
    expect(row.stateSince.getTime()).toBeGreaterThan(Date.now() - 60_000);
    expect(credential).toEqual(c.credential);
    // Nothing is retried: the Connection is no longer handed out.
    await expect(c.access().server()).rejects.toThrow();
  });

  it("sets Needs reconnection with the cause the service gave, keeping the first cause, and raises one Intervention", async () => {
    const c = await connection(later());

    const server = await c.access().server();
    await c.access().refused("insufficient_scope", server);
    await c.access().refused("unauthorized", server);

    expect((await c.stored()).row).toMatchObject({
      state: "needs_reconnection",
      stateCause: "insufficient_scope",
    });
    expect(
      await admin.intervention.findMany({
        where: { studentId: c.studentId },
        select: { kind: true, dedupeKey: true, causeEndedAt: true },
      }),
    ).toEqual([
      {
        kind: "reconnect",
        dedupeKey: `reconnect:${c.connectionId}`,
        causeEndedAt: null,
      },
    ]);
  });
});

/** Reconnects the Connection as Reconnect does: new credentials, and the account id the sign-in named. */
function reconnect(
  c: Awaited<ReturnType<typeof connection>>,
  accountId: string | null = null,
) {
  const sealed = credentials.seal(
    c.connectionId,
    JSON.stringify({ ...c.credential, accessToken: `new-${randomUUID()}` }),
  );
  return withOwner(runtime, c.p, (tx) =>
    setConnected(tx, {
      connectionId: c.connectionId,
      integrationKey: "testnotizen",
      sealed,
      data: { accountId },
    }),
  );
}

/** Holds the Connection's credential row lock, as a refresh under way does, until `release` is called. */
async function holdLock(connectionId: string) {
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let locked!: () => void;
  const isLocked = new Promise<void>((resolve) => {
    locked = resolve;
  });
  const held = admin.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM "connection_credential" WHERE "connectionId" = ${connectionId} FOR UPDATE`;
      locked();
      await released;
      return tx;
    },
    { timeout: 60_000 },
  );
  await isLocked;
  return { held, release };
}

describe("refreshing under a slow vendor", () => {
  it("fails just the call, without calling the vendor, when the lock can't be had in time, so no rotated token is lost", async () => {
    const c = await connection(later());
    const stale = await c.access().server();
    const { held, release } = await holdLock(c.connectionId);
    // A refresh ahead of it that takes longer than a call may wait.
    const slow = setTimeout(release, 15_000);
    const before = refreshes();

    const error = await c
      .access()
      .refreshed(stale)
      .catch((e: unknown) => e);
    clearTimeout(slow);
    release();
    await held;

    expect(error).toBeInstanceOf(Unavailable);
    expect(error).not.toBeInstanceOf(NeedsReconnection);

    expect(refreshes()).toBe(before);
    expect((await c.stored()).row.state).toBe("connected");
  }, 60_000);
});

describe("Reconnect beside a refresh", () => {
  it("takes the credential lock before the Connection's, so a refresh setting Needs reconnection meanwhile can't deadlock it", async () => {
    const c = await connection(later());
    await admin.connection.update({
      where: { id: c.connectionId },
      data: { state: "needs_reconnection", stateCause: "invalid_grant" },
    });
    // A refresh holds the credential lock, as when its refresh token was just refused.
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const refresh = admin.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM "connection_credential" WHERE "connectionId" = ${c.connectionId} FOR UPDATE`;
        locked();
        await released;
        // Then it updates the Connection, as setting Needs reconnection does.
        await tx.connection.updateMany({
          where: { id: c.connectionId },
          data: { stateSince: new Date() },
        });
      },
      { timeout: 60_000 },
    );
    await isLocked;

    const reconnecting = reconnect(c);
    // Let the Reconnect reach the lock it waits for.
    await new Promise((resolve) => setTimeout(resolve, 300));
    release();

    await refresh;
    expect(await reconnecting).toBe("connected");
    expect((await c.stored()).row.state).toBe("connected");
  }, 60_000);

  it("refuses a second Reconnect to another account once the first recorded its id", async () => {
    const c = await connection(later());

    expect(await reconnect(c, "workspace-a")).toBe("connected");
    expect(await reconnect(c, "workspace-b")).toBe("account_mismatch");
    expect(await reconnect(c, "workspace-a")).toBe("connected");

    expect((await c.stored()).row.accountId).toBe("workspace-a");
  });
});

describe("a refusal from credentials a Reconnect has replaced", () => {
  it("leaves the reconnected Connection Connected", async () => {
    const c = await connection(later());
    const stale = await c.access().server();
    expect(await reconnect(c)).toBe("connected");

    await c.access().refused("insufficient_scope", stale);

    expect((await c.stored()).row).toMatchObject({
      state: "connected",
      stateCause: null,
    });
    // The current credentials' refusal still counts.
    const current = await c.access().server();
    await c.access().refused("insufficient_scope", current);
    expect((await c.stored()).row.state).toBe("needs_reconnection");
  });
});

describe("authenticating a refresh as the code exchange did", () => {
  it.each([
    {
      advertised: ["client_secret_post"],
      sent: "client_secret_post",
    },
    {
      advertised: ["client_secret_basic", "client_secret_post"],
      sent: "client_secret_basic",
    },
    // Without the endpoint's methods, the SDK sends a secret in the body.
    { advertised: [], sent: "client_secret_post" },
  ])(
    "sends the secret by $sent when the token endpoint advertised $advertised",
    async ({ advertised, sent }) => {
      const c = await connection(past(), {
        confidential: true,
        authMethods: advertised,
      });

      await c.access().server();

      expect(fake.tokenRequests.at(-1)).toMatchObject({
        grantType: "refresh_token",
        clientId: c.credential.client.client_id,
        authMethod: sent,
      });
      expect((await c.stored()).row.state).toBe("connected");
    },
  );
});
