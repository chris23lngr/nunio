import { render, screen } from "@testing-library/react";
import { expect, test } from "vitest";
import type {
  GrantedWrite,
  IntegrationProposal,
  PlanProposal,
} from "../api/chat-queries";
import {
  GrantedWriteOutcome,
  IntegrationWriteOutcome,
  ProposalOutcome,
} from "./proposal-outcome";

type Action = NonNullable<PlanProposal["action"]>;
/** An instant at `hour` o'clock on `day` November 2026, in whatever zone the tests run. */
const at = (day: number, hour: number) =>
  new Date(2026, 10, day, hour).toISOString();
const wednesday = { start: at(18, 12), end: at(18, 14) };
const saved = (action: Partial<Action> & Pick<Action, "status">) =>
  ({
    type: "tool-proposeStudyBlock",
    toolCallId: "call-1",
    input: { work: "O1", start: "", end: "" },
    approvalId: "approval-1",
    notes: [],
    action: {
      id: "action-1",
      fingerprint: null,
      expiresAt: null,
      decision: "approved",
      shown: {
        kind: "studyBlock.create",
        work: { title: "Klausur OM", course: "Operations Management" },
        from: null,
        to: wednesday,
        task: null,
      },
      ...action,
    },
  }) as PlanProposal;

test.each([
  ["done", "approved", "Angelegt"],
  ["awaiting_approval", null, "Wartet auf dich"],
  ["refused", "denied", "Abgelehnt"],
  ["expired", null, "Abgelaufen"],
  ["refused", "approved", "Nicht möglich"],
  ["unconfirmed", "approved", "Nicht bestätigt"],
] as const)(
  "a block proposal that is %s (%s) reads %s, with its work and time",
  (status, decision, label) => {
    render(<ProposalOutcome saved={saved({ status, decision })} />);

    expect(screen.getByText(label)).toBeTruthy();
    expect(screen.getByText("Lernblock für „Klausur OM“")).toBeTruthy();
    expect(screen.getByText("Mi., 18. Nov., 12:00 – 14:00 Uhr")).toBeTruthy();
  },
);

test("an Action the student said did not happen reads so, in place of its time", () => {
  render(
    <ProposalOutcome
      saved={saved({ status: "failed", decision: "approved" })}
    />,
  );

  expect(screen.getByText("Nicht passiert")).toBeTruthy();
  expect(screen.getByText("Laut dir nicht passiert")).toBeTruthy();
});

test.each([
  ["studyBlock.move", "Verschoben"],
  ["studyBlock.remove", "Entfernt"],
  ["task.reopen", "Wieder geöffnet"],
] as const)("a done %s reads %s", (kind, label) => {
  render(
    <ProposalOutcome
      saved={saved({
        status: "done",
        shown: {
          kind,
          work: { title: "Klausur OM", course: "Operations Management" },
          from: wednesday,
          to: kind === "studyBlock.remove" ? null : wednesday,
          task: null,
        },
      })}
    />,
  );

  expect(screen.getByText(label)).toBeTruthy();
});

test("a new Task names its Course and the minutes it needs", () => {
  render(
    <ProposalOutcome
      saved={saved({
        status: "done",
        shown: {
          kind: "task.create",
          work: {
            title: "Vorlesung 7 nachbereiten",
            course: "Operations Management",
          },
          from: null,
          to: null,
          task: {
            role: "follow_up",
            minutes: 45,
            event: null,
            obligation: null,
          },
        },
      })}
    />,
  );

  expect(screen.getByText("Aufgabe „Vorlesung 7 nachbereiten“")).toBeTruthy();
  expect(screen.getByText("Operations Management · 45 Min.")).toBeTruthy();
  expect(screen.getByText("Angelegt")).toBeTruthy();
});

test("a waiting proposal reads as being saved while its answer's decisions are sent", () => {
  render(
    <ProposalOutcome
      saved={saved({ status: "awaiting_approval", decision: null })}
      sending
    />,
  );

  expect(screen.getByText("Wird gespeichert")).toBeTruthy();
  expect(screen.queryByText("Wartet auf dich")).toBeNull();
});

test("says so while a proposal is saved, and when it could not be asked", () => {
  const { rerender } = render(<ProposalOutcome saved={undefined} />);
  expect(screen.getByText("Vorschlag wird gespeichert …")).toBeTruthy();

  rerender(
    <ProposalOutcome saved={{ ...saved({ status: "done" }), action: null }} />,
  );
  expect(
    screen.getByText("Dieser Vorschlag konnte nicht gestellt werden"),
  ).toBeTruthy();
});

const write = (
  action: Partial<NonNullable<IntegrationProposal["action"]>> | null,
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
    headlineArgument: "title",
    grantable: true,
  },
  action: action && {
    id: "action-1",
    fingerprint: null,
    expiresAt: null,
    status: "awaiting_approval",
    decision: null,
    arguments: null,
    taintedBy: [],
    mail: null,
    ...action,
  },
});

test.each([
  ["done", "approved", "Erledigt"],
  ["awaiting_approval", null, "Wartet auf dich"],
  ["refused", "denied", "Abgelehnt"],
  ["refused", null, "Nicht möglich"],
  ["unconfirmed", "approved", "Nicht bestätigt"],
] as const)(
  "an Integration write that is %s (%s) reads %s, with nunio's label and its Integration",
  (status, decision, label) => {
    render(<IntegrationWriteOutcome saved={write({ status, decision })} />);

    expect(screen.getByText(label)).toBeTruthy();
    expect(screen.getByText("Seite anlegen")).toBeTruthy();
    expect(screen.getByText("Testnotizen")).toBeTruthy();
  },
);

test("an Integration write that could not be asked says so", () => {
  render(<IntegrationWriteOutcome saved={write(null)} />);

  expect(
    screen.getByText("Diese Freigabe konnte nicht gestellt werden"),
  ).toBeTruthy();
});

const granted = (
  outcome: GrantedWrite["output"]["outcome"],
  onGrant = true,
): GrantedWrite => ({
  type: "tool-integrationWrite",
  toolCallId: "call-1",
  input: { content: "Eigenwerte", title: "Woche 3" },
  output: {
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
    granted: onGrant,
    outcome,
  },
});

test("a write taken without asking reads „ohne Nachfrage (Immer erlaubt)“ with every argument, headline first", () => {
  const { container } = render(<GrantedWriteOutcome write={granted("done")} />);

  screen.getByText("Seite anlegen");
  screen.getByText("Testnotizen · ohne Nachfrage (Immer erlaubt)");
  screen.getByText("Erledigt");
  expect(
    [...container.querySelectorAll("dt")].map((term) => term.textContent),
  ).toEqual(["title", "content"]);
  expect(screen.getByText("Eigenwerte").tagName).toBe("DD");
});

test.each([
  ["failed", "Nicht passiert"],
  ["unconfirmed", "Nicht bestätigt"],
  ["refused", "Nicht möglich"],
] as const)(
  "a write taken without asking that %s reads %s",
  (outcome, label) => {
    render(<GrantedWriteOutcome write={granted(outcome)} />);

    screen.getByText(label);
  },
);

test("a write nunio refused without sending reads „Nicht gesendet“, never „ohne Nachfrage (Immer erlaubt)“", () => {
  render(<GrantedWriteOutcome write={granted("refused", false)} />);

  screen.getByText("Nicht gesendet");
  screen.getByText("Testnotizen");
  expect(screen.queryByText(/Immer erlaubt/)).toBeNull();
  screen.getByText("Woche 3");
});
