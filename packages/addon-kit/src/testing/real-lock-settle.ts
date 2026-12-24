/**
 * The shared vitest setup turns the sync lock's 2 s settle wait off so other tests do not pay for it;
 * a test that proves two tabs cannot both run needs it. Call in `beforeAll`, and the returned function
 * in `afterAll`.
 */
export function useRealLockSettle(): () => void {
  const g = globalThis as { __wfSyncLockSettleMs?: number };
  const saved = g.__wfSyncLockSettleMs;
  delete g.__wfSyncLockSettleMs;
  return () => {
    if (saved === undefined) delete g.__wfSyncLockSettleMs;
    else g.__wfSyncLockSettleMs = saved;
  };
}
