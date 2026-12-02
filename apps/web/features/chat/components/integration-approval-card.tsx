"use client";

import { Button } from "@nunio/ui/components/button/button";
import { Checkbox } from "@nunio/ui/components/checkbox/checkbox";
import { LoaderCircle, Lock } from "lucide-react";
import Image from "next/image";
import { useId, useState } from "react";
import type { IntegrationProposal } from "../api/chat-queries";
import type { Decision } from "../proposal-queue";
import { ComposerCard } from "./proposal-card";

const nested = (value: unknown): value is object =>
  typeof value === "object" && value !== null;

/** A value that is not an object or a list, as plain text. */
const scalar = (value: unknown) =>
  value === null || value === undefined ? "–" : String(value);

/**
 * Arguments as label and value, in full: never cut, and never made a link or Markdown (#262), since a value is what
 * the model wrote and may come from content nunio read. Objects and lists are indented beneath their label.
 */
export function Arguments({ entries }: { entries: [string, unknown][] }) {
  return (
    <dl className="flex flex-col gap-2">
      {entries.map(([label, value]) => (
        <div key={label} className="flex flex-col">
          <dt className="text-xs text-base-500">{label}</dt>
          <dd className="break-words whitespace-pre-wrap text-base-700">
            {nested(value) ? (
              <div className="mt-1 border-l border-base-200 pl-3">
                <Arguments
                  entries={
                    Array.isArray(value)
                      ? value.map((item, n) => [String(n + 1), item])
                      : Object.entries(value)
                  }
                />
              </div>
            ) : (
              scalar(value)
            )}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** Arguments in the order shown: the headline argument first. */
export const headlineFirst = (
  args: Record<string, unknown>,
  headline: string | null,
) => {
  const entries = Object.entries(args);
  return [
    ...entries.filter(([label]) => label === headline),
    ...entries.filter(([label]) => label !== headline),
  ];
};

/**
 * What a reply or forward will send that its arguments don't say, derived from the original: shown first, as the
 * student approves the exact message (#263). What is empty is left out.
 */
const derivedMail = (
  mail: NonNullable<IntegrationProposal["action"]>["mail"],
  args: Record<string, unknown>,
): [string, unknown][] =>
  mail
    ? Object.entries(mail).filter(
        ([label, value]) =>
          !(label in args) &&
          value !== null &&
          !(Array.isArray(value) && value.length === 0),
      )
    : [];

/**
 * A write through a Connection, asked at the composer (artboard 5A with 5B's checkbox): the Integration, nunio's label
 * and every argument of the exact Action (ADR-0010), the headline argument first, one of a batch. A grantable write
 * offers "künftig immer erlauben", which approves it and sets the tool to Immer erlaubt (#260). One that is Immer
 * erlaubt but asked because the Chat read other Integrations says so instead (taint, #297); a write that always asks
 * never does. Sending mail always asks, says so with a lock, and is approved with "Senden"; a reply or forward
 * whose original nunio can't read now can't be, as the student couldn't see whom it goes to.
 */
export function IntegrationApprovalCard({
  proposal,
  position,
  busy,
  focus,
  onBack,
  onDecide,
}: {
  proposal: IntegrationProposal;
  position: { index: number; total: number };
  busy: boolean;
  focus?: boolean;
  onBack?: () => void;
  onDecide: (decision: Decision) => void;
}) {
  const { integration, tool } = proposal;
  const sends = integration.key === "email";
  const unseen =
    (tool.name === "email.reply" || tool.name === "email.forward") &&
    !proposal.action?.mail;
  const args = proposal.action?.arguments ?? {};
  const taintedBy = tool.grantable ? (proposal.action?.taintedBy ?? []) : [];
  // Asked though Immer erlaubt, a tainted write offers no grant.
  const offersAlways = tool.grantable && !taintedBy.length;
  const [always, setAlways] = useState(false);
  const alwaysId = useId();
  return (
    <ComposerCard
      icon={
        <Image
          src={integration.logo}
          width={16}
          height={16}
          alt={integration.name}
          className="size-4 shrink-0 rounded"
        />
      }
      label="Freigabe nötig"
      position={position}
      focus={focus}
      onBack={busy ? undefined : onBack}
      title={`${tool.label}?`}
      actions={
        <>
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => onDecide("deny")}
          >
            Ablehnen
          </Button>
          <Button
            size="sm"
            disabled={busy || unseen}
            // A tick from before the tool stopped being grantable no longer counts.
            onClick={() =>
              onDecide(always && offersAlways ? "grant" : "approve")
            }
          >
            {busy && <LoaderCircle className="motion-safe:animate-spin" />}
            {busy ? "Wird gespeichert …" : sends ? "Senden" : "Annehmen"}
          </Button>
        </>
      }
    >
      <Arguments
        entries={[
          ...derivedMail(proposal.action?.mail ?? null, args),
          ...headlineFirst(args, tool.headlineArgument),
        ]}
      />
      {unseen && (
        <p className="pt-1 text-sm text-base-600">
          nunio kann die Originalmail gerade nicht lesen, darum fehlen hier
          Empfänger und Betreff. Öffne den Chat später erneut, um zu senden.
        </p>
      )}
      {sends && (
        <p className="flex items-center gap-1.5 pt-1 text-sm text-base-600">
          <Lock aria-hidden className="size-3.5 shrink-0 text-base-500" />
          Vor dem Senden einer Mail fragt nunio immer.
        </p>
      )}
      {taintedBy.length > 0 && (
        <p className="pt-1 text-sm text-base-600">
          Normalerweise „Immer erlaubt“. nunio fragt diesmal, weil dieser Chat
          vorher Inhalte aus{" "}
          {new Intl.ListFormat("de", { type: "conjunction" }).format(
            // One Disconnected since has no name left; several such read as one.
            [
              ...new Set(
                taintedBy.map((name) => name ?? "einer getrennten Verbindung"),
              ),
            ],
          )}{" "}
          gelesen hat.
        </p>
      )}
      {offersAlways && (
        <label
          htmlFor={alwaysId}
          className="flex cursor-pointer items-start gap-2.5 pt-1"
        >
          <Checkbox
            id={alwaysId}
            checked={always}
            disabled={busy}
            onCheckedChange={(next) => setAlways(next === true)}
          />
          <span className="flex flex-col text-sm leading-5">
            <span className="font-medium text-base-800">
              „{tool.label}“ künftig immer erlauben
            </span>
            <span className="text-xs text-base-500">
              gilt für alle Chats und Agents
            </span>
          </span>
        </label>
      )}
    </ComposerCard>
  );
}
