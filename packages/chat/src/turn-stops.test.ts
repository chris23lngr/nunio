import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { turnStops, WriteRefused } from "./turn-stops.js";

describe("turnStops (ADR-0028)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("follows the request until a write is sent, then runs to its end", async () => {
    const request = new AbortController();
    const stops = turnStops(request.signal, { stepMs: 1_000 });
    stops.step();

    await stops.write(
      async () => "done",
      () => true,
    );
    request.abort();

    expect(stops.signal.aborted).toBe(false);
    expect(stops.wrote()).toBe(true);
  });

  it("stops with the request before any write", () => {
    const request = new AbortController();
    const stops = turnStops(request.signal, { stepMs: 1_000 });
    stops.step();

    request.abort();

    expect(stops.signal.aborted).toBe(true);
    expect(stops.wrote()).toBe(false);
  });

  it("stops after a write call that sent nothing, once the request was aborted during it", async () => {
    const request = new AbortController();
    const stops = turnStops(request.signal, { stepMs: 1_000 });
    stops.step();

    await stops.write(
      async () => {
        request.abort();
        expect(stops.signal.aborted).toBe(false);
        return null;
      },
      (result) => result !== null,
    );

    expect(stops.signal.aborted).toBe(true);
  });

  it("counts a write that threw as sent, since it may have gone out", async () => {
    const stops = turnStops(undefined, { stepMs: 1_000 });
    stops.step();

    await expect(
      stops.write(
        async () => {
          throw new Error("lost");
        },
        () => false,
      ),
    ).rejects.toThrow("lost");

    expect(stops.wrote()).toBe(true);
  });

  it("gives a step its own time, which a write in flight doesn't use up", async () => {
    const stops = turnStops(undefined, { stepMs: 1_000 });
    const step = stops.step();

    await vi.advanceTimersByTimeAsync(600);
    const written = stops.write(
      () => new Promise((resolve) => setTimeout(resolve, 5_000)),
      () => true,
    );
    await vi.advanceTimersByTimeAsync(5_000);
    await written;
    expect(step.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(399);
    expect(step.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect(step.signal.aborted).toBe(true);
    step.done();
  });

  it("waits for a write still in flight", async () => {
    const stops = turnStops(undefined, { stepMs: 1_000 });
    stops.step();
    let settled = false;
    void stops.write(
      () =>
        new Promise((resolve) =>
          setTimeout(() => {
            settled = true;
            resolve(null);
          }, 2_000),
        ),
      () => true,
    );

    const waited = stops.settled();
    await vi.advanceTimersByTimeAsync(2_000);
    await waited;

    expect(settled).toBe(true);
  });
  it("refuses a write once its step ended or the turn's time for writes ran out, calling nothing", async () => {
    const writesUntil = new AbortController();
    const stops = turnStops(undefined, {
      stepMs: 1_000,
      writesUntil: writesUntil.signal,
    });
    const call = vi.fn(async () => "done");

    stops.step().done();
    await expect(stops.write(call, () => true)).rejects.toThrow(WriteRefused);
    stops.step();
    writesUntil.abort();
    await expect(stops.write(call, () => true)).rejects.toThrow(WriteRefused);

    expect(call).not.toHaveBeenCalled();
    expect(stops.wrote()).toBe(false);
  });

  it("cuts a turn that wrote short once its time for writes ran out, after the write still out settles", async () => {
    const writesUntil = new AbortController();
    const stops = turnStops(undefined, {
      stepMs: 60_000,
      writesUntil: writesUntil.signal,
    });
    const step = stops.step();
    const written = stops.write(
      () => new Promise((resolve) => setTimeout(resolve, 2_000)),
      () => true,
    );

    writesUntil.abort();
    expect(step.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    await written;

    expect(step.signal.aborted).toBe(true);
    expect(stops.step().signal.aborted).toBe(true);
  });

  it("doesn't cut a turn that never wrote when its time for writes runs out", () => {
    const writesUntil = new AbortController();
    const stops = turnStops(undefined, {
      stepMs: 60_000,
      writesUntil: writesUntil.signal,
    });
    const step = stops.step();

    writesUntil.abort();

    expect(step.signal.aborted).toBe(false);
  });

  it("waits for a write started while it was waiting", async () => {
    const stops = turnStops(undefined, { stepMs: 60_000 });
    stops.step();
    const order: string[] = [];
    void stops.write(
      () =>
        new Promise((resolve) =>
          setTimeout(() => {
            order.push("first");
            // A further call the model made while the first was out.
            void stops.write(
              () =>
                new Promise((done) =>
                  setTimeout(() => {
                    order.push("second");
                    done(null);
                  }, 1_000),
                ),
              () => true,
            );
            resolve(null);
          }, 1_000),
        ),
      () => true,
    );

    const waited = stops.settled().then(() => order.push("settled"));
    await vi.advanceTimersByTimeAsync(2_000);
    await waited;

    expect(order).toEqual(["first", "second", "settled"]);
  });
});
