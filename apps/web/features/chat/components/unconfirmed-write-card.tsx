"use client";

import { Button } from "@nunio/ui/components/button/button";
import Image from "next/image";
import type { UnconfirmedWrite } from "../api/chat-queries";
import { Arguments, headlineFirst } from "./integration-approval-card";
import { ComposerCard } from "./proposal-card";

/**
 * A write through a Connection that nunio sent but could not confirm (ADR-0028): its label, its Connection and every
 * argument, asked at the composer before anything else. Only the student can say whether it happened, after checking
 * in that service; nunio never sends it again. Once the Connection is Disconnected its arguments are shredded.
 */
export function UnconfirmedWriteCard({
  write,
  busy,
  focus,
  onResolve,
}: {
  write: UnconfirmedWrite;
  busy: boolean;
  focus?: boolean;
  onResolve: (resolution: "happened" | "did_not_happen") => void;
}) {
  const { integration } = write;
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
      label="Nicht bestätigt"
      position={{ index: 0, total: 1 }}
      focus={focus}
      title={unconfirmedQuestion(write)}
      actions={
        <>
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => onResolve("did_not_happen")}
          >
            Ist nicht passiert
          </Button>
          <Button
            size="sm"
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
    </ComposerCard>
  );
}

/**
 * What an Unconfirmed write's card shows beneath its question, at the composer and in an Agent's Freigaben alike:
 * every argument, or the placeholder once its Connection is Disconnected, and where to check.
 */
export function UnconfirmedWriteDetails({
  write: { integration, tool, arguments: args },
}: {
  write: Pick<UnconfirmedWrite, "integration" | "tool" | "arguments">;
}) {
  return (
    <>
      {args ? (
        <Arguments entries={headlineFirst(args, tool.headlineArgument)} />
      ) : (
        <p className="text-base-500">Inhalt aus einer getrennten Verbindung</p>
      )}
      <p className="pt-1">
        nunio hat es gesendet, aber keine Antwort bekommen.{" "}
        <span className="font-medium text-base-800">
          Prüfe in {integration.name}, ob das passiert ist.
        </span>{" "}
        nunio versucht es nicht noch einmal.
      </p>
    </>
  );
}

/** The question an Unconfirmed write asks, such as "Ist „Seite anlegen“ in Testnotizen passiert?". */
export const unconfirmedQuestion = ({
  integration,
  tool,
}: Pick<UnconfirmedWrite, "integration" | "tool">) =>
  `Ist „${tool.label}“ in ${integration.name} passiert?`;
