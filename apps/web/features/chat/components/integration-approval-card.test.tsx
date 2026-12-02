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
  mail: NonNullable<IntegrationProposal["action"]>["mail"] = null,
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
    mail,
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

/** A card for one of Email's sends, as the API gives it. */
const mailCard = (
  tool: { name: string; label: string; headlineArgument: string },
  args: Record<string, unknown>,
  mail: NonNullable<IntegrationProposal["action"]>["mail"] = null,
  onDecide: (decision: Decision) => void = () => {},
) => {
  const base = proposal(args, tool.headlineArgument, false, [], mail);
  return render(
    <IntegrationApprovalCard
      proposal={{
        ...base,
        integration: {
          key: "email",
          name: "E-Mail",
          logo: "/integrations/email.svg",
        },
        tool: { ...tool, grantable: false },
      }}
      position={{ index: 0, total: 1 }}
      busy={false}
      onDecide={onDecide}
    />,
  );
};

test("a send shows every recipient, BCC included, the subject and the full body, with the lock line and Senden", async () => {
  const onDecide = vi.fn();
  const body = `Hallo Herr Lenz,\n\n${"anbei meine Fragen zur Klausur. ".repeat(100)}\n\nGrüße\nLea`;
  mailCard(
    { name: "email.send", label: "Mail senden", headlineArgument: "to" },
    {
      subject: "Fragen zur Klausur",
      body,
      to: ["lenz@uni.test"],
      cc: ["tutor@uni.test"],
      bcc: ["lea.privat@uni.test"],
    },
    null,
    onDecide,
  );

  const card = screen.getByRole("region", { name: "Freigabe nötig" });
  within(card).getByRole("heading", { name: "Mail senden?" });
  expect(
    [...card.querySelectorAll("dt")].map((term) => term.textContent),
  ).toEqual(["to", "1", "subject", "body", "cc", "1", "bcc", "1"]);
  expect(shownUnder("bcc").textContent).toContain("lea.privat@uni.test");
  expect(shownUnder("body").textContent).toBe(body);
  within(card).getByText("Vor dem Senden einer Mail fragt nunio immer.");
  expect(within(card).queryByRole("checkbox")).toBeNull();
  expect(within(card).queryByRole("button", { name: "Annehmen" })).toBeNull();
  await userEvent.click(within(card).getByRole("button", { name: "Senden" }));
  expect(onDecide).toHaveBeenCalledWith("approve");
});

test("a reply shows the recipients and subject it derives from the original first", () => {
  mailCard(
    {
      name: "email.reply",
      label: "Auf Mail antworten",
      headlineArgument: "body",
    },
    { messageId: "WyJJTkJPWCIsIjEiLDFd", replyAll: true, body: "Danke!" },
    {
      to: ["lenz@uni.test"],
      cc: ["tutor@uni.test"],
      subject: "Re: Sprechstunde",
      body: null,
      attachments: [],
    },
  );

  const card = screen.getByRole("region", { name: "Freigabe nötig" });
  expect(
    [...card.querySelectorAll("dt")].map((term) => term.textContent),
  ).toEqual(["to", "1", "cc", "1", "subject", "body", "messageId", "replyAll"]);
  expect(shownUnder("subject").textContent).toBe("Re: Sprechstunde");
  within(card).getByText("Vor dem Senden einer Mail fragt nunio immer.");
});

test("a forward shows the attachments it carries", () => {
  mailCard(
    {
      name: "email.forward",
      label: "Mail weiterleiten",
      headlineArgument: "to",
    },
    { messageId: "WyJJTkJPWCIsIjEiLDFd", to: ["tutor@uni.test"] },
    {
      to: ["tutor@uni.test"],
      cc: [],
      subject: "Fwd: Sprechstunde",
      body: "Zur Info.\n\n---------- Weitergeleitete Nachricht ----------\nDie Sprechstunde ist verschoben.",
      attachments: ["Folien.pdf"],
    },
  );

  expect(shownUnder("attachments").textContent).toContain("Folien.pdf");
  expect(shownUnder("body").textContent).toContain(
    "Die Sprechstunde ist verschoben.",
  );
  expect(shownUnder("subject").textContent).toBe("Fwd: Sprechstunde");
});

test("a reply whose original can't be read now can't be sent, and says why", async () => {
  const onDecide = vi.fn();
  mailCard(
    {
      name: "email.reply",
      label: "Auf Mail antworten",
      headlineArgument: "body",
    },
    { messageId: "WyJJTkJPWCIsIjEiLDFd", replyAll: false, body: "Danke!" },
    null,
    onDecide,
  );

  const card = screen.getByRole("region", { name: "Freigabe nötig" });
  within(card).getByText(/nunio kann die Originalmail gerade nicht lesen/);
  expect(
    within(card)
      .getByRole("button", { name: "Senden" })
      .hasAttribute("disabled"),
  ).toBe(true);
  await userEvent.click(within(card).getByRole("button", { name: "Ablehnen" }));
  expect(onDecide).toHaveBeenCalledWith("deny");
});

test("a card for any other Integration has no lock line", () => {
  ask({ title: "Woche 3" });

  expect(
    screen.queryByText("Vor dem Senden einer Mail fragt nunio immer."),
  ).toBeNull();
});
