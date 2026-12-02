import { Button } from "@nunio/ui/components/button/button";
import Image from "next/image";
import type { ReactNode } from "react";
import { useId, useState } from "react";
import {
  IntegrationApprovalDetails,
  offersAlways,
} from "@/features/chat/components/integration-approval-card";
import {
  UnconfirmedWriteDetails,
  unconfirmedQuestion,
} from "@/features/chat/components/unconfirmed-write-card";
import { startedAt } from "../activity-wording";
import type {
  RunApproval,
  RunUnconfirmedWrite,
} from "../api/activity-mutations";

/** A card in a Run's Freigaben for a write through a Connection: its Integration's logo, a label and the question. */
function WriteCard({
  integration,
  label,
  title,
  busy,
  children,
  actions,
}: {
  integration: { name: string; logo: string };
  label: string;
  title: string;
  busy: boolean;
  children: ReactNode;
  actions: ReactNode;
}) {
  const titleId = useId();
  return (
    <fieldset
      aria-labelledby={titleId}
      aria-busy={busy}
      className="flex min-w-0 flex-col gap-2 rounded-lg border-0 bg-base-100 p-4"
    >
      <div className="flex items-center gap-2 text-xs text-base-500">
        <Image
          src={integration.logo}
          width={16}
          height={16}
          alt={integration.name}
          className="size-4 shrink-0 rounded"
        />
        <span>{label}</span>
      </div>
      <h3 id={titleId} className="text-sm font-medium text-base-800">
        {title}
      </h3>
      <div className="flex flex-col gap-2 text-sm leading-5 text-base-600">
        {children}
      </div>
      <div className="mt-2 flex items-center justify-end gap-3">{actions}</div>
    </fieldset>
  );
}

/**
 * A Run's write through a Connection asked in its Freigaben, on the Chat's card (artboard 5A with 5B's checkbox): every
 * argument of the exact Action (ADR-0010), "künftig immer erlauben" where grantable, and the taint line naming the Run.
 */
export function RunIntegrationApprovalCard({
  approval,
  busy,
  onDecide,
}: {
  approval: RunApproval & { write: NonNullable<RunApproval["write"]> };
  busy: boolean;
  onDecide: (decision: "approve" | "grant" | "deny") => void;
}) {
  const { write } = approval;
  const [always, setAlways] = useState(false);
  return (
    <WriteCard
      integration={write.integration}
      label="Freigabe nötig"
      title={`${write.tool.label}?`}
      busy={busy}
      actions={
        <>
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => onDecide("deny")}
          >
            Ablehnen
          </Button>
          <Button
            variant="outline"
            disabled={busy}
            // A tick from before the tool stopped being grantable no longer counts.
            onClick={() =>
              onDecide(
                always && offersAlways(write.tool, write.taintedBy)
                  ? "grant"
                  : "approve",
              )
            }
          >
            Akzeptieren
          </Button>
        </>
      }
    >
      <IntegrationApprovalDetails
        tool={write.tool}
        args={write.arguments}
        taintedBy={write.taintedBy}
        where="Lauf"
        always={always}
        onAlways={setAlways}
        busy={busy}
      />
      <p className="text-xs text-base-500">
        {approval.agent?.name ? `${approval.agent.name} · ` : ""}Läuft ab am{" "}
        {startedAt(approval.expiresAt)}
      </p>
    </WriteCard>
  );
}

/**
 * A Run's write nunio sent but could not confirm, which stopped the Run (ADR-0028): only the student can say whether
 * it happened, after checking in that service; nunio never sends it again.
 */
export function RunUnconfirmedWriteCard({
  write,
  busy,
  onResolve,
}: {
  write: RunUnconfirmedWrite;
  busy: boolean;
  onResolve: (resolution: "happened" | "did_not_happen") => void;
}) {
  return (
    <WriteCard
      integration={write.integration}
      label="Nicht bestätigt"
      title={unconfirmedQuestion(write)}
      busy={busy}
      actions={
        <>
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => onResolve("did_not_happen")}
          >
            Ist nicht passiert
          </Button>
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => onResolve("happened")}
          >
            Ist passiert
          </Button>
        </>
      }
    >
      <UnconfirmedWriteDetails write={write} />
    </WriteCard>
  );
}
