import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test, vi } from "vitest";
import type { UnconfirmedWrite } from "../api/chat-queries";
import { UnconfirmedWriteCard } from "./unconfirmed-write-card";

const write = (args: Record<string, unknown> | null): UnconfirmedWrite => ({
  actionId: "action-1",
  integration: {
    key: "testnotizen",
    name: "Testnotizen",
    logo: "/integrations/testnotizen.svg",
  },
  tool: {
    name: "notes.create_page",
    label: "Seite anlegen",
    headlineArgument: "title",
  },
  arguments: args,
});
const ask = (
  args: Record<string, unknown> | null,
  onResolve: (resolution: "happened" | "did_not_happen") => void = () => {},
) =>
  render(
    <UnconfirmedWriteCard
      write={write(args)}
      busy={false}
      onResolve={onResolve}
    />,
  );

test("asks whether the write happened, with its label, its Connection and every argument, headline first", () => {
  ask({ content: "Eigenwerte", title: "Woche 3" });

  const card = screen.getByRole("region", { name: "Nicht bestätigt" });
  within(card).getByRole("img", { name: "Testnotizen" });
  within(card).getByRole("heading", {
    name: "Ist „Seite anlegen“ in Testnotizen passiert?",
  });
  expect(
    within(card)
      .getAllByRole("term")
      .map((term) => term.textContent),
  ).toEqual(["title", "content"]);
  within(card).getByText("Eigenwerte");
  within(card).getByText("Prüfe in Testnotizen, ob das passiert ist.");
});

test("resolves it as the student says, and never offers to try again", async () => {
  const onResolve = vi.fn();
  ask({ title: "Woche 3" }, onResolve);

  await userEvent.click(screen.getByRole("button", { name: "Ist passiert" }));
  await userEvent.click(
    screen.getByRole("button", { name: "Ist nicht passiert" }),
  );

  expect(onResolve.mock.calls).toEqual([["happened"], ["did_not_happen"]]);
  expect(screen.getAllByRole("button")).toHaveLength(2);
});

test("shows the disconnected-content placeholder once its Connection is gone, and still asks", () => {
  ask(null);

  screen.getByText("Inhalt aus einer getrennten Verbindung");
  expect(screen.queryAllByRole("term")).toEqual([]);
  screen.getByRole("button", { name: "Ist passiert" });
});
