/**
 * Two syncs at once against one fake Wealthfolio: two instances of the add-on (two browser tabs, each
 * with its own copy of the module) and one instance started twice (a manual sync during the
 * background one, or the other way round). The lock keeps one claim in add-on storage, which the tabs
 * share, and an in-tab flag, so one run syncs and the other is refused: trades, deposits, dividends,
 * interest and card spending are stored once. These tests use the real settle time of the lock (2 s:
 * it waits that long after writing its claim to see whether another tab wrote one too), so they take
 * a few seconds each. A claim lost during a run is covered in claim-lost.test.ts.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { FakeWealthfolio, settleOverlap, tallyStored } from "@wf-addons/kit/testing";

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

type RunSyncAll = typeof import("./hooks/use-sync").runSyncAll;

// Same data as e2e-host.test.tsx (109 rows once synced), copied because importing that file would run its tests.
const HDR =
  "Action,Time,ISIN,Ticker,Name,No. of shares,Price / share,Currency (Price / share),Exchange rate,Total," +
  "Currency (Total),Withholding tax,Currency (Withholding tax),Charge amount,Currency (Charge amount),Notes,ID," +
  "Currency conversion fee,Currency (Currency conversion fee),Merchant name,Merchant category";
const COLS = HDR.split(",");
const row = (cells: Record<string, string | number>) =>
  COLS.map((c) => String(cells[c] ?? "")).join(",");
const day = (ago: number) => new Date(Date.now() - ago * 86_400_000).toISOString().slice(0, 10);
const gbp = { "Currency (Total)": "GBP", "Currency (Price / share)": "GBP" };
const deposit = (id: string, ago: number, amount: number) =>
  row({ Action: "Deposit", Time: `${day(ago)}T08:00:00Z`, Total: amount, ...gbp, ID: id });
const trade = (
  side: "buy" | "sell",
  id: string,
  ago: number,
  sym: string,
  shares: number,
  price: number
) =>
  row({
    Action: `Market ${side}`,
    Time: `${day(ago)}T10:00:00Z`,
    ISIN: `GB00${sym}000001`,
    Ticker: `${sym}_GB_EQ`,
    Name: sym,
    "No. of shares": shares,
    "Price / share": price,
    Total: +(shares * price).toFixed(2),
    ...gbp,
    ID: id,
  });
const dividend = (ago: number, sym: string, shares: number, total: number) =>
  row({
    Action: "Dividend (Ordinary)",
    Time: `${day(ago)}T06:00:00Z`,
    ISIN: `GB00${sym}000001`,
    Ticker: `${sym}_GB_EQ`,
    Name: sym,
    "No. of shares": shares,
    Total: total,
    ...gbp,
  });
const interest = (id: string, ago: number, amount: number) =>
  row({ Action: "Interest on cash", Time: `${day(ago)}T06:00:00Z`, Total: amount, ...gbp, ID: id });
const cardDebit = (id: string, ago: number, amount: number) =>
  row({
    Action: "Card debit",
    Time: `${day(ago)}T12:00:00Z`,
    Total: -amount,
    ...gbp,
    "Merchant name": "SAINSBURYS",
    "Merchant category": "RETAIL_STORES",
    ID: id,
  });

/** Invest: deposits, trades, dividends, interest, 25 card spends (each with its funding pair). ISA: a deposit, 2 buys, a dividend. */
const INVEST = [
  HDR,
  deposit("DEP-A", 300, 5000),
  deposit("DEP-B", 200, 3000),
  deposit("DEP-C", 100, 1000),
];
for (let i = 0; i < 12; i++)
  INVEST.push(trade("buy", `BUY-AAA-${i}`, 280 - i * 10, "AAA", 2, 100 + i));
for (let i = 0; i < 6; i++)
  INVEST.push(trade("buy", `BUY-BBB-${i}`, 270 - i * 10, "BBB", 1.5, 50 + i));
INVEST.push(
  trade("sell", "SELL-AAA-1", 90, "AAA", 4, 130),
  dividend(80, "AAA", 20, 12.5),
  dividend(40, "AAA", 20, 13.5),
  dividend(60, "BBB", 9, 4.25)
);
for (let i = 0; i < 5; i++) INVEST.push(interest(`INT-${i}`, 30 - i, 0.35 + i / 100));
for (let i = 0; i < 25; i++) INVEST.push(cardDebit(`CARD-${i}`, 60 - i, 5 + i));
const ISA = [
  HDR,
  deposit("ISA-DEP-A", 250, 4000),
  trade("buy", "ISA-BUY-1", 240, "CCC", 3, 200),
  trade("buy", "ISA-BUY-2", 230, "CCC", 2, 210),
  dividend(70, "CCC", 5, 6.1),
];
const CSV: Record<string, string[]> = { t212_auth_inv: INVEST, t212_auth_isa: ISA };
const POSITIONS: Record<string, { sym: string; qty: number }[]> = {
  t212_auth_inv: [
    { sym: "AAA", qty: 20 },
    { sym: "BBB", qty: 9 },
  ],
  t212_auth_isa: [{ sym: "CCC", qty: 5 }],
};
/** What one sync stores: 30 on Invest, its 25 card spends with 2 funding rows each, and 4 on the ISA. */
const ONE_SYNC = 109;

const json = (body: unknown) => ({ status: 200, headers: {}, body: JSON.stringify(body) });

/**
 * A Trading 212 API that serves each key its export on EVERY request. The end-to-end test's mock
 * serves it once per key and an empty file after that, so a second sync would get nothing and
 * show no duplicates whatever the add-on does.
 */
function installTrading212(host: FakeWealthfolio) {
  (host.ctx.api as unknown as { network: { request: unknown } }).network.request = async (req: {
    url: string;
    auth?: { secretKey: string };
  }) => {
    const secret = req.auth?.secretKey ?? "";
    if (req.url.includes("amazonaws.com")) {
      return {
        status: 200,
        headers: {},
        body: CSV[/\/([^/]+)\.csv/.exec(req.url)?.[1] ?? ""].join("\n"),
      };
    }
    if (req.url.includes("/exports")) {
      return json([
        {
          reportId: 1,
          status: "Finished",
          downloadLink: `https://test.amazonaws.com/${secret}.csv`,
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
    if (req.url.includes("account/summary")) {
      const acc = secret === "t212_auth_inv" ? "acc-inv" : "acc-isa";
      return json({
        id: acc === "acc-inv" ? 11 : 22,
        currency: "GBP",
        cash: { availableToTrade: host.cash(acc) },
      });
    }
    if (req.url.includes("/positions")) {
      return json(
        (POSITIONS[secret] ?? []).map((p) => ({
          instrument: {
            ticker: `${p.sym}_GB_EQ`,
            isin: `GB00${p.sym}000001`,
            name: p.sym,
            currency: "GBP",
          },
          quantity: p.qty,
        }))
      );
    }
    return json({ items: [], nextPagePath: null });
  };
}

function newHost() {
  const host = new FakeWealthfolio([
    { id: "acc-inv", name: "Trading 212 (Invest)", currency: "GBP", trackingMode: "TRANSACTIONS" },
    { id: "acc-isa", name: "Trading 212 (ISA)", currency: "GBP", trackingMode: "TRANSACTIONS" },
  ]);
  host.storage.set("t212_settings", JSON.stringify({ env: "demo", extractCard: true }));
  host.storage.set(
    "t212_connections",
    JSON.stringify([
      { id: "inv", name: "Trading 212 (Invest)", accountId: "acc-inv", kind: "invest" },
      { id: "isa", name: "Trading 212 (ISA)", accountId: "acc-isa", kind: "isa" },
    ])
  );
  for (const id of ["inv", "isa"]) host.secrets.set(`t212_auth_${id}`, btoa(`kid-${id}:sec`));
  installTrading212(host);
  return host;
}

/** A copy of the add-on with its own module state, as a second browser tab has. */
async function newInstance(): Promise<RunSyncAll> {
  vi.resetModules();
  return (await import("./hooks/use-sync")).runSyncAll;
}

/** A sync that failed on any account is a broken setup, not a duplicate. */
function expectNoErrors(result: Awaited<ReturnType<RunSyncAll>>) {
  for (const a of result.perAccount) expect(a.error, a.log.join("\n")).toBeUndefined();
}

/** The errors a finished sync reports per account, for `settleOverlap` to tell a refusal from a failure. */
const reportedErrors = (r: Awaited<ReturnType<RunSyncAll>>) =>
  r.perAccount.flatMap((a) => (a.error ? [a.error] : []));

/**
 * Each test loads the add-on's modules several times (`vi.resetModules` and a fresh import for every
 * instance, baseline included) and syncs 109 rows more than once. On a slow or busy machine that outlasts
 * Vitest's default 5 s limit, which failed these tests in a full `pnpm check`, so they get 30 s.
 */
const SLOW_MODULES_MS = 30_000;
const RIGHT = { rows: ONE_SYNC, duplicateKeys: 0 };

/**
 * The same two syncs one after the other must give one sync's rows. If they don't, the setup is
 * broken (the second sync saw no data, an account is missing...) and the overlap result means nothing.
 */
async function expectSequentialBaseline(runs: [RunSyncAll, RunSyncAll]) {
  const host = newHost();
  expectNoErrors(await runs[0](host.ctx, {}));
  expect(tallyStored(host), "baseline: one sync stores 109 rows, none twice").toEqual(RIGHT);
  expect(host.accounts.length, "baseline: the two accounts and one card account").toBe(3);
  expectNoErrors(await runs[1](host.ctx, {}));
  expect(tallyStored(host), "baseline: a second sync after the first adds nothing").toEqual(RIGHT);
}

describe("the Trading 212 mock", () => {
  it("serves the export on every request, so a second sync is not handed an empty file", async () => {
    const host = newHost();
    const download = () =>
      host.ctx.api.network.request({
        url: "https://test.amazonaws.com/t212_auth_inv.csv",
        method: "GET",
      } as never);
    const [first, second] = [await download(), await download()];
    expect(first.body.split("\n")).toHaveLength(INVEST.length);
    expect(second.body).toBe(first.body);
  });
});

describe("overlapping syncs", () => {
  it(
    "two instances at once: one syncs, the other is refused, and every row is stored once",
    { timeout: SLOW_MODULES_MS },
    async () => {
      await expectSequentialBaseline([await newInstance(), await newInstance()]);

      const host = newHost();
      const [a, b] = [await newInstance(), await newInstance()];
      const outcome = await settleOverlap([a(host.ctx, {}), b(host.ctx, {})], reportedErrors);
      expect(outcome).toEqual({ succeeded: 1, refused: 1 });
      expect(tallyStored(host)).toEqual(RIGHT);
      expect(host.accounts.length, "the two accounts and one card account").toBe(3);
    }
  );

  it(
    "a background sync during a manual one is refused, and every row is stored once",
    { timeout: SLOW_MODULES_MS },
    async () => {
      const one = await newInstance();
      await expectSequentialBaseline([one, one]);

      const host = newHost();
      const manual = one(host.ctx, {});
      const background = one(host.ctx, { onlyConnectionIds: new Set(["inv", "isa"]) });
      const [m, bg] = await Promise.allSettled([manual, background]);
      expect(m!.status, "the manual sync ran").toBe("fulfilled");
      expect(bg).toMatchObject({ status: "rejected", reason: { name: "SyncBusyError" } });
      expect(tallyStored(host)).toEqual(RIGHT);
      expect(host.accounts.length).toBe(3);
    }
  );

  it(
    "a manual sync during a background one is refused, and every row is stored once",
    { timeout: SLOW_MODULES_MS },
    async () => {
      const one = await newInstance();
      const host = newHost();
      const background = one(host.ctx, { onlyConnectionIds: new Set(["inv", "isa"]) });
      const manual = one(host.ctx, {});
      const [bg, m] = await Promise.allSettled([background, manual]);
      expect(bg!.status, "the background sync ran").toBe("fulfilled");
      expect(m).toMatchObject({ status: "rejected", reason: { name: "SyncBusyError" } });
      expect(tallyStored(host)).toEqual(RIGHT);
      expect(host.accounts.length).toBe(3);
      // And once it is over, the lock is free again: nothing is added, nothing is refused.
      expectNoErrors(await one(host.ctx, {}));
      expect(tallyStored(host)).toEqual(RIGHT);
    }
  );
});
