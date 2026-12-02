/**
 * Reading mail (#263, #265): `email.search` and `email.read` over IMAP, as a read session like an MCP Connection's.
 * The mailbox looks the same afterwards: every folder is opened read-only (EXAMINE) and every body fetched with
 * `BODY.PEEK`, so nothing is marked read, moved or deleted. Everything a mail carries, headers and folder names
 * included, reaches the model fenced as `Untrusted` data; only nunio's own refusals are not.
 */
import { setTimeout as sleep } from "node:timers/promises";
import { convert } from "html-to-text";
import type {
  FetchMessageObject,
  ImapFlow,
  ImapFlowOptions,
  MessageAddressObject,
  MessageStructureObject,
  SearchObject,
} from "imapflow";
import { NEEDS_RECONNECTION_TEXT } from "../access.js";
import type { ReadResult, ReadSession } from "../reads.js";
import { READ_RESULT_MAX_CHARACTERS, shapeText } from "../shape.js";
import { defaultFolder, readableFolders } from "./folders.js";
import { imapClient, mailEndpoint } from "./mailbox.js";
import type { MailServer } from "./providers.js";
import type { Lookup } from "./servers.js";

/** A mailbox as nunio reads it: the stored login and IMAP server, and the folders the student picked. */
export interface ReadableMailbox {
  username: string;
  password: string;
  imap: MailServer;
  /** The IMAP paths nunio may read. */
  folders: string[];
}

const DEFAULT_HITS = 20;
const MAX_HITS = 50;
const SNIPPET_CHARACTERS = 200;
/** How much of a hit's text part nunio fetches for its snippet. */
const SNIPPET_BYTES = 4_096;
/**
 * How much of a message's text part nunio fetches: enough for the 20,000 characters the model sees, even as HTML, and
 * little enough to keep converting hostile HTML short.
 */
const BODY_BYTES = 100_000;
/** The most UIDs a search takes the dates of: the latest to arrive, among which the newest by date are. */
const MAX_CANDIDATES = 1_000;
/** A hit's subject, an address and an attachment name are cut at this many characters. */
const MAX_FIELD = 300;
/** A hit's address and attachment lists show this many, then how many more there are. */
const MAX_LISTED = 10;
/** How long closing waits for the server to answer LOGOUT before it drops the connection. */
const LOGOUT_MS = 2_000;

/** A failure that is nunio's own answer to the model, never retried. */
export class Refused extends Error {}

export const messageNotFound = () =>
  new Refused(
    "message_not_found: no message with this id in the folders the student lets nunio read. Use an id email.search returned.",
  );

/** A message id: folder, UIDVALIDITY and UID, opaque to the model. */
function encodeId(folder: string, uidValidity: bigint, uid: number) {
  return Buffer.from(
    JSON.stringify([folder, uidValidity.toString(), uid]),
  ).toString("base64url");
}

export function decodeId(id: unknown) {
  try {
    const decoded: unknown = JSON.parse(
      Buffer.from(String(id), "base64url").toString("utf8"),
    );
    if (!Array.isArray(decoded)) return null;
    const [folder, uidValidity, uid] = decoded as unknown[];
    if (
      typeof folder !== "string" ||
      typeof uidValidity !== "string" ||
      !/^\d+$/.test(uidValidity) ||
      !Number.isSafeInteger(uid) ||
      (uid as number) < 1
    )
      return null;
    return { folder, uidValidity, uid: uid as number };
  } catch {
    return null;
  }
}

/** An address as a person writes it. */
const addresses = (list: MessageAddressObject[] | undefined) =>
  (list ?? []).map(({ name, address }) =>
    name ? `${name} <${address ?? ""}>` : (address ?? ""),
  );

/**
 * Whether a part is an attachment: marked as one, named (a file name, or a name on a part that isn't text), or an
 * attached mail.
 */
export const isAttachment = (node: MessageStructureObject) =>
  node.disposition?.toLowerCase() === "attachment" ||
  Boolean(node.dispositionParameters?.filename) ||
  node.type === "message/rfc822" ||
  (Boolean(node.parameters?.name) &&
    !node.type.startsWith("text/") &&
    !node.type.startsWith("multipart/"));

/** A message's parts, depth first: an attachment is one part, never opened, so an attached mail shows as one file. */
export function leaves(node: MessageStructureObject): MessageStructureObject[] {
  return node.childNodes?.length && !isAttachment(node)
    ? node.childNodes.flatMap(leaves)
    : [node];
}

/** The part a message's text comes from: its text/plain part, else its HTML; null if it has neither. */
export function textPart(structure: MessageStructureObject | undefined) {
  if (!structure) return null;
  const inline = leaves(structure).filter((node) => !isAttachment(node));
  const node =
    inline.find((n) => n.type === "text/plain") ??
    inline.find((n) => n.type === "text/html");
  if (!node) return null;
  return {
    // A message that is a single part has its body as its TEXT.
    section: node.part ?? "TEXT",
    html: node.type === "text/html",
    encoding: node.encoding?.toLowerCase(),
    charset: node.parameters?.charset,
  };
}

/** A text part's raw bytes as text, by the encoding and charset its structure names; an unknown charset reads as UTF-8. */
export function decodePart(
  raw: Buffer,
  { encoding, charset }: { encoding?: string; charset?: string },
) {
  const bytes =
    encoding === "base64"
      ? Buffer.from(raw.toString("latin1"), "base64")
      : encoding === "quoted-printable"
        ? Buffer.from(
            raw
              .toString("latin1")
              .replace(/=\r?\n/g, "")
              .replace(/=([0-9A-Fa-f]{2})/g, (_, hex: string) =>
                String.fromCharCode(Number.parseInt(hex, 16)),
              ),
            "latin1",
          )
        : raw;
  try {
    return new TextDecoder(charset ?? "utf-8").decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes);
  }
}

/** A message's attachments: name, type and the size of their decoded content. */
export function attachmentsOf(structure: MessageStructureObject | undefined) {
  if (!structure) return [];
  return leaves(structure)
    .filter(isAttachment)
    .map((node) => {
      const size = node.size ?? 0;
      return {
        name:
          node.dispositionParameters?.filename ??
          node.parameters?.name ??
          "unbenannt",
        type: node.type,
        // About: base64 carries 3 bytes in 4 characters, in lines of 76 and a line break.
        size:
          node.encoding?.toLowerCase() === "base64"
            ? Math.floor(((size - 2 * Math.ceil(size / 78)) * 3) / 4)
            : size,
      };
    });
}

/**
 * HTML as text, with link URLs inline as plain text and quoted history kept; null if it can't be converted. It runs
 * on the event loop, so its depth and breadth are bounded: past 64 levels the rest of a branch is left out.
 */
export function htmlToText(html: string): string | null {
  try {
    return convert(html, {
      wordwrap: false,
      limits: { maxDepth: 64, maxChildNodes: 5_000 },
      selectors: [
        { selector: "a", options: { hideLinkHrefIfSameAsText: true } },
        { selector: "img", format: "skip" },
      ],
    });
  } catch {
    return null;
  }
}

/** A field cut to `MAX_FIELD` characters. */
const clamped = (value: string) =>
  value.length > MAX_FIELD ? `${value.slice(0, MAX_FIELD)}…` : value;

/** A list cut to its first `MAX_LISTED`, then how many more there are. */
const listed = (values: string[]) =>
  values.length > MAX_LISTED
    ? [
        ...values.slice(0, MAX_LISTED).map(clamped),
        `+${values.length - MAX_LISTED} more`,
      ]
    : values.map(clamped);

/** UIDs as an IMAP sequence set, runs packed into ranges, such as `1:30,42`. */
export function packUids(uids: readonly number[]): string {
  const sorted = [...uids].sort((a, b) => a - b);
  const runs: string[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const start = sorted[i]!;
    while (sorted[i + 1] === sorted[i]! + 1) i++;
    runs.push(start === sorted[i] ? `${start}` : `${start}:${sorted[i]}`);
  }
  return runs.join(",");
}

/** Parses a `YYYY-MM-DD` argument; undefined if absent. */
function dateArgument(value: unknown, name: string) {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value))
    throw new Refused(`Refused: ${name} must be a date as YYYY-MM-DD.`);
  const date = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(date.getTime()))
    throw new Refused(`Refused: ${name} must be a date as YYYY-MM-DD.`);
  return date;
}

/** A search string argument; undefined if absent or blank. One with a line break or NUL is refused. */
function searchString(value: unknown, name: string) {
  if (typeof value !== "string" || value.trim() === "") return undefined;
  if (/[\r\n\0]/.test(value))
    throw new Refused(
      `Refused: ${name} must be on one line, with no line breaks.`,
    );
  return value;
}

/** Whether the server answered a command with NO or BAD: its answer, like a tool error, which no retry changes. */
const commandRefused = (error: unknown) => {
  const status = (error as { responseStatus?: string } | null)?.responseStatus;
  return status === "NO" || status === "BAD";
};

/**
 * The server refused the login of `mailbox`, which no retry fixes. imapflow marks it `authenticationFailed`; it is
 * also a tagged NO, so it must be told apart before a refused command is.
 */
export class LoginRefused extends Error {
  constructor(readonly mailbox: ReadableMailbox) {
    super("The mailbox refused the login");
    this.name = "LoginRefused";
  }
}

export const loginRefused = (error: unknown) =>
  (error as { authenticationFailed?: boolean } | null)?.authenticationFailed ===
  true;

/**
 * A read session on a mailbox. The client opens at the first read, connecting to the address nunio checked is
 * public, and stays open for the session. A read gets 30 s and one retry after the connection fails; a refused login
 * is final.
 */
export function openEmailReads(
  /** The mailbox, read at the first read; null when the Connection can't be read. */
  mailbox: () => Promise<ReadableMailbox | null>,
  {
    fakes,
    lookup,
    timeoutMs,
    logger,
    refused,
  }: {
    fakes: boolean;
    lookup?: Lookup;
    /** How long one read may take, opening the client included (`READ_TIMEOUT_MS`). */
    timeoutMs: number;
    /** The mailbox refused the login of `used`: sets the Connection to Needs reconnection, if those are still its. */
    refused?: (used: ReadableMailbox) => Promise<void>;
    /** Where the client logs, every command it sends included; a test seam. */
    logger?: ImapFlowOptions["logger"];
  },
): ReadSession {
  type Opened = Promise<{ client: ImapFlow; folders: string[] }>;
  let opened: Opened | undefined;

  function open() {
    if (opened) return opened;
    const opening: Opened = (async () => {
      const readable = await mailbox();
      if (!readable)
        throw new Refused("This Connection can't be read right now.");
      const { username, password, imap } = readable;
      const folders = readableFolders(readable.folders);
      const endpoint = await mailEndpoint("imap", imap, { fakes, lookup });
      if ("ok" in endpoint)
        throw new Refused("This Connection can't be read right now.");
      const client = imapClient(username, password, endpoint, logger);
      await client.connect().catch((error: unknown) => {
        throw loginRefused(error) ? new LoginRefused(readable) : error;
      });
      return { client, folders };
    })().catch((error: unknown) => {
      // Opened again by the retry or the next read, unless one already did.
      if (opened === opening) opened = undefined;
      throw error;
    });
    opened = opening;
    return opening;
  }

  /** Drops a client whose connection failed, so the retry or the next read opens another. */
  function discard(dead: typeof opened) {
    if (opened === dead) opened = undefined;
    void dead?.then(({ client }) => client.close()).catch(() => {});
  }

  /**
   * Opens a folder read-only (EXAMINE) and holds it; a folder the server refuses, as one deleted since the student
   * picked it, is `missing`.
   */
  async function examine(client: ImapFlow, folder: string, missing: Refused) {
    try {
      return await client.getMailboxLock(folder, { readOnly: true });
    } catch (error) {
      if ((error as { responseStatus?: string }).responseStatus === "NO")
        throw missing;
      throw error;
    }
  }

  /**
   * The text of a message's text part, from at most `maxBytes` of it, fetched with `BODY.PEEK` and decoded by its
   * structure rather than its MIME headers, which not every server serves for a nested part.
   */
  async function textOf(
    client: ImapFlow,
    uid: number,
    structure: MessageStructureObject | undefined,
    maxBytes: number,
  ): Promise<string | null> {
    const part = textPart(structure);
    if (!part) return "";
    const fetched = await client.fetchOne(
      String(uid),
      {
        uid: true,
        bodyParts: [{ key: part.section, start: 0, maxLength: maxBytes }],
      },
      { uid: true },
    );
    // The one section asked for, under whatever case the server answers its name in.
    const [raw] = fetched ? (fetched.bodyParts?.values() ?? []) : [];
    if (!raw) return "";
    const text = decodePart(raw, part);
    return part.html ? htmlToText(text) : text;
  }

  async function search(
    client: ImapFlow,
    folders: string[],
    args: Record<string, unknown>,
  ): Promise<string> {
    const folder =
      args.folder === undefined
        ? defaultFolder(folders)
        : folders.find((picked) => picked === args.folder);
    if (folder === undefined)
      throw new Refused(
        "Refused: search only one of the folders the student lets nunio read, as the folder parameter lists them.",
      );
    const limit = Math.min(
      MAX_HITS,
      Math.max(
        1,
        Number.isInteger(args.limit) ? (args.limit as number) : DEFAULT_HITS,
      ),
    );
    const query: SearchObject = {
      from: searchString(args.sender, "sender"),
      text: searchString(args.text, "text"),
      since: dateArgument(args.since, "since"),
      before: dateArgument(args.before, "before"),
      seen: args.unread === true ? false : undefined,
    };
    const lock = await examine(
      client,
      folder,
      new Refused("This folder can't be read right now."),
    );
    try {
      const uidValidity = client.mailbox ? client.mailbox.uidValidity : 0n;
      const filters = Object.fromEntries(
        Object.entries(query).filter(([, value]) => value !== undefined),
      );
      const found = await client.search(
        Object.keys(filters).length ? filters : { all: true },
        { uid: true },
      );
      // imapflow answers a SEARCH the server refused (NO, BAD, BADCHARSET) with false.
      if (!found) throw new Refused("The mailbox refused the search.");
      // Newest by the date the mailbox received them. Mail gets a higher UID as it arrives, so the newest by date are
      // among the latest to arrive; only those candidates' dates are fetched, as a packed set.
      const candidates = found.sort((a, b) => b - a).slice(0, MAX_CANDIDATES);
      const time = (m: FetchMessageObject) =>
        new Date(m.internalDate ?? 0).getTime();
      const newest = (
        candidates.length
          ? await client.fetchAll(
              packUids(candidates),
              { uid: true, internalDate: true },
              { uid: true },
            )
          : []
      )
        .sort((a, b) => time(b) - time(a) || b.uid - a.uid)
        .slice(0, limit);
      const fetched: FetchMessageObject[] = newest.length
        ? await client.fetchAll(
            packUids(newest.map((m) => m.uid)),
            {
              uid: true,
              flags: true,
              envelope: true,
              bodyStructure: true,
              internalDate: true,
            },
            { uid: true },
          )
        : [];
      fetched.sort((a, b) => time(b) - time(a) || b.uid - a.uid);
      const hits = [];
      for (const m of fetched) {
        const text = await textOf(
          client,
          m.uid,
          m.bodyStructure,
          SNIPPET_BYTES,
        );
        // Every field is bounded, so no one hit can fill the cap alone.
        hits.push({
          id: encodeId(folder, uidValidity, m.uid),
          from: listed(addresses(m.envelope?.from)),
          to: listed(addresses(m.envelope?.to)),
          cc: listed(addresses(m.envelope?.cc)),
          date: new Date(m.envelope?.date ?? m.internalDate ?? 0).toISOString(),
          subject: clamped(m.envelope?.subject ?? ""),
          unread: !m.flags?.has("\\Seen"),
          // A mail whose HTML can't be converted has no snippet.
          snippet: (text ?? "")
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, SNIPPET_CHARACTERS),
          attachments: listed(
            attachmentsOf(m.bodyStructure).map((a) => a.name),
          ),
        });
      }
      // The cap drops whole hits from the end, never part of one.
      let kept = hits.length;
      while (
        kept > 0 &&
        JSON.stringify(hits.slice(0, kept)).length > READ_RESULT_MAX_CHARACTERS
      )
        kept -= 1;
      return shapeText(JSON.stringify(hits.slice(0, kept)), {
        truncated: kept < hits.length,
      });
    } finally {
      lock.release();
    }
  }

  async function read(
    client: ImapFlow,
    folders: string[],
    args: Record<string, unknown>,
  ): Promise<string> {
    const id = decodeId(args.messageId);
    if (!id || !folders.includes(id.folder)) throw messageNotFound();
    const lock = await examine(client, id.folder, messageNotFound());
    try {
      if (
        !client.mailbox ||
        client.mailbox.uidValidity.toString() !== id.uidValidity
      )
        throw messageNotFound();
      const m = await client.fetchOne(
        String(id.uid),
        { uid: true, flags: true, envelope: true, bodyStructure: true },
        { uid: true },
      );
      if (!m) throw messageNotFound();
      const attachments = attachmentsOf(m.bodyStructure);
      // Bounded like a hit's fields, so the body always has room.
      const head = {
        id: args.messageId,
        folder: id.folder,
        from: listed(addresses(m.envelope?.from)),
        to: listed(addresses(m.envelope?.to)),
        cc: listed(addresses(m.envelope?.cc)),
        date: m.envelope?.date ? new Date(m.envelope.date).toISOString() : null,
        subject: clamped(m.envelope?.subject ?? ""),
        unread: !m.flags?.has("\\Seen"),
        attachments: attachments
          .slice(0, MAX_LISTED)
          .map((a) => ({ ...a, name: clamped(a.name) })),
        ...(attachments.length > MAX_LISTED
          ? { moreAttachments: attachments.length - MAX_LISTED }
          : {}),
      };
      const body = await textOf(client, m.uid, m.bodyStructure, BODY_BYTES);
      if (body === null) throw new Refused("This mail's text can't be shown.");
      return shapeText(`${JSON.stringify(head)}\n\n${body}`);
    } finally {
      lock.release();
    }
  }

  return {
    async read(toolName, args, { signal }): Promise<ReadResult> {
      for (let attempt = 1; ; attempt++) {
        const deadline = AbortSignal.any([
          signal,
          AbortSignal.timeout(timeoutMs),
        ]);
        let used: typeof opened;
        try {
          const call = (async () => {
            used = open();
            const { client, folders } = await used;
            if (toolName === "email.search")
              return search(client, folders, args);
            if (toolName === "email.read") return read(client, folders, args);
            throw new Refused(`Refused: ${toolName} is not a read tool.`);
          })();
          const aborted = new Promise<never>((_, reject) => {
            const stop = () => reject(deadline.reason);
            if (deadline.aborted) stop();
            deadline.addEventListener("abort", stop, { once: true });
          });
          // The losing call settles on its own once its client is closed.
          call.catch(() => {});
          return {
            outcome: "answered",
            text: await Promise.race([call, aborted]),
          };
        } catch (error) {
          if (error instanceof Refused)
            return { outcome: "failed", text: error.message };
          // Before a refused command: a refused LOGIN is a tagged NO too. Only the student can fix it, so it is never
          // retried.
          if (error instanceof LoginRefused && !signal.aborted) {
            discard(used);
            await refused?.(error.mailbox);
            return {
              outcome: "failed",
              text: NEEDS_RECONNECTION_TEXT,
              needsReconnection: true,
            };
          }
          if (commandRefused(error) && !signal.aborted)
            return {
              outcome: "failed",
              text: "The mailbox refused the request.",
            };
          // IMAP can't abort one command: the client goes, and the next read opens another.
          discard(used);
          signal.throwIfAborted();
          if (attempt > 1)
            return {
              outcome: "failed",
              text: deadline.aborted
                ? "The mailbox did not answer in time."
                : "The mailbox could not be reached.",
            };
        }
      }
    },
    async close() {
      const closing = opened;
      opened = undefined;
      // A server that doesn't answer LOGOUT soon is dropped, so it can't hold up the end of a turn.
      await closing
        ?.then(async ({ client }) => {
          const timer = sleep(LOGOUT_MS, undefined, { ref: false });
          await Promise.race([client.logout().catch(() => {}), timer]);
          client.close();
        })
        .catch(() => {});
    },
  };
}
