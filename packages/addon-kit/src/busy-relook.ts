import { SyncBusyError } from "./sync-lock";

/** The trigger name of the one extra look, which never schedules another. */
export const RELOOK = "look again";
/** The extra look comes a little after the other tab's lease would run out. */
const RELOOK_MARGIN_MS = 5000;

export interface BusyRelook {
  /**
   * True when `err` is the sync lock's refusal or stop (the caller then returns: not a failure).
   * Logs it, and when another tab or device holds the claim schedules one more `tick(RELOOK)`
   * just after its lease would run out (in case that tab was closed).
   */
  handle(trigger: string, err: unknown): boolean;
  cancel(): void;
}

/** What an automatic sync does with a `SyncBusyError`; `isStopped` is checked before a look is scheduled. */
export function createBusyRelook(opts: {
  log: (message: string) => void;
  tick: (trigger: string) => void;
  isStopped: () => boolean;
}): BusyRelook {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    handle(trigger, err) {
      if (!(err instanceof SyncBusyError)) return false;
      opts.log(`[auto-sync] ${trigger}: ${err.message}`);
      if (err.retryAfterMs !== undefined && trigger !== RELOOK && timer === undefined && !opts.isStopped()) {
        timer = setTimeout(() => {
          timer = undefined;
          opts.tick(RELOOK);
        }, err.retryAfterMs + RELOOK_MARGIN_MS);
      }
      return true;
    },
    cancel() {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
    },
  };
}
