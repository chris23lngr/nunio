import { describe, expect, it } from "vitest";
import type { ListedTool } from "./drift.js";
import { compareWithPins } from "./drift.js";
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
});
