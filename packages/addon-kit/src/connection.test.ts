import type { AddonContext } from "@wealthfolio/addon-sdk";
import { describe, expect, it, vi } from "vitest";
import { isConnectionLost, withRetries } from "./connection";
import { FakeWealthfolio } from "./testing/fake-host";

const DROPPED = [
  "Failed to fetch",
  "Load failed",
  "NetworkError when attempting to fetch resource.",
  "The network connection was lost.",
  "Network connection was lost.",
  "The Internet connection appears to be offline.",
  "network error",
];
const TIMED_OUT = ["signal timed out", "The operation timed out.", "The operation was aborted.", "The user aborted a request."];

const withCode = (message: string, code = "SERVER_ERROR") => Object.assign(new Error(message), { code });

describe("isConnectionLost", () => {
  it("recognises each message a browser gives for a dropped or timed out request", () => {
    for (const m of [...DROPPED, ...TIMED_OUT]) {
      expect(isConnectionLost(new Error(m)), m).toBe(true);
      expect(isConnectionLost(new Error(`  ${m.toUpperCase()}\n`)), m).toBe(true);
    }
  });

  it("does not take an error the server answered, or a longer text, for a lost connection", () => {
    expect(isConnectionLost(withCode("Failed to fetch"))).toBe(false);
    expect(isConnectionLost(withCode("signal timed out"))).toBe(false);
    expect(isConnectionLost(new Error("Failed to fetch historical rates: x"))).toBe(false);
    expect(isConnectionLost(new Error("The operation could not be completed."))).toBe(false);
    expect(isConnectionLost(new Error("Invalid storage key"))).toBe(false);
    expect(isConnectionLost(undefined)).toBe(false);
    expect(isConnectionLost({})).toBe(false);
  });
});

/** A fake clock that `sleep` advances by `real(ms)` (the wait as it really takes) and records. */
function clockRig(real: (ms: number) => number = (ms) => ms) {
  const clock = { t: 1_000_000 };
  const sleeps: number[] = [];
  const sleep = async (ms: number) => {
    sleeps.push(ms);
    clock.t += real(ms);
  };
  return { clock, sleeps, opts: { sleep, now: () => clock.t } };
}

type Fn = (...args: unknown[]) => unknown;
const ctxOf = (api: Record<string, Record<string, Fn>>) => ({ api }) as unknown as AddonContext;
const lost = () => new Error("Failed to fetch");

/** A function that fails `fails` times with `err`, then returns `value`. */
const flaky = (fails: number, value: unknown = "ok", err: () => Error = lost) => {
  const fn = vi.fn(async (..._args: unknown[]) => {
    if (fn.mock.calls.length <= fails) throw err();
    return value;
  });
  return fn;
};

describe("withRetries", () => {
  it("repeats a read after a lost connection, with the same arguments, waiting 1 s then 2 s", async () => {
    const getAll = flaky(2, ["a"]);
    const { sleeps, opts } = clockRig();
    const ctx = withRetries(ctxOf({ activities: { getAll } }), opts);
    await expect(ctx.api.activities.getAll("acc-1")).resolves.toEqual(["a"]);
    expect(getAll.mock.calls).toEqual([["acc-1"], ["acc-1"], ["acc-1"]]);
    expect(sleeps).toEqual([1_000, 2_000]);
  });

  it("repeats every read and same-value write in the list", async () => {
    const reads: [string, string][] = [
      ["accounts", "getAll"],
      ["activities", "getAll"],
      ["activities", "checkImport"],
      ["activities", "getTransferPair"],
      ["exchangeRates", "getAll"],
      ["market", "searchTicker"],
      ["portfolio", "getHoldings"],
      ["spending", "getCategories"],
      ["spending", "getRules"],
      ["storage", "get"],
      ["storage", "set"],
      ["storage", "delete"],
      ["snapshots", "save"],
    ];
    for (const [group, name] of reads) {
      const fn = flaky(1);
      const { opts } = clockRig();
      const ctx = withRetries(ctxOf({ [group]: { [name]: fn } }), opts);
      await expect((ctx.api as never as Record<string, Record<string, Fn>>)[group]![name]!("x")).resolves.toBe("ok");
      expect(fn, `${group}.${name}`).toHaveBeenCalledTimes(2);
    }
  });

  it("does not repeat an answer the server gave, or a longer text that starts like a lost connection", async () => {
    for (const err of [
      () => withCode("Failed to fetch"),
      () => new Error("Failed to fetch historical rates: x"),
      () => new Error("The operation could not be completed."),
    ]) {
      const getAll = flaky(5, "ok", err);
      const { sleeps, opts } = clockRig();
      const ctx = withRetries(ctxOf({ activities: { getAll } }), opts);
      await expect(ctx.api.activities.getAll()).rejects.toThrow();
      expect(getAll).toHaveBeenCalledTimes(1);
      expect(sleeps).toEqual([]);
    }
  });

  it("never repeats a call that may have stored something, or a request the broker repeats itself", async () => {
    const never: [string, string][] = [
      ["activities", "import"],
      ["activities", "saveMany"],
      ["activities", "linkTransfer"],
      ["activities", "unlinkTransfer"],
      ["accounts", "create"],
      ["spending", "saveRule"],
      ["spending", "rerunRules"],
      ["network", "request"],
    ];
    for (const [group, name] of never) {
      const fn = flaky(1);
      const { sleeps, opts } = clockRig();
      const ctx = withRetries(ctxOf({ [group]: { [name]: fn } }), opts);
      await expect((ctx.api as never as Record<string, Record<string, Fn>>)[group]![name]!()).rejects.toThrow("Failed to fetch");
      expect(fn, `${group}.${name}`).toHaveBeenCalledTimes(1);
      expect(sleeps).toEqual([]);
    }
  });

  it("gives up on a read after 90 s of waiting, leaves 30 s for a write, and then fails at once", async () => {
    const down = vi.fn(async () => {
      throw lost();
    });
    const set = vi.fn(async () => {
      throw lost();
    });
    const { sleeps, opts } = clockRig();
    const ctx = withRetries(ctxOf({ activities: { getAll: down }, storage: { set, get: down } }), opts);

    await expect(ctx.api.activities.getAll()).rejects.toThrow("Failed to fetch");
    expect(sleeps).toEqual([1_000, 2_000, 4_000, 8_000, 15_000, 15_000, 15_000, 15_000, 15_000]); // 90 s, no more
    expect(down).toHaveBeenCalledTimes(10);

    sleeps.length = 0;
    await expect(ctx.api.storage.set("k", "v")).rejects.toThrow("Failed to fetch");
    expect(sleeps).toEqual([1_000, 2_000, 4_000, 8_000, 15_000]); // the 30 s that were left, cut to fit

    sleeps.length = 0;
    await expect(ctx.api.storage.get("k")).rejects.toThrow("Failed to fetch");
    expect(sleeps).toEqual([]); // 120 s spent
  });

  it("charges a wait for its real length, up to 60 s", async () => {
    const down = vi.fn(async () => {
      throw lost();
    });
    // A background tab stretches every wait to a minute.
    const { sleeps, opts } = clockRig(() => 60_000);
    const ctx = withRetries(ctxOf({ activities: { getAll: down } }), opts);
    await expect(ctx.api.activities.getAll()).rejects.toThrow();
    expect(sleeps).toEqual([1_000, 2_000]); // 60 s + 60 s charged: more than 90 s
    expect(down).toHaveBeenCalledTimes(3);
  });

  it("charges a wait at most 60 s when the tab was suspended for longer", async () => {
    const down = vi.fn(async () => {
      throw lost();
    });
    const { sleeps, opts } = clockRig((ms) => (ms === 1_000 ? 10 * 60_000 : ms));
    const ctx = withRetries(ctxOf({ activities: { getAll: down } }), opts);
    await expect(ctx.api.activities.getAll()).rejects.toThrow();
    // 60 s charged for the first wait, so 30 s are left for the rest: 2 + 4 + 8 + 15 = 29 s, then 1 s.
    expect(sleeps).toEqual([1_000, 2_000, 4_000, 8_000, 15_000, 1_000]);
  });

  it("waits once for 32 reads that drop together, and charges it once", async () => {
    let drops = 0;
    const gets = vi.fn(async (_key: unknown) => {
      if (drops++ < 32) throw lost();
      return "v";
    });
    const { sleeps, opts } = clockRig();
    const ctx = withRetries(ctxOf({ storage: { get: gets }, activities: { getAll: vi.fn(async () => { throw lost(); }) } }), opts);
    const keys = Array.from({ length: 32 }, (_, i) => `k${i}`);
    await expect(Promise.all(keys.map((k) => ctx.api.storage.get(k)))).resolves.toHaveLength(32);
    expect(sleeps).toEqual([1_000]);

    // Only 1 s of the 90 was used.
    sleeps.length = 0;
    await expect(ctx.api.activities.getAll()).rejects.toThrow();
    expect(sleeps.reduce((a, b) => a + b, 0)).toBe(89_000);
  });

  it("repeats a call that timed out once, then throws", async () => {
    const getAll = flaky(5, "ok", () => new Error("signal timed out"));
    const { sleeps, opts } = clockRig();
    const ctx = withRetries(ctxOf({ activities: { getAll } }), opts);
    await expect(ctx.api.activities.getAll()).rejects.toThrow("signal timed out");
    expect(getAll).toHaveBeenCalledTimes(2);
    expect(sleeps).toEqual([1_000]);
  });

  it("starts the budget again when a drop comes more than 5 minutes after the last wait", async () => {
    const { clock, sleeps, opts } = clockRig();
    let readUp = false;
    let readDrops = 0;
    const getAll = vi.fn(async () => {
      if (!readUp || readDrops++ < 1) throw lost();
      return "rows";
    });
    const set = vi.fn(async () => {
      throw lost();
    });
    const ctx = withRetries(ctxOf({ activities: { getAll }, storage: { set } }), opts);
    await expect(ctx.api.activities.getAll()).rejects.toThrow(); // 90 s used up
    await expect(ctx.api.storage.set("k", "v")).rejects.toThrow(); // and the 30 s kept for storage
    sleeps.length = 0;

    clock.t += 4 * 60_000;
    await expect(ctx.api.activities.getAll()).rejects.toThrow();
    expect(sleeps).toEqual([]); // still within the 5 minutes: no refill, a read fails at once

    clock.t += 2 * 60_000; // 6 minutes after the last wait
    readUp = true; // the connection is back, apart from one more drop
    await expect(ctx.api.activities.getAll()).resolves.toBe("rows");
    expect(sleeps).toEqual([1_000]);
  });

  it("does not start the budget again on a call's later failures, however long its attempts take", async () => {
    const { clock, sleeps, opts } = clockRig();
    let calls = 0;
    const getAll = vi.fn(async () => {
      clock.t += 6 * 60_000; // every attempt takes longer than the refill gap
      if (++calls > 60) throw new Error("gave up in the test");
      throw lost();
    });
    const ctx = withRetries(ctxOf({ activities: { getAll } }), opts);
    await expect(ctx.api.activities.getAll()).rejects.toThrow("Failed to fetch");
    expect(calls).toBeLessThanOrEqual(11);
    expect(sleeps.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(90_000);
  });

  it("does not hand budget back when the clock was set back during a wait", async () => {
    const { sleeps, opts } = clockRig(() => -10 * 60_000);
    let calls = 0;
    const getAll = vi.fn(async () => {
      if (++calls > 60) throw new Error("gave up in the test");
      throw lost();
    });
    const ctx = withRetries(ctxOf({ activities: { getAll } }), opts);
    await expect(ctx.api.activities.getAll()).rejects.toThrow("Failed to fetch");
    expect(sleeps.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(90_000);
  });

  describe("shared waits", () => {
    /** A sleep the test ends by hand. */
    function manual() {
      const clock = { t: 5_000_000 };
      const pending: { ms: number; end: () => void }[] = [];
      const sleep = (ms: number) => new Promise<void>((resolve) => pending.push({ ms, end: () => { clock.t += ms; resolve(); } }));
      return { clock, pending, opts: { sleep, now: () => clock.t } };
    }
    const tick = () => new Promise((r) => setTimeout(r, 0));

    it("lets a call that drops 0.9 s into a wait join it: no wait of its own, no charge, one step further", async () => {
      const { clock, pending, opts } = manual();
      let aCalls = 0;
      let rejectB: (e: Error) => void = () => {};
      let bCalls = 0;
      const calls: string[] = [];
      const get = vi.fn(async (key: unknown) => {
        calls.push(String(key));
        if (key === "a") {
          if (aCalls++ === 0) throw lost();
          return "a";
        }
        if (bCalls++ === 0) return new Promise((_, reject) => (rejectB = reject));
        if (bCalls === 2) throw lost(); // drops again after the shared wait
        return "b";
      });
      const ctx = withRetries(ctxOf({ storage: { get } }), opts);

      const a = ctx.api.storage.get("a");
      const b = ctx.api.storage.get("b");
      await tick();
      expect(pending.map((p) => p.ms)).toEqual([1_000]);

      clock.t += 900;
      rejectB(lost());
      await tick();
      expect(pending.map((p) => p.ms)).toEqual([1_000]); // B joined: no second wait

      pending[0]!.end();
      await expect(a).resolves.toBe("a");
      await tick();
      // B was retried, dropped again and, with its step one further, waits 2 s of its own.
      expect(pending.map((p) => p.ms)).toEqual([1_000, 2_000]);
      pending[1]!.end();
      await expect(b).resolves.toBe("b");
      expect(calls).toEqual(["a", "b", "a", "b", "b"]);
    });

    it("starts a new wait, at its own step, for a call that drops just after a wait ended", async () => {
      const { clock, pending, opts } = manual();
      const a = flaky(1, "a");
      const c = flaky(1, "c");
      const ctx = withRetries(ctxOf({ storage: { get: a, set: c } }), opts);

      const first = ctx.api.storage.get("x");
      await tick();
      pending[0]!.end();
      await expect(first).resolves.toBe("a");

      clock.t += 1;
      const second = ctx.api.storage.set("y", "v");
      await tick();
      expect(pending.map((p) => p.ms)).toEqual([1_000, 1_000]);
      pending[1]!.end();
      await expect(second).resolves.toBe("c");
    });
  });

  describe("on the sandbox's api object", () => {
    /** A copy of the sandbox's `createApiProxy`: callable, only `get` and `apply`, no `has` or `ownKeys`. */
    function createApiProxy(call: (path: string[], args: unknown[]) => unknown, path: string[] = []): any {
      return new Proxy(function () {}, {
        get(_target, prop) {
          if (prop === "then" || typeof prop === "symbol") return undefined;
          return createApiProxy(call, [...path, prop]);
        },
        apply(_target, _this, args) {
          return call(path, args);
        },
      });
    }

    it("repeats a read, and leaves a write and an untouched group on their own paths", async () => {
      const seen: [string, unknown[]][] = [];
      let dropped = false;
      const api = createApiProxy((path, args) => {
        seen.push([path.join("."), args]);
        if (path.join(".") === "activities.getAll" && !dropped) {
          dropped = true;
          return Promise.reject(lost());
        }
        return Promise.resolve(path.join("."));
      });
      const { opts } = clockRig();
      const ctx = withRetries({ api } as unknown as AddonContext, opts);

      await expect(ctx.api.activities.getAll("acc-1")).resolves.toBe("activities.getAll");
      await expect(ctx.api.activities.saveMany({ deleteIds: ["x"] })).resolves.toBe("activities.saveMany");
      await expect(ctx.api.network.request({ url: "u" })).resolves.toBe("network.request");
      await expect(ctx.api.logger.info("hello")).resolves.toBe("logger.info");

      expect(seen).toEqual([
        ["activities.getAll", ["acc-1"]],
        ["activities.getAll", ["acc-1"]],
        ["activities.saveMany", [{ deleteIds: ["x"] }]],
        ["network.request", [{ url: "u" }]],
        ["logger.info", ["hello"]],
      ]);
    });

    it("looks the function up when it is called, so a replaced one is used", async () => {
      const host = ctxOf({ storage: { get: vi.fn(async () => "old") } });
      const ctx = withRetries(host, clockRig().opts);
      host.api.storage!.get = vi.fn(async () => "new");
      await expect(ctx.api.storage.get("k")).resolves.toBe("new");
    });
  });

  it("gives a group the host does not have none either", () => {
    const fake = new FakeWealthfolio([]);
    expect(fake.ctx.api.spending).toBeUndefined();
    const ctx = withRetries(fake.ctx, clockRig().opts);
    expect(ctx.api.spending).toBeUndefined();
    expect(ctx.api.storage).toBeDefined();
  });

  it("works through the fake host's own storage", async () => {
    const fake = new FakeWealthfolio([]);
    const real = fake.ctx.api.storage.set;
    let dropped = false;
    fake.ctx.api.storage.set = async (k: string, v: string) => {
      if (!dropped) {
        dropped = true;
        throw lost();
      }
      return real(k, v);
    };
    const ctx = withRetries(fake.ctx, clockRig().opts);
    await ctx.api.storage.set("k", "v");
    await expect(ctx.api.storage.get("k")).resolves.toBe("v");
  });
});
