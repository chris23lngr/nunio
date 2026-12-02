import type { OpenAPIHono } from "@hono/zod-openapi";
import { createRoute, z } from "@hono/zod-openapi";
import type { ActionOutcome, ActionRecord, Principal } from "@nunio/delegation";
import {
  NotGrantableError,
  principal,
  StaleApprovalError,
  UnknownActionError,
} from "@nunio/delegation";
import type { Connections } from "@nunio/integrations";
import type { Context } from "hono";
import type { AppBindings } from "./app.js";
import {
  IntegrationWrite,
  namedWrites,
  toolGrantable,
} from "./integration-writes.js";
import {
  body,
  Done,
  ErrorBody,
  errors,
  json,
  outcomes,
  student,
} from "./outcomes.js";

const Span = z.object({ start: z.date(), end: z.date() });
export const Approval = z
  .object({
    actionId: z.string(),
    action: z
      .lazy(() => ActionShown)
      .describe("The exact Action, as the student confirms it (ADR-0010)."),
    fingerprint: z
      .string()
      .describe("Sent back unchanged to approve exactly this Action."),
    expiresAt: z.date(),
    agent: z
      .object({ id: z.string(), name: z.string() })
      .nullable()
      .describe("The Agent whose Run asked; null for a Chat."),
  })
  .openapi("Approval");

/** A write through a Connection a Run asks, as its card in Freigaben shows it (the Chat's card, ADR-0010). */
const IntegrationApproval = IntegrationWrite.extend({
  tool: IntegrationWrite.shape.tool.extend({
    grantable: z
      .boolean()
      .describe(
        "Whether the card offers „künftig immer erlauben“: a plain write, never one that always asks.",
      ),
  }),
  arguments: z
    .record(z.string(), z.unknown())
    .describe(
      "Every argument of the exact Action, opened while it awaits the student, to show as plain text.",
    ),
  taintedBy: z
    .array(z.string().nullable())
    .describe(
      "The Integrations, by name, whose content the Run read before this write, which made it ask though the tool is Immer erlaubt; null for a Connection Disconnected before it was asked; empty when that didn't cause the ask.",
    ),
}).openapi("IntegrationApproval");
/** One of a Run's open Approvals (Freigaben): a Plan Action's or an Integration write's. */
export const RunApproval = Approval.extend({
  action: z
    .lazy(() => ActionShown)
    .nullable()
    .describe(
      "The exact Plan Action, as the student confirms it (ADR-0010); null for an Integration write.",
    ),
  write: IntegrationApproval.nullable().describe(
    "The exact Integration write, as the student confirms it; null for a Plan Action.",
  ),
}).openapi("RunApproval");

type PlanView = Awaited<ReturnType<AppBindings["Variables"]["plan"]["view"]>>;

/** A Course's title, from the Plan's Obligations or Tasks in it. */
const courseTitle = (plan: PlanView, courseId: string | null) =>
  (courseId &&
    (plan.obligations.find((o) => o.courseId === courseId)?.course ??
      plan.tasks.find((t) => t.courseId === courseId)?.course)) ||
  null;

/** One Action as the student sees it: which work, where its block is now, and where it would go. */
export function describeAction(
  plan: PlanView,
  kind: ActionRecord["kind"],
  args: unknown,
) {
  // A Task Action places nothing in time: it names the Task it adds or reopens (ADR-0022).
  if (kind === "task.create" || kind === "task.reopen") {
    const {
      title,
      courseId,
      obligationId,
      taskId,
      fixedEventId,
      role,
      estimateMinutes,
    } = args as {
      title?: string;
      courseId?: string | null;
      obligationId?: string;
      taskId?: string;
      fixedEventId?: string | null;
      role?: "preparation" | "follow_up" | null;
      estimateMinutes?: number | null;
    };
    const task = plan.tasks.find((t) => t.id === taskId);
    const event = plan.fixedEvents.find((e) => e.id === fixedEventId);
    // A new Task toward an Obligation is in the Obligation's Course.
    const obligation = obligationId
      ? plan.obligations.find((o) => o.id === obligationId)
      : undefined;
    return {
      kind,
      work: {
        title: title ?? task?.title ?? "Work that is gone",
        course:
          obligation?.course ??
          courseTitle(plan, courseId ?? task?.courseId ?? null),
      },
      from: null,
      to: null,
      task:
        kind === "task.create"
          ? {
              role: role ?? null,
              minutes: estimateMinutes ?? null,
              event: event ? { title: event.title, start: event.start } : null,
              obligation: obligation?.title ?? null,
            }
          : null,
    };
  }
  const { workId, studyBlockId, start, end } = args as {
    workId?: string;
    studyBlockId?: string;
    start: string | Date;
    end: string | Date;
  };
  const block = plan.studyBlocks.find((b) => b.id === studyBlockId);
  const task = plan.tasks.find((t) => t.id === (workId ?? block?.work.id));
  const obligation = plan.obligations.find(
    (o) => o.id === (task?.obligationId ?? workId ?? block?.work.id),
  );
  return {
    kind,
    work: {
      title: task?.title ?? obligation?.title ?? "Work that is gone",
      course: obligation?.course ?? task?.course ?? null,
    },
    // A removal names the block as the student was shown it, which stays known once it is gone (ADR-0021).
    from:
      kind === "studyBlock.remove"
        ? { start: new Date(start), end: new Date(end) }
        : block
          ? { start: block.start, end: block.end }
          : null,
    to:
      kind === "studyBlock.remove"
        ? null
        : { start: new Date(start), end: new Date(end) },
    task: null,
  };
}
export const ActionShown = z
  .object({
    kind: z.enum([
      "studyBlock.create",
      "studyBlock.move",
      "studyBlock.remove",
      "task.create",
      "task.reopen",
    ]),
    work: z.object({ title: z.string(), course: z.string().nullable() }),
    from: Span.nullable().describe(
      "Where the block is now; null for a new block or a Task Action.",
    ),
    to: Span.nullable().describe(
      "Where the block would go; null for a removal or a Task Action.",
    ),
    task: z
      .object({
        role: z.enum(["preparation", "follow_up"]).nullable(),
        minutes: z.number().int().nullable(),
        event: z.object({ title: z.string(), start: z.date() }).nullable(),
        obligation: z
          .string()
          .nullable()
          .describe(
            "The title of the Obligation it counts toward, as nunio shows it; null for none.",
          ),
      })
      .nullable()
      .describe(
        "What a new Task is for: its Course Event and role or its Obligation, and the minutes it needs; null for any other Action.",
      ),
  })
  .openapi("ActionShown");

/**
 * Performs an Action once the student approved it, wherever they did: a Chat's, which has no Run (ADR-0019,
 * delegation-gate.md "Chat origin"), or an Agent's, whose Run ended without waiting and still owns the Action
 * (ADR-0006). Its record then tells how it went; the gate's outcome, when it performed it now, also carries an
 * Integration write's answer from the service, which is never stored.
 */
export async function performApproved(
  c: Context<AppBindings>,
  p: Principal,
  record: ActionRecord,
): Promise<{ record: ActionRecord; outcome: ActionOutcome | null }> {
  if (record.approval?.decision !== "approved")
    return { record, outcome: null };
  const delegation = c.get("delegation");
  // An Integration Action's tool arguments are sealed: the gate opens them first, and refuses the Action if its
  // Connection is gone. A Run's Action goes through the gate as the Run's, so its Agent's state, Courses and
  // Capabilities decide it now.
  const outcome = await Promise.resolve(
    record.intent ?? delegation.intentOf(p, record),
  )
    .then((intent) =>
      intent
        ? delegation.perform(
            record.runId ? principal.fromRun(record.runId) : p,
            { key: record.key, intent },
          )
        : null,
    )
    .catch((error: unknown) => {
      console.error(
        JSON.stringify({
          msg: "approved Action failed",
          actionId: record.id,
          error: String(error),
        }),
      );
      return null;
    });
  return {
    record: (await delegation.history(p, { ids: [record.id] }))[0] ?? record,
    outcome,
  };
}

/** The Actions awaiting the student's Approval, or those of one Run; an expired Approval no longer counts. */
async function openApprovals(
  c: Context<AppBindings>,
  p: Principal,
  q: { runId?: string } = {},
) {
  const now = new Date();
  return (
    await c.get("delegation").history(p, { status: "awaiting_approval", ...q })
  ).filter((a) => a.approval && a.approval.expiresAt > now);
}

/** The names of the Agents whose Runs asked, by id. */
async function agentNames(
  c: Context<AppBindings>,
  p: Principal,
  records: readonly ActionRecord[],
) {
  const agents = new Map<string, string>();
  for (const id of new Set(
    records.flatMap((a) => (a.agentId ? [a.agentId] : [])),
  )) {
    const r = await c.get("agents").view(p, id);
    if (r) agents.set(id, r.name);
  }
  return agents;
}

const approvalOf = (a: ActionRecord, agents: Map<string, string>) => ({
  actionId: a.id,
  fingerprint: a.approval!.fingerprint,
  expiresAt: a.approval!.expiresAt,
  agent: a.agentId
    ? { id: a.agentId, name: agents.get(a.agentId) ?? "" }
    : null,
});

/**
 * The Plan Actions awaiting the student's Approval, each as the exact Action the card shows. A Chat's expired one has
 * no Run to close it, so it is left out here (ADR-0019). An Integration write is asked on its own card: in its Chat,
 * or in its Run's Freigaben.
 */
export async function approvalsOf(c: Context<AppBindings>, p: Principal) {
  const asking = (await openApprovals(c, p)).filter(
    (a) => a.kind !== "integration.call",
  );
  if (!asking.length) return [];
  const plan = await c.get("plan").view(p);
  const agents = await agentNames(c, p, asking);
  return asking.map((a: ActionRecord) => ({
    ...approvalOf(a, agents),
    action: describeAction(plan, a.kind, a.args),
  }));
}

/**
 * A Run's open Approvals (Freigaben), Plan Actions and Integration writes alike, each as the exact Action its card
 * shows. An Integration write's arguments are opened from the sealed Action; one that can't be opened, its Connection
 * gone, is left out.
 */
export async function runApprovalsOf(
  c: Context<AppBindings>,
  p: Principal,
  runId: string,
) {
  const asking = await openApprovals(c, p, { runId });
  if (!asking.length) return [];
  const plan = asking.some((a) => a.kind !== "integration.call")
    ? await c.get("plan").view(p)
    : null;
  const agents = await agentNames(c, p, asking);
  const named = await namedWrites(c, asking);
  const connections = new Map<string, ReturnType<Connections["read"]>>();
  const shown = await Promise.all(
    asking.map(async (a) => {
      if (a.kind !== "integration.call")
        return {
          ...approvalOf(a, agents),
          action: describeAction(plan!, a.kind, a.args),
          write: null,
        };
      const write = named.get(a.id);
      const intent = await c.get("delegation").intentOf(p, a);
      if (!write || intent?.kind !== "integration.call") return null;
      return {
        ...approvalOf(a, agents),
        action: null,
        write: {
          ...write,
          // As the catalog has the tool now: one reclassified since the card was asked offers no grant.
          tool: {
            ...write.tool,
            grantable: await toolGrantable(
              c,
              p,
              {
                integrationKey: intent.integrationKey,
                toolName: intent.toolName,
              },
              connections,
            ),
          },
          arguments: intent.arguments,
          taintedBy:
            a.approval!.taintedBy?.map(
              (tainting) => tainting.integration?.name ?? null,
            ) ?? [],
        },
      };
    }),
  );
  return shown.filter((approval) => approval !== null);
}

export function registerApprovalRoutes(routes: OpenAPIHono<AppBindings>) {
  routes.openapi(
    createRoute({
      method: "get",
      path: "/api/me/approvals",
      responses: {
        200: json(
          z.array(Approval),
          "Actions awaiting the student's Approval.",
        ),
        401: errors[401],
      },
    }),
    async (c) => {
      const p = await student(c);
      if (!p) return c.json({ error: "unauthorized" }, 401);
      return c.json(await approvalsOf(c, p), 200);
    },
  );
  routes.openapi(
    createRoute({
      method: "post",
      path: "/api/me/approvals/{actionId}",
      request: {
        params: z.object({ actionId: z.string().uuid() }),
        ...body(
          z.discriminatedUnion("decision", [
            z.object({
              decision: z.literal("approve"),
              fingerprint: z.string(),
              grant: z
                .literal(true)
                .optional()
                .describe(
                  "„künftig immer erlauben“: approves and sets the write tool to Immer erlaubt in one step; only for a grantable Integration write.",
                ),
            }),
            z.object({ decision: z.literal("deny") }),
          ]),
        ),
      },
      responses: {
        200: Done,
        ...outcomes,
        409: json(
          ErrorBody,
          "Nothing was approved: the Action changed since the student was shown it (error changed), the request expired (error expired), or it was already answered or shown with another fingerprint (error stale).",
        ),
        422: json(
          ErrorBody,
          "not_grantable: `grant` for an Action whose tool can't be Immer erlaubt (a Plan Action, a write that always asks, or one nunio no longer offers); nothing was decided.",
        ),
      },
    }),
    async (c) => {
      const p = await student(c);
      if (!p) return c.json({ error: "unauthorized" }, 401);
      const { actionId } = c.req.valid("param");
      const decision = c.req.valid("json");
      const grant = decision.decision === "approve" && decision.grant;
      // Only a write nunio lets be Immer erlaubt can be granted from its card; nothing is decided otherwise.
      if (grant) {
        const [asked] = await c
          .get("delegation")
          .history(p, { ids: [actionId] });
        if (!asked) return c.json({ error: "gone" }, 404);
        if (
          asked.kind !== "integration.call" ||
          !(await toolGrantable(
            c,
            p,
            asked.args as { integrationKey: string; toolName: string },
          ))
        )
          return c.json({ error: "not_grantable" }, 422);
      }
      let record: ActionRecord;
      try {
        record = await c.get("delegation").decide(
          p,
          decision.decision === "approve"
            ? {
                kind: "approve",
                actionId,
                fingerprint: decision.fingerprint,
                ...(grant && { grant: true }),
              }
            : { kind: "deny", actionId },
        );
      } catch (error) {
        if (error instanceof UnknownActionError)
          return c.json({ error: "gone" }, 404);
        // The tool was reclassified or re-reviewed since the card was shown: nothing was decided.
        if (error instanceof NotGrantableError)
          return c.json({ error: "not_grantable" }, 422);
        // The card was not the open request: another fingerprint, or already answered or expired.
        if (error instanceof StaleApprovalError)
          return c.json({ error: "stale" }, 409);
        throw error;
      }
      const { record: applied } = await performApproved(c, p, record);
      // The card showed an Action that is no longer what the gate would do, or a request that had expired.
      if (applied.refusal === "approval_mismatch")
        return c.json({ error: "changed" }, 409);
      if (applied.refusal === "approval_expired")
        return c.json({ error: "expired" }, 409);
      return c.json({ status: "ok" as const }, 200);
    },
  );
  routes.openapi(
    createRoute({
      method: "get",
      path: "/api/me/actions/unconfirmed",
      responses: {
        200: json(
          z.array(
            z.object({
              actionId: z.string(),
              action: z.lazy(() => ActionShown),
            }),
          ),
          "Actions nunio attempted but cannot confirm; only the student resolves them.",
        ),
        401: errors[401],
      },
    }),
    async (c) => {
      const p = await student(c);
      if (!p) return c.json({ error: "unauthorized" }, 401);
      // An Unconfirmed Integration write is resolved on its own card (#298).
      const unconfirmed = (
        await c.get("delegation").history(p, { status: "unconfirmed" })
      ).filter((a) => a.kind !== "integration.call");
      if (!unconfirmed.length) return c.json([], 200);
      const plan = await c.get("plan").view(p);
      return c.json(
        unconfirmed.map((a) => ({
          actionId: a.id,
          action: describeAction(plan, a.kind, a.args),
        })),
        200,
      );
    },
  );
  routes.openapi(
    createRoute({
      method: "post",
      path: "/api/me/actions/{actionId}/resolve",
      request: {
        params: z.object({ actionId: z.string().uuid() }),
        ...body(
          z.object({ resolution: z.enum(["happened", "did_not_happen"]) }),
        ),
      },
      responses: { 200: Done, ...outcomes },
    }),
    async (c) => {
      const p = await student(c);
      if (!p) return c.json({ error: "unauthorized" }, 401);
      const { actionId } = c.req.valid("param");
      try {
        // Only the student resolves an Unconfirmed Action; nunio never retries it.
        await c.get("delegation").decide(p, {
          kind: "resolve",
          actionId,
          resolution: c.req.valid("json").resolution,
        });
      } catch (error) {
        if (error instanceof UnknownActionError)
          return c.json({ error: "gone" }, 404);
        if (error instanceof StaleApprovalError)
          return c.json({ error: "stale" }, 409);
        throw error;
      }
      return c.json({ status: "ok" as const }, 200);
    },
  );
}
