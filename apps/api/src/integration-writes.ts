import { z } from "@hono/zod-openapi";
import type { ActionRecord, Principal } from "@nunio/delegation";
import type { Connections } from "@nunio/integrations";
import type { Context } from "hono";
import type { AppBindings } from "./app.js";

/** An Integration write as nunio names it: from the catalog, so it still reads once its Connection is gone. */
export const IntegrationWrite = z
  .object({
    integration: z.object({
      key: z.string(),
      name: z.string(),
      logo: z.string().describe("The path of its logo in the web app."),
    }),
    tool: z.object({
      name: z.string().describe("The server's own tool name."),
      label: z.string().describe("nunio's German label."),
      headlineArgument: z
        .string()
        .nullable()
        .describe("The argument shown first."),
    }),
  })
  .openapi("IntegrationWrite");
export type IntegrationWrite = z.infer<typeof IntegrationWrite>;

/** How nunio names each `integration.call` among `records`, by Action id; one the catalog no longer has is left out. */
export async function namedWrites(
  c: Context<AppBindings>,
  records: readonly Pick<ActionRecord, "id" | "kind" | "args">[],
) {
  const catalog = c.get("integrationCatalog");
  const named = new Map<string, IntegrationWrite>();
  const looked = new Map<
    string,
    Promise<
      [
        Awaited<ReturnType<typeof catalog.integration>>,
        Awaited<ReturnType<typeof catalog.tools>>,
      ]
    >
  >();
  for (const record of records) {
    if (record.kind !== "integration.call") continue;
    const { integrationKey, toolName } = record.args as {
      integrationKey: string;
      toolName: string;
    };
    if (!looked.has(integrationKey))
      looked.set(
        integrationKey,
        Promise.all([
          catalog.integration(integrationKey),
          catalog.tools(integrationKey),
        ]),
      );
    const [integration, tools] = await looked.get(integrationKey)!;
    const tool = tools.find((t) => t.name === toolName);
    if (integration && tool)
      named.set(record.id, {
        integration,
        tool: {
          name: tool.name,
          label: tool.label,
          headlineArgument: tool.headlineArgument,
        },
      });
  }
  return named;
}

/**
 * Whether an Integration write's tool may be Immer erlaubt now: a write tool of the student's Connection that nunio
 * lets be granted. `read` holds each Connection already read, by its Integration's key, so a list reads each once.
 */
export async function toolGrantable(
  c: Context<AppBindings>,
  p: Principal,
  { integrationKey, toolName }: { integrationKey: string; toolName: string },
  read = new Map<string, ReturnType<Connections["read"]>>(),
) {
  if (!read.has(integrationKey))
    read.set(integrationKey, c.get("connections").read(p, integrationKey));
  const connection = await read.get(integrationKey);
  const mode = connection?.tools.find((tool) => tool.name === toolName)?.mode;
  return mode === "ask" || mode === "always_allowed";
}

/** An Integration write nunio could not confirm, as its card shows it (ADR-0028). */
export const UnconfirmedWrite = IntegrationWrite.extend({
  actionId: z.string(),
  arguments: z
    .record(z.string(), z.unknown())
    .nullable()
    .describe(
      "Every argument it was sent with, to show as plain text; null once its Connection is Disconnected, which shreds them.",
    ),
}).openapi("UnconfirmedWrite");

/**
 * The Integration writes among `records` nunio could not confirm, as their cards show them, with their arguments
 * opened from the gate's record, so they stay to resolve once a Disconnect has shredded what made them.
 */
export async function unconfirmedWritesOf(
  c: Context<AppBindings>,
  p: Principal,
  records: readonly ActionRecord[],
) {
  const delegation = c.get("delegation");
  const writes = records.filter(
    (a) => a.kind === "integration.call" && a.status === "unconfirmed",
  );
  const named = await namedWrites(c, writes);
  return Promise.all(
    writes.flatMap((record) => {
      const shown = named.get(record.id);
      return shown
        ? [
            delegation.intentOf(p, record).then((intent) => ({
              actionId: record.id,
              ...shown,
              arguments:
                intent?.kind === "integration.call" ? intent.arguments : null,
            })),
          ]
        : [];
    }),
  );
}
