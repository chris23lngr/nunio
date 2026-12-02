/**
 * Reading through a Connection (#272, ADR-0028): a session per turn or step and Connection that opens its client on
 * the first call and closes when the turn or step ends. Each read gets 30 s, and one retry after a transport failure,
 * a 429 or a 5xx; what the model sees of it is shaped first (see `shape.ts`).
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import type { MCPClient } from "@ai-sdk/mcp";
import { createMCPClient, MCPClientError } from "@ai-sdk/mcp";
import type { PrismaClient } from "@nunio/db";
import type { Principal } from "@nunio/delegation";
import { withOwner } from "@nunio/delegation";
import type { ConnectionCredentialKeys } from "@nunio/keys";
import type { McpAccess, McpServer } from "./access.js";
import {
  connectionAccess,
  NEEDS_RECONNECTION_TEXT,
  NeedsReconnection,
  setNeedsReconnection,
  Unavailable,
} from "./access.js";
import type { ListedTool } from "./drift.js";
import type { MailServer } from "./email/providers.js";
import type { ReadableMailbox } from "./email/reads.js";
import { openEmailReads } from "./email/reads.js";
import { publicFetch } from "./public-fetch.js";
import type { ToolResult } from "./shape.js";
import { shapeError, shapeResult } from "./shape.js";

/** How long one read call may take, retry not included. */
export const READ_TIMEOUT_MS = 30_000;

/** The longest `Retry-After` nunio waits before its one retry; a service asking for longer isn't retried. */
const MAX_RETRY_AFTER_MS = 5_000;

/** How long nunio waits before its retry when the service names no time. */
const DEFAULT_RETRY_DELAY_MS = 500;

/** One read as the model gets it: answered or failed, with text that is either fenced service text or nunio's own. */
export interface ReadResult {
  outcome: "answered" | "failed";
  text: string;
  /** The read found the Connection needs reconnection; it is marked so. */
  needsReconnection?: true;
}

/** A Connection's reads for one turn or step. Nothing is opened until the first read. */
export interface ReadSession {
  /** Calls a read tool by the server's own name. Throws only when `signal` aborts. */
  read(
    toolName: string,
    args: Record<string, unknown>,
    options: { signal: AbortSignal },
  ): Promise<ReadResult>;
  /** Closes the client, if a read opened one. */
  close(): Promise<void>;
}

/** The service refused the Connection's sign-in: a 401, or a 403 `insufficient_scope`. */
export class SignInRefused extends Error {
  constructor(readonly reason: "unauthorized" | "insufficient_scope") {
    super(`The service refused the Connection's sign-in (${reason})`);
    this.name = "SignInRefused";
  }
}

/** The read's 30 s ran out before nunio could send the call. */
class DeadlinePassed extends Error {}

/** The time left until `until`; none left fails the attempt at once. */
function remaining(until: number) {
  const ms = until - Date.now();
  if (ms <= 0) throw new DeadlinePassed();
  return ms;
}

/**
 * The `Retry-After` of the latest response, set by the fetch inside the async context of the read, or of the opening
 * of the client, that sent it.
 */
const retryAfter = new AsyncLocalStorage<{ ms?: number }>();

/** The `Retry-After` a failed opening was told, kept with its error for every read that waited on it. */
const openingRetryAfter = new WeakMap<object, number | undefined>();

/** A `Retry-After` value in milliseconds: delay seconds or an HTTP date. */
function retryAfterMs(value: string | null): number | undefined {
  if (value === null) return undefined;
  const seconds = Number(value);
  if (value.trim() !== "" && Number.isFinite(seconds))
    return Math.max(0, seconds * 1000);
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

/**
 * An SSE stream's body that ends when its connection drops, rather than erroring. The SDK then sees the stream end and
 * stops sending on it, and its fire-and-forget `reader.cancel()` on close settles instead of rejecting unhandled.
 */
function endingQuietly(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      } catch {
        controller.close();
      }
    },
    cancel: (reason) => reader.cancel(reason).catch(() => {}),
  });
}

/**
 * The fetch an MCP client gets: only the catalog's server (its URL for Streamable HTTP, its origin for SSE, whose
 * endpoint the server names), through `publicFetch`, noting a 429's or a 5xx's `Retry-After` for the read under way.
 * An SSE stream may go quiet between steps, so its body may wait as long as it takes; each call has its own deadline.
 * A dropped SSE stream ends quietly (see `endingQuietly`).
 */
function serverFetch(
  mcpUrl: string,
  type: "http" | "sse",
  {
    fakes,
    timeoutMs,
    send,
  }: { fakes: boolean; timeoutMs: number; send?: typeof fetch },
): typeof fetch {
  const base =
    send ??
    publicFetch(fakes, {
      timeoutMs,
      bodyTimeoutMs: type === "sse" ? 0 : timeoutMs,
      purpose: "MCP",
    });
  const server = new URL(mcpUrl);
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (
      url.origin !== server.origin ||
      (type === "http" && url.href !== server.href)
    )
      throw new Error("MCP requests go only to the Integration's server");
    // Only the latest response counts: an earlier one's Retry-After was answered by this request.
    const observed = retryAfter.getStore();
    if (observed) observed.ms = undefined;
    const response = await base(input, init);
    // Refused sign-ins are told apart here: the SDK's error keeps only the status.
    if (
      response.status === 401 ||
      (response.status === 403 &&
        /\binsufficient_scope\b/.test(
          response.headers.get("www-authenticate") ?? "",
        ))
    ) {
      void response.body?.cancel().catch(() => {});
      throw new SignInRefused(
        response.status === 401 ? "unauthorized" : "insufficient_scope",
      );
    }
    if (observed && (response.status === 429 || response.status >= 500))
      observed.ms = retryAfterMs(response.headers.get("retry-after"));
    if (
      type === "sse" &&
      (init?.method ?? "GET") === "GET" &&
      response.ok &&
      response.body
    )
      return new Response(endingQuietly(response.body), {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    return response;
  };
}

/** Whether the server doesn't speak Streamable HTTP, so SSE is worth a try. */
const noStreamableHttp = (error: unknown) =>
  MCPClientError.isInstance(error) &&
  (error.statusCode === 404 || error.statusCode === 405);

/**
 * Opens an MCP client to the server, over Streamable HTTP with SSE as the fallback, or SSE when the row says so, in
 * the time left until `until`.
 */
export async function connect(
  server: McpServer,
  {
    fakes,
    timeoutMs,
    signal,
    until,
    send,
  }: {
    fakes: boolean;
    timeoutMs: number;
    signal: AbortSignal;
    until: number;
    /** How to send requests to the server, instead of a `publicFetch` with `timeoutMs`. */
    send?: typeof fetch;
  },
): Promise<MCPClient> {
  const open = (type: "http" | "sse") =>
    createMCPClient({
      transport: {
        type,
        url: server.mcpUrl,
        headers: { authorization: `Bearer ${server.accessToken}` },
        redirect: "error",
        fetch: serverFetch(server.mcpUrl, type, { fakes, timeoutMs, send }),
      },
      initializationOptions: { signal, timeout: remaining(until) },
      maxRetries: 0,
    });
  if (server.transport === "sse") return open("sse");
  try {
    return await open("http");
  } catch (error) {
    if (!noStreamableHttp(error)) throw error;
    return open("sse");
  }
}

/** What the model is told of a call to a tool nunio withheld or that the server dropped (#295). */
export const TOOL_UNAVAILABLE_TEXT =
  "nunio doesn't offer this tool now. Nothing was sent; answer without it.";

/** Lists the server's tools, every page, in the time left until `until`. */
export async function listedTools(
  client: MCPClient,
  { signal, until }: { signal: AbortSignal; until: number },
): Promise<ListedTool[]> {
  const listed: ListedTool[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.listTools({
      ...(cursor && { params: { cursor } }),
      options: { signal, timeout: remaining(until) },
    });
    listed.push(...page.tools);
    cursor = page.nextCursor;
  } while (cursor);
  return listed;
}

/** Lists the server's tools and checks them against the pins: the tools nunio offers of them (#295). */
export async function offeredTools(
  client: MCPClient,
  access: Pick<McpAccess, "offered">,
  deadline: { signal: AbortSignal; until: number },
): Promise<Set<string>> {
  return access.offered(await listedTools(client, deadline));
}

/** What nunio makes of a failed read: the service's own error, a refusal not worth retrying, or one worth a retry. */
function failureOf(
  error: unknown,
):
  | { kind: "service"; message: string }
  | { kind: "final" | "retry"; text: string } {
  if (error instanceof Unavailable)
    return {
      kind: "final",
      text: "This Connection can't be read right now.",
    };
  if (MCPClientError.isInstance(error)) {
    // A JSON-RPC error is the service's answer: its message is service text.
    if (error.code !== undefined)
      return { kind: "service", message: error.message };
    const status = error.statusCode;
    if (status === 429 || (status !== undefined && status >= 500))
      return {
        kind: "retry",
        text: `The service is unavailable (HTTP ${status}).`,
      };
    if (status !== undefined)
      return {
        kind: "final",
        text: `The service refused the request (HTTP ${status}).`,
      };
  }
  return { kind: "retry", text: "The service could not be reached." };
}

/**
 * Whether a call failed on its connection rather than with an answer: it dropped, or no answer came in time. An SSE
 * stream that died never says so, so the client is closed and the retry opens another.
 */
const lostConnection = (error: unknown) =>
  !(error instanceof Unavailable) &&
  !(error instanceof SignInRefused) &&
  !(error instanceof DeadlinePassed) &&
  !(MCPClientError.isInstance(error) && error.statusCode !== undefined);

/** An open MCP session: its client, and the tools nunio offers of the server's listing. */
interface OpenSession {
  client: MCPClient;
  offered: Set<string>;
}

/** A read that found the Connection needs reconnection; it is marked so and never retried. */
const needsReconnection = (): ReadResult => ({
  outcome: "failed",
  text: NEEDS_RECONNECTION_TEXT,
  needsReconnection: true,
});

/**
 * A read session on an MCP server. A read retries once after a transport failure, a 429 or a 5xx, after the
 * `Retry-After` the service names (at most 5 s) and within `signal`; a tool error, a JSON-RPC error or another 4xx
 * is final. A 401 refreshes the token once and tries again at once; a 401 after that, a refused refresh or a 403
 * `insufficient_scope` sets Needs reconnection.
 */
export function openMcpReads(
  access: McpAccess,
  {
    fakes,
    timeoutMs = READ_TIMEOUT_MS,
  }: {
    fakes: boolean;
    /** How long one read may take, opening the client included; a test seam. */
    timeoutMs?: number;
  },
): ReadSession {
  let client: Promise<OpenSession> | undefined;
  /** The server and token the session's client was opened with. */
  let current: McpServer | undefined;
  /**
   * The session's client and the tools nunio offers of the server's listing, opened by the first read that needs it,
   * within that read's deadline.
   */
  const opened = (signal: AbortSignal, until: number) => {
    if (client) return client;
    const seen: { ms?: number } = {};
    const opening: Promise<OpenSession> = retryAfter
      .run(seen, async () => {
        current = await access.server();
        const c = await connect(current, { fakes, timeoutMs, signal, until });
        try {
          return {
            client: c,
            offered: await offeredTools(c, access, { signal, until }),
          };
        } catch (error) {
          void c.close().catch(() => {});
          throw error;
        }
      })
      .catch((error: unknown) => {
        // Opened again by the retry or the next read.
        if (client === opening) client = undefined;
        if (typeof error === "object" && error !== null)
          openingRetryAfter.set(error, seen.ms);
        throw error;
      });
    client = opening;
    return opening;
  };
  /** Closes a client its connection left dead, so the next read opens another. */
  const discard = (dead: Promise<OpenSession>) => {
    if (client === dead) client = undefined;
    void dead.then((s) => s.client.close()).catch(() => {});
  };
  return {
    async read(toolName, args, { signal }) {
      // Whether this read refreshed the token after a 401: a second 401 means only signing in again helps.
      let refreshed = false;
      for (let attempt = 1; ; attempt++) {
        const observed: { ms?: number } = {};
        // The read's time, opening the client included.
        const until = Date.now() + timeoutMs;
        let used: Promise<OpenSession> | undefined;
        try {
          const called = await retryAfter.run(observed, async () => {
            used = opened(signal, until);
            const session = await used;
            if (!session.offered.has(toolName)) return null;
            return session.client.callTool({
              name: toolName,
              arguments: args,
              options: { signal, timeout: remaining(until) },
            });
          });
          if (called === null)
            return { outcome: "failed", text: TOOL_UNAVAILABLE_TEXT };
          // A legacy server's result is a bare `toolResult`.
          const result: ToolResult =
            "toolResult" in called
              ? { structuredContent: called.toolResult }
              : called;
          return {
            outcome: result.isError ? "failed" : "answered",
            text: shapeResult(result),
          };
        } catch (error) {
          signal.throwIfAborted();
          if (error instanceof NeedsReconnection) return needsReconnection();
          if (error instanceof SignInRefused) {
            if (used) discard(used);
            if (error.reason === "unauthorized" && !refreshed && current) {
              refreshed = true;
              try {
                await access.refreshed(current);
              } catch (refreshError) {
                if (refreshError instanceof NeedsReconnection)
                  return needsReconnection();
                return {
                  outcome: "failed",
                  text: "The service could not be reached.",
                };
              }
              // The refreshed token is tried at once; it doesn't count as the read's retry.
              attempt--;
              continue;
            }
            if (current) await access.refused(error.reason, current);
            return needsReconnection();
          }
          const failure = failureOf(error);
          if (failure.kind === "service")
            return { outcome: "failed", text: shapeError(failure.message) };
          const fromOpening =
            typeof error === "object" &&
            error !== null &&
            openingRetryAfter.has(error);
          if (used && !fromOpening && lostConnection(error)) discard(used);
          const wait =
            (fromOpening
              ? openingRetryAfter.get(error as object)
              : observed.ms) ?? DEFAULT_RETRY_DELAY_MS;
          if (
            failure.kind === "final" ||
            attempt > 1 ||
            wait > MAX_RETRY_AFTER_MS
          )
            return { outcome: "failed", text: failure.text };
          await sleep(wait, undefined, { signal });
        }
      }
    },
    async close() {
      const open = client;
      client = undefined;
      await open?.then((s) => s.client.close()).catch(() => {});
    },
  };
}

/** Reads through a student's Connections, under their owner context; credentials never leave this module. */
export function createIntegrationReads({
  db,
  credentials,
  fakes,
}: {
  db: PrismaClient;
  credentials: ConnectionCredentialKeys;
  fakes: boolean;
}) {
  /** The sealed credentials each mailbox was read from, so a refused login names the credentials it refused. */
  const sealedOf = new WeakMap<ReadableMailbox, string>();
  /** The Connection's mailbox, if it is the student's, Connected, and through the offered Email Integration. */
  async function mailboxOf(
    p: Principal,
    connectionId: string,
  ): Promise<ReadableMailbox | null> {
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
    const { imap } = row.servers as unknown as { imap: MailServer };
    const mailbox = { username, password, imap, folders: row.folders };
    sealedOf.set(mailbox, credential.ciphertext);
    return mailbox;
  }
  /** The kind of the Connection's Integration; null when it isn't the student's. */
  async function kindOf(p: Principal, connectionId: string) {
    const row = await withOwner(db, p, (tx) =>
      tx.connection.findFirst({
        where: { id: connectionId },
        select: { integration: { select: { kind: true } } },
      }),
    );
    return row?.integration.kind ?? null;
  }
  return {
    /**
     * A lazy read session on one of the student's Connections, over MCP or, for Email, IMAP; it reads the credentials
     * at its first read.
     */
    open(p: Principal, connectionId: string): ReadSession {
      let session: ReadSession | undefined;
      return {
        async read(toolName, args, options) {
          if (!session) {
            const kind = await kindOf(p, connectionId).catch(() => undefined);
            // Not knowing the kind fails this read; the next one asks again.
            if (kind === undefined)
              return {
                outcome: "failed",
                text: "This Connection can't be read right now.",
              };
            session ??=
              kind === "email"
                ? openEmailReads(() => mailboxOf(p, connectionId), {
                    fakes,
                    timeoutMs: READ_TIMEOUT_MS,
                    refused: async (used) => {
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
                  })
                : openMcpReads(
                    connectionAccess(
                      { db, credentials, fakes },
                      p,
                      connectionId,
                    ),
                    { fakes },
                  );
          }
          return session.read(toolName, args, options);
        },
        async close() {
          await session?.close();
        },
      };
    },
  };
}

export type IntegrationReads = ReturnType<typeof createIntegrationReads>;
