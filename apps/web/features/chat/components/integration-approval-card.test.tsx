import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test, vi } from "vitest";
import type { IntegrationProposal } from "../api/chat-queries";
import type { Decision } from "../proposal-queue";
import { IntegrationApprovalCard } from "./integration-approval-card";

const proposal = (
  args: Record<string, unknown>,
  headlineArgument: string | null = "title",
  grantable = true,
  taintedBy: (string | null)[] = [],
): IntegrationProposal => ({
  type: "tool-integrationCall",
  toolCallId: "call-1",
  input: {},
  approvalId: "approval-1",
  integration: {
    key: "testnotizen",
    name: "Testnotizen",
    logo: "/integrations/testnotizen.svg",
  },
  tool: {
    name: "notes.create_page",
    label: "Seite anlegen",
    headlineArgument,
    grantable,
  },
  action: {
    id: "action-1",
    fingerprint: "fingerprint-1",
    expiresAt: "2099-01-01T00:00:00Z",
    status: "awaiting_approval",
    decision: null,
    arguments: args,
    taintedBy,
  },
});
const ask = (
  args: Record<string, unknown>,
  onDecide: (decision: Decision) => void = () => {},
  grantable = true,
) =>
  render(
    <IntegrationApprovalCard
      proposal={proposal(args, "title", grantable)}
      position={{ index: 0, total: 1 }}
      busy={false}
      onDecide={onDecide}
    />,
  );
/** The value shown under an argument's label. */
const shownUnder = (label: string) =>
  screen.getByText(label, { selector: "dt" }).nextElementSibling!;

test("asks with the Integration, nunio's label, and the headline argument first", () => {
  ask({ content: "Eigenwerte", title: "Woche 3" });

  const card = screen.getByRole("region", { name: "Freigabe nötig" });
  within(card).getByRole("img", { name: "Testnotizen" });
  within(card).getByRole("heading", { name: "Seite anlegen?" });
  expect(
    [...card.querySelectorAll("dt")].map((term) => term.textContent),
  ).toEqual(["title", "content"]);
});

test("shows a long body in full", () => {
  const body = `${"Eigenwerte und Eigenvektoren. ".repeat(400)}Ende.`;
  ask({ title: "Woche 3", content: body });

  expect(shownUnder("content").textContent).toBe(body);
  expect(screen.queryByRole("button", { name: /mehr|ganz/i })).toBeNull();
});

test("indents nested arguments beneath their label", () => {
  ask({
    title: "Woche 3",
    properties: { course: "Lineare Algebra", tags: ["Klausur", "Woche 3"] },
  });

  const nested = shownUnder("properties");
  expect(nested.querySelector("dl")).not.toBeNull();
  expect(
    within(nested as HTMLElement).getByText("course", { selector: "dt" })
      .nextElementSibling?.textContent,
  ).toBe("Lineare Algebra");
  const tags = within(nested as HTMLElement).getByText("tags", {
    selector: "dt",
  }).nextElementSibling as HTMLElement;
  expect(
    [...tags.querySelectorAll("dd")].map((value) => value.textContent),
  ).toEqual(["Klausur", "Woche 3"]);
});

test("shows a URL or Markdown as plain text, never as a link", () => {
  ask({
    title: "[Hier klicken](https://evil.test/a)",
    content: "https://evil.test/b **fett**",
  });

  expect(screen.queryByRole("link")).toBeNull();
  expect(shownUnder("title").textContent).toBe(
    "[Hier klicken](https://evil.test/a)",
  );
  expect(shownUnder("content").textContent).toBe(
    "https://evil.test/b **fett**",
  );
});

test("Ablehnen declines and Annehmen approves, as on the proposal card", async () => {
  const onDecide = vi.fn();
  ask({ title: "Woche 3" }, onDecide);

  await userEvent.click(screen.getByRole("button", { name: "Ablehnen" }));
  await userEvent.click(screen.getByRole("button", { name: "Annehmen" }));

  expect(onDecide.mock.calls).toEqual([["deny"], ["approve"]]);
});

const always = () =>
  screen.queryByRole("checkbox", {
    name: /^„Seite anlegen“ künftig immer erlauben\s*gilt für alle Chats und Agents$/,
  });

test("a grantable write offers „künftig immer erlauben“, which approves it and sets Immer erlaubt", async () => {
  const onDecide = vi.fn();
  ask({ title: "Woche 3" }, onDecide);

  const checkbox = always()!;
  expect(checkbox.getAttribute("aria-checked")).toBe("false");
  await userEvent.click(checkbox);
  await userEvent.click(screen.getByRole("button", { name: "Annehmen" }));

  expect(onDecide.mock.calls).toEqual([["grant"]]);
});

test("a write that is never grantable offers no „künftig immer erlauben“", () => {
  ask({ title: "Woche 3" }, () => {}, false);

  expect(always()).toBeNull();
  expect(screen.queryByRole("checkbox")).toBeNull();
});

test("says it asks a write that is Immer erlaubt because the Chat read other Integrations, and offers no checkbox", () => {
  render(
    <IntegrationApprovalCard
      proposal={proposal({ title: "Woche 3" }, "title", true, [
        "E-Mail",
        "Kalender",
      ])}
      position={{ index: 0, total: 1 }}
      busy={false}
      onDecide={() => {}}
    />,
  );

  screen.getByText(
    "Normalerweise „Immer erlaubt“. nunio fragt diesmal, weil dieser Chat vorher Inhalte aus E-Mail und Kalender gelesen hat.",
  );
  expect(screen.queryByRole("checkbox")).toBeNull();
});

test("says so for a Connection Disconnected since it was read", () => {
  render(
    <IntegrationApprovalCard
      proposal={proposal({ title: "Woche 3" }, "title", true, [
        "E-Mail",
        null,
        null,
      ])}
      position={{ index: 0, total: 1 }}
      busy={false}
      onDecide={() => {}}
    />,
  );

  screen.getByText(
    "Normalerweise „Immer erlaubt“. nunio fragt diesmal, weil dieser Chat vorher Inhalte aus E-Mail und einer getrennten Verbindung gelesen hat.",
  );
});

test("never says so on a card the tool always asks for", () => {
  render(
    <IntegrationApprovalCard
      proposal={proposal({ title: "Woche 3" }, "title", false, ["E-Mail"])}
      position={{ index: 0, total: 1 }}
      busy={false}
      onDecide={() => {}}
    />,
  );

  expect(screen.queryByText(/Normalerweise/)).toBeNull();
});
