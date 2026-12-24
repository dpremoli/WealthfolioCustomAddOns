import type { AddonContext } from "@wealthfolio/addon-sdk";
import {
  SyncBusyError,
  appendStep,
  markLastDone,
  type SyncProgress,
  type SyncStep,
} from "@wf-addons/kit";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { isBusy, liveSync, subscribeBusy } from "../lib/busy";
import { loadLastSyncView, runSync, saveLastSyncView } from "../lib/sync";
import type { SyncPhaseId, SyncResult } from "../types";

interface SyncState {
  /** This hook's own run is in flight. */
  isSyncing: boolean;
  lastResult: SyncResult | null;
  error: string | null;
  /**
   * `error` is a refusal or a stop by the sync lock (another sync runs, here or elsewhere; or this
   * one was taken over), not a failure: nothing is wrong, and settings cannot help.
   */
  errorIsBusy: boolean;
  /** `errorIsBusy`, and this hook's own run had started: it was taken over, not merely refused. */
  errorRunStopped: boolean;
  /** When another tab or device holds the claim: how long until its lease would run out. */
  retryAfterMs: number | null;
  /** The error that was on screen when a refusal came: a run that never started changes nothing. */
  previousError: string | null;
  progress: SyncProgress<SyncPhaseId> | null;
  steps: SyncStep<SyncPhaseId>[];
}

/**
 * React wrapper around {@link runSync}: tracks progress, steps, result and error. With
 * `restore`, the last successful sync's result and steps are shown again on mount, and again
 * when a run started elsewhere (another page) finishes. `isSyncing` is also true while such
 * a run is in flight.
 */
export function useSync(ctx: AddonContext, opts: { restore?: boolean } = {}) {
  const [state, setState] = useState<SyncState>({
    isSyncing: false,
    lastResult: null,
    error: null,
    errorIsBusy: false,
    errorRunStopped: false,
    retryAfterMs: null,
    previousError: null,
    progress: null,
    steps: [],
  });
  const stateRef = useRef(state);
  stateRef.current = state;
  const busy = useSyncExternalStore(subscribeBusy, isBusy);
  const live = useSyncExternalStore(subscribeBusy, liveSync);
  const ranHere = useRef(false);
  const wasBusy = useRef(busy);

  // A run started elsewhere just finished: show its saved result.
  useEffect(() => {
    const finished = wasBusy.current && !busy;
    wasBusy.current = busy;
    if (!finished || !opts.restore || ranHere.current) return;
    let unmounted = false;
    loadLastSyncView(ctx)
      .then((view) => {
        if (unmounted || ranHere.current || !view) return;
        // Never over a sync of this hook's own, or over the error one just ended with. A refusal
        // ("another sync is running") is out of date once that run has finished, though.
        setState((s) =>
          s.isSyncing || (s.error && (!s.errorIsBusy || s.errorRunStopped))
            ? s
            : { ...s, lastResult: view.result, steps: view.steps, error: null, errorIsBusy: false, previousError: null }
        );
      })
      .catch(() => {});
    return () => {
      unmounted = true;
    };
  }, [busy]);

  useEffect(() => {
    if (!opts.restore) return;
    let unmounted = false;
    loadLastSyncView(ctx)
      .then((view) => {
        if (unmounted || !view) return;
        // Not over a sync the user started meanwhile, or anything already on screen.
        setState((s) =>
          s.isSyncing || s.lastResult || s.steps.length > 0 || s.error
            ? s
            : { ...s, lastResult: view.result, steps: view.steps, error: view.result.error ?? null }
        );
      })
      .catch(() => {});
    return () => {
      unmounted = true;
    };
    // Once, on mount.
  }, []);

  async function sync() {
    ranHere.current = true;
    const before = stateRef.current;
    setState((s) => ({
      ...s,
      isSyncing: true,
      error: null,
      errorIsBusy: false,
      errorRunStopped: false,
      retryAfterMs: null,
      previousError: null,
      progress: null,
      steps: [],
    }));
    // The same step list the state holds, kept here too so it can be saved when done.
    let steps: SyncStep<SyncPhaseId>[] = [];
    let started = false;
    const onProgress = (p: SyncProgress<SyncPhaseId>) => {
      started = true;
      steps = appendStep(steps, p);
      setState((s) => ({ ...s, progress: p, steps: appendStep(s.steps, p) }));
    };
    try {
      const result = await runSync(ctx, onProgress, async (r, locked) => {
        steps = markLastDone(steps);
        await saveLastSyncView(locked, { result: r, steps });
      });
      // A sync with rows Wealthfolio did not store finishes, but is reported as an error.
      setState((s) => ({
        isSyncing: false,
        lastResult: result,
        error: result.error ?? null,
        errorIsBusy: false,
        errorRunStopped: false,
        retryAfterMs: null,
        previousError: null,
        progress: null,
        steps: markLastDone(s.steps),
      }));
    } catch (err) {
      const busyErr = err instanceof SyncBusyError;
      // A run that never started (refused) changes nothing: what was on screen stays.
      const refused = busyErr && !started;
      setState((s) => ({
        ...s,
        isSyncing: false,
        progress: null,
        steps: refused ? before.steps : s.steps,
        error: (err as Error).message,
        errorIsBusy: busyErr,
        errorRunStopped: busyErr && started,
        retryAfterMs: busyErr ? (err.retryAfterMs ?? null) : null,
        previousError: refused ? (before.errorIsBusy ? before.previousError : before.error) : null,
      }));
    } finally {
      ranHere.current = false;
    }
  }

  // While a run started elsewhere (the automatic sync, another page) is in flight, show that
  // run's progress: the steps held here are an older sync's.
  // (A CSV import holding the lock reports nothing: the steps already on screen stay.)
  const elsewhere = live.running && !state.isSyncing;
  return {
    ...state,
    progress: elsewhere ? live.progress : state.progress,
    steps: elsewhere ? live.steps : state.steps,
    // `isBusy` disables buttons (any sync or import holds the lock in this tab); `isSyncing` is a sync
    // actually running, here or elsewhere in this tab (not a CSV import, nor a run still settling its claim).
    isSyncing: state.isSyncing || live.running,
    isBusy: state.isSyncing || busy,
    sync,
  };
}
