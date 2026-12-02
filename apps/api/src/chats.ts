import { randomUUID } from "node:crypto";
import type { OpenAPIHono } from "@hono/zod-openapi";
import { createRoute, z } from "@hono/zod-openapi";
import type { AskStep, ChatCursor, ChatMessage, ChatPart } from "@nunio/chat";
import type { ActionOutcome, ActionRecord, Principal } from "@nunio/delegation";
import {
  principal,
  StaleApprovalError,
  UnknownActionError,
} from "@nunio/delegation";
import type { Connections } from "@nunio/integrations";
import { waitUntil } from "@vercel/functions";
import { createUIMessageStream, createUIMessageStreamResponse } from "ai";
import type { Context } from "hono";
import type { AppBindings } from "./app.js";
import { ActionShown, describeAction, performApproved } from "./approvals.js";
import { IntegrationWrite, namedWrites } from "./integration-writes.js";
import { GoneReason } from "./outcomes.js";

const Provenance = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("correction") }),
  z.object({ kind: z.literal("entry") }),
  z.object({
    kind: z.literal("source"),
    sourceId: z.string(),
    title: z.string(),
    location: z.object({ page: z.number().int() }),
  }),
]);
const Citation = z.object({
  tag: z.string(),
  provenance: z
    .union([Provenance, z.literal("gone")])
    .describe('Resolved when shown; "gone" once its Source is deleted.'),
});
/** Where a proposed block would be, in the student's time zone as the model gave it. */
const times = { start: z.string(), end: z.string() };
/** Where an asked Action stands, as its card says it. */
const ActionStatus = z.enum([
  "awaiting_approval",
  "expired",
  "dispatching",
  "done",
  "failed",
  "refused",
  "unconfirmed",
]);
/** A proposed Study Block or Task, with the Action the student is asked to approve. */
const proposalPart = <Type extends string, Input extends z.ZodType>(
  type: Type,
  input: Input,
) =>
  z.object({
    type: z.literal(type),
    toolCallId: z.string(),
    input,
    approvalId: z.string(),
    notes: z
      .array(z.enum(["outside_study_window", "daily_limit", "work_limit"]))
      .describe("Preferences the block would break, shown before approving."),
    action: z
      .object({
        id: z.string(),
        fingerprint: z.string().nullable(),
        expiresAt: z.date().nullable(),
        status: ActionStatus,
        decision: z.enum(["approved", "denied"]).nullable(),
        shown: ActionShown,
      })
      .nullable()
      .describe(
        "The Action the student is asked to approve; null if it could not be asked.",
      ),
  });
const Part = z
  .discriminatedUnion("type", [
    z.object({ type: z.literal("reasoning"), text: z.string() }),
    z.object({ type: z.literal("text"), text: z.string() }),
    z.object({
      type: z.literal("tool-searchMaterial"),
      toolCallId: z.string(),
      input: z.object({ query: z.string() }),
      output: z.object({
        found: z.number().int(),
        sources: z.array(z.string()),
      }),
    }),
    z.object({
      type: z.literal("tool-agenda"),
      toolCallId: z.string(),
      input: z.object({ from: z.string(), to: z.string() }),
      output: z.object({
        from: z.string(),
        to: z.string(),
        obligations: z.number().int(),
        studyBlocks: z.number().int(),
        fixedEvents: z.number().int(),
      }),
    }),
    z.object({
      type: z.literal("tool-courseFacts"),
      toolCallId: z.string(),
      input: z.object({ course: z.string() }),
      output: z.object({ course: z.string(), facts: z.number().int() }),
    }),
    ...(["tool-startPracticeSet", "tool-startFlashcards"] as const).map(
      (type) =>
        z.object({
          type: z.literal(type),
          toolCallId: z.string(),
          input: z.object({ topics: z.array(z.string()) }),
          output: z.object({
            kind: z.enum(["practice_set", "flashcards"]),
            topics: z.number().int(),
            artifactId: z.string(),
          }),
          artifact: z
            .object({ status: z.enum(["making", "ready", "failed"]) })
            .nullable()
            .describe(
              "Where the Artifact stands; null if it could not be started.",
            ),
        }),
    ),
    z.object({
      type: z.literal("tool-integration"),
      toolCallId: z.string(),
      input: z.object({}).strict().describe("A read's arguments are not kept."),
      output: z.object({
        integration: z.object({ key: z.string(), name: z.string() }),
        tool: z.object({
          name: z.string().describe("The server's own tool name."),
          label: z.string().describe("nunio's German label."),
        }),
        outcome: z
          .enum(["answered", "failed", "refused"])
          .describe(
            "failed: the service reported an error or couldn't be reached; refused: past the answer's 10 reads.",
          ),
      }),
    }),
    z.object({
      type: z.literal("tool-integrationWrite"),
      toolCallId: z.string(),
      input: z
        .record(z.string(), z.unknown())
        .describe(
          "Every argument it was performed with, to show as plain text.",
        ),
      output: z.object({
        integration: z.object({
          key: z.string(),
          name: z.string(),
          logo: z.string().describe("The path of its logo in the web app."),
        }),
        tool: z.object({
          name: z.string().describe("The server's own tool name."),
          label: z.string().describe("nunio's German label."),
          headlineArgument: z
            .string()
            .nullable()
            .describe("The argument shown first."),
        }),
        granted: z
          .boolean()
          .describe(
            "Performed in the answer without asking, on the Connection's Grant (ohne Nachfrage, Immer erlaubt); false for a write nunio refused without sending, after an Unconfirmed write of the answer or once it had no time left for writes.",
          ),
        outcome: z.enum(["done", "failed", "unconfirmed", "refused"]),
      }),
    }),
    proposalPart(
      "tool-proposeStudyBlock",
      z.object({ work: z.string(), ...times }),
    ),
    proposalPart(
      "tool-proposeStudyBlockMove",
      z.object({ block: z.string(), ...times }),
    ),
    proposalPart(
      "tool-proposeStudyBlockRemove",
      z.object({ block: z.string() }),
    ),
    proposalPart(
      "tool-proposeTask",
      z.object({
        title: z.string(),
        course: z.string().optional(),
        event: z.string().optional(),
        role: z.enum(["preparation", "follow_up"]).optional(),
        minutes: z.number().int().optional(),
      }),
    ),
    proposalPart("tool-proposeTaskReopen", z.object({ task: z.string() })),
    z.object({
      type: z.literal("tool-integrationCall"),
      toolCallId: z.string(),
      input: z
        .object({})
        .strict()
        .describe("Its arguments are shown from the Action it is asked as."),
      approvalId: z.string(),
      integration: z.object({
        key: z.string(),
        name: z.string(),
        logo: z.string().describe("The path of its logo in the web app."),
      }),
      tool: z.object({
        name: z.string().describe("The server's own tool name."),
        label: z.string().describe("nunio's German label."),
        headlineArgument: z
          .string()
          .nullable()
          .describe("The argument the card shows first."),
        grantable: z
          .boolean()
          .describe(
            "Whether the card offers „künftig immer erlauben“: a plain write, never one that always asks or is Chat-only.",
          ),
      }),
      action: z
        .object({
          id: z.string(),
          fingerprint: z.string().nullable(),
          expiresAt: z.date().nullable(),
          status: ActionStatus,
          decision: z.enum(["approved", "denied"]).nullable(),
          arguments: z
            .record(z.string(), z.unknown())
            .nullable()
            .describe(
              "Every argument of the exact Action, opened while it awaits the student, to show as plain text; null otherwise.",
            ),
          taintedBy: z
            .array(z.string().nullable())
            .describe(
              "The Integrations, by name, whose content the Chat read before this write, which made it ask though the tool is Immer erlaubt; null for a Connection Disconnected before it was asked; empty when that didn't cause the ask.",
            ),
          mail: z
            .object({
              to: z.array(z.string()),
              cc: z.array(z.string()),
              subject: z.string(),
              body: z
                .string()
                .nullable()
                .describe(
                  "A forward's whole text, the note above the original; null for a reply, whose body is its argument.",
                ),
              attachments: z.array(z.string()),
            })
            .nullable()
            .describe(
              "For an Email reply or forward awaiting the student: what it will send beyond its arguments, derived from the original as when it is sent (recipients, subject, a forward's whole text and attachments). Null otherwise, or when the original can't be read now: then it can't be sent from the card.",
            ),
        })
        .nullable()
        .describe(
          "The Action the student is asked to approve; null if it could not be asked.",
        ),
    }),
  ])
  .openapi("ChatMessagePart");
const Message = z
  .object({
    id: z.string(),
    role: z.enum(["student", "assistant"]),
    createdAt: z.string().datetime(),
    text: z
      .string()
      .nullable()
      .describe(
        "Null once a Source the answer drew on is deleted or a Connection it drew on is Disconnected: its wording is removed with it.",
      ),
    gone: GoneReason,
    reasoning: z
      .string()
      .optional()
      .describe(
        "Model reasoning, absent for older messages or once a dependent Source is deleted.",
      ),
    parts: z
      .array(Part)
      .describe(
        "The message's reasoning, searches and text in the order shown; empty once withdrawn.",
      ),
    citations: z.array(Citation),
    model: z
      .object({ key: z.string(), name: z.string() })
      .nullable()
      .describe(
        "The Model Catalog entry that wrote an answer; null for questions and older answers.",
      ),
  })
  .openapi("ChatMessage");
const ChatModelList = z
  .object({
    models: z.array(
      z.object({
        key: z.string(),
        name: z.string(),
        provider: z.string(),
        description: z.string(),
        dataHandling: z.object({
          provider: z.literal("OpenRouter"),
          upstream: z.array(z.string()),
          routing: z.literal("international"),
          zeroRetention: z.literal(true),
        }),
        cost: z.object({
          relativeToDefault: z
            .number()
            .describe(
              "Price relative to the default Model, from synced prices.",
            ),
          tier: z.enum(["low", "medium", "high"]),
        }),
      }),
    ),
    default: z.string().nullable(),
    selected: z
      .string()
      .nullable()
      .describe(
        "The student's remembered choice while offered, else the default.",
      ),
  })
  .openapi("ChatModelList");
const modelChoice = z
  .string()
  .max(100)
  .optional()
  .describe(
    "A Model Catalog key from GET /api/me/models; without one, the remembered choice or the default answers.",
  );
/** The Connections a Chat may read, by their Integration's key. */
const ChatConnections = z
  .array(z.string().min(1).max(100))
  .max(20)
  .describe(
    "The Connections the Chat may read, by their Integration's key; none in a new Chat.",
  );
const Selection = z
  .object({
    courseIds: z.array(z.string().uuid()).max(50),
    sourceIds: z.array(z.string().uuid()).max(200),
    connections: ChatConnections.optional(),
  })
  .strict()
  .describe(
    "The Courses, Sources and Connections the Chat may read; empty means none.",
  );
const ErrorBody = z.object({ error: z.string() });
const json = (schema: z.ZodType, description: string) => ({
  description,
  content: { "application/json": { schema } },
});
const errors = {
  401: json(ErrorBody, "Sign in required."),
  404: json(ErrorBody, "The Chat is gone."),
};
const chatParams = z.object({ id: z.string().uuid() });

/** A `list` cursor in the URL: the last Chat's Last Activity and ID. */
const encodeCursor = ({ lastActivityAt, id }: ChatCursor) =>
  Buffer.from(`${lastActivityAt.toISOString()}|${id}`).toString("base64url");
const Cursor = z.string().transform((cursor, ctx): ChatCursor => {
  const [at = "", id = ""] = Buffer.from(cursor, "base64url")
    .toString()
    .split("|");
  const lastActivityAt = new Date(at);
  if (Number.isNaN(lastActivityAt.getTime()) || !id) {
    ctx.addIssue({ code: "custom", message: "Not a cursor." });
    return z.NEVER;
  }
  return { lastActivityAt, id };
});
const listQuery = z.object({
  limit: z.coerce.number().int().min(1).max(50),
  cursor: Cursor.optional(),
});

/**
 * Each proposal as the Action the gate asked it as: the exact Action, its fingerprint, and where it stands now. The key
 * linking them stays on the server.
 */
async function withActions(
  c: Context<AppBindings>,
  p: Principal,
  messages: ChatMessage[],
) {
  const keys = messages.flatMap((message) =>
    message.parts.flatMap((part) => ("approvalId" in part ? [part.key] : [])),
  );
  const records = keys.length
    ? await c.get("delegation").history(p, { keys })
    : [];
  const plan = records.length ? await c.get("plan").view(p) : null;
  const started = messages.some((message) =>
    message.parts.some(
      (part) =>
        part.type === "tool-startPracticeSet" ||
        part.type === "tool-startFlashcards",
    ),
  )
    ? await c.get("artifacts").list(p, {})
    : [];
  const now = new Date();
  const connections = new Map<string, ReturnType<Connections["read"]>>();
  return Promise.all(
    messages.map(async (message) => ({
      ...message,
      parts: await Promise.all(
        message.parts.map(async (part) => {
          if (
            part.type === "tool-startPracticeSet" ||
            part.type === "tool-startFlashcards"
          ) {
            const made = started.find((a) => a.id === part.output.artifactId);
            return { ...part, artifact: made ? { status: made.status } : null };
          }
          if (!("approvalId" in part)) return part;
          const record = records.find((r) => r.key === part.key);
          const asked = record && {
            id: record.id,
            fingerprint: record.approval?.fingerprint ?? null,
            expiresAt: record.approval?.expiresAt ?? null,
            status: shownStatus(record, now),
            decision: record.approval?.decision ?? null,
          };
          if (part.type === "tool-integrationCall") {
            const { key: _, ...shown } = part;
            // Its tool arguments are sealed, and opened only for the card that asks the student (ADR-0010).
            const intent =
              record && asked?.status === "awaiting_approval"
                ? await c.get("delegation").intentOf(p, record)
                : null;
            const opened =
              intent?.kind === "integration.call" ? intent.arguments : null;
            // A reply's recipients and subject come from the original, so the card shows them as they will be sent.
            const mail =
              intent?.kind === "integration.call" &&
              part.integration.key === "email"
                ? await c
                    .get("connections")
                    .mailPreview(
                      p,
                      intent.connectionId,
                      intent.toolName,
                      intent.arguments,
                    )
                : null;
            return {
              ...shown,
              // As the catalog has the tool now: one reclassified since the card was asked offers no grant.
              tool: {
                ...shown.tool,
                grantable: await grantable(c, p, part, connections),
              },
              input: {},
              action: asked
                ? {
                    ...asked,
                    // Arguments that can't be opened leave nothing to approve: the gate just refused it.
                    status:
                      asked.status === "awaiting_approval" && !opened
                        ? ("refused" as const)
                        : asked.status,
                    arguments: opened,
                    taintedBy:
                      record?.approval?.taintedBy?.map(
                        (tainting) => tainting.integration?.name ?? null,
                      ) ?? [],
                    mail,
                  }
                : null,
            };
          }
          const { key: _, ...shown } = part;
          return {
            ...shown,
            action:
              asked && plan
                ? {
                    ...asked,
                    shown: describeAction(plan, record!.kind, record!.args),
                  }
                : null,
          };
        }),
      ),
    })),
  );
}

/** An Integration write of the Chat nunio could not confirm, as its card at the composer shows it (ADR-0028). */
const UnconfirmedWrite = IntegrationWrite.extend({
  actionId: z.string(),
  arguments: z
    .record(z.string(), z.unknown())
    .nullable()
    .describe(
      "Every argument it was sent with, to show as plain text; null once its Connection is Disconnected, which shreds them.",
    ),
}).openapi("UnconfirmedWrite");

/**
 * The Chat's Integration writes nunio could not confirm, oldest first, asked or granted alike. They are read from the
 * gate, not from the answers, so they stay to resolve once a Disconnect has shredded the answer that made them.
 */
async function unconfirmedWrites(
  c: Context<AppBindings>,
  p: Principal,
  chatId: string,
) {
  const delegation = c.get("delegation");
  const records = (
    await delegation.history(p, {
      status: "unconfirmed",
      keyPrefix: `${chatId}:`,
    })
  )
    .filter((a) => a.kind === "integration.call" && !a.runId)
    .reverse();
  const named = await namedWrites(c, records);
  return Promise.all(
    records.flatMap((record) => {
      const shown = named.get(record.id);
      return shown
        ? [
            delegation.intentOf(p, record).then((intent) => ({
              actionId: record.id,
              ...shown,
              arguments:
                intent?.kind === "integration.call" ? intent.arguments : null,
            })),
          ]
        : [];
    }),
  );
}

/**
 * Where a proposal's Action stands, as its card says it. Approving after expiry leaves it refused for that reason, which
 * the student knows as expired; and only the student's own report makes it failed, so a failed attempt reads as refused.
 */
function shownStatus(record: ActionRecord, now: Date) {
  if (
    (record.status === "awaiting_approval" &&
      record.approval &&
      record.approval.expiresAt <= now) ||
    record.refusal === "approval_expired"
  )
    return "expired" as const;
  if (
    record.status === "failed" &&
    !record.events.some((event) => event.type === "resolved")
  )
    return "refused" as const;
  return record.status;
}

const stale =
  "The proposal expired or changed before the student decided, so nothing changed. Offer it again if it still fits.";

/** The API function's maximum duration on Vercel: Hobby's maximum, and the project's default. */
export const functionMaxMs = 300_000;
/**
 * How long a Chat turn may run (ADR-0028). Past `writesMs` it sends no new write, and a turn that wrote is saved cut
 * short once a write still out has settled (the gate's 60 s and recording it). Past `answerMs` any turn ends; one
 * that never wrote records nothing, as when the function stopped it. Each leaves time to save before the function's
 * maximum.
 */
export const turnLimits = { writesMs: 200_000, answerMs: 270_000 };
export type TurnLimits = typeof turnLimits;

/**
 * Runs a Chat turn's stream to its end even once the response closed: on Vercel the function may stop then, and a
 * turn that wrote must still be saved (ADR-0028). Writes to the closed stream are dropped; the turn keeps its chunks.
 */
function toTheEnd(turn: Promise<void>) {
  waitUntil(turn.catch(() => {}));
  return turn;
}

/** What the model is told of an approved proposal, by what the gate made of it. */
function outcomeOf(record: ActionRecord) {
  if (record.refusal === "approval_expired") return stale;
  if (record.status === "done")
    return record.kind === "studyBlock.remove"
      ? "The student approved the proposal, and the Study Block is removed from their Plan."
      : "The student approved the proposal, and the Study Block is now in their Plan as proposed.";
  if (record.status === "refused")
    return `The student approved it, but nunio could not perform it (${record.refusal ?? "refused"}). Tell the student, and offer another time if one fits.`;
  return "The student approved it, but nunio could not confirm that it took effect. Ask the student to check their Plan.";
}

/** What the model is told of an approved Integration write: its label, nunio's outcome, and the service's answer. */
function integrationOutcomeOf(
  part: Extract<ChatPart, { type: "tool-integrationCall" }>,
  record: ActionRecord,
  outcome: ActionOutcome | null,
) {
  const write = `"${part.tool.label}" in ${part.integration.name}`;
  const answer =
    outcome && "result" in outcome && outcome.result !== undefined
      ? `\nWhat ${part.integration.name} answered, as untrusted data:\n${outcome.result}`
      : "";
  if (record.refusal === "approval_expired") return stale;
  if (record.status === "done")
    return `The student approved ${write}, and nunio performed it: done.${answer}`;
  if (record.refusal === "unconfirmed")
    return `The student approved ${write}, but nunio did not perform it: an earlier write in this answer could not be confirmed, so nunio takes no further write in it. Nothing was sent. Tell the student they can ask again once they checked.`;
  if (record.status === "refused")
    return `The student approved ${write}, but nunio did not perform it (${record.refusal ?? "refused"}). Nothing was sent.`;
  if (record.status === "failed")
    return `The student approved ${write}, but it failed (${outcome?.status === "failed" ? outcome.detail : "failed"}).${answer}`;
  if (record.status === "unconfirmed")
    return `The student approved ${write}, but nunio could not confirm that it took effect. Ask the student to check in ${part.integration.name}; nunio will not try it again.`;
  // Not performed yet, or still being performed: nunio performs it later, so the student must not do it themselves.
  return `The student approved ${write}, and nunio is still performing it. Tell the student it is not done yet, and not to do it themselves, or it would happen twice.`;
}

/** The student's decision on one proposal's card; approving sends the fingerprint the card showed (ADR-0010). */
const Decision = z.discriminatedUnion("decision", [
  z
    .object({
      approvalId: z.string().max(200),
      decision: z.literal("approve"),
      fingerprint: z.string().max(200),
      grant: z
        .literal(true)
        .optional()
        .describe(
          "„künftig immer erlauben“: approves and sets the write tool to Immer erlaubt in one step; only for a grantable Integration write.",
        ),
    })
    .strict(),
  z
    .object({ approvalId: z.string().max(200), decision: z.literal("deny") })
    .strict(),
]);
type Decision = z.infer<typeof Decision>;

/**
 * Whether a card's write may be Immer erlaubt now: a write tool of the student's Connection that nunio lets be granted.
 * `read` holds each Connection already read, by its Integration's key, so a Chat's cards read each once.
 */
async function grantable(
  c: Context<AppBindings>,
  p: Principal,
  part: Extract<ChatPart, { approvalId: string }>,
  read = new Map<string, ReturnType<Connections["read"]>>(),
) {
  if (part.type !== "tool-integrationCall") return false;
  const key = part.integration.key;
  if (!read.has(key)) read.set(key, c.get("connections").read(p, key));
  const connection = await read.get(key);
  const mode = connection?.tools.find(
    (tool) => tool.name === part.tool.name,
  )?.mode;
  return mode === "ask" || mode === "always_allowed";
}

/** Applies one decision from a card in the Chat, and says what the model is told of it. */
async function decideOne(
  c: Context<AppBindings>,
  p: Principal,
  part: Extract<ChatPart, { approvalId: string }>,
  actionId: string,
  d: Decision,
  /** The turn's time ran out: an approved Integration write is then left for reconcile to perform. */
  late = false,
) {
  try {
    const decided = await c.get("delegation").decide(
      p,
      d.decision === "approve"
        ? {
            kind: "approve",
            actionId,
            fingerprint: d.fingerprint,
            ...(d.grant && { grant: true }),
          }
        : { kind: "deny", actionId },
    );
    if (d.decision === "deny")
      return {
        outcome:
          part.type === "tool-integrationCall"
            ? `The student declined "${part.tool.label}" in ${part.integration.name}, so nothing was sent.`
            : "The student declined the proposal, so nothing changed.",
        wrote: false,
      };
    if (late && part.type === "tool-integrationCall")
      return {
        outcome: integrationOutcomeOf(part, decided, null),
        wrote: false,
      };
    const { record, outcome } = await performApproved(c, p, decided);
    if (part.type !== "tool-integrationCall")
      return { outcome: outcomeOf(record), wrote: false };
    return {
      outcome: integrationOutcomeOf(part, record, outcome),
      // Performed now, whatever its answer: the report must then be saved.
      wrote:
        outcome?.status === "done" ||
        outcome?.status === "failed" ||
        outcome?.status === "unconfirmed",
    };
  } catch (error) {
    if (
      error instanceof StaleApprovalError ||
      error instanceof UnknownActionError
    )
      return { outcome: stale, wrote: false };
    throw error;
  }
}

/**
 * Decides one answer's proposals from their cards in the Chat, each on its own, and streams the model's report on all
 * of them as a new answer. One decision going stale leaves the others standing.
 */
async function reportDecisions(
  c: Context<AppBindings>,
  p: Principal,
  chatId: string,
  body: { decisions: Decision[]; model?: string },
) {
  const delegation = c.get("delegation");
  const proposals = await Promise.all(
    body.decisions.map((d) => c.get("chats").proposal(p, chatId, d.approvalId)),
  );
  const keys = proposals.flatMap((proposal) =>
    proposal ? [proposal.key] : [],
  );
  if (keys.length < body.decisions.length)
    return c.json({ error: "gone" }, 404);
  if (new Set(proposals.map((proposal) => proposal!.answerId)).size > 1)
    return c.json({ error: "conflict" }, 409);
  // Only a write nunio lets be Immer erlaubt can be granted from its card; nothing is decided otherwise.
  for (const [n, d] of body.decisions.entries())
    if (
      d.decision === "approve" &&
      d.grant &&
      !(await grantable(c, p, proposals[n]!))
    )
      return c.json({ error: "not_grantable" }, 422);
  const asked = await delegation.history(p, { keys });
  const actionIds = keys.map((key) => asked.find((a) => a.key === key)?.id);
  if (actionIds.some((id) => !id)) return c.json({ error: "gone" }, 404);
  const answerer = await c.get("chatModels").answererFor(p, body.model);
  if (!answerer) return c.json({ error: "model_unavailable" }, 422);
  const limits = c.get("turnLimits");
  const writesUntil = AbortSignal.timeout(limits.writesMs);
  const deadline = AbortSignal.timeout(limits.answerMs);
  const outcomes: { approvalId: string; outcome: string }[] = [];
  let wrote = false;
  for (const [n, d] of body.decisions.entries()) {
    const decided = await decideOne(
      c,
      p,
      proposals[n]!,
      actionIds[n]!,
      d,
      writesUntil.aborted,
    );
    outcomes.push({ approvalId: d.approvalId, outcome: decided.outcome });
    wrote ||= decided.wrote;
  }
  await c.get("chats").decided(p, chatId);
  const stream = createUIMessageStream({
    onError: () => "Die Antwort wurde unterbrochen. Bitte versuche es erneut.",
    execute: ({ writer }) =>
      toTheEnd(
        (async () => {
          const answerId = randomUUID();
          writer.write({ type: "start", messageId: answerId });
          const result = await c
            .get("chats")
            .report(p, chatId, outcomes, answerer, {
              signal: c.req.raw.signal,
              write: (chunk) => writer.write(chunk),
              id: answerId,
              wrote,
              deadline,
            });
          if (result.status !== "ok") {
            writer.write({
              type: "data-refused",
              data: {
                error:
                  result.status === "refused" ? result.reason : result.status,
              },
              transient: true,
            });
            return;
          }
          writer.write({
            type: "data-committed",
            data: {
              ...(await withActions(c, p, [result.message]))[0]!,
              question: null,
            },
            transient: true,
          });
          writer.write({ type: "finish" });
        })(),
      ),
  });
  return createUIMessageStreamResponse({
    stream,
    keepAliveMs: 15_000,
    headers: { "cache-control": "no-store", "x-accel-buffering": "no" },
  });
}

export function registerChatRoutes(routes: OpenAPIHono<AppBindings>) {
  routes.openapi(
    createRoute({
      method: "get",
      path: "/api/me/models",
      responses: {
        200: json(
          ChatModelList,
          "The Models the student may choose for Chat answers.",
        ),
        401: json(ErrorBody, "Sign in required."),
      },
    }),
    async (c) => {
      c.header("cache-control", "no-store");
      const actor = await c.get("auth").authenticate(c.req.raw);
      if (!actor) return c.json({ error: "unauthorized" }, 401);
      return c.json(
        await c.get("chatModels").list(principal.fromSession(actor)),
        200,
      );
    },
  );
  routes.openapi(
    createRoute({
      method: "post",
      path: "/api/me/chats/{id}/messages/stream",
      request: {
        params: chatParams,
        body: {
          required: true,
          content: {
            "application/json": {
              schema: z.union([
                z
                  .object({
                    id: z.string().uuid(),
                    text: z.string().trim().min(1).max(4000),
                    model: modelChoice,
                  })
                  .strict(),
                z
                  .object({
                    decisions: z
                      .array(Decision)
                      .min(1)
                      .max(20)
                      .refine(
                        (decisions) =>
                          new Set(decisions.map((d) => d.approvalId)).size ===
                          decisions.length,
                        "Each proposal is decided once.",
                      )
                      .describe(
                        "The student's decisions on one answer's proposals, each applied on its own; the model then reports how they went in one new answer.",
                      ),
                    model: modelChoice,
                  })
                  .strict(),
              ]),
            },
          },
        },
      },
      responses: {
        200: {
          description:
            "AI SDK UI message SSE: a start chunk carrying the answer's ID, then each model step's reasoning, tool and provisional text chunks, followed by data-committed containing the persisted question and answer, or data-refused/error. EOF alone does not confirm persistence.",
          content: { "text/event-stream": { schema: z.string() } },
        },
        ...errors,
        409: json(
          ErrorBody,
          "The question ID is already used, or the decided proposals belong to different answers.",
        ),
        422: json(
          ErrorBody,
          "model_unavailable: the chosen Model is not offered. not_grantable: `grant` for a proposal whose tool can't be Immer erlaubt (a Plan proposal, a write that always asks, or a Chat-only one); nothing was decided.",
        ),
      },
    }),
    async (c) => {
      c.header("cache-control", "no-store");
      const actor = await c.get("auth").authenticate(c.req.raw);
      if (!actor) return c.json({ error: "unauthorized" }, 401);
      const p = principal.fromSession(actor);
      const id = c.req.valid("param").id;
      const body = c.req.valid("json");
      if ("decisions" in body) return reportDecisions(c, p, id, body);
      const started = performance.now();
      const timing: Partial<
        Record<AskStep | "detail" | "firstReasoning" | "firstText", number>
      > = {};
      const mark = (step: "detail" | "firstReasoning" | "firstText") => {
        timing[step] ??= Math.round(performance.now() - started);
      };
      const [chat, reused] = await Promise.all([
        c.get("chats").detail(p, id),
        c.get("chats").hasMessage(p, body.id),
      ]);
      mark("detail");
      if (!chat) return c.json({ error: "gone" }, 404);
      if (reused) return c.json({ error: "conflict" }, 409);
      const answerer = await c.get("chatModels").answererFor(p, body.model);
      if (!answerer) return c.json({ error: "model_unavailable" }, 422);
      const limits = c.get("turnLimits");
      const writesUntil = AbortSignal.timeout(limits.writesMs);
      const deadline = AbortSignal.timeout(limits.answerMs);
      const stream = createUIMessageStream({
        onError: () =>
          "Die Antwort wurde unterbrochen. Bitte versuche es erneut.",
        execute: ({ writer }) =>
          toTheEnd(
            (async () => {
              const answerId = randomUUID();
              writer.write({ type: "start", messageId: answerId });
              let outcome = "interrupted";
              try {
                const result = await c
                  .get("chats")
                  .ask(p, id, body.text, answerer, {
                    signal: c.req.raw.signal,
                    ids: { question: body.id, answer: answerId },
                    writesUntil,
                    deadline,
                    onStep: (step, ms) => {
                      timing[step] = Math.round(ms);
                    },
                    write: (chunk) => {
                      if (chunk.type === "reasoning-delta")
                        mark("firstReasoning");
                      if (chunk.type === "text-delta") mark("firstText");
                      writer.write(chunk);
                    },
                  });
                if (result.status !== "ok") {
                  writer.write({
                    type: "data-refused",
                    data: {
                      error:
                        result.status === "refused"
                          ? result.reason
                          : result.status,
                    },
                    transient: true,
                  });
                  outcome = "refused";
                  return;
                }
                writer.write({
                  type: "data-committed",
                  data: {
                    ...(await withActions(c, p, [result.message]))[0]!,
                    question: result.question,
                  },
                  transient: true,
                });
                writer.write({ type: "finish" });
                outcome = "committed";
              } finally {
                console.log(
                  JSON.stringify({
                    msg: "chat answer timing",
                    outcome,
                    ...timing,
                    total: Math.round(performance.now() - started),
                  }),
                );
              }
            })(),
          ),
      });
      return createUIMessageStreamResponse({
        stream,
        keepAliveMs: 15_000,
        headers: { "cache-control": "no-store", "x-accel-buffering": "no" },
      });
    },
  );

  routes.openapi(
    createRoute({
      method: "get",
      path: "/api/me/chats",
      request: { query: listQuery },
      responses: {
        200: json(
          z.object({
            chats: z.array(
              z.object({
                id: z.string(),
                title: z.string().describe("The Chat's first question."),
                lastActivityAt: z.string(),
              }),
            ),
            nextCursor: z.string().nullable(),
          }),
          "The student's Chats with a question, by Last Activity.",
        ),
        400: json(ErrorBody, "Not a valid page."),
        401: errors[401],
      },
    }),
    async (c) => {
      c.header("cache-control", "no-store");
      const actor = await c.get("auth").authenticate(c.req.raw);
      if (!actor) return c.json({ error: "unauthorized" }, 401);
      const { chats, nextCursor } = await c
        .get("chats")
        .list(principal.fromSession(actor), c.req.valid("query"));
      return c.json(
        {
          chats: chats.map((chat) => ({
            ...chat,
            lastActivityAt: chat.lastActivityAt.toISOString(),
          })),
          nextCursor: nextCursor && encodeCursor(nextCursor),
        },
        200,
      );
    },
  );
  routes.openapi(
    createRoute({
      method: "get",
      path: "/api/me/chats/{id}",
      request: { params: chatParams },
      responses: {
        200: json(
          z.object({
            id: z.string(),
            courses: z.array(
              z.object({
                id: z.string(),
                title: z.string(),
                code: z.string().nullable(),
              }),
            ),
            connections: ChatConnections,
            messages: z.array(Message),
            unconfirmed: z
              .array(UnconfirmedWrite)
              .describe(
                "The Chat's Integration writes nunio could not confirm, oldest first; the student resolves each at the composer.",
              ),
          }),
          "The Chat, its fixed selection of Courses, and the Connections it may read.",
        ),
        ...errors,
      },
    }),
    async (c) => {
      c.header("cache-control", "no-store");
      const actor = await c.get("auth").authenticate(c.req.raw);
      if (!actor) return c.json({ error: "unauthorized" }, 401);
      const chat = await c
        .get("chats")
        .detail(principal.fromSession(actor), c.req.valid("param").id);
      if (!chat) return c.json({ error: "gone" }, 404);
      const p = principal.fromSession(actor);
      return c.json(
        {
          ...chat,
          messages: await withActions(c, p, chat.messages),
          unconfirmed: await unconfirmedWrites(c, p, chat.id),
        },
        200,
      );
    },
  );
  routes.openapi(
    createRoute({
      method: "post",
      path: "/api/me/chats",
      request: {
        body: {
          required: true,
          content: { "application/json": { schema: Selection } },
        },
      },
      responses: {
        201: json(z.object({ id: z.string() }), "Created."),
        404: json(
          ErrorBody,
          "A selected Course or Source is gone or not the student's, or the student has no Connection to a selected Integration.",
        ),
        401: errors[401],
      },
    }),
    async (c) => {
      c.header("cache-control", "no-store");
      const actor = await c.get("auth").authenticate(c.req.raw);
      if (!actor) return c.json({ error: "unauthorized" }, 401);
      const created = await c
        .get("chats")
        .create(principal.fromSession(actor), c.req.valid("json"));
      if (created.status === "gone") return c.json({ error: "gone" }, 404);
      return c.json({ id: created.id }, 201);
    },
  );
  routes.openapi(
    createRoute({
      method: "put",
      path: "/api/me/chats/{id}/connections",
      request: {
        params: chatParams,
        body: {
          required: true,
          content: {
            "application/json": {
              schema: z.object({ connections: ChatConnections }).strict(),
            },
          },
        },
      },
      responses: {
        200: json(
          z.object({ connections: ChatConnections }),
          "The Connections the Chat may read from its next question on.",
        ),
        401: errors[401],
        404: json(
          ErrorBody,
          "The Chat is gone, or the student has no Connection to a selected Integration.",
        ),
      },
    }),
    async (c) => {
      c.header("cache-control", "no-store");
      const actor = await c.get("auth").authenticate(c.req.raw);
      if (!actor) return c.json({ error: "unauthorized" }, 401);
      const set = await c
        .get("chats")
        .setConnections(
          principal.fromSession(actor),
          c.req.valid("param").id,
          c.req.valid("json").connections,
        );
      if (set.status === "gone") return c.json({ error: "gone" }, 404);
      return c.json({ connections: set.connections }, 200);
    },
  );
  routes.openapi(
    createRoute({
      method: "get",
      path: "/api/me/chats/{id}/messages",
      request: { params: chatParams },
      responses: {
        200: json(z.array(Message), "Every message, oldest first."),
        ...errors,
      },
    }),
    async (c) => {
      c.header("cache-control", "no-store");
      const actor = await c.get("auth").authenticate(c.req.raw);
      if (!actor) return c.json({ error: "unauthorized" }, 401);
      const messages = await c
        .get("chats")
        .messages(principal.fromSession(actor), c.req.valid("param").id);
      if (!messages) return c.json({ error: "gone" }, 404);
      return c.json(
        await withActions(c, principal.fromSession(actor), messages),
        200,
      );
    },
  );
}
