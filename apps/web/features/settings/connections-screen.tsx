"use client";

import { Button, buttonVariants } from "@nunio/ui/components/button/button";
import { useQuery } from "@tanstack/react-query";
import Image from "next/image";
import Link from "next/link";
import { PageHeading } from "@/components/headings";
import type { Integration } from "./api/integration-queries";
import { integrationQueries } from "./api/integration-queries";
import { EmailConnectDialog } from "./components/email-connect-dialog";
import { foldersLine } from "./components/folder-chips";
import { OAuthConnectDialog } from "./components/oauth-connect-dialog";
import { ReconnectButton } from "./components/reconnect-button";
import { SettingGroup } from "./components/setting-group";
import { SettingsNavigation } from "./components/settings-navigation";
import { StateBadge } from "./components/state-badge";

export function ConnectionsScreen({
  apiOrigin,
  returned,
}: {
  apiOrigin: string;
  /** Back from a vendor without a Connection: the Integration and why, to reopen its Connect dialog. */
  returned?: { integrationKey: string; error: string };
}) {
  const query = useQuery(integrationQueries(apiOrigin));
  const connected = query.data?.filter((i) => i.connection !== null) ?? [];
  const available = query.data?.filter((i) => i.connection === null) ?? [];
  return (
    <main className="mx-auto w-full max-w-[1408px] px-4 py-8 text-base-800 sm:px-8 lg:px-16 lg:py-10">
      <PageHeading className="max-md:pt-8">Einstellungen</PageHeading>
      <div className="mt-8 flex flex-col items-start gap-8 xl:mt-16 xl:flex-row">
        <SettingsNavigation active="connections" />
        <div className="flex w-full min-w-0 flex-1 flex-col gap-10">
          {query.isPending && (
            <p role="status" className="text-sm text-base-500">
              Verbindungen werden geladen…
            </p>
          )}
          {query.error && (
            <div className="flex flex-col items-start gap-3">
              <p role="alert" className="text-sm text-destructive-700">
                Die Verbindungen konnten nicht geladen werden.
              </p>
              <Button
                variant="outline"
                disabled={query.isFetching}
                onClick={() => void query.refetch()}
              >
                Erneut versuchen
              </Button>
            </div>
          )}
          {query.data && (
            <>
              <SettingGroup
                title="Verbunden"
                description="Dienste, die nunio in Chats und Agents für dich nutzen darf."
              >
                {connected.length === 0 ? (
                  <p className="py-3 text-sm text-base-500">
                    Du hast noch keine Dienste verbunden.
                  </p>
                ) : (
                  <ul className="divide-y divide-base-200">
                    {connected.map((integration) => (
                      <ConnectedRow
                        key={integration.key}
                        apiOrigin={apiOrigin}
                        integration={integration}
                      />
                    ))}
                  </ul>
                )}
              </SettingGroup>
              <SettingGroup
                title="Verfügbar"
                description="Von nunio geprüfte Dienste. Du meldest dich einmal an, danach entscheidest du pro Chat und Agent."
              >
                {available.length === 0 ? (
                  <p className="py-3 text-sm text-base-500">
                    Gerade bietet nunio keine Dienste an.
                  </p>
                ) : (
                  <ul className="divide-y divide-base-200">
                    {available.map((integration) => (
                      <li
                        key={integration.key}
                        className="flex items-center gap-3 py-3"
                      >
                        <Image
                          src={integration.logo}
                          width={36}
                          height={36}
                          alt=""
                          className="size-9 shrink-0 rounded-lg"
                        />
                        <div className="min-w-0 flex-1">
                          <p className="text-sm leading-5 font-medium text-base-800">
                            {integration.name}
                          </p>
                          <p className="mt-0.5 text-xs leading-4 text-base-500">
                            {integration.description} · {integration.dataNote}
                          </p>
                        </div>
                        {integration.kind === "email" ? (
                          <EmailConnectDialog
                            apiOrigin={apiOrigin}
                            dataNote={integration.dataNote}
                          />
                        ) : (
                          <OAuthConnectDialog
                            apiOrigin={apiOrigin}
                            integration={integration}
                            failure={
                              returned?.integrationKey === integration.key
                                ? returned.error
                                : undefined
                            }
                          />
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </SettingGroup>
            </>
          )}
        </div>
      </div>
    </main>
  );
}

/** What a Connection reads and which Agents use it, as one line. */
function readsLine(connection: NonNullable<Integration["connection"]>) {
  const parts = [];
  if (connection.folders.length > 0)
    parts.push(foldersLine(connection.folders));
  const names = connection.agents.map((agent) => agent.name);
  if (names.length > 0)
    parts.push(
      `Genutzt von ${names.length > 1 ? `${names.slice(0, -1).join(", ")} und ${names.at(-1)}` : names[0]}`,
    );
  return parts.join(" · ");
}

function ConnectedRow({
  apiOrigin,
  integration,
}: {
  apiOrigin: string;
  integration: Integration;
}) {
  const connection = integration.connection!;
  const line = readsLine(connection);
  return (
    <li className="flex items-center gap-3 py-3">
      <Image
        src={integration.logo}
        width={36}
        height={36}
        alt=""
        className="size-9 shrink-0 rounded-lg"
      />
      <div className="min-w-0 flex-1">
        <p className="text-sm leading-5 font-medium text-base-800">
          {integration.name} · {connection.accountLabel}
        </p>
        {line && (
          <p className="mt-0.5 text-xs leading-4 text-base-500">{line}</p>
        )}
      </div>
      <StateBadge state={connection.state} />
      {connection.state === "needs_reconnection" ? (
        <ReconnectButton
          apiOrigin={apiOrigin}
          integration={integration}
          accountLabel={connection.accountLabel}
        />
      ) : (
        <Link
          href={`/settings/connections/${integration.key}`}
          className={buttonVariants({ variant: "ghost" })}
        >
          Verwalten
        </Link>
      )}
    </li>
  );
}
