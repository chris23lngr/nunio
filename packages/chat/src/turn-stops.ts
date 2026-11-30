/** What stops a Chat turn, and what keeps it going once it wrote. */
export interface TurnStops {
  /** Aborts with the request, until the turn sent a write; never after. */
  signal: AbortSignal;
  /** Whether the turn sent a write: it then runs to its end and is saved. */
  wrote(): boolean;
  /**
   * A deadline for one model step: `stepMs` of its own time, or at once when the turn's time for writes ran out after
   * it wrote. Call `done` once the step ended.
   */
  step(): { signal: AbortSignal; done(): void };
  /**
   * Runs one write call. Meanwhile the request can't stop the turn and the step's clock stands still. Once `sent`
   * says it went out, or it threw and so may have, the turn runs to its end. Throws `WriteRefused` without calling
   * when its step has ended or the turn's time for writes ran out.
   */
  write<T>(call: () => Promise<T>, sent: (result: T) => boolean): Promise<T>;
  /** Waits until no write call is under way, so a turn cut short is saved with their outcomes. */
  settled(): Promise<void>;
}

/** A write the turn no longer sends: its step ended, or the turn's time for writes ran out. Nothing was sent. */
export class WriteRefused extends Error {
  override name = "WriteRefused";
}

/**
 * What stops a Chat turn (ADR-0028). Until it sends its first write, the request does: Stop or a closed tab ends it,
 * and it records nothing. From that write on it runs to its end, so the write is saved with its answer. Each step has
 * `stepMs` of its own time, which a write in flight doesn't use up, as the model's stream waits while a write runs.
 * Once `writesUntil` fires the turn sends no new write, and a turn that wrote is cut short at its step.
 */
export function turnStops(
  request: AbortSignal | undefined,
  { stepMs, writesUntil }: { stepMs: number; writesUntil?: AbortSignal },
): TurnStops {
  const turn = new AbortController();
  let wrote = false;
  /** Write calls under way, which the request waits for before it may stop the turn. */
  const writing = new Set<Promise<unknown>>();
  let inFlight = 0;
  const follow = () => {
    if (!wrote && inFlight === 0) turn.abort(request!.reason);
  };
  if (request?.aborted) follow();
  else request?.addEventListener("abort", follow, { once: true });

  /** The step under way, whose clock stands still while a write is out. */
  let step: {
    controller: AbortController;
    leftMs: number;
    since: number;
    timer?: NodeJS.Timeout;
  } | null = null;
  const run = () => {
    if (!step || step.timer || step.controller.signal.aborted) return;
    const current = step;
    current.since = Date.now();
    current.timer = setTimeout(
      () => current.controller.abort(new Error("The step's time ran out")),
      current.leftMs,
    );
  };
  const hold = () => {
    if (!step?.timer) return;
    clearTimeout(step.timer);
    step.timer = undefined;
    step.leftMs -= Date.now() - step.since;
  };
  /** A turn that wrote and has no time left for writes ends at its step, which a write still out waits for. */
  const cutIfOver = () => {
    if (wrote && inFlight === 0 && writesUntil?.aborted)
      step?.controller.abort(new Error("The turn's time ran out"));
  };
  writesUntil?.addEventListener("abort", cutIfOver, { once: true });

  return {
    signal: turn.signal,
    wrote: () => wrote,
    step() {
      const controller = new AbortController();
      step = { controller, leftMs: stepMs, since: Date.now() };
      if (inFlight === 0) run();
      cutIfOver();
      const mine = step;
      return {
        signal: controller.signal,
        done() {
          if (mine.timer) clearTimeout(mine.timer);
          if (step === mine) step = null;
        },
      };
    },
    async write<T>(call: () => Promise<T>, sent: (result: T) => boolean) {
      if (!step || step.controller.signal.aborted || writesUntil?.aborted)
        throw new WriteRefused("The turn sends no further write");
      hold();
      inFlight += 1;
      const pending = call();
      writing.add(pending);
      try {
        const result = await pending;
        if (sent(result)) wrote = true;
        return result;
      } catch (error) {
        wrote = true;
        throw error;
      } finally {
        writing.delete(pending);
        inFlight -= 1;
        if (inFlight === 0) {
          if (wrote) request?.removeEventListener("abort", follow);
          else if (request?.aborted) turn.abort(request.reason);
          run();
          cutIfOver();
        }
      }
    },
    async settled() {
      while (writing.size) await Promise.allSettled([...writing]);
    },
  };
}
