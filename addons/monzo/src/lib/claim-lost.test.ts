/**
 * What a sync or CSV import stores when its claim on the lock is taken from it midway (another tab
 * or device took over, or a laptop slept past the lease). The guarded ctx refuses the next write, and
 * the kit's `importStoredRows` and `saveUpdates` turn a throw into "these rows were not saved": these
 * tests prove that Monzo does not then record such rows as refused or move its ledger or watermark,
 * and that the next sync stores every row exactly once.
 */
import type { ActivityImport } from "@wealthfolio/addon-sdk";
import { SyncBusyError, type ImportLedger } from "@wf-addons/kit";
import { FakeWealthfolio, tallyStored } from "@wf-addons/kit/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  KEY_AUTHENTICATED_AT,
  KEY_EXPIRES_AT,
  KEY_IMPORTED_IDS,
  KEY_LAST_RESULT,
  KEY_LAST_RUN,
  KEY_LAST_SYNC,
  KEY_MAPPING,
  KEY_REFUSED,
  SECRET_ACCESS_TOKEN,
} from "../constants";
import { json, tx } from "../test-utils";
import type { MonzoTransaction } from "../types";
import { importCsvFiles } from "./csv-import";
import { runSync } from "./sync";

const ACC = "wf-1";
const CLAIM = "monzo_sync_claim";
const BAD = 777; // pence: the row the host refuses until `host.policy` is cleared
const isBad = (a: ActivityImport) => Number(a.amount) === 7.77;
const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

/** A connected add-on whose Monzo serves `list.items` (only what was created since the `since` asked for, unless `ignoreSince`). */
function setup() {
  const host = new FakeWealthfolio([{ id: ACC, name: "Monzo Current", currency: "GBP" }]);
  const list = { items: [] as MonzoTransaction[], onFetch: () => {}, ignoreSince: false };
  (host.ctx.api.network as { request: unknown }).request = async (req: { url: string }) => {
    const url = new URL(req.url);
    if (url.pathname === "/accounts") {
      const r = json(200, { accounts: [{ id: "acc_00001", type: "uk_retail" }] });
      return { status: r.status, headers: {}, body: r.body ?? "" };
    }
    list.onFetch();
    const since = url.searchParams.get("since");
    const from = since && !list.ignoreSince ? Date.parse(since) : 0;
    const r = json(200, { transactions: list.items.filter((t) => Date.parse(t.created) >= from) });
    return { status: r.status, headers: {}, body: r.body ?? "" };
  };
  host.secrets.set(SECRET_ACCESS_TOKEN, "acc");
  host.storage.set(KEY_EXPIRES_AT, String(Date.now() + 3_600_000));
  host.storage.set(KEY_AUTHENTICATED_AT, "0");
  host.storage.set(KEY_MAPPING, JSON.stringify({ acc_00001: ACC }));
  return { host, list };
}

/** Another tab writes its claim over ours. */
const takeOver = (host: FakeWealthfolio) =>
  host.storage.set(CLAIM, JSON.stringify({ owner: "another-tab", at: Date.now(), n: 1 }));
/** The other tab finished: the claim is free again. */
const release = (host: FakeWealthfolio) => host.storage.delete(CLAIM);

/** What the sync keeps in storage between runs (everything but the claim and the saved dashboard view). */
const kept = (host: FakeWealthfolio) => {
  const copy = new Map(host.storage);
  copy.delete(CLAIM);
  copy.delete(KEY_LAST_RESULT);
  return Object.fromEntries([...copy].sort(([a], [b]) => a.localeCompare(b)));
};
const ledgerOf = (host: FakeWealthfolio) =>
  JSON.parse(host.storage.get(KEY_IMPORTED_IDS) ?? "{}") as ImportLedger;
const refusedOf = (host: FakeWealthfolio) =>
  JSON.parse(host.storage.get(KEY_REFUSED) ?? '{"entries":[]}') as { entries: { id: string }[] };

describe("a sync whose claim is taken before its import", () => {
  it("stores nothing, keeps nothing, and says it stopped", async () => {
    const { host, list } = setup();
    list.items = [
      tx({ created: minutesAgo(30), amount: -350 }),
      tx({ created: minutesAgo(20), amount: -1200 }),
    ];
    list.onFetch = () => takeOver(host);
    const before = kept(host);

    const err = await runSync(host.ctx).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SyncBusyError);
    expect((err as Error).message).toMatch(/stopped/i);
    expect((err as SyncBusyError).retryAfterMs).toBeUndefined();
    expect(host.rows()).toHaveLength(0);
    expect(host.importCalls).toHaveLength(0);
    expect(kept(host), "no ledger, watermark, run time or refused list was written").toEqual(
      before
    );
    expect(JSON.parse(host.storage.get(CLAIM)!).owner, "the other tab's claim is left alone").toBe(
      "another-tab"
    );
  });
});

describe("a sync that loses its claim mid-import", () => {
  /** A first sync that stored 1 row and had the host refuse another, then a new transaction that arrives. */
  async function seeded() {
    const { host, list } = setup();
    const [coffee, bad] = [
      tx({ created: minutesAgo(50), amount: -350, description: "Coffee" }),
      tx({ created: minutesAgo(49), amount: -BAD, description: "Bad row" }),
    ];
    list.items = [coffee, bad];
    host.policy = (a) => (isBad(a) ? "Preparation failed" : null);
    await runSync(host.ctx);
    expect(host.rows()).toHaveLength(1);
    expect(refusedOf(host).entries.map((e) => e.id)).toEqual([bad.id]);
    expect(Object.keys(ledgerOf(host))).toEqual([coffee.id]);
    const lunch = tx({
      created: new Date(Date.now() + 1000).toISOString(),
      amount: -1200,
      description: "Lunch",
    });
    list.items = [coffee, bad, lunch];
    return { host, list, coffee, bad, lunch };
  }

  it("before the host call: leaves the refused list, ledger and watermark as they were, and the next sync stores each row once", async () => {
    const { host, list } = await seeded();
    host.policy = () => null; // the host would take the refused row now
    const before = kept(host);
    list.onFetch = () => takeOver(host);

    const err = await runSync(host.ctx).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SyncBusyError);
    expect((err as Error).message).toMatch(/stopped/i);
    expect(host.rows(), "nothing more stored").toHaveLength(1);
    expect(kept(host), "refused list, ledger, watermark and run time unchanged").toEqual(before);

    list.onFetch = () => {};
    release(host);
    const result = await runSync(host.ctx);
    expect(result.error).toBeUndefined();
    expect(host.rows()).toHaveLength(3);
    expect(tallyStored(host)).toEqual({ rows: 3, duplicateKeys: 0 });
    expect(host.storage.has(KEY_REFUSED), "the refused row was stored, so it left the list").toBe(
      false
    );
    expect(Object.keys(ledgerOf(host))).toHaveLength(3);
  });

  it("after the host stored the rows: records what the host stored, refuses the rewrite, moves no watermark, and the next sync finishes the job once", async () => {
    const { host, list, coffee } = await seeded();
    host.policy = () => null;
    // The coffee gained a note since: it is rewritten (saveMany) after the import call, and the claim is
    // taken while that import call is away.
    list.items = list.items.map((t) =>
      t.id === coffee.id ? { ...t, notes: "split with Sam" } : t
    );
    list.ignoreSince = true; // Monzo re-sends the day's rows, the changed one among them
    const before = kept(host);
    const commentBefore = host.rows()[0]!.comment;
    const hostImport = host.ctx.api.activities.import;
    host.ctx.api.activities.import = async (rows: ActivityImport[]) => {
      const answer = await hostImport(rows);
      takeOver(host);
      return answer;
    };

    const err = await runSync(host.ctx).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SyncBusyError);
    expect((err as Error).message).toMatch(/stopped/i);
    expect(host.rows(), "the host stored the two rows of that call").toHaveLength(3);
    // What the host stored is in the ledger (so nothing is sent twice), nothing else moved.
    expect(Object.keys(ledgerOf(host))).toHaveLength(3);
    const after = kept(host);
    for (const key of [KEY_LAST_SYNC, KEY_LAST_RUN]) expect(after[key], key).toBe(before[key]);
    expect(ledgerOf(host)[coffee.id], "the unrewritten row keeps its old entry").toEqual(
      JSON.parse(before[KEY_IMPORTED_IDS]!)[coffee.id]
    );
    expect(host.rows()[0]!.comment, "the rewrite was refused").toBe(commentBefore);

    host.ctx.api.activities.import = hostImport;
    release(host);
    const result = await runSync(host.ctx);
    expect(result.error).toBeUndefined();
    expect(tallyStored(host)).toEqual({ rows: 3, duplicateKeys: 0 });
    expect(host.rows()[0]!.comment).toBe(`${commentBefore} | Note: split with Sam`);
    expect(host.storage.has(KEY_REFUSED)).toBe(false);
  });
});

describe("a CSV import whose claim is taken before it imports", () => {
  it("stores nothing, records nothing, rejects as stopped, and a later import stores the rows once", async () => {
    const { host } = setup();
    const rows = [
      tx({ created: minutesAgo(30), amount: -350 }),
      tx({ created: minutesAgo(20), amount: -1200 }),
    ];
    const hostGetAll = host.ctx.api.activities.getAll;
    host.ctx.api.activities.getAll = async (accountId?: string) => {
      takeOver(host);
      return hostGetAll(accountId);
    };
    const before = kept(host);

    const err = await importCsvFiles(host.ctx, [
      { name: "a.csv", accountId: ACC, transactions: rows },
    ]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SyncBusyError);
    expect((err as Error).message).toMatch(/stopped/i);
    expect(host.rows()).toHaveLength(0);
    expect(kept(host)).toEqual(before);

    host.ctx.api.activities.getAll = hostGetAll;
    release(host);
    const [out] = await importCsvFiles(host.ctx, [
      { name: "a.csv", accountId: ACC, transactions: rows },
    ]);
    expect(out).toMatchObject({ imported: 2, duplicates: 0 });
    expect(tallyStored(host)).toEqual({ rows: 2, duplicateKeys: 0 });
  });
});

describe("a sync whose claim read fails before the import", () => {
  afterEach(() => vi.useRealTimers());

  /** 500 new transactions, and a host whose claim reads fail once `failing()` says so (armed when Monzo is asked). */
  function fiveHundred() {
    const { host, list } = setup();
    const base = Date.now() - 3 * 3_600_000;
    list.items = Array.from({ length: 500 }, (_, i) =>
      tx({ created: new Date(base + i * 1000).toISOString(), amount: -(100 + i) })
    );
    const gate = { armed: false, failing: () => true, reads: 0 };
    const getStorage = host.ctx.api.storage.get.bind(host.ctx.api.storage);
    host.ctx.api.storage.get = async (key: string) => {
      if (key === CLAIM && gate.armed && gate.failing()) {
        gate.reads++;
        throw new Error("Failed to fetch");
      }
      return getStorage(key);
    };
    list.onFetch = () => {
      gate.armed = true;
    };
    return { host, list, gate };
  }

  it("tries it again: all 500 are stored, none refused, none dropped", async () => {
    const { host, gate } = fiveHundred();
    let failed = false;
    gate.failing = () => !failed && (failed = true);

    const result = await runSync(host.ctx);
    expect(gate.reads, "one read failed").toBe(1);
    expect(result.error).toBeUndefined();
    expect(result.imported).toBe(500);
    expect(host.rows()).toHaveLength(500);
    expect(tallyStored(host)).toEqual({ rows: 500, duplicateKeys: 0 });
    expect(host.storage.has(KEY_REFUSED), "nothing refused").toBe(false);
    expect(Object.keys(ledgerOf(host))).toHaveLength(500);
  });

  it("when it keeps failing until the lease ends: records nothing, and the next sync stores all 500", async () => {
    vi.useFakeTimers();
    const { host, gate } = fiveHundred();
    const before = kept(host);
    const until = Date.now() + 3 * 60_000;
    gate.failing = () => Date.now() < until;

    const outcome = runSync(host.ctx).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    const err = await outcome;
    expect(err).toBeInstanceOf(SyncBusyError);
    expect((err as SyncBusyError).reason).toBe("lost");
    expect((err as Error).message).toMatch(/^Stopped partway/);
    expect(gate.reads).toBeGreaterThan(3);
    expect(host.rows()).toHaveLength(0);
    expect(host.importCalls).toHaveLength(0);
    expect(kept(host), "refused list, ledger and watermark unchanged").toEqual(before);
    expect(host.storage.has(CLAIM), "its own dead claim is released").toBe(false);

    gate.armed = false;
    const result = await runSync(host.ctx);
    expect(result.error).toBeUndefined();
    expect(host.rows()).toHaveLength(500);
    expect(tallyStored(host)).toEqual({ rows: 500, duplicateKeys: 0 });
    expect(host.storage.has(KEY_REFUSED)).toBe(false);
  });
});
