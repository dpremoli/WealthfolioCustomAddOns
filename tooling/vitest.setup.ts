// Imports nothing on purpose: it runs before every test file and must survive `vi.resetModules()`.
// The sync lock reads this global each time it needs its settle delay (default 2000 ms), so tests
// that run a sync do not wait for it. Tests of the lock itself, and the overlap tests, delete it.
(globalThis as { __wfSyncLockSettleMs?: number }).__wfSyncLockSettleMs = 0;
