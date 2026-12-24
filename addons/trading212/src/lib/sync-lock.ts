import { appendStep, createSyncLock, type SyncProgress, type SyncStep } from "@wf-addons/kit";
import type { SyncPhaseId } from "../types";

/**
 * The add-on's one lock: every writer of activities (a sync, a Cash ISA CSV import, the Cash ISA
 * bank step) runs under it, in this tab, in other tabs and on other devices. Never call it from
 * inside a run that already holds it: it would refuse itself.
 */
export const lock = createSyncLock("t212_sync_claim");

/** What the sync in flight has reported so far, so every page can follow it, not only its starter. */
export interface LiveSync {
  /** A sync (not an import or the bank step) holds the lock in this tab. */
  running: boolean;
  progress: SyncProgress<SyncPhaseId> | null;
  steps: SyncStep<SyncPhaseId>[];
}
const IDLE: LiveSync = { running: false, progress: null, steps: [] };
let live: LiveSync = IDLE;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());

/** The running sync's progress; idle when nothing runs or the lock is held by an import. */
export const liveSync = () => live;

/** Marks a sync as running (steps start empty). */
export function startLive(): void {
  live = { running: true, progress: null, steps: [] };
  notify();
}

export function endLive(): void {
  live = IDLE;
  notify();
}

/** Records a progress event of the running sync for {@link liveSync}. */
export function publishProgress(p: SyncProgress<SyncPhaseId>): void {
  live = { running: true, progress: p, steps: appendStep(live.steps, p) };
  notify();
}

/** For React's `useSyncExternalStore`: changes of the live sync and of the lock's own flag. */
export function subscribeLive(listener: () => void): () => void {
  listeners.add(listener);
  const off = lock.subscribe(listener);
  return () => {
    listeners.delete(listener);
    off();
  };
}
