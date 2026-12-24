import type { AddonContext } from "@wealthfolio/addon-sdk";
import {
  SYNC_BUSY_MESSAGE,
  appendStep,
  createSyncLock,
  type SyncProgress,
  type SyncStep,
} from "@wf-addons/kit";
import type { SyncPhaseId } from "../types";

/**
 * One sync or CSV import at a time, across pages, tabs and devices. Both read an account and the
 * shared import ledger before writing, so two at once would import transactions twice. The kit's
 * lock keeps its claim in add-on storage (which syncs between devices) and hands the job a ctx
 * that refuses to write once the claim is lost.
 */
export const BUSY_MESSAGE = SYNC_BUSY_MESSAGE;

const lock = createSyncLock("monzo_sync_claim");

/** What the sync in flight has reported so far, so every page can follow it, not only its starter. */
export interface LiveSync {
  /** A sync (not a CSV import, nor a run still settling its claim) is running in this tab. */
  running: boolean;
  progress: SyncProgress<SyncPhaseId> | null;
  steps: SyncStep<SyncPhaseId>[];
}
const IDLE: LiveSync = { running: false, progress: null, steps: [] };
let live: LiveSync = IDLE;
const listeners = new Set<() => void>();

const notify = () => listeners.forEach((l) => l());

// The lock's own flag changes (a run starts or ends in this tab) reach subscribers too.
lock.subscribe(notify);

/**
 * Runs `job` under the lock, with the guarded ctx it hands over, unless another sync or import
 * runs (in this tab, or in another tab or on another device): then it rejects with a
 * `SyncBusyError`, which has `retryAfterMs` set when another tab or device holds the claim.
 * `ctx` must be the raw host ctx. The job must finish everything it writes before it returns:
 * the guarded ctx refuses writes once the run has ended.
 */
export async function runExclusive<T>(
  ctx: AddonContext,
  job: (locked: AddonContext) => Promise<T>
): Promise<T> {
  return lock.run(ctx, async (locked) => {
    live = IDLE;
    notify();
    try {
      return await job(locked);
    } finally {
      live = IDLE;
      notify();
    }
  });
}

export const isBusy = () => lock.isBusy();

/** The running sync's progress; empty when nothing runs (or the job is a CSV import). */
export const liveSync = () => live;

/** Marks a sync (not an import) as running, steps empty, once it holds the lock. */
export function startLive(): void {
  live = { running: true, progress: null, steps: [] };
  notify();
}

/** Records a progress event of the running sync for {@link liveSync}. */
export function publishProgress(p: SyncProgress<SyncPhaseId>): void {
  live = { running: true, progress: p, steps: appendStep(live.steps, p) };
  notify();
}

/** For React's `useSyncExternalStore`. */
export function subscribeBusy(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}
