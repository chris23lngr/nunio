import { z } from "@hono/zod-openapi";
import type { ActionRecord } from "@nunio/delegation";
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
