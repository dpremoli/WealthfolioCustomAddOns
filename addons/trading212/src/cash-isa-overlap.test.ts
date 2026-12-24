/**
 * The Cash ISA's writers (a CSV import, and the bank step that every portfolio refresh in every tab
 * triggers) in two tabs at once against one fake Wealthfolio, each tab with its own copy of the module.
 * What keeps the second out is the claim the lock keeps in add-on storage. These tests use the real
 * settle time of the lock (2 s), so they take a few seconds each.
 */
import type { ActivityImport } from "@wealthfolio/addon-sdk";
import { FakeWealthfolio } from "@wf-addons/kit/testing";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

type Settle = { __wfSyncLockSettleMs?: number };
const g = globalThis as Settle;
let savedSettle: number | undefined;
beforeAll(() => {
  savedSettle = g.__wfSyncLockSettleMs;
  delete g.__wfSyncLockSettleMs;
});
afterAll(() => {
  if (savedSettle === undefined) delete g.__wfSyncLockSettleMs;
  else g.__wfSyncLockSettleMs = savedSettle;
});

type CashIsaModule = typeof import("./lib/cash-isa");
/** A copy of the add-on with its own module state (and lock), as a second browser tab has. */
async function newTab(): Promise<CashIsaModule> {
  vi.resetModules();
  return import("./lib/cash-isa");
}

const SLOW_MS = 30_000;
const ISA = "wf-isa";
const BANK = "wf-bank";
const REF = "12345678"; // synthetic
const PAYEE = `Trading 212 | Savings | Ref: ${REF}`;

const CSV_HEADER = "Action,Time (UTC),Notes,ID,Total,Currency (Total)";
const deposit = (n: number, day: string, amount: number) =>
  `Deposit,${day} 09:00:00+00:00,Bank Transfer,9f1c2d3e-0000-4000-8000-${String(n).padStart(12, "0")},${amount.toFixed(2)},GBP`;

describe("two tabs handling one portfolio refresh", () => {
  it(
    "add the Cash ISA's side of a bank transfer once; the tab that finds the lock taken is refused, and its next look adds nothing",
    { timeout: SLOW_MS },
    async () => {
      const host = new FakeWealthfolio([
        {
          id: ISA,
          name: "Cash ISA",
          accountType: "CASH",
          currency: "GBP",
          provider: "trading212-addon",
          providerAccountId: "t212-cash-isa",
        },
        { id: BANK, name: "Bank", accountType: "CASH", currency: "GBP" },
      ]);
      const [a, b] = [await newTab(), await newTab()];
      await a.setCashIsaRefs(host.ctx, [REF]);
      await host.ctx.api.activities.import([
        {
          accountId: BANK,
          activityType: "WITHDRAWAL",
          amount: 750,
          date: "2026-05-20T10:00:00.000Z",
          comment: PAYEE,
          currency: "GBP",
          symbol: "$CASH-GBP",
          isValid: true,
          isDraft: false,
          forceImport: true,
        } as ActivityImport,
      ]);

      const [ra, rb] = await Promise.allSettled([
        a.syncCashIsaFromBank(host.ctx),
        b.syncCashIsaFromBank(host.ctx),
      ]);
      const done = [ra, rb].filter((r) => r.status === "fulfilled");
      const refused = [ra, rb].filter((r): r is PromiseRejectedResult => r.status === "rejected");
      expect(done).toHaveLength(1);
      expect(refused).toHaveLength(1);
      // (Not `instanceof`: each tab has its own copy of the kit's class.)
      expect(refused[0]!.reason).toMatchObject({
        name: "SyncBusyError",
        retryAfterMs: 3 * 60 * 1000,
      });
      expect(host.rows(ISA), "the Cash ISA side, once").toHaveLength(1);
      expect(host.links).toHaveLength(1);

      // The refused tab looks again at the next refresh: the claim is free and there is nothing left to add.
      const later = await (ra.status === "rejected" ? a : b).syncCashIsaFromBank(host.ctx);
      expect(later).toMatchObject({ created: 0, linked: 0, removed: 0, failed: [] });
      expect(host.rows(ISA)).toHaveLength(1);
      expect(host.rows(BANK)).toHaveLength(1);
    }
  );
});

describe("two overlapping Cash ISA CSV imports into a first-time account", () => {
  it("give one account and each row once", { timeout: SLOW_MS }, async () => {
    const host = new FakeWealthfolio([
      { id: BANK, name: "Bank", accountType: "CASH", currency: "GBP" },
    ]);
    const [a, b] = [await newTab(), await newTab()];
    const text = [CSV_HEADER, deposit(1, "2026-05-22", 750), deposit(2, "2026-06-01", 100)].join(
      "\n"
    );
    const create =
      (m: CashIsaModule) => (locked: Parameters<CashIsaModule["ensureCashIsaAccount"]>[0]) =>
        m.ensureCashIsaAccount(locked, "GBP");
    const importIn = async (m: CashIsaModule) =>
      m.importCashIsa(host.ctx, create(m), (await m.parseCashIsaCsv(text, "")).activities);

    const [ra, rb] = await Promise.allSettled([importIn(a), importIn(b)]);
    const ok = [ra, rb].filter(
      (r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof importIn>>> =>
        r.status === "fulfilled"
    );
    const refused = [ra, rb].filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(ok).toHaveLength(1);
    expect(ok[0]!.value).toMatchObject({ imported: 2, duplicates: 0 });
    expect(refused).toHaveLength(1);
    expect(refused[0]!.reason).toMatchObject({ name: "SyncBusyError" });

    const created = host.accounts.filter(
      (acc) => (acc as { providerAccountId?: string }).providerAccountId === "t212-cash-isa"
    );
    expect(created, "one Cash ISA account").toHaveLength(1);
    expect(host.accounts).toHaveLength(2);
    expect(host.rows(created[0]!.id)).toHaveLength(2);

    // The refused tab retries once the claim is free: the account is found, every row is already there.
    const again = await (ra.status === "rejected" ? importIn(a) : importIn(b));
    expect(again).toMatchObject({ imported: 0, duplicates: 2 });
    expect(host.accounts).toHaveLength(2);
    expect(host.rows(created[0]!.id)).toHaveLength(2);
  });
});
