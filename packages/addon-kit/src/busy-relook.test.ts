import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RELOOK, SLOW_LIMIT, createBusyRelook } from "./busy-relook";
import { SyncBusyError } from "./sync-lock";

const slow = () => new SyncBusyError("Not started: too slow.", undefined, "slow");
const elsewhere = () => new SyncBusyError("elsewhere", 180_000, "elsewhere");

function make(isStopped = () => false) {
  const log = vi.fn();
  const tick = vi.fn();
  const onSlow = vi.fn();
  return { log, tick, onSlow, relook: createBusyRelook({ log, tick, isStopped, onSlow }) };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("busy relook", () => {
  it("ignores an error that is not a SyncBusyError", () => {
    const { relook, log } = make();
    expect(relook.handle("startup", new Error("x"))).toBe(false);
    expect(log).not.toHaveBeenCalled();
  });

  it("logs a refusal and looks again once, 5 s after the lease would end", () => {
    const { relook, tick, log } = make();
    expect(relook.handle("startup", elsewhere())).toBe(true);
    expect(log).toHaveBeenCalledWith("[auto-sync] startup: elsewhere");
    relook.handle("hourly", elsewhere());
    vi.advanceTimersByTime(184_999);
    expect(tick).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(tick).toHaveBeenCalledTimes(1);
    expect(tick).toHaveBeenCalledWith(RELOOK);
  });

  it("never schedules a look from the look itself, nor once stopped, nor after cancel", () => {
    const a = make();
    a.relook.handle(RELOOK, elsewhere());
    const b = make(() => true);
    b.relook.handle("startup", elsewhere());
    const c = make();
    c.relook.handle("startup", elsewhere());
    c.relook.cancel();
    vi.advanceTimersByTime(600_000);
    expect(a.tick).not.toHaveBeenCalled();
    expect(b.tick).not.toHaveBeenCalled();
    expect(c.tick).not.toHaveBeenCalled();
  });

  it("tells onSlow from the third too-slow refusal in a row on", () => {
    const { relook, onSlow } = make();
    for (let i = 1; i < SLOW_LIMIT; i++) relook.handle("hourly", slow());
    expect(onSlow).not.toHaveBeenCalled();
    const third = slow();
    relook.handle("hourly", third);
    expect(onSlow).toHaveBeenCalledTimes(1);
    expect(onSlow).toHaveBeenCalledWith(third);
    relook.handle("hourly", slow());
    expect(onSlow).toHaveBeenCalledTimes(2);
  });

  it("starts the count again after any other outcome", () => {
    const { relook, onSlow } = make();
    relook.handle("a", slow());
    relook.handle("a", slow());
    relook.handle("a", elsewhere());
    relook.handle("a", slow());
    relook.handle("a", slow());
    relook.ok();
    relook.handle("a", slow());
    expect(onSlow).not.toHaveBeenCalled();
    relook.handle("a", slow());
    relook.handle("a", slow());
    expect(onSlow).toHaveBeenCalledTimes(1);
  });

  it("does not let a failing onSlow break the sync", async () => {
    const log = vi.fn();
    const onSlow = vi.fn(async () => {
      throw new Error("storage down");
    });
    const relook = createBusyRelook({ log, tick: vi.fn(), isStopped: () => false, onSlow });
    for (let i = 0; i < SLOW_LIMIT; i++) expect(relook.handle("a", slow())).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(onSlow).toHaveBeenCalled();
  });
});
