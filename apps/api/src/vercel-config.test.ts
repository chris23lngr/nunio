import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { functionMaxMs, turnMs } from "./chats.js";

/** The API's Vercel config, as deployed. */
const config = JSON.parse(
  readFileSync(new URL("../vercel.json", import.meta.url), "utf8"),
) as { functions?: Record<string, { maxDuration?: number }> };

describe("the API function's maximum duration (ADR-0028)", () => {
  it("covers a Chat turn that wrote: its own time, a write still in flight, then saving", () => {
    // The gate's 60 s for a write, and recording it.
    const writeInFlightMs = 70_000;
    const savingMs = 30_000;
    // Nothing set in vercel.json leaves the project's default, which on Hobby is also its maximum.
    const configured = Object.values(config.functions ?? {}).map(
      (fn) => (fn.maxDuration ?? functionMaxMs / 1_000) * 1_000,
    );

    for (const maxMs of [functionMaxMs, ...configured])
      expect(turnMs + writeInFlightMs + savingMs).toBeLessThanOrEqual(maxMs);
  });
});
