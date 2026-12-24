import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { SyncBusyError } from "@wf-addons/kit";
import { isDueForBackgroundSync, startAutoSync, type AutoSyncHandle } from "./auto-sync";
import { runSyncAll } from "../hooks/use-sync";
import { syncCashIsaFromBank } from "./cash-isa";

// Replace the real sync with a spy so the scheduler tests observe *which* connections
// it's asked to sync without performing any network work.
vi.mock("../hooks/use-sync", () => ({
  runSyncAll: vi.fn(async () => ({
    perAccount: [],
    totals: { imported: 0, duplicates: 0, unresolved: 0 },
  })),
}));

vi.mock("./cash-isa", () => ({ syncCashIsaFromBank: vi.fn(async () => null) }));

const STARTUP_DELAY_MS = 8000;

describe("isDueForBackgroundSync", () => {
  // Build dates from local components so the calendar-day comparison is timezone-stable.
  const now = new Date(2026, 5, 8, 9, 0, 0); // local 2026-06-08 09:00
  const iso = (d: Date) => d.toISOString();

  it("is not due when the account was never synced", () => {
    expect(isDueForBackgroundSync(null, now)).toBe(false);
    expect(isDueForBackgroundSync(undefined, now)).toBe(false);
  });

  it("is not due when already synced earlier the same day", () => {
    expect(isDueForBackgroundSync(iso(new Date(2026, 5, 8, 1, 0, 0)), now)).toBe(false);
  });

  it("is due when the last sync was a previous calendar day", () => {
    expect(isDueForBackgroundSync(iso(new Date(2026, 5, 7, 23, 30, 0)), now)).toBe(true);
  });

  it("ignores an unparseable timestamp", () => {
    expect(isDueForBackgroundSync("not-a-date", now)).toBe(false);
  });
});

describe("startAutoSync scheduler", () => {
  const runSyncAllMock = vi.mocked(runSyncAll);
  let handle: AutoSyncHandle | undefined;

  function makeCtx(opts: {
    autoSync?: boolean;
    connections: { id: string; needsCredentials?: boolean }[];
    lastSyncByConn: Record<string, string | null>;
    /** Awaited at the start of every storage read, to hold ticks at chosen points. */
    beforeGet?: (key: string) => Promise<void> | void;
  }) {
    const storage = new Map<string, string>([
      ["t212_settings", JSON.stringify({ env: "demo", autoSync: opts.autoSync })],
      [
        "t212_connections",
        JSON.stringify(opts.connections.map((c) => ({ ...c, name: c.id, accountId: `acc-${c.id}` }))),
      ],
    ]);
    for (const c of opts.connections) {
      storage.set(`t212_sync_${c.id}`, JSON.stringify({ lastSync: opts.lastSyncByConn[c.id] ?? null, importedRefs: [] }));
    }
    const kv = (m: Map<string, string>, hook = false) => ({
      get: async (k: string) => {
        if (hook) await opts.beforeGet?.(k);
        return m.get(k) ?? null;
      },
      set: async (k: string, v: string) => void m.set(k, v),
      delete: async (k: string) => void m.delete(k),
    });
    return {
      api: {
        storage: kv(storage, true),
        secrets: kv(new Map()), // empty keyring: nothing to migrate
        logger: { info: vi.fn(), error: vi.fn() },
        events: { portfolio: { onUpdateComplete: vi.fn(async () => () => {}) } },
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    runSyncAllMock.mockClear();
  });

  afterEach(() => {
    handle?.stop();
    handle = undefined;
    vi.useRealTimers();
  });

  it("syncs only the connections that are due (skips today's and never-synced)", async () => {
    const yesterday = new Date(2026, 5, 7, 12, 0, 0).toISOString();
    const today = new Date().toISOString();
    const ctx = makeCtx({
      connections: [{ id: "c1" }, { id: "c2" }, { id: "c3" }],
      lastSyncByConn: { c1: yesterday, c2: today, c3: null },
    });

    handle = startAutoSync(ctx);
    await vi.advanceTimersByTimeAsync(STARTUP_DELAY_MS);

    expect(runSyncAllMock).toHaveBeenCalledTimes(1);
    const ids = runSyncAllMock.mock.calls[0][1]?.onlyConnectionIds;
    expect([...(ids ?? [])]).toEqual(["c1"]);
  });

  it("adds the Cash ISA's side of bank transfers even with auto-sync off", async () => {
    vi.mocked(syncCashIsaFromBank).mockClear();
    handle = startAutoSync(makeCtx({ autoSync: false, connections: [], lastSyncByConn: {} }));
    await vi.advanceTimersByTimeAsync(STARTUP_DELAY_MS);
    expect(syncCashIsaFromBank).toHaveBeenCalledTimes(1);
    expect(runSyncAllMock).not.toHaveBeenCalled();
  });

  it("logs a payment that was linked with the account that received the money", async () => {
    vi.mocked(syncCashIsaFromBank).mockResolvedValueOnce({ created: 0, linked: 0, removed: 0, diverted: 1, cleaned: 0, unmatched: [], failed: [] });
    const ctx = makeCtx({ autoSync: false, connections: [], lastSyncByConn: {} });
    handle = startAutoSync(ctx);
    await vi.advanceTimersByTimeAsync(STARTUP_DELAY_MS);
    expect(ctx.api.logger.info).toHaveBeenCalledWith(expect.stringContaining("linked 1 bank transfer to a match in Invest or the Stocks ISA instead"));
  });

  it("logs a leftover Cash ISA row that was removed", async () => {
    vi.mocked(syncCashIsaFromBank).mockResolvedValueOnce({ created: 0, linked: 0, removed: 0, diverted: 0, cleaned: 1, unmatched: [], failed: [] });
    const ctx = makeCtx({ autoSync: false, connections: [], lastSyncByConn: {} });
    handle = startAutoSync(ctx);
    await vi.advanceTimersByTimeAsync(STARTUP_DELAY_MS);
    expect(ctx.api.logger.info).toHaveBeenCalledWith(expect.stringContaining("removed 1 leftover row"));
  });

  it("still syncs when the Cash ISA step fails", async () => {
    vi.mocked(syncCashIsaFromBank).mockRejectedValueOnce(new Error("locked"));
    const lastSyncByConn = { c1: new Date(2026, 5, 7, 12, 0, 0).toISOString() };
    handle = startAutoSync(makeCtx({ connections: [{ id: "c1" }], lastSyncByConn }));
    await vi.advanceTimersByTimeAsync(STARTUP_DELAY_MS);
    expect(runSyncAllMock).toHaveBeenCalledTimes(1);
  });

  it("does nothing when auto-sync is disabled", async () => {
    const ctx = makeCtx({
      autoSync: false,
      connections: [{ id: "c1" }],
      lastSyncByConn: { c1: new Date(2026, 5, 7, 12, 0, 0).toISOString() },
    });

    handle = startAutoSync(ctx);
    await vi.advanceTimersByTimeAsync(STARTUP_DELAY_MS);

    expect(runSyncAllMock).not.toHaveBeenCalled();
  });

  it("does nothing when no connection is due", async () => {
    const ctx = makeCtx({
      connections: [{ id: "c1" }],
      lastSyncByConn: { c1: new Date().toISOString() },
    });

    handle = startAutoSync(ctx);
    await vi.advanceTimersByTimeAsync(STARTUP_DELAY_MS);

    expect(runSyncAllMock).not.toHaveBeenCalled();
  });

  it("skips connections that still need credentials (legacy single key)", async () => {
    const yesterday = new Date(2026, 5, 7, 12, 0, 0).toISOString();
    const ctx = makeCtx({
      connections: [{ id: "c1", needsCredentials: true }, { id: "c2" }],
      lastSyncByConn: { c1: yesterday, c2: yesterday },
    });

    handle = startAutoSync(ctx);
    await vi.advanceTimersByTimeAsync(STARTUP_DELAY_MS);

    expect(runSyncAllMock).toHaveBeenCalledTimes(1);
    expect([...(runSyncAllMock.mock.calls[0][1]?.onlyConnectionIds ?? [])]).toEqual(["c2"]);
  });

  // Wealthfolio's portfolio-refresh event is one of the three triggers; the tests fire it by hand
  // so they decide exactly when ticks start.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const portfolioUpdate = (ctx: any) => () =>
    (ctx.api.events.portfolio.onUpdateComplete.mock.calls[0][0] as () => void)();

  const yesterday = () => new Date(2026, 5, 7, 12, 0, 0).toISOString();
  const settingsJson = (autoSync: boolean) => JSON.stringify({ env: "demo", autoSync });

  it("two triggers fired before the storage reads resolve start one sync", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const ctx = makeCtx({
      connections: [{ id: "c1" }],
      lastSyncByConn: { c1: yesterday() },
      beforeGet: () => gate,
    });

    handle = startAutoSync(ctx);
    const fire = portfolioUpdate(ctx);
    fire();
    fire();
    release();
    await vi.advanceTimersByTimeAsync(0);

    expect(runSyncAllMock).toHaveBeenCalledTimes(1);
  });

  it("a tick that returns early does not clear the guard of one that is syncing", async () => {
    // Tick B is held at its settings read (the second one) while tick A runs to the sync.
    let settingsReads = 0;
    let releaseB!: () => void;
    const gateB = new Promise<void>((r) => (releaseB = r));
    const ctx = makeCtx({
      connections: [{ id: "c1" }],
      lastSyncByConn: { c1: yesterday() },
      beforeGet: async (key) => {
        if (key === "t212_settings" && ++settingsReads === 2) await gateB;
      },
    });
    let finishSyncA!: () => void;
    runSyncAllMock.mockImplementationOnce(
      () =>
        new Promise((r) => {
          finishSyncA = () => r({ perAccount: [], totals: { imported: 0, duplicates: 0, unresolved: 0 } });
        }),
    );

    handle = startAutoSync(ctx);
    const fire = portfolioUpdate(ctx);
    fire(); // A
    fire(); // B
    await vi.advanceTimersByTimeAsync(0);
    expect(runSyncAllMock).toHaveBeenCalledTimes(1); // A is syncing

    // B now reads settings with auto-sync off and returns early with nothing due.
    await ctx.api.storage.set("t212_settings", settingsJson(false));
    releaseB();
    await vi.advanceTimersByTimeAsync(0);

    // The user turns it back on; tick C must still see A's sync in progress.
    await ctx.api.storage.set("t212_settings", settingsJson(true));
    fire(); // C
    await vi.advanceTimersByTimeAsync(0);
    expect(runSyncAllMock).toHaveBeenCalledTimes(1);

    // Once A is done, a later trigger works again (the account is still due: the mock saved nothing).
    finishSyncA();
    await vi.advanceTimersByTimeAsync(0);
    fire(); // D
    await vi.advanceTimersByTimeAsync(0);
    expect(runSyncAllMock).toHaveBeenCalledTimes(2);
  });

  it("a trigger after a tick that returned early (nothing to do) still syncs", async () => {
    const ctx = makeCtx({
      autoSync: false,
      connections: [{ id: "c1" }],
      lastSyncByConn: { c1: yesterday() },
    });

    handle = startAutoSync(ctx);
    const fire = portfolioUpdate(ctx);
    fire();
    await vi.advanceTimersByTimeAsync(0);
    expect(runSyncAllMock).not.toHaveBeenCalled();

    await ctx.api.storage.set("t212_settings", settingsJson(true));
    fire();
    await vi.advanceTimersByTimeAsync(0);
    expect(runSyncAllMock).toHaveBeenCalledTimes(1);
  });

  it("a trigger after a sync that threw still syncs, and the error is logged", async () => {
    const ctx = makeCtx({
      connections: [{ id: "c1" }],
      lastSyncByConn: { c1: yesterday() },
    });
    runSyncAllMock.mockRejectedValueOnce(new Error("boom"));

    handle = startAutoSync(ctx);
    const fire = portfolioUpdate(ctx);
    fire();
    await vi.advanceTimersByTimeAsync(0);
    expect(runSyncAllMock).toHaveBeenCalledTimes(1);
    expect(ctx.api.logger.error).toHaveBeenCalledWith(expect.stringContaining("boom"));

    fire();
    await vi.advanceTimersByTimeAsync(0);
    expect(runSyncAllMock).toHaveBeenCalledTimes(2);
  });
  describe("when the sync lock refuses a step", () => {
    const BUSY_MS = 3 * 60 * 1000;
    const busy = (retryAfterMs?: number) =>
      new SyncBusyError("A sync or import is already running in another tab.", retryAfterMs);
    const dueCtx = () =>
      makeCtx({ connections: [{ id: "c1" }], lastSyncByConn: { c1: new Date(2026, 5, 7, 12, 0, 0).toISOString() } });

    afterEach(() => {
      runSyncAllMock.mockReset();
      runSyncAllMock.mockResolvedValue({ perAccount: [], totals: { imported: 0, duplicates: 0, unresolved: 0 } });
      vi.mocked(syncCashIsaFromBank).mockReset();
      vi.mocked(syncCashIsaFromBank).mockResolvedValue(null);
    });

    it("logs the too-slow text as an error after three such refusals in a row, and counts again after a sync that ran", async () => {
      const slow = () =>
        new SyncBusyError("Not started: Wealthfolio answered too slowly. Try again in a minute.", undefined, "slow");
      const HOUR = 60 * 60 * 1000;
      runSyncAllMock
        .mockRejectedValueOnce(slow())
        .mockRejectedValueOnce(slow())
        .mockResolvedValueOnce({ perAccount: [], totals: { imported: 0, duplicates: 0, unresolved: 0 } })
        .mockRejectedValue(slow());
      const ctx = dueCtx();
      handle = startAutoSync(ctx);
      await vi.advanceTimersByTimeAsync(STARTUP_DELAY_MS + 2 * HOUR);
      expect(runSyncAllMock).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(2 * HOUR);
      expect(runSyncAllMock).toHaveBeenCalledTimes(5);
      expect(ctx.api.logger.error, "two in a row since the sync that ran").not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(HOUR);
      expect(runSyncAllMock).toHaveBeenCalledTimes(6);
      expect(ctx.api.logger.error).toHaveBeenCalledWith(expect.stringContaining("answered too slowly"));
    });

    it("is not an error, and looks again once after the other claim's lease, never a second time", async () => {
      runSyncAllMock.mockRejectedValue(busy(BUSY_MS));
      const ctx = dueCtx();
      handle = startAutoSync(ctx);
      await vi.advanceTimersByTimeAsync(STARTUP_DELAY_MS);
      expect(runSyncAllMock).toHaveBeenCalledTimes(1);
      expect(ctx.api.logger.error).not.toHaveBeenCalled();
      expect(ctx.api.logger.info).toHaveBeenCalledWith(expect.stringContaining("already running"));

      await vi.advanceTimersByTimeAsync(BUSY_MS + 5000 - 1);
      expect(runSyncAllMock, "not before the lease and 5 s").toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(runSyncAllMock, "the one look again").toHaveBeenCalledTimes(2);

      // Refused again: no third look is scheduled (the hourly check is far off).
      await vi.advanceTimersByTimeAsync(10 * BUSY_MS);
      expect(runSyncAllMock).toHaveBeenCalledTimes(2);
      expect(ctx.api.logger.error).not.toHaveBeenCalled();
    });

    it("is cancelled by stop", async () => {
      runSyncAllMock.mockRejectedValue(busy(BUSY_MS));
      handle = startAutoSync(dueCtx());
      await vi.advanceTimersByTimeAsync(STARTUP_DELAY_MS);
      expect(runSyncAllMock).toHaveBeenCalledTimes(1);
      handle.stop();
      await vi.advanceTimersByTimeAsync(2 * BUSY_MS);
      expect(runSyncAllMock).toHaveBeenCalledTimes(1);
    });

    it("does not look again after a refusal by this tab's own flag, or a stop (no retry time)", async () => {
      runSyncAllMock.mockRejectedValue(busy());
      const ctx = dueCtx();
      handle = startAutoSync(ctx);
      await vi.advanceTimersByTimeAsync(STARTUP_DELAY_MS + 10 * BUSY_MS);
      expect(runSyncAllMock).toHaveBeenCalledTimes(1);
      expect(ctx.api.logger.error).not.toHaveBeenCalled();
    });

    it("treats a refusal of the Cash ISA step the same way: info only, one look again", async () => {
      vi.mocked(syncCashIsaFromBank).mockRejectedValue(busy(BUSY_MS));
      const ctx = makeCtx({ connections: [], lastSyncByConn: {} });
      handle = startAutoSync(ctx);
      await vi.advanceTimersByTimeAsync(STARTUP_DELAY_MS);
      expect(syncCashIsaFromBank).toHaveBeenCalledTimes(1);
      expect(ctx.api.logger.error).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(BUSY_MS + 5000);
      expect(syncCashIsaFromBank).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(10 * BUSY_MS);
      expect(syncCashIsaFromBank).toHaveBeenCalledTimes(2);
      expect(ctx.api.logger.error).not.toHaveBeenCalled();
    });
  });
});
