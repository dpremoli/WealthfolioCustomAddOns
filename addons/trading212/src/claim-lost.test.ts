/**
 * What a sync stores when its claim on the lock is taken from it midway (another tab or device took
 * over, or a laptop slept past the lease). The guarded ctx refuses the next write, and
 * `ActivityImporter` and the kit's `importStoredRows` turn a throw into "these rows were not saved",
 * split the batch, retry and record the rows as refused. These tests prove, through `runSyncAll`, that
 * nothing of that is persisted: the refused-rows store, the references of imported rows and the
 * watermark stay as they were, the run rejects as "stopped", and the next sync ends at the right rows
 * with nothing twice. `syncOne` captures a per-account error, so the rejection comes from the lock.
 */
import type { ActivityImport } from "@wealthfolio/addon-sdk";
import { SyncBusyError } from "@wf-addons/kit";
import { FakeWealthfolio, tallyStored } from "@wf-addons/kit/testing";
import { describe, expect, it } from "vitest";
import { refusedKey, syncKey } from "./constants";
import { runSyncAll } from "./hooks/use-sync";

const CLAIM = "t212_sync_claim";
const HDR = "Action,Time,Total,Currency (Total),ID";
const day = (ago: number) => new Date(Date.now() - ago * 86_400_000).toISOString().slice(0, 10);
const deposit = (id: string, ago: number, amount: number) =>
  `Deposit,${day(ago)}T08:00:00Z,${amount},GBP,${id}`;
const BAD = 7.77; // the row the host refuses while `host.policy` says so
const isBad = (a: ActivityImport) => Number(a.amount) === BAD;

const json = (body: unknown) => ({ status: 200, headers: {}, body: JSON.stringify(body) });

/** One Invest connection whose Trading 212 serves `feed.rows` on every request; `feed.onFetch` runs first. */
function setup() {
  const host = new FakeWealthfolio([
    { id: "acc-inv", name: "Trading 212 (Invest)", currency: "GBP", trackingMode: "TRANSACTIONS" },
  ]);
  host.storage.set("t212_settings", JSON.stringify({ env: "demo" }));
  host.storage.set(
    "t212_connections",
    JSON.stringify([
      { id: "inv", name: "Trading 212 (Invest)", accountId: "acc-inv", kind: "invest" },
    ])
  );
  host.secrets.set("t212_auth_inv", btoa("kid:sec"));
  // The first sync backfills from the CSV export; later ones read the JSON transactions since their watermark.
  const feed = { rows: [] as string[], later: [] as unknown[], onFetch: () => {} };
  (host.ctx.api as unknown as { network: { request: unknown } }).network.request = async (req: {
    url: string;
  }) => {
    if (req.url.includes("amazonaws.com")) {
      return { status: 200, headers: {}, body: [HDR, ...feed.rows].join("\n") };
    }
    if (req.url.includes("/exports")) {
      return json([
        {
          reportId: 1,
          status: "Finished",
          downloadLink: "https://test.amazonaws.com/inv.csv",
          timeFrom: "2000-01-01T00:00:00Z",
          timeTo: "2100-01-01T00:00:00Z",
          dataIncluded: {
            includeDividends: true,
            includeInterest: true,
            includeOrders: true,
            includeTransactions: true,
          },
        },
      ]);
    }
    if (req.url.includes("account/summary"))
      return json({ id: 11, currency: "GBP", cash: { availableToTrade: host.cash("acc-inv") } });
    if (req.url.includes("/positions")) return json([]);
    if (req.url.includes("history/transactions")) {
      feed.onFetch();
      return json({ items: feed.later, nextPagePath: null });
    }
    return json({ items: [], nextPagePath: null });
  };
  return { host, feed };
}

/** Another tab writes its claim over ours. */
const takeOver = (host: FakeWealthfolio) =>
  host.storage.set(CLAIM, JSON.stringify({ owner: "another-tab", at: Date.now(), n: 1 }));
const release = (host: FakeWealthfolio) => host.storage.delete(CLAIM);

/** Everything the add-on keeps between syncs: all of storage but the claim. */
const kept = (host: FakeWealthfolio) => {
  const copy = new Map(host.storage);
  copy.delete(CLAIM);
  return Object.fromEntries([...copy].sort(([a], [b]) => a.localeCompare(b)));
};
const refusedIds = (host: FakeWealthfolio) =>
  (
    JSON.parse(host.storage.get(refusedKey("inv")) ?? '{"entries":[]}') as {
      entries: { row?: { id?: string }; id?: string }[];
    }
  ).entries.length;

/** A first sync that stored 2 deposits and had the host refuse another; then a new deposit arrives (served by the JSON endpoint). */
async function seeded() {
  const { host, feed } = setup();
  feed.rows = [deposit("D-1", 30, 100), deposit("D-2", 29, 200), deposit("D-BAD", 28, BAD)];
  host.policy = (a) => (isBad(a) ? "Preparation failed" : null);
  await runSyncAll(host.ctx, {});
  expect(host.rows()).toHaveLength(2);
  expect(refusedIds(host), "the refused row is kept for the next sync").toBe(1);
  host.policy = (a) => (isBad(a) ? "Preparation failed" : null); // still refusing it
  feed.later = [
    {
      type: "DEPOSIT",
      amount: 300,
      currency: "GBP",
      dateTime: new Date(Date.now() + 60_000).toISOString(),
      reference: "D-3",
    },
  ];
  return { host, feed };
}

const expectStopped = async (run: Promise<unknown>) => {
  const err = await run.catch((e: unknown) => e);
  expect(err).toBeInstanceOf(SyncBusyError);
  expect((err as Error).message).toMatch(/stopped/i);
  expect((err as SyncBusyError).retryAfterMs).toBeUndefined();
};

describe("a sync whose claim is taken before its first write", () => {
  it("stores nothing, changes nothing kept, rejects as stopped, and the next sync stores each row once", async () => {
    const { host } = await seeded();
    const before = kept(host);
    // Taken at the first read, before the retry of the refused row (the first thing a sync writes).
    const hostGetAll = host.ctx.api.activities.getAll;
    host.ctx.api.activities.getAll = async (accountId?: string) => {
      takeOver(host);
      return hostGetAll(accountId);
    };

    await expectStopped(runSyncAll(host.ctx, {}));
    expect(host.rows(), "nothing more stored").toHaveLength(2);
    expect(kept(host), "refused rows, references, watermark and result unchanged").toEqual(before);
    expect(JSON.parse(host.storage.get(CLAIM)!).owner, "the other tab's claim is left alone").toBe(
      "another-tab"
    );

    host.ctx.api.activities.getAll = hostGetAll;
    host.policy = () => null; // the host takes the refused row now
    release(host);
    const result = await runSyncAll(host.ctx, {});
    for (const a of result.perAccount) expect(a.error, a.log.join("\n")).toBeUndefined();
    expect(tallyStored(host)).toEqual({ rows: 4, duplicateKeys: 0 });
    expect(refusedIds(host), "the refused row was stored, so it left the list").toBe(0);
    expect(host.storage.get(syncKey("inv"))).not.toBe(before[syncKey("inv")]);
  });
});

describe("a sync that loses its claim just after a host call stored a row", () => {
  it("records what the host stored nowhere, refuses every later write, and the next sync stores nothing twice", async () => {
    const { host } = await seeded();
    host.policy = () => null; // the host takes the refused row now: the retry that opens the sync stores it
    const before = kept(host);
    const hostImport = host.ctx.api.activities.import;
    host.ctx.api.activities.import = async (rows: ActivityImport[]) => {
      const answer = await hostImport(rows);
      takeOver(host);
      return answer;
    };

    await expectStopped(runSyncAll(host.ctx, {}));
    expect(host.rows(), "the host stored the retried row of that call").toHaveLength(3);
    // The takeover is noticed at the next guarded host call (or renewal), not at the next storage write:
    // what was written right after the host's answer (that the retried row is stored, so it leaves the
    // refused list) is true. Everything after it is refused, and nothing is recorded as refused for the
    // rows that the refusals threw on.
    const after = kept(host);
    const refusedAfter = after[refusedKey("inv")] ?? "";
    expect(refusedAfter, "no row recorded as refused because of the stop").not.toMatch(
      /stopped|interrupted|D-3/
    );
    const changed = Object.keys({ ...before, ...after }).filter((k) => before[k] !== after[k]);
    expect(
      changed.filter((k) => k !== refusedKey("inv")),
      "the only other change is the reference of the retried row, which the host did store"
    ).toEqual(["t212_refs_inv_06"]);
    expect(after["t212_refs_inv_06"]).toBe('["t212-txn-D-BAD"]');
    expect(after[syncKey("inv")], "lastSync and watermark unchanged").toBe(before[syncKey("inv")]);

    host.ctx.api.activities.import = hostImport;
    release(host);
    const result = await runSyncAll(host.ctx, {});
    for (const a of result.perAccount) expect(a.error, a.log.join("\n")).toBeUndefined();
    expect(
      tallyStored(host),
      "each row once, though the losing sync stored one unrecorded"
    ).toEqual({
      rows: 4,
      duplicateKeys: 0,
    });
    expect(refusedIds(host)).toBe(0);
  });
});
