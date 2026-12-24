import type { AddonContext } from "@wealthfolio/addon-sdk";

/**
 * A cross-tab, cross-device lock kept in add-on storage (which syncs between devices), so two
 * tabs do not run the same sync or import at once.
 *
 * A claim is `{owner, at, n}` under one storage key. A run reads the key, writes its claim, waits
 * for other writers to settle, and re-reads: it runs only if the claim is still its own. While it
 * runs it renews the claim; a claim nobody renews for LEASE_MS (seen unchanged on our own clock)
 * is dead and may be taken. The holder counts the same time from the start of its last write, so
 * it gives up before anyone can take over: the job's ctx refuses to write once the claim is lost.
 */

/** How long an unchanged foreign claim is respected. */
export const LEASE_MS = 3 * 60 * 1000;
/** How often a running job renews its claim. */
export const RENEW_MS = 60 * 1000;
const DEFAULT_SETTLE_MS = 2000;

export const SYNC_BUSY_MESSAGE =
  "A sync or import is already running. Wait for it to finish, then try again.";
const BUSY_ELSEWHERE_MESSAGE =
  "A sync or import is already running in another tab or on another device. Wait for it to finish, then try again. If that tab was closed, try again in 3 minutes.";
const LOST_MESSAGE =
  "This sync stopped because it was interrupted or another tab or device took over. What it had saved is kept; the next sync brings the rest.";
/** Past this age a guarded write renews the claim first. */
const INLINE_RENEW_MS = 150 * 1000;
const TOO_SLOW_MESSAGE =
  "Wealthfolio answered too slowly to make sure that no other sync is running. Try again in a moment.";

export class SyncBusyError extends Error {
  /** Set only when another tab or device holds the claim. */
  retryAfterMs?: number;
  constructor(message: string, retryAfterMs?: number) {
    super(message);
    this.name = "SyncBusyError";
    if (retryAfterMs !== undefined) this.retryAfterMs = retryAfterMs;
  }
}

export interface SyncLock {
  /**
   * `ctx` is the raw host context (never one that retries). The job gets a guarded copy of it:
   * `activities.import`, `activities.saveMany` and `accounts.create` check the claim first, and
   * `storage.set`/`delete` and `activities.linkTransfer`/`unlinkTransfer` refuse once it is lost.
   * Resolves with the job's result, or passes on its error; rejects with a SyncBusyError if the
   * claim was lost, whatever the job did about the refusals.
   */
  run<T>(ctx: AddonContext, job: (locked: AddonContext) => Promise<T>): Promise<T>;
  /** True while this tab holds the in-tab flag. */
  isBusy(): boolean;
  subscribe(listener: () => void): () => void;
}

function settleMs(): number {
  const v =
    (globalThis as { __wfSyncLockSettleMs?: number }).__wfSyncLockSettleMs ?? DEFAULT_SETTLE_MS;
  return typeof v === "number" && Number.isFinite(v) ? v : DEFAULT_SETTLE_MS;
}

interface Stamp {
  wall: number;
  mono: number | null;
}

function stamp(): Stamp {
  return {
    wall: Date.now(),
    mono: typeof performance !== "undefined" ? performance.now() : null,
  };
}

/** The larger of the absolute wall-clock and monotonic differences, so a clock step either way counts. */
function elapsedSince(s: Stamp): number {
  const wall = Math.abs(Date.now() - s.wall);
  const mono =
    s.mono !== null && typeof performance !== "undefined"
      ? Math.abs(performance.now() - s.mono)
      : 0;
  return Math.max(wall, mono);
}

/** The smaller difference, for judging someone else's claim dead: a clock step must not kill a live one. */
function surelyElapsedSince(s: Stamp): number {
  const wall = Date.now() - s.wall;
  return s.mono !== null && typeof performance !== "undefined"
    ? Math.min(wall, performance.now() - s.mono)
    : wall;
}

function newOwner(): string {
  const c = (globalThis as { crypto?: Crypto }).crypto;
  try {
    if (c && typeof c.randomUUID === "function") return c.randomUUID();
    if (c && typeof c.getRandomValues === "function") {
      const bytes = c.getRandomValues(new Uint8Array(16));
      return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    }
  } catch {
    // fall through (e.g. an insecure page)
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
}

function ownerOf(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as { owner?: unknown } | null;
    return v && typeof v.owner === "string" ? v.owner : null;
  } catch {
    return null;
  }
}

const isFree = (raw: string | null | undefined) => raw === null || raw === undefined || raw === "";

export function createSyncLock(storageKey: string): SyncLock {
  let inTab = false;
  const listeners = new Set<() => void>();
  // First sighting of the claim value we are watching, on our own clock.
  let watched: { raw: string; seen: Stamp } | null = null;

  const notify = () => {
    for (const l of [...listeners]) {
      try {
        l();
      } catch {
        // a subscriber must not break the lock
      }
    }
  };

  /** Record a foreign value; true when the same value has been seen for LEASE_MS or more. */
  const observeDead = (raw: string): boolean => {
    if (!watched || watched.raw !== raw) {
      watched = { raw, seen: stamp() };
      return false;
    }
    return surelyElapsedSince(watched.seen) >= LEASE_MS;
  };

  async function run<T>(ctx: AddonContext, job: (locked: AddonContext) => Promise<T>): Promise<T> {
    if (inTab) throw new SyncBusyError(SYNC_BUSY_MESSAGE);
    inTab = true;
    notify();

    // Looked up at call time: the sandbox's ctx.api is a Proxy that may hand out a new group object.
    const storage = () => ctx.api.storage;
    const owner = newOwner();
    let seq = 0;
    const claimValue = () => JSON.stringify({ owner, at: Date.now(), n: ++seq });
    const isMine = (raw: string | null | undefined) => ownerOf(raw) === owner;

    let mayOwn = false;
    let leaseStart: Stamp | null = null;
    let lost = false;
    let stopped = false;
    let ended = false;
    let inflight: Promise<void> | null = null;
    let timer: ReturnType<typeof setInterval> | undefined;

    const expired = () => leaseStart !== null && elapsedSince(leaseStart) >= LEASE_MS;
    const stopTimer = () => {
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
    };
    const markLost = () => {
      lost = true;
      stopTimer();
    };

    const releaseIfOurs = async () => {
      try {
        const raw = await storage().get(storageKey);
        if (isMine(raw)) await storage().delete(storageKey);
      } catch {
        // a failed release only leaves a claim that expires
      }
    };

    const doRenew = async () => {
      try {
        const raw = await storage().get(storageKey);
        if (stopped || lost) return;
        if (expired()) return markLost();
        if (!isMine(raw)) return markLost();
        const start = stamp();
        await storage().set(storageKey, claimValue());
        if (stopped || lost) return;
        // Acknowledged LEASE_MS or more after the previous start: someone may have taken over.
        if (expired()) return markLost();
        leaseStart = start;
      } catch {
        // tried again at the next interval
      }
    };

    /** One renewal at a time; the timer and the guard share it. */
    const renew = (): Promise<void> => {
      if (stopped || lost) return Promise.resolve();
      if (expired()) {
        markLost();
        return Promise.resolve();
      }
      if (!inflight) {
        inflight = doRenew().finally(() => {
          inflight = null;
        });
      }
      return inflight;
    };

    const lostError = () => new SyncBusyError(LOST_MESSAGE);

    /** Throws when the claim is known lost or has aged out; no storage read. */
    const checkKnown = () => {
      if (ended || lost) throw lostError();
      if (expired()) {
        markLost();
        throw lostError();
      }
    };

    /** The full check before a call that must not run without the claim. */
    const checkClaim = async () => {
      checkKnown();
      if (leaseStart !== null && elapsedSince(leaseStart) >= INLINE_RENEW_MS) {
        await renew();
        checkKnown();
      }
      const raw = await storage().get(storageKey);
      checkKnown();
      if (!isMine(raw)) {
        markLost();
        throw lostError();
      }
      checkKnown();
    };

    const guarded = (): AddonContext => {
      const rawApi = ctx.api as unknown as Record<string, Record<string, unknown>>;
      const api = Object.create(ctx.api as object) as object;
      const groups: Record<string, { heavy: string[]; light: string[] }> = {
        activities: { heavy: ["import", "saveMany"], light: ["linkTransfer", "unlinkTransfer"] },
        accounts: { heavy: ["create"], light: [] },
        storage: { heavy: [], light: ["set", "delete"] },
      };
      for (const [group, { heavy, light }] of Object.entries(groups)) {
        const original = rawApi[group];
        if (original === undefined) continue;
        const wrapped = Object.create(original as object) as object;
        const define = (fn: string, guard: () => void | Promise<void>) =>
          Object.defineProperty(wrapped, fn, {
            enumerable: true,
            value: async (...args: unknown[]) => {
              await guard();
              // Looked up now, on its own group, so `this` is right.
              const live = (
                ctx.api as unknown as Record<string, Record<string, (...a: unknown[]) => unknown>>
              )[group]!;
              return live[fn]!(...args);
            },
          });
        for (const fn of heavy) define(fn, checkClaim);
        for (const fn of light) define(fn, checkKnown);
        Object.defineProperty(api, group, { value: wrapped, enumerable: true });
      }
      return Object.create(ctx, { api: { value: api, enumerable: true } }) as AddonContext;
    };

    try {
      try {
        const readStart = stamp();
        const raw = await storage().get(storageKey);
        if (!isFree(raw)) {
          if (!observeDead(raw as string))
            throw new SyncBusyError(BUSY_ELSEWHERE_MESSAGE, LEASE_MS);
        }
        watched = null;

        const writeStart = stamp();
        mayOwn = true;
        await storage().set(storageKey, claimValue());
        const settle = settleMs();
        if (settle > 0 && elapsedSince(readStart) >= settle)
          throw new SyncBusyError(TOO_SLOW_MESSAGE);
        leaseStart = writeStart;

        if (settle > 0) await new Promise<void>((resolve) => setTimeout(resolve, settle));
        const again = await storage().get(storageKey);
        if (!isMine(again)) {
          mayOwn = false;
          if (!isFree(again)) observeDead(again as string);
          throw new SyncBusyError(BUSY_ELSEWHERE_MESSAGE, LEASE_MS);
        }
      } catch (err) {
        if (mayOwn) await releaseIfOurs();
        throw err;
      }

      timer = setInterval(() => void renew(), RENEW_MS);
      let result: T | undefined;
      let failure: unknown;
      let failed = false;
      try {
        result = await job(guarded());
      } catch (err) {
        failed = true;
        failure = err;
      }
      stopped = true;
      stopTimer();
      if (!lost && expired()) lost = true;
      if (!lost) await releaseIfOurs();
      ended = true;
      if (lost) throw lostError();
      if (failed) throw failure;
      return result as T;
    } finally {
      inTab = false;
      notify();
    }
  }

  return {
    run,
    isBusy: () => inTab,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
