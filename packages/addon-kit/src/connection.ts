import type { AddonContext } from "@wealthfolio/addon-sdk";

// Whole messages, never a prefix: before Wealthfolio 3.14 the server's own text reaches the add-on
// word for word, and the host has texts that start with "Failed to fetch …". 3.14 attaches a `code`
// to every error the server answered, so an error with one was never a lost connection.
const DROPPED = [
  "failed to fetch",
  "load failed",
  "networkerror when attempting to fetch resource.",
  "the network connection was lost.",
  "network connection was lost.",
  "the internet connection appears to be offline.",
  "network error",
];
// The server's own limit is always shorter than the browser's, so a browser timeout means the answer
// was lost, typically after a suspend.
const TIMED_OUT = ["signal timed out", "the operation timed out.", "the operation was aborted.", "the user aborted a request."];

function lostKind(err: unknown): "dropped" | "timed out" | null {
  if (err === null || err === undefined) return null;
  if (typeof err === "object" && (err as { code?: unknown }).code !== undefined) return null;
  const message = typeof err === "string" ? err : (err as { message?: unknown }).message;
  if (typeof message !== "string") return null;
  const text = message.trim().toLowerCase();
  if (DROPPED.includes(text)) return "dropped";
  return TIMED_OUT.includes(text) ? "timed out" : null;
}

/** Whether a host call failed because the connection dropped or the browser gave up waiting. */
export function isConnectionLost(err: unknown): boolean {
  return lostKind(err) !== null;
}

/**
 * Calls that can be sent again as they were: reads, and writes of the same value to the same key.
 * Anything not listed is never repeated here: a write that may have been stored needs its own look
 * at what the account holds (`activities.import`), and `network.request` is repeated by
 * `brokeredRequest`.
 */
const REPEATABLE: Record<string, string[]> = {
  accounts: ["getAll"],
  activities: ["getAll", "checkImport", "getTransferPair"],
  exchangeRates: ["getAll"],
  market: ["searchTicker"],
  portfolio: ["getHoldings"],
  snapshots: ["save"],
  spending: ["getCategories", "getRules"],
  storage: ["get", "set", "delete"],
};

const STEPS_MS = [1_000, 2_000, 4_000, 8_000, 15_000];
/** All the waiting one sync may do, and what is kept back for saving its results. */
const BUDGET_MS = 120_000;
const RESERVED_MS = 30_000;
/** A wait is charged what it really took, but at most this: a suspended tab keeps most of its budget. */
const MAX_CHARGE_MS = 60_000;
/** After this long without a wait the budget starts again: an outage long past is no reason to give up on a new one. */
const REFILL_AFTER_MS = 5 * 60_000;

/**
 * Wraps `ctx` so that the host calls in {@link REPEATABLE} are repeated after a lost connection
 * ({@link isConnectionLost}). One call to `withRetries` is one budget, shared by every call made through
 * the result: 120 s of waiting (calls other than `storage` stop at 90 s, which keeps 30 s for saving what
 * the sync found), in steps of 1, 2, 4, 8, then 15 s, counted per call. Calls that fail together share
 * one wait, so the 32 storage reads of one import do not each pay for their own. A call that timed out
 * is repeated once only, since each attempt can itself take minutes.
 *
 * In the sandbox `ctx.api` is a callable Proxy with only `get` and `apply`: it cannot be spread or
 * listed. The wrappers are therefore made with `Object.create`, which leaves everything not wrapped to
 * the original.
 */
export function withRetries(
  ctx: AddonContext,
  opts: { sleep?: (ms: number) => Promise<void>; now?: () => number } = {},
): AddonContext {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;
  let spent = 0;
  let lastWaitEnd = -Infinity;
  let waiting: Promise<void> | null = null;

  const startWait = (ms: number): void => {
    const began = now();
    waiting = (async () => {
      try {
        await sleep(ms);
      } finally {
        // At least what was asked for: a clock set back must not hand budget back.
        spent += Math.max(ms, Math.min(now() - began, MAX_CHARGE_MS));
        lastWaitEnd = now();
        waiting = null;
      }
    })();
  };

  const call = async (group: string, fn: string, args: unknown[]): Promise<unknown> => {
    let step = 0;
    let timedOut = false;
    for (;;) {
      try {
        // Looked up now, on its own group, so `this` is right and a function replaced later is the one called.
        const api = ctx.api as unknown as Record<string, Record<string, (...a: unknown[]) => unknown>>;
        return await api[group]![fn]!(...args);
      } catch (err) {
        const kind = lostKind(err);
        if (!kind) throw err;
        if (kind === "timed out") {
          if (timedOut) throw err;
          timedOut = true;
        }
        const firstFailure = step === 0;
        const stepMs = STEPS_MS[Math.min(step++, STEPS_MS.length - 1)]!;
        // A call that fails while a wait is running joins it and pays nothing.
        if (!waiting) {
          // Only on a call's first failure: a call whose attempts each take minutes must still run out.
          if (firstFailure && now() - lastWaitEnd > REFILL_AFTER_MS) spent = 0;
          const left = (group === "storage" ? BUDGET_MS : BUDGET_MS - RESERVED_MS) - spent;
          if (left <= 0) throw err;
          startWait(Math.min(stepMs, left));
        }
        await waiting;
      }
    }
  };

  const api = Object.create(ctx.api as object) as object;
  for (const [group, fns] of Object.entries(REPEATABLE)) {
    const original = (ctx.api as unknown as Record<string, unknown>)[group];
    if (original === undefined) continue;
    const wrapped = Object.create(original as object) as object;
    for (const fn of fns) {
      Object.defineProperty(wrapped, fn, { value: (...args: unknown[]) => call(group, fn, args), enumerable: true });
    }
    Object.defineProperty(api, group, { value: wrapped, enumerable: true });
  }
  return Object.create(ctx, { api: { value: api, enumerable: true } }) as AddonContext;
}
