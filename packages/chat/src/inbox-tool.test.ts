import { randomBytes } from "node:crypto";
import type { PrismaClient } from "@nunio/db";
import type { Principal } from "@nunio/delegation";
import { createSourceKeys } from "@nunio/keys";
import { createDerivedText } from "@nunio/knowledge";
import { noticeTextId } from "@nunio/outreach";
import { describe, expect, it } from "vitest";
import { inboxTool } from "./inbox-tool.js";
import { createTurn } from "./turn.js";

const keys = createSourceKeys({
  activeVersion: "test",
  masters: { test: randomBytes(32) },
});
const p = { kind: "student", studentId: "student-1" } as Principal;

/** A database holding one unread Notice an Agent wrote after reading the Connection `connectionId`. */
async function withNotice(connectionId: string) {
  const { wrapped } = keys.generateConnectionKey(connectionId);
  const none = { findMany: async () => [] };
  const tx = {
    $executeRaw: async () => 0,
    connection: {
      findMany: async () => [
        {
          id: connectionId,
          keyVersion: wrapped.version,
          keyCiphertext: wrapped.ciphertext,
        },
      ],
    },
    source: none,
    intervention: none,
    approval: none,
    artifact: none,
    action: none,
    task: none,
    notice: { findMany: async () => [] as unknown[] },
  };
  const sealed = await createDerivedText(keys).seal(
    tx as never,
    noticeTextId("run-1"),
    [],
    "Prof. Lenz hat die Sprechstunde verschoben.",
    [connectionId],
  );
  tx.notice.findMany = async () => [
    {
      id: "notice-1",
      runId: "run-1",
      agent: { name: "Mail-Agent" },
      createdAt: new Date("2026-11-30T08:00:00Z"),
      derivedFrom: [],
      derivedFromConnections: [connectionId],
      textContent: sealed!.content,
      textKey: sealed!.contentKey,
    },
  ];
  return {
    $transaction: (fn: (t: typeof tx) => unknown) => fn(tx),
  } as unknown as PrismaClient;
}

describe("the Inbox tool", () => {
  it("counts a Notice's Connections as read, as reading them would", async () => {
    const turn = createTurn();
    const read = inboxTool(turn, {
      db: await withNotice("connection-mail"),
      keys,
      facts: { review: async () => ({ courses: [] }) as never },
      artifacts: { list: async () => [] },
      p,
      timeZone: "Europe/Berlin",
      clock: { now: () => new Date("2026-11-30T09:00:00Z") },
    });

    const output = await read.execute!({}, {
      toolCallId: "call-1",
      messages: [],
    } as never);

    expect(output).toMatchObject({ notices: 1 });
    expect(turn.modelOutput({ toolCallId: "call-1" }).value).toContain(
      "Prof. Lenz hat die Sprechstunde verschoben.",
    );
    expect([...turn.connectionsRead]).toEqual(["connection-mail"]);
    expect([...turn.connections]).toEqual(["connection-mail"]);
  });
});
