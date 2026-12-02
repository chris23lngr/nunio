/**
 * The gate's `integration` executor (#272, ADR-0028): one write tool call through a Connection, with its own client,
 * fresh credentials and no retry. A write that may have reached the service and got no answer is `ambiguous`, so the
 * gate records it Unconfirmed, and `lookup` never knows better.
 */

import { setTimeout as sleep } from "node:timers/promises";
import type { MCPClient } from "@ai-sdk/mcp";
import { MCPClientError } from "@ai-sdk/mcp";
import type { PrismaClient } from "@nunio/db";
import type { Executor, ExecutorResult } from "@nunio/delegation";
import { principal } from "@nunio/delegation";
import type { ConnectionCredentialKeys } from "@nunio/keys";
import type { McpAccess, McpServer } from "./access.js";
import {
  connectionAccess,
  connectionKind,
  NeedsReconnection,
  Unavailable,
} from "./access.js";
import { emailConnection } from "./email/connection.js";
import { writeEmail } from "./email/writes.js";
import { publicFetch } from "./public-fetch.js";
import {
  connect,
  offeredTools,
  SignInRefused,
  TOOL_UNAVAILABLE_TEXT,
} from "./reads.js";
import type { ToolResult } from "./shape.js";
import { shapeError, shapeResult } from "./shape.js";

/** How long the gate waits for a write; opening its session must be done in that time too. */
export const WRITE_TIMEOUT_MS = 60_000;

/** How long making a connection may take; a handshake that never completes sent nothing. */
const CONNECT_TIMEOUT_MS = 10_000;

/**
 * How long a sent write may take to answer at all. Past the gate's 60 s it is Unconfirmed, but it runs on to its own
 * answer or this bound, and only then are its connection, client and access token let go.
 */
const ANSWER_TIMEOUT_MS = 5 * 60_000;

/** How long closing a write's client may take before its connections are cut. */
const CLOSE_TIMEOUT_MS = 5_000;

/** Why nunio failed a write: the only failure it stores. The service's own text goes to the model alone. */
export type WriteFailure =
  | "service_error"
  | "not_sent"
  | "needs_reconnection"
  /** The server's listing drifted from the tool's pin, or dropped it (#295). */
  | "tool_unavailable";

const failed = (
  detail: WriteFailure,
  result: string,
): Extract<ExecutorResult, { status: "rejected" }> => ({
  status: "rejected",
  detail,
  result,
});

/** Network errors that mean the request never reached the service: no connection was made. */
const unsentCodes = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "CERT_HAS_EXPIRED",
]);

/** Whether a fetch failed before any connection was made, through its chain of causes. */
function neverConnected(error: unknown): boolean {
  for (let e = error; e && typeof e === "object"; e = (e as Error).cause) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === "string" && unsentCodes.has(code)) return true;
  }
  return false;
}

/** Whether a request to the server is the tool call itself, not opening the session. */
function isToolCall(init: RequestInit | undefined) {
  if (typeof init?.body !== "string") return false;
  try {
    return (
      (JSON.parse(init.body) as { method?: unknown }).method === "tools/call"
    );
  } catch {
    return false;
  }
}

/** The write never reached the service. */
const notSent = () =>
  failed("not_sent", "The service could not be reached. Nothing was sent.");

/** The Connection needs reconnection: nothing was sent, and only the student signing in again fixes it. */
const needsReconnection = () =>
  failed(
    "needs_reconnection",
    "The service refused the Connection's sign-in; the student must reconnect it. Nothing was done.",
  );

/** The service refused the write's sign-in, so it applied nothing: a 401, or a 403 `insufficient_scope`. */
type Refused = { refused: SignInRefused["reason"] };

/** A failure to open the session, before any call went out. */
const sessionFailure = (error: unknown): ExecutorResult | Refused =>
  error instanceof SignInRefused ? { refused: error.reason } : notSent();

/** What a tool call's answer, or its failure after it was sent, makes of the write. */
function outcomeOf(
  answer: { ok: true; value: ToolResult } | { ok: false; error: unknown },
  sent: boolean,
): ExecutorResult | Refused {
  if (answer.ok) {
    const text = shapeResult(answer.value);
    return answer.value.isError
      ? failed("service_error", text)
      : { status: "done", effect: {}, result: text };
  }
  const { error } = answer;
  if (error instanceof SignInRefused) return { refused: error.reason };
  if (MCPClientError.isInstance(error)) {
    // A JSON-RPC error is the service's answer: it took no effect, and its message is service text.
    if (error.code !== undefined)
      return failed("service_error", shapeError(error.message));
    const status = error.statusCode;
    // A 5xx may have been applied before it failed.
    if (status !== undefined && status >= 500) return { status: "ambiguous" };
    if (status !== undefined)
      return failed(
        "service_error",
        `The service refused the call (HTTP ${status}).`,
      );
  }
  return lost(sent);
}

/** No answer: once the call went out, nobody knows whether it was applied. */
const lost = (sent: boolean): ExecutorResult =>
  sent ? { status: "ambiguous" } : notSent();

/**
 * Wraps how a write's requests are sent, to know whether its call went out. The call counts as sent from the moment
 * it is handed on, unless no connection could be made. Once `signal` has aborted, the call is never handed on: the
 * gate has then recorded it as not sent, so it must not go out later.
 */
export function guardedSend(base: typeof fetch, signal: AbortSignal) {
  let sent = false;
  const send = (async (input, init) => {
    const call = isToolCall(init);
    if (call) {
      if (signal.aborted)
        throw new Error("The write's time ran out before its call was sent");
      sent = true;
    }
    try {
      return await base(input, init);
    } catch (error) {
      if (call && neverConnected(error)) sent = false;
      throw error;
    }
  }) as typeof fetch;
  return { send, sent: () => sent };
}

/** Whether a failure to load the Connection or open its session is one nunio expects, not a fault to look into. */
const expected = (error: unknown) =>
  error instanceof Unavailable ||
  error instanceof SignInRefused ||
  MCPClientError.isInstance(error) ||
  (error instanceof TypeError && error.message === "fetch failed");

interface WriteOptions {
  fakes: boolean;
  signal: AbortSignal;
  /** Which addresses count as public; a test seam. */
  allowed?: (address: string) => boolean;
  /** How long a sent call may take to answer at all; a test seam. */
  answerTimeoutMs?: number;
}

/**
 * Logs a fault, such as missing master keys or a database error, to be fixed; nothing was sent. Only its name and
 * code: a message may quote what the server sent.
 */
function logUnexpected(error: unknown) {
  if (expected(error)) return;
  const code = (error as { code?: unknown } | null)?.code;
  console.error(
    JSON.stringify({
      msg: "an Integration write could not be opened",
      error: error instanceof Error ? error.name : typeof error,
      ...((typeof code === "string" || typeof code === "number") && { code }),
    }),
  );
}

/**
 * Calls one write tool on an MCP server with a client of its own and no retry. `signal` is the gate's timeout: it
 * may stop opening the session, but a call once sent is never aborted by it. Past `signal` the write is `ambiguous`;
 * the call runs on to its own answer or `ANSWER_TIMEOUT_MS`, then its client and connections are let go.
 *
 * A 401 means the service applied nothing, so the token is refreshed once and the write tried again. A 401 after
 * that, a refused refresh or a 403 `insufficient_scope` sets Needs reconnection. Opening the session lists the
 * server's tools against the pins; a tool nunio doesn't offer of them is never called (#295).
 */
export async function callMcpWrite(
  access: McpAccess,
  toolName: string,
  args: Record<string, unknown>,
  options: WriteOptions,
): Promise<ExecutorResult> {
  /** Loading or refreshing the credentials, with nothing sent. */
  const loaded = async (load: () => Promise<McpServer>) => {
    try {
      return await load();
    } catch (error) {
      if (error instanceof NeedsReconnection) return needsReconnection();
      logUnexpected(error);
      return notSent();
    }
  };
  let server = await loaded(() => access.server());
  for (let refreshed = false; ; refreshed = true) {
    if ("status" in server) return server;
    const outcome = await writeOnce(access, server, toolName, args, options);
    if (!("refused" in outcome)) return outcome;
    if (outcome.refused === "unauthorized" && !refreshed) {
      // The gate gave up meanwhile: the write is recorded as not sent, so it must not go out later.
      if (options.signal.aborted) return notSent();
      const stale = server;
      server = await loaded(() => access.refreshed(stale));
      continue;
    }
    await access.refused(outcome.refused, server);
    return needsReconnection();
  }
}

/** One attempt at a write with `server`'s token; a refused sign-in is handed back to `callMcpWrite`. */
async function writeOnce(
  access: Pick<McpAccess, "offered">,
  server: McpServer,
  toolName: string,
  args: Record<string, unknown>,
  { fakes, signal, allowed, answerTimeoutMs = ANSWER_TIMEOUT_MS }: WriteOptions,
): Promise<ExecutorResult | Refused> {
  const transport = publicFetch(fakes, {
    timeoutMs: CONNECT_TIMEOUT_MS,
    headersTimeoutMs: answerTimeoutMs,
    bodyTimeoutMs: answerTimeoutMs,
    purpose: "MCP",
    ...(allowed && { allowed }),
  });
  const guard = guardedSend(transport, signal);
  const until = Date.now() + WRITE_TIMEOUT_MS;
  let client: MCPClient;
  try {
    client = await connect(server, {
      fakes,
      timeoutMs: CONNECT_TIMEOUT_MS,
      signal,
      until,
      send: guard.send,
    });
  } catch (error) {
    void transport.destroy().catch(() => {});
    // Nothing was sent either way.
    logUnexpected(error);
    return sessionFailure(error);
  }
  /** Lets the write's client and connections go, however its client's closing goes. */
  const release = async () => {
    await Promise.race([
      client.close().catch(() => {}),
      sleep(CLOSE_TIMEOUT_MS, undefined, { ref: false }),
    ]);
    await transport.destroy().catch(() => {});
  };
  let offered: Set<string>;
  try {
    offered = await offeredTools(client, access, { signal, until });
  } catch (error) {
    void release();
    if (signal.aborted) return notSent();
    logUnexpected(error);
    return sessionFailure(error);
  }
  // The gate gave up while the session opened: the call is never made.
  if (signal.aborted) {
    void release();
    return notSent();
  }
  if (!offered.has(toolName)) {
    void release();
    return failed("tool_unavailable", TOOL_UNAVAILABLE_TEXT);
  }
  // Not the gate's signal: the call is never cancelled because the gate stopped waiting.
  const call = client.callTool({
    name: toolName,
    arguments: args,
    options: { timeout: answerTimeoutMs },
  });
  call.then(release, release);
  const answer = await new Promise<
    | { ok: true; value: ToolResult }
    | { ok: false; error: unknown }
    | { ok: false; timedOut: true }
  >((resolve) => {
    const onAbort = () => resolve({ ok: false, timedOut: true });
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    call.then(
      (called) => {
        signal.removeEventListener("abort", onAbort);
        // A legacy server's result is a bare `toolResult`.
        resolve({
          ok: true,
          value:
            "toolResult" in called
              ? { structuredContent: called.toolResult }
              : called,
        });
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        resolve({ ok: false, error });
      },
    );
  });
  return "timedOut" in answer
    ? lost(guard.sent())
    : outcomeOf(answer, guard.sent());
}

/**
 * The gate's executor for Integration Actions. It loads the Connection's credentials at each call; `credentials` is
 * read then too, so a process without the master keys fails a write as not sent, and logs why, instead of failing to
 * start. Throwing instead would make the gate record the write Unconfirmed, as `lookup` never knows better.
 */
export function createIntegrationExecutor({
  db,
  credentials,
  fakes,
}: {
  db: PrismaClient;
  credentials: () => ConnectionCredentialKeys;
  fakes: boolean;
}): Executor {
  return {
    async execute({ studentId, intent }, { signal }) {
      if (intent.kind !== "integration.call")
        throw new Error(
          `The integration executor can't perform ${intent.kind}`,
        );
      const p = principal.fromSession({ studentId });
      try {
        if ((await connectionKind(db, p, intent.connectionId)) === "email") {
          const email = emailConnection(
            { db, credentials: credentials() },
            p,
            intent.connectionId,
          );
          return await writeEmail(
            email.mailbox,
            intent.toolName,
            intent.arguments,
            { fakes, signal, refused: email.refused },
          );
        }
      } catch (error) {
        // Only before anything was sent: writeEmail answers every failure once it sends.
        logUnexpected(error);
        return notSent();
      }
      let access: McpAccess;
      try {
        access = connectionAccess(
          { db, credentials: credentials(), fakes },
          p,
          intent.connectionId,
        );
      } catch (error) {
        logUnexpected(error);
        return notSent();
      }
      return callMcpWrite(access, intent.toolName, intent.arguments, {
        fakes,
        signal,
      });
    },
    // No MCP server honours nunio's idempotency keys, so a write left in flight is never known and never retried.
    async lookup() {
      return { status: "unknown" };
    },
  };
}
