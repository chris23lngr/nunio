/**
 * Drift (#262, #295): each time nunio lists a catalog server's tools, it compares them with the pins. A new tool has no
 * row, so it is never offered. A pinned tool whose definition changed is withheld for every student until staff review
 * it with a migration. A pinned tool the listing leaves out drops out of that session, and that Connection's Grant on it
 * ends; another account may still list it. What the server listed is recorded in `integration_tool_observation`, within
 * bounds, and an error-level log alerts staff.
 */
import type { PrismaClient } from "@nunio/db";
import type { Principal } from "@nunio/delegation";
import { withOwner } from "@nunio/delegation";
import type { ToolDefinition } from "./pin.js";
import { definitionHash } from "./pin.js";

/** At most this many drifts of one listing are recorded; the rest are counted in the alert. */
export const MAX_RECORDED_DRIFTS = 20;
/** At most this many observations of one tool are kept, the latest. */
export const MAX_OBSERVATIONS_PER_TOOL = 5;
/** A definition longer than this, as JSON, is recorded by its hash only. */
export const MAX_STORED_DEFINITION_CHARACTERS = 16_384;
/** A tool's drift is recorded and alerted at most once in this time. */
export const DRIFT_RECORD_WINDOW_MS = 60 * 60_000;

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
  const seen = new Set<string>();
  for (const tool of listed) {
    // A name listed twice counts once, as the first listing of it.
    if (seen.has(tool.name)) continue;
    seen.add(tool.name);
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
    if (!seen.has(pinned.name))
      drift.push({
        name: pinned.name,
        change: "removed",
        definition: null,
        definitionHash: null,
      });
  // By name, so concurrent listings lock catalog rows in one order.
  drift.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { offered, drift };
}

/**
 * Whether a listing leaves out more than half of the pinned tools, an empty one included: nunio takes it for a failed
 * listing, not for drift, so one account's or one reply's odd listing changes nothing.
 */
export function incompleteListing(
  pins: readonly Pin[],
  listed: readonly ListedTool[],
): boolean {
  const names = new Set(listed.map((tool) => tool.name));
  const missing = pins.filter((pin) => !names.has(pin.name)).length;
  return missing > pins.length / 2;
}

/** What nunio stores of a drift. */
export interface Observation {
  toolName: string;
  definitionHash: string | null;
  definition: ToolDefinition | null;
}

/** `value` without NUL characters, which Postgres can't store in text or jsonb. */
function withoutNul(value: unknown): unknown {
  if (typeof value === "string") return value.replaceAll("\u0000", "");
  if (Array.isArray(value)) return value.map(withoutNul);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key.replaceAll("\u0000", ""),
        withoutNul(item),
      ]),
    );
  return value;
}

/**
 * What nunio stores of a drift: without NUL characters, keeping the hash of what the server listed; a definition over
 * the size limit by its hash only; a removal with neither.
 */
export function observationOf(drift: Drift): Observation {
  const toolName = withoutNul(drift.name) as string;
  if (!drift.definition)
    return { toolName, definitionHash: null, definition: null };
  const definition = withoutNul(drift.definition) as ToolDefinition;
  return {
    toolName,
    definitionHash: drift.definitionHash,
    definition:
      JSON.stringify(definition).length > MAX_STORED_DEFINITION_CHARACTERS
        ? null
        : definition,
  };
}

/**
 * Records the first `MAX_RECORDED_DRIFTS` drifts in one batch, leaving out a tool whose drift was recorded within
 * `DRIFT_RECORD_WINDOW_MS`, and keeps the latest `MAX_OBSERVATIONS_PER_TOOL` of each tool. Returns the tools it
 * recorded.
 */
async function record(
  db: PrismaClient,
  integrationKey: string,
  drift: readonly Drift[],
): Promise<Set<string>> {
  const batch = new Map<string, Observation>();
  for (const d of drift.slice(0, MAX_RECORDED_DRIFTS)) {
    const observation = observationOf(d);
    batch.set(observation.toolName, observation);
  }
  const names = [...batch.keys()];
  const recent = await db.$queryRaw<{ toolName: string }[]>`
    SELECT DISTINCT "toolName" FROM "integration_tool_observation"
    WHERE "integrationKey" = ${integrationKey} AND "toolName" = ANY(${names}::text[])
      AND "lastSeenAt" > ${new Date(Date.now() - DRIFT_RECORD_WINDOW_MS)}`;
  for (const { toolName } of recent) batch.delete(toolName);
  const due = [...batch.values()];
  if (!due.length) return new Set();
  const dueNames = due.map((o) => o.toolName);
  await db.$executeRaw`
    INSERT INTO "integration_tool_observation" ("id", "integrationKey", "toolName", "definitionHash", "definition")
    SELECT gen_random_uuid(), ${integrationKey}, seen."name", seen."hash", seen."definition"::jsonb
    FROM unnest(
      ${dueNames}::text[],
      ${due.map((o) => o.definitionHash)}::text[],
      ${due.map((o) => o.definition && JSON.stringify(o.definition))}::text[]
    ) AS seen("name", "hash", "definition")
    ORDER BY seen."name"
    ON CONFLICT ("integrationKey", "toolName", "definitionHash") DO UPDATE SET "lastSeenAt" = CURRENT_TIMESTAMP`;
  await db.$executeRaw`
    DELETE FROM "integration_tool_observation" WHERE "id" IN (
      SELECT "id" FROM (
        SELECT "id", row_number() OVER (
          PARTITION BY "toolName" ORDER BY "lastSeenAt" DESC, "firstSeenAt" DESC, "id"
        ) AS "n"
        FROM "integration_tool_observation"
        WHERE "integrationKey" = ${integrationKey} AND "toolName" = ANY(${dueNames}::text[])
      ) ranked WHERE "n" > ${MAX_OBSERVATIONS_PER_TOOL}
    )`;
  return new Set(dueNames);
}

/** When each Integration's incomplete listing was last logged, in this process. */
const incompleteLogged = new Map<string, number>();

/**
 * Checks a Connection's listing against the Integration's pins: withholds a changed pinned tool for every student,
 * ends the Connection's Grant on a pinned tool the listing leaves out, and records and alerts what drifted (see
 * `record`). Recording is best-effort: a drift it can't store still withholds or drops its tool and is still alerted.
 * Returns the tools nunio offers of the listing, or null for a failed listing (see `incompleteListing`).
 */
export async function checkTools(
  db: PrismaClient,
  p: Principal,
  {
    integrationKey,
    connectionId,
  }: { integrationKey: string; connectionId: string },
  listed: readonly ListedTool[],
): Promise<Set<string> | null> {
  const rows = await db.integrationTool.findMany({
    where: { integrationKey },
    select: { name: true, definitionHash: true, withheldAt: true },
  });
  const pins = rows.map((row) => ({
    name: row.name,
    definitionHash: row.definitionHash,
    withheld: row.withheldAt !== null,
  }));
  if (incompleteListing(pins, listed)) {
    const last = incompleteLogged.get(integrationKey) ?? 0;
    if (Date.now() - last > DRIFT_RECORD_WINDOW_MS) {
      incompleteLogged.set(integrationKey, Date.now());
      console.warn(
        JSON.stringify({
          msg: "an Integration's listing left out most of its pinned tools; it is taken for a failed listing",
          integration: integrationKey,
          listed: listed.length,
          pinned: pins.length,
        }),
      );
    }
    return null;
  }
  const { offered, drift } = compareWithPins(pins, listed);
  if (!drift.length) return offered;
  const changed = drift
    .filter((d) => d.change === "changed")
    .map((d) => d.name);
  const withheld = new Set(
    changed.length
      ? (
          await db.$queryRaw<{ name: string }[]>`
            UPDATE "integration_tool" SET "withheldAt" = CURRENT_TIMESTAMP
            WHERE "integrationKey" = ${integrationKey} AND "name" = ANY(${changed}::text[])
              AND "withheldAt" IS NULL
            RETURNING "name"`
        ).map((row) => row.name)
      : [],
  );
  const removed = drift
    .filter((d) => d.change === "removed")
    .map((d) => d.name);
  if (removed.length)
    await withOwner(db, p, (tx) =>
      tx.grant.deleteMany({
        where: { connectionId, toolName: { in: removed } },
      }),
    );
  let recorded: Set<string>;
  try {
    recorded = await record(db, integrationKey, drift);
  } catch (error) {
    console.error(
      JSON.stringify({
        msg: "could not record an Integration's drift",
        integration: integrationKey,
        error: error instanceof Error ? error.name : typeof error,
      }),
    );
    recorded = new Set(
      drift.slice(0, MAX_RECORDED_DRIFTS).map((d) => observationOf(d).toolName),
    );
  }
  const alerts = drift
    .slice(0, MAX_RECORDED_DRIFTS)
    .filter(
      (d) => recorded.has(observationOf(d).toolName) || withheld.has(d.name),
    )
    .map((d) => ({ tool: observationOf(d).toolName, change: d.change }));
  const unrecorded = Math.max(0, drift.length - MAX_RECORDED_DRIFTS);
  if (alerts.length)
    console.error(
      JSON.stringify({
        msg: "an Integration's tools drifted from their pins; changed ones are withheld until reviewed",
        integration: integrationKey,
        tools: alerts,
        ...(unrecorded && { unrecorded }),
      }),
    );
  return offered;
}
