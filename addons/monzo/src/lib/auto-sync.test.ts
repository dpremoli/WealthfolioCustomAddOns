import type { AddonContext } from "@wealthfolio/addon-sdk";
import { LEASE_MS, SyncBusyError } from "@wf-addons/kit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  KEY_AUTO_SYNC,
  KEY_AUTO_SYNC_ERROR,
  KEY_LAST_RUN,
  KEY_LAST_SYNC,
  KEY_RECHECKED_90_DAYS,
} from "../constants";
import { makeCtx } from "../test-utils";
import type { SyncResult } from "../types";
import { BUSY_MESSAGE, runExclusive } from "./busy";
import {
  CHECK_INTERVAL_MS,
  MIN_SYNC_GAP_MS,
  STARTUP_DELAY_MS,
  isDueForBackgroundSync,
  loadAutoSyncError,
  startAutoSync,
  type AutoSyncHandle,
} from "./auto-sync";
import { runSync, saveLastSyncView } from "./sync";

vi.mock("./sync", () => ({
  runSync: vi.fn(),
  saveLastSyncView: vi.fn(async () => {}),
}));

const NOW = new Date("2026-06-08T12:00:00.000Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const HOUR = 60 * 60 * 1000;

describe("isDueForBackgroundSync", () => {
  it("is never due before a first (manual) sync", () => {
    expect(isDueForBackgroundSync(null, null, NOW)).toBe(false);
    expect(isDueForBackgroundSync(undefined, ago(99 * HOUR), NOW)).toBe(false);
  });

  it("is due once the last run is at least the minimum gap old", () => {
    expect(isDueForBackgroundSync(ago(HOUR), ago(MIN_SYNC_GAP_MS - 1000), NOW)).toBe(false);
    expect(isDueForBackgroundSync(ago(HOUR), ago(MIN_SYNC_GAP_MS), NOW)).toBe(true);
  });

  it("falls back to the watermark when the last run was not recorded", () => {
    expect(isDueForBackgroundSync(ago(MIN_SYNC_GAP_MS + HOUR), null, NOW)).toBe(true);
    expect(isDueForBackgroundSync(ago(HOUR), null, NOW)).toBe(false);
  });

  it("ignores an unparseable timestamp", () => {
    expect(isDueForBackgroundSync("2026-01-01T00:00:00.000Z", "not-a-date", NOW)).toBe(false);
  });
});

describe("startAutoSync", () => {
  const runSyncMock = vi.mocked(runSync);
  const result: SyncResult = { imported: 1, skipped: 0, duplicates: 0, log: ["ok"] };
  let handle: AutoSyncHandle | undefined;

  function setup(
    opts: { lastSync?: string | null; lastRun?: string | null; autoSync?: boolean; rechecked?: boolean } = {},
  ) {
    const t = makeCtx();
    const set = (k: string, v: unknown) => t.storage.set(k, JSON.stringify(v));
    if (opts.lastSync !== null) set(KEY_LAST_SYNC, opts.lastSync ?? ago(MIN_SYNC_GAP_MS + HOUR));
    if (opts.lastRun !== null) set(KEY_LAST_RUN, opts.lastRun ?? ago(MIN_SYNC_GAP_MS + HOUR));
    if (opts.autoSync !== undefined) set(KEY_AUTO_SYNC, opts.autoSync);
    if (opts.rechecked !== false) set(KEY_RECHECKED_90_DAYS, true);
    const listeners: (() => void)[] = [];
    const api = t.ctx.api as unknown as Record<string, unknown>;
    api.events = {
      portfolio: { onUpdateComplete: vi.fn(async (cb: () => void) => (listeners.push(cb), () => {})) },
    };
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    api.logger = logger;
    return { ...t, set, listeners, logger };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    runSyncMock.mockReset();
    runSyncMock.mockImplementation(async (ctx, _progress, afterwards) => {
      // What the lock hands over: a copy of the ctx, not the ctx itself.
      await afterwards?.(result, Object.create(ctx) as AddonContext);
      return result;
    });
    vi.mocked(saveLastSyncView).mockClear();
  });

  afterEach(() => {
    handle?.stop();
    handle = undefined;
    vi.useRealTimers();
  });

  it("syncs shortly after the add-on loads when the last sync is old enough", async () => {
    const t = setup();
    handle = startAutoSync(t.ctx);
    await vi.advanceTimersByTimeAsync(STARTUP_DELAY_MS - 1);
    expect(runSyncMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(runSyncMock).toHaveBeenCalledTimes(1);
  });

  it("remembers the result for the dashboard", async () => {
    const t = setup();
    handle = startAutoSync(t.ctx);
    await vi.advanceTimersByTimeAsync(STARTUP_DELAY_MS);
    // Saved through the ctx the lock handed over (a copy of the outer one), not the outer one.
    const [saveCtx, view] = vi.mocked(saveLastSyncView).mock.calls[0]!;
    expect(saveCtx).not.toBe(t.ctx);
    expect(Object.getPrototypeOf(saveCtx)).toBe(t.ctx);
    expect(view).toEqual(expect.objectContaining({ result }));
  });

  it("does nothing after a recent sync, before a first sync, or when switched off", async () => {
    for (const opts of [
      { lastRun: ago(HOUR) },
      { lastSync: null, lastRun: null },
      { autoSync: false },
    ]) {
      const t = setup(opts);
      const h = startAutoSync(t.ctx);
      await vi.advanceTimersByTimeAsync(STARTUP_DELAY_MS);
      h.stop();
    }
    expect(runSyncMock).not.toHaveBeenCalled();
  });

  it("is on unless the setting says otherwise", async () => {
    const t = setup({ autoSync: true });
    handle = startAutoSync(t.ctx);
    await vi.advanceTimersByTimeAsync(STARTUP_DELAY_MS);
    expect(runSyncMock).toHaveBeenCalledTimes(1);
  });

  it("re-checks every hour while the app stays open", async () => {
    const t = setup({ lastRun: ago(HOUR) });
    handle = startAutoSync(t.ctx);
    await vi.advanceTimersByTimeAsync(STARTUP_DELAY_MS);
    expect(runSyncMock).not.toHaveBeenCalled();
    // The last run is 1h old; the gap is up at the 5h mark, found by the hourly check.
    await vi.advanceTimersByTimeAsync(MIN_SYNC_GAP_MS - 2 * HOUR);
    expect(runSyncMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(runSyncMock).toHaveBeenCalledTimes(1);
    expect(CHECK_INTERVAL_MS).toBe(HOUR);
  });

  it("waits out the gap after a failed attempt instead of retrying every hour", async () => {
    runSyncMock.mockRejectedValue(new Error("Monzo refused access"));
    const t = setup();
    handle = startAutoSync(t.ctx);
    await vi.advanceTimersByTimeAsync(STARTUP_DELAY_MS);
    expect(runSyncMock).toHaveBeenCalledTimes(1);
    expect(t.logger.error).toHaveBeenCalledWith(expect.stringContaining("Monzo refused access"));
    await vi.advanceTimersByTimeAsync(MIN_SYNC_GAP_MS - HOUR);
    expect(runSyncMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    expect(runSyncMock).toHaveBeenCalledTimes(2);
  });

  it("leaves a sync or import that is already running alone", async () => {
    const t = setup();
    let release!: () => void;
    const running = runExclusive(t.ctx, () => new Promise<void>((r) => (release = r)));
    handle = startAutoSync(t.ctx);
    await vi.advanceTimersByTimeAsync(STARTUP_DELAY_MS);
    expect(runSyncMock).not.toHaveBeenCalled();
    release();
    await running;
  });

  it("checks when Wealthfolio finishes refreshing the portfolio", async () => {
    const t = setup({ lastRun: ago(HOUR) });
    handle = startAutoSync(t.ctx);
    await vi.advanceTimersByTimeAsync(STARTUP_DELAY_MS);
    // The gap passes (the clock jumps, e.g. the laptop wakes up) before any hourly check fires.
    vi.setSystemTime(NOW.getTime() + MIN_SYNC_GAP_MS);
    t.listeners.forEach((cb) => cb());
    await vi.advanceTimersByTimeAsync(0);
    expect(runSyncMock).toHaveBeenCalledTimes(1);
  });

  it("does not overlap with itself", async () => {
    let release!: () => void;
    runSyncMock.mockImplementation(() => new Promise<SyncResult>((r) => (release = () => r(result))));
    const t = setup();
    handle = startAutoSync(t.ctx);
    await vi.advanceTimersByTimeAsync(STARTUP_DELAY_MS);
    t.listeners.forEach((cb) => cb());
    await vi.advanceTimersByTimeAsync(CHECK_INTERVAL_MS);
    expect(runSyncMock).toHaveBeenCalledTimes(1);
    release();
  });

  it("stops: no timers or listeners fire afterwards", async () => {
    const t = setup();
    handle = startAutoSync(t.ctx);
    handle.stop();
    t.listeners.forEach((cb) => cb());
    await vi.advanceTimersByTimeAsync(STARTUP_DELAY_MS + 3 * CHECK_INTERVAL_MS);
    expect(runSyncMock).not.toHaveBeenCalled();
  });

  it("does not treat a manual sync that grabbed the lock first as a failure", async () => {
    runSyncMock.mockRejectedValueOnce(new SyncBusyError(BUSY_MESSAGE));
    const t = setup();
    handle = startAutoSync(t.ctx);
    await vi.advanceTimersByTimeAsync(STARTUP_DELAY_MS);
    expect(runSyncMock).toHaveBeenCalledTimes(1);
    expect(t.logger.error).not.toHaveBeenCalled();
    expect(t.storage.has(KEY_AUTO_SYNC_ERROR)).toBe(false);
    // Not backed off for 6 hours: the next hourly check tries again.
    await vi.advanceTimersByTimeAsync(CHECK_INTERVAL_MS);
    expect(runSyncMock).toHaveBeenCalledTimes(2);
  });

  describe("when the lock refuses or stops the sync", () => {
    const AFTER_LEASE_MS = LEASE_MS + 5000;

    it("stores no error, logs no error and does not back off for a sync stopped by a takeover", async () => {
      runSyncMock.mockRejectedValueOnce(new SyncBusyError("Stopped partway: another tab or device took over."));
      const t = setup();
      handle = startAutoSync(t.ctx);
      await vi.advanceTimersByTimeAsync(STARTUP_DELAY_MS);
      expect(runSyncMock).toHaveBeenCalledTimes(1);
      expect(t.logger.error).not.toHaveBeenCalled();
      expect(t.storage.has(KEY_AUTO_SYNC_ERROR)).toBe(false);
      expect(t.logger.info).toHaveBeenCalledWith(expect.stringContaining("Stopped partway"));
      // No 6 h back-off, and no extra look either (no retryAfterMs): the next hourly check tries again.
      await vi.advanceTimersByTimeAsync(CHECK_INTERVAL_MS - STARTUP_DELAY_MS - 1);
      expect(runSyncMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(runSyncMock).toHaveBeenCalledTimes(2);
    });

    it("stores no error for a sync refused because another tab holds the claim, and looks again exactly once", async () => {
      runSyncMock.mockRejectedValue(new SyncBusyError("Already running in another tab.", LEASE_MS));
      const t = setup();
      handle = startAutoSync(t.ctx);
      await vi.advanceTimersByTimeAsync(STARTUP_DELAY_MS);
      expect(runSyncMock).toHaveBeenCalledTimes(1);
      expect(t.logger.error).not.toHaveBeenCalled();
      expect(t.storage.has(KEY_AUTO_SYNC_ERROR)).toBe(false);
      // Not before 3 min 5 s ...
      await vi.advanceTimersByTimeAsync(AFTER_LEASE_MS - 1);
      expect(runSyncMock).toHaveBeenCalledTimes(1);
      // ... then one look, which is refused again and schedules nothing more.
      await vi.advanceTimersByTimeAsync(1);
      expect(runSyncMock).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(CHECK_INTERVAL_MS - STARTUP_DELAY_MS - AFTER_LEASE_MS - 1);
      expect(runSyncMock).toHaveBeenCalledTimes(2);
      // The hourly check is a check of its own.
      await vi.advanceTimersByTimeAsync(1);
      expect(runSyncMock).toHaveBeenCalledTimes(3);
      expect(t.logger.error).not.toHaveBeenCalled();
      expect(t.storage.has(KEY_AUTO_SYNC_ERROR)).toBe(false);
    });

    it("syncs on the look again when the other tab has gone", async () => {
      runSyncMock.mockRejectedValueOnce(new SyncBusyError("Already running in another tab.", LEASE_MS));
      const t = setup();
      handle = startAutoSync(t.ctx);
      await vi.advanceTimersByTimeAsync(STARTUP_DELAY_MS);
      await vi.advanceTimersByTimeAsync(AFTER_LEASE_MS);
      expect(runSyncMock).toHaveBeenCalledTimes(2);
      expect(t.logger.info).toHaveBeenCalledWith(expect.stringContaining("1 imported"));
    });

    it("does not look again once stopped", async () => {
      runSyncMock.mockRejectedValue(new SyncBusyError("Already running in another tab.", LEASE_MS));
      const t = setup();
      handle = startAutoSync(t.ctx);
      await vi.advanceTimersByTimeAsync(STARTUP_DELAY_MS);
      handle.stop();
      await vi.advanceTimersByTimeAsync(CHECK_INTERVAL_MS);
      expect(runSyncMock).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("shows the too-slow text on the dashboard after three such refusals in a row, without a back-off", async () => {
      const slow = () =>
        new SyncBusyError("Not started: Wealthfolio answered too slowly. Try again in a minute.", undefined, "slow");
      runSyncMock.mockRejectedValue(slow());
      const t = setup();
      handle = startAutoSync(t.ctx);
      await vi.advanceTimersByTimeAsync(STARTUP_DELAY_MS);
      await vi.advanceTimersByTimeAsync(CHECK_INTERVAL_MS);
      expect(t.storage.has(KEY_AUTO_SYNC_ERROR), "two refusals: nothing shown yet").toBe(false);
      await vi.advanceTimersByTimeAsync(CHECK_INTERVAL_MS);
      expect(runSyncMock).toHaveBeenCalledTimes(3);
      expect(JSON.parse(t.storage.get(KEY_AUTO_SYNC_ERROR)!)).toMatchObject({
        message: "Wealthfolio answered too slowly.",
        slow: true,
      });
      // No 6 h back-off: the next hourly check goes on trying.
      await vi.advanceTimersByTimeAsync(CHECK_INTERVAL_MS);
      expect(runSyncMock).toHaveBeenCalledTimes(4);
    });

    it("does not let a too-slow text overwrite a real failure: a failure ends the streak", async () => {
      const slow = () => new SyncBusyError("Wealthfolio answered too slowly.", undefined, "slow");
      runSyncMock
        .mockRejectedValueOnce(slow())
        .mockRejectedValueOnce(slow())
        .mockRejectedValueOnce(new Error("Monzo refused access"))
        .mockRejectedValue(slow());
      const t = setup();
      handle = startAutoSync(t.ctx);
      await vi.advanceTimersByTimeAsync(STARTUP_DELAY_MS + 2 * CHECK_INTERVAL_MS);
      expect(JSON.parse(t.storage.get(KEY_AUTO_SYNC_ERROR)!).message).toBe("Monzo refused access");
      // The failure backs off for 6 h; the first slow refusal after it is the first of a new streak.
      await vi.advanceTimersByTimeAsync(MIN_SYNC_GAP_MS + CHECK_INTERVAL_MS);
      expect(runSyncMock.mock.calls.length).toBeGreaterThanOrEqual(4);
      expect(JSON.parse(t.storage.get(KEY_AUTO_SYNC_ERROR)!).message).toBe("Monzo refused access");
    });

    it("counts too-slow refusals again from zero after a sync that ran", async () => {
      const slow = () => new SyncBusyError("too slow", undefined, "slow");
      runSyncMock
        .mockRejectedValueOnce(slow())
        .mockRejectedValueOnce(slow())
        .mockResolvedValueOnce(result)
        .mockRejectedValue(slow());
      const t = setup();
      handle = startAutoSync(t.ctx);
      await vi.advanceTimersByTimeAsync(STARTUP_DELAY_MS + 2 * CHECK_INTERVAL_MS);
      expect(runSyncMock).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(2 * CHECK_INTERVAL_MS);
      expect(runSyncMock).toHaveBeenCalledTimes(5);
      expect(t.storage.has(KEY_AUTO_SYNC_ERROR), "only two in a row since the sync that ran").toBe(false);
    });

    it("still backs off after a real failure", async () => {
      runSyncMock.mockRejectedValueOnce(new Error("Monzo refused access"));
      const t = setup();
      handle = startAutoSync(t.ctx);
      await vi.advanceTimersByTimeAsync(STARTUP_DELAY_MS);
      expect(t.storage.has(KEY_AUTO_SYNC_ERROR)).toBe(true);
      await vi.advanceTimersByTimeAsync(AFTER_LEASE_MS);
      expect(runSyncMock).toHaveBeenCalledTimes(1);
    });
  });

  it("does not start a sync once the add-on has been stopped while it was checking", async () => {
    const t = setup();
    const realGet = t.ctx.api.storage.get.bind(t.ctx.api.storage);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    t.ctx.api.storage.get = async (k: string) => {
      await gate;
      return realGet(k);
    };
    handle = startAutoSync(t.ctx);
    await vi.advanceTimersByTimeAsync(STARTUP_DELAY_MS);
    handle.stop();
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(runSyncMock).not.toHaveBeenCalled();
  });

  it("leaves the one-off 90-day re-check to a manual sync", async () => {
    const t = setup({ rechecked: false });
    handle = startAutoSync(t.ctx);
    await vi.advanceTimersByTimeAsync(STARTUP_DELAY_MS);
    expect(runSyncMock).not.toHaveBeenCalled();
    t.set(KEY_RECHECKED_90_DAYS, true);
    await vi.advanceTimersByTimeAsync(CHECK_INTERVAL_MS);
    expect(runSyncMock).toHaveBeenCalledTimes(1);
  });

  it("records why a background sync failed, and clears it after one succeeds", async () => {
    runSyncMock.mockRejectedValueOnce(new Error("Monzo refused access"));
    const t = setup();
    handle = startAutoSync(t.ctx);
    await vi.advanceTimersByTimeAsync(STARTUP_DELAY_MS);
    expect(JSON.parse(t.storage.get(KEY_AUTO_SYNC_ERROR)!)).toEqual({
      at: new Date(NOW.getTime() + STARTUP_DELAY_MS).toISOString(),
      message: "Monzo refused access",
    });
    await vi.advanceTimersByTimeAsync(MIN_SYNC_GAP_MS + HOUR);
    expect(runSyncMock).toHaveBeenCalledTimes(2);
    expect(t.storage.has(KEY_AUTO_SYNC_ERROR)).toBe(false);
  });

  it("does not re-read storage on every portfolio refresh while nothing is due", async () => {
    const t = setup({ lastRun: ago(HOUR) });
    const get = vi.spyOn(t.ctx.api.storage, "get");
    handle = startAutoSync(t.ctx);
    await vi.advanceTimersByTimeAsync(STARTUP_DELAY_MS);
    const reads = get.mock.calls.length;
    for (let i = 0; i < 5; i++) t.listeners.forEach((cb) => cb());
    await vi.advanceTimersByTimeAsync(0);
    expect(get.mock.calls.length).toBe(reads);
  });
});

describe("loadAutoSyncError", () => {
  const withError = (at: string) => {
    const t = makeCtx();
    t.storage.set(KEY_AUTO_SYNC_ERROR, JSON.stringify({ at, message: "Monzo refused access" }));
    return t.ctx;
  };

  it("returns the failure while no later sync has succeeded", async () => {
    const ctx = withError(ago(HOUR));
    expect(await loadAutoSyncError(ctx, ago(2 * HOUR))).toEqual({ at: ago(HOUR), message: "Monzo refused access" });
    expect(await loadAutoSyncError(ctx, null)).toMatchObject({ message: "Monzo refused access" });
  });

  it("returns null once a later sync succeeded, or when nothing failed", async () => {
    expect(await loadAutoSyncError(withError(ago(2 * HOUR)), ago(HOUR))).toBeNull();
    expect(await loadAutoSyncError(makeCtx().ctx, null)).toBeNull();
  });
});
