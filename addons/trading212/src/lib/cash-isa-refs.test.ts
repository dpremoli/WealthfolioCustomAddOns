import { afterEach, describe, expect, it, vi } from "vitest";
import type { ActivityImport } from "@wealthfolio/addon-sdk";
import { SyncBusyError } from "@wf-addons/kit";
import { FakeWealthfolio } from "@wf-addons/kit/testing";
import { bankRefNote, getUnmatchedMoves, parseRefs, quotesRef } from "./cash-isa-refs";
import { forgetCashIsa, forgetCashIsaLook, getCashIsaState, importCashIsa, parseCashIsaCsv, setCashIsaRefs, syncCashIsaFromBank } from "./cash-isa";

const ISA = "wf-isa";
const BANK = "wf-bank";
const REF = "12345678"; // synthetic
const PAYEE = `Trading 212 | Savings | Ref: ${REF}`;

async function setup(refs = [REF]) {
  forgetCashIsaLook(); // the memory of the last look is per module, not per host
  const host = new FakeWealthfolio([
    { id: ISA, name: "Cash ISA", accountType: "CASH", currency: "GBP", provider: "trading212-addon", providerAccountId: "t212-cash-isa" },
    { id: BANK, name: "Bank", accountType: "CASH", currency: "GBP" },
    { id: "wf-card", name: "Card", accountType: "CASH", currency: "GBP", provider: "trading212-addon", providerAccountId: "1-card" },
  ]);
  await setCashIsaRefs(host.ctx, refs);
  const add = async (accountId: string, activityType: string, amount: number, date: string, comment = PAYEE, currency = "GBP") => {
    const before = new Set(host.rows().map((r) => r.id));
    await host.ctx.api.activities.import([
      { accountId, activityType, amount, date, comment, currency, symbol: `$CASH-${currency}`, isValid: true, isDraft: false, forceImport: true } as ActivityImport,
    ]);
    return host.rows().find((r) => !before.has(r.id))!;
  };
  return {
    host,
    ctx: host.ctx,
    add,
    pay: (amount: number, date: string) => add(BANK, "WITHDRAWAL", amount, date),
    sync: async () => (await syncCashIsaFromBank(host.ctx))!,
    csv: async (...rows: string[]) => {
      const text = ["Action,Time (UTC),Notes,ID,Total,Currency (Total)", ...rows].join("\n");
      return importCashIsa(host.ctx, ISA, (await parseCashIsaCsv(text, "")).activities);
    },
    types: (id: string) => host.rows(id).map((r) => `${r.activityType} ${r.amount}`).sort(),
  };
}

const deposit = (n: number, day: string, amount: number) =>
  `Deposit,${day} 09:00:00+00:00,Bank Transfer,9f1c2d3e-0000-4000-8000-${String(n).padStart(12, "0")},${amount.toFixed(2)},GBP`;
const interest = (n: number, day: string) =>
  `Interest on cash,${day} 06:45:21+00:00,Interest on cash,0cc283e7-0000-4000-8000-${String(n).padStart(12, "0")},1.43,GBP`;

describe("parseRefs and quotesRef", () => {
  it("splits on commas, spaces and new lines, keeps each once and reports the rest", () => {
    expect(parseRefs(` ${REF}, 87654321\n${REF} abc 123`)).toEqual({ refs: [REF, "87654321"], invalid: ["abc", "123"] });
  });

  it("matches the reference as a whole number only", () => {
    expect(quotesRef(PAYEE, [REF])).toBe(true);
    expect(quotesRef(`Ref: 9${REF}`, [REF])).toBe(false);
    expect(quotesRef(`Ref: ${REF}0`, [REF])).toBe(false);
    expect(quotesRef(null, [REF])).toBe(false);
  });
});

describe("a bank transfer quoting the Cash ISA's reference", () => {
  it("gets its Cash ISA side and is linked, once", async () => {
    const t = await setup();
    await t.pay(750, "2026-05-20T10:00:00.000Z");
    expect(await t.sync()).toMatchObject({ created: 1, linked: 1, failed: [], unmatched: [] });
    expect(t.types(BANK)).toEqual(["TRANSFER_OUT 750"]);
    expect(t.types(ISA)).toEqual(["TRANSFER_IN 750"]);
    expect(await t.sync()).toMatchObject({ created: 0, linked: 0, failed: [], unmatched: [] });
    expect(t.host.rows()).toHaveLength(2);
  });

  it("works for money coming back from the Cash ISA", async () => {
    const t = await setup();
    await t.add(BANK, "DEPOSIT", 300, "2026-05-04T10:00:00.000Z");
    await t.sync();
    expect(t.types(BANK)).toEqual(["TRANSFER_IN 300"]);
    expect(t.types(ISA)).toEqual(["TRANSFER_OUT 300"]);
    expect(t.host.links).toHaveLength(1);
  });

  it("pairs two equal transfers on one day one to one; of two runs at once one runs and one is refused", async () => {
    const t = await setup();
    await t.pay(100, "2026-10-10T09:00:00.000Z");
    await t.pay(100, "2026-10-10T09:00:00.000Z");
    const settled = await Promise.allSettled([t.sync(), t.sync()]);
    expect(settled.map((s) => s.status).sort()).toEqual(["fulfilled", "rejected"]);
    const refused = settled.find((s): s is PromiseRejectedResult => s.status === "rejected")!;
    expect(refused.reason).toBeInstanceOf(SyncBusyError);
    expect(t.host.rows(ISA), "stored once").toHaveLength(2);
    expect(t.host.rows(BANK)).toHaveLength(2);
    expect(new Set(t.host.links.flat()).size).toBe(4);
  });

  it("is left alone without the reference, in another currency, or in an account of this add-on", async () => {
    const t = await setup();
    await t.add(BANK, "WITHDRAWAL", 50, "2026-10-01T09:00:00.000Z", "Landlord | Rent");
    await t.add(BANK, "WITHDRAWAL", 60, "2026-10-02T09:00:00.000Z", `Someone | Ref: 9${REF}`);
    await t.add(BANK, "WITHDRAWAL", 70, "2026-10-03T09:00:00.000Z", PAYEE, "EUR");
    await t.add("wf-card", "WITHDRAWAL", 80, "2026-10-03T09:00:00.000Z");
    expect(await t.sync()).toMatchObject({ created: 0, failed: [] });
    expect(t.host.rows(ISA)).toEqual([]);
  });

  it("is not added again after the user deletes the Cash ISA's side", async () => {
    const t = await setup();
    await t.pay(750, "2026-05-20T10:00:00.000Z");
    await t.sync();
    const [out, inn] = t.host.links[0]!;
    await t.ctx.api.activities.unlinkTransfer(out, inn);
    await t.ctx.api.activities.saveMany({ deleteIds: [inn] });
    expect(await t.sync()).toMatchObject({ created: 0 });
    expect(t.host.rows(ISA)).toEqual([]);
  });

  it("does nothing without a reference, or once the Cash ISA is removed", async () => {
    const none = await setup([]);
    await none.pay(750, "2026-05-20T10:00:00.000Z");
    expect(await syncCashIsaFromBank(none.ctx)).toBeNull();
    const removed = await setup();
    await removed.pay(750, "2026-05-20T10:00:00.000Z");
    await forgetCashIsa(removed.ctx);
    expect(await syncCashIsaFromBank(removed.ctx)).toBeNull();
    expect(removed.host.rows(ISA)).toEqual([]);
  });
});

describe("the Cash ISA export has the last word", () => {
  it("takes the added row for its own deposit, two days later, and keeps the reference", async () => {
    const t = await setup();
    await t.pay(750, "2026-05-20T10:00:00.000Z");
    await t.sync();
    const res = await t.csv(deposit(1, "2026-05-22", 750), interest(1, "2026-06-10"));
    expect(res).toMatchObject({ imported: 1, duplicates: 1 });
    expect(t.types(ISA)).toEqual(["INTEREST 1.43", "TRANSFER_IN 750"]);
    expect(await t.sync()).toMatchObject({ created: 0, removed: 0, unmatched: [] });
    expect(t.host.links).toHaveLength(1);
    expect((await getCashIsaState(t.ctx)).refs).toEqual([REF]);
  });

  it("adds the side of a bank move the export does not reach yet", async () => {
    const t = await setup();
    await t.pay(500, "2026-08-05T09:00:00.000Z");
    const res = await t.csv(deposit(1, "2026-07-02", 200));
    expect(res.moveNote).toMatch(/added 1 bank transfer/);
    expect(t.types(BANK)).toEqual(["TRANSFER_OUT 500"]);
  });

  it("only part of a payment arrived, export first: nothing is added, the payment is reported", async () => {
    const t = await setup();
    await t.pay(1000, "2026-07-14T09:00:00.000Z");
    const res = await t.csv(deposit(1, "2026-07-14", 400), deposit(2, "2026-07-15", 5));
    expect(res.moveNote).toMatch(/1 bank transfer to or from the Cash ISA not found in its export: £1,000\.00 on 14 Jul 2026/);
    expect(t.types(BANK)).toEqual(["WITHDRAWAL 1000"]);
    expect(t.types(ISA)).toEqual(["DEPOSIT 400", "DEPOSIT 5"]);
    expect(await getUnmatchedMoves(t.ctx)).toMatchObject([{ amount: 1000, currency: "GBP", direction: "to" }]);
  });

  it("only part of a payment arrived, export later: the added row goes, the bank row stays", async () => {
    const t = await setup();
    const bank = await t.pay(1000, "2026-07-14T09:00:00.000Z");
    await t.sync();
    const res = await t.csv(deposit(1, "2026-07-14", 400));
    expect(res.moveNote).toMatch(/removed 1 row/);
    expect(t.host.rows(BANK)).toMatchObject([{ id: bank.id, activityType: "WITHDRAWAL", amount: 1000, comment: PAYEE }]);
    expect(t.types(ISA)).toEqual(["DEPOSIT 400"]);
    expect(t.host.links).toEqual([]);
    expect(await t.sync()).toMatchObject({ created: 0, removed: 0 });
    expect(await getUnmatchedMoves(t.ctx)).toHaveLength(1);
  });

  it("removes the added row when the export runs well past it without any such deposit", async () => {
    const t = await setup();
    await t.pay(1000, "2026-09-01T09:00:00.000Z");
    await t.sync();
    await t.csv(interest(1, "2026-09-03"));
    expect(t.types(BANK)).toEqual(["TRANSFER_OUT 1000"]); // could still be on its way
    await t.csv(interest(2, "2026-09-20"));
    expect(t.types(BANK)).toEqual(["WITHDRAWAL 1000"]);
    expect(t.types(ISA)).toEqual(["INTEREST 1.43", "INTEREST 1.43"]);
  });

  it("finishes a removal that failed half-way, without losing the bank row", async () => {
    const t = await setup();
    await t.pay(1000, "2026-07-14T09:00:00.000Z");
    await t.sync();
    const { saveMany } = t.ctx.api.activities;
    t.ctx.api.activities.saveMany = async () => {
      throw new Error("locked");
    };
    expect((await t.csv(deposit(1, "2026-07-14", 400))).moveNote).toMatch(/could not be updated.*locked/);
    expect(t.host.rows(BANK)).toHaveLength(1);
    t.ctx.api.activities.saveMany = saveMany;
    expect(await t.sync()).toMatchObject({ removed: 1, failed: [] });
    expect(t.types(BANK)).toEqual(["WITHDRAWAL 1000"]);
    expect(t.types(ISA)).toEqual(["DEPOSIT 400"]);
  });

  it("two equal payments in one week: the second gets a side although the first is already matched", async () => {
    const t = await setup();
    await t.pay(100, "2026-10-10T09:00:00.000Z");
    await t.csv(deposit(1, "2026-10-10", 100));
    expect(t.host.links).toHaveLength(1);
    await t.pay(100, "2026-10-12T09:00:00.000Z");
    expect(await t.sync()).toMatchObject({ created: 1, linked: 1, unmatched: [] });
    await t.csv(deposit(1, "2026-10-10", 100), deposit(2, "2026-10-12", 100), interest(1, "2026-10-30"));
    expect(t.types(ISA)).toEqual(["INTEREST 1.43", "TRANSFER_IN 100", "TRANSFER_IN 100"]);
    expect(t.host.links).toHaveLength(2);
  });
});

describe("bankRefNote", () => {
  it("says nothing when nothing happened", () => {
    expect(bankRefNote({ created: 0, linked: 0, removed: 0, unmatched: [], failed: [] })).toBeNull();
  });
});

describe("the bank step on every portfolio refresh", () => {
  afterEach(() => vi.useRealTimers());

  /** Counts every storage write and delete (the lock's claim included) from now on. */
  function countWrites(t: Awaited<ReturnType<typeof setup>>) {
    const writes: string[] = [];
    const storage = t.ctx.api.storage;
    const [set, del] = [storage.set, storage.delete];
    storage.set = async (k: string, v: string) => (writes.push(`set ${k}`), set(k, v));
    storage.delete = async (k: string) => (writes.push(`delete ${k}`), del(k));
    return writes;
  }

  it("with nothing to do writes nothing at all, not even a claim", async () => {
    const t = await setup();
    await t.add(BANK, "WITHDRAWAL", 50, "2026-10-01T09:00:00.000Z", "Landlord | Rent");
    const writes = countWrites(t);
    expect(await syncCashIsaFromBank(t.ctx)).toBeNull();
    expect(await syncCashIsaFromBank(t.ctx)).toBeNull();
    expect(writes).toEqual([]);
  });

  it("repeats an unchanged look without the lock, until 55 minutes have passed or something changed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-10T12:00:00Z"));
    const t = await setup();
    // Quotes the reference, but in another currency: looked at under the lock, nothing to write.
    await t.add(BANK, "WITHDRAWAL", 70, "2026-10-03T09:00:00.000Z", PAYEE, "EUR");
    const writes = countWrites(t);
    const claims = () => writes.filter((w) => w === "set t212_sync_claim").length;

    expect(await syncCashIsaFromBank(t.ctx)).toMatchObject({ created: 0, failed: [] });
    expect(claims()).toBe(1);
    vi.setSystemTime(new Date("2026-10-10T12:54:59Z"));
    expect(await syncCashIsaFromBank(t.ctx), "unchanged, under 55 minutes").toBeNull();
    expect(claims()).toBe(1);

    await t.add(BANK, "WITHDRAWAL", 71, "2026-10-04T09:00:00.000Z", PAYEE, "EUR");
    expect(await syncCashIsaFromBank(t.ctx), "a bank row quoting the reference was added").not.toBeNull();
    expect(claims()).toBe(2);

    vi.setSystemTime(new Date("2026-10-10T14:00:00Z"));
    expect(await syncCashIsaFromBank(t.ctx), "an hour later").not.toBeNull();
    expect(claims()).toBe(3);
  });

  it("looks again at 55 minutes and at exactly 60, so the hourly check never skips it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-10T12:00:00Z"));
    const t = await setup();
    await t.add(BANK, "WITHDRAWAL", 70, "2026-10-03T09:00:00.000Z", PAYEE, "EUR");
    expect(await syncCashIsaFromBank(t.ctx)).not.toBeNull();
    vi.setSystemTime(new Date("2026-10-10T12:55:00Z"));
    expect(await syncCashIsaFromBank(t.ctx), "55 minutes").not.toBeNull();
    vi.setSystemTime(new Date("2026-10-10T13:55:00Z"));
    expect(await syncCashIsaFromBank(t.ctx), "exactly 60 minutes after the last look").not.toBeNull();
  });

  it("takes the lock at most once an hour for a Cash ISA row that Wealthfolio refuses every time", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-10T12:00:00Z"));
    const t = await setup();
    await t.pay(750, "2026-05-20T10:00:00.000Z");
    t.host.policy = (a) => (a.accountId === ISA ? "Preparation failed" : null);
    const writes = countWrites(t);
    const claims = () => writes.filter((w) => w === "set t212_sync_claim").length;

    const first = await syncCashIsaFromBank(t.ctx);
    expect(first?.failed.length).toBeGreaterThan(0);
    expect(first?.created).toBe(0);
    expect(claims()).toBe(1);

    for (const minute of [5, 20, 54]) {
      vi.setSystemTime(new Date(Date.UTC(2026, 9, 10, 12, minute)));
      expect(await syncCashIsaFromBank(t.ctx)).toBeNull();
    }
    expect(claims(), "refreshes within the hour did not lock").toBe(1);

    vi.setSystemTime(new Date("2026-10-10T13:01:00Z"));
    expect((await syncCashIsaFromBank(t.ctx))?.failed.length).toBeGreaterThan(0);
    expect(claims()).toBe(2);
    expect(t.host.rows(ISA)).toEqual([]);
  });
});
