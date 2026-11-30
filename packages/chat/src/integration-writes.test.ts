import type { ActionOutcome, Principal } from "@nunio/delegation";
import { describe, expect, it } from "vitest";
import type { WritableTool } from "./integration-writes.js";
import { integrationWriteTools } from "./integration-writes.js";
import type { Proposal } from "./proposals.js";
import { createTurn } from "./turn.js";
import { turnStops } from "./turn-stops.js";

const createPage: WritableTool = {
  connectionId: "connection-1",
  integration: {
    key: "testnotizen",
    name: "Testnotizen",
    logo: "/integrations/testnotizen.svg",
  },
  name: "notes.create_page",
  label: "Seite anlegen",
  headlineArgument: "title",
  definition: {
    description: "Creates a new page in the workspace.",
    inputSchema: { type: "object" },
  },
  definitionHash: "pin-1",
};

const p = { kind: "student", studentId: "student-1" } as Principal;
/** A turn with a step under way, as a write tool is called in one. */
function stepping(writesUntil?: AbortSignal) {
  const stops = turnStops(undefined, { stepMs: 60_000, writesUntil });
  stops.step();
  return stops;
}

/** The gate, answering `outcome` for a write its Grant covers and null for any other; with the keys it was offered. */
function gate(outcome: ActionOutcome | null, stops = stepping()) {
  const offered: string[] = [];
  const read: (readonly string[] | undefined)[] = [];
  return {
    offered,
    read,
    granted: {
      p,
      delegation: {
        performGranted: async (
          _: Principal,
          {
            key,
            connectionsRead,
          }: { key: string; connectionsRead?: readonly string[] },
        ) => {
          offered.push(key);
          read.push(connectionsRead);
          return outcome;
        },
      },
      keyFor: (toolCallId: string) => `chat-1:answer-1:${toolCallId}`,
      stops,
    },
  };
}
const execution = { toolCallId: "call-1", messages: [] } as never;

describe("the write tools of a Chat's Connections", () => {
  it("holds a write no Grant covers as an integration.call under the pin the model was shown, keyed as offered", async () => {
    const turn = createTurn();
    const proposals = new Map<string, Proposal>();
    const { offered, granted } = gate(null);
    const { tools, toolApproval, dispatched } = integrationWriteTools(
      turn,
      proposals,
      [createPage],
      {},
      granted,
    );

    expect(tools.testnotizen__notes_create_page?.description).toContain(
      "calls it once they approve, or at once if they always allow it",
    );
    const status = await toolApproval.testnotizen__notes_create_page!(
      { title: "Woche 3", content: "Eigenwerte" },
      { toolCallId: "call-1" },
    );

    expect(status).toEqual({ type: "user-approval" });
    expect(offered).toEqual(["chat-1:answer-1:call-1"]);
    // Nothing went out, so a step that failed after it may still run again.
    expect(dispatched()).toBe(0);
    expect(proposals.get("call-1")).toEqual({
      kind: "integration.call",
      args: {
        integrationKey: "testnotizen",
        connectionId: "connection-1",
        toolName: "notes.create_page",
        pinHash: "pin-1",
        arguments: { title: "Woche 3", content: "Eigenwerte" },
      },
      shown: {
        integration: createPage.integration,
        tool: {
          name: "notes.create_page",
          label: "Seite anlegen",
          headlineArgument: "title",
        },
      },
      notes: [],
      connectionsRead: [],
    });
    // The answer holds what would be written, so it is sealed under the Connection's key.
    expect([...turn.connections]).toEqual(["connection-1"]);
  });

  it("performs a write its Grant covers at once, and tells the model how it went with the service's answer", async () => {
    const turn = createTurn();
    const proposals = new Map<string, Proposal>();
    const { granted } = gate({
      status: "done",
      actionId: "action-1",
      effect: null,
      result: "<<<BEGIN untrusted f>>>\nAngelegt.\n<<<END untrusted f>>>",
    });
    const { tools, toolApproval, dispatched } = integrationWriteTools(
      turn,
      proposals,
      [createPage],
      {},
      granted,
    );

    const status = await toolApproval.testnotizen__notes_create_page!(
      { title: "Woche 3" },
      { toolCallId: "call-1" },
    );

    expect(status).toBeUndefined();
    expect(proposals.size).toBe(0);
    expect(dispatched()).toBe(1);
    expect(
      await tools.testnotizen__notes_create_page!.execute!(
        { title: "Woche 3" },
        execution,
      ),
    ).toEqual({
      integration: createPage.integration,
      tool: {
        name: "notes.create_page",
        label: "Seite anlegen",
        headlineArgument: "title",
      },
      granted: true,
      outcome: "done",
    });
    const told = turn.modelOutput({ toolCallId: "call-1" }).value;
    expect(told).toContain('"Seite anlegen" in Testnotizen without asking');
    expect(told).toContain("Angelegt.");
    expect([...turn.connections]).toEqual(["connection-1"]);
  });

  it("offers a write with every Connection the Chat read so far, and asks it later with the same ones", async () => {
    const turn = createTurn();
    turn.connectionsRead.add("connection-mail");
    const proposals = new Map<string, Proposal>();
    const { read, granted } = gate(null);
    const { toolApproval } = integrationWriteTools(
      turn,
      proposals,
      [createPage],
      {},
      granted,
    );

    await toolApproval.testnotizen__notes_create_page!(
      { title: "Woche 3" },
      { toolCallId: "call-1" },
    );
    // A read later in the turn didn't come before this write.
    turn.connectionsRead.add("connection-later");

    expect(read).toEqual([["connection-mail"]]);
    expect(proposals.get("call-1")).toMatchObject({
      connectionsRead: ["connection-mail"],
    });
    // Writing reads nothing: it never taints the Chat's other Connections.
    expect([...turn.connectionsRead]).toEqual([
      "connection-mail",
      "connection-later",
    ]);
  });

  it("names a write apart from a read tool whose name sanitises alike", () => {
    const { tools } = integrationWriteTools(
      createTurn(),
      new Map(),
      [createPage],
      { testnotizen__notes_create_page: {} },
      gate(null).granted,
    );

    expect(Object.keys(tools)).toEqual([
      expect.stringMatching(/^testnotizen__notes_create_page_[0-9a-f]{8}$/),
    ]);
  });

  it("shows a write refused after an Unconfirmed one as not sent, never as taken on its Grant", async () => {
    const turn = createTurn();
    const { granted } = gate({
      status: "refused",
      actionId: "action-2",
      reason: "unconfirmed",
    });
    const { tools, toolApproval, performed } = integrationWriteTools(
      turn,
      new Map(),
      [createPage],
      {},
      granted,
    );

    await toolApproval.testnotizen__notes_create_page!(
      { title: "Woche 3" },
      { toolCallId: "call-1" },
    );

    expect(
      await tools.testnotizen__notes_create_page!.execute!(
        { title: "Woche 3" },
        execution,
      ),
    ).toMatchObject({ granted: false, outcome: "refused" });
    expect(performed()).toEqual([
      expect.objectContaining({
        type: "tool-integrationWrite",
        input: { title: "Woche 3" },
        output: expect.objectContaining({ granted: false }),
      }),
    ]);
    expect(turn.modelOutput({ toolCallId: "call-1" }).value).toContain(
      "an earlier write in this answer could not be confirmed",
    );
  });

  it("sends nothing once the turn has no time left for writes, and tells the model so", async () => {
    const turn = createTurn();
    const writesUntil = new AbortController();
    writesUntil.abort();
    const { offered, granted } = gate(
      { status: "done", actionId: "action-1", effect: null },
      stepping(writesUntil.signal),
    );
    const { tools, toolApproval, dispatched } = integrationWriteTools(
      turn,
      new Map(),
      [createPage],
      {},
      granted,
    );

    const status = await toolApproval.testnotizen__notes_create_page!(
      { title: "Woche 3" },
      { toolCallId: "call-1" },
    );

    expect(status).toBeUndefined();
    expect(offered).toEqual([]);
    expect(dispatched()).toBe(0);
    expect(
      await tools.testnotizen__notes_create_page!.execute!(
        { title: "Woche 3" },
        execution,
      ),
    ).toMatchObject({ granted: false, outcome: "refused" });
    expect(turn.modelOutput({ toolCallId: "call-1" }).value).toContain(
      "no time left for writes",
    );
  });
});
