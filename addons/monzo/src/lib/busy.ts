import { appendStep, type SyncProgress, type SyncStep } from "@wf-addons/kit";
import type { SyncPhaseId } from "../types";

/**
 * One sync or CSV import at a time. Both read an account and the shared import ledger before
 * writing, so two at once (e.g. started from different pages) would import transactions
 * twice. The flag is module-level on purpose: it spans every page and hook instance.
 */
export const BUSY_MESSAGE =
  "A sync or import is already running. Wait for it to finish, then try again.";

let busy = false;

/** What the sync in flight has reported so far, so every page can follow it, not only its starter. */
export interface LiveSync {
  progress: SyncProgress<SyncPhaseId> | null;
  steps: SyncStep<SyncPhaseId>[];
}
const IDLE: LiveSync = { progress: null, steps: [] };
let live: LiveSync = IDLE;
const listeners = new Set<() => void>();

const notify = () => listeners.forEach((l) => l());

/** Runs `job` unless another job is running, in which case it throws {@link BUSY_MESSAGE}. */
export async function runExclusive<T>(job: () => Promise<T>): Promise<T> {
  if (busy) throw new Error(BUSY_MESSAGE);
  busy = true;
  live = IDLE;
  notify();
  try {
    return await job();
  } finally {
    busy = false;
    live = IDLE;
    notify();
  }
}

export const isBusy = () => busy;

/** The running sync's progress; empty when nothing runs (or the job is a CSV import). */
export const liveSync = () => live;

/** Records a progress event of the running sync for {@link liveSync}. */
export function publishProgress(p: SyncProgress<SyncPhaseId>): void {
  live = { progress: p, steps: appendStep(live.steps, p) };
  notify();
}

/** For React's `useSyncExternalStore`. */
export function subscribeBusy(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}
