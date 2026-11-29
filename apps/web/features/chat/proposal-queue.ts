import type {
  ChatUIMessage,
  PlanProposal,
  SavedProposal,
} from "./api/chat-queries";

/** The student's decision on one proposal's card; `grant` approves and sets the write tool to Immer erlaubt. */
export type Decision = "approve" | "grant" | "deny";

/** One answer's proposals still waiting for the student, decided together (a batch). */
export type Batch = { answerId: string; proposals: SavedProposal[] };

const waiting = (proposal: SavedProposal) =>
  proposal.action?.status === "awaiting_approval" &&
  !!proposal.action.fingerprint;

/**
 * The oldest approved Plan proposal nunio could not confirm took effect, which the student settles before any batch.
 * The Chat's Unconfirmed Integration writes come from the Chat itself, as they outlive a Disconnected answer.
 */
export function oldestUnconfirmed(
  messages: ChatUIMessage[],
): PlanProposal | null {
  for (const message of messages)
    for (const proposal of Object.values(message.metadata?.proposals ?? {}))
      if (
        proposal.type !== "tool-integrationCall" &&
        proposal.action?.status === "unconfirmed"
      )
        return proposal;
  return null;
}

/** The oldest answer's waiting proposals, in the order nunio made them; the next answer's wait until these are sent. */
export function oldestBatch(messages: ChatUIMessage[]): Batch | null {
  for (const message of messages) {
    const proposals = Object.values(message.metadata?.proposals ?? {}).filter(
      waiting,
    );
    if (proposals.length > 0) return { answerId: message.id, proposals };
  }
  return null;
}
