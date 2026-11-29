import { describe, expect, it } from "vitest";
import { hostileFolder } from "../testing.js";
import { isReadableFolder, offeredDefinition } from "./folders.js";

const search = {
  name: "email.search",
  definition: {
    description: "Searches.",
    inputSchema: {
      type: "object",
      properties: {
        folder: {
          type: "string",
          description: "The folder to search. Defaults to the inbox.",
        },
        text: { type: "string" },
      },
    },
  },
};

const folderOf = (definition: { inputSchema: Record<string, unknown> }) =>
  (definition.inputSchema.properties as Record<string, Record<string, unknown>>)
    .folder;

describe("a folder nunio may read", () => {
  it("has a name with no control or format characters, at most 80 long, in the personal namespace", () => {
    expect(isReadableFolder("INBOX")).toBe(true);
    expect(isReadableFolder("Lehrstuhl/Prüfungen 2026")).toBe(true);
    expect(isReadableFolder(hostileFolder)).toBe(false);
    for (const name of ["a\rb", "a\u0000b", "a b", "Post‮eingang"])
      expect(isReadableFolder(name)).toBe(false);
    expect(isReadableFolder("x".repeat(80))).toBe(true);
    expect(isReadableFolder("x".repeat(81))).toBe(false);
    // Folders of other users and shared ones are not the student's.
    const foreign = ["Other Users/", "Shared/"];
    expect(isReadableFolder("Shared/Lehrstuhl", foreign)).toBe(false);
    expect(isReadableFolder("Other Users/lenz/INBOX", foreign)).toBe(false);
    expect(isReadableFolder("Lehrstuhl", foreign)).toBe(true);
  });
});

describe("a tool's definition as a Connection offers it", () => {
  it("narrows email.search's folder to the readable picked folders, leaving the pin as it was", () => {
    const offered = offeredDefinition(
      { kind: "email", folders: ["INBOX", hostileFolder, "Lehrstuhl"] },
      search,
    );

    expect(folderOf(offered)).toEqual({
      type: "string",
      enum: ["INBOX", "Lehrstuhl"],
      description: "The folder to search. Defaults to the inbox.",
    });
    expect(JSON.stringify(offered)).not.toContain("SYSTEM");
    expect(folderOf(search.definition)).not.toHaveProperty("enum");
  });

  it("says the default is the first folder listed when the inbox isn't picked", () => {
    const offered = offeredDefinition(
      { kind: "email", folders: ["Lehrstuhl", "Kurse"] },
      search,
    );

    expect(folderOf(offered)).toEqual({
      type: "string",
      enum: ["Lehrstuhl", "Kurse"],
      description: "The folder to search. Defaults to the first one listed.",
    });
  });

  it("leaves other tools, and other Integrations' tools, as pinned", () => {
    const read = { name: "email.read", definition: search.definition };
    expect(offeredDefinition({ kind: "email", folders: ["INBOX"] }, read)).toBe(
      read.definition,
    );
    expect(offeredDefinition({ kind: "mcp", folders: [] }, search)).toBe(
      search.definition,
    );
  });
});
