/**
 * The founder's Integration catalog command (#280, #295), next to `model-catalog`. It changes nothing: `observe`
 * prints a server's live tools for a review migration, and `drift` lists what is still unreviewed.
 */
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type {
  OAuthClientInformation,
  OAuthClientProvider,
  OAuthTokens,
} from "@ai-sdk/mcp";
import { auth } from "@ai-sdk/mcp";
import { createPool, createPrismaClient } from "@nunio/db";
import { definitionOf } from "./drift.js";
import { integrationFakes } from "./fakes.js";
import { issuerOf, oauthFetch } from "./oauth.js";
import { definitionHash } from "./pin.js";
import { connect, listedTools } from "./reads.js";

const usage =
  "Usage: integration-catalog-cli.js <command>; requires OPERATOR_DATABASE_URL\n" +
  "  observe <integration>   sign in with a staff account and print each live tool's definition and hash\n" +
  "  drift                   list the tools listings found new, changed or removed that are not reviewed yet";
const [command, ...args] = process.argv.slice(2);
const databaseURL = process.env.OPERATOR_DATABASE_URL;
if (!command || !databaseURL) {
  console.error(usage);
  process.exit(1);
}

class Refused extends Error {}

/** How long the founder has to sign in. */
const SIGN_IN_TIMEOUT_MS = 10 * 60_000;
/** How long connecting and listing may take. */
const LIST_TIMEOUT_MS = 60_000;

const fakes = integrationFakes(process.env);
const prisma = createPrismaClient(createPool(databaseURL));

/**
 * An access token for the server, from the founder signing in with a staff account in their browser. The command
 * registers through DCR with a loopback redirect, since nunio's CIMD lists only the API's callbacks; it keeps the
 * tokens in memory only.
 */
async function signIn(integration: {
  mcpUrl: string;
  scopes: string[];
  issuers: string[];
}): Promise<string> {
  let answer: (callback: URLSearchParams) => void = () => {};
  const answered = new Promise<URLSearchParams>((resolve) => {
    answer = resolve;
  });
  const callbacks = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== "/callback") return void res.writeHead(404).end();
    res
      .writeHead(200, { "content-type": "text/plain; charset=utf-8" })
      .end("Signed in. Go back to the terminal.");
    answer(url.searchParams);
  });
  await new Promise<void>((resolve) =>
    callbacks.listen(0, "127.0.0.1", resolve),
  );
  const redirectUrl = `http://127.0.0.1:${(callbacks.address() as AddressInfo).port}/callback`;
  const state = randomBytes(32).toString("base64url");
  let client: OAuthClientInformation | undefined;
  let codeVerifier: string | undefined;
  let tokens: OAuthTokens | undefined;
  const provider: OAuthClientProvider = {
    redirectUrl,
    clientMetadata: {
      client_name: "nunio integration-catalog",
      redirect_uris: [redirectUrl],
      grant_types: ["authorization_code"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    },
    state: () => state,
    storedState: () => state,
    clientInformation: () => client,
    saveClientInformation: (registered) => {
      client = registered;
    },
    tokens: () => tokens,
    saveTokens: (saved) => {
      tokens = saved;
    },
    saveCodeVerifier: (verifier) => {
      codeVerifier = verifier;
    },
    codeVerifier: () => codeVerifier!,
    validateAuthorizationServerURL: (_server, as) => {
      if (!integration.issuers.map(issuerOf).includes(issuerOf(as)))
        throw new Refused(
          `The authorization server ${String(as)} is not on the Integration's issuers`,
        );
    },
    redirectToAuthorization: (url) => {
      console.error(`Sign in with a staff account:\n${url.href}`);
    },
  };
  const fetchFn = oauthFetch(fakes);
  try {
    await auth(provider, {
      serverUrl: integration.mcpUrl,
      scope: integration.scopes.join(" "),
      fetchFn,
    });
    const timeout = setTimeout(
      () => answer(new URLSearchParams({ error: "timeout" })),
      SIGN_IN_TIMEOUT_MS,
    );
    const callback = await answered;
    clearTimeout(timeout);
    const code = callback.get("code");
    if (!code || callback.get("state") !== state)
      throw new Refused(
        `The sign-in did not finish (${callback.get("error") ?? "no code"})`,
      );
    await auth(provider, {
      serverUrl: integration.mcpUrl,
      authorizationCode: code,
      callbackState: state,
      callbackIssuer: callback.get("iss") ?? undefined,
      fetchFn,
    });
  } finally {
    callbacks.close();
  }
  if (!tokens) throw new Refused("The sign-in returned no access token");
  return tokens.access_token;
}

try {
  if (command === "observe" && args.length === 1) {
    const integration = await prisma.integration.findUnique({
      where: { key: args[0]! },
      include: { tools: true },
    });
    if (!integration) throw new Refused(`No Integration ${args[0]}`);
    if (integration.kind !== "mcp" || !integration.mcpUrl)
      throw new Refused(
        `${integration.key}'s tools are nunio's own; there is no server to observe`,
      );
    const accessToken = await signIn({
      ...integration,
      mcpUrl: integration.mcpUrl,
    });
    const until = Date.now() + LIST_TIMEOUT_MS;
    const signal = AbortSignal.timeout(LIST_TIMEOUT_MS);
    const client = await connect(
      {
        mcpUrl: integration.mcpUrl,
        transport: integration.transport ?? "http",
        accessToken,
      },
      { fakes, timeoutMs: LIST_TIMEOUT_MS, signal, until },
    );
    const listed = await listedTools(client, { signal, until }).finally(() =>
      client.close(),
    );
    for (const tool of listed.sort((a, b) => a.name.localeCompare(b.name))) {
      const definition = definitionOf(tool);
      const hash = definitionHash(definition);
      const pin = integration.tools.find((t) => t.name === tool.name);
      console.log(
        JSON.stringify({
          name: tool.name,
          status: !pin
            ? "new"
            : pin.definitionHash === hash
              ? "pinned"
              : "changed",
          definitionHash: hash,
          definition,
          // The server's own hints, only for the review; nunio's class decides.
          ...("annotations" in tool && { annotations: tool.annotations }),
        }),
      );
    }
    for (const pin of integration.tools)
      if (!listed.some((tool) => tool.name === pin.name))
        console.log(
          JSON.stringify({
            name: pin.name,
            status: "removed",
            pinnedHash: pin.definitionHash,
          }),
        );
  } else if (command === "drift" && args.length === 0) {
    const observations = await prisma.integrationToolObservation.findMany({
      orderBy: [
        { integrationKey: "asc" },
        { toolName: "asc" },
        { firstSeenAt: "asc" },
      ],
    });
    const tools = await prisma.integrationTool.findMany({
      where: {
        integrationKey: {
          in: [...new Set(observations.map((o) => o.integrationKey))],
        },
      },
      select: {
        integrationKey: true,
        name: true,
        definitionHash: true,
        withheldAt: true,
      },
    });
    for (const o of observations) {
      const pin = tools.find(
        (t) => t.integrationKey === o.integrationKey && t.name === o.toolName,
      );
      // Reviewed once the tool is classified and no longer withheld; a new one, once it has a row.
      if (pin ? pin.withheldAt === null : o.definitionHash === null) continue;
      console.log(
        JSON.stringify({
          integration: o.integrationKey,
          tool: o.toolName,
          change:
            o.definitionHash === null ? "removed" : pin ? "changed" : "new",
          definitionHash: o.definitionHash,
          definition: o.definition,
          pinnedHash: pin?.definitionHash ?? null,
          firstSeenAt: o.firstSeenAt.toISOString(),
          lastSeenAt: o.lastSeenAt.toISOString(),
        }),
      );
    }
  } else {
    throw new Refused(usage);
  }
} catch (error) {
  console.error(
    error instanceof Refused
      ? error.message
      : `Could not read the Integration catalog or the server's tools (${error instanceof Error ? error.name : "unknown"}); check operator database access, applied migrations and the sign-in`,
  );
  process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
