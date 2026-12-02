import type { PrismaClient } from "@nunio/db";
import type { Principal } from "@nunio/delegation";
import { withOwner } from "@nunio/delegation";
import type { ConnectionCredentialKeys } from "@nunio/keys";
import { setNeedsReconnection } from "../access.js";
import type { MailServer } from "./providers.js";
import { filesOwnSentCopy } from "./providers.js";
import type { ReadableMailbox } from "./reads.js";
import type { SendingMailbox } from "./writes.js";

/**
 * A student's Email Connection as nunio reads and sends through it. Its credentials are opened at each `mailbox()`
 * and never leave this package.
 */
export function emailConnection(
  {
    db,
    credentials,
  }: { db: PrismaClient; credentials: ConnectionCredentialKeys },
  p: Principal,
  connectionId: string,
) {
  /** The sealed credentials each mailbox came from, so a refused login names the credentials it refused. */
  const sealedOf = new WeakMap<ReadableMailbox, string>();
  return {
    /** The mailbox, if the Connection is the student's, Connected, and through the offered Email Integration. */
    async mailbox(): Promise<SendingMailbox | null> {
      const row = await withOwner(db, p, (tx) =>
        tx.connection.findFirst({
          where: { id: connectionId, state: "connected" },
          include: { credential: true, integration: true },
        }),
      );
      const { integration, credential } = row ?? {};
      if (
        !row?.servers ||
        !credential ||
        integration?.kind !== "email" ||
        integration.status !== "offered"
      )
        return null;
      const { username, password } = JSON.parse(
        credentials.open(row.id, {
          version: credential.keyVersion,
          ciphertext: credential.ciphertext,
        }),
      ) as { username: string; password: string };
      const { imap, smtp } = row.servers as unknown as {
        imap: MailServer;
        smtp: MailServer;
      };
      const mailbox = {
        username,
        password,
        address: row.accountLabel,
        imap,
        smtp,
        folders: row.folders,
        filesOwnSentCopy: filesOwnSentCopy(smtp.host),
      };
      sealedOf.set(mailbox, credential.ciphertext);
      return mailbox;
    },
    /** The mailbox refused the login of `used`: Needs reconnection, if those credentials are still the Connection's. */
    async refused(used: ReadableMailbox) {
      const credential = sealedOf.get(used);
      if (credential)
        await withOwner(db, p, (tx, studentId) =>
          setNeedsReconnection(tx, {
            studentId,
            connectionId,
            cause: "login_failed",
            credential,
          }),
        );
    },
  };
}
