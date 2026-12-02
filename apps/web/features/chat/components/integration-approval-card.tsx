"use client";

import { Button } from "@nunio/ui/components/button/button";
import { Checkbox } from "@nunio/ui/components/checkbox/checkbox";
import { LoaderCircle } from "lucide-react";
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
 * What an Integration write's Approval card shows beneath its header, in a Chat and in an Agent's Freigaben alike:
 * every argument of the exact Action (ADR-0010), the headline argument first. A grantable write offers "künftig immer
 * erlauben", which approves it and sets the tool to Immer erlaubt (#260). One that is Immer erlaubt but asked because
 * the Chat or Run (`where`) read other Integrations says so instead (taint, #297); a write that always asks never does.
 */
export function IntegrationApprovalDetails({
  tool,
  args,
  taintedBy: tainting,
  where,
  always,
  onAlways,
  busy,
}: {
  tool: { label: string; headlineArgument: string | null; grantable: boolean };
  args: Record<string, unknown>;
  taintedBy: (string | null)[];
  where: "Chat" | "Lauf";
  always: boolean;
  onAlways: (always: boolean) => void;
  busy: boolean;
}) {
  const alwaysId = useId();
  const taintedBy = tool.grantable ? tainting : [];
  return (
    <>
      <Arguments entries={headlineFirst(args, tool.headlineArgument)} />
      {taintedBy.length > 0 && (
        <p className="pt-1 text-sm text-base-600">
          Normalerweise „Immer erlaubt“. nunio fragt diesmal, weil dieser{" "}
          {where} vorher Inhalte aus{" "}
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
      {offersAlways(tool, tainting) && (
        <label
          htmlFor={alwaysId}
          className="flex cursor-pointer items-start gap-2.5 pt-1"
        >
          <Checkbox
            id={alwaysId}
            checked={always}
            disabled={busy}
            onCheckedChange={(next) => onAlways(next === true)}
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
    </>
  );
}

/** Whether a card offers „künftig immer erlauben“: a grantable write, unless taint made it ask. */
export const offersAlways = (
  tool: { grantable: boolean },
  taintedBy: readonly unknown[],
) => tool.grantable && !taintedBy.length;

/** A write through a Connection, asked at the composer (artboard 5A with 5B's checkbox), one of a batch. */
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
  const taintedBy = proposal.action?.taintedBy ?? [];
  const [always, setAlways] = useState(false);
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
            disabled={busy}
            // A tick from before the tool stopped being grantable no longer counts.
            onClick={() =>
              onDecide(
                always && offersAlways(tool, taintedBy) ? "grant" : "approve",
              )
            }
          >
            {busy && <LoaderCircle className="motion-safe:animate-spin" />}
            {busy ? "Wird gespeichert …" : "Annehmen"}
          </Button>
        </>
      }
    >
      <IntegrationApprovalDetails
        tool={tool}
        args={proposal.action?.arguments ?? {}}
        taintedBy={taintedBy}
        where="Chat"
        always={always}
        onAlways={setAlways}
        busy={busy}
      />
    </ComposerCard>
  );
}
