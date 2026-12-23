/**
 * Two instances of the add-on (two browser tabs, each with its own copy of the module) syncing at
 * once against one fake Wealthfolio. `runExclusive` keeps its busy flag in module memory, so a second
 * tab doesn't see the first one's sync and both import every transaction. One instance started
 * twice is refused by that flag and is covered in sync.test.ts. The wrong answer is recorded with
 * `knownBug`; it turns red with good news once a lock the instances share makes the second sync wait
 * or refuses it.
 */
import { describe, expect, it, vi } from "vitest";
import { FakeWealthfolio, knownBug, settleOverlap } from "@wf-addons/kit/testing";
import { KEY_EXPIRES_AT, KEY_MAPPING, SECRET_ACCESS_TOKEN } from "../constants";
import { json, tx } from "../test-utils";

type RunSync = typeof import("./sync").runSync;

const FILE = "addons/monzo/src/lib/overlap.test.ts";
const REASON =
  "the busy flag lives in each copy's own memory, so two tabs don't see each other until the add-on has a lock shared between tabs";
const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
/** Four different transactions, so every extra row is a double import and not a genuine identical pair. */
const TRANSACTIONS = [
  tx({ created: hoursAgo(40), amount: -350 }),
  tx({ created: hoursAgo(30), amount: -1200, description: "Lunch" }),
  tx({ created: hoursAgo(20), amount: -4500, description: "Train", category: "transport" }),
  tx({ created: hoursAgo(10), amount: 150000, description: "Salary", category: "income" }),
];
const RIGHT = { rows: 4, duplicateKeys: 0 };
/** Measured: every transaction stored by both instances (the kit sends new rows with `forceImport`, so the host's own duplicate check doesn't stop the second copy). */
const WRONG = { rows: 8, duplicateKeys: 4 };

/** A connected add-on on a fake Wealthfolio whose Monzo API serves the same transactions on every request. */
function newHost() {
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
    return { headers: {}, ...json(200, { transactions: TRANSACTIONS }) };
  };
  return { host, calls };
}

/** A copy of the add-on with its own module state, as a second browser tab has. */
async function newInstance(): Promise<RunSync> {
  vi.resetModules();
  return (await import("./sync")).runSync;
}

/** Rows stored, and how many activities (same account, type, time, amount) appear more than once. */
function tally(host: FakeWealthfolio) {
  const seen = new Map<string, number>();
  for (const r of host.rows()) {
    const key = [r.accountId, r.activityType, r.date.toISOString(), r.amount, r.currency].join("|");
    seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  return {
    rows: host.rows().length,
    duplicateKeys: [...seen.values()].filter((n) => n > 1).length,
  };
}

describe("two instances syncing at once", () => {
  it("store every transaction twice", async () => {
    await knownBug(`${FILE}#two instances at once`, REASON, async () => {
      // Baseline: the same two syncs one after the other give one sync's rows, and both really fetched.
      const [first, second] = [await newInstance(), await newInstance()];
      const baseline = newHost();
      await first(baseline.host.ctx);
      expect(
        tally(baseline.host),
        "baseline: one sync stores the 4 transactions, none twice"
      ).toEqual(RIGHT);
      await second(baseline.host.ctx);
      expect(
        baseline.calls.transactionFetches,
        "baseline: the second sync fetched the transactions again"
      ).toBeGreaterThanOrEqual(2);
      expect(tally(baseline.host), "baseline: a second sync after the first adds nothing").toEqual(
        RIGHT
      );

      const { host } = newHost();
      const [a, b] = [await newInstance(), await newInstance()];
      await settleOverlap([a(host.ctx), b(host.ctx)]);
      return { actual: tally(host), today: WRONG, correct: RIGHT };
    });
  });
});
