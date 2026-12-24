import type { AddonContext } from "@wealthfolio/addon-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LEASE_MS,
  RENEW_MS,
  SYNC_BUSY_MESSAGE,
  SyncBusyError,
  actionRefusalText,
  createSyncLock,
} from "./sync-lock";

const KEY = "test_sync_claim";
const SETTLE = 2000;
const BUSY_RE = /\bsync\b.*\bis already running/i;

type Hook = (() => Promise<void> | void) | undefined;
interface Hooks {
  get?: Hook;
  set?: Hook;
  beforeSet?: Hook;
  delete?: Hook;
}

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}
function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

/** One shared storage value; each tab gets its own view with its own (gated) hooks. */
function makeStore(initial: string | null = null) {
  const state = { value: initial as string | null };
  const calls: string[] = [];
  function tab(name: string, hooks: Hooks = {}) {
    const api = {
      async get(key: string) {
        calls.push(`${name}:get`);
        expect(key).toBe(KEY);
        const seen = state.value;
        await hooks.get?.();
        return seen;
      },
      async set(key: string, v: string) {
        calls.push(`${name}:set`);
        expect(key).toBe(KEY);
        await hooks.beforeSet?.();
        state.value = v;
        await hooks.set?.();
      },
      async delete(key: string) {
        calls.push(`${name}:delete`);
        expect(key).toBe(KEY);
        state.value = null;
        await hooks.delete?.();
      },
    };
    return { hooks, ctx: { api: { storage: api } } as unknown as AddonContext };
  }
  return { state, calls, tab };
}

const claim = (owner: string, n = 1) => JSON.stringify({ owner, at: 1, n });
const ownerIn = (v: string | null) => (v ? (JSON.parse(v) as { owner: string }).owner : null);

async function tick(ms: number) {
  await vi.advanceTimersByTimeAsync(ms);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  delete (globalThis as { __wfSyncLockSettleMs?: number }).__wfSyncLockSettleMs;
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  (globalThis as { __wfSyncLockSettleMs?: number }).__wfSyncLockSettleMs = 0;
});

describe("sync lock", () => {
  it("waits the real 2000 ms settle before running a job", async () => {
    const store = makeStore();
    const lock = createSyncLock(KEY);
    const job = vi.fn(async () => "done");
    const p = lock.run(store.tab("a").ctx, job);
    await tick(SETTLE - 1);
    expect(job).not.toHaveBeenCalled();
    await tick(1);
    await expect(p).resolves.toBe("done");
    expect(job).toHaveBeenCalledTimes(1);
  });

  it("lets only one of two tabs that both read 'free' run", async () => {
    const store = makeStore();
    const ga = deferred();
    const gb = deferred();
    const a = store.tab("a", { get: () => ga.promise });
    const b = store.tab("b", { get: () => gb.promise });
    const hold = deferred();
    const job = vi.fn(() => hold.promise.then(() => "ran"));
    const pa = createSyncLock(KEY).run(a.ctx, job);
    const pb = createSyncLock(KEY).run(b.ctx, job);
    const ra = pa.then(
      () => "ok",
      (e: unknown) => e
    );
    const rb = pb.then(
      () => "ok",
      (e: unknown) => e
    );
    ga.resolve();
    gb.resolve();
    a.hooks.get = undefined;
    b.hooks.get = undefined;
    await tick(SETTLE);
    expect(job).toHaveBeenCalledTimes(1);
    hold.resolve();
    await tick(0);
    const results = await Promise.all([ra, rb]);
    expect(results.filter((r) => r === "ok")).toHaveLength(1);
    const refused = results.find((r) => r !== "ok") as SyncBusyError;
    expect(refused).toBeInstanceOf(SyncBusyError);
    expect(refused.retryAfterMs).toBe(LEASE_MS);
    expect(refused.message).toMatch(BUSY_RE);
  });

  it("lets only one of three tabs contending at once run", async () => {
    const store = makeStore();
    const gates = [deferred(), deferred(), deferred()];
    const tabs = gates.map((g, i) => store.tab(`t${i}`, { get: () => g.promise }));
    const hold = deferred();
    const job = vi.fn(() => hold.promise);
    const outcomes = tabs.map((t) =>
      createSyncLock(KEY)
        .run(t.ctx, job)
        .then(
          () => "ok" as const,
          (e: unknown) => e
        )
    );
    gates.forEach((g) => g.resolve());
    tabs.forEach((t) => (t.hooks.get = undefined));
    await tick(SETTLE);
    expect(job).toHaveBeenCalledTimes(1);
    hold.resolve();
    await tick(0);
    const results = await Promise.all(outcomes);
    expect(results.filter((r) => r === "ok")).toHaveLength(1);
    expect(results.filter((r) => r instanceof SyncBusyError)).toHaveLength(2);
    expect(store.state.value).toBeNull();
  });

  it("refuses a second run in the same tab before any storage call", async () => {
    const store = makeStore();
    const lock = createSyncLock(KEY);
    const hold = deferred();
    const first = lock.run(store.tab("a").ctx, () => hold.promise);
    await tick(SETTLE);
    const callsBefore = store.calls.length;
    const err = (await lock
      .run(store.tab("a").ctx, async () => 1)
      .catch((e: unknown) => e)) as SyncBusyError;
    expect(err).toBeInstanceOf(SyncBusyError);
    expect(err.message).toBe(SYNC_BUSY_MESSAGE);
    expect(err.message).toMatch(BUSY_RE);
    expect(err.retryAfterMs).toBeUndefined();
    expect(store.calls.length).toBe(callsBefore);
    hold.resolve();
    await first;
  });

  it("refuses a slow claim write and removes its own claim", async () => {
    const store = makeStore();
    const gate = deferred();
    const a = store.tab("a", { set: () => gate.promise });
    const job = vi.fn(async () => 1);
    const p = createSyncLock(KEY)
      .run(a.ctx, job)
      .catch((e: unknown) => e);
    await tick(SETTLE);
    gate.resolve();
    a.hooks.set = undefined;
    const err = (await p) as SyncBusyError;
    expect(err).toBeInstanceOf(SyncBusyError);
    expect(err.message).toBe(
      "Not started: Wealthfolio answered too slowly. Try again in a minute."
    );
    expect(err.reason).toBe("slow");
    expect(err.retryAfterMs).toBeUndefined();
    expect(job).not.toHaveBeenCalled();
    expect(store.state.value).toBeNull();
  });

  it("does not remove a claim that is no longer its own after a slow write", async () => {
    const store = makeStore();
    const gate = deferred();
    const a = store.tab("a", { set: () => gate.promise });
    const p = createSyncLock(KEY)
      .run(a.ctx, async () => 1)
      .catch((e: unknown) => e);
    await tick(SETTLE);
    store.state.value = claim("other");
    gate.resolve();
    await p;
    expect(store.state.value).toBe(claim("other"));
  });

  it("counts a clock stepping back during the claim write as slow", async () => {
    const store = makeStore();
    const gate = deferred();
    const a = store.tab("a", { set: () => gate.promise });
    const job = vi.fn(async () => 1);
    const p = createSyncLock(KEY)
      .run(a.ctx, job)
      .catch((e: unknown) => e);
    await tick(10);
    vi.setSystemTime(Date.now() - 60 * 60 * 1000);
    gate.resolve();
    a.hooks.set = undefined;
    const err = await p;
    expect(err).toBeInstanceOf(SyncBusyError);
    expect(job).not.toHaveBeenCalled();
    expect(store.state.value).toBeNull();
  });

  it("never takes a claim that is renewed for 30 minutes", async () => {
    const store = makeStore();
    const hold = deferred();
    const a = createSyncLock(KEY).run(store.tab("a").ctx, () => hold.promise);
    await tick(SETTLE);
    const other = createSyncLock(KEY);
    const b = store.tab("b");
    const job = vi.fn(async () => 1);
    const values = new Set<string | null>();
    for (let minute = 0; minute < 30; minute++) {
      await tick(RENEW_MS);
      values.add(store.state.value);
      if (minute % 3 === 0) {
        const err = await other.run(b.ctx, job).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(SyncBusyError);
      }
    }
    expect(job).not.toHaveBeenCalled();
    expect(values.size).toBeGreaterThan(20);
    hold.resolve();
    await a;
    expect(store.state.value).toBeNull();
  });

  it("takes a dead claim after 3 unchanged minutes on its own clock", async () => {
    const store = makeStore(claim("ghost"));
    const lock = createSyncLock(KEY);
    const b = store.tab("b");
    const job = vi.fn(async () => "taken");
    const first = (await lock.run(b.ctx, job).catch((e: unknown) => e)) as SyncBusyError;
    expect(first.retryAfterMs).toBe(LEASE_MS);
    await tick(LEASE_MS - 1);
    await expect(lock.run(b.ctx, job)).rejects.toBeInstanceOf(SyncBusyError);
    await tick(1);
    const p = lock.run(b.ctx, job);
    await tick(SETTLE);
    await expect(p).resolves.toBe("taken");
  });

  it("does not take a live claim because the wall clock jumped 10 minutes while the monotonic clock did not", async () => {
    const store = makeStore(claim("holder"));
    const lock = createSyncLock(KEY);
    const b = store.tab("b");
    const job = vi.fn(async () => "taken");
    await expect(lock.run(b.ctx, job)).rejects.toBeInstanceOf(SyncBusyError);
    await tick(60_000);
    // E.g. a laptop's clock is corrected: Date moves, performance.now() does not.
    const mono = performance.now();
    vi.setSystemTime(Date.now() + 10 * 60 * 1000);
    expect(performance.now()).toBe(mono);
    await expect(lock.run(b.ctx, job)).rejects.toBeInstanceOf(SyncBusyError);
    expect(job).not.toHaveBeenCalled();
    expect(store.state.value).toBe(claim("holder"));
    // It is taken only once 3 minutes have really passed since it was first seen.
    await tick(LEASE_MS - 60_000 - 1);
    await expect(lock.run(b.ctx, job)).rejects.toBeInstanceOf(SyncBusyError);
    await tick(1);
    const p = lock.run(b.ctx, job);
    await tick(SETTLE);
    await expect(p).resolves.toBe("taken");
  });

  it("restarts the dead-claim clock when the watched value changes", async () => {
    const store = makeStore(claim("ghost", 1));
    const lock = createSyncLock(KEY);
    const b = store.tab("b");
    await lock.run(b.ctx, async () => 1).catch(() => undefined);
    await tick(LEASE_MS - 1000);
    store.state.value = claim("ghost", 2);
    await lock.run(b.ctx, async () => 1).catch(() => undefined);
    await tick(LEASE_MS - 1000);
    await expect(lock.run(b.ctx, async () => 1)).rejects.toBeInstanceOf(SyncBusyError);
  });

  it("treats an empty value as free and an unparseable one as a watched claim", async () => {
    const empty = makeStore("");
    const p = createSyncLock(KEY).run(empty.tab("a").ctx, async () => "ok");
    await tick(SETTLE);
    await expect(p).resolves.toBe("ok");

    const junk = makeStore("not json");
    const lock = createSyncLock(KEY);
    const t = junk.tab("a");
    await expect(lock.run(t.ctx, async () => 1)).rejects.toBeInstanceOf(SyncBusyError);
    await tick(LEASE_MS);
    const q = lock.run(t.ctx, async () => "taken");
    await tick(SETTLE);
    await expect(q).resolves.toBe("taken");
  });

  it("renews the claim every minute and stops when it is not ours", async () => {
    const store = makeStore();
    const hold = deferred();
    const p = createSyncLock(KEY).run(store.tab("a").ctx, () => hold.promise);
    await tick(SETTLE);
    const owner = ownerIn(store.state.value);
    const v0 = store.state.value;
    await tick(RENEW_MS);
    expect(store.state.value).not.toBe(v0);
    expect(ownerIn(store.state.value)).toBe(owner);
    store.state.value = claim("thief");
    const sets = store.calls.filter((c) => c.endsWith(":set")).length;
    await tick(RENEW_MS * 5);
    expect(store.calls.filter((c) => c.endsWith(":set")).length).toBe(sets);
    expect(store.state.value).toBe(claim("thief"));
    hold.resolve();
    await expect(p).rejects.toThrow(/^Stopped partway/);
    expect(store.state.value).toBe(claim("thief"));
  });

  it("tries a renewal that threw again at the next interval", async () => {
    const store = makeStore();
    const hold = deferred();
    let failNext = true;
    const a = store.tab("a", {
      get: () => {
        if (failNext && store.calls.filter((c) => c === "a:get").length >= 3) {
          failNext = false;
          throw new Error("blip");
        }
      },
    });
    const p = createSyncLock(KEY).run(a.ctx, () => hold.promise);
    await tick(SETTLE);
    const v0 = store.state.value;
    await tick(RENEW_MS);
    expect(store.state.value).toBe(v0);
    await tick(RENEW_MS);
    expect(store.state.value).not.toBe(v0);
    hold.resolve();
    await p;
    expect(store.state.value).toBeNull();
  });

  it("marks a hung renewal lost after 3 minutes and writes nothing afterwards", async () => {
    const store = makeStore();
    const hold = deferred();
    const gate = deferred();
    const a = store.tab("a");
    const p = createSyncLock(KEY).run(a.ctx, () => hold.promise);
    await tick(SETTLE);
    const mine = store.state.value;
    a.hooks.get = () => gate.promise;
    await tick(LEASE_MS + RENEW_MS);
    a.hooks.get = undefined;
    const writes = () => store.calls.filter((c) => c === "a:set" || c === "a:delete").length;
    const before = writes();
    gate.resolve();
    await tick(RENEW_MS * 3);
    expect(writes()).toBe(before);
    expect(store.state.value).toBe(mine);
    hold.resolve();
    await expect(p).rejects.toBeInstanceOf(SyncBusyError);
    // Nothing was written while it ran on; only the final release (the claim is still ours).
    expect(writes()).toBe(before + 1);
    expect(store.state.value).toBeNull();
  });

  it("releases its claim only when it is still ours", async () => {
    const store = makeStore();
    const hold = deferred();
    const p = createSyncLock(KEY).run(store.tab("a").ctx, () => hold.promise);
    await tick(SETTLE);
    store.state.value = claim("other");
    hold.resolve();
    await p;
    expect(store.state.value).toBe(claim("other"));
    expect(store.calls).not.toContain("a:delete");
  });

  it("releases its claim after a normal run", async () => {
    const store = makeStore();
    const p = createSyncLock(KEY).run(store.tab("a").ctx, async () => 1);
    await tick(SETTLE);
    await p;
    expect(store.state.value).toBeNull();
  });

  it("does not fail the job when the release fails", async () => {
    const store = makeStore();
    const a = store.tab("a");
    const p = createSyncLock(KEY).run(a.ctx, async () => {
      a.hooks.delete = () => {
        throw new Error("storage down");
      };
      return "result";
    });
    await tick(SETTLE);
    await expect(p).resolves.toBe("result");
  });

  it("surfaces a failing storage read, and the next run can start", async () => {
    const store = makeStore();
    const lock = createSyncLock(KEY);
    const a = store.tab("a", {
      get: () => {
        throw new Error("read failed");
      },
    });
    await expect(lock.run(a.ctx, async () => 1)).rejects.toThrow("read failed");
    expect(lock.isBusy()).toBe(false);
    a.hooks.get = undefined;
    const p = lock.run(a.ctx, async () => "again");
    await tick(SETTLE);
    await expect(p).resolves.toBe("again");
  });

  it("can run the same lock again straight after a finished run", async () => {
    const store = makeStore();
    const lock = createSyncLock(KEY);
    const a = store.tab("a");
    const one = lock.run(a.ctx, async () => 1);
    await tick(SETTLE);
    await expect(one).resolves.toBe(1);
    const two = lock.run(a.ctx, async () => 2);
    await tick(SETTLE);
    await expect(two).resolves.toBe(2);
  });

  it("passes on the job's error unchanged and clears the flag", async () => {
    const store = makeStore();
    const lock = createSyncLock(KEY);
    const boom = new Error("boom");
    const p = lock.run(store.tab("a").ctx, async () => {
      throw boom;
    });
    const seen = p.catch((e: unknown) => e);
    await tick(SETTLE);
    expect(await seen).toBe(boom);
    expect(lock.isBusy()).toBe(false);
    expect(store.state.value).toBeNull();
  });

  it("takes the in-tab flag synchronously and notifies subscribers on both changes", async () => {
    const store = makeStore();
    const lock = createSyncLock(KEY);
    const states: boolean[] = [];
    const unsubscribe = lock.subscribe(() => states.push(lock.isBusy()));
    const p = lock.run(store.tab("a").ctx, async () => 1);
    expect(lock.isBusy()).toBe(true);
    expect(states).toEqual([true]);
    await tick(SETTLE);
    await p;
    expect(states).toEqual([true, false]);
    unsubscribe();
    const q = lock.run(store.tab("a").ctx, async () => 1);
    await tick(SETTLE);
    await q;
    expect(states).toEqual([true, false]);
  });

  it("clears the flag and notifies when the run is refused", async () => {
    const store = makeStore(claim("other"));
    const lock = createSyncLock(KEY);
    const states: boolean[] = [];
    lock.subscribe(() => states.push(lock.isBusy()));
    const err = (await lock
      .run(store.tab("a").ctx, async () => 1)
      .catch((e: unknown) => e)) as SyncBusyError;
    expect(err.message).toMatch(BUSY_RE);
    expect(states).toEqual([true, false]);
  });

  it("works where crypto.randomUUID is missing (plain http)", async () => {
    vi.stubGlobal("crypto", {});
    const store = makeStore();
    const p = createSyncLock(KEY).run(store.tab("a").ctx, async () => "ok");
    await tick(SETTLE);
    await expect(p).resolves.toBe("ok");
    vi.stubGlobal("crypto", undefined);
    const q = createSyncLock(KEY).run(store.tab("a").ctx, async () => "ok2");
    await tick(SETTLE);
    await expect(q).resolves.toBe("ok2");
  });

  it("reads the settle time from the global each time it needs it", async () => {
    (globalThis as { __wfSyncLockSettleMs?: number }).__wfSyncLockSettleMs = 0;
    const store = makeStore();
    const job = vi.fn(async () => "fast");
    await expect(createSyncLock(KEY).run(store.tab("a").ctx, job)).resolves.toBe("fast");
    delete (globalThis as { __wfSyncLockSettleMs?: number }).__wfSyncLockSettleMs;
    const p = createSyncLock(KEY).run(store.tab("a").ctx, job);
    await tick(SETTLE - 1);
    expect(job).toHaveBeenCalledTimes(1);
    await tick(1);
    await p;
    expect(job).toHaveBeenCalledTimes(2);
  });
});

function hostCtx(base: AddonContext) {
  const host = {
    import: vi.fn(async (_rows: unknown[]) => ({ ok: true })),
    saveMany: vi.fn(async (_req: unknown) => ({ ok: true })),
    create: vi.fn(async (_acc: unknown) => ({ id: "acc" })),
    linkTransfer: vi.fn(async (_a: string, _b: string) => []),
    unlinkTransfer: vi.fn(async (_a: string, _b: string) => []),
    secretsSet: vi.fn(async (_k: string, _v: string) => undefined),
    onDisable: vi.fn(),
  };
  const api = {
    storage: base.api.storage,
    activities: {
      import: host.import,
      saveMany: host.saveMany,
      linkTransfer: host.linkTransfer,
      unlinkTransfer: host.unlinkTransfer,
      getAll: async () => ["read"],
    },
    accounts: { create: host.create, getAll: async () => ["acc"] },
    secrets: { set: host.secretsSet },
  };
  const ctx = { api, onDisable: host.onDisable, marker: "kept" } as unknown as AddonContext;
  return { ctx, host };
}

type Locked = AddonContext & { marker?: string };

describe("sync lock guarded ctx", () => {
  const calls: Record<string, (c: AddonContext) => Promise<unknown>> = {
    "activities.import": (c) => c.api.activities.import([]),
    "activities.saveMany": (c) => c.api.activities.saveMany({} as never),
    "accounts.create": (c) => c.api.accounts.create({}),
    "storage.set": (c) => c.api.storage.set(KEY, "v"),
    "storage.delete": (c) => c.api.storage.delete(KEY),
    "activities.linkTransfer": (c) => c.api.activities.linkTransfer("a", "b"),
    "activities.unlinkTransfer": (c) => c.api.activities.unlinkTransfer("a", "b"),
  };

  it.each(["activities.import", "activities.saveMany", "accounts.create"])(
    "after a takeover, %s does not reach the host",
    async (name) => {
      const store = makeStore();
      const { ctx, host } = hostCtx(store.tab("a").ctx);
      const gate = deferred();
      let thrown: unknown;
      const p = createSyncLock(KEY).run(ctx, async (locked) => {
        await gate.promise;
        try {
          await calls[name]!(locked);
        } catch (e) {
          thrown = e; // swallowed on purpose
        }
        return "finished";
      });
      const outcome = p.catch((e: unknown) => e);
      await tick(SETTLE);
      store.state.value = claim("thief");
      const setsBefore = store.calls.filter((c) => c.endsWith(":set")).length;
      gate.resolve();
      const err = await outcome;
      expect(thrown).toBeInstanceOf(SyncBusyError);
      expect(err).toBeInstanceOf(SyncBusyError);
      expect((err as Error).message).toMatch(/^Stopped partway: another tab or device took over/);
      for (const f of [host.import, host.saveMany, host.create]) expect(f).not.toHaveBeenCalled();
      expect(store.calls.filter((c) => c.endsWith(":set")).length).toBe(setsBefore);
      expect(store.state.value).toBe(claim("thief"));
    }
  );

  it("refuses light calls once the loss is known, and ends rejected though the job swallows it", async () => {
    const store = makeStore();
    const { ctx, host } = hostCtx(store.tab("a").ctx);
    const gate = deferred();
    const thrown: unknown[] = [];
    const p = createSyncLock(KEY).run(ctx, async (locked) => {
      await gate.promise;
      for (const name of Object.keys(calls)) {
        try {
          await calls[name]!(locked);
        } catch (e) {
          thrown.push(e);
        }
      }
      return "finished";
    });
    const outcome = p.catch((e: unknown) => e);
    await tick(SETTLE);
    store.state.value = claim("thief");
    const setsBefore = store.calls.filter((c) => c.endsWith(":set")).length;
    gate.resolve();
    const err = await outcome;
    expect(thrown).toHaveLength(Object.keys(calls).length);
    expect(thrown.every((e) => e instanceof SyncBusyError)).toBe(true);
    expect(err).toBeInstanceOf(SyncBusyError);
    for (const f of [
      host.import,
      host.saveMany,
      host.create,
      host.linkTransfer,
      host.unlinkTransfer,
    ]) {
      expect(f).not.toHaveBeenCalled();
    }
    expect(store.calls.filter((c) => c.endsWith(":set")).length).toBe(setsBefore);
    expect(store.calls).not.toContain("a:delete");
  });

  it("rejects with the stopped error even when the job fails with something else", async () => {
    const store = makeStore();
    const { ctx } = hostCtx(store.tab("a").ctx);
    const p = createSyncLock(KEY).run(ctx, async (locked) => {
      store.state.value = claim("thief");
      await locked.api.activities.import([]).catch(() => undefined);
      throw new Error("other");
    });
    const seen = p.catch((e: unknown) => e);
    await tick(SETTLE);
    const err = (await seen) as Error;
    expect(err).toBeInstanceOf(SyncBusyError);
    expect(err.message).toMatch(/^Stopped partway/);
  });

  it("tries a claim read that failed again before the guarded write, and then writes", async () => {
    const store = makeStore();
    const t = store.tab("a");
    const { ctx, host } = hostCtx(t.ctx);
    const p = createSyncLock(KEY).run(ctx, async (locked) => {
      let failed = false;
      t.hooks.get = () => {
        if (failed) return;
        failed = true;
        throw new Error("Failed to fetch");
      };
      await locked.api.activities.import([]);
      return "done";
    });
    await tick(SETTLE);
    expect(host.import).not.toHaveBeenCalled();
    await tick(1000);
    await expect(p).resolves.toBe("done");
    expect(host.import).toHaveBeenCalledTimes(1);
  });

  it("waits 1, 2, 4, 8 and 15 s (before the first renewal) between tries of a failing claim read", async () => {
    const store = makeStore();
    const t = store.tab("a");
    const { ctx, host } = hostCtx(t.ctx);
    const gate = deferred();
    const p = createSyncLock(KEY).run(ctx, async (locked) => {
      await gate.promise;
      await locked.api.activities.import([]);
    });
    const seen = p.catch((e: unknown) => e);
    await tick(SETTLE);
    let reads = 0;
    t.hooks.get = () => {
      reads++;
      throw new Error("Failed to fetch");
    };
    gate.resolve();
    await tick(0);
    const at: number[] = [];
    for (const wait of [1, 2, 4, 8, 15]) {
      at.push(reads);
      await tick(wait * 1000 - 1);
      expect(reads).toBe(at.at(-1));
      await tick(1);
      expect(reads).toBe(at.at(-1)! + 1);
    }
    expect(host.import).not.toHaveBeenCalled();
    t.hooks.get = undefined;
    await tick(60_000);
    await seen;
  });

  it("marks the claim lost and throws the stopped error when the claim read keeps failing until the lease ends", async () => {
    const store = makeStore();
    const t = store.tab("a");
    const { ctx, host } = hostCtx(t.ctx);
    const thrown: unknown[] = [];
    const p = createSyncLock(KEY).run(ctx, async (locked) => {
      t.hooks.get = () => {
        throw new Error("Failed to fetch");
      };
      try {
        await locked.api.activities.import([]);
      } catch (e) {
        thrown.push(e);
      }
      // Once lost, every other guarded call is refused at once, without reading.
      await locked.api.storage.set(KEY, "x").catch((e: unknown) => thrown.push(e));
      return "finished";
    });
    const seen = p.catch((e: unknown) => e);
    await tick(SETTLE + LEASE_MS + 30_000);
    const err = (await seen) as SyncBusyError;
    expect(thrown).toHaveLength(2);
    for (const e of [...thrown, err]) {
      expect(e).toBeInstanceOf(SyncBusyError);
      expect((e as SyncBusyError).reason).toBe("lost");
      expect((e as Error).message).toMatch(/^Stopped partway/);
    }
    expect(host.import).not.toHaveBeenCalled();
  });

  it("renews after a long claim-read retry, before the import is let through", async () => {
    const store = makeStore();
    const t = store.tab("a");
    const { ctx, host } = hostCtx(t.ctx);
    const gate = deferred();
    const p = createSyncLock(KEY).run(ctx, async (locked) => {
      await gate.promise;
      await locked.api.activities.import([]);
      return "done";
    });
    await tick(SETTLE + 1000); // about 3 s: the holder's reads and writes start to fail
    const fail = () => {
      throw new Error("Failed to fetch");
    };
    t.hooks.get = fail;
    t.hooks.beforeSet = fail;
    gate.resolve();
    await tick(147_000); // 150 s: the retries went on, the lease is nearly 150 s old
    expect(host.import).not.toHaveBeenCalled();
    t.hooks.get = undefined;
    t.hooks.beforeSet = undefined;
    const setsBefore = store.calls.filter((c) => c === "a:set").length;
    await tick(4000); // the next retry reads at about 153 s
    await expect(p).resolves.toBe("done");
    expect(host.import).toHaveBeenCalledTimes(1);
    expect(
      store.calls.filter((c) => c === "a:set").length,
      "the claim was renewed before the import started"
    ).toBeGreaterThan(setsBefore);
  });

  it("waits for a renewal in flight before it releases, so a late write leaves no dead claim", async () => {
    const store = makeStore();
    const a = store.tab("a");
    const hold = deferred();
    const p = createSyncLock(KEY).run(a.ctx, () => hold.promise);
    await tick(SETTLE);
    const gate = deferred();
    a.hooks.set = () => gate.promise;
    await tick(RENEW_MS);
    hold.resolve();
    await tick(0);
    gate.resolve();
    await expect(p).resolves.toBeUndefined();
    expect(store.state.value).toBeNull();
  });

  it("waits at most 5 s for a renewal that hangs, then releases", async () => {
    const store = makeStore();
    const a = store.tab("a");
    const hold = deferred();
    const p = createSyncLock(KEY).run(a.ctx, () => hold.promise);
    await tick(SETTLE);
    a.hooks.set = () => new Promise<void>(() => {});
    await tick(RENEW_MS);
    hold.resolve();
    let done = false;
    void p.then(() => (done = true));
    await tick(4999);
    expect(done).toBe(false);
    await tick(1);
    expect(done).toBe(true);
    expect(store.calls).toContain("a:delete");
  });

  it("writes nothing when the holder's timers stopped for 4 minutes, even if nobody took over", async () => {
    const store = makeStore();
    const { ctx, host } = hostCtx(store.tab("a").ctx);
    const gate = deferred();
    const p = createSyncLock(KEY).run(ctx, async (locked) => {
      await gate.promise;
      await locked.api.activities.import([]);
    });
    const seen = p.catch((e: unknown) => e);
    await tick(SETTLE);
    // The page was frozen: the clock moves, no timer fires.
    vi.setSystemTime(Date.now() + 4 * 60 * 1000);
    const setsBefore = store.calls.filter((c) => c.endsWith(":set")).length;
    gate.resolve();
    expect(await seen).toBeInstanceOf(SyncBusyError);
    expect(host.import).not.toHaveBeenCalled();
    expect(store.calls.filter((c) => c.endsWith(":set")).length).toBe(setsBefore);
    // Nobody took over: our own dead claim must not refuse the next sync, so it is released.
    expect(store.state.value).toBeNull();
    expect(store.calls.filter((c) => c === "a:delete")).toHaveLength(1);
  });

  it("renews inline and finishes when the holder's timers stopped for 160 s", async () => {
    const store = makeStore();
    const { ctx, host } = hostCtx(store.tab("a").ctx);
    const gate = deferred();
    const p = createSyncLock(KEY).run(ctx, async (locked) => {
      await gate.promise;
      await locked.api.activities.import([]);
      return "done";
    });
    const seen = p.catch((e: unknown) => e);
    await tick(SETTLE);
    const first = store.state.value;
    vi.setSystemTime(Date.now() + 160 * 1000);
    gate.resolve();
    expect(await seen).toBe("done");
    expect(host.import).toHaveBeenCalledTimes(1);
    expect(store.calls.filter((c) => c.endsWith(":set")).length).toBe(2);
    expect(first).not.toBeNull();
    expect(store.state.value).toBeNull();
  });

  it("shares one inline renewal between concurrent guarded calls", async () => {
    const store = makeStore();
    const { ctx, host } = hostCtx(store.tab("a").ctx);
    const gate = deferred();
    const p = createSyncLock(KEY).run(ctx, async (locked) => {
      await gate.promise;
      await Promise.all([locked.api.activities.import([]), locked.api.accounts.create({})]);
      return "done";
    });
    const seen = p.catch((e: unknown) => e);
    await tick(SETTLE);
    vi.setSystemTime(Date.now() + 160 * 1000);
    gate.resolve();
    expect(await seen).toBe("done");
    expect(store.calls.filter((c) => c.endsWith(":set")).length).toBe(2);
    expect(host.import).toHaveBeenCalledTimes(1);
    expect(host.create).toHaveBeenCalledTimes(1);
  });

  it("treats a renewal acknowledged after the lease ran out as lost", async () => {
    const store = makeStore();
    const t = store.tab("a");
    const { ctx, host } = hostCtx(t.ctx);
    const gate = deferred();
    const p = createSyncLock(KEY).run(ctx, async (locked) => {
      await gate.promise;
      await locked.api.activities.import([]).catch(() => undefined);
    });
    const seen = p.catch((e: unknown) => e);
    await tick(SETTLE);
    const slow = deferred();
    t.hooks.set = () => slow.promise;
    await tick(RENEW_MS); // renewal starts, its write is acknowledged late
    await tick(LEASE_MS);
    slow.resolve();
    t.hooks.set = undefined;
    gate.resolve();
    expect(await seen).toBeInstanceOf(SyncBusyError);
    expect(host.import).not.toHaveBeenCalled();
  });

  it("still lets secrets.set through after a loss, and keeps other ctx members", async () => {
    const store = makeStore();
    const { ctx, host } = hostCtx(store.tab("a").ctx);
    const gate = deferred();
    const p = createSyncLock(KEY).run(ctx, async (locked) => {
      await gate.promise;
      await locked.api.activities.import([]).catch(() => undefined);
      await locked.api.secrets.set("token", "t");
      expect((locked as Locked).marker).toBe("kept");
      locked.onDisable(() => undefined);
      expect(await locked.api.activities.getAll()).toEqual(["read"]);
      expect(await locked.api.accounts.getAll()).toEqual(["acc"]);
    });
    const seen = p.catch((e: unknown) => e);
    await tick(SETTLE);
    store.state.value = claim("thief");
    gate.resolve();
    expect(await seen).toBeInstanceOf(SyncBusyError);
    expect(host.secretsSet).toHaveBeenCalledWith("token", "t");
    expect(host.onDisable).toHaveBeenCalledTimes(1);
  });

  it("works on a callable Proxy ctx.api that answers any key", async () => {
    const store = makeStore();
    const { ctx: plain, host } = hostCtx(store.tab("a").ctx);
    const real = plain.api as unknown as Record<string, unknown>;
    const api = new Proxy(function () {}, {
      get: (_t, key: string) => real[key] ?? (() => `any:${key}`),
      apply: () => undefined,
    });
    const ctx = { api, onDisable: host.onDisable } as unknown as AddonContext;
    const p = createSyncLock(KEY).run(ctx, async (locked) => {
      await locked.api.activities.import([]);
      await locked.api.accounts.create({});
      await locked.api.storage.set(KEY, "y");
      const other = (locked.api as unknown as Record<string, () => string>).somethingElse!;
      expect(other()).toBe("any:somethingElse");
      return "ok";
    });
    await tick(SETTLE);
    await expect(p).resolves.toBe("ok");
    expect(host.import).toHaveBeenCalledTimes(1);
    expect(host.create).toHaveBeenCalledTimes(1);
  });

  it("never lets a takeover happen while a guarded import is allowed to start", async () => {
    const store = makeStore();
    const a = store.tab("a");
    const { ctx, host } = hostCtx(a.ctx);
    const gate = deferred();
    let locked!: AddonContext;
    const holder = createSyncLock(KEY).run(ctx, async (l) => {
      locked = l;
      await gate.promise;
    });
    const holderSeen = holder.catch((e: unknown) => e);
    await tick(SETTLE);
    // The holder can still read but its writes no longer land, so the claim never changes.
    a.hooks.beforeSet = () => {
      throw new Error("writes fail");
    };
    const taker = createSyncLock(KEY);
    const b = store.tab("b");
    const takerJob = vi.fn(async () => "taken");
    let takerStartedAt: number | null = null;
    const t0 = Date.now();
    let lastAllowedAge = -1;
    const takerSeen: Promise<unknown>[] = [];
    for (let age = 0; age <= LEASE_MS + 60_000; age += 10_000) {
      const importsBefore = host.import.mock.calls.length;
      await locked.api.activities.import([]).catch(() => undefined);
      if (host.import.mock.calls.length > importsBefore) lastAllowedAge = Date.now() - t0;
      if (takerStartedAt === null) {
        takerSeen.push(
          taker
            .run(b.ctx, async () => {
              takerStartedAt ??= Date.now() - t0;
              return takerJob();
            })
            .catch((e: unknown) => e)
        );
      }
      await tick(10_000);
    }
    await Promise.all(takerSeen);
    expect(takerStartedAt).not.toBeNull();
    expect(takerJob).toHaveBeenCalledTimes(1);
    expect(lastAllowedAge).toBeGreaterThanOrEqual(0);
    expect(lastAllowedAge).toBeLessThan(LEASE_MS);
    expect(lastAllowedAge).toBeLessThan(takerStartedAt!);
    gate.resolve();
    expect(await holderSeen).toBeInstanceOf(SyncBusyError);
  });
});

describe("actionRefusalText", () => {
  it("says what a refusal says, and for a stop partway that the button finishes it", () => {
    const refused = new SyncBusyError("A sync or import is already running in another tab.", 1, "elsewhere");
    expect(actionRefusalText(refused, "Remove")).toBe(refused.message);
    const lost = new SyncBusyError("Stopped partway: another tab took over.", undefined, "lost");
    expect(actionRefusalText(lost, "Remove")).toBe("Stopped partway. Press Remove again to finish.");
  });
});
