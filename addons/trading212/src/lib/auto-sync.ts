import type { AddonContext } from "@wealthfolio/addon-sdk";
import { createBusyRelook, startBackgroundChecks } from "@wf-addons/kit";
import { ensureMigrated, getConnections, getSettings, getSyncState } from "../hooks/use-config";
import { runSyncAll } from "../hooks/use-sync";
import { syncCashIsaFromBank } from "./cash-isa";
import { bankRefNote } from "./cash-isa-refs";

// How often the scheduler re-checks whether any account is due while the app stays
// open — covers a long-running session crossing midnight into a new calendar day.
const CHECK_INTERVAL_MS = 60 * 60 * 1000; // hourly

// Small delay after the add-on loads before the first background sync, so it doesn't
// contend with the app's own startup work.
const STARTUP_DELAY_MS = 8000;

/** Local calendar-day key (YYYY-MM-DD) used to decide "already synced today". */
function localDayKey(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/**
 * True when a connection should be auto-synced in the background.
 *
 * A connection is due only if it has been synced before (`lastSync` set) *and* that
 * last sync was on an earlier calendar day. Requiring a prior sync keeps the first
 * sync — a multi-minute, rate-limited backfill for TRANSACTIONS accounts — a
 * deliberate manual action. The calendar-day gate yields at most one background sync
 * per day, which matches HOLDINGS snapshots being keyed by date (a same-day re-sync
 * would only overwrite the day's snapshot, so it's skipped).
 */
export function isDueForBackgroundSync(lastSync: string | null | undefined, now: Date): boolean {
  if (!lastSync) return false;
  const last = new Date(lastSync);
  if (Number.isNaN(last.getTime())) return false;
  return localDayKey(last) !== localDayKey(now);
}

/** Handle returned by {@link startAutoSync}. */
export interface AutoSyncHandle {
  stop: () => void;
}

/**
 * Starts the background auto-sync scheduler. Runs the moment the add-on loads (so it
 * works regardless of which page the user is on), re-checks hourly while the app
 * stays open, and piggybacks on Wealthfolio's own portfolio refreshes. Each trigger
 * syncs only the accounts that are *due* (see {@link isDueForBackgroundSync}); a
 * same-day trigger is a cheap no-op. Honours the `autoSync` setting (opt-out).
 *
 * Every trigger also adds the Cash ISA's side of new bank transfers that quote its reference. That
 * has a switch of its own (saving a reference) and calls no API, so it runs with `autoSync` off too.
 *
 * A step the sync lock refuses or stops (another sync runs here, in another tab or on another
 * device, or took this one over) is not a failure: an info line only. When another tab or device
 * holds the claim, one more check is made just after its lease would run out (in case that tab
 * was closed); that check never schedules another.
 *
 * Background runs never confirm a tracking-mode switch, so a drifted account is
 * skipped rather than having its data cleared without the user's say-so.
 */
export function startAutoSync(ctx: AddonContext): AutoSyncHandle {
  let stopped = false;
  let running = false; // re-entrancy guard so overlapping triggers don't double-sync
  const busyRelook = createBusyRelook({
    log: (m) => ctx.api.logger.info(m),
    tick: (t) => void tick(t),
    isStopped: () => stopped,
    // Wealthfolio keeps answering too slowly: this add-on has no place on screen for an automatic sync, so log it.
    onSlow: (err) => ctx.api.logger.error(`[auto-sync] ${err.message}`),
  });
  // Within one tick: a step the lock refused, and a step that ran under it. A tick with a run and no refusal ends a streak of "too slow".
  let refusedNow = false;
  let ranNow = false;

  async function cashIsaStep(trigger: string): Promise<void> {
    try {
      const outcome = await syncCashIsaFromBank(ctx);
      if (!outcome) return;
      ranNow = true;
      if (outcome.created > 0 || outcome.removed > 0 || outcome.diverted > 0 || outcome.cleaned > 0) ctx.api.logger.info(`[cash-isa] ${trigger}: ${bankRefNote(outcome)}`);
      else if (outcome.failed.length > 0) ctx.api.logger.warn(`[cash-isa] ${trigger}: ${bankRefNote(outcome)}`);
    } catch (e) {
      if (busyRelook.handle(trigger, e)) {
        refusedNow = true;
        return;
      }
      ctx.api.logger.error(`[cash-isa] ${trigger} failed: ${(e as Error).message}`);
    }
  }

  async function tick(trigger: string): Promise<void> {
    if (stopped || running) return;
    // Taken before the first await: a trigger that fires while this one is still reading storage
    // must find the guard set. Only the tick that took it reaches the `finally` below.
    running = true;
    refusedNow = false;
    ranNow = false;
    try {
      await ensureMigrated(ctx); // v1 → v2 storage layout must be in place before reading
      await cashIsaStep(trigger);
      const settings = await getSettings(ctx);
      if (settings?.autoSync === false) return; // user opted out

      const connections = await getConnections(ctx);
      const now = new Date();
      const dueIds = new Set<string>();
      for (const conn of connections) {
        if (conn.needsCredentials) continue; // legacy single-key connection: nothing to sync with
        const { lastSync } = await getSyncState(ctx, conn.id);
        if (isDueForBackgroundSync(lastSync, now)) dueIds.add(conn.id);
      }
      if (dueIds.size === 0) return;

      const result = await runSyncAll(ctx, { onlyConnectionIds: dueIds });
      ranNow = true;
      const refreshed = result.perAccount.filter((r) => !r.error).length;
      if (refreshed > 0) {
        ctx.api.logger.info(`[auto-sync] ${trigger}: refreshed ${refreshed} account(s).`);
      }
    } catch (e) {
      if (busyRelook.handle(trigger, e)) {
        refusedNow = true;
        return;
      }
      ranNow = true;
      ctx.api.logger.error(`[auto-sync] ${trigger} failed: ${(e as Error).message}`);
    } finally {
      if (ranNow && !refusedNow) busyRelook.ok();
      running = false;
    }
  }

  // Shortly after load, hourly while the app stays open, and on Wealthfolio's own portfolio
  // refreshes. The due-gate keeps the last from re-firing: once today's sync lands, the account
  // isn't due again until tomorrow, so a snapshot-triggered portfolio update is a no-op.
  const checks = startBackgroundChecks(ctx, tick, {
    startupDelayMs: STARTUP_DELAY_MS,
    intervalMs: CHECK_INTERVAL_MS,
  });
  return {
    stop: () => {
      stopped = true;
      busyRelook.cancel();
      checks.stop();
    },
  };
}
