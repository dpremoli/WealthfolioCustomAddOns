/**
 * Two instances of the add-on (two browser tabs, each with its own copy of the module) running at
 * once against one fake Wealthfolio. Each tab has its own in-tab flag, so what keeps the second one
 * out is the claim the lock keeps in add-on storage, which the tabs share. These tests use the real
 * settle time of the lock (2 s: it waits that long after writing its claim to see whether another
 * tab wrote one too), so they take a few seconds each. One instance started twice is refused by the
 * in-tab flag and is covered in sync.test.ts; a claim lost during a run is covered in
 * claim-lost.test.ts.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { FakeWealthfolio, settleOverlap, tallyStored } from "@wf-addons/kit/testing";
import { KEY_EXPIRES_AT, KEY_MAPPING, SECRET_ACCESS_TOKEN } from "../constants";
import { json, tx } from "../test-utils";
import type { MonzoTransaction } from "../types";

type Settle = { __wfSyncLockSettleMs?: number };
const g = globalThis as Settle;
let savedSettle: number | undefined;
// The shared setup file turns the wait off so that other tests do not pay for it; these tests want it.
beforeAll(() => {
  savedSettle = g.__wfSyncLockSettleMs;
  delete g.__wfSyncLockSettleMs;
});
afterAll(() => {
  if (savedSettle === undefined) delete g.__wfSyncLockSettleMs;
  else g.__wfSyncLockSettleMs = savedSettle;
});

type RunSync = typeof import("./sync").runSync;
type ImportCsvFiles = typeof import("./csv-import").importCsvFiles;

const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
/** Four different transactions, so every extra row is a double import and not a genuine identical pair. */
const TRANSACTIONS = [
  tx({ created: hoursAgo(40), amount: -350 }),
  tx({ created: hoursAgo(30), amount: -1200, description: "Lunch" }),
  tx({ created: hoursAgo(20), amount: -4500, description: "Train", category: "transport" }),
  tx({ created: hoursAgo(10), amount: 150000, description: "Salary", category: "income" }),
];
const RIGHT = { rows: 4, duplicateKeys: 0 };

/** A connected add-on on a fake Wealthfolio whose Monzo API serves the same transactions on every request. */
function newHost(transactions: MonzoTransaction[] = TRANSACTIONS, gate?: () => Promise<void>) {
  const host = new FakeWealthfolio([{ id: "wf-1", name: "Monzo Current", currency: "GBP" }]);
  host.secrets.set(SECRET_ACCESS_TOKEN, "access");
  host.storage.set(KEY_EXPIRES_AT, String(Date.now() + 3_600_000));
  host.storage.set(KEY_MAPPING, JSON.stringify({ acc_00001: "wf-1" }));
  const calls = { transactionFetches: 0 };
  (host.ctx.api as unknown as { network: { request: unknown } }).network.request = async (req: {
    url: string;
  }) => {
    const path = new URL(req.url).pathname;
    if (path === "/accounts")
      return { headers: {}, ...json(200, { accounts: [{ id: "acc_00001", type: "uk_retail" }] }) };
    calls.transactionFetches++;
    await gate?.();
    return { headers: {}, ...json(200, { transactions }) };
  };
  return { host, calls };
}

/** A copy of the add-on with its own module state, as a second browser tab has. */
async function newInstance(): Promise<{ runSync: RunSync; importCsvFiles: ImportCsvFiles }> {
  vi.resetModules();
  const [sync, csv] = [await import("./sync"), await import("./csv-import")];
  return { runSync: sync.runSync, importCsvFiles: csv.importCsvFiles };
}

/**
 * Each test loads the add-on's modules several times (`vi.resetModules`, then a fresh import for every
 * instance, baseline included) and waits out the lock's 2 s. On a slow or busy machine that outlasts
 * Vitest's default 5 s limit, so these get 30 s.
 */
const SLOW_MS = 30_000;

describe("two instances at once", () => {
  it(
    "store every transaction once: one syncs and the other is refused",
    { timeout: SLOW_MS },
    async () => {
      // Baseline: the same two syncs one after the other give one sync's rows, and both really fetched.
      const first = (await newInstance()).runSync;
      const second = (await newInstance()).runSync;
      const baseline = newHost();
      await first(baseline.host.ctx);
      expect(
        tallyStored(baseline.host),
        "baseline: one sync stores the 4 transactions, none twice"
      ).toEqual(RIGHT);
      await second(baseline.host.ctx);
      expect(
        baseline.calls.transactionFetches,
        "baseline: the second sync fetched the transactions again"
      ).toBeGreaterThanOrEqual(2);
      expect(
        tallyStored(baseline.host),
        "baseline: a second sync after the first adds nothing"
      ).toEqual(RIGHT);

      const { host } = newHost();
      const [a, b] = [(await newInstance()).runSync, (await newInstance()).runSync];
      const outcome = await settleOverlap([a(host.ctx), b(host.ctx)]);
      expect(outcome).toEqual({ succeeded: 1, refused: 1 });
      expect(tallyStored(host)).toEqual(RIGHT);
    }
  );

  it(
    "keep two genuine identical same-timestamp transactions, whether they sync alone or overlap",
    { timeout: SLOW_MS },
    async () => {
      // Two coffees at the very same second: only their ids tell them apart.
      const twins = [
        tx({ created: hoursAgo(5), amount: -350 }),
        tx({ created: hoursAgo(5), amount: -350 }),
      ];
      expect(twins[0]!.id).not.toBe(twins[1]!.id);

      const alone = newHost(twins);
      await (await newInstance()).runSync(alone.host.ctx);
      expect(alone.host.rows(), "a locked sync alone stores both").toHaveLength(2);
      await (await newInstance()).runSync(alone.host.ctx);
      expect(alone.host.rows(), "and a later sync adds nothing").toHaveLength(2);

      const { host } = newHost(twins);
      const [a, b] = [(await newInstance()).runSync, (await newInstance()).runSync];
      const outcome = await settleOverlap([a(host.ctx), b(host.ctx)]);
      expect(outcome).toEqual({ succeeded: 1, refused: 1 });
      expect(host.rows(), "overlapping syncs store exactly the 2").toHaveLength(2);
    }
  );

  it(
    "refuse a CSV import in one tab while a sync runs in another",
    { timeout: SLOW_MS },
    async () => {
      let open!: () => void;
      const hold = new Promise<void>((r) => (open = r));
      let reached!: () => void;
      const fetching = new Promise<void>((r) => (reached = r));
      const { host } = newHost(TRANSACTIONS, async () => {
        reached();
        await hold;
      });
      const tabA = await newInstance();
      const tabB = await newInstance();
      const sync = tabA.runSync(host.ctx);
      // The sync has its claim (it waited out the 2 s) and is fetching.
      await fetching;

      const err = await tabB
        .importCsvFiles(host.ctx, [{ name: "a.csv", accountId: "wf-1", transactions: [tx()] }])
        .catch((e: unknown) => e);
      expect(err).toMatchObject({ name: "SyncBusyError", retryAfterMs: 3 * 60 * 1000 });
      expect((err as Error).message).toMatch(/already running in another tab/);
      expect(host.rows(), "the refused import stored nothing").toHaveLength(0);

      open();
      expect((await sync).imported).toBe(4);
      expect(tallyStored(host)).toEqual(RIGHT);
      // And the claim is gone: the other tab can import now.
      const outcomes = await tabB.importCsvFiles(host.ctx, [
        {
          name: "a.csv",
          accountId: "wf-1",
          transactions: [tx({ created: hoursAgo(2), description: "Late" })],
        },
      ]);
      expect(outcomes[0]).toMatchObject({ imported: 1 });
    }
  );
});
