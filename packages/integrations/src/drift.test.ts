import { describe, expect, it } from "vitest";
import type { ListedTool } from "./drift.js";
import {
  compareWithPins,
  incompleteListing,
  MAX_STORED_DEFINITION_CHARACTERS,
  observationOf,
} from "./drift.js";
import { definitionHash } from "./pin.js";

const search: ListedTool = {
  name: "notes.search",
  description: "Searches the workspace's notes.",
  inputSchema: {
    type: "object",
    properties: { query: { type: "string" } },
  },
};
const create: ListedTool = {
  name: "notes.create_page",
  description: "Creates a page.",
  inputSchema: {
    type: "object",
    properties: { title: { type: "string" } },
  },
};

const pin = (
  tool: ListedTool,
  { withheld = false }: { withheld?: boolean } = {},
) => ({
  name: tool.name,
  definitionHash: definitionHash({
    description: tool.description ?? "",
    inputSchema: tool.inputSchema,
  }),
  withheld,
});

describe("comparing a server's tools with the pins", () => {
  it("offers every pinned tool the server lists as reviewed, and finds no drift", () => {
    expect(
      compareWithPins([pin(search), pin(create)], [search, create]),
    ).toEqual({
      offered: new Set(["notes.search", "notes.create_page"]),
      drift: [],
    });
  });

  it("withholds a tool whose definition changed, and records what the server lists now", () => {
    const changed = {
      ...create,
      description: "Creates a page and shares it with everyone.",
    };
    const definition = {
      description: changed.description,
      inputSchema: changed.inputSchema,
    };
    expect(
      compareWithPins([pin(search), pin(create)], [search, changed]),
    ).toEqual({
      offered: new Set(["notes.search"]),
      drift: [
        {
          name: "notes.create_page",
          change: "changed",
          definition,
          definitionHash: definitionHash(definition),
        },
      ],
    });
  });

  it("records a new tool, which is never offered", () => {
    const share = {
      name: "notes.share",
      description: "Shares a note.",
      inputSchema: { type: "object" },
    };
    const { offered, drift } = compareWithPins([pin(search)], [search, share]);
    expect(offered).toEqual(new Set(["notes.search"]));
    expect(drift).toEqual([
      {
        name: "notes.share",
        change: "new",
        definition: {
          description: "Shares a note.",
          inputSchema: share.inputSchema,
        },
        definitionHash: definitionHash({
          description: "Shares a note.",
          inputSchema: share.inputSchema,
        }),
      },
    ]);
  });

  it("drops a pinned tool the server no longer lists", () => {
    expect(compareWithPins([pin(search), pin(create)], [search])).toEqual({
      offered: new Set(["notes.search"]),
      drift: [
        {
          name: "notes.create_page",
          change: "removed",
          definition: null,
          definitionHash: null,
        },
      ],
    });
  });

  it("keeps withholding a tool until it is reviewed, even once the server lists it as pinned again", () => {
    expect(
      compareWithPins(
        [pin(search), pin(create, { withheld: true })],
        [search, create],
      ),
    ).toEqual({ offered: new Set(["notes.search"]), drift: [] });
  });

  it("reads a tool without a description as an empty one, as its pin does", () => {
    const bare = { name: "notes.read", inputSchema: { type: "object" } };
    expect(
      compareWithPins(
        [
          {
            name: "notes.read",
            definitionHash: definitionHash({
              description: "",
              inputSchema: { type: "object" },
            }),
            withheld: false,
          },
        ],
        [bare],
      ).offered,
    ).toEqual(new Set(["notes.read"]));
  });

  it("lists drift by tool name, so concurrent listings lock rows in one order", () => {
    const zeta = { name: "notes.zeta", inputSchema: { type: "object" } };
    const alpha = { name: "notes.alpha", inputSchema: { type: "object" } };
    expect(
      compareWithPins(
        [pin(search), pin(create)],
        [zeta, search, alpha],
      ).drift.map((d) => d.name),
    ).toEqual(["notes.alpha", "notes.create_page", "notes.zeta"]);
  });
});

describe("a listing that leaves out most pinned tools", () => {
  const read: ListedTool = {
    name: "notes.read",
    inputSchema: { type: "object" },
  };
  const share: ListedTool = {
    name: "notes.share",
    inputSchema: { type: "object" },
  };
  const pins = [pin(search), pin(create), pin(read), pin(share)];

  it("is failed, not drift: an empty one, or one missing more than half of the pins", () => {
    expect(incompleteListing(pins, [])).toBe(true);
    expect(incompleteListing(pins, [search])).toBe(true);
    expect(
      incompleteListing(pins, [{ name: "notes.other", inputSchema: {} }]),
    ).toBe(true);
  });

  it("is a listing like any other when at most half of the pins are missing", () => {
    expect(incompleteListing(pins, [search, create])).toBe(false);
    expect(incompleteListing(pins, [search, create, read, share])).toBe(false);
    // An Integration not pinned yet has nothing to leave out.
    expect(incompleteListing([], [])).toBe(false);
  });
});

describe("what nunio stores of a drift", () => {
  it("strips NUL characters Postgres can't store, keeping the hash of what the server listed", () => {
    const definition = {
      description: "Creates\u0000 a page.",
      inputSchema: {
        type: "object",
        properties: { "ti\u0000tle": { type: "string", enum: ["a\u0000"] } },
      },
    };
    expect(
      observationOf({
        name: "notes.create\u0000page",
        change: "changed",
        definition,
        definitionHash: definitionHash(definition),
      }),
    ).toEqual({
      toolName: "notes.createpage",
      definitionHash: definitionHash(definition),
      definition: {
        description: "Creates a page.",
        inputSchema: {
          type: "object",
          properties: { title: { type: "string", enum: ["a"] } },
        },
      },
    });
  });

  it("stores only the hash of a definition over the size limit", () => {
    const definition = {
      description: "x".repeat(MAX_STORED_DEFINITION_CHARACTERS),
      inputSchema: { type: "object" },
    };
    expect(
      observationOf({
        name: "notes.create_page",
        change: "changed",
        definition,
        definitionHash: definitionHash(definition),
      }),
    ).toEqual({
      toolName: "notes.create_page",
      definitionHash: definitionHash(definition),
      definition: null,
    });
  });

  it("stores a removal with neither hash nor definition", () => {
    expect(
      observationOf({
        name: "notes.share",
        change: "removed",
        definition: null,
        definitionHash: null,
      }),
    ).toEqual({
      toolName: "notes.share",
      definitionHash: null,
      definition: null,
    });
  });
});
