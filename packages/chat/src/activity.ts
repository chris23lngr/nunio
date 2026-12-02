import type { PrismaClient } from "@nunio/db";
import type {
  BrokenPreference,
  Principal,
  Refusal,
  Transaction,
} from "@nunio/delegation";
import { openApprovalAt, withOwner } from "@nunio/delegation";
import type { SourceKeys } from "@nunio/keys";
import type { Facts } from "@nunio/knowledge";
import { createDerivedText } from "@nunio/knowledge";
import type { BriefingRefusal, NoticeRefusal } from "@nunio/outreach";

/** What one model step read: the Plan, its Agent's Approvals, the Inbox, the Facts of these Courses, and these Sources. */
export type ReadEvent = {
  step: number;
  plan: boolean;
  /** It read the Agent's Approvals; absent in events written before that tool existed. */
  approvals?: boolean;
  /** It read the Inbox (only Agents holding "Briefing erstellen"); absent in events written before that tool existed. */
  inbox?: boolean;
  courseIds: string[];
  sourceIds: string[];
};

/**
 * A step's reads through one Connection (ADR-0028 "how Integration calls show in Activity"): per tool, how many calls
 * the service answered, how many failed, and how many nunio refused, by reason. Counts and names only, never content;
 * the Integration's name and the tools' labels are the catalog's, looked up when shown.
 */
export type IntegrationReadEvent = {
  step: number;
  integrationKey: string;
  connectionId: string;
  /** In the order the step first called each. */
  tools: {
    /** The server's own tool name. */
    name: string;
    answered: number;
    failed: number;
    /** By reason: run_cap past the Run's read limit. */
    refused: { run_cap?: number };
  }[];
  /** The Connection was found to Need reconnection: by a read, or because the step left its tools out. */
  needsReconnection?: boolean;
};

/**
 * What became of one Action call: the gate's outcome for the Action it asked for, or a refusal without one when the call
 * named nothing the Run had read (`invalid`). A Preference it broke under Immer erlaubt is noted. The work and times are
 * kept as the call named them, so the entry still reads right once the block is moved or removed.
 */
export type ActionEvent = {
  step: number;
  call: number;
  /** The Capability whose tool the model called. */
  capability: string;
  /** Null when no Action was asked. */
  actionId: string | null;
  /** The Action's kind; null when none was asked. */
  kind: string | null;
  /** The Obligation or Task it was for, by id. */
  workId: string | null;
  /** Where a Study Block was put, or removed from, as ISO times; null for an Action that places nothing in time. */
  start: string | null;
  end: string | null;
  outcome: "done" | "awaiting_approval" | "refused" | "failed" | "unconfirmed";
  refusal: Refusal | "invalid" | null;
  brokenPreferences: BrokenPreference[];
};

/**
 * What became of one call of a Lernmaterial Capability: the Artifact Run it started, or why none was, `invalid` when
 * the call named no Topic the Run had read.
 */
export type ArtifactEvent = {
  step: number;
  call: number;
  /** The Capability whose tool the model called. */
  capability: string;
  kind: "flashcards" | "practice_set";
  /** The Topics it named, by id; none for an invalid call. */
  topicIds: string[];
  /** The Artifact it started; null when none. */
  artifactId: string | null;
  outcome: "started" | "refused";
  refusal:
    | "invalid"
    | "gone"
    | "run_ended"
    | "paused"
    | "ended"
    | "no_capability"
    | "out_of_scope"
    | "run_cap"
    | null;
};

/**
 * What became of one call of Dich benachrichtigen: the Notice it sent, or why none was, `invalid` when its text was
 * empty, too long or held a link. Never the text itself: the Notice is read in the Inbox.
 */
export type NoticeEvent = {
  step: number;
  call: number;
  /** The Capability whose tool the model called. */
  capability: string;
  /** The Notice it sent; null when none. */
  noticeId: string | null;
  outcome: "sent" | "refused";
  refusal: NoticeRefusal | "invalid" | null;
};

/**
 * What became of one call of Briefing erstellen: the Briefing it wrote, or why none was, `invalid` when its text was
 * empty, too long, held a link or named an unknown handle. Never the text itself: the Briefing is read in the Inbox.
 */
export type BriefingEvent = {
  step: number;
  call: number;
  /** The Capability whose tool the model called. */
  capability: string;
  /** The Briefing it wrote; null when none. */
  briefingId: string | null;
  outcome: "written" | "refused";
  refusal: BriefingRefusal | "invalid" | null;
};

/** The arguments of a `task.create` Action that name it. */
type NewTask = {
  title: string;
  courseId: string | null;
  obligationId?: string;
};

/** Adds Activity events to a Run's Verlauf; one already written under its key stays as it was. */
export async function recordEvents(
  tx: Transaction,
  run: { runId: string; studentId: string },
  events: (
    | { key: string; type: "read"; detail: ReadEvent }
    | { key: string; type: "integration_read"; detail: IntegrationReadEvent }
    | { key: string; type: "action"; detail: ActionEvent }
    | { key: string; type: "artifact"; detail: ArtifactEvent }
    | { key: string; type: "notice"; detail: NoticeEvent }
    | { key: string; type: "briefing"; detail: BriefingEvent }
  )[],
) {
  if (!events.length) return;
  await tx.runEvent.createMany({
    data: events.map((event) => ({
      ...run,
      key: event.key,
      type: event.type,
      detail: event.detail as object,
    })),
    skipDuplicates: true,
  });
}

/** A Run in an Agent's list: its status, how it started and ended, and how many of its Approvals are still open. */
export type ActivityRun = {
  id: string;
  status: "running" | "done" | "stopped" | "failed";
  trigger: "schedule" | "manual";
  startedAt: Date;
  endedAt: Date | null;
  stopReason: string | null;
  /** Its Approvals still open and unexpired, which make it "Freigabe benötigt". */
  openApprovals: number;
};

/**
 * The work an Action was for, by its title now; null title once it can no longer be read. A new Task toward an
 * Obligation also names that Obligation, as nunio shows it.
 */
export type VerlaufWork = {
  title: string | null;
  course: string | null;
  obligation?: string | null;
};

/** One entry of a Run's Verlauf, with the Courses and Sources it names looked up now: null once deleted. */
export type VerlaufEntry =
  | { type: "start"; at: Date; trigger: ActivityRun["trigger"] }
  | {
      type: "read";
      at: Date;
      step: number;
      plan: boolean;
      approvals: boolean;
      inbox: boolean;
      courses: { id: string; title: string | null }[];
      sources: { id: string; title: string | null }[];
    }
  | {
      type: "integration_read";
      at: Date;
      step: number;
      /** The Integration by its catalog name. */
      integration: { key: string; name: string };
      /** Each tool by nunio's label, with its calls by outcome. */
      tools: (IntegrationReadEvent["tools"][number] & { label: string })[];
      /** The Connection was found to Need reconnection: "Neu verbinden nötig". */
      needsReconnection: boolean;
    }
  | {
      type: "action";
      at: Date;
      step: number;
      capability: string;
      /** The Action as the call named it; null when none was asked. */
      action: {
        kind: string;
        /** Its work by its title now; null once deleted. A null title is one that can no longer be read. */
        work: VerlaufWork | null;
        start: Date | null;
        end: Date | null;
      } | null;
      outcome: ActionEvent["outcome"];
      refusal: ActionEvent["refusal"];
      brokenPreferences: BrokenPreference[];
    }
  | {
      type: "artifact";
      at: Date;
      step: number;
      capability: string;
      kind: ArtifactEvent["kind"];
      /** The Topics it was for, by their names now; null once rejected or deleted. */
      topics: { id: string; title: string | null }[];
      outcome: ArtifactEvent["outcome"];
      refusal: ArtifactEvent["refusal"];
    }
  | {
      type: "notice";
      at: Date;
      step: number;
      capability: string;
      outcome: NoticeEvent["outcome"];
      refusal: NoticeEvent["refusal"];
    }
  | {
      type: "briefing";
      at: Date;
      step: number;
      capability: string;
      outcome: BriefingEvent["outcome"];
      refusal: BriefingEvent["refusal"];
    }
  | {
      type: "approval";
      at: Date;
      /** The Action the Approval was asked for, named as in an `action` entry. */
      action: {
        kind: string;
        work: VerlaufWork | null;
        start: Date | null;
        end: Date | null;
      };
      /**
       * The student's answer, that none came in time (expiry is lazy, so no event marks it, #149), or that it was
       * withdrawn unanswered when the Agent was Paused or Ended.
       */
      decision: "approved" | "denied" | "expired" | "withdrawn";
      /** For an approved one, what the gate made of it then; `pending` while it is being performed. Null otherwise. */
      outcome: "done" | "refused" | "failed" | "unconfirmed" | "pending" | null;
      /** Why the gate refused the approved Action, such as out_of_scope or approval_mismatch. */
      refusal: Refusal | null;
    }
  | {
      type: "end";
      at: Date;
      status: Exclude<ActivityRun["status"], "running">;
      reason: string | null;
    };

export type ActivityCursor = { startedAt: Date; id: string };

/**
 * An Agent's Activity as the student reads it (#149): its Runs newest first, and each Run's cost, summary and Verlauf.
 * The Verlauf is built from structured events and the Run's own record, never from what the model wrote.
 */
export function createActivity({
  db,
  keys,
  facts,
  clock,
}: {
  db: PrismaClient;
  keys: SourceKeys;
  /** Obligations' titles as the student reviews them, Archived Courses included. */
  facts: Pick<Facts, "review">;
  clock: { now(): Date };
}) {
  const derived = createDerivedText(keys);
  const openApprovals = async (tx: Transaction, runIds: string[]) => {
    const open = await tx.action.findMany({
      where: { ...openApprovalAt(clock.now()), runId: { in: runIds } },
      select: { runId: true },
    });
    return (runId: string) =>
      open.filter((action) => action.runId === runId).length;
  };
  const shown = (
    run: {
      id: string;
      status: string | null;
      trigger: string | null;
      startedAt: Date;
      endedAt: Date | null;
      stopReason: string | null;
    },
    open: (runId: string) => number,
  ): ActivityRun => ({
    id: run.id,
    status: run.status as ActivityRun["status"],
    trigger: run.trigger as ActivityRun["trigger"],
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    stopReason: run.stopReason,
    openApprovals: open(run.id),
  });
  return {
    /** The Agent's Runs, newest first, `limit` at a time; null when the Agent is not the student's. */
    async runs(
      p: Principal,
      agentId: string,
      page: { limit: number; cursor?: ActivityCursor },
    ) {
      const after = page.cursor;
      return withOwner(db, p, async (tx) => {
        if (!(await tx.agent.findUnique({ where: { id: agentId } })))
          return null;
        const runs = await tx.run.findMany({
          where: {
            agentId,
            ...(after && {
              OR: [
                { startedAt: { lt: after.startedAt } },
                { startedAt: after.startedAt, id: { lt: after.id } },
              ],
            }),
          },
          orderBy: [{ startedAt: "desc" }, { id: "desc" }],
          take: page.limit + 1,
        });
        const listed = runs.slice(0, page.limit);
        const open = await openApprovals(
          tx,
          listed.map((run) => run.id),
        );
        const last = listed.at(-1);
        return {
          runs: listed.map((run) => shown(run, open)),
          nextCursor:
            runs.length > page.limit && last
              ? { startedAt: last.startedAt, id: last.id }
              : null,
        };
      });
    },

    /**
     * One of the Agent's Runs: its cost (settled usage plus what its calls in flight hold) against the Agent's Budget,
     * its summary, and its Verlauf. The summary is null without a final message, and `summaryGone` once a Source it
     * was drawn from is deleted or a Connection Disconnected, which `summaryGoneReason` tells apart. Courses, Sources
     * and work are named as they are now, Archived ones included, and null only once deleted. Null when the Run is not
     * the student's.
     */
    async run(p: Principal, agentId: string, runId: string) {
      const read = await withOwner(db, p, async (tx) => {
        const run = await tx.run.findUnique({
          where: { id: runId },
          include: {
            agent: { select: { budgetMicroUsd: true } },
            events: { orderBy: { id: "asc" } },
          },
        });
        if (!run?.status || run.agentId !== agentId || !run.agent) return null;
        const reservations = await tx.usageReservation.findMany({
          where: { runId },
          select: {
            status: true,
            estimateMicroUsd: true,
            actualMicroUsd: true,
          },
        });
        const cost = reservations.reduce(
          (sum, r) =>
            sum +
            (r.status === "settled"
              ? (r.actualMicroUsd ?? 0n)
              : r.status === "released"
                ? 0n
                : r.estimateMicroUsd),
          0n,
        );
        const summary = run.summaryContent
          ? await derived.open(tx, `${runId}:summary`, {
              content: run.summaryContent,
              contentKey: run.summaryKey,
              derivedFrom: run.derivedFrom,
              derivedFromConnections: run.derivedFromConnections,
            })
          : null;
        const reads = run.events
          .filter((event) => event.type === "read")
          .map((event) => event.detail as ReadEvent);
        // The catalog's names and labels, which stay after a Disconnect.
        const integrations = await tx.integration.findMany({
          where: {
            key: {
              in: run.events
                .filter((event) => event.type === "integration_read")
                .map(
                  (event) =>
                    (event.detail as IntegrationReadEvent).integrationKey,
                ),
            },
          },
          select: {
            key: true,
            name: true,
            tools: { select: { name: true, label: true } },
          },
        });
        // Its Approvals as they stand: decided, expired, or still open.
        const approvals = await tx.approval.findMany({
          where: { action: { runId } },
          select: {
            decision: true,
            decidedAt: true,
            expiresAt: true,
            action: {
              select: {
                id: true,
                kind: true,
                args: true,
                status: true,
                refusal: true,
                // A withdrawal is dated only by its refusal's event.
                events: {
                  where: { type: "refused" },
                  select: { at: true },
                  take: 1,
                },
              },
            },
          },
        });
        const calls = run.events
          .filter((event) => event.type === "action")
          .map((event) => event.detail as ActionEvent);
        // A move names only its block, so its work is the one its call named when it was asked.
        const workOfAction = (action: { id: string; args: unknown }) =>
          (action.args as { workId?: string }).workId ??
          calls.find((call) => call.actionId === action.id)?.workId ??
          null;
        // A new Task is named by its own arguments: its title, and its Course or Obligation (ADR-0022).
        const newTasks = [
          ...(await tx.action.findMany({
            where: {
              id: {
                in: calls.flatMap((call) =>
                  call.kind === "task.create" && call.actionId
                    ? [call.actionId]
                    : [],
                ),
              },
            },
            select: { id: true, args: true },
          })),
          ...approvals
            .map(({ action }) => action)
            .filter((action) => action.kind === "task.create"),
        ].map(({ id, args }) => ({ id, ...(args as NewTask) }));
        const workIds = [
          ...calls.flatMap((call) => (call.workId ? [call.workId] : [])),
          ...approvals.flatMap(({ action }) => {
            const workId = workOfAction(action);
            return workId ? [workId] : [];
          }),
          ...newTasks.flatMap((task) =>
            task.obligationId ? [task.obligationId] : [],
          ),
        ];
        const [sources, obligations, tasks] = await Promise.all([
          tx.source.findMany({
            where: {
              id: { in: reads.flatMap((read) => read.sourceIds) },
              deletedAt: null,
            },
            select: { id: true, title: true },
          }),
          tx.obligation.findMany({
            where: { id: { in: workIds } },
            select: { id: true, courseId: true },
          }),
          tx.task.findMany({
            where: { id: { in: workIds } },
            select: {
              id: true,
              title: true,
              courseId: true,
              obligationId: true,
            },
          }),
        ]);
        const courses = await tx.course.findMany({
          where: {
            id: {
              in: [
                ...reads.flatMap((read) => read.courseIds),
                ...obligations.map((o) => o.courseId),
                ...tasks.flatMap((t) => (t.courseId ? [t.courseId] : [])),
                ...newTasks.flatMap((t) => (t.courseId ? [t.courseId] : [])),
              ],
            },
          },
          select: { id: true, title: true },
        });
        return {
          run,
          cost,
          summary,
          integrations,
          approvals,
          workOfAction,
          newTasks,
          open: await openApprovals(tx, [runId]),
          sources,
          obligations,
          tasks,
          courses,
        };
      });
      if (!read) return null;
      const { run, sources, obligations, tasks, courses } = read;
      const started = run.events
        .filter((event) => event.type === "artifact")
        .map((event) => event.detail as ArtifactEvent);
      // An Obligation's title, and a Topic's name, are read the way the student reviews them.
      const review =
        obligations.length || started.some((e) => e.topicIds.length)
          ? (await facts.review(p)).courses
          : [];
      const reviewed = review.flatMap((course) =>
        course.obligations.map((o) => ({ id: o.id, title: o.title })),
      );
      const topics = review.flatMap((course) =>
        course.facts
          .filter((fact) => fact.type === "topic" && fact.state !== "rejected")
          .map((fact) => ({ id: fact.id, title: fact.value })),
      );
      const titled = (ids: string[], rows: { id: string; title: string }[]) =>
        ids.map((id) => ({
          id,
          title: rows.find((row) => row.id === id)?.title ?? null,
        }));
      const courseTitle = (id: string | null | undefined) =>
        courses.find((course) => course.id === id)?.title ?? null;
      const workOf = (workId: string | null) => {
        const task = tasks.find((t) => t.id === workId);
        const obligation = obligations.find(
          (o) => o.id === (task?.obligationId ?? workId),
        );
        if (task)
          return {
            title: task.title,
            course: courseTitle(task.courseId ?? obligation?.courseId),
          };
        if (!obligation) return null;
        return {
          title: reviewed.find((o) => o.id === obligation.id)?.title || null,
          course: courseTitle(obligation.courseId),
        };
      };
      /** The Task a `task.create` Action adds, by its own title, in its Course or toward its Obligation. */
      const newTaskOf = (actionId: string): VerlaufWork | null => {
        const task = read.newTasks.find((t) => t.id === actionId);
        if (!task) return null;
        const obligation = task.obligationId
          ? obligations.find((o) => o.id === task.obligationId)
          : undefined;
        return {
          title: task.title,
          course: courseTitle(task.courseId ?? obligation?.courseId),
          ...(task.obligationId && {
            obligation:
              reviewed.find((o) => o.id === task.obligationId)?.title || null,
          }),
        };
      };
      const now = clock.now();
      // An Integration write's entries are named with their own ticket (#302); until then the Verlauf leaves them out.
      const integrationWrite = (kind: string | null) =>
        kind === "integration.call";
      const decided = read.approvals
        .filter(({ action }) => !integrationWrite(action.kind))
        .flatMap(
          ({ decision, decidedAt, expiresAt, action }): VerlaufEntry[] => {
            const { start, end } = action.args as {
              start?: string;
              end?: string;
            };
            const shown = {
              kind: action.kind,
              work:
                action.kind === "task.create"
                  ? newTaskOf(action.id)
                  : workOf(read.workOfAction(action)),
              start: start ? new Date(start) : null,
              end: end ? new Date(end) : null,
            };
            if (decision === "approved" || decision === "denied")
              return [
                {
                  type: "approval",
                  at: decidedAt!,
                  action: shown,
                  decision: decision === "approved" ? "approved" : "denied",
                  outcome:
                    decision === "denied"
                      ? null
                      : action.status === "awaiting_approval" ||
                          action.status === "dispatching"
                        ? "pending"
                        : action.status,
                  refusal:
                    decision === "approved" && action.status === "refused"
                      ? (action.refusal as Refusal)
                      : null,
                },
              ];
            if (action.refusal === "approval_withdrawn")
              return [
                {
                  type: "approval",
                  at: action.events[0]!.at,
                  action: shown,
                  decision: "withdrawn",
                  outcome: null,
                  refusal: null,
                },
              ];
            // Unanswered past its expiry, or refused once a late answer came: shown as expired from then.
            if (
              (action.status === "awaiting_approval" && expiresAt <= now) ||
              action.refusal === "approval_expired"
            )
              return [
                {
                  type: "approval",
                  at: expiresAt,
                  action: shown,
                  decision: "expired",
                  outcome: null,
                  refusal: null,
                },
              ];
            return [];
          },
        )
        .sort((a, b) => a.at.getTime() - b.at.getTime());
      // What was decided after the Run ended follows its end.
      const ended =
        run.status !== "running" && run.endedAt ? run.endedAt : null;
      const afterEnd = (entry: VerlaufEntry) =>
        ended !== null && entry.at >= ended;
      const verlauf: VerlaufEntry[] = [
        {
          type: "start",
          at: run.startedAt,
          trigger: run.trigger as ActivityRun["trigger"],
        },
        ...run.events
          .filter(
            (event) =>
              event.type !== "action" ||
              !integrationWrite((event.detail as ActionEvent).kind),
          )
          .map((event): VerlaufEntry => {
            if (event.type === "read") {
              const read = event.detail as ReadEvent;
              return {
                type: "read",
                at: event.at,
                step: read.step,
                plan: read.plan,
                approvals: read.approvals ?? false,
                inbox: read.inbox ?? false,
                courses: titled(read.courseIds, courses),
                sources: titled(read.sourceIds, sources),
              };
            }
            if (event.type === "integration_read") {
              const reads = event.detail as IntegrationReadEvent;
              const integration = read.integrations.find(
                (i) => i.key === reads.integrationKey,
              );
              return {
                type: "integration_read",
                at: event.at,
                step: reads.step,
                integration: {
                  key: reads.integrationKey,
                  name: integration?.name ?? reads.integrationKey,
                },
                tools: reads.tools.map((tool) => ({
                  ...tool,
                  label:
                    integration?.tools.find((t) => t.name === tool.name)
                      ?.label ?? tool.name,
                })),
                needsReconnection: reads.needsReconnection ?? false,
              };
            }
            if (event.type === "artifact") {
              const call = event.detail as ArtifactEvent;
              return {
                type: "artifact",
                at: event.at,
                step: call.step,
                capability: call.capability,
                kind: call.kind,
                topics: titled(call.topicIds, topics),
                outcome: call.outcome,
                refusal: call.refusal,
              };
            }
            if (event.type === "notice") {
              const call = event.detail as NoticeEvent;
              return {
                type: "notice",
                at: event.at,
                step: call.step,
                capability: call.capability,
                outcome: call.outcome,
                refusal: call.refusal,
              };
            }
            if (event.type === "briefing") {
              const call = event.detail as BriefingEvent;
              return {
                type: "briefing",
                at: event.at,
                step: call.step,
                capability: call.capability,
                outcome: call.outcome,
                refusal: call.refusal,
              };
            }
            const call = event.detail as ActionEvent;
            return {
              type: "action",
              at: event.at,
              step: call.step,
              capability: call.capability,
              action:
                call.actionId && call.kind
                  ? {
                      kind: call.kind,
                      work:
                        call.kind === "task.create"
                          ? newTaskOf(call.actionId)
                          : workOf(call.workId),
                      start: call.start ? new Date(call.start) : null,
                      end: call.end ? new Date(call.end) : null,
                    }
                  : null,
              outcome: call.outcome,
              refusal: call.refusal,
              brokenPreferences: call.brokenPreferences,
            };
          }),
        ...decided.filter((entry) => !afterEnd(entry)),
        ...(ended
          ? [
              {
                type: "end" as const,
                at: ended,
                status: run.status as Exclude<ActivityRun["status"], "running">,
                reason: run.stopReason,
              },
            ]
          : []),
        ...decided.filter(afterEnd),
      ];
      return {
        ...shown(run, read.open),
        costMicroUsd: Number(read.cost),
        budgetMicroUsd: Number(run.agent!.budgetMicroUsd),
        summary: read.summary?.text ?? null,
        summaryGone: read.summary?.gone != null,
        summaryGoneReason: read.summary?.gone ?? null,
        verlauf,
      };
    },
  };
}
export type Activity = ReturnType<typeof createActivity>;
