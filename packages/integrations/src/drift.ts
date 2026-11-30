/**
 * Drift (#262, #295): each time nunio lists a catalog server's tools, it compares them with the pins. A new tool has no
 * row, so it is never offered. A pinned tool whose definition changed, or that the server dropped, is withheld until
 * staff review it with a migration, and a dropped one's Grants end. What the server listed is recorded in
 * `integration_tool_observation`, and an error-level log alerts staff.
 */
import type { Transaction } from "@nunio/delegation";
import type { ToolDefinition } from "./pin.js";
import { definitionHash } from "./pin.js";

/** A tool as the server lists it. */
export interface ListedTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

/** A tool's pin, and whether it is withheld since a listing drifted from it. */
export interface Pin {
  name: string;
  definitionHash: string;
  withheld: boolean;
}

/** How the server's listing differs from a pin; the definition is null for a removed tool. */
export type Drift =
  | {
      name: string;
      change: "new" | "changed";
      definition: ToolDefinition;
      definitionHash: string;
    }
  | {
      name: string;
      change: "removed";
      definition: null;
      definitionHash: null;
    };

/** A listed tool's definition as nunio pins it: its description and input schema. */
export function definitionOf(tool: ListedTool): ToolDefinition {
  return { description: tool.description ?? "", inputSchema: tool.inputSchema };
}

/**
 * The tools nunio offers of a listing (pinned, listed as reviewed, and not withheld), and how the listing drifted
 * from the pins. A withheld tool stays withheld, even listed as pinned again, until a review clears it.
 */
export function compareWithPins(
  pins: readonly Pin[],
  listed: readonly ListedTool[],
): { offered: Set<string>; drift: Drift[] } {
  const offered = new Set<string>();
  const drift: Drift[] = [];
  for (const tool of listed) {
    const definition = definitionOf(tool);
    const hash = definitionHash(definition);
    const pinned = pins.find((p) => p.name === tool.name);
    if (!pinned || pinned.definitionHash !== hash)
      drift.push({
        name: tool.name,
        change: pinned ? "changed" : "new",
        definition,
        definitionHash: hash,
      });
    else if (!pinned.withheld) offered.add(tool.name);
  }
  for (const pinned of pins)
    if (!listed.some((tool) => tool.name === pinned.name))
      drift.push({
        name: pinned.name,
        change: "removed",
        definition: null,
        definitionHash: null,
      });
  return { offered, drift };
}

/**
 * Checks the server's listing against the Integration's pins: records each drift, withholds a changed or removed
 * pinned tool for every student, and ends a removed one's Grants for every student. Returns the tools nunio offers of
 * the listing. Staff are alerted of a drift seen for the first time, by tool name only.
 */
export async function checkTools(
  tx: Transaction,
  integrationKey: string,
  listed: readonly ListedTool[],
): Promise<Set<string>> {
  const rows = await tx.integrationTool.findMany({
    where: { integrationKey },
    select: { name: true, definitionHash: true, withheldAt: true },
  });
  const { offered, drift } = compareWithPins(
    rows.map((row) => ({
      name: row.name,
      definitionHash: row.definitionHash,
      withheld: row.withheldAt !== null,
    })),
    listed,
  );
  const alerts: { tool: string; change: Drift["change"] }[] = [];
  for (const d of drift) {
    const definition = d.definition && JSON.stringify(d.definition);
    // One row per tool and definition seen; a removal is one with neither.
    const [{ inserted }] = await tx.$queryRaw<[{ inserted: boolean }]>`
      INSERT INTO "integration_tool_observation" ("id", "integrationKey", "toolName", "definitionHash", "definition")
      VALUES (gen_random_uuid(), ${integrationKey}, ${d.name}, ${d.definitionHash}, ${definition}::jsonb)
      ON CONFLICT ("integrationKey", "toolName", "definitionHash") DO UPDATE SET "lastSeenAt" = CURRENT_TIMESTAMP
      RETURNING (xmax = 0) AS "inserted"`;
    let withheld = false;
    if (d.change !== "new") {
      const { count } = await tx.integrationTool.updateMany({
        where: { integrationKey, name: d.name, withheldAt: null },
        data: { withheldAt: new Date() },
      });
      withheld = count > 0;
    }
    if (d.change === "removed")
      await tx.$executeRaw`SELECT "end_tool_grants"(${integrationKey}, ${d.name})`;
    if (inserted || withheld) alerts.push({ tool: d.name, change: d.change });
  }
  if (alerts.length)
    console.error(
      JSON.stringify({
        msg: "an Integration's tools drifted from their pins; they are withheld until reviewed",
        integration: integrationKey,
        tools: alerts,
      }),
    );
  return offered;
}
