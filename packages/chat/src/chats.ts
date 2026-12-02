import { randomUUID } from "node:crypto";
import type { Answerer } from "@nunio/ai";
import type { Artifacts } from "@nunio/artifacts";
import type { PrismaClient } from "@nunio/db";
import type { Delegation, Principal, Transaction } from "@nunio/delegation";
import { maxGrantedWrites, withOwner } from "@nunio/delegation";
import type { IntegrationReads } from "@nunio/integrations";
import { offeredDefinition } from "@nunio/integrations";
import type { SourceKeys } from "@nunio/keys";
import type {
  Citation,
  GoneReason,
  KnowledgeReader,
  Provenance,
} from "@nunio/knowledge";
import { createDerivedText, definitely } from "@nunio/knowledge";
import type { Plan } from "@nunio/planning";
import type { Understanding } from "@nunio/understanding";
import type { ModelMessage, UIMessageChunk } from "ai";
import { agendaTool } from "./agenda.js";
import { chatContext } from "./context.js";
import { courseFactsTool } from "./course-facts.js";
import { historyFrom, historyTurns } from "./history.js";
import type { ReadableTool } from "./integration-reads.js";
import {
  integrationReadTools,
  modelToolName,
  unavailableLine,
} from "./integration-reads.js";
import type { WritableTool } from "./integration-writes.js";
import { integrationWriteTools } from "./integration-writes.js";
import type { ChatPart } from "./parts.js";
import { isProposal, partsFrom } from "./parts.js";
import type { ArtifactStart } from "./practice.js";
import { startArtifactTool } from "./practice.js";
import type { Proposal } from "./proposals.js";
import {
  approveProposal,
  intentOf,
  proposeStudyBlockMoveTool,
  proposeStudyBlockRemoveTool,
  proposeStudyBlockTool,
  proposeTaskReopenTool,
  proposeTaskTool,
} from "./proposals.js";
import { retryRateLimited } from "./retry.js";
import { searchTool } from "./search.js";
import { createTurn } from "./turn.js";
import type { TurnStops } from "./turn-stops.js";
import { turnStops } from "./turn-stops.js";

/** Whether a tool call waits for the student: approval asked, and not yet answered. */
function awaitsApproval(messages: readonly ModelMessage[]) {
  const asked = new Set<string>();
  const answered = new Set<string>();
  for (const message of messages)
    if (Array.isArray(message.content))
      for (const part of message.content as {
        type: string;
        approvalId?: string;
      }[]) {
        if (part.type === "tool-approval-request") asked.add(part.approvalId!);
        if (part.type === "tool-approval-response")
          answered.add(part.approvalId!);
      }
  return [...asked].some((id) => !answered.has(id));
}

/** The name the model called a proposal's tool by. */
const toolNameOf = (proposal: Extract<ChatPart, { approvalId: string }>) =>
  proposal.type === "tool-integrationCall"
    ? modelToolName(proposal.integration.key, proposal.tool.name)
    : proposal.type.slice("tool-".length);

/** At most this many model steps answer one question; the last one must answer (ADR-0019). */
const maxSteps = 6;

/** How long one model step may take, not counting the writes it waits on (ADR-0028). */
const stepMs = 120_000;
/** How long a step may wait on one write at most: the gate's 60 s for it, then recording it. */
const writeMs = 70_000;

/** nunio's line ending an answer cut short after a write, which is saved so the write shows with it (ADR-0028). */
export const cutShortLine =
  "Die Antwort wurde hier abgebrochen. Was nunio bis dahin ausgeführt hat, steht oben.";

/**
 * The answer's parts as saved: every write taken on a Grant shown, even one whose output never streamed because its
 * step failed, and nunio's line last when the turn was cut short.
 */
function savedParts(
  parts: ChatPart[],
  performed: readonly Extract<ChatPart, { type: "tool-integrationWrite" }>[],
  cutShort: boolean,
): ChatPart[] {
  const shown = new Set(
    parts.flatMap((part) => ("toolCallId" in part ? [part.toolCallId] : [])),
  );
  return [
    ...parts,
    ...performed.filter((write) => !shown.has(write.toolCallId)),
    ...(cutShort ? [{ type: "text" as const, text: cutShortLine }] : []),
  ];
}

export type ChatMessage = {
  id: string;
  role: "student" | "assistant";
  /** Null once a Source it drew on is deleted or a Connection it drew on is Disconnected: its wording is shredded. */
  text: string | null;
  /** Why the text is gone; null while it can be read. */
  gone: GoneReason | null;
  reasoning?: string;
  /** The answer's reasoning, tool calls and text in order; empty once withdrawn. */
  parts: ChatPart[];
  citations: { tag: string; provenance: Provenance | "gone" }[];
  /** The Model Catalog entry that wrote an answer; null for questions and older answers. */
  model: { key: string; name: string } | null;
  createdAt: string;
};

/** A step of answering a question, timed by `ask`. */
export type AskStep = "history" | "generation" | "persistence";

/** The student worked in the Chat at `at` themselves (GLOSSARY: Last Activity). */
function recordLastActivity(tx: Transaction, chatId: string, at: Date) {
  return tx.chat.update({
    where: { id: chatId },
    data: { lastActivityAt: at },
  });
}

/** Where a page of `list` continues: after this Chat. */
export type ChatCursor = { lastActivityAt: Date; id: string };

/** Chats: an explicit selection of Courses and Sources, and questions answered only from it. */
export function createChats({
  db,
  keys,
  reader,
  delegation,
  integrations,
  plan,
  clock,
  artifacts,
  understanding,
  startArtifactRun,
  stepTimeoutMs = stepMs,
}: {
  db: PrismaClient;
  keys: SourceKeys;
  reader: KnowledgeReader;
  delegation: Delegation;
  /** Reads through the Connections a Chat may read. */
  integrations: Pick<IntegrationReads, "open">;
  plan: Pick<Plan, "timeZone" | "view" | "check">;
  clock: { now(): Date };
  artifacts: Pick<Artifacts, "request" | "list">;
  understanding: Pick<Understanding, "levels">;
  /** Starts an Artifact's Run, which then makes it; an API adapter over Temporal. */
  startArtifactRun: (runId: string) => Promise<void>;
  /** How long one model step may take, not counting the writes it waits on; a test seam. */
  stepTimeoutMs?: number;
}) {
  const derived = createDerivedText(keys);
  async function resolve(p: Principal, citations: Citation[]) {
    const provenance = await reader.cite(
      p,
      citations.map((citation) => citation.cite),
    );
    return citations.map(({ tag, cite }) => ({
      tag,
      provenance: provenance.get(cite) ?? ("gone" as const),
    }));
  }
  /**
   * The Chat's recent messages, decrypted, as the history the next answer is given, and whether it selected
   * anything to search; null when the Chat is gone.
   */
  async function earlier(p: Principal, chatId: string) {
    const recent = await withOwner(db, p, async (tx) => {
      const chat = await tx.chat.findUnique({
        where: { id: chatId },
        select: { _count: { select: { courses: true, sources: true } } },
      });
      if (!chat) return null;
      const rows = await tx.chatMessage.findMany({
        where: { chatId },
        orderBy: [{ createdAt: "desc" }, { role: "desc" }],
        take: historyTurns * 2,
      });
      const messages = await Promise.all(
        rows.reverse().map(async (row) => {
          const { text } = await derived.open(tx, row.id, row);
          const parts =
            text !== null && row.partsContent
              ? (
                  await derived.open(tx, `${row.id}:parts`, {
                    content: row.partsContent,
                    contentKey: row.partsKey,
                    derivedFrom: row.derivedFrom,
                    derivedFromConnections: row.derivedFromConnections,
                  })
                ).text
              : null;
          return {
            role: row.role as ChatMessage["role"],
            text,
            derivedFrom: row.derivedFrom,
            derivedFromConnections: row.derivedFromConnections,
            proposals: parts
              ? (JSON.parse(parts) as ChatPart[]).filter(isProposal)
              : [],
            starts: parts
              ? (JSON.parse(parts) as ChatPart[]).flatMap((part) =>
                  part.type === "tool-startPracticeSet" ||
                  part.type === "tool-startFlashcards"
                    ? [part.output]
                    : [],
                )
              : [],
            granted: parts
              ? (JSON.parse(parts) as ChatPart[]).flatMap((part) =>
                  part.type === "tool-integrationWrite" ? [part.output] : [],
                )
              : [],
          };
        }),
      );
      // Writes sent on a Grant for an answer not saved: its turn still runs, or was cut off (ADR-0028).
      const sent = await tx.action.findMany({
        where: {
          kind: "integration.call",
          key: { startsWith: `${chatId}:` },
          grantId: { not: null },
        },
        orderBy: { createdAt: "asc" },
        select: { key: true, args: true, status: true },
      });
      const saved = new Set(
        (
          await tx.chatMessage.findMany({
            where: { id: { in: sent.map((a) => a.key.split(":")[1]!) } },
            select: { id: true },
          })
        ).map((row) => row.id),
      );
      const unsaved = sent.filter((a) => !saved.has(a.key.split(":")[1]!));
      const tools = unsaved.length
        ? await tx.integrationTool.findMany({
            where: {
              integrationKey: {
                in: unsaved.map(
                  (a) => (a.args as { integrationKey: string }).integrationKey,
                ),
              },
            },
            select: {
              name: true,
              label: true,
              integration: { select: { key: true, name: true } },
            },
          })
        : [];
      const pending = unsaved.map((a) => {
        const { integrationKey, toolName } = a.args as {
          integrationKey: string;
          toolName: string;
        };
        const tool = tools.find(
          (t) => t.integration.key === integrationKey && t.name === toolName,
        );
        return `"${tool?.label ?? toolName}" in ${tool?.integration.name ?? integrationKey}: ${a.status}`;
      });
      // The Courses a Plan includes: not rejected, merged or Archived.
      const courses = await tx.course.findMany({
        where: { status: { in: ["proposed", "accepted"] }, archivedAt: null },
        orderBy: { createdAt: "asc" },
        select: { id: true, title: true, code: true, semester: true },
      });
      return {
        messages,
        courses,
        selected: chat._count.courses + chat._count.sources > 0,
        pending,
      };
    });
    if (!recent) return null;
    const [lines, made] = await Promise.all([
      proposalLines(
        p,
        recent.messages.flatMap((message) => message.proposals),
      ),
      recent.messages.some((message) => message.starts.length)
        ? artifacts.list(p, {})
        : [],
    ]);
    const states = {
      making: "still being made",
      ready: "ready",
      failed: "failed",
    } as const;
    const startLine = (
      start: (typeof recent.messages)[number]["starts"][number],
    ) =>
      `(You started ${start.kind === "practice_set" ? "a practice set" : "flashcards"} on ${start.topics} Topic${start.topics === 1 ? "" : "s"}: ${(() => {
        const status = made.find((a) => a.id === start.artifactId)?.status;
        return status ? states[status] : "it could not be started";
      })()}.)`;
    return {
      // Each earlier proposal follows its answer as a line, with what became of it (ADR-0019, "History").
      ...historyFrom(
        recent.messages.map(({ proposals, starts, granted, ...message }) => ({
          ...message,
          text:
            message.text === null ||
            !(proposals.length || starts.length || granted.length)
              ? message.text
              : [
                  message.text,
                  ...granted.map((write) =>
                    write.granted
                      ? `(You performed "${write.tool.label}" in ${write.integration.name} without asking, as the student always allows it: ${write.outcome}.)`
                      : `(You called "${write.tool.label}" in ${write.integration.name}, but nunio did not send it.)`,
                  ),
                  ...proposals.map((part) => lines.get(part.key)!),
                  ...starts.map(startLine),
                ]
                  .filter(Boolean)
                  .join("\n\n"),
        })),
      ),
      courses: recent.courses,
      selected: recent.selected,
      /** Writes sent for an answer of this Chat that isn't saved, as lines for the model. */
      unsavedWrites: recent.pending,
    };
  }
  /** One line per earlier proposal, by its key: what was proposed, and where its Action stands now. */
  async function proposalLines(
    p: Principal,
    proposals: Extract<ChatPart, { approvalId: string }>[],
  ) {
    if (!proposals.length) return new Map<string, string>();
    const [records, view, timeZone] = await Promise.all([
      delegation.history(p, { keys: proposals.map((part) => part.key) }),
      plan.view(p),
      plan.timeZone(p),
    ]);
    const now = clock.now();
    /** An instant as YYYY-MM-DDTHH:MM in the student's time zone, as the model gives times. */
    const local = (instant: string | Date) =>
      new Intl.DateTimeFormat("en-CA", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      })
        .format(new Date(instant))
        .replace(", ", "T");
    return new Map(
      proposals.map((part) => {
        const record = records.find((r) => r.key === part.key);
        const status = !record
          ? "it could not be asked"
          : record.approval?.decision === "denied"
            ? "denied by the student"
            : record.status === "awaiting_approval"
              ? record.approval && record.approval.expiresAt <= now
                ? "expired unanswered"
                : "still waiting for the student's approval"
              : record.status === "done"
                ? "approved and done"
                : record.status === "refused"
                  ? `not performed (${record.refusal})`
                  : "approved, but not confirmed to have taken effect";
        if (part.type === "tool-integrationCall")
          return [
            part.key,
            `(You asked the student to approve "${part.tool.label}" in ${part.integration.name}: ${record?.status === "failed" ? "approved, but it failed" : status}.)`,
          ] as const;
        const args = (record?.args ?? {}) as {
          workId?: string;
          studyBlockId?: string;
          taskId?: string;
          title?: string;
          start?: string;
          end?: string;
        };
        const workId =
          args.workId ??
          args.taskId ??
          view.studyBlocks.find((b) => b.id === args.studyBlockId)?.work.id;
        const title =
          args.title ??
          view.tasks.find((t) => t.id === workId)?.title ??
          view.obligations.find((o) => o.id === workId)?.title ??
          "work that is gone";
        const what = {
          "tool-proposeStudyBlock": "add a Study Block",
          "tool-proposeStudyBlockMove": "move the Study Block",
          "tool-proposeStudyBlockRemove": "remove the Study Block",
          "tool-proposeTask": "add the Task",
          "tool-proposeTaskReopen": "reopen the Task",
        }[part.type];
        // A removal names the block where it was, from the Action, since the model gave no time (ADR-0021).
        const when =
          "start" in part.input
            ? ` at ${part.input.start}–${part.input.end.slice(11)}`
            : args.start && args.end
              ? ` at ${local(args.start)}–${local(args.end).slice(11)}`
              : "";
        return [
          part.key,
          `(You proposed to ${what} for "${title}"${when}: ${status}.)`,
        ] as const;
      }),
    );
  }
  /**
   * The read and write tools of the Connections the Chat may use: selected, Connected, and through an offered
   * Integration. Email offers only its reads, its search naming only the folders the student picked; its writes join
   * with their own slice (#299).
   */
  async function connectionTools(
    p: Principal,
    chatId: string,
  ): Promise<{
    readable: ReadableTool[];
    writable: WritableTool[];
    /** The Integrations of selected Connections that Need reconnection, by name: they stay selected, without tools. */
    unavailable: string[];
  }> {
    const unavailable = await withOwner(db, p, (tx) =>
      tx.chatConnection.findMany({
        where: {
          chatId,
          connection: {
            state: "needs_reconnection",
            integration: { status: "offered" },
          },
        },
        orderBy: { connection: { integrationKey: "asc" } },
        select: {
          connection: { select: { integration: { select: { name: true } } } },
        },
      }),
    );
    const selected = await withOwner(db, p, (tx) =>
      tx.chatConnection.findMany({
        where: {
          chatId,
          connection: {
            state: "connected",
            integration: { status: "offered" },
          },
        },
        orderBy: { connection: { integrationKey: "asc" } },
        select: {
          connection: {
            select: {
              id: true,
              folders: true,
              integration: {
                select: {
                  key: true,
                  name: true,
                  logo: true,
                  kind: true,
                  tools: {
                    where: {
                      class: { in: ["read", "write", "write_always_asked"] },
                      withheldAt: null,
                    },
                    orderBy: { name: "asc" },
                  },
                },
              },
            },
          },
        },
      }),
    );
    const tools = selected.flatMap(
      ({ connection: { id, folders, integration } }) =>
        integration.tools
          // Email's Chat-only email.submit comes with handing in by email, offered only where it can hand in.
          .filter((tool) => integration.kind !== "email" || !tool.chatOnly)
          .map((tool) => {
            const definition = tool.definition as ReadableTool["definition"];
            return {
              connectionId: id,
              integration: {
                key: integration.key,
                name: integration.name,
                logo: integration.logo,
              },
              name: tool.name,
              label: tool.label,
              class: tool.class,
              headlineArgument: tool.headlineArgument,
              definition: offeredDefinition(
                { kind: integration.kind, folders },
                { name: tool.name, definition },
              ),
              definitionHash: tool.definitionHash,
            };
          }),
    );
    return {
      readable: tools.flatMap(({ class: kind, integration, ...tool }) =>
        kind === "read"
          ? [
              {
                connectionId: tool.connectionId,
                integration: { key: integration.key, name: integration.name },
                name: tool.name,
                label: tool.label,
                definition: tool.definition,
              },
            ]
          : [],
      ),
      writable: tools.filter((tool) => tool.class !== "read"),
      unavailable: unavailable.map(
        ({ connection }) => connection.integration.name,
      ),
    };
  }
  /** The student's Connections to these Integrations, by id; null if any of them is missing. */
  async function connectionIds(
    tx: Transaction,
    integrationKeys: readonly string[],
  ) {
    const keys = [...new Set(integrationKeys)];
    const rows = await tx.connection.findMany({
      where: { integrationKey: { in: keys } },
      select: { id: true },
    });
    return rows.length === keys.length ? rows.map((row) => row.id) : null;
  }
  /**
   * What answering in a Chat needs: its history, the context message, and this turn's tools. Each write the turn asks
   * is its answer's n-th Action, `chatId:answerId:n`, numbered by one counter as it is made.
   */
  async function turnFor(
    p: Principal,
    chatId: string,
    answerId: string = randomUUID(),
    stops: Pick<TurnStops, "write"> = turnStops(undefined, {
      stepMs: stepTimeoutMs,
    }),
  ) {
    const [
      history,
      timeZone,
      { readable, writable, unavailable },
      earlierReads,
    ] = await Promise.all([
      earlier(p, chatId),
      plan.timeZone(p),
      connectionTools(p, chatId),
      // Read in earlier turns: taint lasts for the rest of the Chat.
      withOwner(db, p, (tx) =>
        tx.chatConnectionRead.findMany({
          where: { chatId },
          orderBy: { connectionId: "asc" },
          select: { connectionId: true },
        }),
      ),
    ]);
    if (!history) return null;
    const dated = chatContext(clock.now(), timeZone, history.courses);
    // A selected Connection that Needs reconnection offers no tools, and the model is told so.
    const context = unavailable.length
      ? { ...dated, text: `${dated.text}\n${unavailableLine(unavailable)}` }
      : dated;
    const turn = createTurn();
    for (const { connectionId } of earlierReads)
      turn.connectionsRead.add(connectionId);
    const started: { current?: ArtifactStart; claimed?: boolean } = {};
    const reads = integrationReadTools(turn, integrations, p, readable);
    const tools = {
      // A Chat with nothing selected has nothing to search, nor Topics to practise.
      ...(history.selected
        ? {
            searchMaterial: searchTool(turn, reader, p, { chatId }),
            startPracticeSet: startArtifactTool("practice_set", turn, {
              reader,
              p,
              chatId,
              started,
            }),
            startFlashcards: startArtifactTool("flashcards", turn, {
              reader,
              p,
              chatId,
              started,
            }),
          }
        : {}),
      agenda: agendaTool(turn, {
        reader,
        plan,
        p,
        timeZone,
        courses: context.courses,
      }),
      // Without Courses there is none to read, and the model would only guess handles.
      ...(context.courses.size
        ? {
            courseFacts: courseFactsTool(turn, {
              reader,
              understanding,
              artifacts,
              p,
              timeZone,
              courses: context.courses,
            }),
          }
        : {}),
      proposeStudyBlock: proposeStudyBlockTool(),
      proposeStudyBlockMove: proposeStudyBlockMoveTool(),
      proposeStudyBlockRemove: proposeStudyBlockRemoveTool(),
      proposeTask: proposeTaskTool(),
      proposeTaskReopen: proposeTaskReopenTool(),
      ...reads.tools,
    };
    /** Proposals that passed the Plan's rules, and Integration writes, by tool call, asked once the answer is saved. */
    const proposals = new Map<string, Proposal>();
    /** The turn's Action key of each tool call that has one, by tool call: written inline or asked, in one count. */
    const keyed = new Map<string, string>();
    const keyFor = (toolCallId: string) => {
      let key = keyed.get(toolCallId);
      if (!key) {
        key = `${chatId}:${answerId}:${keyed.size}`;
        keyed.set(toolCallId, key);
      }
      return key;
    };
    const writes = integrationWriteTools(turn, proposals, writable, tools, {
      p,
      delegation,
      keyFor,
      stops,
    });
    const approve = approveProposal(turn, {
      plan,
      p,
      timeZone,
      proposals,
      courses: context.courses,
    });
    /** The key of each proposal held, by tool call, in the order the turn made them. */
    const keys = new Map<string, string>();
    const asking =
      <Input, Status extends { type: string } | undefined>(
        approval: (
          input: Input,
          options: { toolCallId: string },
        ) => Status | Promise<Status>,
      ) =>
      async (input: Input, options: { toolCallId: string }) => {
        const status = await approval(input, options);
        if (status?.type === "user-approval")
          keys.set(options.toolCallId, keyFor(options.toolCallId));
        return status;
      };
    const toolApproval = {
      proposeStudyBlock: asking(approve.create),
      proposeStudyBlockMove: asking(approve.move),
      proposeStudyBlockRemove: asking(approve.remove),
      proposeTask: asking(approve.task),
      proposeTaskReopen: asking(approve.reopen),
      ...Object.fromEntries(
        Object.entries(writes.toolApproval).map(([name, approval]) => [
          name,
          asking(approval),
        ]),
      ),
    };
    return {
      history,
      context,
      turn,
      tools: { ...tools, ...writes.tools },
      proposals,
      keys,
      toolApproval,
      started,
      closeReads: reads.close,
      dispatched: writes.dispatched,
      performed: writes.performed,
      /** The Connections earlier turns read, already saved for the Chat. */
      readEarlier: new Set(earlierReads.map((row) => row.connectionId)),
    };
  }
  /** The saved answers of a Chat, newest first, with their parts opened. */
  async function answers(p: Principal, chatId: string) {
    return withOwner(db, p, async (tx) => {
      const rows = await tx.chatMessage.findMany({
        where: { chatId, role: "assistant", partsContent: { not: null } },
        orderBy: { createdAt: "desc" },
      });
      return Promise.all(
        rows.map(async (row) => {
          const { text: parts } = await derived.open(tx, `${row.id}:parts`, {
            content: row.partsContent!,
            contentKey: row.partsKey,
            derivedFrom: row.derivedFrom,
            derivedFromConnections: row.derivedFromConnections,
          });
          return {
            id: row.id,
            derivedFrom: row.derivedFrom,
            derivedFromConnections: row.derivedFromConnections,
            parts: parts === null ? [] : (JSON.parse(parts) as ChatPart[]),
          };
        }),
      );
    });
  }
  return {
    /** The proposal a Chat's answer asked under `approvalId`, with the Action key it was asked as. */
    async proposal(p: Principal, chatId: string, approvalId: string) {
      for (const answer of await answers(p, chatId))
        for (const part of answer.parts)
          if (isProposal(part) && part.approvalId === approvalId)
            return { answerId: answer.id, ...part };
      return null;
    },
    /**
     * Has the model tell the student how their decisions on one answer's proposals went, in a new answer of its own
     * (ADR-0019). It is given the Chat's history, the proposals it made and each one's outcome, and may call no tool.
     */
    async report(
      p: Principal,
      chatId: string,
      outcomes: { approvalId: string; outcome: string }[],
      answerer: Answerer,
      options: {
        signal?: AbortSignal;
        write?: (chunk: UIMessageChunk) => void;
        /** The ID for the recorded answer, when the caller already shows it. */
        id?: string;
        /**
         * The decisions sent a write: the report then runs to its end whatever the request does, and is saved cut
         * short if its step fails, so the write shows with it (ADR-0028).
         */
        wrote?: boolean;
        /** When the report must end; after a write it is then saved cut short. */
        deadline?: AbortSignal;
      } = {},
    ) {
      const signal = options.wrote ? undefined : options.signal;
      const [setUp, ...proposals] = await Promise.all([
        turnFor(p, chatId),
        ...outcomes.map((o) => this.proposal(p, chatId, o.approvalId)),
      ]);
      const found = proposals.flatMap((proposal) =>
        proposal ? [proposal] : [],
      );
      if (!setUp || found.length === 0 || found.length < outcomes.length)
        return { status: "gone" } as const;
      const { history, context, tools } = setUp;
      const answered = (await answers(p, chatId)).find(
        (answer) => answer.id === found[0]!.answerId,
      )!;
      const messages: ModelMessage[] = [
        ...history.turns.flatMap((turn): ModelMessage[] => [
          { role: "user", content: turn.question },
          { role: "assistant", content: turn.answer },
        ]),
        { role: "user", content: context.text },
        {
          role: "assistant",
          content: found.map((proposal) => ({
            type: "tool-call" as const,
            toolCallId: proposal.toolCallId,
            toolName: toolNameOf(proposal),
            input: proposal.input,
          })),
        },
        {
          role: "tool",
          content: found.map((proposal, n) => ({
            type: "tool-result" as const,
            toolCallId: proposal.toolCallId,
            toolName: toolNameOf(proposal),
            output: { type: "text" as const, value: outcomes[n]!.outcome },
          })),
        },
      ];
      const chunks: UIMessageChunk[] = [];
      const input = { messages, tools, last: true };
      const stepped = await retryRateLimited(
        () =>
          delegation.meter(
            p,
            { microUsd: answerer.estimateMicroUsd(input) },
            (deadline) =>
              definitely(() =>
                answerer.step(input, {
                  signal: AbortSignal.any([
                    deadline,
                    ...(signal ? [signal] : []),
                    ...(options.deadline ? [options.deadline] : []),
                  ]),
                  write: (chunk) => {
                    chunks.push(chunk);
                    options.write?.(chunk);
                  },
                }),
              ),
          ),
        signal,
      ).catch((error: unknown) => {
        if (!options.wrote) throw error;
        console.error(
          JSON.stringify({
            msg: "chat report cut short after a write",
            error: String(error),
          }),
        );
        return null;
      });
      if (stepped?.status === "refused" && !options.wrote) return stepped;
      const parts = savedParts(
        await partsFrom(chunks, new Set(), () => undefined),
        [],
        stepped?.status !== "ok",
      );
      const text = parts
        .flatMap((part) => (part.type === "text" ? [part.text] : []))
        .join("\n\n");
      // It restates the answer it follows, so it goes with that answer's Sources and Connections.
      const derivedFrom = [
        ...new Set([...answered.derivedFrom, ...history.derivedFrom]),
      ];
      const derivedFromConnections = [
        ...new Set([
          ...answered.derivedFromConnections,
          ...history.derivedFromConnections,
        ]),
      ];
      const id = options.id ?? randomUUID();
      const createdAt = new Date();
      const recorded = await withOwner(db, p, async (tx, studentId) => {
        const sealed = await derived.seal(
          tx,
          id,
          derivedFrom,
          text,
          derivedFromConnections,
        );
        const sealedParts = await derived.seal(
          tx,
          `${id}:parts`,
          derivedFrom,
          JSON.stringify(parts),
          derivedFromConnections,
        );
        if (!sealed || !sealedParts) return null;
        return tx.chatMessage.create({
          data: {
            id,
            chatId,
            studentId,
            role: "assistant",
            ...sealed,
            partsContent: sealedParts.content,
            partsKey: sealedParts.contentKey,
            citations: [],
            modelKey: answerer.modelKey,
            createdAt,
          },
          select: { model: { select: { key: true, name: true } } },
        });
      });
      if (!recorded) return { status: "gone" } as const;
      const message: ChatMessage = {
        id,
        role: "assistant",
        text,
        gone: null,
        parts,
        createdAt: createdAt.toISOString(),
        citations: [],
        model: recorded.model,
      };
      return { status: "ok", message } as const;
    },
    /**
     * The student's Chats with a question, by Last Activity, each titled by the first line of its first question,
     * `limit` at a time. `nextCursor` continues after the last Chat returned and is null on the last page.
     */
    async list(p: Principal, page: { limit: number; cursor?: ChatCursor }) {
      const after = page.cursor;
      return withOwner(db, p, async (tx) => {
        const chats = await tx.chat.findMany({
          where: after
            ? {
                OR: [
                  { lastActivityAt: { lt: after.lastActivityAt } },
                  {
                    lastActivityAt: after.lastActivityAt,
                    id: { lt: after.id },
                  },
                ],
              }
            : { lastActivityAt: { not: null } },
          orderBy: [{ lastActivityAt: "desc" }, { id: "desc" }],
          take: page.limit + 1,
          select: {
            id: true,
            lastActivityAt: true,
            messages: {
              where: { role: "student" },
              orderBy: { createdAt: "asc" },
              take: 1,
              select: {
                id: true,
                content: true,
                contentKey: true,
                derivedFrom: true,
                derivedFromConnections: true,
              },
            },
          },
        });
        const listed = await Promise.all(
          chats.slice(0, page.limit).map(async (chat) => {
            const question = chat.messages[0];
            const text = question
              ? (await derived.open(tx, question.id, question)).text
              : null;
            return {
              id: chat.id,
              title: (text ?? "").trim().split("\n")[0]!,
              lastActivityAt: chat.lastActivityAt!,
            };
          }),
        );
        const last = listed.at(-1);
        return {
          chats: listed,
          nextCursor: chats.length > page.limit && last ? last : null,
        };
      });
    },
    /** Records the student deciding proposals in the Chat as its Last Activity, before nunio reports on them. */
    async decided(p: Principal, chatId: string) {
      await withOwner(db, p, (tx) =>
        recordLastActivity(tx, chatId, new Date()),
      );
    },
    async detail(p: Principal, id: string) {
      const chat = await withOwner(db, p, (tx) =>
        tx.chat.findUnique({
          where: { id },
          select: {
            courses: {
              select: {
                course: { select: { id: true, title: true, code: true } },
              },
            },
            connections: {
              select: { connection: { select: { integrationKey: true } } },
              orderBy: { connection: { integrationKey: "asc" } },
            },
          },
        }),
      );
      if (!chat) return null;
      const messages = await this.messages(p, id);
      return messages
        ? {
            id,
            courses: chat.courses.map(({ course }) => course),
            connections: chat.connections.map(
              ({ connection }) => connection.integrationKey,
            ),
            messages,
          }
        : null;
    },
    /**
     * Switches on exactly these Connections for the Chat, by their Integration's key, and returns them; gone when the
     * Chat or one of the student's Connections is.
     */
    async setConnections(
      p: Principal,
      chatId: string,
      integrationKeys: string[],
    ) {
      return withOwner(db, p, async (tx, studentId) => {
        if (!(await tx.chat.findUnique({ where: { id: chatId } })))
          return { status: "gone" } as const;
        const ids = await connectionIds(tx, integrationKeys);
        if (!ids) return { status: "gone" } as const;
        await tx.chatConnection.deleteMany({ where: { chatId } });
        await tx.chatConnection.createMany({
          data: ids.map((connectionId) => ({
            chatId,
            connectionId,
            studentId,
          })),
        });
        return {
          status: "ok",
          connections: [...new Set(integrationKeys)].sort(),
        } as const;
      });
    },
    async create(
      p: Principal,
      selection: {
        courseIds: string[];
        sourceIds: string[];
        /** The Connections it may read, by their Integration's key; none by default. */
        connections?: string[];
      },
    ) {
      return withOwner(db, p, async (tx, studentId) => {
        // RLS hides another student's rows, so a foreign ID counts as gone like a deleted one.
        const courses = await tx.course.count({
          where: { id: { in: selection.courseIds }, status: { not: "merged" } },
        });
        const sources = await tx.source.count({
          where: { id: { in: selection.sourceIds }, deletedAt: null },
        });
        const connections = await connectionIds(
          tx,
          selection.connections ?? [],
        );
        if (
          courses !== new Set(selection.courseIds).size ||
          sources !== new Set(selection.sourceIds).size ||
          !connections
        )
          return { status: "gone" } as const;
        const chat = await tx.chat.create({
          data: { id: randomUUID(), studentId },
        });
        await tx.chatCourse.createMany({
          data: [...new Set(selection.courseIds)].map((courseId) => ({
            chatId: chat.id,
            courseId,
            studentId,
          })),
        });
        await tx.chatSource.createMany({
          data: [...new Set(selection.sourceIds)].map((sourceId) => ({
            chatId: chat.id,
            sourceId,
            studentId,
          })),
        });
        await tx.chatConnection.createMany({
          data: connections.map((connectionId) => ({
            chatId: chat.id,
            connectionId,
            studentId,
          })),
        });
        return { status: "ok", id: chat.id } as const;
      });
    },
    /** Whether the student already has a message with this ID, in any of their Chats. */
    async hasMessage(p: Principal, id: string) {
      return !!(await withOwner(db, p, (tx) =>
        tx.chatMessage.findUnique({ where: { id }, select: { id: true } }),
      ));
    },
    /**
     * Answers in model steps that may search the Chat's selection (ADR-0019), passing each step's UI message
     * chunks to `write` while they stream, then records the question and the answer.
     */
    async ask(
      p: Principal,
      chatId: string,
      question: string,
      answerer: Answerer,
      options: {
        signal?: AbortSignal;
        write?: (chunk: UIMessageChunk) => void;
        /** IDs for the recorded question and answer, when the caller already shows them. */
        ids?: { question: string; answer: string };
        /** Called with how long each step took, in milliseconds. */
        onStep?: (step: AskStep, ms: number) => void;
        /** When the turn sends no new write, and a turn that wrote is saved cut short (ADR-0028). */
        writesUntil?: AbortSignal;
        /** When any turn must end; one that never wrote then records nothing. */
        deadline?: AbortSignal;
      } = {},
    ) {
      options.signal?.throwIfAborted();
      // The request stops the turn only until it sends a write; from then on it runs to its end (ADR-0028).
      const stops = turnStops(options.signal, {
        stepMs: stepTimeoutMs,
        writesUntil: options.writesUntil,
      });
      let started = performance.now();
      const step = (name: AskStep) => {
        const now = performance.now();
        options.onStep?.(name, now - started);
        started = now;
      };
      // Fixed before the first step, as every write the turn asks is keyed by it.
      const id = options.ids?.answer ?? randomUUID();
      const setUp = await turnFor(p, chatId, id, stops);
      step("history");
      if (!setUp) return { status: "gone" } as const;
      const {
        history,
        context,
        turn,
        tools,
        proposals,
        keys,
        toolApproval,
        started: artifact,
        closeReads,
        dispatched,
        performed,
        readEarlier,
      } = setUp;
      const messages: ModelMessage[] = [
        ...history.turns.flatMap((turn): ModelMessage[] => [
          { role: "user", content: turn.question },
          { role: "assistant", content: turn.answer },
        ]),
        { role: "user", content: context.text },
        // A turn stopped after a write may still be running: the model must not do its writes again unseen.
        ...(history.unsavedWrites.length
          ? [
              {
                role: "user" as const,
                content: `(nunio: for an earlier answer in this Chat that isn't saved yet, you already performed without asking: ${history.unsavedWrites.join("; ")}. Don't do these again unless the student asks for them again.)`,
              },
            ]
          : []),
        { role: "user", content: question },
      ];
      const chunks: UIMessageChunk[] = [];
      const write = (chunk: UIMessageChunk) => {
        chunks.push(chunk);
        options.write?.(chunk);
      };
      /** A step failed or was refused after the turn sent a write: the answer is saved as far as it got. */
      let cutShort = false;
      // Each Connection read in the turn has its session open until the model is done.
      try {
        for (let n = 1; ; n++) {
          stops.signal.throwIfAborted();
          const input = {
            messages,
            tools,
            toolApproval,
            last: n === maxSteps,
          };
          // A step that sent a write is never run again, or the write would be sent twice.
          const sent = dispatched();
          const own = stops.step();
          // It wrote and its time for writes ran out: it ends here.
          if (own.signal.aborted) {
            own.done();
            cutShort = true;
            break;
          }
          const stepped = await retryRateLimited(
            () =>
              delegation.meter(
                p,
                { microUsd: answerer.estimateMicroUsd(input) },
                (deadline) =>
                  definitely(() =>
                    answerer.step(input, {
                      signal: AbortSignal.any([
                        deadline,
                        own.signal,
                        stops.signal,
                        ...(options.deadline ? [options.deadline] : []),
                      ]),
                      write,
                    }),
                  ),
                // The step's own time is `own`; this also covers the writes it may wait on.
                { timeoutMs: stepTimeoutMs + maxGrantedWrites * writeMs },
              ),
            stops.signal,
            () => dispatched() === sent,
          )
            .catch(async (error: unknown) => {
              // A write still out when its step failed is waited for, so the answer shows how it went.
              await stops.settled();
              if (!stops.wrote()) throw error;
              console.error(
                JSON.stringify({
                  msg: "chat answer cut short after a write",
                  error: String(error),
                }),
              );
              return null;
            })
            .finally(own.done);
          const refusal = turn.refusal();
          if (refusal === "gone") return { status: "gone" } as const;
          if (stepped?.status === "ok" && !refusal) {
            messages.push(...stepped.value.messages);
            // A proposal waits for the student, so the turn ends with it; its call has no result to send on.
            if (
              stepped.value.finishReason === "stop" ||
              awaitsApproval(messages)
            )
              break;
            continue;
          }
          if (stops.wrote()) {
            cutShort = true;
            break;
          }
          if (refusal) return { status: "refused", reason: refusal } as const;
          // Before any write a failed step threw, so only a refused one is left.
          return stepped as Extract<typeof stepped, { status: "refused" }>;
        }
      } finally {
        await stops.settled();
        await closeReads();
      }
      step("generation");
      stops.signal.throwIfAborted();
      // Each proposal is asked under the key it was given when the model made it, once the answer is saved.
      const asked = [...keys].map(([toolCallId, key]) => ({
        toolCallId,
        key,
        proposal: proposals.get(toolCallId)!,
      }));
      const parts = savedParts(
        await partsFrom(
          chunks,
          new Set(turn.citations.map((citation) => citation.tag)),
          (toolCallId) => {
            const found = asked.find((a) => a.toolCallId === toolCallId);
            if (!found) return undefined;
            const { key, proposal } = found;
            return proposal.kind === "integration.call"
              ? { type: "tool-integrationCall", key, ...proposal.shown }
              : { key, notes: proposal.notes };
          },
        ),
        performed(),
        cutShort,
      );
      const text = parts
        .flatMap((part) => (part.type === "text" ? [part.text] : []))
        .join("\n\n");
      const reasoning = parts
        .flatMap((part) => (part.type === "reasoning" ? [part.text] : []))
        .join("\n\n");
      const cited = [
        ...new Set([...text.matchAll(/\[(S\d+)\]/g)].map((match) => match[1])),
      ].flatMap((tag) =>
        turn.citations.filter((citation) => citation.tag === tag),
      );
      // The answer may restate earlier answers, so it is withdrawn with their Sources and Connections too.
      const derivedFrom = [
        ...new Set([...turn.sources, ...history.derivedFrom]),
      ];
      const derivedFromConnections = [
        ...new Set([...turn.connections, ...history.derivedFromConnections]),
      ];
      const questionId = options.ids?.question ?? randomUUID();
      const createdAt = new Date();
      const recorded = await withOwner(db, p, async (tx, studentId) => {
        if (!(await tx.chat.findUnique({ where: { id: chatId } })))
          return false;
        const sealed = await derived.seal(
          tx,
          id,
          derivedFrom,
          text,
          derivedFromConnections,
        );
        const sealedParts = await derived.seal(
          tx,
          `${id}:parts`,
          derivedFrom,
          JSON.stringify(parts),
          derivedFromConnections,
        );
        // A Source deleted while answering takes the answer with it.
        if (!sealed || !sealedParts) return false;
        // One timestamp; the role's enum order keeps the question before its answer.
        await tx.chatMessage.create({
          data: {
            id: questionId,
            chatId,
            studentId,
            role: "student",
            content: new Uint8Array(Buffer.from(question)),
            createdAt,
          },
        });
        await recordLastActivity(tx, chatId, createdAt);
        // Saved with the answer that holds what was read, for every later turn. Only this turn's reads: the answer is
        // sealed under their Connections, so each is still there, while an earlier one may be Disconnected meanwhile.
        await tx.chatConnectionRead.createMany({
          data: [...turn.connectionsRead]
            .filter((connectionId) => !readEarlier.has(connectionId))
            .map((connectionId) => ({ chatId, connectionId, studentId })),
          skipDuplicates: true,
        });
        return tx.chatMessage.create({
          data: {
            id,
            chatId,
            studentId,
            role: "assistant",
            ...sealed,
            partsContent: sealedParts.content,
            partsKey: sealedParts.contentKey,
            citations: cited,
            modelKey: answerer.modelKey,
            createdAt,
          },
          select: { model: { select: { key: true, name: true } } },
        });
      }).catch((error: unknown) => {
        // A question ID already saved, here or by a concurrent request, fails the primary key.
        if ((error as { code?: unknown }).code === "P2002")
          return "conflict" as const;
        throw error;
      });
      step("persistence");
      if (recorded === "conflict") return { status: "conflict" } as const;
      if (!recorded) return { status: "gone" } as const;
      // After the answer, so a failed turn leaves no card behind (ADR-0019 amendment). The gate may still refuse,
      // say for a block Locked meanwhile; the card then shows no Action. One cut short with its step has no card.
      const carded = new Set(
        parts.flatMap((part) =>
          "approvalId" in part ? [part.toolCallId] : [],
        ),
      );
      for (const { key, proposal } of asked.filter((a) =>
        carded.has(a.toolCallId),
      ))
        await delegation
          .perform(p, {
            key,
            intent: intentOf(proposal),
            ...(proposal.kind === "integration.call" && {
              connectionsRead: proposal.connectionsRead,
            }),
          })
          .catch((error: unknown) =>
            console.error(
              JSON.stringify({
                msg: "chat proposal not asked",
                key,
                error: String(error),
              }),
            ),
          );
      // Its Artifact starts only now, so a failed turn starts nothing; a failed start shows on its card.
      if (artifact.current) {
        const { kind, topicIds, artifactId } = artifact.current;
        const requested = await artifacts
          .request(p, { kind, topicIds, artifactId, from: { chatId } })
          .catch((error: unknown) => ({ status: "failed", error }) as const);
        if (requested.status === "started")
          await startArtifactRun(requested.runId).catch((error: unknown) =>
            console.error(
              JSON.stringify({
                msg: "chat artifact run not started",
                artifactId,
                error: String(error),
              }),
            ),
          );
      }
      const message: ChatMessage = {
        id,
        role: "assistant",
        text,
        gone: null,
        ...(reasoning ? { reasoning } : {}),
        parts,
        createdAt: createdAt.toISOString(),
        citations: await resolve(p, cited),
        model: recorded.model,
      };
      return {
        status: "ok",
        message,
        question: {
          id: questionId,
          role: "student",
          text: question,
          gone: null,
          parts: [{ type: "text", text: question }],
          citations: [],
          model: null,
          createdAt: createdAt.toISOString(),
        } satisfies ChatMessage,
      } as const;
    },
    /** The Chat's messages, oldest first, with citations resolved now; null when the Chat is gone. */
    async messages(
      p: Principal,
      chatId: string,
    ): Promise<ChatMessage[] | null> {
      const stored = await withOwner(db, p, async (tx) => {
        const chat = await tx.chat.findUnique({
          where: { id: chatId },
          include: {
            messages: {
              orderBy: [{ createdAt: "asc" }, { role: "asc" }],
              include: { model: { select: { key: true, name: true } } },
            },
          },
        });
        if (!chat) return null;
        return Promise.all(
          chat.messages.map(async (message) => {
            const { text, gone } = await derived.open(tx, message.id, message);
            const open = async (
              suffix: string,
              content: Uint8Array<ArrayBuffer>,
              contentKey: Uint8Array<ArrayBuffer> | null,
            ) =>
              (
                await derived.open(tx, `${message.id}:${suffix}`, {
                  content,
                  contentKey,
                  derivedFrom: message.derivedFrom,
                  derivedFromConnections: message.derivedFromConnections,
                })
              ).text;
            const stored =
              text !== null && message.partsContent
                ? await open("parts", message.partsContent, message.partsKey)
                : null;
            const reasoning =
              text !== null && message.reasoningContent
                ? await open(
                    "reasoning",
                    message.reasoningContent,
                    message.reasoningKey,
                  )
                : null;
            // Answers from before parts were stored show their reasoning, then their text.
            const parts: ChatPart[] =
              text === null
                ? []
                : stored
                  ? JSON.parse(stored)
                  : [
                      ...(reasoning
                        ? [{ type: "reasoning" as const, text: reasoning }]
                        : []),
                      { type: "text" as const, text },
                    ];
            const thought = parts
              .flatMap((part) => (part.type === "reasoning" ? [part.text] : []))
              .join("\n\n");
            return {
              id: message.id,
              createdAt: message.createdAt.toISOString(),
              role: message.role as ChatMessage["role"],
              text,
              gone,
              ...(thought ? { reasoning: thought } : {}),
              parts,
              citations: message.citations as Citation[],
              model: message.model,
            };
          }),
        );
      });
      if (!stored) return null;
      return Promise.all(
        stored.map(async (message) => ({
          ...message,
          citations: await resolve(p, message.citations),
        })),
      );
    },
  };
}
export type Chats = ReturnType<typeof createChats>;
