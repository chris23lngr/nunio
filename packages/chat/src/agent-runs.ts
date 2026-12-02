import type { AgentModel } from "@nunio/ai";
import type { Artifacts } from "@nunio/artifacts";
import type { PrismaClient } from "@nunio/db";
import type {
  Agents,
  CapabilityId,
  CatalogModel,
  Delegation,
  ModelCatalog,
  Principal,
  RunConnectionTools,
  Transaction,
} from "@nunio/delegation";
import {
  capabilities,
  DefiniteFailure,
  principal,
  withOwner,
} from "@nunio/delegation";
import type { IntegrationReads } from "@nunio/integrations";
import { offeredDefinition } from "@nunio/integrations";
import type { SourceKeys } from "@nunio/keys";
import type {
  Citation,
  Facts,
  KnowledgeReader,
  Sealed,
} from "@nunio/knowledge";
import { createDerivedText, definitely } from "@nunio/knowledge";
import {
  briefingTextId,
  noticeTextId,
  raiseForEndedRun,
  sendBriefing,
  sendNotice,
} from "@nunio/outreach";
import type { Plan } from "@nunio/planning";
import type { Understanding } from "@nunio/understanding";
import type { ModelMessage } from "ai";
import type {
  ActionEvent,
  ArtifactEvent,
  BriefingEvent,
  IntegrationReadEvent,
  NoticeEvent,
} from "./activity.js";
import { recordEvents } from "./activity.js";
import { agendaTool } from "./agenda.js";
import type { ApprovalsOutput } from "./approvals.js";
import { approvalsTool } from "./approvals.js";
import { chatContext } from "./context.js";
import { courseFactsTool } from "./course-facts.js";
import type { InboxOutput } from "./inbox-tool.js";
import { inboxTool } from "./inbox-tool.js";
import type {
  IntegrationReadOutput,
  ReadableTool,
} from "./integration-reads.js";
import {
  integrationReadTools,
  isIntegrationRead,
  maxReadsPerRun,
  unavailableLine,
} from "./integration-reads.js";
import type { RunWritableTool } from "./integration-writes.js";
import { runWriteTools } from "./integration-writes.js";
import type { ChatPart } from "./parts.js";
import { retryRateLimited } from "./retry.js";
import type { ReadCall, StoredCall } from "./run-actions.js";
import {
  artifactResultOf,
  briefingResultOf,
  capabilityTools,
  intentOf,
  noticeResultOf,
  readCall,
  resultOf,
  sendsNotice,
  startsArtifact,
  writeArgumentsId,
  writesBriefing,
} from "./run-actions.js";
import { searchTool } from "./search.js";
import type { Handled } from "./turn.js";
import { createTurn } from "./turn.js";

/** At most this many model steps make one Run; the last must answer (ADR-0026). */
export const maxSteps = 20;
/** The summary's length, about as long as the student reads in Activity (#149). */
const maxSummary = 600;

/** What the student may see of a step: each read tool call with what it showed, never what the model was given. */
export type RunStepPart =
  | Extract<
      ChatPart,
      { type: "tool-searchMaterial" | "tool-courseFacts" | "tool-agenda" }
    >
  | {
      type: "tool-approvals";
      toolCallId: string;
      input: Record<string, never>;
      output: ApprovalsOutput;
    }
  | {
      type: "tool-inbox";
      toolCallId: string;
      input: Record<string, never>;
      output: InboxOutput;
    };

/**
 * How a step went: the model called tools, `actions` of them Action tools for the gate to perform, or answered; the
 * Run must stop for a refusal, such as paused, budget_exhausted or model_unavailable; or it fails, as when the model's
 * step ended early or an earlier attempt at the step may have paid for a model call it never stored (step_interrupted).
 */
export type StepOutcome =
  | { status: "continue"; actions: number }
  | { status: "answered" }
  | { status: "refused"; reason: string }
  | { status: "failed"; reason: string };

/** How a Run ended, and why when it did not simply finish. */
export type RunEnd =
  | { status: "done" }
  | { status: "stopped"; reason: string }
  | { status: "failed"; reason?: string };

/**
 * The Connections a Run started with a tool on that now Need reconnection, through an offered Integration: the step
 * leaves their tools out and names them (#261).
 */
async function unavailableOf(tx: Transaction, snapshot: RunConnectionTools) {
  return tx.connection.findMany({
    where: {
      id: {
        in: snapshot.filter((c) => c.tools.length).map((c) => c.connectionId),
      },
      state: "needs_reconnection",
      integration: { status: "offered" },
    },
    orderBy: { integrationKey: "asc" },
    select: {
      id: true,
      integrationKey: true,
      integration: { select: { name: true } },
    },
  });
}

/**
 * The read and write tools a Run's step offers: those it started with on, of its Connections that are still Connected
 * through an offered Integration, never a Chat-only one. Email's search names only the folders the student picked.
 * Email's writes come with their own ticket (#299).
 */
async function connectionToolsOf(
  tx: Transaction,
  snapshot: RunConnectionTools,
): Promise<{ readable: ReadableTool[]; writable: RunWritableTool[] }> {
  const connections = await tx.connection.findMany({
    where: {
      id: { in: snapshot.map((c) => c.connectionId) },
      state: "connected",
      integration: { status: "offered" },
    },
    orderBy: { integrationKey: "asc" },
    select: {
      id: true,
      folders: true,
      integration: {
        select: {
          key: true,
          name: true,
          kind: true,
          tools: {
            where: {
              class: { in: ["read", "write", "write_always_asked"] },
              chatOnly: false,
              withheldAt: null,
            },
            orderBy: { name: "asc" },
          },
        },
      },
    },
  });
  const tools = connections.flatMap(({ id, folders, integration }) => {
    const on = snapshot.find((c) => c.connectionId === id)?.tools ?? [];
    return integration.tools
      .filter(
        (tool) =>
          on.includes(tool.name) &&
          (integration.kind !== "email" || tool.class === "read"),
      )
      .map((tool) => {
        const definition = tool.definition as ReadableTool["definition"];
        return {
          read: tool.class === "read",
          connectionId: id,
          integration: { key: integration.key, name: integration.name },
          name: tool.name,
          label: tool.label,
          definition: offeredDefinition(
            { kind: integration.kind, folders },
            { name: tool.name, definition },
          ),
          definitionHash: tool.definitionHash,
        };
      });
  });
  return {
    readable: tools.flatMap(({ read, definitionHash: _, ...tool }) =>
      read ? [tool] : [],
    ),
    writable: tools.flatMap(({ read, ...tool }) => (read ? [] : [tool])),
  };
}

/**
 * A step's Integration reads as Verlauf events, one per Connection, counting each tool's calls by outcome. A
 * Connection found to Need reconnection is flagged: one its reads found so, and one the step left out because it
 * already did, unless an earlier step's event flagged it.
 */
function integrationReadEvents(
  n: number,
  readable: readonly ReadableTool[],
  outputs: IntegrationReadOutput[],
  unavailable: readonly { id: string; integrationKey: string }[],
) {
  const events = new Map<string, IntegrationReadEvent>();
  for (const connection of unavailable)
    events.set(connection.id, {
      step: n,
      integrationKey: connection.integrationKey,
      connectionId: connection.id,
      tools: [],
      needsReconnection: true,
    });
  for (const output of outputs) {
    const connectionId = readable.find(
      (tool) => tool.integration.key === output.integration.key,
    )!.connectionId;
    let event = events.get(connectionId);
    if (!event) {
      event = {
        step: n,
        integrationKey: output.integration.key,
        connectionId,
        tools: [],
      };
      events.set(connectionId, event);
    }
    let counts = event.tools.find((tool) => tool.name === output.tool.name);
    if (!counts) {
      counts = { name: output.tool.name, answered: 0, failed: 0, refused: {} };
      event.tools.push(counts);
    }
    if (output.needsReconnection) event.needsReconnection = true;
    // A refused read went over the Run's read limit: the only refusal a read has yet.
    if (output.outcome === "refused")
      counts.refused.run_cap = (counts.refused.run_cap ?? 0) + 1;
    else counts[output.outcome] += 1;
  }
  return [...events.values()].map((detail) => ({
    key: `integration_read:${n}:${detail.connectionId}`,
    type: "integration_read" as const,
    detail,
  }));
}

/** How many Integration reads a Run's events count, refused ones included. */
const readsIn = (events: { detail: unknown }[]) =>
  events
    .flatMap((event) => (event.detail as IntegrationReadEvent).tools)
    .reduce(
      (sum, tool) =>
        sum +
        tool.answered +
        tool.failed +
        Object.values(tool.refused).reduce((a, b) => a + (b ?? 0), 0),
      0,
    );

/** The model's final message, as the student reads it: plain text without links, citation tags or Markdown. */
export function summaryOf(text: string) {
  const plain = text
    .replace(/\s*\[S\d+\]/g, "")
    .replace(/\b(?:https?:\/\/|www\.)\S+/gi, "")
    .replace(/\*\*|__|^#+\s*/gm, "")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (plain.length <= maxSummary) return plain;
  const cut = plain.slice(0, maxSummary - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > maxSummary / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/** The text of the last assistant message among a step's messages. */
function finalText(messages: ModelMessage[]) {
  const answer = messages.findLast((message) => message.role === "assistant");
  if (!answer) return "";
  if (typeof answer.content === "string") return answer.content;
  return answer.content
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n\n");
}

/**
 * A free-text Agent's Runs (#141): started with the Agent's configuration snapshotted, then one metered model step at a
 * time over the read tools, each claimed per `(runId, n)` before its model call, so no attempt calls the model for a
 * step another attempt may have paid for, then ended with the model's final message as its summary. Only nunio's system prompt and the saved Instructions are requests;
 * every tool result is fenced data (ADR-0026).
 */
export function createAgentRuns({
  db,
  keys,
  reader,
  facts,
  plan,
  understanding,
  artifacts,
  delegation,
  agents,
  integrations,
  startArtifactRun,
  catalog,
  modelFor,
  clock,
}: {
  db: PrismaClient;
  keys: SourceKeys;
  reader: KnowledgeReader;
  facts: Pick<Facts, "review">;
  plan: Pick<Plan, "view" | "timeZone">;
  understanding: Pick<Understanding, "levels">;
  artifacts: Pick<Artifacts, "list" | "startFromRun">;
  delegation: Delegation;
  agents: Pick<Agents, "startRun" | "syncBudgetPause">;
  /** Reads through the Connection tools a Run's Agent has on. */
  integrations: Pick<IntegrationReads, "open">;
  /** Starts an Artifact Run's workflow, which then makes its Artifact; safe to repeat. */
  startArtifactRun: (runId: string) => Promise<void>;
  catalog: Pick<ModelCatalog, "chatModels">;
  /** The Model a Run's steps run on, from the catalog's offered row. */
  modelFor: (model: CatalogModel) => AgentModel;
  clock: { now(): Date };
}) {
  const derived = createDerivedText(keys);
  const sealedOf = (
    content: Uint8Array<ArrayBuffer>,
    contentKey: Uint8Array<ArrayBuffer> | null,
    derivedFrom: string[],
    derivedFromConnections: string[],
  ): Sealed => ({ content, contentKey, derivedFrom, derivedFromConnections });
  /**
   * Starts the Artifact Run that call `i` of step `n` asks for, at most one per Run, and records it in the Verlauf. A
   * call already recorded is left as it was, so a repeat starts nothing twice.
   */
  async function startArtifact(
    run: { runId: string; studentId: string },
    n: number,
    i: number,
    call: StoredCall,
  ) {
    const { runId } = run;
    const p = principal.fromRun(runId);
    const key = `artifact:${n}:${i + 1}`;
    const recorded = await withOwner(db, p, (tx) =>
      tx.runEvent.findUnique({ where: { runId_key: { runId, key } } }),
    );
    if (recorded) return;
    const capability = capabilities[call.toolName as CapabilityId] as {
      artifact: ArtifactEvent["kind"];
    };
    const named = {
      step: n,
      call: i + 1,
      capability: call.toolName,
      kind: capability.artifact,
    };
    let detail: ArtifactEvent;
    if ("artifact" in call) {
      const started = await artifacts.startFromRun(runId, {
        key: `${runId}:${n}:${i + 1}`,
        capability: call.toolName as CapabilityId,
        ...call.artifact,
      });
      if (started.status === "started") await startArtifactRun(started.runId);
      detail = {
        ...named,
        topicIds: call.artifact.topicIds,
        artifactId: started.status === "started" ? started.artifactId : null,
        outcome: started.status,
        refusal: started.status === "refused" ? started.reason : null,
      };
    } else
      detail = {
        ...named,
        topicIds: [],
        artifactId: null,
        outcome: "refused",
        refusal: "invalid",
      };
    await withOwner(db, p, (tx) =>
      recordEvents(tx, run, [{ key, type: "artifact", detail }]),
    );
  }
  /**
   * Sends the Notice that call `i` of step `n` wrote, at most one per Run, and records it in the Verlauf in the same
   * transaction, so a repeat sends nothing twice.
   */
  async function notify(
    run: { runId: string; studentId: string },
    n: number,
    i: number,
    call: StoredCall,
  ) {
    const { runId } = run;
    const key = `notice:${n}:${i + 1}`;
    await withOwner(db, principal.fromRun(runId), async (tx) => {
      if (
        await tx.runEvent.findUnique({ where: { runId_key: { runId, key } } })
      )
        return;
      const named = { step: n, call: i + 1, capability: call.toolName };
      let detail: NoticeEvent;
      if ("notice" in call) {
        const { content, contentKey, derivedFrom, derivedFromConnections } =
          call.notice;
        const sent = await sendNotice(
          tx,
          runId,
          {
            content: Uint8Array.from(Buffer.from(content, "base64")),
            contentKey:
              contentKey === null
                ? null
                : Uint8Array.from(Buffer.from(contentKey, "base64")),
            derivedFrom,
            derivedFromConnections,
          },
          clock.now(),
        );
        detail =
          sent.status === "sent"
            ? {
                ...named,
                noticeId: sent.noticeId,
                outcome: "sent",
                refusal: null,
              }
            : {
                ...named,
                noticeId: null,
                outcome: "refused",
                refusal: sent.reason,
              };
      } else
        detail = {
          ...named,
          noticeId: null,
          outcome: "refused",
          refusal: "invalid",
        };
      await recordEvents(tx, run, [{ key, type: "notice", detail }]);
    });
  }
  /**
   * Writes the Briefing that call `i` of step `n` composed, at most one per Run, and records it in the Verlauf in the
   * same transaction, so a repeat writes nothing twice.
   */
  async function writeBriefing(
    run: { runId: string; studentId: string },
    n: number,
    i: number,
    call: StoredCall,
  ) {
    const { runId } = run;
    const key = `briefing:${n}:${i + 1}`;
    await withOwner(db, principal.fromRun(runId), async (tx) => {
      if (
        await tx.runEvent.findUnique({ where: { runId_key: { runId, key } } })
      )
        return;
      const named = { step: n, call: i + 1, capability: call.toolName };
      let detail: BriefingEvent;
      if ("briefing" in call) {
        const { content, contentKey, derivedFrom, derivedFromConnections } =
          call.briefing.text;
        const written = await sendBriefing(
          tx,
          runId,
          {
            text: {
              content: Uint8Array.from(Buffer.from(content, "base64")),
              contentKey:
                contentKey === null
                  ? null
                  : Uint8Array.from(Buffer.from(contentKey, "base64")),
              derivedFrom,
              derivedFromConnections,
            },
            items: call.briefing.items,
          },
          clock.now(),
        );
        detail =
          written.status === "written"
            ? {
                ...named,
                briefingId: written.briefingId,
                outcome: "written",
                refusal: null,
              }
            : {
                ...named,
                briefingId: null,
                outcome: "refused",
                refusal: written.reason,
              };
      } else
        detail = {
          ...named,
          briefingId: null,
          outcome: "refused",
          refusal: "invalid",
        };
      await recordEvents(tx, run, [{ key, type: "briefing", detail }]);
    });
  }
  return {
    /**
     * Records the Run, or takes up the one the student started, with the Agent's Instructions, Capabilities and Model
     * snapshotted, and pins its Courses, Archived ones included, as what it reads. Null when the Agent may not run now.
     * Idempotent on `runId`.
     */
    async start(ref: {
      studentId: string;
      agentId: string;
      runId: string;
      workflowId: string;
    }): Promise<string | null> {
      const runId = await agents.startRun(ref);
      if (!runId) return null;
      const student = principal.fromSession({ studentId: ref.studentId });
      // A merged Course's entry moves to the Course it went into just after the merge; until then it is skipped.
      const courseIds = await withOwner(db, student, async (tx) =>
        (
          await tx.agentCourse.findMany({
            where: {
              agentId: ref.agentId,
              course: { status: { not: "merged" } },
            },
            select: { courseId: true },
          })
        ).map((c) => c.courseId),
      );
      const pinned = await reader.pin(student, {
        runId,
        from: { selection: { courseIds, sourceIds: [] } },
      });
      if (pinned.status !== "ok") throw new Error("The Run's Courses are gone");
      return runId;
    },

    /**
     * Runs model step `n` of the Run, metered against the Agent's Budget and the Allowance, and persists it. A step
     * already persisted returns how it went. The step is claimed before its model call and released only when the
     * call certainly cost nothing (a refusal, or a provider's rejection), so an attempt that finds it claimed but never
     * stored fails instead of calling the model again. The last allowed step must answer.
     */
    async step(runId: string, n: number): Promise<StepOutcome> {
      if (!Number.isInteger(n) || n < 1 || n > maxSteps)
        throw new Error(`A Run has no step ${n}`);
      const p = principal.fromRun(runId);
      const outcome = (answered: boolean, calls: unknown): StepOutcome =>
        answered
          ? { status: "answered" }
          : {
              status: "continue",
              actions: ((calls as StoredCall[] | null) ?? []).length,
            };
      const loaded = await withOwner(db, p, async (tx) => {
        const done = await tx.runStep.findUnique({
          where: { runId_n: { runId, n } },
        });
        if (done) return { done };
        const run = await tx.run.findUniqueOrThrow({
          where: { id: runId },
          include: {
            pin: { include: { courses: { include: { course: true } } } },
            steps: { where: { n: { lt: n } }, orderBy: { n: "asc" } },
          },
        });
        if (run.status !== "running") return { ended: true };
        if (run.steps.length !== n - 1)
          throw new Error(`Step ${n} of Run ${runId} comes too early`);
        // What the gate made of the previous step's Action calls, and which Artifact Runs its calls started, which this
        // step tells the model.
        const performed = await tx.action.findMany({
          where: { runId, key: { startsWith: `${runId}:${n - 1}:` } },
        });
        const started = await tx.runEvent.findMany({
          where: {
            runId,
            OR: [
              { key: { startsWith: `artifact:${n - 1}:` } },
              { key: { startsWith: `notice:${n - 1}:` } },
              { key: { startsWith: `briefing:${n - 1}:` } },
            ],
          },
        });
        // The Run's reads so far, which count toward its read limit.
        const readEvents = await tx.runEvent.findMany({
          where: { runId, type: "integration_read" },
          select: { detail: true },
        });
        const readsMade = readsIn(readEvents);
        const snapshot =
          (run.connectionTools as RunConnectionTools | null) ?? [];
        const { readable, writable } = await connectionToolsOf(tx, snapshot);
        const unavailable = await unavailableOf(tx, snapshot);
        // Connections an earlier step's event already flagged: the Verlauf names each once per Run.
        const flagged = new Set(
          readEvents
            .map((event) => event.detail as IntegrationReadEvent)
            .filter((detail) => detail.needsReconnection)
            .map((detail) => detail.connectionId),
        );
        const transcripts = await Promise.all(
          run.steps.map((step) =>
            step.transcriptContent
              ? derived.open(
                  tx,
                  `${runId}:${step.n}:transcript`,
                  sealedOf(
                    step.transcriptContent,
                    step.transcriptKey,
                    step.derivedFrom,
                    step.derivedFromConnections,
                  ),
                )
              : null,
          ),
        );
        return {
          run,
          transcripts,
          performed,
          started,
          readsMade,
          readable,
          writable,
          unavailable,
          flagged,
        };
      });
      if ("done" in loaded)
        return loaded.done!.partsContent
          ? outcome(loaded.done!.answered, loaded.done!.calls)
          : { status: "failed", reason: "step_interrupted" };
      if ("ended" in loaded) return { status: "refused", reason: "run_ended" };
      const {
        run,
        transcripts,
        performed,
        started,
        readsMade,
        readable,
        writable,
        unavailable,
        flagged,
      } = loaded;
      // A Source deleted or a Connection Disconnected since takes the earlier steps with it, so the Run cannot go on
      // from them; a Disconnect is named first, as when opening.
      if (transcripts.some((transcript) => transcript === null))
        return { status: "refused", reason: "source_deleted" };
      const gone =
        transcripts.find((t) => t!.gone === "connection_disconnected")?.gone ??
        transcripts.find((t) => t!.gone)?.gone;
      if (gone) return { status: "refused", reason: gone };
      // Checked per step: a Model may stop being offered while the Run is under way (ADR-0018).
      const offered = (await catalog.chatModels()).find(
        (model) => model.key === run.modelKey,
      );
      if (!offered) return { status: "refused", reason: "model_unavailable" };
      const model = modelFor(offered);
      const timeZone = await plan.timeZone(p);
      const context = chatContext(
        run.startedAt,
        timeZone,
        (run.pin?.courses ?? [])
          .map(({ course }) => course)
          .sort((a, b) => a.title.localeCompare(b.title, "de")),
      );
      const previous = run.steps.at(-1);
      // The handles and tags earlier steps gave out, so the model names work, blocks, Topics and Inbox items across steps.
      const turn = createTurn(
        (previous?.handles as [string, Handled][] | null) ?? [],
        (previous?.citations as Citation[] | null) ?? [],
      );
      // The Capabilities the Run started with; the gate still decides each call by those the Agent holds now.
      const held = ((run.capabilities as { id: string }[] | null) ?? [])
        .map(({ id }) => id)
        .filter((id): id is CapabilityId => Object.hasOwn(capabilities, id));
      // One session per Connection for the step, opened at its first read; every read counts toward the Run's limit.
      const reads = integrationReadTools(turn, integrations, p, readable, {
        max: maxReadsPerRun,
        made: readsMade,
        by: "a Run",
      });
      const toolsOffered = {
        searchMaterial: searchTool(
          turn,
          reader,
          p,
          { runId },
          "Searches the material of your Courses and returns the best matching passages, each with a tag.",
        ),
        courseFacts: courseFactsTool(turn, {
          reader,
          understanding,
          artifacts,
          p,
          timeZone,
          courses: context.courses,
        }),
        agenda: agendaTool(turn, {
          reader,
          plan,
          p,
          timeZone,
          courses: context.courses,
          agentId: run.agentId ?? undefined,
        }),
        approvals: approvalsTool(turn, { db, p, runId, timeZone, clock }),
        // Only an Agent holding "Briefing erstellen" may read the whole Inbox across all Courses (#146).
        ...(held.includes("createBriefing")
          ? {
              inbox: inboxTool(turn, {
                db,
                keys,
                facts,
                artifacts,
                p,
                timeZone,
                clock,
              }),
            }
          : {}),
        ...capabilityTools(held),
        ...reads.tools,
      };
      // Its writes are Actions: handed back by the step, then performed by the gate under `runId:step:call`.
      const writes = runWriteTools(writable, toolsOffered);
      const tools = { ...toolsOffered, ...writes.tools };
      const called = (previous?.calls as StoredCall[] | null) ?? [];
      const results: ModelMessage[] = called.length
        ? [
            {
              role: "tool",
              content: called.map((call, i) => ({
                type: "tool-result" as const,
                toolCallId: call.toolCallId,
                toolName: call.toolName,
                output: {
                  type: "text" as const,
                  value: writesBriefing(call)
                    ? briefingResultOf(
                        call,
                        (started.find(
                          (e) => e.key === `briefing:${n - 1}:${i + 1}`,
                        )?.detail as BriefingEvent | undefined) ?? null,
                      )
                    : sendsNotice(call)
                      ? noticeResultOf(
                          call,
                          (started.find(
                            (e) => e.key === `notice:${n - 1}:${i + 1}`,
                          )?.detail as NoticeEvent | undefined) ?? null,
                        )
                      : startsArtifact(call)
                        ? artifactResultOf(
                            call,
                            (started.find(
                              (e) => e.key === `artifact:${n - 1}:${i + 1}`,
                            )?.detail as ArtifactEvent | undefined) ?? null,
                          )
                        : resultOf(
                            turn,
                            call,
                            performed.find(
                              (a) => a.key === `${runId}:${n - 1}:${i + 1}`,
                            ) ?? null,
                          ),
                },
              })),
            },
          ]
        : [];
      const input = {
        instructions: run.instructions ?? "",
        // The Agent isn't Paused: it carries on without the Connection and can say so in its summary.
        ...(unavailable.length && {
          unavailable: unavailableLine(
            unavailable.map((c) => c.integration.name),
          ),
        }),
        messages: [
          {
            role: "user" as const,
            content: `${context.text}\nCarry out your Instructions now.`,
          },
          ...transcripts.flatMap(
            (transcript) => JSON.parse(transcript!.text!) as ModelMessage[],
          ),
          ...results,
        ],
        tools,
        last: n === maxSteps,
      };
      // Claimed before the model call: only one attempt may ever call the model for this step.
      const claimed = await withOwner(
        db,
        p,
        async (tx, studentId) =>
          (
            await tx.runStep.createMany({
              data: [{ runId, n, studentId }],
              skipDuplicates: true,
            })
          ).count === 1,
      );
      if (!claimed) return { status: "failed", reason: "step_interrupted" };
      const release = () =>
        withOwner(db, p, (tx) =>
          tx.runStep.deleteMany({ where: { runId, n, partsContent: null } }),
        );
      const stepped = await retryRateLimited(() =>
        delegation.meter(
          p,
          { microUsd: model.estimateMicroUsd(input) },
          (deadline) =>
            definitely(() => model.step(input, { signal: deadline })),
        ),
      )
        .catch(async (error: unknown) => {
          // Only a call that certainly cost nothing may be called again; any other failure, such as a timeout after the
          // request was sent, keeps the claim, so the next attempt fails the Run instead of paying twice.
          if (error instanceof DefiniteFailure) await release();
          throw error;
        })
        .finally(reads.close);
      if (stepped.status === "refused") {
        await release();
        return { status: "refused", reason: stepped.reason };
      }
      // From here the model call completed and is settled: the claim stays, so the step is never called again.
      const refusal = turn.refusal();
      if (refusal) return { status: "refused", reason: refusal };
      if (stepped.value.failure)
        return { status: "failed", reason: "model_ended_early" };
      const parts = stepped.value.toolResults.map(
        (result) =>
          ({
            type: `tool-${result.toolName}`,
            toolCallId: result.toolCallId,
            input: result.input,
            output: result.output,
          }) as RunStepPart,
      );
      const answered = stepped.value.finishReason === "stop";
      // Read in order, so a block created by one call keeps its handle for the next; an answer acts on nothing.
      const calls: ReadCall[] = [];
      if (!answered)
        for (const call of stepped.value.actionCalls) {
          const write = writes.named.get(call.toolName);
          if (!write) {
            calls.push(
              await readCall(
                turn,
                { plan, reader, p, timeZone, courses: context.courses },
                call,
              ),
            );
            continue;
          }
          // The step holds what would be written through the Connection, so it is sealed under its key too.
          turn.connections.add(write.connectionId);
          calls.push({
            toolCallId: call.toolCallId,
            toolName: call.toolName,
            writeDraft: {
              integrationKey: write.integration.key,
              connectionId: write.connectionId,
              toolName: write.name,
              pinHash: write.definitionHash,
              label: write.label,
              integrationName: write.integration.name,
              arguments:
                call.input && typeof call.input === "object"
                  ? (call.input as Record<string, unknown>)
                  : {},
            },
          });
        }
      // A step's text may restate anything read before it, so it goes with every Source and Connection read so far.
      const derivedFrom = [
        ...new Set([...(run.steps.at(-1)?.derivedFrom ?? []), ...turn.sources]),
      ];
      const derivedFromConnections = [
        ...new Set([
          ...(run.steps.at(-1)?.derivedFromConnections ?? []),
          ...turn.connections,
        ]),
      ];
      // What the Run read so far, kept for the whole Run: Grants on other Connections don't apply to its writes.
      const connectionsRead = [
        ...new Set([
          ...(run.steps.at(-1)?.connectionsRead ?? []),
          ...turn.connectionsRead,
        ]),
      ];
      // What the step read, for the Verlauf: ids only, since names are looked up when shown.
      const read = (name: string) =>
        stepped.value.toolResults.filter((result) => result.toolName === name);
      const integrationReads = stepped.value.toolResults
        .map((result) => result.output)
        .filter(isIntegrationRead);
      const readEvent = {
        step: n,
        plan: read("agenda").length > 0,
        approvals: read("approvals").length > 0,
        inbox: read("inbox").length > 0,
        courseIds: [
          ...new Set(
            read("courseFacts").flatMap((result) => {
              const course = context.courses.get(
                (result.input as { course: `K${number}` }).course,
              );
              return course ? [course.id] : [];
            }),
          ),
        ],
        sourceIds: [...turn.sources],
      };
      const stored = await withOwner(db, p, async (tx) => {
        // Serialised with ending the Run: a step that returns after the Run ended keeps nothing.
        await tx.$executeRaw`SELECT 1 FROM "run" WHERE "id" = ${runId} FOR UPDATE`;
        const current = await tx.run.findUniqueOrThrow({
          where: { id: runId },
          select: { status: true },
        });
        if (current.status !== "running") return "ended" as const;
        // Why a seal failed: a Source deleted or a Connection Disconnected while the step ran.
        const goneNow = async () => ({
          gone:
            (await derived.gone(tx, derivedFrom, derivedFromConnections)) ??
            ("source_deleted" as const),
        });
        const sealedParts = await derived.seal(
          tx,
          `${runId}:${n}:parts`,
          derivedFrom,
          JSON.stringify(parts),
          derivedFromConnections,
        );
        // The results of the previous step's Actions go with this step's messages, so later steps are given them too.
        const transcript = await derived.seal(
          tx,
          `${runId}:${n}:transcript`,
          derivedFrom,
          JSON.stringify([...results, ...stepped.value.messages]),
          derivedFromConnections,
        );
        // A Notice's or Briefing's text is the model's own and may restate what it read, so it is sealed like the transcript.
        const kept: StoredCall[] = [];
        for (const [i, call] of calls.entries()) {
          if ("writeDraft" in call) {
            const { writeDraft, ...rest } = call;
            const { arguments: toolArguments, ...write } = writeDraft;
            const sealed = await derived.seal(
              tx,
              writeArgumentsId(runId, n, i + 1),
              derivedFrom,
              JSON.stringify(toolArguments),
              derivedFromConnections,
            );
            if (!sealed) return goneNow();
            kept.push({
              ...rest,
              write: {
                ...write,
                arguments: {
                  content: Buffer.from(sealed.content).toString("base64"),
                  contentKey: sealed.contentKey
                    ? Buffer.from(sealed.contentKey).toString("base64")
                    : null,
                  derivedFrom: sealed.derivedFrom,
                  derivedFromConnections,
                },
              },
            });
            continue;
          }
          if ("noticeText" in call) {
            const { noticeText, ...rest } = call;
            const text = await derived.seal(
              tx,
              noticeTextId(runId),
              derivedFrom,
              noticeText,
              derivedFromConnections,
            );
            if (!text) return goneNow();
            kept.push({
              ...rest,
              notice: {
                content: Buffer.from(text.content).toString("base64"),
                contentKey: text.contentKey
                  ? Buffer.from(text.contentKey).toString("base64")
                  : null,
                derivedFrom: text.derivedFrom,
                derivedFromConnections,
              },
            });
            continue;
          }
          if ("briefingDraft" in call) {
            const { briefingDraft, ...rest } = call;
            const text = await derived.seal(
              tx,
              briefingTextId(runId),
              derivedFrom,
              briefingDraft.text,
              derivedFromConnections,
            );
            if (!text) return goneNow();
            kept.push({
              ...rest,
              briefing: {
                text: {
                  content: Buffer.from(text.content).toString("base64"),
                  contentKey: text.contentKey
                    ? Buffer.from(text.contentKey).toString("base64")
                    : null,
                  derivedFrom: text.derivedFrom,
                  derivedFromConnections,
                },
                items: briefingDraft.items,
              },
            });
            continue;
          }
          kept.push(call);
        }
        if (!sealedParts || !transcript) return goneNow();
        await tx.runStep.update({
          where: { runId_n: { runId, n } },
          data: {
            answered,
            partsContent: sealedParts.content,
            partsKey: sealedParts.contentKey,
            transcriptContent: transcript.content,
            transcriptKey: transcript.contentKey,
            derivedFrom,
            derivedFromConnections,
            connectionsRead,
            calls: kept as object[],
            handles: turn.handled(),
            citations: [...turn.citations],
          },
        });
        await recordEvents(tx, { runId, studentId: run.studentId }, [
          ...(stepped.value.toolResults.length > integrationReads.length
            ? [{ key: `read:${n}`, type: "read" as const, detail: readEvent }]
            : []),
          ...integrationReadEvents(
            n,
            readable,
            integrationReads,
            unavailable.filter((c) => !flagged.has(c.id)),
          ),
        ]);
        return answered;
      });
      if (stored === "ended") return { status: "refused", reason: "run_ended" };
      if (typeof stored === "object")
        return { status: "refused", reason: stored.gone };
      return outcome(stored, calls);
    },

    /**
     * Performs step `n`'s Action calls through the gate, in order, each under the key `runId:n:call`, so a repeat
     * returns what the gate recorded and never acts twice. A write through a Connection goes with every Connection the
     * Run read so far (taint). Stops at an Unconfirmed one: only the student resolves it, and the Run acts on nothing
     * after it.
     */
    async act(runId: string, n: number): Promise<{ unconfirmed: boolean }> {
      const p = principal.fromRun(runId);
      const step = await withOwner(db, p, (tx) =>
        tx.runStep.findUniqueOrThrow({
          where: { runId_n: { runId, n } },
          select: { calls: true, studentId: true, connectionsRead: true },
        }),
      );
      // Each call's outcome goes into the Verlauf once the gate decided it; a repeat writes nothing twice.
      const record = (i: number, detail: Omit<ActionEvent, "step" | "call">) =>
        withOwner(db, p, (tx) =>
          recordEvents(tx, { runId, studentId: step.studentId }, [
            {
              key: `action:${n}:${i + 1}`,
              type: "action",
              detail: { step: n, call: i + 1, ...detail },
            },
          ]),
        );
      for (const [i, call] of (
        (step.calls as StoredCall[] | null) ?? []
      ).entries()) {
        if (startsArtifact(call)) {
          await startArtifact({ runId, studentId: step.studentId }, n, i, call);
          continue;
        }
        if (sendsNotice(call)) {
          await notify({ runId, studentId: step.studentId }, n, i, call);
          continue;
        }
        if (writesBriefing(call)) {
          await writeBriefing({ runId, studentId: step.studentId }, n, i, call);
          continue;
        }
        if ("write" in call) {
          const {
            arguments: sealed,
            label: _,
            integrationName: __,
            ...plain
          } = call.write;
          // Opened only to perform it; gone with its Connection, nothing is asked.
          const opened = await withOwner(db, p, (tx) =>
            derived.open(
              tx,
              writeArgumentsId(runId, n, i + 1),
              sealedOf(
                Uint8Array.from(Buffer.from(sealed.content, "base64")),
                sealed.contentKey === null
                  ? null
                  : Uint8Array.from(Buffer.from(sealed.contentKey, "base64")),
                sealed.derivedFrom,
                sealed.derivedFromConnections ?? [],
              ),
            ),
          );
          // An Integration write names no work and no time.
          const writeFields = {
            kind: "integration.call",
            workId: null,
            start: null,
            end: null,
          };
          if (opened.text === null) {
            await record(i, {
              capability: call.toolName,
              actionId: null,
              ...writeFields,
              outcome: "refused",
              refusal: "not_owner",
              brokenPreferences: [],
            });
            continue;
          }
          const outcome = await delegation.perform(p, {
            key: `${runId}:${n}:${i + 1}`,
            intent: {
              kind: "integration.call",
              ...plain,
              arguments: JSON.parse(opened.text),
            },
            connectionsRead: step.connectionsRead,
          });
          await record(i, {
            capability: call.toolName,
            actionId: outcome.actionId,
            ...writeFields,
            outcome: outcome.status,
            refusal: outcome.status === "refused" ? outcome.reason : null,
            brokenPreferences: [],
          });
          if (outcome.status === "unconfirmed") return { unconfirmed: true };
          continue;
        }
        if (!("intent" in call)) {
          await record(i, {
            capability: call.toolName,
            actionId: null,
            kind: null,
            workId: null,
            start: null,
            end: null,
            outcome: "refused",
            refusal: "invalid",
            brokenPreferences: [],
          });
          continue;
        }
        const intent = call.intent as {
          kind: string;
          workId?: string;
          studyBlockId?: string;
          start?: string;
          end?: string;
        };
        // A move names only its block, so its work is read before the block can change; the entry keeps it.
        const block =
          !intent.workId && intent.studyBlockId
            ? await withOwner(db, p, (tx) =>
                tx.studyBlock.findUnique({
                  where: { id: intent.studyBlockId },
                  select: { obligationId: true, taskId: true },
                }),
              )
            : null;
        const named = {
          kind: intent.kind,
          workId: intent.workId ?? block?.taskId ?? block?.obligationId ?? null,
          start: intent.start ?? null,
          end: intent.end ?? null,
        };
        const outcome = await delegation.perform(p, {
          key: `${runId}:${n}:${i + 1}`,
          intent: intentOf(call),
        });
        // A Preference broken under Immer erlaubt is noted on the Action as the gate dispatched it.
        const dispatched =
          outcome.status === "refused"
            ? null
            : await withOwner(db, p, (tx) =>
                tx.actionEvent.findFirst({
                  where: { actionId: outcome.actionId, type: "dispatched" },
                  select: { detail: true },
                }),
              );
        await record(i, {
          capability: call.toolName,
          actionId: outcome.actionId,
          ...named,
          outcome: outcome.status,
          refusal: outcome.status === "refused" ? outcome.reason : null,
          brokenPreferences:
            (
              dispatched?.detail as {
                brokenPreferences?: ActionEvent["brokenPreferences"];
              } | null
            )?.brokenPreferences ?? [],
        });
        if (outcome.status === "unconfirmed") return { unconfirmed: true };
      }
      return { unconfirmed: false };
    },

    /**
     * Ends the student's Run: its status, when it ended, why it did not simply finish, and, when done, the model's
     * final message as its summary, sealed under every Source the Run read. The transcript is dropped. A Run that ends
     * with Approvals open raises one Intervention for them (ADR-0006). If its Budget Paused its Agent, the Agent's
     * Schedule is paused too. Ending it again, or a Run that was never recorded, changes nothing more.
     */
    async finish(
      { runId, studentId }: { runId: string; studentId: string },
      end: RunEnd,
    ) {
      const student = principal.fromSession({ studentId });
      const agentId = await withOwner(db, student, async (tx) => {
        await tx.$executeRaw`SELECT 1 FROM "run" WHERE "id" = ${runId} FOR UPDATE`;
        const run = await tx.run.findUnique({
          where: { id: runId },
          include: {
            steps: {
              where: { partsContent: { not: null } },
              orderBy: { n: "desc" },
              take: 1,
            },
          },
        });
        if (run?.status !== "running") return run?.agentId ?? null;
        const endedAt = clock.now();
        const last = run.steps[0];
        const transcript =
          end.status === "done" && last?.answered && last.transcriptContent
            ? (
                await derived.open(
                  tx,
                  `${runId}:${last.n}:transcript`,
                  sealedOf(
                    last.transcriptContent,
                    last.transcriptKey,
                    last.derivedFrom,
                    last.derivedFromConnections,
                  ),
                )
              ).text
            : null;
        const text = transcript
          ? summaryOf(finalText(JSON.parse(transcript)))
          : "";
        const summary = text
          ? await derived.seal(
              tx,
              `${runId}:summary`,
              last!.derivedFrom,
              text,
              last!.derivedFromConnections,
            )
          : null;
        await tx.run.update({
          where: { id: runId },
          data: {
            status: end.status,
            endedAt,
            stopReason: end.status === "done" ? null : (end.reason ?? null),
            summaryContent: summary?.content ?? null,
            summaryKey: summary?.contentKey ?? null,
            derivedFrom: summary?.derivedFrom ?? [],
            derivedFromConnections: summary?.derivedFromConnections ?? [],
          },
        });
        await tx.runStep.updateMany({
          where: { runId },
          data: { transcriptContent: null, transcriptKey: null },
        });
        await raiseForEndedRun(tx, { runId, studentId }, endedAt);
        return run.agentId;
      });
      // Outside the transaction, and again when ending it again: its Budget may have Paused the Agent during the Run.
      if (agentId) await agents.syncBudgetPause(student, agentId);
    },

    /**
     * The Run as the student may see it: status, trigger, start and end, why it stopped, its summary, and each step's
     * tool calls. Null when it is not the student's; the summary and a step's parts are null once a Source they were
     * drawn from is deleted or a Connection Disconnected, and `summaryGoneReason` and a step's `gone` say which.
     */
    async view(p: Principal, runId: string) {
      return withOwner(db, p, async (tx) => {
        const run = await tx.run.findUnique({
          where: { id: runId },
          include: {
            steps: {
              where: { partsContent: { not: null } },
              orderBy: { n: "asc" },
            },
          },
        });
        if (!run?.status) return null;
        const summary = run.summaryContent
          ? await derived.open(
              tx,
              `${runId}:summary`,
              sealedOf(
                run.summaryContent,
                run.summaryKey,
                run.derivedFrom,
                run.derivedFromConnections,
              ),
            )
          : null;
        return {
          id: run.id,
          status: run.status as RunEnd["status"] | "running",
          trigger: run.trigger as "schedule" | "manual",
          startedAt: run.startedAt,
          endedAt: run.endedAt,
          stopReason: run.stopReason,
          summary: summary?.text ?? null,
          summaryGoneReason: summary?.gone ?? null,
          steps: await Promise.all(
            run.steps.map(async (step) => {
              const { text: parts, gone } = await derived.open(
                tx,
                `${runId}:${step.n}:parts`,
                sealedOf(
                  step.partsContent!,
                  step.partsKey,
                  step.derivedFrom,
                  step.derivedFromConnections,
                ),
              );
              return {
                n: step.n,
                parts:
                  parts === null ? null : (JSON.parse(parts) as RunStepPart[]),
                gone,
              };
            }),
          ),
        };
      });
    },
  };
}
export type AgentRuns = ReturnType<typeof createAgentRuns>;
