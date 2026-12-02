import type { QueryClient } from "@tanstack/react-query";
import { mutationOptions } from "@tanstack/react-query";
import { approvalQueries } from "@/features/approvals/api/approval-queries";
import { createApiClient } from "@/lib/api-client";
import type { ActivityRunDetail } from "./activity-queries";
import { runsKey } from "./activity-queries";

export type RunApproval = ActivityRunDetail["approvals"][number];
/** A Run's Approval of a Plan Action, as its card shows it in Freigaben or in a Briefing. */
export type PlanApproval = Omit<RunApproval, "action" | "write"> & {
  action: NonNullable<RunApproval["action"]>;
};
/** A Run's Approval of a write through a Connection, as its card shows it in Freigaben. */
export type IntegrationWriteApproval = Omit<RunApproval, "action" | "write"> & {
  write: NonNullable<RunApproval["write"]>;
};
/** A Run's Integration write nunio could not confirm, which the student resolves in Freigaben. */
export type RunUnconfirmedWrite = ActivityRunDetail["unconfirmed"][number];

/** Why nothing was approved, by the API's 409 error. */
const unapproved: Record<string, string> = {
  changed:
    "Diese Aktion hat sich geändert, seit dein Agent gefragt hat. Nichts wurde ausgeführt; die Freigaben wurden neu geladen.",
  expired: "Diese Freigabe ist abgelaufen. Nichts wurde ausgeführt.",
};

/** The Agent's Runs and the student's Approvals, read again once a card was answered. */
const refresh = (
  apiOrigin: string,
  agentId: string,
  queryClient: QueryClient,
) =>
  Promise.all([
    queryClient.invalidateQueries({
      queryKey: runsKey(apiOrigin, agentId),
    }),
    queryClient.invalidateQueries({
      queryKey: approvalQueries(apiOrigin).queryKey,
    }),
  ]);

/**
 * Approves exactly the Action a Run's card showed, by its fingerprint (ADR-0010), or denies it. "grant" approves an
 * Integration write and sets its tool to Immer erlaubt ("künftig immer erlauben"). Whatever the answer, the Agent's
 * Runs are read again, so a card the gate no longer holds open goes and the Verlauf shows the decision.
 */
export function decideRunApproval(
  apiOrigin: string,
  agentId: string,
  queryClient: QueryClient,
) {
  return mutationOptions({
    mutationFn: async ({
      approval,
      decision,
    }: {
      approval: Pick<RunApproval, "actionId" | "fingerprint">;
      decision: "approve" | "grant" | "deny";
    }) => {
      const result = await createApiClient(apiOrigin).POST(
        "/api/me/approvals/{actionId}",
        {
          params: { path: { actionId: approval.actionId } },
          body:
            decision === "deny"
              ? { decision }
              : {
                  decision: "approve",
                  fingerprint: approval.fingerprint,
                  ...(decision === "grant" && { grant: true as const }),
                },
        },
      );
      if (!result.data)
        throw new Error(
          result.response.status === 409
            ? (unapproved[result.error?.error ?? ""] ??
                "Diese Freigabe wurde schon beantwortet oder hat sich geändert. Die Freigaben wurden neu geladen.")
            : result.response.status === 422
              ? "„Immer erlauben“ geht für dieses Werkzeug nicht mehr. Nichts wurde ausgeführt; die Freigaben wurden neu geladen."
              : "Deine Entscheidung konnte nicht gespeichert werden.",
        );
    },
    onSettled: () => refresh(apiOrigin, agentId, queryClient),
  });
}

/** Records whether a Run's Unconfirmed write happened, as the student found in its service; nunio never resends it. */
export function resolveRunWrite(
  apiOrigin: string,
  agentId: string,
  queryClient: QueryClient,
) {
  return mutationOptions({
    mutationFn: async ({
      actionId,
      resolution,
    }: {
      actionId: string;
      resolution: "happened" | "did_not_happen";
    }) => {
      const result = await createApiClient(apiOrigin).POST(
        "/api/me/actions/{actionId}/resolve",
        { params: { path: { actionId } }, body: { resolution } },
      );
      if (!result.data)
        throw new Error("Deine Antwort konnte nicht gespeichert werden.");
    },
    onSettled: () => refresh(apiOrigin, agentId, queryClient),
  });
}
