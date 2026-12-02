/**
 * Sending mail (#263, #259): `email.send`, `email.reply` and `email.forward`, each a write the student approved. nunio
 * builds the MIME once, as plain UTF-8 text from the Connection's own address with nothing added, sends it over SMTP
 * with no retry, then APPENDs the same bytes to Sent unless the provider files its own copy. A reply's recipients,
 * subject and threading come from the original, and a forward carries the original's attachments, so the model only
 * writes text and, for a send or forward, names recipients.
 */

import { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import type { ExecutorResult } from "@nunio/delegation";
import type {
  ImapFlow,
  MessageAddressObject,
  MessageStructureObject,
} from "imapflow";
import MailComposer from "nodemailer/lib/mail-composer";
import SMTPConnection from "nodemailer/lib/smtp-connection";
import { shapeText } from "../shape.js";
import { readableFolders } from "./folders.js";
import type { MailEndpoint } from "./mailbox.js";
import { imapClient, mailEndpoint, servername } from "./mailbox.js";
import type { MailServer } from "./providers.js";
import type { ReadableMailbox } from "./reads.js";
import {
  attachmentsOf,
  decodeId,
  decodePart,
  htmlToText,
  isAttachment,
  LoginRefused,
  leaves,
  loginRefused,
  messageNotFound,
  Refused,
  textPart,
} from "./reads.js";
import type { Lookup } from "./servers.js";

/** A mailbox as nunio sends from it. */
export interface SendingMailbox extends ReadableMailbox {
  /** The Connection's address: the only one nunio sends from, with no display name. */
  address: string;
  smtp: MailServer;
  /** Whether the provider files a copy of what is sent in Sent itself, so nunio must not APPEND one. */
  filesOwnSentCopy: boolean;
}

/** A message as nunio sends it. */
export interface Draft {
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  text: string;
  inReplyTo?: string;
  references?: string[];
  attachments?: { filename: string; contentType: string; content: Buffer }[];
}

/** What nunio takes from the mail a reply or forward is for. Addresses are plain, as `name@host`. */
export interface OriginalMail {
  from: string[];
  replyTo: string[];
  to: string[];
  cc: string[];
  /** As a person reads them, names included: for a forward's header block. */
  shown: { from: string[]; to: string[]; cc: string[] };
  subject: string;
  date: Date | null;
  messageId: string | null;
  references: string[];
  /** Its text, for a forward; empty when not fetched. */
  text: string;
  /** Its attachments with their content, for a forward; empty when not fetched. */
  attachments: NonNullable<Draft["attachments"]>;
  attachmentNames: string[];
}

/** What a reply or forward the student is asked about will send, beyond its arguments. */
export interface MailPreview {
  to: string[];
  cc: string[];
  subject: string;
  /** A forward's whole text; null for a reply, whose body is its argument. */
  body: string | null;
  attachments: string[];
}

/** How long a sent message may take to answer at all; past the gate's 60 s it is Unconfirmed, but runs on to this. */
const ANSWER_TIMEOUT_MS = 5 * 60_000;
/** How long connecting and the server's greeting may take; a handshake that never completes sent nothing. */
const CONNECT_TIMEOUT_MS = 10_000;
/** How long saving the copy in Sent may take once the mail is sent. */
const SENT_COPY_TIMEOUT_MS = 30_000;
/** How long reading the original for a card may take; the card shows the arguments alone past it. */
const PREVIEW_TIMEOUT_MS = 10_000;
/** How long closing waits for the server to answer LOGOUT before it drops the connection. */
const LOGOUT_MS = 2_000;
/** A reply carries at most this many of the original's References, the latest, so a hostile mail can't bloat it. */
const MAX_REFERENCES = 20;

/** One address as an argument names it: `name@host`, with no display name, group or list. */
const PLAIN_ADDRESS = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+$/;
const MESSAGE_ID = /^<[^<>\s]+>$/;

const isAddress = (value: unknown): value is string =>
  typeof value === "string" && value.length <= 254 && PLAIN_ADDRESS.test(value);

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Addresses without repeats, first one kept. */
const unique = (list: string[]) =>
  list.filter((a, n) => list.findIndex((b) => same(a, b)) === n);

/** The arguments each tool takes. */
const argumentsOf: Record<string, string[]> = {
  "email.send": ["to", "cc", "bcc", "subject", "body"],
  "email.reply": ["messageId", "replyAll", "body"],
  "email.forward": ["messageId", "to", "cc", "note"],
};

function recipients(value: unknown, name: string, required = false) {
  if (value === undefined && !required) return [];
  if (!Array.isArray(value) || (required && value.length === 0))
    throw new Refused(
      `Refused: ${name} must be a list of email addresses${required ? ", at least one" : ""}.`,
    );
  if (!value.every(isAddress))
    throw new Refused(
      `Refused: ${name} must hold plain email addresses, such as name@uni.de, with no names.`,
    );
  return value;
}

function text(value: unknown, name: string, { oneLine = false } = {}) {
  if (typeof value !== "string")
    throw new Refused(`Refused: ${name} must be text.`);
  if (oneLine && /[\r\n]/.test(value))
    throw new Refused(`Refused: ${name} must be on one line.`);
  return value;
}

/** `subject` with `prefix`, unless it already starts with one of `prefixes`. */
const prefixed = (prefix: string, prefixes: RegExp, subject: string) =>
  prefixes.test(subject.trim()) ? subject : `${prefix} ${subject}`;

/**
 * A reply to `original` from `own`: to its Reply-To, else its sender, and with `replyAll` everyone else it went to,
 * the student never among them. A reply to the student's own mail goes to whom it was sent.
 */
export function replyDraft(
  own: string,
  original: OriginalMail,
  { replyAll, body }: { replyAll: boolean; body: string },
): Draft {
  const others = (list: string[]) => list.filter((a) => !same(a, own));
  const primary = others(
    original.replyTo.length ? original.replyTo : original.from,
  );
  const to = unique(primary.length ? primary : others(original.to));
  const cc = replyAll
    ? unique(others([...original.to, ...original.cc])).filter(
        (a) => !to.some((b) => same(a, b)),
      )
    : [];
  return {
    to,
    cc,
    bcc: [],
    subject: prefixed("Re:", /^(re|aw):/i, original.subject),
    text: body,
    ...(original.messageId && {
      inReplyTo: original.messageId,
      references: [
        ...original.references.slice(-(MAX_REFERENCES - 1)),
        original.messageId,
      ],
    }),
  };
}

const forwardedDate = new Intl.DateTimeFormat("de-DE", {
  dateStyle: "full",
  timeStyle: "short",
  timeZone: "Europe/Berlin",
});

/** A forward of `original`: the note, then the original's header block and text, with its attachments. */
export function forwardDraft(
  original: OriginalMail,
  { to, cc, note }: { to: string[]; cc: string[]; note: string },
): Draft {
  const header = [
    "---------- Weitergeleitete Nachricht ----------",
    `Von: ${original.shown.from.join(", ")}`,
    ...(original.date ? [`Datum: ${forwardedDate.format(original.date)}`] : []),
    `Betreff: ${original.subject}`,
    `An: ${original.shown.to.join(", ")}`,
    ...(original.shown.cc.length
      ? [`Cc: ${original.shown.cc.join(", ")}`]
      : []),
  ].join("\n");
  return {
    to,
    cc,
    bcc: [],
    subject: prefixed("Fwd:", /^(fwd?|wg):/i, original.subject),
    text: `${note ? `${note}\n\n` : ""}${header}\n\n${original.text}`,
    attachments: original.attachments,
  };
}

/** The message's bytes, built once: what is sent is what lands in Sent. */
export async function composeMail(from: string, draft: Draft) {
  const node = new MailComposer({
    // The address alone: no display name, no alias.
    from,
    to: draft.to,
    cc: draft.cc,
    bcc: draft.bcc,
    subject: draft.subject,
    // Plain text only: no HTML, signature or footer.
    text: draft.text,
    ...(draft.inReplyTo && { inReplyTo: draft.inReplyTo }),
    ...(draft.references && { references: draft.references }),
    ...(draft.attachments?.length && { attachments: draft.attachments }),
  }).compile();
  const raw = await node.build();
  const envelope = node.getEnvelope();
  return {
    raw,
    messageId: node.messageId(),
    envelope: { from: envelope.from || from, to: envelope.to },
  };
}

/** Addresses of an envelope field: plain ones, and as a person reads them. */
function addressesOf(list: MessageAddressObject[] | undefined) {
  const valid = (list ?? []).filter((a) => isAddress(a.address));
  return {
    plain: valid.map((a) => a.address!),
    shown: valid.map((a) => (a.name ? `${a.name} <${a.address}>` : a.address!)),
  };
}

/** The Message-IDs a References header lists. */
const referencesIn = (headers: Buffer | undefined) =>
  (headers?.toString("utf8").match(/<[^<>\s]+>/g) ?? []).slice(-MAX_REFERENCES);

/**
 * The mail an id names, from a folder the student lets nunio read, opened read-only and fetched with PEEK. An id
 * outside those folders, or made stale by a new `UIDVALIDITY`, is `message_not_found`. Its text and its
 * attachments' content are fetched only when asked for.
 */
async function originalOf(
  client: ImapFlow,
  folders: string[],
  messageId: unknown,
  fetch: { text: boolean; attachments: boolean },
): Promise<OriginalMail> {
  const id = decodeId(messageId);
  if (!id || !readableFolders(folders).includes(id.folder))
    throw messageNotFound();
  const lock = await client
    .getMailboxLock(id.folder, { readOnly: true })
    .catch((error: unknown) => {
      throw (error as { responseStatus?: string }).responseStatus === "NO"
        ? messageNotFound()
        : error;
    });
  try {
    if (
      !client.mailbox ||
      client.mailbox.uidValidity.toString() !== id.uidValidity
    )
      throw messageNotFound();
    const m = await client.fetchOne(
      String(id.uid),
      {
        uid: true,
        envelope: true,
        bodyStructure: true,
        headers: ["references"],
      },
      { uid: true },
    );
    if (!m) throw messageNotFound();
    const from = addressesOf(m.envelope?.from);
    const to = addressesOf(m.envelope?.to);
    const cc = addressesOf(m.envelope?.cc);
    const messageIdHeader = m.envelope?.messageId?.trim() ?? "";
    return {
      from: from.plain,
      replyTo: addressesOf(m.envelope?.replyTo).plain,
      to: to.plain,
      cc: cc.plain,
      shown: { from: from.shown, to: to.shown, cc: cc.shown },
      subject: (m.envelope?.subject ?? "").replace(/[\r\n]+/g, " "),
      date: m.envelope?.date ? new Date(m.envelope.date) : null,
      messageId: MESSAGE_ID.test(messageIdHeader) ? messageIdHeader : null,
      references: referencesIn(m.headers),
      attachmentNames: attachmentsOf(m.bodyStructure).map((a) => a.name),
      ...(await contentOf(client, m.uid, m.bodyStructure, fetch)),
    };
  } finally {
    lock.release();
  }
}

/** A mail's whole text, as `email.read` shows it, and its attachments' content, unchanged; each if asked for. */
async function contentOf(
  client: ImapFlow,
  uid: number,
  structure: MessageStructureObject | undefined,
  fetch: { text: boolean; attachments: boolean },
) {
  const part = fetch.text ? textPart(structure) : null;
  let text = "";
  if (part) {
    const fetched = await client.fetchOne(
      String(uid),
      { uid: true, bodyParts: [part.section] },
      { uid: true },
    );
    const [raw] = fetched ? (fetched.bodyParts?.values() ?? []) : [];
    const decoded = raw ? decodePart(raw, part) : "";
    const converted = part.html ? htmlToText(decoded) : decoded;
    if (converted === null)
      throw new Refused("Refused: this mail's text can't be forwarded.");
    text = converted;
  }
  const attached =
    structure && fetch.attachments
      ? leaves(structure).filter(isAttachment)
      : [];
  const names = attachmentsOf(structure).map((a) => a.name);
  // A message that is one attachment has its content as its first part.
  const sections = attached.map((node) => node.part ?? "1");
  const downloaded = sections.length
    ? await client.downloadMany(String(uid), sections, { uid: true })
    : {};
  const attachments = attached.map((node, n) => {
    const content = downloaded[sections[n]!]?.content;
    if (!content)
      throw new Refused("Refused: this mail's attachments can't be forwarded.");
    return { filename: names[n]!, contentType: node.type, content };
  });
  return { text, attachments };
}

interface ImapOptions {
  fakes: boolean;
  lookup?: Lookup;
  signal: AbortSignal;
}

/** The mailbox can't be reached; nothing was sent. */
class Unreachable extends Error {}

/** Runs `work` on an IMAP client of the mailbox, logged in, within `signal`; then logs out. */
async function withImap<T>(
  mailbox: SendingMailbox,
  work: (client: ImapFlow) => Promise<T>,
  { fakes, lookup, signal }: ImapOptions,
): Promise<T> {
  const endpoint = await mailEndpoint("imap", mailbox.imap, { fakes, lookup });
  if ("ok" in endpoint) throw new Unreachable();
  const client = imapClient(mailbox.username, mailbox.password, endpoint);
  const run = (async () => {
    await client.connect().catch((error: unknown) => {
      throw loginRefused(error) ? new LoginRefused(mailbox) : error;
    });
    return work(client);
  })();
  // The losing side settles once the client is closed.
  run.catch(() => {});
  try {
    return await Promise.race([
      run,
      new Promise<never>((_, reject) => {
        const stop = () => reject(new Unreachable());
        if (signal.aborted) stop();
        signal.addEventListener("abort", stop, { once: true });
      }),
    ]);
  } finally {
    void Promise.race([
      client.logout().catch(() => {}),
      sleep(LOGOUT_MS, undefined, { ref: false }),
    ]).then(() => client.close());
  }
}

/** What a write will send: its arguments checked, and for a reply or forward, the original read. */
async function draftFor(
  mailbox: SendingMailbox,
  toolName: string,
  args: Record<string, unknown>,
  options: ImapOptions & { attachments: boolean },
): Promise<Draft & { attachmentNames: string[] }> {
  const allowed = argumentsOf[toolName];
  if (!allowed)
    throw new Refused(`Refused: ${toolName} is not a tool nunio sends with.`);
  const unknown = Object.keys(args).filter((name) => !allowed.includes(name));
  if (unknown.length)
    throw new Refused(`Refused: ${toolName} takes no ${unknown.join(", ")}.`);
  const original = () =>
    withImap(
      mailbox,
      (client) =>
        originalOf(client, mailbox.folders, args.messageId, {
          text: toolName === "email.forward",
          attachments: toolName === "email.forward" && options.attachments,
        }),
      options,
    );
  if (toolName === "email.send")
    return {
      to: recipients(args.to, "to", true),
      cc: recipients(args.cc, "cc"),
      bcc: recipients(args.bcc, "bcc"),
      subject: text(args.subject, "subject", { oneLine: true }),
      text: text(args.body, "body"),
      attachmentNames: [],
    };
  if (toolName === "email.reply") {
    if (typeof args.replyAll !== "boolean")
      throw new Refused("Refused: replyAll must be true or false.");
    const body = text(args.body, "body");
    const draft = replyDraft(mailbox.address, await original(), {
      replyAll: args.replyAll,
      body,
    });
    if (!draft.to.length)
      throw new Refused(
        "Refused: this mail has no one to reply to but the student.",
      );
    return { ...draft, attachmentNames: [] };
  }
  const to = recipients(args.to, "to", true);
  const cc = recipients(args.cc, "cc");
  const note = args.note === undefined ? "" : text(args.note, "note");
  const forwarded = await original();
  return {
    ...forwardDraft(forwarded, { to, cc, note }),
    attachmentNames: forwarded.attachmentNames,
  };
}

/** How SMTP took the message. */
type Submitted =
  /** `250`: the server took it, perhaps refusing some recipients. */
  | { status: "accepted"; serverMessageId?: string; rejected: string[] }
  /** Nothing was sent: refused before DATA, or no connection; with the server's reply. */
  | { status: "not_sent"; response?: string }
  /** The server refused the stored login. */
  | { status: "login_refused" }
  /** The message went out and no answer came: nobody knows whether it was taken. */
  | { status: "unknown" };

/**
 * What an SMTP error means, given whether the message itself began to go out. Once it did, any answer but `250`,
 * a refusal included, leaves it Unconfirmed (#299). A permanent refusal of the login is the student's to fix.
 */
function submittedOf(error: unknown, started: boolean): Submitted {
  const { code, responseCode, response } = (error ?? {}) as {
    code?: string;
    responseCode?: number;
    response?: string;
  };
  if (!started)
    return code === "EAUTH" && responseCode !== undefined && responseCode >= 500
      ? { status: "login_refused" }
      : {
          status: "not_sent",
          ...(code === "EENVELOPE" && response && { response }),
        };
  return { status: "unknown" };
}

/**
 * Sends `raw` with no retry. The message counts as sent from the moment its bytes go out after DATA, so a failure
 * before that sent nothing. Once `signal` has aborted, the message never goes out; one already out runs on to its own
 * answer or `answerTimeoutMs`, while this answers `unknown`.
 */
function submit(
  endpoint: MailEndpoint,
  { username, password }: SendingMailbox,
  { raw, envelope }: Awaited<ReturnType<typeof composeMail>>,
  { signal, answerTimeoutMs }: { signal: AbortSignal; answerTimeoutMs: number },
): Promise<Submitted> {
  return new Promise((resolve) => {
    let started = false;
    let settled = false;
    const connection = new SMTPConnection({
      host: endpoint.address,
      port: endpoint.port,
      secure: endpoint.tls === "implicit",
      requireTLS: endpoint.tls === "starttls",
      servername: servername(endpoint.host),
      tls: { servername: servername(endpoint.host) },
      connectionTimeout: CONNECT_TIMEOUT_MS,
      greetingTimeout: CONNECT_TIMEOUT_MS,
      socketTimeout: answerTimeoutMs,
      logger: false,
    });
    const settle = (submitted: Submitted) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      resolve(submitted);
    };
    const fail = (error: unknown) => {
      connection.close();
      settle(submittedOf(error, started));
    };
    function onAbort() {
      settle(started ? { status: "unknown" } : { status: "not_sent" });
      if (!started) connection.close();
    }
    // Also after settling: an error is never left unhandled.
    connection.on("error", fail);
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    connection.connect((error) => {
      if (error) return fail(error);
      connection.login({ user: username, pass: password }, (error) => {
        if (error) return fail(error);
        // Read only once the server said go ahead to DATA.
        const message = new Readable({
          read() {
            if (signal.aborted)
              return this.destroy(new Error("The write's time ran out"));
            started = true;
            this.push(raw);
            this.push(null);
          },
        });
        connection.send(envelope, message, (error, info) => {
          if (error || !info) return fail(error);
          connection.quit();
          settle({
            status: "accepted",
            serverMessageId: info.serverMessageId,
            rejected: (info.rejected ?? []).map(String),
          });
        });
      });
    });
  });
}

/** Saves the sent bytes in the Sent folder, unless the provider files its own copy; whether a copy is there. */
async function saveSentCopy(
  mailbox: SendingMailbox,
  raw: Buffer,
  options: ImapOptions,
): Promise<"saved" | "filed_by_provider" | "missing"> {
  if (mailbox.filesOwnSentCopy) return "filed_by_provider";
  try {
    return await withImap(
      mailbox,
      async (client) => {
        const sent = (await client.list()).find(
          (folder) => folder.specialUse === "\\Sent",
        );
        if (!sent) return "missing";
        return (await client.append(sent.path, raw, ["\\Seen"]))
          ? "saved"
          : "missing";
      },
      {
        ...options,
        // Within the gate's time too: the write is done either way.
        signal: AbortSignal.any([
          options.signal,
          AbortSignal.timeout(SENT_COPY_TIMEOUT_MS),
        ]),
      },
    );
  } catch {
    return "missing";
  }
}

const copyLine = {
  saved: "A copy is in the student's Sent folder.",
  filed_by_provider: "The mail provider files the copy in Sent itself.",
  missing:
    "nunio could not confirm a copy in the student's Sent folder; the mail was sent all the same.",
};

const failed = (
  detail: "not_sent" | "needs_reconnection",
  result: string,
): ExecutorResult => ({ status: "rejected", detail, result });

const notSent = () =>
  failed("not_sent", "The mail server could not be reached. Nothing was sent.");

/**
 * Sends one write the student approved, as the gate's executor does: done with the Message-ID on `250`, failed
 * when nothing was sent, ambiguous once the message went out with no answer. A refused login sets Needs
 * reconnection through `refused`. The Sent copy never makes a sent mail fail: its result notes a missing copy.
 */
export async function writeEmail(
  /** The mailbox, read when the write is performed; null when the Connection can't be used. */
  load: () => Promise<SendingMailbox | null>,
  toolName: string,
  args: Record<string, unknown>,
  {
    fakes,
    lookup,
    signal,
    answerTimeoutMs = ANSWER_TIMEOUT_MS,
    refused,
  }: {
    fakes: boolean;
    lookup?: Lookup;
    /** The gate's timeout: it may stop the write before its message goes out, never after. */
    signal: AbortSignal;
    /** How long a sent message may take to answer at all; a test seam. */
    answerTimeoutMs?: number;
    /** The mailbox refused the login of `used`: sets the Connection to Needs reconnection, if those are still its. */
    refused?: (used: SendingMailbox) => Promise<void>;
  },
): Promise<ExecutorResult> {
  const mailbox = await load();
  if (!mailbox) return notSent();
  const loginRefused = async () => {
    await refused?.(mailbox);
    return failed(
      "needs_reconnection",
      "The mail server refused the Connection's login; the student must reconnect it. Nothing was sent.",
    );
  };
  let draft: Draft;
  try {
    draft = await draftFor(mailbox, toolName, args, {
      fakes,
      lookup,
      signal,
      attachments: true,
    });
  } catch (error) {
    if (error instanceof Refused)
      return failed("not_sent", `${error.message} Nothing was sent.`);
    if (error instanceof LoginRefused) return loginRefused();
    return notSent();
  }
  const smtp = await mailEndpoint("smtp", mailbox.smtp, { fakes, lookup });
  if ("ok" in smtp || signal.aborted) return notSent();
  const composed = await composeMail(mailbox.address, draft);
  const submitted = await submit(smtp, mailbox, composed, {
    signal,
    answerTimeoutMs,
  });
  if (submitted.status === "unknown") return { status: "ambiguous" };
  if (submitted.status === "login_refused") return loginRefused();
  if (submitted.status === "not_sent")
    return failed(
      "not_sent",
      submitted.response
        ? `The mail server refused the mail. Nothing was sent. Its answer:\n${shapeText(submitted.response)}`
        : "The mail server could not be reached. Nothing was sent.",
    );
  // A server that replaces the Message-ID names the one the mail carries now.
  const messageId = submitted.serverMessageId ?? composed.messageId;
  const copy = await saveSentCopy(mailbox, composed.raw, {
    fakes,
    lookup,
    signal,
  });
  return {
    status: "done",
    effect: { messageId },
    result: `Sent. ${copyLine[copy]}\n${shapeText(
      JSON.stringify({
        messageId,
        to: draft.to,
        cc: draft.cc,
        bcc: draft.bcc,
        subject: draft.subject,
        ...(draft.attachments?.length && {
          attachments: draft.attachments.map((a) => a.filename),
        }),
        ...(submitted.rejected.length && {
          refusedRecipients: submitted.rejected,
        }),
      }),
    )}`,
  };
}

/**
 * What a reply or forward will send beyond its arguments, for the card that asks the student: its recipients and
 * subject, derived as when it is sent, and a forward's full body and attachments. Null for a send, whose arguments
 * say it all, or when the original can't be read now.
 */
export async function previewEmail(
  load: () => Promise<SendingMailbox | null>,
  toolName: string,
  args: Record<string, unknown>,
  { fakes, lookup }: { fakes: boolean; lookup?: Lookup },
): Promise<MailPreview | null> {
  if (toolName !== "email.reply" && toolName !== "email.forward") return null;
  try {
    const mailbox = await load();
    if (!mailbox) return null;
    const draft = await draftFor(mailbox, toolName, args, {
      fakes,
      lookup,
      signal: AbortSignal.timeout(PREVIEW_TIMEOUT_MS),
      attachments: false,
    });
    return {
      to: draft.to,
      cc: draft.cc,
      subject: draft.subject,
      // A reply's body is its argument; a forward's is the note above the original.
      body: toolName === "email.forward" ? draft.text : null,
      attachments: draft.attachmentNames,
    };
  } catch {
    return null;
  }
}
