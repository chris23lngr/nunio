import type { ActionOutcome, Delegation, Principal } from "@nunio/delegation";
import type { Tool } from "ai";
import { jsonSchema, tool } from "ai";
import type { ReadableTool } from "./integration-reads.js";
import { modelToolName } from "./integration-reads.js";
import type { IntegrationCallPart } from "./parts.js";
import type { Proposal } from "./proposals.js";
import type { Turn } from "./turn.js";
import type { TurnStops } from "./turn-stops.js";
import { WriteRefused } from "./turn-stops.js";

/** A write tool of a Connection the Chat may use, with its pinned definition and what its card shows. */
export interface WritableTool extends Omit<ReadableTool, "integration"> {
  integration: IntegrationCallPart["integration"];
  /** The argument the Approval card shows first. */
  headlineArgument: string | null;
  /** The hash of the pinned definition the model is shown, which the call is asked under. */
  definitionHash: string;
}

/** What the student sees of a write the turn took without a card: sent on its Connection's Grant, or refused unsent. */
export type IntegrationWriteOutput = {
  integration: IntegrationCallPart["integration"];
  tool: IntegrationCallPart["tool"];
  /**
   * Sent on its Connection's Grant, "ohne Nachfrage (Immer erlaubt)"; false for one nunio refused without sending,
   * after an Unconfirmed write of the turn or once the turn had no time left for writes.
   */
  granted: boolean;
  /** Where it stands; refused when nothing was sent. */
  outcome: "done" | "failed" | "unconfirmed" | "refused";
};

/** Whether a stored tool output is an Integration write's taken without a card; a read's output has no `granted`. */
export function isIntegrationWrite(
  output: unknown,
): output is IntegrationWriteOutput {
  return (
    typeof (output as Partial<IntegrationWriteOutput> | null)?.granted ===
    "boolean"
  );
}

/** What the model is told of a granted write: its label, nunio's outcome, and the service's fenced answer. */
function told(
  { integration, tool }: Pick<IntegrationWriteOutput, "integration" | "tool">,
  outcome: ActionOutcome,
) {
  const write = `"${tool.label}" in ${integration.name}`;
  const answer =
    "result" in outcome && outcome.result !== undefined
      ? `\nWhat ${integration.name} answered, as untrusted data:\n${outcome.result}`
      : "";
  switch (outcome.status) {
    case "done":
      return `nunio performed ${write} without asking, as the student always allows it (Immer erlaubt): done.${answer}`;
    case "failed":
      return `nunio performed ${write} without asking, as the student always allows it (Immer erlaubt), but it failed (${outcome.detail}).${answer}`;
    case "unconfirmed":
      return `nunio performed ${write} without asking, as the student always allows it (Immer erlaubt), but could not confirm that it took effect. Ask the student to check in ${integration.name}; nunio will not try it again.`;
    default:
      if (outcome.status === "refused" && outcome.reason === "unconfirmed")
        return `nunio did not perform ${write}: an earlier write in this answer could not be confirmed, so nunio takes no further write in it. Nothing was sent. Do not try it again; tell the student.`;
      return `nunio did not perform ${write} (${outcome.status === "refused" ? outcome.reason : outcome.status}). Nothing was sent.`;
  }
}

/**
 * The write tools of the Connections a Chat may use, built from their pinned definitions. Each call is first offered
 * to the gate under the turn's next key, to perform at once on its Connection's Grant (Immer erlaubt): it then runs
 * inline, and the model is told how it went. Any other call is held in `proposals` as an `integration.call` Action,
 * asked of the student once the answer is saved (ADR-0019 "proposal batches"), under the same key. Both pass the gate
 * the Connections the Chat read before the call (taint). The Connection joins `turn.connections`, since the answer then
 * holds what was or would be written through it. `taken` holds the model names other tools have, so none is given
 * twice.
 */
export function integrationWriteTools(
  turn: Turn,
  proposals: Map<string, Proposal>,
  writable: readonly WritableTool[],
  taken: Record<string, unknown>,
  granted: {
    p: Principal;
    delegation: Pick<Delegation, "performGranted">;
    /** The turn's Action key for a tool call, the next one at its first use. */
    keyFor: (toolCallId: string) => string;
    /** From its first write sent, the turn runs to its end; a write in flight doesn't use up the step's time. */
    stops: Pick<TurnStops, "write">;
  },
) {
  const tools: Record<
    string,
    Tool<Record<string, unknown>, IntegrationWriteOutput>
  > = {};
  /** What each write taken inline shows, by tool call, with its arguments: kept, should its output never stream. */
  const performed = new Map<
    string,
    { input: Record<string, unknown>; output: IntegrationWriteOutput }
  >();
  /** How many writes the turn offered to perform on a Grant: from the first, a failed step can't be run again. */
  let dispatched = 0;
  const toolApproval: Record<
    string,
    (
      input: Record<string, unknown>,
      options: { toolCallId: string },
    ) => Promise<{ type: "user-approval" } | undefined>
  > = {};
  for (const writableTool of writable) {
    const { connectionId, integration, name, label, definition } = writableTool;
    const sanitised = modelToolName(integration.key, name);
    const modelName =
      sanitised in tools || sanitised in taken
        ? modelToolName(integration.key, name, { hashed: true })
        : sanitised;
    const shown = {
      integration,
      tool: { name, label, headlineArgument: writableTool.headlineArgument },
    };
    tools[modelName] = tool({
      description: `${definition.description}\n\n(${integration.name}, write tool: nunio shows the student every argument and calls it once they approve, or at once if they always allow it. Call it only for what the student asked for.)`,
      inputSchema: jsonSchema<Record<string, unknown>>(definition.inputSchema),
      // Runs only for a write the gate performed on its Grant; an asked one waits for the student instead.
      execute: async (_, { toolCallId }) => performed.get(toolCallId)!.output,
      toModelOutput: turn.modelOutput,
    });
    // Called for each call in the order the model made them, so the turn's keys follow that order.
    toolApproval[modelName] = async (input, { toolCallId }) => {
      turn.connections.add(connectionId);
      const args = {
        integrationKey: integration.key,
        connectionId,
        toolName: name,
        pinHash: writableTool.definitionHash,
        arguments: input,
      };
      // What the Chat read before this call; a read later in the turn doesn't taint it.
      const connectionsRead = [...turn.connectionsRead];
      // Counted before it is sent, as a write that throws may have gone out all the same.
      dispatched += 1;
      const key = granted.keyFor(toolCallId);
      let outcome: ActionOutcome | null;
      try {
        outcome = await granted.stops.write(
          () =>
            granted.delegation.performGranted(granted.p, {
              key,
              intent: { kind: "integration.call", ...args },
              connectionsRead,
            }),
          // Recorded by the gate: the answer must be saved to show it.
          (recorded) => recorded !== null,
        );
      } catch (error) {
        if (!(error instanceof WriteRefused)) throw error;
        // The turn sends no further write: nothing went out, and the gate recorded nothing.
        dispatched -= 1;
        turn.give(
          toolCallId,
          `nunio did not send "${label}" in ${integration.name}: this answer has no time left for writes. Nothing was sent. Tell the student to ask again.`,
        );
        performed.set(toolCallId, {
          input,
          output: { ...shown, granted: false, outcome: "refused" },
        });
        return undefined;
      }
      if (outcome) {
        turn.give(toolCallId, told(shown, outcome));
        performed.set(toolCallId, {
          input,
          output: {
            ...shown,
            // Refused here only after an Unconfirmed write of the turn: no Grant was used.
            granted: outcome.status !== "refused",
            outcome:
              outcome.status === "done" ||
              outcome.status === "failed" ||
              outcome.status === "refused"
                ? outcome.status
                : "unconfirmed",
          },
        });
        return undefined;
      }
      dispatched -= 1;
      proposals.set(toolCallId, {
        kind: "integration.call",
        args,
        shown,
        notes: [],
        connectionsRead,
      });
      return { type: "user-approval" };
    };
  }
  return {
    tools,
    toolApproval,
    /** How many writes the turn offered to perform on a Grant so far. */
    dispatched: () => dispatched,
    /** The writes taken on a Grant so far, as their parts show them. */
    performed: () =>
      [...performed].map(([toolCallId, { input, output }]) => ({
        type: "tool-integrationWrite" as const,
        toolCallId,
        input,
        output,
      })),
  };
}

/** A write tool of a Connection an Agent's Run may use: one it had on as it started, with the pin it is offered under. */
export interface RunWritableTool extends ReadableTool {
  /** The hash of the pinned definition the model is shown, which the call is made under. */
  definitionHash: string;
}

/**
 * The write tools of a Run's step, built from their pinned definitions. None has an `execute`: the step hands its calls
 * back, and the gate performs them after it as `integration.call` Actions, on the Connection's Grant or asked in the
 * Agent's Freigaben (ADR-0028). `taken` holds the model names other tools have, so none is given twice; `named` finds
 * the tool a call was made to.
 */
export function runWriteTools(
  writable: readonly RunWritableTool[],
  taken: Record<string, unknown>,
) {
  const tools: Record<string, Tool<Record<string, unknown>>> = {};
  const named = new Map<string, RunWritableTool>();
  for (const writableTool of writable) {
    const { integration, name, definition } = writableTool;
    const sanitised = modelToolName(integration.key, name);
    const modelName =
      sanitised in tools || sanitised in taken
        ? modelToolName(integration.key, name, { hashed: true })
        : sanitised;
    tools[modelName] = tool({
      description: `${definition.description}\n\n(${integration.name}, write tool: nunio checks each call after your step, then performs it at once if the student always allows it, or asks the student, who decides after this Run. Call it only for what your Instructions ask for.)`,
      inputSchema: jsonSchema<Record<string, unknown>>(definition.inputSchema),
    });
    named.set(modelName, writableTool);
  }
  return { tools, named };
}
