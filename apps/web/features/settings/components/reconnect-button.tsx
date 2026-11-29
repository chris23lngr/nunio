import { Button } from "@nunio/ui/components/button/button";
import {
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@nunio/ui/components/dialog/dialog";
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@nunio/ui/components/field/field";
import { Input } from "@nunio/ui/components/input/input";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { leaveTo } from "@/lib/navigation";
import { connectionQuery } from "../api/connection";
import {
  emailReconnectMutation,
  MailboxRefused,
} from "../api/email-connection";
import { integrationQueries } from "../api/integration-queries";
import { oauthReconnectMutation } from "../api/oauth-connection";
import { refusalMessage, Step } from "./email-connect-dialog";

/**
 * "Neu anmelden" for a Connection that Needs reconnection: OAuth goes through the vendor's sign-in again, Email takes
 * the password again, or new servers. Either way the Connection keeps every Grant, folder and Agent setting.
 */
export function ReconnectButton({
  apiOrigin,
  integration,
  accountLabel,
}: {
  apiOrigin: string;
  integration: { key: string; name: string; kind: "mcp" | "email" };
  /** The account shown, such as the email address. */
  accountLabel: string;
}) {
  if (integration.kind === "email")
    return (
      <EmailReconnectDialog
        apiOrigin={apiOrigin}
        integrationKey={integration.key}
        address={accountLabel}
      />
    );
  return <OAuthReconnect apiOrigin={apiOrigin} integration={integration} />;
}

function OAuthReconnect({
  apiOrigin,
  integration,
}: {
  apiOrigin: string;
  integration: { key: string; name: string };
}) {
  const start = useMutation({
    ...oauthReconnectMutation(apiOrigin, integration),
    onSuccess: (authorizationUrl) => leaveTo(authorizationUrl),
  });
  // Between the answer and the vendor's page, the button stays busy.
  const leaving = start.isPending || start.isSuccess;
  return (
    <span className="flex flex-col items-end gap-1">
      <Button
        variant="outline"
        disabled={leaving}
        aria-busy={leaving}
        onClick={() => start.mutate()}
      >
        Neu anmelden
      </Button>
      {start.error && (
        <span role="alert" className="text-xs text-destructive-700">
          {start.error.message}
        </span>
      )}
    </span>
  );
}

const noServers = {
  imapHost: "",
  imapPort: "993",
  smtpHost: "",
  smtpPort: "587",
};

/** Email's Reconnect: the address stays, the password is taken again and tested as at connect. */
function EmailReconnectDialog({
  apiOrigin,
  integrationKey,
  address,
}: {
  apiOrigin: string;
  integrationKey: string;
  address: string;
}) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState("");
  const [changeServers, setChangeServers] = useState(false);
  const [servers, setServers] = useState(noServers);
  const id = useId();
  const reconnect = useMutation({
    ...emailReconnectMutation(apiOrigin),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries(integrationQueries(apiOrigin)),
        queryClient.invalidateQueries(
          connectionQuery(apiOrigin, integrationKey),
        ),
      ]);
      setOpen(false);
    },
  });
  const refusal = reconnect.error;
  const failedStep =
    refusal instanceof MailboxRefused &&
    refusal.refusal.error === "login_failed"
      ? refusal.refusal.step
      : null;
  const serverField = (name: keyof typeof noServers, label: string) => (
    <Field>
      <FieldLabel htmlFor={`${id}-${name}`}>{label}</FieldLabel>
      <Input
        id={`${id}-${name}`}
        type={name.endsWith("Port") ? "number" : "text"}
        value={servers[name]}
        onChange={(event) => {
          setServers({ ...servers, [name]: event.target.value });
          reconnect.reset();
        }}
      />
    </Field>
  );

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (reconnect.isPending) return;
        setOpen(next);
        if (!next) {
          setPassword("");
          setChangeServers(false);
          setServers(noServers);
          reconnect.reset();
        }
      }}
    >
      <DialogTrigger render={<Button variant="outline" />}>
        Neu anmelden
      </DialogTrigger>
      <DialogContent showCloseButton={false} className="sm:max-w-[520px]">
        <DialogHeader>
          <DialogTitle>E-Mail neu anmelden</DialogTitle>
          <DialogDescription>
            {address} · Deine Ordner, Freigaben und Agent-Einstellungen bleiben.
          </DialogDescription>
        </DialogHeader>
        <DialogBody>
          <form
            id={`${id}-form`}
            onSubmit={(event) => {
              event.preventDefault();
              reconnect.mutate({
                // New hosts alone keep the stored password.
                ...(password && { password }),
                ...(changeServers && {
                  servers: {
                    imap: {
                      host: servers.imapHost,
                      port: Number(servers.imapPort),
                    },
                    smtp: {
                      host: servers.smtpHost,
                      port: Number(servers.smtpPort),
                    },
                  },
                }),
              });
            }}
          >
            <FieldGroup className="gap-4">
              <Field>
                <FieldLabel htmlFor={`${id}-password`}>Passwort</FieldLabel>
                <Input
                  id={`${id}-password`}
                  type="password"
                  autoComplete="current-password"
                  value={password}
                  onChange={(event) => {
                    setPassword(event.target.value);
                    reconnect.reset();
                  }}
                />
                <FieldDescription className="text-xs leading-4">
                  Dein Uni-Passwort für E-Mail. Mit neuen Servern kannst du es
                  leer lassen. nunio prüft Lesen und Senden, bevor es speichert.
                </FieldDescription>
              </Field>
              {changeServers ? (
                <div className="grid grid-cols-[1fr_6rem] gap-3">
                  {serverField("imapHost", "IMAP-Server")}
                  {serverField("imapPort", "IMAP-Port")}
                  {serverField("smtpHost", "SMTP-Server")}
                  {serverField("smtpPort", "SMTP-Port")}
                </div>
              ) : (
                <button
                  type="button"
                  className="cursor-pointer self-start text-xs text-primary-600 hover:underline"
                  onClick={() => setChangeServers(true)}
                >
                  Server ändern
                </button>
              )}
              {failedStep && (
                <div
                  role="alert"
                  aria-label="Anmeldung fehlgeschlagen"
                  className="flex flex-wrap items-center gap-4 rounded-lg bg-destructive-50 px-3 py-2.5 text-[13px] leading-4.5 text-destructive-800"
                >
                  <span className="font-medium">Anmeldung fehlgeschlagen</span>
                  <Step ok={failedStep !== "imap"}>Lesen (IMAP)</Step>
                  {failedStep === "smtp" && (
                    <Step ok={false}>Senden (SMTP)</Step>
                  )}
                </div>
              )}
              {refusal && !failedStep && (
                <p role="alert" className="text-sm text-destructive-700">
                  {refusalMessage(refusal)}
                </p>
              )}
            </FieldGroup>
          </form>
        </DialogBody>
        <DialogFooter>
          <DialogClose
            render={<Button variant="outline" disabled={reconnect.isPending} />}
          >
            Abbrechen
          </DialogClose>
          <Button
            type="submit"
            form={`${id}-form`}
            disabled={reconnect.isPending || (!password && !changeServers)}
            aria-busy={reconnect.isPending}
          >
            Anmelden
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
