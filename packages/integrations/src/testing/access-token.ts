import { createHash, randomBytes } from "node:crypto";
import type { McpAccess, McpServer } from "../access.js";
import type { FakeMcpServer } from "./mcp-server.js";

/**
 * Tokens from the fake, through DCR and PKCE as a vendor would issue them, with the client: a public one, or a
 * confidential one registered for `client_secret_basic`.
 */
export async function tokensFrom(
  server: FakeMcpServer,
  { confidential = false }: { confidential?: boolean } = {},
) {
  const redirect = "http://localhost/callback";
  const client = (await (
    await fetch(`${server.url}/register`, {
      method: "POST",
      body: JSON.stringify({
        redirect_uris: [redirect],
        token_endpoint_auth_method: confidential
          ? "client_secret_basic"
          : "none",
      }),
    })
  ).json()) as { client_id: string; client_secret?: string };
  const verifier = randomBytes(32).toString("base64url");
  const authorize = new URL(`${server.url}/authorize`);
  for (const [name, value] of Object.entries({
    client_id: client.client_id,
    redirect_uri: redirect,
    response_type: "code",
    code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    resource: server.mcpUrl,
  }))
    authorize.searchParams.set(name, value);
  const back = new URL(
    (await fetch(authorize, { redirect: "manual" })).headers.get("location")!,
  );
  const tokens = (await (
    await fetch(`${server.url}/token`, {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: back.searchParams.get("code")!,
        code_verifier: verifier,
        redirect_uri: redirect,
        client_id: client.client_id,
        ...(client.client_secret && { client_secret: client.client_secret }),
      }),
    })
  ).json()) as { access_token: string; refresh_token: string };
  return {
    ...tokens,
    clientId: client.client_id,
    clientSecret: client.client_secret,
  };
}

/** An access token from the fake, through DCR and PKCE as a vendor would issue one. */
export async function tokenFrom(server: FakeMcpServer) {
  return (await tokensFrom(server)).access_token;
}

/**
 * A Connection's access that hands out `server` and refreshes to the same token, so a second 401 is refused for good;
 * `refusals` records each cause it was told. It offers every tool the server lists, as if each were pinned so.
 */
export function fixedAccess(
  server: () => Promise<McpServer>,
): McpAccess & { refusals: string[] } {
  const refusals: string[] = [];
  return {
    server,
    refreshed: () => server(),
    async refused(cause) {
      refusals.push(cause);
    },
    offered: async (listed) => new Set(listed.map((tool) => tool.name)),
    refusals,
  };
}
