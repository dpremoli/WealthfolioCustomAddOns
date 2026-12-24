import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ActivityImport } from "@wealthfolio/addon-sdk";
import { FakeWealthfolio } from "@wf-addons/kit/testing";
import { ActivityImporter } from "../lib/importer";
import { KEYS, lastResultKey } from "../constants";
import { KNOWN_SPLITS } from "../lib/known-splits";
import { RefusedRowsStore } from "../lib/refused";
import { lock } from "../lib/sync-lock";
import { mapTransactionToActivity } from "../lib/mapper";
import { useSync, runSyncAll, fundExistingCardRows } from "./use-sync";

// --- helpers -------------------------------------------------------------

type Res = { status: number; headers: Record<string, string>; body: string };
type Req = {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  auth?: { type: string; secretKey: string };
};

function jsonResponse(body: unknown): Res {
  return { status: 200, headers: {}, body: JSON.stringify(body) };
}

function textResponse(body: string, status = 200): Res {
  return { status, headers: {}, body };
}

/** Handler behind `ctx.api.network.request`; each test replaces it with `net(...)`. */
type NetHandler = (url: string, req: Req) => Res | Promise<Res>;
let netHandler: NetHandler = (url) => routeFetch(url);
function net(h: NetHandler) {
  netHandler = h;
}

const ORDER = {
  order: {
    id: 1,
    side: "BUY",
    currency: "USD",
    instrument: { ticker: "AAPL_US_EQ", isin: "US0378331005", name: "Apple Inc" },
  },
  fill: { type: "TRADE", filledAt: "2026-04-01T10:00:00.000Z", price: 100, quantity: 2 },
};

function routeFetch(url: string): Res {
  if (url.includes("/orders")) return jsonResponse({ items: [ORDER], nextPagePath: null });
  return jsonResponse({ items: [], nextPagePath: null }); // dividends + transactions empty
}

/** The ids a connection recorded as imported: its shard keys (plus any left in the legacy state). */
function refsOf(storage: Map<string, string>, id: string): string[] {
  const out: string[] = JSON.parse(storage.get(`t212_sync_${id}`) ?? "{}").importedRefs ?? [];
  for (const [k, v] of storage) if (k.startsWith(`t212_refs_${id}_`)) out.push(...(JSON.parse(v) as string[]));
  return out;
}
const dividendsOf = (storage: Map<string, string>, id: string) => JSON.parse(storage.get(`t212_divs_${id}`) ?? "{}");

interface Conn {
  id: string;
  name: string;
  accountId: string;
  needsCredentials?: boolean;
  trackingMode?: "TRANSACTIONS" | "HOLDINGS";
  kind?: "invest" | "isa";
}

type SyncStateMap = Record<string, { lastSync: string | null; importedRefs: string[] }>;

function makeCtx(opts: {
  connections?: Conn[];
  checkImport?: (a: ActivityImport[]) => Promise<ActivityImport[]>;
  searchTicker?: () => Promise<unknown[]>;
  syncStates?: SyncStateMap;
  existingAccounts?: { id: string; providerAccountId?: string; trackingMode?: string }[];
  existingActivities?: { id: string }[];
  existingSnapshots?: { snapshotDate: string }[];
  holdings?: unknown[] | (() => unknown[]);
  /** The account holds what was imported too (the split repair reads it back). */
  accountKeepsImports?: boolean;
}) {
  const connections = opts.connections ?? [
    { id: "c1", name: "Trading 212 (Invest)", accountId: "acc-1" },
  ];

  const storage = new Map<string, string>([
    ["t212_settings", JSON.stringify({ env: "demo" })],
    ["t212_connections", JSON.stringify(connections)],
  ]);

  // Pre-populate per-connection sync states. Defaults to a past lastSync so existing
  // tests drive the JSON incremental path without needing to mock the export endpoints.
  // Pass syncStates: { c1: { lastSync: null, importedRefs: [] } } to trigger CSV path.
  for (const conn of connections) {
    const state = opts.syncStates?.[conn.id] ?? {
      lastSync: "2026-01-01T00:00:00.000Z",
      importedRefs: [],
    };
    storage.set(`t212_sync_${conn.id}`, JSON.stringify(state));
  }

  // Credentials live in the keyring as base64(keyId:secret), one secret per connection.
  const secrets = new Map<string, string>(
    connections.filter((c) => !c.needsCredentials).map((c) => [`t212_auth_${c.id}`, btoa(`kid-${c.id}:sec`)]),
  );

  const networkRequest = vi.fn(async (req: Req) => netHandler(req.url, req));

  const importFn = vi.fn(async (acts: ActivityImport[]) => ({
    summary: { imported: acts.length, skipped: 0, duplicates: 0 },
  }));
  const searchTicker = vi.fn(opts.searchTicker ?? (async () => [{ symbol: "AAPL", score: 1 }]));

  // Linked Wealthfolio accounts exist (ids match the connections), unless a test
  // overrides existingAccounts to simulate a deleted/stale link.
  const existingAccounts =
    opts.existingAccounts ?? connections.map((c) => ({ id: c.accountId, providerAccountId: "" }));
  const accountsCreate = vi.fn(async () => ({ id: "acc-new" }));

  const snapshotsSave = vi.fn(
    async (_accountId: string, _holdings: unknown, _cash: Record<string, string>) => {},
  );
  const snapshotsDelete = vi.fn(async (_accountId: string, _date: string) => {});
  const activitiesSaveMany = vi.fn(async (_req: { deleteIds?: string[] }) => ({}));

  return {
    ctx: {
      api: {
        storage: {
          get: async (k: string) => storage.get(k) ?? null,
          set: async (k: string, v: string) => void storage.set(k, v),
          delete: async (k: string) => void storage.delete(k),
        },
        secrets: {
          get: async (k: string) => secrets.get(k) ?? null,
          set: async (k: string, v: string) => void secrets.set(k, v),
          delete: async (k: string) => void secrets.delete(k),
        },
        network: { request: networkRequest },
        market: { searchTicker },
        accounts: {
          getAll: async () => existingAccounts,
          create: accountsCreate,
        },
        activities: {
          checkImport: opts.checkImport ?? (async (a: ActivityImport[]) => a),
          import: importFn,
          getAll: async () => [
            ...(opts.existingActivities ?? []),
            ...(opts.accountKeepsImports
              ? importFn.mock.calls.flatMap((c) => c[0]).map((a) => ({ ...a, assetSymbol: a.symbol }))
              : []),
          ],
          saveMany: activitiesSaveMany,
        },
        snapshots: {
          getAll: async () => opts.existingSnapshots ?? [],
          save: snapshotsSave,
          delete: snapshotsDelete,
        },
        portfolio: {
          getHoldings: async () => (typeof opts.holdings === "function" ? opts.holdings() : (opts.holdings ?? [])),
        },
      },
    },
    storage,
    secrets,
    networkRequest,
    importFn,
    searchTicker,
    accountsCreate,
    snapshotsSave,
    snapshotsDelete,
    activitiesSaveMany,
  };
}

// --- tests ---------------------------------------------------------------

describe("useSync — JSON incremental path", () => {
  beforeEach(() => {
    net((url) => routeFetch(url));
  });

  it("imports new activities and records the per-connection watermark", async () => {
    const { ctx, storage, importFn } = makeCtx({});
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { result } = renderHook(() => useSync(ctx as any));

    await act(async () => {
      await result.current.syncAll();
    });

    expect(result.current.error).toBeNull();
    expect(result.current.results?.totals).toEqual({
      imported: 1,
      duplicates: 0,
      unresolved: 0,
    });
    expect(result.current.results?.perAccount[0].accountId).toBe("acc-1");
    expect(importFn).toHaveBeenCalledTimes(1);

    const state = JSON.parse(storage.get("t212_sync_c1")!);
    expect(state.lastSync).toBeTruthy();
    expect(refsOf(storage, "c1")).toContain("t212-order-1");

    // Verbose log is captured for the UI.
    const lg = result.current.results!.perAccount[0].log.join("\n");
    expect(lg).toContain("Incremental sync");
    expect(lg).toContain("Mapped 1 activities");
    expect(lg).toContain("1 imported");

    // Structured fields the new UI consumes: per-type breakdown, finishedAt timestamp.
    const r = result.current.results!.perAccount[0];
    expect(r.breakdown).toEqual({ BUY: 1 });
    expect(r.finishedAt).toBeTruthy();
    // Live step timeline is accumulated and the last step marked done.
    expect(result.current.steps.length).toBeGreaterThan(0);
    expect(result.current.steps[result.current.steps.length - 1].status).toBe("done");
  });

  it("pins a trade to the listing the resolver chose, as an equity (same asset as HOLDINGS)", async () => {
    const { ctx, importFn } = makeCtx({
      searchTicker: async () => [{ symbol: "AAPL", score: 1, exchangeMic: "XNAS", quoteType: "EQUITY" }],
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { result } = renderHook(() => useSync(ctx as any));
    await act(async () => {
      await result.current.syncAll();
    });
    expect(importFn.mock.calls[0][0][0]).toMatchObject({ symbol: "AAPL", exchangeMic: "XNAS", instrumentType: "EQUITY" });
  });

  it("adaptively halves batches the backend rejects, importing everything", async () => {
    // 120 distinct orders, sent as one chunk; the simulated backend limit of 10 makes the
    // importer halve it until every call is accepted.
    const orders = Array.from({ length: 120 }, (_, i) => ({
      order: {
        id: i + 1,
        side: "BUY",
        currency: "USD",
        instrument: { ticker: "AAPL_US_EQ", isin: "US0378331005", name: "Apple Inc" },
      },
      fill: { type: "TRADE", filledAt: "2026-04-01T10:00:00.000Z", price: 100, quantity: 1 },
    }));

    net(async (url: string) => {
        if (String(url).includes("/orders"))
          return jsonResponse({ items: orders, nextPagePath: null });
        return jsonResponse({ items: [], nextPagePath: null });
      });

    // Simulate Wealthfolio rejecting any batch larger than 10.
    const { ctx, importFn } = makeCtx({
      checkImport: async (a) => {
        if (a.length > 10) throw new Error("Unprocessable Entity");
        return a;
      },
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { result } = renderHook(() => useSync(ctx as any));

    await act(async () => {
      await result.current.syncAll();
    });

    expect(result.current.error).toBeNull();
    expect(result.current.results?.totals.imported).toBe(120);
    // 120 → 60 → 30 → 15 → 8 + 7: sixteen accepted calls of at most 10 rows.
    expect(importFn).toHaveBeenCalledTimes(16);
    expect(Math.max(...importFn.mock.calls.map((c) => c[0].length))).toBeLessThanOrEqual(10);
  });

  it("reports each trade the host refuses (no abort) and flags the holdings as wrong", async () => {
    const orders = Array.from({ length: 5 }, (_, i) => ({
      order: {
        id: i + 1,
        side: "BUY",
        currency: "USD",
        instrument: { ticker: "AAPL_US_EQ", isin: "US0378331005", name: "Apple Inc" },
      },
      fill: { type: "TRADE", filledAt: "2026-04-01T10:00:00.000Z", price: 100, quantity: 1 },
    }));
    net(async (url: string) => {
        if (String(url).includes("/orders"))
          return jsonResponse({ items: orders, nextPagePath: null });
        return jsonResponse({ items: [], nextPagePath: null });
      });

    // checkImport always rejects, even a single row → genuine per-row failure.
    const { ctx } = makeCtx({
      checkImport: async () => {
        throw new Error("Unprocessable Entity");
      },
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { result } = renderHook(() => useSync(ctx as any));

    await act(async () => {
      await result.current.syncAll();
    });

    const r = result.current.results!.perAccount[0];
    // The host refuses all five: they wait in the refused list (retried every sync) and the error stays.
    expect(r.error).toMatch(/^5 rows are refused by Wealthfolio and retried on every sync \(see the log\)/);
    const notImported = r.log.filter((l) => l.startsWith("Not imported: BUY 2026-04-01 AAPL"));
    expect(notImported).toHaveLength(5);
    expect(notImported[0]).toMatch(/\(t212-order-1\): checkImport refused it: Unprocessable Entity/);
  });

  it("skips activities the account already holds without importing", async () => {
    const { ctx, importFn } = makeCtx({
      existingActivities: [
        {
          id: "existing",
          activityType: "BUY",
          date: "2026-04-01T10:00:00.000Z",
          quantity: "2",
          unitPrice: "100",
          currency: "USD",
          comment: "Apple Inc",
          assetSymbol: "AAPL",
        } as { id: string },
      ],
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { result } = renderHook(() => useSync(ctx as any));

    await act(async () => {
      await result.current.syncAll();
    });

    expect(result.current.results?.perAccount[0]).toMatchObject({
      imported: 0,
      duplicates: 1,
      unresolved: 0,
    });
    expect(importFn).not.toHaveBeenCalled();
  });

  it("imports genuine identical same-day deposits even though checkImport flags them", async () => {
    const dep = (reference: string) => ({
      type: "DEPOSIT",
      amount: 50,
      currency: "GBP",
      dateTime: "2026-04-02T09:00:00.000Z",
      reference,
    });
    net((url) =>
      url.includes("/transactions")
        ? jsonResponse({ items: [dep("D1"), dep("D2")], nextPagePath: null })
        : jsonResponse({ items: [], nextPagePath: null }),
    );
    const { ctx, importFn } = makeCtx({
      checkImport: async (a) => a.map((x, i) => (i > 0 ? { ...x, duplicateOfId: "content-hash" } : x)),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { result } = renderHook(() => useSync(ctx as any));
    await act(async () => {
      await result.current.syncAll();
    });
    const imported = importFn.mock.calls.flatMap((c) => c[0]);
    expect(imported.map((a) => a.id)).toEqual(["t212-txn-D1", "t212-txn-D2"]);
    // Only the row Wealthfolio would drop as a duplicate is forced, and its marker is taken off.
    expect(imported.map((a) => a.forceImport)).toEqual([false, true]);
    expect(imported.some((a) => a.duplicateOfId || a.duplicateOfLineNumber != null)).toBe(false);
  });

  it("isolates imported refs per connection (same order id in two accounts)", async () => {
    const { ctx, storage, importFn, searchTicker } = makeCtx({
      connections: [
        { id: "c1", name: "Invest", accountId: "acc-1" },
        { id: "c2", name: "ISA", accountId: "acc-2" },
      ],
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { result } = renderHook(() => useSync(ctx as any));

    await act(async () => {
      await result.current.syncAll();
    });

    // Both accounts import the same order id 1 — neither blocks the other.
    expect(result.current.results?.totals.imported).toBe(2);
    const acctIds = importFn.mock.calls.map((c) => c[0][0].accountId);
    expect(acctIds).toContain("acc-1");
    expect(acctIds).toContain("acc-2");

    expect(refsOf(storage, "c1")).toContain("t212-order-1");
    expect(refsOf(storage, "c2")).toContain("t212-order-1");

    // Shared symbol map is resolved once (cache hit on the 2nd account).
    expect(searchTicker).toHaveBeenCalledTimes(1);
    expect(storage.get("t212_symbol_map_v6")).toContain("AAPL");
  });

  it("one failing key does not abort the others", async () => {
    const { ctx } = makeCtx({
      connections: [
        { id: "c1", name: "Invest", accountId: "acc-1" },
        { id: "c2", name: "ISA", accountId: "acc-2" },
      ],
    });
    // Trading 212 rejects the first connection's key (401); the second still syncs.
    let call = 0;
    net(async (url: string) => {
        call++;
        if (call === 1) return textResponse("bad key", 401);
        return routeFetch(String(url));
      });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { result } = renderHook(() => useSync(ctx as any));
    await act(async () => {
      await result.current.syncAll();
    });

    const [first, second] = result.current.results!.perAccount;
    expect(first.error).toBeTruthy();
    expect(second.error).toBeUndefined();
    expect(second.imported).toBe(1);
  });
});

// --- CSV export / hybrid path -------------------------------------------

const CSV_HDR =
  "Action,Time,ISIN,Ticker,Name,No. of shares,Price / share,Currency (Price / share)," +
  "Exchange rate,Total,Currency (Total),Withholding tax,Currency (Withholding tax)," +
  "Charge amount,Currency (Charge amount),Notes,ID," +
  "Currency conversion fee,Currency (Currency conversion fee)";

const CSV_DEPOSIT_ROW =
  "Deposit,2025-01-01T08:00:00.000Z,,,,,,,,1000,GBP,0,GBP,0,GBP,,DEP1,0,GBP";

const SAMPLE_CSV = `${CSV_HDR}\n${CSV_DEPOSIT_ROW}`;

const FINISHED_REPORT = {
  reportId: 1,
  status: "Finished",
  downloadLink: "https://test.amazonaws.com/export.csv",
  timeFrom: "2020-01-01T00:00:00Z",
  timeTo: "2026-12-31T00:00:00Z",
  dataIncluded: {
    includeDividends: true,
    includeInterest: true,
    includeOrders: true,
    includeTransactions: true,
  },
};

describe("useSync — CSV export / hybrid path", () => {
  it("walks back in one-year windows, stopping after empty windows", async () => {
    // A finished report covers every requested window, so each runExport reuses it
    // immediately (no poll). The relay returns data for the first window and an empty
    // (header-only) CSV after, so the backfill stops once two windows come back empty.
    let downloadCount = 0;
    net(async (url: string) => {
        const u = String(url);
        if (u.includes("amazonaws.com")) {
          downloadCount++;
          return textResponse((downloadCount === 1 ? SAMPLE_CSV : CSV_HDR));
        }
        if (u.includes("/exports")) {
          return jsonResponse([FINISHED_REPORT]); // covers all windows → reused
        }
        return routeFetch(u);
      });

    const { ctx, importFn, storage } = makeCtx({
      syncStates: { c1: { lastSync: null, importedRefs: [] } },
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { result } = renderHook(() => useSync(ctx as any));

    await act(async () => {
      await result.current.syncAll();
    });

    expect(result.current.error).toBeNull();
    expect(importFn).toHaveBeenCalledTimes(1);
    expect(result.current.results?.totals.imported).toBe(1);
    // First window had data; the next two were empty → walk stopped (3 downloads).
    expect(downloadCount).toBe(3);

    const state = JSON.parse(storage.get("t212_sync_c1")!);
    expect(state.lastSync).toBeTruthy();
    expect(state.backfillStartedAt).toBeNull();
    expect(refsOf(storage, "c1")).toContain("t212-txn-DEP1");
  });

  it("routes card spending to a dedicated CASH card account when extraction is on", async () => {
    const CARD_HDR = "Action,Time,Total,Currency (Total),Merchant name,Merchant category,ID";
    const CARD_ROW = "Card debit,2025-06-01T10:00:00.000Z,-12.34,GBP,SAINSBURYS,RETAIL_STORES,CARD1";
    const CARD_CSV = `${CARD_HDR}\n${CARD_ROW}`;
    let downloadCount = 0;
    net(async (url: string) => {
        const u = String(url);
        if (u.includes("account/summary")) return jsonResponse({ id: 99, currency: "GBP" });
        if (u.includes("amazonaws.com")) {
          downloadCount++;
          return textResponse((downloadCount === 1 ? CARD_CSV : CARD_HDR));
        }
        if (u.includes("/exports")) return jsonResponse([FINISHED_REPORT]);
        return routeFetch(u);
      });

    const { ctx, importFn, accountsCreate, storage } = makeCtx({
      syncStates: { c1: { lastSync: null, importedRefs: [] } },
    });
    // Enable card extraction in the shared settings.
    storage.set("t212_settings", JSON.stringify({ env: "demo", extractCard: true }));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { result } = renderHook(() => useSync(ctx as any));

    await act(async () => {
      await result.current.syncAll();
    });

    expect(result.current.error).toBeNull();
    // A CASH card account was created, deduped by the `${id}-card` providerAccountId.
    const createArgs = accountsCreate.mock.calls as unknown as Array<
      [{ providerAccountId?: string; accountType?: string }]
    >;
    const cardCreate = createArgs.map((c) => c[0]).find((a) => a?.providerAccountId === "99-card");
    expect(cardCreate).toBeTruthy();
    expect(cardCreate!.accountType).toBe("CASH");
    // The card row was imported to the card account (id "acc-new") with the mapped category.
    const imported = importFn.mock.calls.flatMap((c) => c[0]);
    const card = imported.find((a) => a.id === "t212-txn-CARD1");
    expect(card).toBeTruthy();
    expect(card!.accountId).toBe("acc-new");
    expect(card!.activityType).toBe("WITHDRAWAL");
    expect(card!.comment).toBe("SAINSBURYS · Shopping");
    // The connection now records its linked card account, and the card watermark is set.
    const conns = JSON.parse(storage.get("t212_connections")!);
    expect(conns[0].cardAccountId).toBe("acc-new");
    expect(JSON.parse(storage.get("t212_sync_c1")!).cardLastSync).toBeTruthy();
  });

  it("checkpoints each window and resumes (no lastSync) when interrupted mid-backfill", async () => {
    // Window 0 downloads data; window 1's download fails → backfill breaks after
    // importing window 0. lastSync must stay null and a checkpoint must be saved.
    let downloadCount = 0;
    net(async (url: string) => {
        const u = String(url);
        if (u.includes("amazonaws.com")) {
          downloadCount++;
          if (downloadCount === 1) {
            return textResponse(SAMPLE_CSV);
          }
          return textResponse("boom", 500);
        }
        if (u.includes("/exports")) return jsonResponse([FINISHED_REPORT]);
        return routeFetch(u);
      });

    const { ctx, importFn, storage } = makeCtx({
      syncStates: { c1: { lastSync: null, importedRefs: [] } },
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { result } = renderHook(() => useSync(ctx as any));

    await act(async () => {
      await result.current.syncAll();
    });

    // The backfill's start is kept for the resume, so its final watermark covers the gap.
    expect(JSON.parse(storage.get("t212_sync_c1")!).backfillStartedAt).toBeTruthy();

    // Window 0's single activity was imported and its refs persisted.
    expect(importFn).toHaveBeenCalledTimes(1);
    expect(result.current.results?.totals.imported).toBe(1);

    const state = JSON.parse(storage.get("t212_sync_c1")!);
    expect(state.lastSync).toBeNull(); // backfill incomplete → not finalized
    expect(state.backfillCheckpoint).toBeTruthy(); // resume point saved
    expect(refsOf(storage, "c1")).toContain("t212-txn-DEP1");
  });

  it("a resumed backfill sets the watermark to when the backfill first started", async () => {
    net(async (url: string) => {
      if (url.includes("amazonaws.com")) return textResponse(CSV_HDR); // no older history
      if (url.includes("/exports")) return jsonResponse([FINISHED_REPORT]);
      return routeFetch(url);
    });
    const started = "2026-03-01T00:00:00.000Z";
    const { ctx, storage } = makeCtx({
      syncStates: {
        c1: {
          lastSync: null,
          importedRefs: [],
          backfillCheckpoint: "2025-03-01T00:00:00.000Z",
          backfillStartedAt: started,
        } as SyncStateMap[string],
      },
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { result } = renderHook(() => useSync(ctx as any));
    await act(async () => {
      await result.current.syncAll();
    });
    const state = JSON.parse(storage.get("t212_sync_c1")!);
    expect(state.lastSync).toBe(started);
    expect(state.backfillCheckpoint).toBeNull();
    expect(state.backfillStartedAt).toBeNull();
  });

  it("recreates a deleted Wealthfolio account, re-links, and imports into the new id", async () => {
    let downloadCount = 0;
    net(async (url: string) => {
        const u = String(url);
        if (u.includes("account/summary")) return jsonResponse({ id: 99, currency: "GBP" });
        if (u.includes("amazonaws.com")) {
          downloadCount++;
          return textResponse((downloadCount === 1 ? SAMPLE_CSV : CSV_HDR));
        }
        if (u.includes("/exports")) return jsonResponse([FINISHED_REPORT]);
        return routeFetch(u);
      });

    // The linked account "acc-1" no longer exists in Wealthfolio.
    const { ctx, importFn, accountsCreate, storage } = makeCtx({
      existingAccounts: [],
      syncStates: { c1: { lastSync: "2026-01-01T00:00:00.000Z", importedRefs: [] } },
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { result } = renderHook(() => useSync(ctx as any));

    await act(async () => {
      await result.current.syncAll();
    });

    expect(result.current.error).toBeNull();
    expect(accountsCreate).toHaveBeenCalledTimes(1);
    // Imported into the freshly created account id, not the stale one.
    expect(importFn).toHaveBeenCalledTimes(1);
    expect(importFn.mock.calls[0][0][0].accountId).toBe("acc-new");
    // Connection was re-linked to the new account id.
    expect(JSON.parse(storage.get("t212_connections")!)[0].accountId).toBe("acc-new");
    const lg = result.current.results!.perAccount[0].log.join("\n");
    expect(lg).toContain("Linked Wealthfolio account not found");
  });

  it("falls back to JSON paging when the export fails", async () => {
    net(async (url: string, req: Req) => {
        const u = String(url);
        const method = (req.method ?? "GET").toUpperCase();

        if (u.includes("/exports") && method === "GET") {
          return jsonResponse([]); // no existing reports
        }
        if (u.includes("/exports") && method === "POST") {
          // Simulate export service error → runExport throws → fallback to JSON
          return textResponse("Error", 500);
        }
        return routeFetch(u); // JSON paging returns the ORDER fixture
      });

    const { ctx, importFn } = makeCtx({
      syncStates: { c1: { lastSync: null, importedRefs: [] } },
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { result } = renderHook(() => useSync(ctx as any));

    await act(async () => {
      await result.current.syncAll();
    });

    expect(result.current.error).toBeNull();
    // JSON fallback imported the ORDER fixture
    expect(importFn).toHaveBeenCalledTimes(1);
    expect(result.current.results?.totals.imported).toBe(1);
  });
});

// --- HOLDINGS mode + tracking-mode drift --------------------------------

const POSITION = {
  instrument: { ticker: "AAPL_US_EQ", isin: "US0378331005", name: "Apple Inc", currency: "USD" },
  quantity: 3,
  averagePricePaid: 150,
};

function routeHoldingsFetch(url: string): Res {
  const u = String(url);
  if (u.includes("account/summary"))
    return jsonResponse({
      id: 1,
      currency: "GBP",
      cash: { availableToTrade: 250, reservedForOrders: 40, inPies: 10.5 },
    });
  if (u.includes("/positions")) return jsonResponse([POSITION]);
  return jsonResponse([]);
}

describe("useSync — HOLDINGS mode", () => {
  it("writes a positions/cash snapshot and skips activity import", async () => {
    net((url) => routeHoldingsFetch(url));

    const { ctx, importFn, snapshotsSave, storage } = makeCtx({
      connections: [
        { id: "c1", name: "Invest", accountId: "acc-1", trackingMode: "HOLDINGS" },
      ],
      existingAccounts: [{ id: "acc-1", trackingMode: "HOLDINGS" }],
      syncStates: { c1: { lastSync: null, importedRefs: [] } },
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { result } = renderHook(() => useSync(ctx as any));

    await act(async () => {
      await result.current.syncAll();
    });

    expect(result.current.error).toBeNull();
    expect(importFn).not.toHaveBeenCalled();
    expect(snapshotsSave).toHaveBeenCalledTimes(1);

    const [accountId, holdings, cash] = snapshotsSave.mock.calls[0];
    expect(accountId).toBe("acc-1");
    expect(holdings).toEqual([
      { symbol: "AAPL", quantity: "3", currency: "USD", averageCost: "150", name: "Apple Inc" },
    ]);
    // Free cash + cash reserved for pending orders + uninvested cash in pies.
    expect(cash).toEqual({ GBP: "300.5" });

    expect(result.current.results?.totals.imported).toBe(1);
    expect(JSON.parse(storage.get("t212_sync_c1")!).lastSync).toBeTruthy();
  });

  it("enriches a bare-ticker position from instruments metadata to pick the right currency", async () => {
    // /positions carries only a ticker (no instrument); /instruments supplies the
    // USD currency, which must steer the resolver away from the MXN cross-listing.
    net(async (url: string) => {
        const u = String(url);
        if (u.includes("account/summary"))
          return jsonResponse({ id: 1, currency: "EUR", cash: { availableToTrade: 0 } });
        if (u.includes("/positions")) return jsonResponse([{ ticker: "TSM_US_EQ", quantity: 2 }]);
        if (u.includes("/instruments"))
          return jsonResponse([
            { ticker: "TSM_US_EQ", isin: "US8740391003", name: "Taiwan Semiconductor", currencyCode: "USD" },
          ]);
        return jsonResponse([]);
      });

    const { ctx, snapshotsSave } = makeCtx({
      connections: [
        { id: "c1", name: "Invest", accountId: "acc-1", trackingMode: "HOLDINGS" },
      ],
      existingAccounts: [{ id: "acc-1", trackingMode: "HOLDINGS" }],
      syncStates: { c1: { lastSync: null, importedRefs: [] } },
      // ISIN search returns both listings; the USD currency must win over score.
      searchTicker: async () => [
        { symbol: "TSMN", score: 9, currency: "MXN" },
        { symbol: "TSM", score: 5, currency: "USD" },
      ],
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { result } = renderHook(() => useSync(ctx as any));

    await act(async () => {
      await result.current.syncAll();
    });

    const [, holdings] = snapshotsSave.mock.calls[0];
    expect((holdings as { symbol: string }[])[0].symbol).toBe("TSM");
  });

  it("also extracts card transactions in HOLDINGS mode when enabled", async () => {
    const CARD_HDR = "Action,Time,Total,Currency (Total),Merchant name,Merchant category,ID";
    const CARD_ROW = "Card debit,2025-06-01T10:00:00.000Z,-12.34,GBP,SAINSBURYS,RETAIL_STORES,CARD1";
    let downloadCount = 0;
    net(async (url: string) => {
        const u = String(url);
        if (u.includes("account/summary"))
          return jsonResponse({ id: 1, currency: "GBP", cash: { availableToTrade: 250 } });
        if (u.includes("/positions")) return jsonResponse([POSITION]);
        if (u.includes("amazonaws.com")) {
          downloadCount++;
          return textResponse((downloadCount === 1 ? `${CARD_HDR}\n${CARD_ROW}` : CARD_HDR));
        }
        if (u.includes("/exports")) return jsonResponse([FINISHED_REPORT]);
        return jsonResponse([]);
      });

    const { ctx, importFn, snapshotsSave, accountsCreate, storage } = makeCtx({
      connections: [
        { id: "c1", name: "Invest", accountId: "acc-1", trackingMode: "HOLDINGS" },
      ],
      existingAccounts: [{ id: "acc-1", trackingMode: "HOLDINGS" }],
      syncStates: { c1: { lastSync: null, importedRefs: [] } },
    });
    storage.set("t212_settings", JSON.stringify({ env: "demo", extractCard: true }));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { result } = renderHook(() => useSync(ctx as any));

    await act(async () => {
      await result.current.syncAll();
    });

    expect(result.current.error).toBeNull();
    // Snapshot still written for the investing account…
    expect(snapshotsSave).toHaveBeenCalledTimes(1);
    // …and the card row imported to the dedicated CASH card account.
    const createArgs = accountsCreate.mock.calls as unknown as Array<
      [{ providerAccountId?: string; accountType?: string }]
    >;
    expect(createArgs.map((c) => c[0]).find((a) => a?.providerAccountId === "1-card")?.accountType).toBe("CASH");
    const card = importFn.mock.calls.flatMap((c) => c[0]).find((a) => a.id === "t212-txn-CARD1");
    expect(card).toBeTruthy();
    expect(card!.accountId).toBe("acc-new");
    expect(card!.comment).toBe("SAINSBURYS · Shopping");
    // The purchase is funded from the investing account in the same import call, so Wealthfolio
    // links the transfer pair and both balances match Trading 212.
    const call = importFn.mock.calls.find((c) => c[0].some((a) => a.id === "t212-txn-CARD1"))![0];
    expect(call.map((a) => [a.id, a.accountId, a.activityType, a.amount])).toEqual([
      ["t212-txn-CARD1", "acc-new", "WITHDRAWAL", 12.34],
      ["t212-txn-CARD1-fund-out", "acc-1", "TRANSFER_OUT", 12.34],
      ["t212-txn-CARD1-fund-in", "acc-new", "TRANSFER_IN", 12.34],
    ]);
    expect(JSON.parse(storage.get("t212_sync_c1")!).cardLastSync).toBeTruthy();
    // HOLDINGS breakdown surfaces Holdings + Card so the Summary tab isn't greyed out.
    const r = result.current.results!.perAccount[0];
    expect(r.breakdown).toEqual({ Holdings: 1, Card: 1 });
  });

  it("skips card extraction entirely for an ISA connection", async () => {
    // ISA returns a snapshot but the export endpoint should never be hit, and no
    // "<name> Card" account should be created.
    let exportCalls = 0;
    net(async (url: string) => {
        const u = String(url);
        if (u.includes("/exports") || u.includes("amazonaws.com")) {
          exportCalls++;
          return jsonResponse([]);
        }
        return routeHoldingsFetch(u);
      });

    const { ctx, accountsCreate, storage } = makeCtx({
      connections: [
        { id: "c1", name: "ISA", accountId: "acc-1", trackingMode: "HOLDINGS", kind: "isa" },
      ],
      existingAccounts: [{ id: "acc-1", trackingMode: "HOLDINGS" }],
      syncStates: { c1: { lastSync: null, importedRefs: [] } },
    });
    storage.set("t212_settings", JSON.stringify({ env: "demo", extractCard: true }));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { result } = renderHook(() => useSync(ctx as any));

    await act(async () => {
      await result.current.syncAll();
    });

    expect(result.current.error).toBeNull();
    expect(exportCalls).toBe(0);
    // No "*-card" account was created for the ISA.
    const createArgs = accountsCreate.mock.calls as unknown as Array<[{ providerAccountId?: string }]>;
    const cardCreate = createArgs.map((c) => c[0]).find((a) => a?.providerAccountId?.endsWith("-card"));
    expect(cardCreate).toBeUndefined();
    const lg = result.current.results!.perAccount[0].log.join("\n");
    expect(lg).toContain("ISA accounts don't have a card");
  });

  it("marks card history done when the backfill finds no rows, so it is not walked again", async () => {
    // An account with no card spending: every window is empty. Advancing the watermark stops
    // later syncs repeating the slow multi-year export walk; new rows are still fetched from it.
    net(async (url: string) => {
        const u = String(url);
        if (u.includes("account/summary"))
          return jsonResponse({ id: 1, currency: "GBP", cash: { availableToTrade: 0 } });
        if (u.includes("/positions")) return jsonResponse([]);
        if (u.includes("amazonaws.com")) {
          return textResponse(CSV_HDR); // header-only — zero rows every window
        }
        if (u.includes("/exports")) return jsonResponse([FINISHED_REPORT]);
        return jsonResponse([]);
      });

    const { ctx, storage } = makeCtx({
      connections: [
        { id: "c1", name: "Invest", accountId: "acc-1", trackingMode: "HOLDINGS" },
      ],
      existingAccounts: [{ id: "acc-1", trackingMode: "HOLDINGS" }],
      syncStates: { c1: { lastSync: null, importedRefs: [] } },
    });
    storage.set("t212_settings", JSON.stringify({ env: "demo", extractCard: true }));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { result } = renderHook(() => useSync(ctx as any));

    await act(async () => {
      await result.current.syncAll();
    });

    expect(result.current.error).toBeNull();
    expect(JSON.parse(storage.get("t212_sync_c1")!).cardLastSync).toBeTruthy();

    // A sync straight after does not export card history again.
    const requests = (ctx.api.network.request as ReturnType<typeof vi.fn>).mock.calls.length;
    await act(async () => {
      await result.current.syncAll();
    });
    const exportCalls = (ctx.api.network.request as ReturnType<typeof vi.fn>).mock.calls
      .slice(requests)
      .filter(([req]) => String(req.url).includes("/exports"));
    expect(exportCalls).toHaveLength(0);
    expect(result.current.results!.perAccount[0].log.join("\n")).toMatch(/Card history refreshed \d+ min ago/);
  });

  it("requests a card top-up export without listing the exports first", async () => {
    // Trading 212 allows one list call a minute: spending it before the request would leave the
    // wait for the export (which polls the same list) stuck for that minute.
    const calls: string[] = [];
    net(async (url: string, req: Req) => {
      const u = String(url);
      if (u.includes("/exports")) {
        calls.push((req.method ?? "GET").toUpperCase());
        return textResponse("Error", 500);
      }
      return routeHoldingsFetch(u);
    });
    const twoDaysAgo = new Date(Date.now() - 48 * 3600_000).toISOString();
    const { ctx, storage } = makeCtx({
      connections: [{ id: "c1", name: "Invest", accountId: "acc-1", trackingMode: "HOLDINGS" }],
      existingAccounts: [{ id: "acc-1", trackingMode: "HOLDINGS" }],
      syncStates: { c1: { lastSync: twoDaysAgo, importedRefs: [] } },
    });
    storage.set("t212_sync_c1", JSON.stringify({ lastSync: twoDaysAgo, cardLastSync: twoDaysAgo, importedRefs: [] }));
    storage.set("t212_settings", JSON.stringify({ env: "demo", extractCard: true }));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { result } = renderHook(() => useSync(ctx as any));
    await act(async () => {
      await result.current.syncAll();
    });
    expect(calls[0]).toBe("POST");
    expect(calls).not.toContain("GET");
  });

  it("leaves card history open for a retry when an export fails", async () => {
    net(async (url: string) => {
      const u = String(url);
      if (u.includes("account/summary"))
        return jsonResponse({ id: 1, currency: "GBP", cash: { availableToTrade: 0 } });
      if (u.includes("/positions")) return jsonResponse([]);
      if (u.includes("amazonaws.com")) return textResponse("boom", 500);
      if (u.includes("/exports")) return jsonResponse([FINISHED_REPORT]);
      return jsonResponse([]);
    });
    const { ctx, storage } = makeCtx({
      connections: [{ id: "c1", name: "Invest", accountId: "acc-1", trackingMode: "HOLDINGS" }],
      existingAccounts: [{ id: "acc-1", trackingMode: "HOLDINGS" }],
      syncStates: { c1: { lastSync: null, importedRefs: [] } },
    });
    storage.set("t212_settings", JSON.stringify({ env: "demo", extractCard: true }));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { result } = renderHook(() => useSync(ctx as any));
    await act(async () => {
      await result.current.syncAll();
    });
    expect(JSON.parse(storage.get("t212_sync_c1")!).cardLastSync).toBeFalsy();
    expect(result.current.results!.perAccount[0].log.join("\n")).toMatch(/retries it/);
  });

  it("recognises a v1 ISA connection by name and skips card extraction for it", async () => {
    net((url) => routeHoldingsFetch(url));
    const { ctx } = makeCtx({
      connections: [{ id: "c2", name: "Trading 212 (ISA)", accountId: "acc-2", trackingMode: "HOLDINGS" }],
      existingAccounts: [{ id: "acc-2", trackingMode: "HOLDINGS" }],
      syncStates: { c2: { lastSync: null, importedRefs: [] } },
    });
    (ctx.api.storage as { set: (k: string, v: string) => Promise<void> }).set(
      "t212_settings",
      JSON.stringify({ env: "demo", extractCard: true }),
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { result } = renderHook(() => useSync(ctx as any));
    await act(async () => {
      await result.current.syncAll();
    });
    expect(result.current.results!.perAccount[0].log.join("\n")).toMatch(/ISA accounts don't have a card/);
  });
});

describe("useSync — tracking-mode drift", () => {
  it("skips a drifted connection that has not been confirmed (no clearing)", async () => {
    net((url) => routeHoldingsFetch(url));

    // Connection recorded as TRANSACTIONS but the WF account is now HOLDINGS.
    const { ctx, snapshotsSave, activitiesSaveMany } = makeCtx({
      connections: [
        { id: "c1", name: "Invest", accountId: "acc-1", trackingMode: "TRANSACTIONS" },
      ],
      existingAccounts: [{ id: "acc-1", trackingMode: "HOLDINGS" }],
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { result } = renderHook(() => useSync(ctx as any));

    await act(async () => {
      await result.current.syncAll(); // empty confirmation set
    });

    const r = result.current.results!.perAccount[0];
    expect(r.error).toContain("Tracking mode changed");
    expect(activitiesSaveMany).not.toHaveBeenCalled();
    expect(snapshotsSave).not.toHaveBeenCalled();
  });

  it("clears old-mode data and re-syncs when the switch is confirmed", async () => {
    net((url) => routeHoldingsFetch(url));

    // Old mode TRANSACTIONS with two imported activities; account now HOLDINGS.
    const { ctx, snapshotsSave, activitiesSaveMany, storage } = makeCtx({
      connections: [
        { id: "c1", name: "Invest", accountId: "acc-1", trackingMode: "TRANSACTIONS" },
      ],
      existingAccounts: [{ id: "acc-1", trackingMode: "HOLDINGS" }],
      existingActivities: [{ id: "a1" }, { id: "a2" }],
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { result } = renderHook(() => useSync(ctx as any));

    await act(async () => {
      await result.current.syncAll(new Set(["c1"]));
    });

    expect(result.current.error).toBeNull();
    // Old TRANSACTIONS data cleared via saveMany({deleteIds}).
    expect(activitiesSaveMany).toHaveBeenCalledWith({ deleteIds: ["a1", "a2"] });
    // Re-synced in the new HOLDINGS mode.
    expect(snapshotsSave).toHaveBeenCalledTimes(1);
    // Connection's recorded mode updated to the new mode.
    expect(JSON.parse(storage.get("t212_connections")!)[0].trackingMode).toBe("HOLDINGS");
  });
});

describe("useSync — a split Trading 212 never listed", () => {
  const amzn = (qty: number) => ({ holdingType: "security", instrument: { symbol: "AMZN" }, quantity: qty, localCurrency: "USD" });
  const csv = [
    CSV_HDR,
    "Market buy,2021-09-01T10:00:00Z,US0231351067,AMZN_US_EQ,Amazon,0.108245,3400,USD,1.37,268.50,GBP,,,,,,B1,,",
  ].join("\n");
  const route = (u: string) => {
    if (u.includes("amazonaws.com")) return textResponse(downloads++ === 0 ? csv : CSV_HDR);
    if (u.includes("/exports")) return jsonResponse([FINISHED_REPORT]);
    if (u.includes("account/summary")) return jsonResponse({ id: 1, currency: "GBP", cash: { availableToTrade: 0 } });
    // Trading 212 holds 20× what the one buy adds up to: Amazon split 20:1 on 2022-06-06.
    if (u.includes("/positions"))
      return jsonResponse([{ instrument: { ticker: "AMZN_US_EQ", isin: "US0231351067", name: "Amazon", currency: "USD" }, quantity: 2.1649 }]);
    return routeFetch(u);
  };
  let downloads = 0;

  it("adds the 20:1 split from the position difference, then finds the account matches", async () => {
    downloads = 0;
    net(async (url: string) => route(String(url)));
    let imports: { mock: { calls: unknown[][] } } | undefined;
    const { ctx, importFn } = makeCtx({
      accountKeepsImports: true,
      syncStates: { c1: { lastSync: null, importedRefs: [] } },
      searchTicker: async () => [{ symbol: "AMZN", exchangeMic: "XNAS", currency: "USD", score: 1, quoteType: "EQUITY" }],
      holdings: () => {
        const split = (imports!.mock.calls.flatMap((c) => c[0]) as { activityType: string }[]).some((a) => a.activityType === "SPLIT");
        return [amzn(split ? 2.1649 : 0.108245)];
      },
    });
    imports = importFn;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { result } = renderHook(() => useSync(ctx as any));
    await act(async () => {
      await result.current.syncAll();
    });

    const split = importFn.mock.calls.flatMap((c) => c[0] as ActivityImport[]).find((a) => a.activityType === "SPLIT");
    expect(split).toMatchObject({ id: "t212-split-US0231351067-20220606", amount: 20, date: "2022-06-06T00:00:00.000Z", symbol: "AMZN", currency: "USD" });
    const r = result.current.results!.perAccount[0];
    expect(r.error).toBeUndefined();
    expect(r.verification?.ok).toBe(true);
    const log = r.log.join("\n");
    expect(log).toContain("adding the 20:1 split of 2022-06-06 that Trading 212's history does not list");
    expect(log).toContain("Added 1 missing split; checking again.");
    expect(log).toContain("Matches Trading 212");
  });

  it("leaves a position it cannot explain wrong, says why, and fails the sync", async () => {
    downloads = 0;
    net(async (url: string) => {
      const u = String(url);
      if (u.includes("/positions"))
        return jsonResponse([{ instrument: { ticker: "AMZN_US_EQ", isin: "US0231351067", name: "Amazon", currency: "USD" }, quantity: 0.5 }]);
      return route(u);
    });
    const { ctx, importFn } = makeCtx({
      accountKeepsImports: true,
      syncStates: { c1: { lastSync: null, importedRefs: [] } },
      searchTicker: async () => [{ symbol: "AMZN", exchangeMic: "XNAS", currency: "USD", score: 1, quoteType: "EQUITY" }],
      holdings: () => [amzn(0.108245)],
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { result } = renderHook(() => useSync(ctx as any));
    await act(async () => {
      await result.current.syncAll();
    });
    expect(importFn.mock.calls.flatMap((c) => c[0] as ActivityImport[]).some((a) => a.activityType === "SPLIT")).toBe(false);
    const r = result.current.results!.perAccount[0];
    // No events API in this host, so it cannot tell the recalculation finished: the difference is
    // reported as possibly temporary rather than failing the sync.
    expect(r.verification).toMatchObject({ ok: false, settled: false });
    expect(r.verification!.mismatches[0]).toContain("Trading 212 holds 0.5, Wealthfolio 0.108245");
    expect(r.log.join("\n")).toContain("do not reproduce it");
  });
});

describe("useSync — a split found from the dividend rows", () => {
  // Pennon's real numbers, with its entry out of the known splits: the dividend of 2021-07-21 was
  // paid on 0.23384732 shares, the one of 2021-09-06 on 0.15589821 (= ×2/3), and Trading 212
  // holds 0.321687 where the trades add up to 0.3996357.
  const row = (cells: Record<string, string>) =>
    CSV_HDR.split(",")
      .map((h) => cells[h] ?? "")
      .join(",");
  const trade = (time: string, shares: string, id: string) =>
    row({
      Action: "Market buy", Time: time, ISIN: "GB00BNNTLN49", Ticker: "PNN_EQ", Name: "Pennon",
      "No. of shares": shares, "Price / share": "1100", "Currency (Price / share)": "GBX", Total: "3", "Currency (Total)": "GBP", ID: id,
    });
  const dividend = (time: string, shares: string) =>
    row({
      Action: "Dividend (Ordinary)", Time: time, ISIN: "GB00BNNTLN49", Ticker: "PNN_EQ", Name: "Pennon",
      "No. of shares": shares, "Price / share": "0.2", "Currency (Price / share)": "GBP", Total: "0.05", "Currency (Total)": "GBP",
    });
  const csv = [
    CSV_HDR,
    trade("2021-03-10 09:00:00", "0.15", "B1"),
    trade("2021-06-15 09:00:00", "0.08384732", "B2"),
    dividend("2021-07-21 08:00:00", "0.2338473200"),
    trade("2021-07-29 09:00:00", "0.0942962800", "B3"),
    dividend("2021-09-06 08:00:00", "0.1558982100"),
    trade("2021-11-04 09:00:00", "0.0714921000", "B4"),
  ].join("\n");
  const pnn = (qty: number) => ({ holdingType: "security", instrument: { symbol: "PNN" }, quantity: qty, localCurrency: "GBP" });
  let downloads = 0;
  const route = (u: string) => {
    if (u.includes("amazonaws.com")) return textResponse(downloads++ === 0 ? csv : CSV_HDR);
    if (u.includes("/exports")) return jsonResponse([FINISHED_REPORT]);
    if (u.includes("account/summary")) return jsonResponse({ id: 1, currency: "GBP", cash: { availableToTrade: 0 } });
    if (u.includes("/positions"))
      return jsonResponse([{ instrument: { ticker: "PNN_EQ", isin: "GB00BNNTLN49", name: "Pennon", currency: "GBX" }, quantity: 0.321687 }]);
    return routeFetch(u);
  };
  const entry = KNOWN_SPLITS.findIndex((k) => k.isin === "GB00BNNTLN49");
  let removed: typeof KNOWN_SPLITS = [];
  beforeEach(() => {
    removed = KNOWN_SPLITS.splice(entry, 1);
  });
  afterEach(() => {
    KNOWN_SPLITS.splice(entry, 0, ...removed);
  });

  it("keeps the dividends' share counts, infers the 2:3 split from them and finds the account matches", async () => {
    downloads = 0;
    net(async (url: string) => route(String(url)));
    let imports: { mock: { calls: unknown[][] } } | undefined;
    const { ctx, importFn, storage } = makeCtx({
      accountKeepsImports: true,
      syncStates: { c1: { lastSync: null, importedRefs: [] } },
      searchTicker: async () => [{ symbol: "PNN", exchangeMic: "XLON", currency: "GBX", score: 1, quoteType: "EQUITY" }],
      holdings: () => {
        const split = (imports!.mock.calls.flatMap((c) => c[0]) as { activityType: string }[]).some((a) => a.activityType === "SPLIT");
        return [pnn(split ? 0.321687 : 0.3996357)];
      },
    });
    imports = importFn;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { result } = renderHook(() => useSync(ctx as any));
    await act(async () => {
      await result.current.syncAll();
    });

    expect(dividendsOf(storage, "c1")).toEqual({
      GB00BNNTLN49: [["2021-07-21", 0.23384732], ["2021-09-06", 0.15589821]],
    });
    const split = importFn.mock.calls.flatMap((c) => c[0] as ActivityImport[]).find((a) => a.activityType === "SPLIT");
    expect(split).toMatchObject({ amount: 2 / 3, symbol: "PNN", currency: "GBP" });
    const day = String(split!.date).slice(0, 10);
    expect(day >= "2021-07-22" && day <= "2021-07-29").toBe(true);
    const r = result.current.results!.perAccount[0];
    expect(r.error).toBeUndefined();
    expect(r.verification?.ok).toBe(true);
    const log = r.log.join("\n");
    expect(log).toContain("adding the 2:3 split of");
    expect(log).toContain("Dividend share counts put a 2:3 split between 2021-07-21 and 2021-09-06");
    expect(log).toContain("Matches Trading 212");
  });
});

describe("useSync — no split is inferred while rows were left out", () => {
  it("says so and adds nothing when a trade was not imported (it would look like a split)", async () => {
    const row = (cells: Record<string, string>) => CSV_HDR.split(",").map((h) => cells[h] ?? "").join(",");
    const trade = (time: string, shares: string, id: string) =>
      row({ Action: "Market buy", Time: time, ISIN: "GB00BNNTLN49", Ticker: "PNN_EQ", Name: "Pennon", "No. of shares": shares, "Price / share": "1100", "Currency (Price / share)": "GBX", Total: "3", "Currency (Total)": "GBP", ID: id });
    const dividend = (time: string, shares: string) =>
      row({ Action: "Dividend (Ordinary)", Time: time, ISIN: "GB00BNNTLN49", Ticker: "PNN_EQ", Name: "Pennon", "No. of shares": shares, "Currency (Price / share)": "GBP", Total: "0.05", "Currency (Total)": "GBP" });
    // One share bought, then a buy of 2 whose row has no usable quantity; Trading 212 holds 3 and
    // its dividend counts go 1 → 3. That reads exactly like a 3:1 split, so it must not be used.
    const csv = [
      CSV_HDR,
      trade("2020-01-10 09:00:00", "1", "B1"),
      dividend("2020-03-15 08:00:00", "1"),
      trade("2020-04-10 09:00:00", "0", "B2"), // not importable: a missing trade
      dividend("2020-06-15 08:00:00", "3"),
    ].join("\n");
    let downloads = 0;
    net(async (url: string) => {
      const u = String(url);
      if (u.includes("amazonaws.com")) return textResponse(downloads++ === 0 ? csv : CSV_HDR);
      if (u.includes("/exports")) return jsonResponse([FINISHED_REPORT]);
      if (u.includes("account/summary")) return jsonResponse({ id: 1, currency: "GBP", cash: { availableToTrade: 0 } });
      if (u.includes("/positions"))
        return jsonResponse([{ instrument: { ticker: "PNN_EQ", isin: "GB00BNNTLN49", name: "Pennon", currency: "GBX" }, quantity: 3 }]);
      return routeFetch(u);
    });
    const { ctx, importFn } = makeCtx({
      syncStates: { c1: { lastSync: null, importedRefs: [] } },
      searchTicker: async () => [{ symbol: "PNN", exchangeMic: "XLON", currency: "GBX", score: 1, quoteType: "EQUITY" }],
      holdings: () => [{ holdingType: "security", instrument: { symbol: "PNN" }, quantity: 1, localCurrency: "GBP" }],
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { result } = renderHook(() => useSync(ctx as any));
    await act(async () => {
      await result.current.syncAll();
    });
    expect(importFn.mock.calls.flatMap((c) => c[0] as ActivityImport[]).some((a) => a.activityType === "SPLIT")).toBe(false);
    const r = result.current.results!.perAccount[0];
    expect(r.error).toContain("not imported");
    expect(r.log.join("\n")).toContain("Not looking for splits in the dividend rows: 1 row was not imported or refused by Wealthfolio");
  });
});

describe("useSync — dividend share counts from the JSON feed", () => {
  it("keeps the quantity of each dividend, by ISIN, even for a dividend already imported", async () => {
    net(async (url: string) => {
      const u = String(url);
      if (u.includes("/dividends"))
        return jsonResponse({
          items: [
            { ticker: "PNN_EQ", reference: "d1", type: "ORDINARY", amount: 0.05, currency: "GBP", quantity: 0.23384732, paidOn: "2021-07-21T08:00:00Z", instrument: { ticker: "PNN_EQ", isin: "GB00BNNTLN49" } },
            { ticker: "PNN_EQ", reference: "d2", type: "INTEREST", amount: 0.01, currency: "GBP", quantity: 5, paidOn: "2021-08-01T08:00:00Z", instrument: { ticker: "PNN_EQ", isin: "GB00BNNTLN49" } },
            { ticker: "PNN_EQ", reference: "d4", type: "DIVIDEND_ADJUSTMENT", amount: 0.01, currency: "GBP", quantity: 9, paidOn: "2021-08-02T08:00:00Z", instrument: { ticker: "PNN_EQ", isin: "GB00BNNTLN49" } },
            { ticker: "NOQ_EQ", reference: "d3", type: "ORDINARY", amount: 0.01, currency: "GBP", paidOn: "2021-08-01T08:00:00Z", instrument: { ticker: "NOQ_EQ", isin: "GB0000000000" } },
          ],
          nextPagePath: null,
        });
      return routeFetch(u);
    });
    const { ctx, storage } = makeCtx({
      syncStates: { c1: { lastSync: "2020-01-01T00:00:00.000Z", importedRefs: ["t212-div-d1"] } },
      searchTicker: async () => [{ symbol: "PNN", exchangeMic: "XLON", currency: "GBX", score: 1, quoteType: "EQUITY" }],
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { result } = renderHook(() => useSync(ctx as any));
    await act(async () => {
      await result.current.syncAll();
    });
    expect(dividendsOf(storage, "c1")).toEqual({ GB00BNNTLN49: [["2021-07-21", 0.23384732]] });
  });
});

describe("useSync — corporate actions and currency conversions in a backfill", () => {
  // Columns as in CSV_HDR: Action,Time,ISIN,Ticker,Name,No. of shares,Price / share,Currency (Price / share),
  // Exchange rate,Total,Currency (Total),Withholding tax,Currency (Withholding tax),Charge amount,
  // Currency (Charge amount),Notes,ID,Currency conversion fee,Currency (Currency conversion fee)
  const csv = [
    CSV_HDR,
    "Stock split close,2026-07-02T07:28:15Z,US22788C1053,CRWD_US_EQ,CrowdStrike,0.17237746,471.87,USD,1.16382887,69.89,EUR,,,,,,SPL1,,",
    "Stock split open,2026-07-02T07:28:15Z,US22788C1053,CRWD_US_EQ,CrowdStrike,0.68950984,117.97,USD,1.16382887,69.89,EUR,,,,,,SPL2,,",
    "Currency conversion,2025-09-04T13:06:05Z,,,,,,,,-13.00,GBP,,,,,10000.00 EUR -> 8665.30 GBP,FX1,-13.00,GBP",
    "Stock distribution,2025-02-11T09:00:00Z,US42227T3032,HOST_US_EQ,Host Digital,0.01440327,0,USD,,0,EUR,,,,,,DST1,,",
  ].join("\n");

  it("imports a split as SPLIT, a conversion as one linked-able unit plus its fee, and a distribution at no cost", async () => {
    let downloads = 0;
    net(async (url: string) => {
      const u = String(url);
      if (u.includes("amazonaws.com")) return textResponse(++downloads === 1 ? csv : CSV_HDR);
      if (u.includes("/exports")) return jsonResponse([FINISHED_REPORT]);
      return routeFetch(u);
    });
    const { ctx, importFn } = makeCtx({
      syncStates: { c1: { lastSync: null, importedRefs: [] } },
      searchTicker: async () => [{ symbol: "CRWD", exchangeMic: "XNAS", currency: "USD", score: 1, quoteType: "EQUITY" }],
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { result } = renderHook(() => useSync(ctx as any));
    await act(async () => {
      await result.current.syncAll();
    });

    const calls = importFn.mock.calls.map((c) => c[0] as { id: string; activityType: string; amount?: number; currency?: string }[]);
    const all = calls.flat();
    expect(all.find((a) => a.activityType === "SPLIT")).toMatchObject({ amount: 4, currency: "USD" });
    // The two currency legs travel in the same import call, so Wealthfolio can link them.
    const call = calls.find((c) => c.some((a) => a.id === "t212-fx-FX1-out"))!;
    expect(call.map((a) => [a.id, a.activityType, a.amount, a.currency])).toEqual(
      expect.arrayContaining([
        ["t212-fx-FX1-out", "TRANSFER_OUT", 10000, "EUR"],
        ["t212-fx-FX1-in", "TRANSFER_IN", 8665.3, "GBP"],
      ]),
    );
    expect(all.find((a) => a.id === "t212-fx-FX1-fee")).toMatchObject({ activityType: "FEE", amount: 13, currency: "GBP" });
    expect(all.find((a) => a.id.startsWith("t212-dist-"))).toMatchObject({ activityType: "TRANSFER_IN" });
    expect(result.current.results!.perAccount[0].log.join("\n")).not.toMatch(/Skipped \(not imported\)/);
  });
});

describe("useSync — a penny-rate fix is followed by a check that waits for the recalculation", () => {
  it("reports the check as not settled when the sync fixed a trade's rate (no events API here, so it cannot wait)", async () => {
    net(async (url: string) => {
      const u = String(url);
      if (u.includes("account/summary")) return jsonResponse({ id: 1, currency: "EUR", cash: { availableToTrade: 250 } });
      if (u.includes("/positions")) return jsonResponse([]);
      return jsonResponse({ items: [], nextPagePath: null });
    });
    const stored = { id: "rr-1", activityType: "BUY", date: "2024-10-15T10:00:00.000Z", currency: "GBP", fxRate: 0.0119762 };
    const { ctx, storage } = makeCtx({
      syncStates: { c1: { lastSync: "2026-01-01T00:00:00.000Z", importedRefs: [], verification: { ok: false, mismatches: ["x"], positions: 0, checkedAt: "2026-01-01T00:00:00.000Z", settled: true } } as never },
      existingAccounts: [{ id: "acc-1", providerAccountId: "", currency: "EUR" } as never],
      existingActivities: [stored],
      holdings: [{ holdingType: "cash", quantity: 250, localCurrency: "EUR" }],
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (ctx.api as any).exchangeRates = { getAll: async () => [{ fromCurrency: "GBP", toCurrency: "EUR", rate: 1.17 }] };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { result } = renderHook(() => useSync(ctx as any));
    await act(async () => {
      await result.current.syncAll();
    });
    const r = result.current.results!.perAccount[0];
    expect(r.log?.join("\n")).toMatch(/Fixed the exchange rate of 1 trade priced in pence/);
    expect(r.verification?.settled).toBe(false);
    expect(JSON.parse(storage.get("t212_sync_c1")!).verification.settled).toBe(false);
  });

  it("stays settled when nothing was written", async () => {
    net(async (url: string) => {
      const u = String(url);
      if (u.includes("account/summary")) return jsonResponse({ id: 1, currency: "EUR", cash: { availableToTrade: 250 } });
      if (u.includes("/positions")) return jsonResponse([]);
      return jsonResponse({ items: [], nextPagePath: null });
    });
    const { ctx } = makeCtx({
      syncStates: { c1: { lastSync: "2026-01-01T00:00:00.000Z", importedRefs: [], verification: { ok: false, mismatches: ["x"], positions: 0, checkedAt: "2026-01-01T00:00:00.000Z", settled: true } } as never },
      existingAccounts: [{ id: "acc-1", providerAccountId: "", currency: "EUR" } as never],
      holdings: [{ holdingType: "cash", quantity: 250, localCurrency: "EUR" }],
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (ctx.api as any).exchangeRates = { getAll: async () => [{ fromCurrency: "GBP", toCurrency: "EUR", rate: 1.17 }] };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { result } = renderHook(() => useSync(ctx as any));
    await act(async () => {
      await result.current.syncAll();
    });
    expect(result.current.results!.perAccount[0].verification?.settled).toBe(true);
  });
});

describe("useSync — monthly interest totals", () => {
  it("folds a finished month's daily interest into one row during the backfill", async () => {
    const row = (day: string, amount: string, id: string) =>
      `Interest on cash,${day}T06:00:00.000Z,,,,,,,,${amount},GBP,0,GBP,0,GBP,,${id},0,GBP`;
    const csv = [CSV_HDR, row("2025-01-01", "0.10", "I1"), row("2025-01-02", "0.20", "I2"), row("2025-01-03", "0.30", "I3")].join("\n");
    let downloads = 0;
    net(async (url: string) => {
      const u = String(url);
      if (u.includes("amazonaws.com")) return textResponse(++downloads === 1 ? csv : CSV_HDR);
      if (u.includes("/exports")) return jsonResponse([FINISHED_REPORT]);
      return routeFetch(u);
    });
    const { ctx, importFn, storage } = makeCtx({ syncStates: { c1: { lastSync: null, importedRefs: [] } } });
    storage.set("t212_settings", JSON.stringify({ env: "demo", monthlyInterest: true }));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { result } = renderHook(() => useSync(ctx as any));
    await act(async () => {
      await result.current.syncAll();
    });
    const imported = importFn.mock.calls.flatMap((c) => c[0]).filter((a) => a.activityType === "INTEREST");
    expect(imported.map((a) => [a.amount, a.comment])).toEqual([[0.6, "Interest on cash, monthly total (3 payments)"]]);
  });
});

describe("useSync — linking deposits and withdrawals with the bank", () => {
  it("links a deposit with the bank withdrawal that paid Trading 212, leaving other rows alone", async () => {
    net((url) => routeFetch(url));
    const rows: Record<string, Record<string, unknown>[]> = {
      "acc-1": [
        { id: "dep", accountId: "acc-1", activityType: "DEPOSIT", date: new Date("2026-03-02T10:00:00Z"), amount: "500", currency: "EUR" },
        { id: "fund", accountId: "acc-1", activityType: "TRANSFER_OUT", date: new Date("2026-03-02T10:00:00Z"), amount: "500", currency: "EUR", comment: "Card funding" },
      ],
      bank: [
        { id: "w1", accountId: "bank", activityType: "WITHDRAWAL", date: new Date("2026-03-01T09:00:00Z"), amount: "500", currency: "EUR", comment: "Trading TwoOneTwo 4098937" },
        { id: "w2", accountId: "bank", activityType: "WITHDRAWAL", date: new Date("2026-03-02T09:00:00Z"), amount: "500", currency: "EUR", comment: "Rent" },
      ],
    };
    const { ctx } = makeCtx({
      existingAccounts: [
        { id: "acc-1", providerAccountId: "4098937" },
        { id: "bank", providerAccountId: "m1" },
      ],
    });
    const api = ctx.api as unknown as Record<string, Record<string, unknown>>;
    (api.accounts.getAll as unknown) = async () => [
      { id: "acc-1", provider: "trading212-addon", providerAccountId: "4098937", accountType: "SECURITIES" },
      { id: "bank", provider: "monzo-addon", providerAccountId: "m1", accountType: "CASH" },
    ];
    const links: [string, string][] = [];
    Object.assign(api.activities, {
      getAll: async (id: string) => rows[id] ?? [],
      getTransferPair: async () => null,
      saveMany: async () => ({ errors: [] }),
      linkTransfer: async (o: string, i: string) => void links.push([o, i]),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { result } = renderHook(() => useSync(ctx as any));
    await act(async () => {
      await result.current.syncAll();
    });

    expect(links).toEqual([["w1", "dep"]]);
    expect(result.current.results!.perAccount[0].log).toContain("Moves to and from your bank accounts: 1 linked.");
  });
});

describe("useSync — checking a backfill against Trading 212", () => {
  const backfill = (summaryCash: number) =>
    net(async (url: string) => {
      const u = String(url);
      if (u.includes("amazonaws.com")) return textResponse(CSV_HDR);
      if (u.includes("/exports")) return jsonResponse([FINISHED_REPORT]);
      if (u.includes("account/summary")) return jsonResponse({ id: 1, currency: "GBP", cash: { availableToTrade: summaryCash } });
      if (u.includes("/positions")) {
        return jsonResponse([{ instrument: { ticker: "AAPL_US_EQ", isin: "US0378331005", currency: "USD" }, quantity: 2 }]);
      }
      return routeFetch(u);
    });
  const holdings = [
    { holdingType: "security", instrument: { symbol: "AAPL" }, quantity: 2, localCurrency: "USD" },
    { holdingType: "cash", quantity: 250, localCurrency: "GBP" },
  ];

  it("records a match after the backfill", async () => {
    backfill(250);
    const { ctx, storage } = makeCtx({ syncStates: { c1: { lastSync: null, importedRefs: [] } }, holdings });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { result } = renderHook(() => useSync(ctx as any));
    await act(async () => {
      await result.current.syncAll();
    });
    const r = result.current.results!.perAccount[0];
    expect(r.error).toBeUndefined();
    expect(r.verification).toMatchObject({ ok: true, positions: 1 });
    expect(r.log).toContain("Matches Trading 212: 1 positions and the cash balance.");
    expect(JSON.parse(storage.get("t212_sync_c1")!).verification.ok).toBe(true);
  });

  it("fails the sync with every difference, and checks again on the next sync until it matches", async () => {
    backfill(1822);
    const { ctx, storage } = makeCtx({ syncStates: { c1: { lastSync: null, importedRefs: [] } }, holdings });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { result } = renderHook(() => useSync(ctx as any));
    await act(async () => {
      await result.current.syncAll();
    });
    let r = result.current.results!.perAccount[0];
    expect(r.error).toBe("Does not match Trading 212: 1 difference (see the log). First: Cash GBP: Trading 212 1822, Wealthfolio 250.");
    expect(JSON.parse(storage.get("t212_sync_c1")!).verification.ok).toBe(false);

    // The next (incremental) sync checks again; now it matches.
    net(async (url: string) => {
      const u = String(url);
      if (u.includes("account/summary")) return jsonResponse({ id: 1, currency: "GBP", cash: { availableToTrade: 250 } });
      if (u.includes("/positions")) {
        return jsonResponse([{ instrument: { ticker: "AAPL_US_EQ", isin: "US0378331005", currency: "USD" }, quantity: 2 }]);
      }
      return jsonResponse({ items: [], nextPagePath: null });
    });
    await act(async () => {
      await result.current.syncAll();
    });
    r = result.current.results!.perAccount[0];
    expect(r.verification?.ok).toBe(true);
    expect(r.error).toBeUndefined();
  });
});

describe("useSync — switching a Holdings account to Transactions", () => {
  it("keeps the snapshots (never calls the refused delete) and starts the full backfill", async () => {
    let downloads = 0;
    net(async (url: string) => {
      const u = String(url);
      if (u.includes("amazonaws.com")) return textResponse(++downloads === 1 ? SAMPLE_CSV : CSV_HDR);
      if (u.includes("/exports")) return jsonResponse([FINISHED_REPORT]);
      return routeFetch(u);
    });
    const { ctx, snapshotsDelete, importFn, storage } = makeCtx({
      connections: [{ id: "c1", name: "Invest", accountId: "acc-1", trackingMode: "HOLDINGS" }],
      existingAccounts: [{ id: "acc-1", trackingMode: "TRANSACTIONS" }],
      existingSnapshots: [{ snapshotDate: "2026-01-01" }],
      syncStates: { c1: { lastSync: "2026-03-01T00:00:00.000Z", importedRefs: [] } },
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { result } = renderHook(() => useSync(ctx as any));
    await act(async () => {
      await result.current.syncAll(new Set(["c1"]));
    });

    const r = result.current.results!.perAccount[0];
    expect(r.error).toBeUndefined();
    expect(snapshotsDelete).not.toHaveBeenCalled();
    expect(r.log.join("\n")).toMatch(/Kept the Holdings snapshots[\s\S]*Full backfill/);
    expect(importFn).toHaveBeenCalled();
    expect(JSON.parse(storage.get("t212_connections")!)[0].trackingMode).toBe("TRANSACTIONS");
  });

  it("stops with a clear message, and keeps the old mode, when deleting the old activities fails", async () => {
    net((url) => routeHoldingsFetch(url));
    const { ctx, snapshotsSave, activitiesSaveMany, storage } = makeCtx({
      connections: [{ id: "c1", name: "Invest", accountId: "acc-1", trackingMode: "TRANSACTIONS" }],
      existingAccounts: [{ id: "acc-1", trackingMode: "HOLDINGS" }],
      existingActivities: [{ id: "a1" }],
    });
    activitiesSaveMany.mockRejectedValueOnce(new Error("database is locked"));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { result } = renderHook(() => useSync(ctx as any));
    await act(async () => {
      await result.current.syncAll(new Set(["c1"]));
    });

    const r = result.current.results!.perAccount[0];
    expect(r.error).toMatch(/Could not switch to HOLDINGS mode.*database is locked/);
    expect(snapshotsSave).not.toHaveBeenCalled();
    expect(JSON.parse(storage.get("t212_connections")!)[0].trackingMode).toBe("TRANSACTIONS");
  });
});

describe("runSyncAll — onlyConnectionIds filter (background scheduler)", () => {
  beforeEach(() => {
    net((url) => routeFetch(url));
  });

  it("syncs only the requested connections, leaving the rest untouched", async () => {
    const { ctx, storage } = makeCtx({
      connections: [
        { id: "c1", name: "Invest", accountId: "acc-1" },
        { id: "c2", name: "ISA", accountId: "acc-2" },
      ],
    });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await runSyncAll(ctx as any, { onlyConnectionIds: new Set(["c1"]) });

    expect(result.perAccount.map((r) => r.connectionId)).toEqual(["c1"]);
    // c2 was skipped entirely — its watermark is unchanged from the seeded default.
    expect(JSON.parse(storage.get("t212_sync_c2")!).lastSync).toBe("2026-01-01T00:00:00.000Z");
    // c1 synced — its watermark advanced.
    expect(JSON.parse(storage.get("t212_sync_c1")!).lastSync).not.toBe("2026-01-01T00:00:00.000Z");
  });
});

// --- direct (brokered) calls: auth, credentials, 2 MB window splitting -----

describe("useSync — brokered Trading 212 calls", () => {
  it("authenticates every API call via the connection's secret and never sets Authorization", async () => {
    const seen: Req[] = [];
    let downloadCalls = 0;
    net(async (url: string, req: Req) => {
      seen.push(req);
      if (url.includes("amazonaws.com")) return textResponse(++downloadCalls === 1 ? SAMPLE_CSV : CSV_HDR);
      if (url.includes("history/exports")) return jsonResponse([FINISHED_REPORT]);
      return routeFetch(url);
    });
    const { ctx } = makeCtx({ syncStates: { c1: { lastSync: null, importedRefs: [] } } });

    await runSyncAll(ctx as never);

    const api = seen.filter((r) => r.url.startsWith("https://demo.trading212.com/api/v0/equity/"));
    expect(api.length).toBeGreaterThan(0);
    for (const r of api) {
      expect(r.auth).toEqual({ type: "basic", secretKey: "t212_auth_c1" });
      expect(Object.keys(r.headers ?? {}).map((h) => h.toLowerCase())).not.toContain("authorization");
    }
    // The signed export URL goes out with NO credentials at all.
    const downloads = seen.filter((r) => r.url.includes("amazonaws.com"));
    expect(downloads.length).toBeGreaterThan(0);
    expect(downloads.every((r) => !r.auth && !r.headers)).toBe(true);
  });

  it("uses the live host when settings say live", async () => {
    net((url) => routeFetch(url));
    const { ctx, storage, networkRequest } = makeCtx({});
    storage.set("t212_settings", JSON.stringify({ env: "live" }));

    await runSyncAll(ctx as never);

    const urls = networkRequest.mock.calls.map((c) => c[0].url);
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.every((u) => u.startsWith("https://live.trading212.com/api/v0/equity/"))).toBe(true);
  });

  it("skips a connection that still needs credentials (no network calls) while others sync", async () => {
    net((url) => routeFetch(url));
    const { ctx, importFn, networkRequest } = makeCtx({
      connections: [
        { id: "c1", name: "Legacy", accountId: "acc-1", needsCredentials: true },
        { id: "c2", name: "ISA", accountId: "acc-2" },
      ],
    });

    const result = await runSyncAll(ctx as never);

    const [legacy, isa] = result.perAccount;
    expect(legacy.error).toMatch(/re-enter the API key ID and secret/i);
    expect(legacy.imported).toBe(0);
    expect(isa.error).toBeUndefined();
    expect(isa.imported).toBe(1);
    expect(importFn).toHaveBeenCalledTimes(1);
    expect(networkRequest.mock.calls.every((c) => !c[0].auth || c[0].auth.secretKey === "t212_auth_c2")).toBe(true);
  });

  it("splits an over-2 MB export window, keeps going, and still imports every row once", async () => {
    // Report 1 is "too large" to download; report 2 also covers every window and is small.
    // The first window therefore splits in half, both halves are served by report 2 (so the
    // CSV rows repeat), and the duplicates are collapsed by activity id before importing.
    const reports = [
      { ...FINISHED_REPORT, reportId: 1, downloadLink: "https://test.amazonaws.com/big.csv" },
      { ...FINISHED_REPORT, reportId: 2, downloadLink: "https://test.amazonaws.com/small.csv" },
    ];
    let smallDownloads = 0;
    const posted: string[] = [];
    net(async (url: string, req: Req) => {
      if (url.includes("big.csv")) throw new Error("Addon network response body is too large");
      if (url.includes("small.csv")) return textResponse(++smallDownloads <= 2 ? SAMPLE_CSV : CSV_HDR);
      if (url.includes("history/exports")) {
        if (req.method === "POST") posted.push(req.body ?? "");
        return jsonResponse(reports);
      }
      return routeFetch(url);
    });
    const { ctx, importFn } = makeCtx({ syncStates: { c1: { lastSync: null, importedRefs: [] } } });

    const result = await runSyncAll(ctx as never);

    const r = result.perAccount[0];
    expect(r.error).toBeUndefined();
    expect(r.log.join("\n")).toMatch(/exceeds the 2 MB response limit — splitting/);
    expect(r.imported).toBe(1);
    expect(importFn).toHaveBeenCalledTimes(1);
    expect(importFn.mock.calls[0][0].map((a) => a.id)).toEqual(["t212-txn-DEP1"]);
    expect(posted).toHaveLength(0); // halves were served from the existing small report
  });
});

describe("useSync — HOLDINGS instrument metadata", () => {
  it("does not fetch the (over-2 MB) instruments feed when positions already carry ISIN + currency", async () => {
    const urls: string[] = [];
    net((url) => {
      urls.push(url);
      return routeHoldingsFetch(url);
    });
    const { ctx } = makeCtx({
      connections: [{ id: "c1", name: "Invest", accountId: "acc-1", trackingMode: "HOLDINGS" }],
      existingAccounts: [{ id: "acc-1", trackingMode: "HOLDINGS" }],
      syncStates: { c1: { lastSync: null, importedRefs: [] } },
    });

    await runSyncAll(ctx as never);

    expect(urls.some((u) => u.includes("metadata/instruments"))).toBe(false);
  });

  it("logs (and carries on) when the instruments feed is rejected as too large", async () => {
    net((url) => {
      if (url.includes("metadata/instruments")) throw new Error("Addon network response body is too large");
      if (url.includes("/positions")) return jsonResponse([{ ticker: "TSM_US_EQ", quantity: 2 }]);
      return routeHoldingsFetch(url);
    });
    const { ctx, snapshotsSave } = makeCtx({
      connections: [{ id: "c1", name: "Invest", accountId: "acc-1", trackingMode: "HOLDINGS" }],
      existingAccounts: [{ id: "acc-1", trackingMode: "HOLDINGS" }],
      syncStates: { c1: { lastSync: null, importedRefs: [] } },
    });

    const result = await runSyncAll(ctx as never);

    expect(result.perAccount[0].error).toBeUndefined();
    expect(result.perAccount[0].log.join("\n")).toMatch(/Instrument metadata unavailable \(.*too large\)/);
    expect(snapshotsSave).toHaveBeenCalledTimes(1);
  });
});

describe("fundExistingCardRows against the fake host", () => {
  const day = "2026-03-02T12:00:00.000Z";
  const cashRow = (id: string, accountId: string, activityType: string, amount: number, comment?: string): ActivityImport => ({
    id,
    accountId,
    activityType: activityType as ActivityImport["activityType"],
    date: day,
    symbol: "$CASH-GBP",
    amount,
    currency: "GBP",
    isValid: true,
    isDraft: false,
    comment,
  });
  const funding = (n: number, from: string, to: string, amount: number): ActivityImport[] => [
    cashRow(`out-${n}`, from, "TRANSFER_OUT", amount, "Card funding"),
    cashRow(`in-${n}`, to, "TRANSFER_IN", amount, "Card funding"),
  ];
  const newHost = () =>
    new FakeWealthfolio([
      { id: "inv", name: "Invest", currency: "GBP" },
      { id: "card", name: "Card", currency: "GBP" },
    ]);
  /** Makes Wealthfolio refuse every delete (an `errors` entry, nothing stored), as 3.14 does for a row it cannot delete. */
  function refuseDeletes(host: FakeWealthfolio) {
    const real = host.ctx.api.activities.saveMany;
    host.ctx.api.activities.saveMany = async (req) =>
      req.deleteIds?.length
        ? { created: [], updated: [], deleted: [], createdMappings: [], errors: req.deleteIds.map((id) => ({ id, action: "delete", message: "Activity error: refused" })) }
        : real(req);
  }
  const fund = (host: FakeWealthfolio, importer: ActivityImporter, log: string[]) =>
    fundExistingCardRows(host.ctx, importer, "inv", "card", log, new RefusedRowsStore(host.ctx, "c1"));
  const ofType = (host: FakeWealthfolio, account: string, type: string) => host.rows(account).filter((r) => r.activityType === type);

  it("never logs a refused delete of orphaned funding as done, and adds no second pair", async () => {
    const host = newHost();
    // A card spend and its funding leg on the card account, whose partner on Invest is gone.
    await new ActivityImporter(host.ctx).importRows([[cashRow("spend", "card", "WITHDRAWAL", 5, "Shop"), cashRow("leg", "card", "TRANSFER_IN", 5, "Card funding")]]);
    refuseDeletes(host);

    const log: string[] = [];
    await fund(host, new ActivityImporter(host.ctx), log);

    expect(log.join("\n")).not.toMatch(/deleted \d+ funding/);
    expect(log.join("\n")).toMatch(/could not delete 1 orphaned funding transfers? \(.*refused/);
    // The orphan is still the only funding leg on the card account.
    expect(ofType(host, "card", "TRANSFER_IN")).toHaveLength(1);
  });

  it("never logs a refused delete of a refund imported twice as done", async () => {
    const host = newHost();
    const importer = new ActivityImporter(host.ctx);
    await importer.importRows([[cashRow("c", "card", "CREDIT", 8.54, "Refund")], [cashRow("d", "card", "DEPOSIT", 8.54, "Refund again")], funding(1, "card", "inv", 8.54)]);
    refuseDeletes(host);

    const log: string[] = [];
    await fund(host, new ActivityImporter(host.ctx), log);

    expect(log.join("\n")).not.toMatch(/deleted \d+ rows? 2\.6\.4/);
    expect(log.join("\n")).toMatch(/could not delete 1 refund rows imported twice/);
    expect(ofType(host, "card", "DEPOSIT")).toHaveLength(1);
  });

  it("two refund pairs on one day, linked crosswise, end with one funding pair for the one refund left", async () => {
    const host = newHost();
    // This sync stored the rows itself, so the importer's view holds them under its own ids.
    const importer = new ActivityImporter(host.ctx);
    await importer.importRows([
      [cashRow("c", "card", "CREDIT", 8.54, "Amazon refund")],
      [cashRow("d", "card", "DEPOSIT", 8.54, "AMAZON · Shopping")],
      funding(1, "card", "inv", 8.54),
      funding(2, "card", "inv", 8.54),
    ]);
    expect(importer.lastWriteAt).not.toBe(0);
    const [out1, out2] = ofType(host, "card", "TRANSFER_OUT").map((r) => r.id);
    const [in1, in2] = ofType(host, "inv", "TRANSFER_IN").map((r) => r.id);
    await host.ctx.api.activities.linkTransfer(out1!, in2!);
    await host.ctx.api.activities.linkTransfer(out2!, in1!);

    const log: string[] = [];
    await fund(host, importer, log);

    // One refund is left (the older CREDIT), and one pair funds it.
    expect(ofType(host, "card", "CREDIT")).toHaveLength(1);
    expect(ofType(host, "card", "DEPOSIT")).toHaveLength(0);
    expect(ofType(host, "card", "TRANSFER_OUT")).toHaveLength(1);
    expect(ofType(host, "inv", "TRANSFER_IN")).toHaveLength(1);
    expect(log.join("\n")).toMatch(/Card refunds: deleted 5 rows/);
  });
});

describe("useSync — the sync lock", () => {
  /** A sync held at its first network call until `release()`. */
  function gated() {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let reached!: () => void;
    const fetching = new Promise<void>((r) => (reached = r));
    net(async (url) => {
      reached();
      await gate;
      return routeFetch(url);
    });
    return { release, fetching };
  }

  it("stays busy after the page is left and opened again mid-sync, and shows the result when it ends", async () => {
    const { ctx } = makeCtx({});
    const { release, fetching } = gated();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const first = renderHook(() => useSync(ctx as any, { restore: true }));
    let running!: Promise<void>;
    act(() => {
      running = first.result.current.syncAll();
    });
    await fetching;
    expect(first.result.current.isSyncing).toBe(true);
    first.unmount();

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const second = renderHook(() => useSync(ctx as any, { restore: true }));
    await act(async () => {});
    expect(second.result.current.isSyncing, "a fresh mount knows a sync is running").toBe(true);

    release();
    await act(async () => {
      await running;
    });
    await waitFor(() => expect(second.result.current.isSyncing).toBe(false));
    // The run's saved per-account results are shown by the page that did not start it.
    await waitFor(() => expect(second.result.current.results?.totals.imported).toBe(1));
  });

  it("shows a refused sync as a notice (not a failure), and clears it when the other one ends", async () => {
    const { ctx } = makeCtx({});
    const { release, fetching } = gated();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const first = renderHook(() => useSync(ctx as any));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const second = renderHook(() => useSync(ctx as any, { restore: true }));
    let running!: Promise<void>;
    act(() => {
      running = first.result.current.syncAll();
    });
    await fetching;
    await waitFor(() => expect(second.result.current.isSyncing).toBe(true));

    await act(async () => {
      await second.result.current.syncAll();
    });
    expect(second.result.current.error).toMatch(/already running/);
    expect(second.result.current.errorIsBusy).toBe(true);
    expect(second.result.current.errorRunStopped, "refused, not stopped").toBe(false);
    expect(first.result.current.error).toBeNull();

    release();
    await act(async () => {
      await running;
    });
    await waitFor(() => expect(second.result.current.error).toBeNull());
    expect(second.result.current.errorIsBusy).toBe(false);
  });

  it("shows the running sync's own progress on a page opened mid-sync, not the previous sync's steps", async () => {
    const { ctx } = makeCtx({});
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const before = renderHook(() => useSync(ctx as any, { restore: true }));
    await act(async () => {
      await before.result.current.syncAll();
    });
    const oldSteps = before.result.current.steps.map((x) => x.message);
    expect(oldSteps.length).toBeGreaterThan(0);
    before.unmount();

    const { release, fetching } = gated();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const starter = renderHook(() => useSync(ctx as any));
    let running!: Promise<void>;
    act(() => {
      running = starter.result.current.syncAll();
    });
    await fetching;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const late = renderHook(() => useSync(ctx as any, { restore: true }));
    await act(async () => {});
    expect(late.result.current.isSyncing).toBe(true);
    expect(late.result.current.isBusy).toBe(true);
    expect(late.result.current.steps.length).toBeGreaterThan(0);
    expect(late.result.current.steps.map((x) => x.message)).toEqual(
      starter.result.current.steps.map((x) => x.message),
    );

    release();
    await act(async () => {
      await running;
    });
    await waitFor(() => expect(late.result.current.isSyncing).toBe(false));
  });

  it("saves the steps of a sync that no page started (the automatic one) too, inside the lock", async () => {
    const { ctx, storage } = makeCtx({});
    await runSyncAll(ctx as never);
    const saved = JSON.parse(storage.get(KEYS.lastSteps) ?? "[]") as { message: string; status: string }[];
    expect(saved.length).toBeGreaterThan(0);
    expect(saved.at(-1)!.status).toBe("done");
    expect(saved[0]!.message).toMatch(/^Trading 212/);
  });

  it("keeps the original error through a second refusal in a row", async () => {
    const { ctx } = makeCtx({ connections: [] });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const page = renderHook(() => useSync(ctx as any));
    await act(async () => {
      await page.result.current.syncAll();
    });
    const failure = page.result.current.error;
    expect(failure).toMatch(/No accounts connected/);
    let release!: () => void;
    let holder!: Promise<void>;
    act(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      holder = lock.run(ctx as any, () => new Promise<void>((r) => (release = r)));
    });
    await waitFor(() => expect(page.result.current.isBusy).toBe(true));
    for (let i = 0; i < 2; i++) {
      await act(async () => {
        await page.result.current.syncAll();
      });
      expect(page.result.current.errorIsBusy).toBe(true);
      expect(page.result.current.previousError, `refusal ${i + 1}`).toBe(failure);
    }
    release();
    await act(async () => {
      await holder;
    });
  });

  it("only disables the button while an import holds the lock: no sync is shown as running, and the steps stay", async () => {
    const { ctx } = makeCtx({});
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const page = renderHook(() => useSync(ctx as any, { restore: true }));
    await act(async () => {
      await page.result.current.syncAll();
    });
    const stepsBefore = page.result.current.steps;
    expect(stepsBefore.length).toBeGreaterThan(0);

    let release!: () => void;
    let holder!: Promise<void>;
    act(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      holder = lock.run(ctx as any, () => new Promise<void>((r) => (release = r)));
    });
    await waitFor(() => expect(page.result.current.isBusy).toBe(true));
    expect(page.result.current.isSyncing).toBe(false);
    expect(page.result.current.steps).toEqual(stepsBefore);

    // A refused sync on top changes nothing on screen, and keeps the result and steps.
    await act(async () => {
      await page.result.current.syncAll();
    });
    expect(page.result.current.errorIsBusy).toBe(true);
    expect(page.result.current.steps).toEqual(stepsBefore);
    expect(page.result.current.results?.totals.imported).toBe(1);
    release();
    await act(async () => {
      await holder;
    });
    await waitFor(() => expect(page.result.current.isBusy).toBe(false));
  });
});

// --- the card export is asked for at the start, read at the end ----------------

const CARD_HDR = "Action,Time,Total,Currency (Total),Merchant name,Merchant category,ID";
const CARD_CSV = `${CARD_HDR}\nCard debit,2026-05-31T10:00:00.000Z,-12.34,GBP,SAINSBURYS,RETAIL_STORES,CARD1`;
const NOW = new Date("2026-06-01T12:00:00.000Z");
const TWO_DAYS_AGO = new Date(NOW.getTime() - 48 * 3600_000).toISOString();

/** Runs `p` on fake timers, moving the clock on until it settles. */
async function driven<T>(p: Promise<T>): Promise<T> {
  let settled = false;
  p.then(
    () => (settled = true),
    () => (settled = true),
  );
  for (let i = 0; i < 2000 && !settled; i++) await vi.advanceTimersByTimeAsync(1_000);
  return p;
}

describe("runSyncAll — the card export is asked for at the start", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** An account with card extraction on and a card watermark two days old, in either mode. */
  function cardSync(opts: {
    mode?: "TRANSACTIONS" | "HOLDINGS";
    cardLastSync?: string | null;
    lastSync?: string | null;
    post?: (n: number, posts: { timeFrom: string; timeTo: string }[]) => Res | Error | undefined;
    mainFails?: boolean;
    /** How long the main part's first call takes (ms on the fake clock). */
    mainDelayMs?: number;
    /** Trading 212 lists only the reports that were asked for (by their window), so each window is asked for. */
    listOnlyAsked?: boolean;
  } = {}) {
    const mode = opts.mode ?? "TRANSACTIONS";
    const events: string[] = [];
    const posts: { timeFrom: string; timeTo: string }[] = [];
    let postCalls = 0;
    let downloads = 0;
    net(async (url: string, req: Req) => {
      const u = String(url);
      if (u.includes("/exports")) {
        if (req.method === "POST") {
          events.push("POST");
          const failure = opts.post?.(++postCalls, posts);
          if (failure instanceof Error) throw failure;
          if (failure) return failure;
          posts.push(JSON.parse(req.body!));
          return jsonResponse({ reportId: opts.listOnlyAsked ? posts.length : 5 });
        }
        events.push("GET list");
        if (opts.listOnlyAsked) return jsonResponse(posts.map((w, i) => ({ ...FINISHED_REPORT, reportId: i + 1, ...w })));
        return jsonResponse([{ ...FINISHED_REPORT, reportId: 5, timeFrom: "2000-01-01T00:00:00Z" }]);
      }
      if (u.includes("amazonaws.com")) {
        events.push("download");
        return textResponse(downloads++ === 0 ? CARD_CSV : CARD_HDR);
      }
      if (opts.mainDelayMs && (u.includes("/orders") || u.includes("/positions"))) {
        await new Promise((r) => setTimeout(r, opts.mainDelayMs));
      }
      if (opts.mainFails && (u.includes("/orders") || u.includes("/positions"))) return textResponse("down", 500);
      if (u.includes("account/summary")) return jsonResponse({ id: 99, currency: "GBP", cash: { availableToTrade: 250 } });
      return mode === "HOLDINGS" ? routeHoldingsFetch(u) : routeFetch(u);
    });
    const made = makeCtx({
      connections: [{ id: "c1", name: "Invest", accountId: "acc-1", trackingMode: mode }],
      existingAccounts: [{ id: "acc-1", trackingMode: mode }],
    });
    const lastSync = opts.lastSync === undefined ? "2026-01-01T00:00:00.000Z" : opts.lastSync;
    const cardLastSync = opts.cardLastSync === undefined ? TWO_DAYS_AGO : opts.cardLastSync;
    made.storage.set("t212_sync_c1", JSON.stringify({ lastSync, cardLastSync, importedRefs: [] }));
    made.storage.set("t212_settings", JSON.stringify({ env: "demo", extractCard: true }));
    made.importFn.mockImplementation(async (acts: ActivityImport[]) => {
      events.push(acts.some((a) => a.accountId === "acc-new") ? "import card" : "import main");
      return { summary: { imported: acts.length, skipped: 0, duplicates: 0 } };
    });
    made.snapshotsSave.mockImplementation(async () => void events.push("snapshot"));
    const cardLastSyncNow = () => JSON.parse(made.storage.get("t212_sync_c1")!).cardLastSync as string | null;
    return { ...made, events, posts, cardLastSync: cardLastSyncNow, was: cardLastSync };
  }
  const run = (s: ReturnType<typeof cardSync>, onProgress?: (p: { message: string }) => void) =>
    driven(runSyncAll(s.ctx as never, { onProgress }));

  it("in TRANSACTIONS mode, asks before the first import and lists after the last main import", async () => {
    const s = cardSync();
    const messages: string[] = [];
    const out = await run(s, (p) => messages.push(p.message));
    expect(out.perAccount[0].error).toBeUndefined();
    const ev = s.events;
    expect(ev.indexOf("POST")).toBeGreaterThanOrEqual(0);
    expect(ev.indexOf("POST")).toBeLessThan(ev.indexOf("import main"));
    expect(ev.indexOf("GET list")).toBeGreaterThan(ev.lastIndexOf("import main"));
    expect(ev.filter((e) => e === "POST")).toHaveLength(1);
    expect(ev).toContain("import card");
    expect(out.perAccount[0].log.join("\n")).toMatch(/Asking Trading 212 for card history since 2026-05-29; it is read once the rest of this account is synced\./);

    // Nothing about card history is shown before the main import is done.
    const lastMainImport = messages.map((m) => /^Importing activities/.test(m)).lastIndexOf(true);
    const firstCard = messages.findIndex((m) => /card history/i.test(m));
    expect(lastMainImport).toBeGreaterThanOrEqual(0);
    expect(firstCard).toBeGreaterThan(lastMainImport);
  });

  it("in HOLDINGS mode, asks before the snapshot is saved and lists after it", async () => {
    const s = cardSync({ mode: "HOLDINGS" });
    const out = await run(s);
    expect(out.perAccount[0].error).toBeUndefined();
    expect(s.events.indexOf("POST")).toBeLessThan(s.events.indexOf("snapshot"));
    expect(s.events.indexOf("GET list")).toBeGreaterThan(s.events.indexOf("snapshot"));
    expect(s.events).toContain("import card");
  });

  it("takes the moment before the request as the end of the window and as the new watermark", async () => {
    const s = cardSync({ mainDelayMs: 5_000 });
    await run(s);
    expect(s.posts).toHaveLength(1);
    // The window starts at the previous UTC day's start before the watermark, to take in recorded rows of that day.
    expect(s.posts[0]).toMatchObject({ timeFrom: "2026-05-29T00:00:00.000Z", timeTo: NOW.toISOString() });
    expect(s.cardLastSync()).toBe(NOW.toISOString());
    // The sync went on well past that moment (the main part, then the 20 s Trading 212 is given).
    expect(Date.now() - Date.parse(s.cardLastSync()!)).toBeGreaterThanOrEqual(20_000);
  });

  for (const [label, post] of [
    ["answered", undefined],
    ["refused", () => textResponse("no", 400)],
  ] as const) {
    it(`leaves the card watermark alone and makes no list call when the main part fails (the request ${label})`, async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (e: unknown) => unhandled.push(e);
      process.on("unhandledRejection", onUnhandled);
      try {
        const s = cardSync({ mainFails: true, post });
        const out = await run(s);
        await new Promise((r) => setImmediate(r)); // let Node look for unhandled rejections
        expect(out.perAccount[0].error).toBeTruthy();
        expect(s.events.filter((e) => e === "POST")).toHaveLength(1);
        expect(s.events).not.toContain("GET list");
        expect(s.cardLastSync()).toBe(TWO_DAYS_AGO);
        expect(unhandled).toEqual([]);
      } finally {
        process.off("unhandledRejection", onUnhandled);
      }
    });
  }

  it("imports the main rows and says the next sync retries when Trading 212 refuses the request", async () => {
    const s = cardSync({ post: () => textResponse("bad window", 400) });
    const out = await run(s);
    const r = out.perAccount[0];
    expect(r.error).toBeUndefined();
    expect(r.imported).toBe(1);
    expect(s.events).toContain("import main");
    expect(s.events).not.toContain("import card");
    expect(r.log.join("\n")).toMatch(/Card history incomplete \(an export failed\); the next sync retries it\./);
    expect(s.cardLastSync()).toBe(TWO_DAYS_AGO);
  });

  it("asks again at the end when the request was lost on the connection, and imports the card rows", async () => {
    // Down for longer than the broker's own retries (one try and three more), then back.
    const s = cardSync({ mainDelayMs: 5_000, post: (n) => (n <= 4 ? new Error("Failed to fetch") : undefined) });
    const out = await run(s);
    expect(out.perAccount[0].error).toBeUndefined();
    expect(s.events.filter((e) => e === "POST")).toHaveLength(5);
    expect(s.events).toContain("import card");
    expect(s.posts).toHaveLength(1);
    // The second request is the wide window too, not one that starts at the watermark.
    expect(s.posts[0].timeFrom).toBe("2026-05-29T00:00:00.000Z");
    expect(s.cardLastSync()).toBe(s.posts[0].timeTo);
  });

  it("walks the whole card history back from the moment the sync started, and takes that moment as the watermark", async () => {
    const s = cardSync({ cardLastSync: null, mainDelayMs: 5_000, listOnlyAsked: true });
    const out = await run(s);
    expect(out.perAccount[0].error).toBeUndefined();
    expect(s.posts.length).toBeGreaterThan(0);
    // The newest window ends where the sync began, not where the main part finished.
    expect(s.posts[0].timeTo).toBe(NOW.toISOString());
    expect(s.cardLastSync()).toBe(NOW.toISOString());
    expect(Date.now()).toBeGreaterThan(NOW.getTime() + 5_000);
  });

  it("asks for nothing at the start when there is no card watermark yet, or a full backfill is due", async () => {
    // A finished report covers every window, so no request is needed anywhere.
    const noWatermark = cardSync({ cardLastSync: null });
    await run(noWatermark);
    expect(noWatermark.events).not.toContain("POST");
    expect(noWatermark.events).toContain("import card");

    const backfill = cardSync({ lastSync: null });
    await run(backfill);
    expect(backfill.events).not.toContain("POST");
  });

  it("does not ask when the card history was refreshed less than 3 hours ago", async () => {
    const recent = new Date(NOW.getTime() - 60 * 60_000).toISOString();
    const s = cardSync({ cardLastSync: recent });
    const out = await run(s);
    expect(s.events).not.toContain("POST");
    expect(s.events).not.toContain("GET list");
    expect(out.perAccount[0].log.join("\n")).toMatch(/Card history refreshed 60 min ago; next refresh in 120 min\./);
    expect(s.cardLastSync()).toBe(recent);
  });
});

// --- a dropped connection during a sync ---------------------------------------

const lostConnection = () => new Error("Failed to fetch");

describe("runSyncAll — repeats host calls after a lost connection", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    net((url) => routeFetch(url));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const api = (m: { ctx: unknown }) => (m.ctx as { api: Record<string, Record<string, unknown>> }).api;
  const savedResult = (storage: Map<string, string>) => JSON.parse(storage.get(lastResultKey("c1")) ?? "null");

  it("gets through two drops of a read after the card step (the failure that was reported)", async () => {
    const s = (() => {
      // The card rig of the section above, in TRANSACTIONS mode.
      const events: string[] = [];
      net(async (url: string, req: Req) => {
        const u = String(url);
        if (u.includes("/exports")) {
          return req.method === "POST"
            ? jsonResponse({ reportId: 5 })
            : jsonResponse([{ ...FINISHED_REPORT, reportId: 5, timeFrom: "2000-01-01T00:00:00Z" }]);
        }
        if (u.includes("amazonaws.com")) return textResponse(CARD_CSV);
        if (u.includes("account/summary")) return jsonResponse({ id: 99, currency: "GBP" });
        return routeFetch(u);
      });
      const made = makeCtx({});
      made.storage.set("t212_sync_c1", JSON.stringify({ lastSync: "2026-01-01T00:00:00.000Z", cardLastSync: TWO_DAYS_AGO, importedRefs: [] }));
      made.storage.set("t212_settings", JSON.stringify({ env: "demo", extractCard: true }));
      made.importFn.mockImplementation(async (acts: ActivityImport[]) => {
        if (acts.some((a) => a.accountId === "acc-new")) events.push("card imported");
        return { summary: { imported: acts.length, skipped: 0, duplicates: 0 } };
      });
      return { ...made, events };
    })();
    let drops = 0;
    api(s).activities.getAll = async () => {
      if (s.events.includes("card imported") && drops < 2) {
        drops++;
        throw lostConnection();
      }
      return [];
    };

    const out = await driven(runSyncAll(s.ctx as never));
    expect(drops).toBe(2);
    expect(out.perAccount[0].error).toBeUndefined();
  });

  it("links a pair even though the list of accounts drops once while linking", async () => {
    const rows: Record<string, Record<string, unknown>[]> = {
      "acc-1": [{ id: "dep", accountId: "acc-1", activityType: "DEPOSIT", date: new Date("2026-03-02T10:00:00Z"), amount: "500", currency: "EUR" }],
      bank: [{ id: "w1", accountId: "bank", activityType: "WITHDRAWAL", date: new Date("2026-03-01T09:00:00Z"), amount: "500", currency: "EUR", comment: "Trading TwoOneTwo 4098937" }],
    };
    const m = makeCtx({ existingAccounts: [{ id: "acc-1", providerAccountId: "4098937" }, { id: "bank", providerAccountId: "m1" }] });
    let dropped = false;
    api(m).accounts.getAll = async () => {
      // The first call once the main rows are in is the one that links them.
      if (m.importFn.mock.calls.length > 0 && !dropped) {
        dropped = true;
        throw lostConnection();
      }
      return [
        { id: "acc-1", provider: "trading212-addon", providerAccountId: "4098937", accountType: "SECURITIES" },
        { id: "bank", provider: "monzo-addon", providerAccountId: "m1", accountType: "CASH" },
      ];
    };
    const links: [string, string][] = [];
    Object.assign(api(m).activities, {
      getAll: async (id: string) => rows[id] ?? [],
      getTransferPair: async () => null,
      saveMany: async () => ({ errors: [] }),
      linkTransfer: async (o: string, i: string) => void links.push([o, i]),
    });

    await driven(runSyncAll(m.ctx as never));
    expect(dropped).toBe(true);
    expect(links).toEqual([["w1", "dep"]]);
  });

  it("saves the result of an account that failed with a 401 although storage drops twice while saving it", async () => {
    net((url) => (String(url).includes("/orders") ? textResponse("no", 401) : routeFetch(url)));
    const m = makeCtx({});
    const set = api(m).storage.set as (k: string, v: string) => Promise<void>;
    let drops = 0;
    api(m).storage.set = async (k: string, v: string) => {
      if (k === lastResultKey("c1") && drops < 2) {
        drops++;
        throw lostConnection();
      }
      return set(k, v);
    };

    const out = await driven(runSyncAll(m.ctx as never));
    expect(drops).toBe(2);
    expect(out.perAccount[0].error).toBe("Trading 212 rejected this API key. Check it in Settings.");
    const saved = savedResult(m.storage);
    expect(saved.error).toBe(out.perAccount[0].error);
    expect(saved.log.join("\n")).toContain("Error: Trading 212 rejected this API key");
  });

  it("saves the failed result when a read stays down until the account gives up and then comes back", async () => {
    const m = makeCtx({});
    const getAll = api(m).activities.getAll as () => Promise<unknown[]>;
    let calls = 0;
    // Down for 100 s from the start: longer than the 90 s a read gets.
    api(m).activities.getAll = async () => {
      calls++;
      if (Date.now() - NOW.getTime() < 100_000) throw lostConnection();
      return getAll();
    };

    const out = await driven(runSyncAll(m.ctx as never));
    expect(calls).toBeGreaterThan(5); // repeated, not given up on at once
    expect(Date.now() - NOW.getTime()).toBeGreaterThanOrEqual(90_000);
    expect(out.perAccount[0].error).toBe("Failed to fetch");
    expect(savedResult(m.storage).error).toBe("Failed to fetch");
  });

  it("starts although the settings read drops once at the start", async () => {
    const m = makeCtx({});
    const get = api(m).storage.get as (k: string) => Promise<string | null>;
    let dropped = false;
    api(m).storage.get = async (k: string) => {
      if (k === KEYS.settings && !dropped) {
        dropped = true;
        throw lostConnection();
      }
      return get(k);
    };

    const out = await driven(runSyncAll(m.ctx as never));
    expect(dropped).toBe(true);
    expect(out.perAccount[0].error).toBeUndefined();
    expect(out.perAccount[0].imported).toBe(1);
  });

  it("saves the activity feed of the dashboard although storage drops once", async () => {
    const m = makeCtx({});
    const set = api(m).storage.set as (k: string, v: string) => Promise<void>;
    let drops = 0;
    api(m).storage.set = async (k: string, v: string) => {
      if (k === KEYS.lastSteps && drops < 1) {
        drops++;
        throw lostConnection();
      }
      return set(k, v);
    };
    const { result } = renderHook(() => useSync(m.ctx as never));
    await act(async () => {
      await driven(result.current.syncAll());
    });
    expect(drops).toBe(1);
    expect(JSON.parse(m.storage.get(KEYS.lastSteps) ?? "[]").length).toBeGreaterThan(0);
  });
});

describe("runSyncAll — a connection lost while Wealthfolio saves rows", () => {
  const DEPOSIT_TIME = "2026-05-20T10:00:00.000Z";
  const deposit = (reference: string) => ({ type: "DEPOSIT", amount: 50, currency: "GBP", dateTime: DEPOSIT_TIME, reference });
  const LAST_SYNC = "2026-01-01T00:00:00.000Z";

  // The importer looks again after 1 s and 3 s before it gives up on rows the host may still be saving.
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date("2026-06-01T12:00:00.000Z"), toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("does not take a new deposit for the identical one the account already holds: nothing is recorded, the watermark stays, and the next sync stores exactly one more", async () => {
    const host = new FakeWealthfolio([{ id: "acc-1", name: "Invest", currency: "GBP", trackingMode: "TRANSACTIONS" }]);
    host.storage.set("t212_settings", JSON.stringify({ env: "demo" }));
    host.storage.set("t212_connections", JSON.stringify([{ id: "c1", name: "Invest", accountId: "acc-1" }]));
    host.storage.set("t212_sync_c1", JSON.stringify({ lastSync: LAST_SYNC, importedRefs: [] }));
    host.secrets.set("t212_auth_c1", btoa("kid-c1:sec"));
    net((url) =>
      String(url).includes("/history/transactions")
        ? jsonResponse({ items: [deposit("NEW"), deposit("OLD")], nextPagePath: null })
        : jsonResponse({ items: [], nextPagePath: null }),
    );
    (host.ctx.api as unknown as { network: { request: (r: Req) => Promise<Res> } }).network.request = async (req) => netHandler(req.url, req);
    // The account already holds a deposit with the same content, imported some other way.
    await new ActivityImporter(host.ctx).importRows([[mapTransactionToActivity(deposit("OLD") as never, "acc-1")]]);
    expect(host.rows("acc-1")).toHaveLength(1);

    // The connection drops on the way back from the first import call, before Wealthfolio stored anything.
    const realImport = host.ctx.api.activities.import;
    let dropped = false;
    host.ctx.api.activities.import = (async (rows: ActivityImport[]) => {
      if (!dropped) {
        dropped = true;
        throw new Error("Failed to fetch");
      }
      return realImport(rows);
    }) as typeof realImport;

    const first = await driven(runSyncAll(host.ctx, {}));
    expect(dropped).toBe(true);
    expect(first.perAccount[0].error).toBe(
      "The connection dropped while Wealthfolio was saving 1 row, and it is not there yet. The next sync checks again and adds what is missing.",
    );
    expect(refsOf(host.storage, "c1")).not.toContain("t212-txn-NEW");
    expect(JSON.parse(host.storage.get("t212_sync_c1")!).lastSync).toBe(LAST_SYNC);
    expect(host.rows("acc-1")).toHaveLength(1);

    const second = await driven(runSyncAll(host.ctx, {}));
    expect(second.perAccount[0].error).toBeUndefined();
    expect(host.rows("acc-1")).toHaveLength(2);
    expect(JSON.parse(host.storage.get("t212_sync_c1")!).lastSync).not.toBe(LAST_SYNC);
  });
});

describe("runSyncAll — an identical card purchase later the same day, after a refresh in between", () => {
  const DAY = "2026-06-01";
  const at = (hhmm: string) => new Date(`${DAY}T${hhmm}:00.000Z`);

  beforeEach(() => {
    vi.useFakeTimers({ now: at("10:00"), toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const purchase = (id: string, time: string) =>
    `Card debit,${DAY}T${time}:00.000Z,-4.50,GBP,PRET A MANGER,RESTAURANTS,${id}`;

  /** Trading 212 whose export holds every purchase in `purchases` that lies inside the window asked for. */
  function setup(purchases: string[]) {
    const host = new FakeWealthfolio([{ id: "acc-1", name: "Invest", currency: "GBP", trackingMode: "TRANSACTIONS" }]);
    host.storage.set("t212_settings", JSON.stringify({ env: "demo", extractCard: true }));
    host.storage.set("t212_connections", JSON.stringify([{ id: "c1", name: "Invest", accountId: "acc-1" }]));
    host.storage.set(
      "t212_sync_c1",
      JSON.stringify({ lastSync: "2026-01-01T00:00:00.000Z", cardLastSync: "2026-05-30T10:00:00.000Z", importedRefs: [] }),
    );
    host.secrets.set("t212_auth_c1", btoa("kid-c1:sec"));
    const windows: { timeFrom: string; timeTo: string }[] = [];
    net(async (url: string, req: Req) => {
      const u = String(url);
      if (u.includes("/exports")) {
        if (req.method === "POST") {
          windows.push(JSON.parse(req.body!));
          return jsonResponse({ reportId: windows.length });
        }
        return jsonResponse(windows.map((w, i) => ({ ...FINISHED_REPORT, reportId: i + 1, timeFrom: w.timeFrom, timeTo: w.timeTo, downloadLink: `https://test.amazonaws.com/${i + 1}.csv` })));
      }
      if (u.includes("amazonaws.com")) {
        const w = windows[Number(/\/(\d+)\.csv/.exec(u)![1]) - 1]!;
        const inside = purchases.filter((p) => {
          const t = Date.parse(p.split(",")[1]!);
          return t >= Date.parse(w.timeFrom) && t <= Date.parse(w.timeTo);
        });
        return textResponse([CARD_HDR, ...inside].join("\n"));
      }
      if (u.includes("account/summary")) return jsonResponse({ id: 99, currency: "GBP" });
      return jsonResponse({ items: [], nextPagePath: null });
    });
    (host.ctx.api as unknown as { network: { request: (r: Req) => Promise<Res> } }).network.request = async (req) => netHandler(req.url, req);
    const sync = async (now: Date) => {
      vi.setSystemTime(now);
      const out = await driven(runSyncAll(host.ctx, {}));
      expect(out.perAccount[0].error, out.perAccount[0].log.join("\n")).toBeUndefined();
      return out;
    };
    const card = () => host.accounts.find((a) => a.id !== "acc-1")!.id;
    const rows = (account: string, type: string) => host.rows(account).filter((r) => r.activityType === type);
    const cardLastSync = () => JSON.parse(host.storage.get("t212_sync_c1")!).cardLastSync as string;
    return { host, windows, sync, card, rows, cardLastSync, purchases };
  }

  it("stores both purchases and their funding transfers, and a third refresh adds nothing", async () => {
    const purchases = [purchase("P1", "09:00")];
    const s = setup(purchases);
    await s.sync(at("10:00"));
    expect(s.rows(s.card(), "WITHDRAWAL")).toHaveLength(1);
    expect(s.cardLastSync()).toBe(at("10:00").toISOString());

    purchases.push(purchase("P2", "16:00")); // identical, later the same day
    await s.sync(at("16:30"));
    expect(s.rows(s.card(), "WITHDRAWAL")).toHaveLength(2);
    expect(s.rows(s.card(), "TRANSFER_IN")).toHaveLength(2);
    expect(s.rows("acc-1", "TRANSFER_OUT")).toHaveLength(2);
    // The watermark is the moment of the request, not the start of the wider window.
    expect(s.cardLastSync()).toBe(at("16:30").toISOString());
    // The window began early enough to hold the earlier purchase: the start of the previous UTC day.
    expect(s.windows[1]!.timeFrom).toBe("2026-05-31T00:00:00.000Z");

    const before = s.host.rows().length;
    await s.sync(at("20:00"));
    expect(s.host.rows().length).toBe(before);
    expect(s.rows(s.card(), "WITHDRAWAL")).toHaveLength(2);
    expect(s.rows(s.card(), "TRANSFER_IN")).toHaveLength(2);
    expect(s.rows("acc-1", "TRANSFER_OUT")).toHaveLength(2);
    expect(s.cardLastSync()).toBe(at("20:00").toISOString());
  });

  it("sends a card row Wealthfolio refuses once per sync, not once from the refused list and again from the export", async () => {
    const s = setup([purchase("P1", "09:00")]);
    s.host.policy = (a) => (a.activityType === "WITHDRAWAL" ? "Preparation failed: category unknown" : null);
    const refused = () => (JSON.parse(s.host.storage.get("t212_refused_c1") ?? '{"entries":[]}').entries as { id: string; attempts: number }[]);
    const sentOnce = () => s.host.importCalls.flatMap((c) => c.sentIds).filter((id) => id === "t212-txn-P1");
    const at3h = [at("10:00"), at("14:00"), at("18:00")];
    for (const [i, when] of at3h.entries()) {
      const before = sentOnce().length;
      vi.setSystemTime(when);
      const out = await driven(runSyncAll(s.host.ctx, {}));
      const r = out.perAccount[0];
      expect(r.error).toMatch(/refused/);
      expect(refused().map((e) => e.id)).toEqual(["t212-txn-P1"]);
      expect(refused()[0].attempts).toBe(i + 1);
      expect(sentOnce().length - before).toBe(1);
      expect(s.windows).toHaveLength(i + 1); // the export was asked for every time
    }
    expect(s.rows(s.card(), "WITHDRAWAL")).toHaveLength(0);
  });

  it("keeps the first purchase when the wider window shows it again", async () => {
    const s = setup([purchase("P1", "09:00")]);
    await s.sync(at("10:00"));
    await s.sync(at("14:00")); // nothing new
    expect(s.rows(s.card(), "WITHDRAWAL")).toHaveLength(1);
    expect(s.rows(s.card(), "TRANSFER_IN")).toHaveLength(1);
  });
});
