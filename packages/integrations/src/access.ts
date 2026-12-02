/**
 * A Connection's access to its MCP server (#304): the stored access token, refreshed before it is handed out once its
 * stored expiry has passed, and again after a 401. Refresh is serialised per Connection across the API and the worker
 * by a row lock on its credentials plus a compare-and-swap of the rotated tokens, so concurrent calls refresh once.
 * What only the student can fix sets Needs reconnection, and nothing retries it.
 */
import type { OAuthAuthorizationServerInformation } from "@ai-sdk/mcp";
import type { PrismaClient } from "@nunio/db";
import type { Principal, Transaction } from "@nunio/delegation";
import { withOwner } from "@nunio/delegation";
import type { ConnectionCredentialKeys } from "@nunio/keys";
import { raiseForReconnection } from "@nunio/outreach";
import type { CatalogIntegration } from "./catalog.js";
import type { ListedTool } from "./drift.js";
import { checkTools } from "./drift.js";
import { expiryOf } from "./oauth.js";
import { publicFetch } from "./public-fetch.js";

/** Why a Connection needs reconnection. */
export type ReconnectionCause =
  /** The service refused the access token even after a refresh, or there was nothing to refresh it with. */
  | "unauthorized"
  /** The authorization server refused the refresh token. */
  | "invalid_grant"
  /** The service answered 403 `insufficient_scope`: every scope was asked up front, so only signing in again helps. */
  | "insufficient_scope"
  /** The mailbox refused the stored IMAP or SMTP login. */
  | "login_failed";

/** What the model is told of a Connection found to need reconnection. */
export const NEEDS_RECONNECTION_TEXT =
  "This Connection needs reconnection: the student must sign in to it again in nunio. Its tools are unavailable until then.";

/** Where an MCP Connection is read or written: its catalog server, and the student's access token. */
export interface McpServer {
  mcpUrl: string;
  /** http (Streamable HTTP, with SSE as the fallback) or sse. */
  transport: string;
  accessToken: string;
}

/** The Connection can't be used: gone, not Connected, or not through an offered MCP Integration. */
export class Unavailable extends Error {}

/** The Connection needs reconnection: it is marked so, and the call is not retried. */
export class NeedsReconnection extends Unavailable {}

/** How a read or write reaches the Connection's server. */
export interface McpAccess {
  /** The server and a current access token, refreshed first if its stored expiry has passed. */
  server(): Promise<McpServer>;
  /**
   * After the service refused `stale` with a 401: the token another refresh stored meanwhile, or a refreshed one.
   * Throws `NeedsReconnection` when only the student can fix it.
   */
  refreshed(stale: McpServer): Promise<McpServer>;
  /**
   * The service refused `used` in a way only signing in again fixes. Nothing changes once those credentials were
   * replaced, as by a Reconnect meanwhile.
   */
  refused(
    cause: "unauthorized" | "insufficient_scope",
    used: McpServer,
  ): Promise<void>;
  /**
   * Checks the server's listing against the pins (see `checkTools`): the tools nunio offers of it. Throws `Unavailable`
   * for a listing that left out most pinned tools.
   */
  offered(listed: readonly ListedTool[]): Promise<Set<string>>;
}

/** An OAuth Connection's credentials as `connection_credential` holds them, sealed. */
export interface OAuthCredential {
  accessToken: string;
  refreshToken: string | null;
  /** ISO time, or null when the vendor named no lifetime. */
  expiresAt: string | null;
  scopes: string[];
  tokenType?: string;
  server: OAuthAuthorizationServerInformation;
  client: {
    client_id: string;
    client_secret?: string;
    token_endpoint_auth_method?: string;
  };
  /** The protected resource (RFC 8707) pinned at connect; absent on Connections made before #304. */
  resource?: string;
  /**
   * The token endpoint's `token_endpoint_auth_methods_supported` at connect, so a refresh authenticates as the code
   * exchange did; absent on Connections made before it was kept.
   */
  tokenEndpointAuthMethods?: string[];
}

/** How long a refresh may wait on the vendor; its transaction holds the row lock that long at most. */
const REFRESH_TIMEOUT_MS = 10_000;

/**
 * How long a call waits for the credential lock before it fails alone. Bounded, so a refresh that gets the lock always
 * has its full time with the vendor: one cut off after the vendor rotated the tokens would lose them.
 */
const LOCK_TIMEOUT_MS = 10_000;

/** A refresh's transaction: the wait for the lock, then the vendor, with room to store what it answered. */
const REFRESH_TRANSACTION_MS = LOCK_TIMEOUT_MS + REFRESH_TIMEOUT_MS + 10_000;

/** A Reconnect's transaction: it may wait for the lock while a refresh is with the vendor. */
export const RECONNECT_TRANSACTION_MS = REFRESH_TIMEOUT_MS + 10_000;

/** Whether Postgres gave up waiting for a lock (`lock_not_available`), through the driver's chain of causes. */
function lockTimedOut(error: unknown): boolean {
  for (let e = error; e && typeof e === "object"; e = (e as Error).cause) {
    const { code, originalCode, meta, message } = e as {
      code?: unknown;
      originalCode?: unknown;
      meta?: { code?: unknown };
      message?: unknown;
    };
    if (
      code === "55P03" ||
      originalCode === "55P03" ||
      meta?.code === "55P03" ||
      (typeof message === "string" && message.includes("lock timeout"))
    )
      return true;
  }
  return false;
}

/**
 * Sets a Connected Connection to Needs reconnection with its cause and since when, and raises its one Inbox
 * Intervention "‹Integration› neu verbinden"; one already there keeps its first cause. Only while `credential` (the
 * sealed credentials the refused call used) is still the Connection's: a Reconnect meanwhile isn't undone. Grants,
 * folders, Agent tool settings and Chat selections stay.
 */
export async function setNeedsReconnection(
  tx: Transaction,
  {
    studentId,
    connectionId,
    cause,
    credential,
  }: {
    studentId: string;
    connectionId: string;
    cause: ReconnectionCause;
    credential: string;
  },
): Promise<void> {
  const at = new Date();
  const { count } = await tx.connection.updateMany({
    where: {
      id: connectionId,
      state: "connected",
      credential: { is: { ciphertext: credential } },
    },
    data: { state: "needs_reconnection", stateCause: cause, stateSince: at },
  });
  if (count === 1)
    await raiseForReconnection(tx, { connectionId, studentId }, at);
}

/**
 * Reconnect: back to Connected with new credentials, keeping the Connection with its content key, Grants, folders and
 * every Agent and Chat setting. It takes the credential lock first, as a refresh does, so the two never wait on each
 * other's locks. An OAuth sign-in names its account id (null when the vendor names none): only a Connection with no
 * id yet, or that one, takes it, so a concurrent Reconnect can't switch accounts. `gone` once Disconnected meanwhile.
 */
export async function setConnected(
  tx: Transaction,
  {
    connectionId,
    integrationKey,
    sealed,
    data,
  }: {
    connectionId: string;
    integrationKey: string;
    sealed: { version: string; ciphertext: string };
    /** What else the sign-in changed: the account's label and id, or Email's servers. */
    data: {
      accountLabel?: string;
      accountId?: string | null;
      servers?: {
        imap: { host: string; port: number };
        smtp: { host: string; port: number };
      };
    };
  },
): Promise<"connected" | "gone" | "account_mismatch"> {
  await tx.$queryRaw`SELECT 1 FROM "connection_credential" WHERE "connectionId" = ${connectionId} FOR UPDATE`;
  const { accountId, ...rest } = data;
  const { count } = await tx.connection.updateMany({
    where: {
      id: connectionId,
      integrationKey,
      ...(accountId !== undefined && {
        OR: [
          { accountId: null },
          ...(accountId === null ? [] : [{ accountId }]),
        ],
      }),
    },
    data: {
      ...rest,
      ...(accountId && { accountId }),
      state: "connected",
      stateCause: null,
      stateSince: new Date(),
    },
  });
  if (count !== 1)
    return (await tx.connection.findFirst({
      where: { id: connectionId, integrationKey },
      select: { id: true },
    }))
      ? "account_mismatch"
      : "gone";
  await tx.connectionCredential.update({
    where: { connectionId },
    data: { keyVersion: sealed.version, ciphertext: sealed.ciphertext },
  });
  return "connected";
}

/** The kind of a student's Connection's Integration, `mcp` or `email`; null when it isn't the student's. */
export async function connectionKind(
  db: PrismaClient,
  p: Principal,
  connectionId: string,
): Promise<CatalogIntegration["kind"] | null> {
  const row = await withOwner(db, p, (tx) =>
    tx.connection.findFirst({
      where: { id: connectionId },
      select: { integration: { select: { kind: true } } },
    }),
  );
  return (row?.integration.kind as CatalogIntegration["kind"]) ?? null;
}

/** The sealed credentials each server handed out came from, so a refusal names the credentials it refused. */
const sealedOf = new WeakMap<McpServer, string>();

const handedOut = (server: McpServer, ciphertext: string) => {
  sealedOf.set(server, ciphertext);
  return server;
};

/** Whether a stored expiry has passed. */
const expired = (credential: OAuthCredential) =>
  credential.expiresAt !== null &&
  Date.parse(credential.expiresAt) <= Date.now();

/**
 * The token request's client authentication, chosen as `@ai-sdk/mcp` chose it for the code exchange (its
 * `selectClientAuthMethod`): from the methods the token endpoint advertised, Basic before the secret in the body,
 * and the secret in the body when it advertised none.
 */
function authenticate(
  client: OAuthCredential["client"],
  supported: string[],
  headers: Headers,
  params: URLSearchParams,
) {
  const secret = client.client_secret;
  const method =
    supported.length === 0
      ? secret !== undefined
        ? "client_secret_post"
        : "none"
      : secret !== undefined && supported.includes("client_secret_basic")
        ? "client_secret_basic"
        : secret !== undefined && supported.includes("client_secret_post")
          ? "client_secret_post"
          : supported.includes("none")
            ? "none"
            : secret !== undefined
              ? "client_secret_post"
              : "none";
  if (method === "client_secret_basic") {
    // Like the SDK, unencoded.
    headers.set(
      "authorization",
      `Basic ${btoa(`${client.client_id}:${secret}`)}`,
    );
    return;
  }
  params.set("client_id", client.client_id);
  if (method === "client_secret_post") params.set("client_secret", secret!);
}

/** The refresh grant at the token endpoint pinned at connect; `invalid_grant` when the vendor refused the token. */
async function refreshGrant(
  credential: OAuthCredential & { refreshToken: string },
  fakes: boolean,
): Promise<
  | {
      ok: true;
      tokens: {
        access_token: string;
        refresh_token?: string;
        expires_in?: number;
        scope?: string;
      };
    }
  | { ok: false; reason: "invalid_grant" }
> {
  const send = publicFetch(fakes, {
    timeoutMs: REFRESH_TIMEOUT_MS,
    purpose: "OAuth",
  });
  try {
    const headers = new Headers({
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    });
    const params = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: credential.refreshToken,
    });
    authenticate(
      credential.client,
      credential.tokenEndpointAuthMethods ?? [],
      headers,
      params,
    );
    if (credential.resource) params.set("resource", credential.resource);
    const response = await send(credential.server.tokenEndpoint, {
      method: "POST",
      headers,
      body: params,
      signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
    });
    const body = (await response.json().catch(() => undefined)) as
      | Record<string, unknown>
      | undefined;
    if (!response.ok) {
      if (body?.error === "invalid_grant")
        return { ok: false, reason: "invalid_grant" };
      throw new Error(`The token endpoint answered HTTP ${response.status}`);
    }
    if (typeof body?.access_token !== "string")
      throw new Error("The token endpoint sent no access token");
    return {
      ok: true,
      tokens: {
        access_token: body.access_token,
        ...(typeof body.refresh_token === "string" && {
          refresh_token: body.refresh_token,
        }),
        ...(typeof body.expires_in === "number" && {
          expires_in: body.expires_in,
        }),
        ...(typeof body.scope === "string" && { scope: body.scope }),
      },
    };
  } finally {
    void send.destroy().catch(() => {});
  }
}

/**
 * The access to one of a student's MCP Connections. Credentials are read at each call and never leave this module
 * but as the bearer token of the Connection's own server.
 */
export function connectionAccess(
  {
    db,
    credentials,
    fakes,
  }: {
    db: PrismaClient;
    credentials: ConnectionCredentialKeys;
    fakes: boolean;
  },
  p: Principal,
  connectionId: string,
): McpAccess {
  const open = (row: { keyVersion: string; ciphertext: string }) =>
    JSON.parse(
      credentials.open(connectionId, {
        version: row.keyVersion,
        ciphertext: row.ciphertext,
      }),
    ) as OAuthCredential;

  /**
   * The Connection's server, if it is the student's, Connected, and through an offered MCP Integration. One that
   * Needs reconnection says so, as when another call found it so meanwhile.
   */
  async function load(tx: Transaction) {
    const row = await tx.connection.findFirst({
      where: { id: connectionId },
      include: { integration: true },
    });
    if (row?.state === "needs_reconnection") throw new NeedsReconnection();
    const integration = row?.integration;
    if (
      row?.state !== "connected" ||
      integration?.kind !== "mcp" ||
      integration.status !== "offered" ||
      !integration.mcpUrl
    )
      throw new Unavailable();
    return {
      mcpUrl: integration.mcpUrl,
      transport: integration.transport ?? "http",
    };
  }

  /**
   * Refreshes under the credentials' row lock, unless another refresh made `stale` (or, without one, an expired
   * token) stale meanwhile: then its token is taken. Only `invalid_grant`, or a 401 with nothing to refresh, sets
   * Needs reconnection; any other failure fails the call alone.
   */
  async function refresh(stale: string | null): Promise<McpServer> {
    const outcome = await withOwner(
      db,
      p,
      async (tx, studentId) => {
        // The lock first: a refresh or Reconnect it waited for has committed by the time the Connection is read.
        await tx.$executeRawUnsafe(
          `SET LOCAL lock_timeout = '${LOCK_TIMEOUT_MS}ms'`,
        );
        const [row] = await tx.$queryRaw<
          { keyVersion: string; ciphertext: string }[]
        >`SELECT "keyVersion", "ciphertext" FROM "connection_credential"
          WHERE "connectionId" = ${connectionId} FOR UPDATE`;
        if (!row) throw new Unavailable();
        const server = await load(tx);
        const credential = open(row);
        const current = handedOut(
          { ...server, accessToken: credential.accessToken },
          row.ciphertext,
        );
        if (
          stale === null ? !expired(credential) : stale !== current.accessToken
        )
          return { ok: true, server: current } as const;
        if (!credential.refreshToken) {
          // Proactively, the stored token is tried as it is; after a 401 nothing else would help.
          if (stale === null) return { ok: true, server: current } as const;
          await setNeedsReconnection(tx, {
            studentId,
            connectionId,
            cause: "unauthorized",
            credential: row.ciphertext,
          });
          return { ok: false } as const;
        }
        const granted = await refreshGrant(
          { ...credential, refreshToken: credential.refreshToken },
          fakes,
        );
        if (!granted.ok) {
          await setNeedsReconnection(tx, {
            studentId,
            connectionId,
            cause: "invalid_grant",
            credential: row.ciphertext,
          });
          return { ok: false } as const;
        }
        const { tokens } = granted;
        const sealed = credentials.seal(
          connectionId,
          JSON.stringify({
            ...credential,
            accessToken: tokens.access_token,
            refreshToken: tokens.refresh_token ?? credential.refreshToken,
            expiresAt: expiryOf(tokens.expires_in),
            scopes:
              tokens.scope?.split(" ").filter(Boolean) ?? credential.scopes,
          } satisfies OAuthCredential),
        );
        // Compare-and-swap: only over the tokens this refresh rotated.
        const swapped = await tx.$executeRaw`
          UPDATE "connection_credential" SET "keyVersion" = ${sealed.version}, "ciphertext" = ${sealed.ciphertext}
          WHERE "connectionId" = ${connectionId} AND "ciphertext" = ${row.ciphertext}`;
        if (swapped !== 1)
          throw new Error("The Connection's tokens changed during a refresh");
        return {
          ok: true,
          server: handedOut(
            { ...server, accessToken: tokens.access_token },
            sealed.ciphertext,
          ),
        } as const;
      },
      { timeoutMs: REFRESH_TRANSACTION_MS },
    ).catch((error: unknown) => {
      // Another refresh held the lock too long: this call fails alone, and nothing about the Connection changes.
      if (lockTimedOut(error)) throw new Unavailable();
      throw error;
    });
    if (!outcome.ok) throw new NeedsReconnection();
    return outcome.server;
  }

  return {
    async server() {
      const loaded = await withOwner(db, p, async (tx) => {
        const server = await load(tx);
        const row = await tx.connectionCredential.findUnique({
          where: { connectionId },
        });
        if (!row) throw new Unavailable();
        return { server, credential: open(row), ciphertext: row.ciphertext };
      });
      // nunio refreshes an expired token itself: the SDK would only after a 401 (#257).
      if (expired(loaded.credential)) return refresh(null);
      return handedOut(
        { ...loaded.server, accessToken: loaded.credential.accessToken },
        loaded.ciphertext,
      );
    },
    refreshed: (stale) => refresh(stale.accessToken),
    async offered(listed) {
      const row = await withOwner(db, p, (tx) =>
        tx.connection.findFirst({
          where: { id: connectionId },
          select: { integrationKey: true },
        }),
      );
      if (!row) throw new Unavailable();
      const offered = await checkTools(
        db,
        p,
        { integrationKey: row.integrationKey, connectionId },
        listed,
      );
      // A listing that left out most pinned tools failed: the session can't be used.
      if (!offered) throw new Unavailable();
      return offered;
    },
    async refused(cause, used) {
      const credential = sealedOf.get(used);
      if (!credential) return;
      await withOwner(db, p, (tx, studentId) =>
        setNeedsReconnection(tx, {
          studentId,
          connectionId,
          cause,
          credential,
        }),
      );
    },
  };
}
