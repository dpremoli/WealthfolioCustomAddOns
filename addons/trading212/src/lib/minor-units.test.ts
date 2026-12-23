import { describe, expect, it } from "vitest";
import type { ActivityImport } from "@wealthfolio/addon-sdk";
import { FakeWealthfolio } from "@wf-addons/kit/testing";
import { ActivityImporter } from "./importer";
import { healPennyRates, pennyRateTrades, type StoredTrade } from "./minor-units";

const RATES = [{ fromCurrency: "GBP", toCurrency: "EUR", rate: 1.17 }];
const trade = (fxRate: number, extra: Partial<StoredTrade> = {}): StoredTrade => ({
  id: `t-${fxRate}`,
  activityType: "BUY",
  date: "2024-10-15T10:00:00.000Z",
  currency: "GBP",
  fxRate,
  ...extra,
});

describe("pennyRateTrades", () => {
  it("finds the trades in pounds whose rate is per penny, with the rate per pound", () => {
    const { fixes, unchecked } = pennyRateTrades([trade(0.0119762), trade(1.19762), trade(0.0119762, { activityType: "DIVIDEND" })], "EUR", RATES);
    expect(fixes.map((f) => [f.row.id, f.fxRate])).toEqual([["t-0.0119762", 1.19762]]);
    expect(unchecked).toEqual([]);
  });

  it("leaves trades in the account's own currency, in other currencies, and without a rate", () => {
    // CHF has no minor unit Wealthfolio converts, so its rate is never one per centime.
    const rows = [trade(0.0119762, { currency: "EUR" }), trade(0.0105, { currency: "CHF" }), trade(0, {})];
    expect(pennyRateTrades(rows, "EUR", [...RATES, { fromCurrency: "CHF", toCurrency: "EUR", rate: 1.05 }]).fixes).toEqual([]);
    // USD is the major of USX: a USD trade at a normal rate is not taken for one per cent.
    expect(pennyRateTrades([trade(0.92, { currency: "USD" })], "EUR", [{ fromCurrency: "EUR", toCurrency: "USD", rate: 1.087 }]).fixes).toEqual([]);
  });

  it("does not guess without a current rate", () => {
    const { fixes, unchecked } = pennyRateTrades([trade(0.0119762)], "EUR", []);
    expect(fixes).toEqual([]);
    expect(unchecked).toHaveLength(1);
  });
});

describe("healPennyRates against the fake host", () => {
  it("puts the rate of a trade 2.6.4 stored per penny right, and the euros it cost come back", async () => {
    const wf = new FakeWealthfolio([{ id: "inv", name: "Invest", currency: "EUR" }]);
    wf.rates = RATES;
    // As 2.6.4 sent it: pence, at euros per penny. Wealthfolio makes the price pounds, keeps the rate.
    const rr: ActivityImport = {
      id: "t212-order-RR1", accountId: "inv", activityType: "BUY" as ActivityImport["activityType"], date: "2024-10-15T10:00:00.000Z",
      symbol: "RR", exchangeMic: "XLON", instrumentType: "EQUITY", quantity: 19.0384, unitPrice: 540.2, currency: "GBX", fxRate: 0.0119762,
      isValid: true, isDraft: false,
    };
    await new ActivityImporter(wf.ctx).importRows([[rr]]);
    expect(wf.cash("inv")).toBeCloseTo(-1.23, 2);

    const log: string[] = [];
    expect(await healPennyRates(wf.ctx, wf.rows("inv"), "inv", "EUR", log)).toBe(1);
    expect(wf.cash("inv")).toBeCloseTo(-123.17, 1);
    expect(log.join("\n")).toMatch(/Fixed the exchange rate of 1 trade priced in pence/);
    // Done once: nothing left to fix.
    expect(await healPennyRates(wf.ctx, wf.rows("inv"), "inv", "EUR", [])).toBe(0);
  });

  /** Three trades as 2.6.4 stored them (pence, rate per penny), with comments on two of them. */
  async function threePennyTrades() {
    const wf = new FakeWealthfolio([{ id: "inv", name: "Invest", currency: "EUR" }]);
    wf.rates = RATES;
    const mk = (n: number, comment?: string): ActivityImport => ({
      id: `t212-order-RR${n}`, accountId: "inv", activityType: "BUY" as ActivityImport["activityType"], date: `2024-10-1${n}T10:00:00.000Z`,
      symbol: "RR", exchangeMic: "XLON", instrumentType: "EQUITY", quantity: 10 * n, unitPrice: 540.2, currency: "GBX", fxRate: 0.0119762,
      isValid: true, isDraft: false, comment,
    });
    await new ActivityImporter(wf.ctx).importRows([[mk(1, "RR buy one")], [mk(2)], [mk(3, "RR buy three")]]);
    return wf;
  }

  it("fixes the trades Wealthfolio can save when one of them is missing, and counts only those", async () => {
    const wf = await threePennyTrades();
    // Copies, so the in-memory change is told apart from the host's own rows.
    const rows: StoredTrade[] = wf.rows("inv").map((r) => ({ ...r }));
    const ghost: StoredTrade = { ...rows[0]!, id: "deleted-in-wealthfolio" };
    const cashBefore = wf.cash("inv");

    const log: string[] = [];
    expect(await healPennyRates(wf.ctx, [rows[0]!, ghost, rows[1]!, rows[2]!], "inv", "EUR", log)).toBe(3);
    // The stored rate is right and the cash shows it (the old code asked for all four at once: nothing was stored).
    expect(wf.rows("inv").map((r) => r.fxRate)).toEqual([1.19762, 1.19762, 1.19762]);
    expect(wf.cash("inv")).toBeCloseTo(cashBefore * 100, 1);
    // In memory only the saved rows changed.
    expect(rows.map((r) => r.fxRate)).toEqual([1.19762, 1.19762, 1.19762]);
    expect(ghost.fxRate).toBe(0.0119762);
    expect(log.filter((l) => l.startsWith("Could not fix the rate of trade deleted-in-wealthfolio:"))).toHaveLength(1);
    expect(log.join("\n")).toMatch(/Fixed the exchange rate of 3 trades priced in pence/);
  });

  it("sends each update with its trade's comment, null when it has none", async () => {
    const wf = await threePennyTrades();
    const sent: Record<string, unknown>[] = [];
    const real = wf.ctx.api.activities.saveMany;
    wf.ctx.api.activities.saveMany = async (req) => {
      sent.push(...((req.updates ?? []) as unknown as Record<string, unknown>[]));
      return real(req);
    };
    await healPennyRates(wf.ctx, wf.rows("inv").map((r) => ({ ...r })), "inv", "EUR", []);
    expect(sent.map((u) => u.comment)).toEqual(["RR buy one", null, "RR buy three"]);
  });

  it("counts nothing and logs no fix when Wealthfolio refuses the only trade", async () => {
    const wf = await threePennyTrades();
    const rows: StoredTrade[] = [{ ...wf.rows("inv")[0]!, id: "deleted-in-wealthfolio" }];
    const log: string[] = [];
    expect(await healPennyRates(wf.ctx, rows, "inv", "EUR", log)).toBe(0);
    expect(rows[0]!.fxRate).toBe(0.0119762);
    expect(log.join("\n")).not.toMatch(/Fixed/);
    expect(log.join("\n")).toMatch(/Could not fix the rate of trade deleted-in-wealthfolio/);
  });
});
