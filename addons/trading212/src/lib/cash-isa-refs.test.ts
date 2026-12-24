import { afterEach, describe, expect, it, vi } from "vitest";
import type { ActivityImport } from "@wealthfolio/addon-sdk";
import { SyncBusyError, convertAndLinkMoves, linkMovesBetween, type MoveRow } from "@wf-addons/kit";
import { FakeWealthfolio } from "@wf-addons/kit/testing";
import { bankRefNote, getUnmatchedMoves, parseRefs, quotesRef } from "./cash-isa-refs";
import { forgetCashIsa, forgetCashIsaLook, getCashIsaState, importCashIsa, matchWithOtherAccounts, parseCashIsaCsv, setCashIsaRefs, syncCashIsaFromBank } from "./cash-isa";

const ISA = "wf-isa";
const BANK = "wf-bank";
const INV = "wf-inv";
const STK = "wf-stk";
const REF = "12345678"; // synthetic
const PAYEE = `Trading 212 | Savings | Ref: ${REF}`;

async function setup(refs = [REF]) {
  forgetCashIsaLook(); // the memory of the last look is per module, not per host
  const host = new FakeWealthfolio([
    { id: ISA, name: "Cash ISA", accountType: "CASH", currency: "GBP", provider: "trading212-addon", providerAccountId: "t212-cash-isa" },
    { id: BANK, name: "Bank", accountType: "CASH", currency: "GBP" },
    { id: INV, name: "Invest", accountType: "SECURITIES", currency: "GBP", provider: "trading212-addon", providerAccountId: "87654321" },
    { id: STK, name: "Stocks ISA", accountType: "SECURITIES", currency: "GBP", provider: "trading212-addon", providerAccountId: "87654322" },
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
    /** The row Trading 212 shows in an investing account when money arrives there. */
    arrive: (amount: number, date: string, account = INV) => add(account, "DEPOSIT", amount, date, "Deposit"),
    /** An unrelated bank row dated at or after an arrival: the bank has caught up with that day. */
    later: (date: string) => add(BANK, "WITHDRAWAL", 3, date, "Coffee"),
    /** Every row and every link by account, so two orders of events can be compared. */
    shape: () => ({
      rows: host.rows().map((r) => `${r.accountId} ${r.activityType} ${r.amount} ${r.comment}`).sort(),
      links: host.links.map((l) => l.map((id) => host.rows().find((r) => r.id === id)?.accountId)),
    }),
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
    expect(bankRefNote({ created: 0, linked: 0, removed: 0, diverted: 0, cleaned: 0, unmatched: [], failed: [] })).toBeNull();
  });

  it("says that the transfer was linked with the account that received the money, in the plural too", () => {
    const o = { created: 0, linked: 0, removed: 0, cleaned: 0, unmatched: [], failed: [] };
    expect(bankRefNote({ ...o, diverted: 1 })).toBe(
      "Cash ISA: linked 1 bank transfer to a match in Invest or the Stocks ISA instead, and removed any Cash ISA row added for it earlier.",
    );
    expect(bankRefNote({ ...o, diverted: 2 })).toBe(
      "Cash ISA: linked 2 bank transfers to a match in Invest or the Stocks ISA instead, and removed any Cash ISA row added for them earlier.",
    );
    expect(bankRefNote({ ...o, diverted: 0, cleaned: 1 })).toBe(
      "Cash ISA: removed 1 leftover row, because its bank transfer is linked to another account.",
    );
    expect(bankRefNote({ ...o, diverted: 0, cleaned: 2 })).toBe(
      "Cash ISA: removed 2 leftover rows, because their bank transfers are linked to another account.",
    );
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

  it("an unchanged look returns null; once an Invest row that could explain the payment is stored, the next call repairs", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-10T12:00:00Z"));
    const t = await setup();
    await t.pay(640, "2026-10-09T10:00:00.000Z");
    await t.later("2026-10-09T11:00:00.000Z");
    expect(await syncCashIsaFromBank(t.ctx)).toMatchObject({ created: 1 });
    expect(await syncCashIsaFromBank(t.ctx), "looked again after a change").toMatchObject({ created: 0, diverted: 0 });
    vi.setSystemTime(new Date("2026-10-10T12:20:00Z"));
    expect(await syncCashIsaFromBank(t.ctx), "unchanged").toBeNull();
    await t.arrive(640, "2026-10-09T10:05:00.000Z");
    expect(await syncCashIsaFromBank(t.ctx)).toMatchObject({ diverted: 1, failed: [] });
    expect(t.host.rows(ISA)).toEqual([]);
    expect(await syncCashIsaFromBank(t.ctx), "a diversion is not remembered as an unchanged look").toMatchObject({ diverted: 0 });
  });

  it("a new bank row with no arrival anywhere does not take the lock", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-10T12:00:00Z"));
    const t = await setup();
    await t.pay(640, "2026-10-09T10:00:00.000Z");
    await syncCashIsaFromBank(t.ctx);
    await syncCashIsaFromBank(t.ctx);
    const writes = countWrites(t);
    await t.later("2026-10-09T12:00:00.000Z");
    vi.setSystemTime(new Date("2026-10-10T12:10:00Z"));
    expect(await syncCashIsaFromBank(t.ctx)).toBeNull();
    expect(writes).toEqual([]);
  });

  it("an Invest row that matches no payment does not take the lock", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-10T12:00:00Z"));
    const t = await setup();
    await t.pay(640, "2026-10-09T10:00:00.000Z");
    await syncCashIsaFromBank(t.ctx);
    await syncCashIsaFromBank(t.ctx);
    const writes = countWrites(t);
    await t.arrive(95, "2026-10-09T10:05:00.000Z");
    await t.arrive(640, "2026-10-01T10:05:00.000Z");
    vi.setSystemTime(new Date("2026-10-10T12:10:00Z"));
    expect(await syncCashIsaFromBank(t.ctx)).toBeNull();
    expect(writes).toEqual([]);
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

describe("the money landed in Invest or the Stocks ISA instead of the Cash ISA", () => {
  const PAID = "2026-05-20T10:00:00.000Z";
  const LANDED = "2026-05-20T10:05:00.000Z";
  const bankRow = (t: Awaited<ReturnType<typeof setup>>) => t.host.rows(BANK)[0]!;

  it("Invest row stored first: the payment is linked to it and no Cash ISA row is written", async () => {
    const t = await setup();
    const arrival = await t.arrive(640, LANDED);
    const bank = await t.pay(640, PAID);
    expect(await t.sync()).toMatchObject({ created: 0, linked: 0, removed: 0, diverted: 1, failed: [] });
    expect(t.host.rows(ISA)).toEqual([]);
    expect(t.types(BANK)).toEqual(["TRANSFER_OUT 640"]);
    expect(t.types(INV)).toEqual(["TRANSFER_IN 640"]);
    expect(t.host.links).toEqual([[bank.id, arrival.id]]);
    expect(await t.sync()).toMatchObject({ created: 0, diverted: 0, failed: [] });
  });

  it("Cash ISA side first, Invest row later: the side goes and the end state equals the other order", async () => {
    const first = await setup();
    await first.arrive(640, LANDED);
    await first.later("2026-05-20T11:00:00.000Z");
    await first.pay(640, PAID);
    await first.sync();

    const t = await setup();
    const bank = await t.pay(640, PAID);
    expect(await t.sync()).toMatchObject({ created: 1, linked: 1 });
    await t.arrive(640, LANDED);
    await t.later("2026-05-20T11:00:00.000Z");
    expect(await t.sync()).toMatchObject({ created: 0, removed: 0, diverted: 1, failed: [] });
    expect(t.host.rows(ISA)).toEqual([]);
    expect(bankRow(t)).toMatchObject({ id: bank.id, comment: PAYEE, activityType: "TRANSFER_OUT" });
    expect(t.shape()).toEqual(first.shape());
    expect(await t.sync()).toMatchObject({ created: 0, diverted: 0, failed: [] });
  });

  it.each([
    ["the Stocks ISA", STK, "WITHDRAWAL" as const, "DEPOSIT" as const],
    ["money coming back from Invest", INV, "DEPOSIT" as const, "WITHDRAWAL" as const],
  ])("also for %s, in both orders", async (_name, account, bankType, arrivalType) => {
    const shapes = [];
    for (const sideFirst of [false, true]) {
      const t = await setup();
      const bank = await t.add(BANK, bankType, 215.5, PAID);
      const arrival = () => t.add(account, arrivalType === "DEPOSIT" ? "DEPOSIT" : "WITHDRAWAL", 215.5, LANDED, "Move");
      if (sideFirst) await t.sync();
      await arrival();
      await t.later("2026-05-20T11:00:00.000Z");
      expect(await t.sync()).toMatchObject({ diverted: 1, failed: [] });
      expect(t.host.rows(ISA)).toEqual([]);
      expect(t.host.links.flat()).toContain(bank.id);
      expect(t.host.links).toHaveLength(1);
      shapes.push(t.shape().links);
    }
    expect(shapes[0]).toEqual(shapes[1]);
  });

  it("a side the Cash ISA export has confirmed stays when an equal Invest row arrives", async () => {
    const t = await setup();
    await t.pay(640, PAID);
    await t.sync();
    await t.csv(deposit(1, "2026-05-21", 640));
    await t.arrive(640, LANDED);
    expect(await t.sync()).toMatchObject({ created: 0, removed: 0, diverted: 0, failed: [] });
    expect(t.types(ISA)).toEqual(["TRANSFER_IN 640"]);
    expect(t.types(INV)).toEqual(["DEPOSIT 640"]);
    expect(t.host.links).toHaveLength(1);
  });

  it("an unlinked Cash ISA row of its own that matches the payment wins over an Invest row: the side goes, the export's row is paired", async () => {
    const t = await setup();
    await t.pay(640, PAID);
    await t.sync();
    await t.add(ISA, "DEPOSIT", 640, "2026-05-21T09:00:00.000Z", "from the export");
    await t.arrive(640, LANDED);
    expect(await t.sync()).toMatchObject({ created: 0, removed: 1, diverted: 0, failed: [] });
    expect(t.types(ISA)).toEqual(["DEPOSIT 640"]);
    expect(t.types(INV)).toEqual(["DEPOSIT 640"]);
    expect((await matchWithOtherAccounts(t.ctx, ISA)).linked).toBe(1);
    expect(t.host.rows(INV)[0]!.activityType).toBe("DEPOSIT");
  });

  it("equal payments to Invest (10:00) and the Cash ISA (10:03) with one arrival at 10:05: the Cash ISA pair stays", async () => {
    const t = await setup();
    const toInvest = await t.add(BANK, "WITHDRAWAL", 640, "2026-05-20T10:00:00.000Z", "Trading 212 | Ref: 87654321");
    await t.pay(640, "2026-05-20T10:03:00.000Z");
    const arrival = await t.arrive(640, LANDED);
    expect(await t.sync()).toMatchObject({ created: 1, linked: 1, diverted: 0, failed: [] });
    expect(t.types(ISA)).toEqual(["TRANSFER_IN 640"]);
    expect(t.host.rows(INV)).toMatchObject([{ id: arrival.id, activityType: "DEPOSIT" }]);
    expect(t.host.rows(BANK).find((r) => r.id === toInvest.id)).toMatchObject({ activityType: "WITHDRAWAL" });
  });

  it("two payments quoting the reference and one arrival: the nearer moves, the other keeps or gets its side", async () => {
    for (const sideFirst of [false, true]) {
      const t = await setup();
      await t.pay(640, "2026-05-20T10:00:00.000Z");
      const near = await t.pay(640, "2026-05-20T10:06:00.000Z");
      if (sideFirst) expect(await t.sync()).toMatchObject({ created: 2 });
      const arrival = await t.arrive(640, "2026-05-20T10:07:00.000Z");
      await t.later("2026-05-20T11:00:00.000Z");
      expect(await t.sync()).toMatchObject({ diverted: 1, failed: [] });
      expect(t.types(ISA), `side first: ${sideFirst}`).toEqual(["TRANSFER_IN 640"]);
      expect(t.host.links.find((l) => l.includes(arrival.id))).toContain(near.id);
      expect(t.host.links).toHaveLength(2);
    }
  });

  it("two payments and two arrivals: both move in one run", async () => {
    const t = await setup();
    await t.pay(640, "2026-05-20T10:00:00.000Z");
    await t.pay(640, "2026-05-20T10:06:00.000Z");
    await t.arrive(640, "2026-05-20T10:07:00.000Z");
    await t.arrive(640, "2026-05-20T10:08:00.000Z", STK);
    expect(await t.sync()).toMatchObject({ created: 0, diverted: 2, failed: [] });
    expect(t.host.rows(ISA)).toEqual([]);
    expect(new Set(t.host.links.flat()).size).toBe(4);
  });

  it("an exact tie changes nothing: no side is written, and a side that exists stays", async () => {
    const t = await setup();
    await t.pay(640, "2026-05-20T10:00:00.000Z");
    await t.pay(640, "2026-05-20T10:10:00.000Z");
    await t.arrive(640, "2026-05-20T10:05:00.000Z");
    expect(await t.sync()).toMatchObject({ created: 0, diverted: 0, failed: [] });
    expect(t.host.rows(ISA)).toEqual([]);
    expect(t.types(BANK)).toEqual(["WITHDRAWAL 640", "WITHDRAWAL 640"]);

    const other = await setup();
    await other.pay(640, "2026-05-20T10:00:00.000Z");
    await other.pay(640, "2026-05-20T10:10:00.000Z");
    await other.sync();
    await other.arrive(640, "2026-05-20T10:05:00.000Z");
    expect(await other.sync()).toMatchObject({ removed: 0, diverted: 0, failed: [] });
    expect(other.types(ISA)).toEqual(["TRANSFER_IN 640", "TRANSFER_IN 640"]);
  });

  it("an Invest row that an equal move out of the Stocks ISA explains is not taken", async () => {
    const t = await setup();
    await t.pay(640, PAID);
    await t.add(STK, "WITHDRAWAL", 640, "2026-05-20T10:03:00.000Z", "Move to Invest");
    await t.arrive(640, LANDED);
    expect(await t.sync()).toMatchObject({ created: 1, diverted: 0, failed: [] });
    expect(t.types(ISA)).toEqual(["TRANSFER_IN 640"]);
    expect(t.types(INV)).toEqual(["DEPOSIT 640"]);
  });

  it("a Friday evening payment and a Monday morning arrival end the same in both orders", async () => {
    const shapes = [];
    for (const sideFirst of [false, true]) {
      const t = await setup();
      await t.pay(640, "2026-05-22T20:00:00.000Z");
      if (sideFirst) await t.sync();
      await t.arrive(640, "2026-05-25T08:00:00.000Z");
      await t.later("2026-05-25T09:00:00.000Z");
      expect(await t.sync()).toMatchObject({ diverted: 1, failed: [] });
      shapes.push(t.shape());
    }
    expect(shapes[0]).toEqual(shapes[1]);
    expect(shapes[0]!.rows.some((r) => r.startsWith(ISA))).toBe(false);
  });

  it("an arrival more than 3 days away changes nothing", async () => {
    const t = await setup();
    await t.pay(640, "2026-05-22T20:00:00.000Z");
    await t.sync();
    await t.arrive(640, "2026-05-25T21:00:00.000Z");
    expect(await t.sync()).toMatchObject({ created: 0, removed: 0, diverted: 0, failed: [] });
    expect(t.types(ISA)).toEqual(["TRANSFER_IN 640"]);
    expect(t.types(INV)).toEqual(["DEPOSIT 640"]);
    const bare = await setup();
    await bare.pay(640, "2026-05-22T20:00:00.000Z");
    await bare.arrive(640, "2026-05-25T21:00:00.000Z");
    expect(await bare.sync()).toMatchObject({ created: 1, diverted: 0 });
  });

  it("a payment with no side is linked to an arrival 2 days away", async () => {
    const t = await setup();
    await t.pay(640, PAID);
    await t.arrive(640, "2026-05-22T10:00:00.000Z");
    expect(await t.sync()).toMatchObject({ created: 0, diverted: 1 });
  });

  describe("when a step fails half-way", () => {
    it("saveMany failing once: the next run finishes the removal and the link", async () => {
      const t = await setup();
      await t.pay(640, PAID);
      await t.sync();
      await t.arrive(640, LANDED);
      await t.later("2026-05-20T11:00:00.000Z");
      const { saveMany } = t.ctx.api.activities;
      t.ctx.api.activities.saveMany = async () => {
        throw new Error("locked");
      };
      expect(await t.sync()).toMatchObject({ diverted: 0, removed: 0 });
      t.ctx.api.activities.saveMany = saveMany;
      forgetCashIsaLook(); // the failed look is not repeated for an hour, as it should not be
      expect(await t.sync()).toMatchObject({ diverted: 1, failed: [] });
      expect(t.host.rows(ISA)).toEqual([]);
      expect(t.types(BANK)).toEqual(["TRANSFER_OUT 640", "WITHDRAWAL 3"]);
      expect(t.host.links).toHaveLength(1);
    });

    it("the bank row linked to Invest in between: the orphaned Cash ISA row is deleted alone", async () => {
      const t = await setup();
      const bank = await t.pay(640, PAID);
      await t.sync();
      const arrival = await t.arrive(640, LANDED);
      await t.later("2026-05-20T11:00:00.000Z");
      const { saveMany } = t.ctx.api.activities;
      t.ctx.api.activities.saveMany = async () => {
        throw new Error("locked");
      };
      await t.sync(); // unlinked, then failed
      t.ctx.api.activities.saveMany = saveMany;
      const link = await convertAndLinkMoves(t.ctx, [t.host.rows(INV)[0] as unknown as MoveRow], [t.host.rows(BANK)[0] as unknown as MoveRow]);
      expect(link.linked).toBe(1);
      expect(t.host.rows(ISA)).toHaveLength(1);
      const done = await t.sync(); // somebody else linked the payment: this run reports the row it removes
      expect(done).toMatchObject({ diverted: 0, cleaned: 1, failed: [] });
      expect(bankRefNote(done)).toMatch(/removed 1 leftover row, because its bank transfer is linked to another account/);
      expect(t.host.rows(ISA)).toEqual([]);
      expect(t.host.rows(BANK).find((r) => r.id === bank.id)).toMatchObject({ activityType: "TRANSFER_OUT" });
      expect(t.host.links).toEqual([[bank.id, arrival.id]]);
    });

    it("an unlinked Cash ISA row whose bank row is linked to another Cash ISA row, or to an unknown, is left alone", async () => {
      const t = await setup();
      const bank = await t.pay(640, PAID);
      await t.sync();
      const [out, inn] = t.host.links[0]!;
      await t.ctx.api.activities.unlinkTransfer(out!, inn!);
      const own = await t.add(ISA, "DEPOSIT", 640, PAID, "from the export");
      await convertAndLinkMoves(t.ctx, [own as unknown as MoveRow], [t.host.rows(BANK)[0] as unknown as MoveRow]);
      expect(t.host.links).toEqual([[bank.id, own.id]]);
      expect(await t.sync()).toMatchObject({ removed: 0, diverted: 0, failed: [] });
      expect(t.host.rows(ISA)).toHaveLength(2);

      const u = await setup();
      const ub = await u.pay(640, PAID);
      await u.sync();
      const [uo, ui] = u.host.links[0]!;
      await u.ctx.api.activities.unlinkTransfer(uo!, ui!);
      await u.arrive(640, LANDED);
      const get = u.ctx.api.activities.getTransferPair;
      u.ctx.api.activities.getTransferPair = async (id: string) => {
        if (id === ub.id) throw new Error("The operation could not be completed.");
        return get(id);
      };
      expect(await u.sync()).toMatchObject({ diverted: 0 });
      expect(u.host.rows(ISA)).toHaveLength(1);
    });

    it("linkTransfer failing once: no side is written, and the next run links", async () => {
      const t = await setup();
      await t.pay(640, PAID);
      await t.arrive(640, LANDED);
      const { linkTransfer } = t.ctx.api.activities;
      t.ctx.api.activities.linkTransfer = async () => {
        throw new Error("busy");
      };
      const first = await t.sync();
      expect(first).toMatchObject({ created: 0, diverted: 0 });
      expect(first.failed.join()).toMatch(/busy/);
      expect(t.host.rows(ISA)).toEqual([]);
      t.ctx.api.activities.linkTransfer = linkTransfer;
      expect(await t.sync()).toMatchObject({ created: 0, diverted: 1, failed: [] });
      expect(t.host.links).toHaveLength(1);
    });
    it("a Cash ISA row that got linked to another payment since it was assessed is not deleted, and neither is that payment", async () => {
      const t = await setup();
      const bank = await t.pay(640, PAID);
      await t.sync();
      const arrival = await t.arrive(640, LANDED);
      await t.later("2026-05-20T11:00:00.000Z");
      const { saveMany } = t.ctx.api.activities;
      t.ctx.api.activities.saveMany = async () => {
        throw new Error("locked");
      };
      await t.sync(); // unlinked, then failed
      t.ctx.api.activities.saveMany = saveMany;
      await convertAndLinkMoves(t.ctx, [t.host.rows(INV)[0] as unknown as MoveRow], [t.host.rows(BANK).find((r) => r.id === bank.id) as unknown as MoveRow]);
      const other = await t.add(BANK, "TRANSFER_OUT", 640, "2026-05-20T09:00:00.000Z", "Landlord");
      const ours = t.host.rows(ISA)[0]!;
      // Monzo (its own lock) links our row to its payment right after we have read that the row is free.
      const get = t.ctx.api.activities.getTransferPair;
      let reads = 0;
      t.ctx.api.activities.getTransferPair = async (id: string) => {
        const pair = await get(id);
        // The bank row's link is read twice per run: for the open payments, then when the sides are assessed.
        if (id === bank.id && ++reads === 2) {
          await t.ctx.api.activities.linkTransfer(other.id, ours.id);
        }
        return pair;
      };
      forgetCashIsaLook();
      const out = await t.sync();
      expect(out.failed.join()).toMatch(/still linked/);
      expect(t.host.rows(BANK).map((r) => r.id)).toContain(other.id);
      expect(t.host.rows(BANK).map((r) => r.id)).toContain(bank.id);
      expect(t.host.rows(ISA).map((r) => r.id)).toEqual([ours.id]);
      expect(t.host.links).toContainEqual([bank.id, arrival.id]);
    });

    it("the removal fails after the unlink but the link to the arrival works: the leftover row goes in the same run, and counts once", async () => {
      const t = await setup();
      await t.pay(640, PAID);
      await t.sync();
      await t.arrive(640, LANDED);
      await t.later("2026-05-20T11:00:00.000Z");
      const { saveMany } = t.ctx.api.activities;
      let failedOnce = false;
      t.ctx.api.activities.saveMany = async (req) => {
        if (req.deleteIds?.length && !failedOnce) {
          failedOnce = true;
          throw new Error("locked");
        }
        return saveMany(req);
      };
      // Our own link covers the cleanup (the "linked" line), and the first error is dropped: the second try worked.
      expect(await t.sync()).toMatchObject({ diverted: 1, cleaned: 0, failed: [] });
      expect(t.host.rows(ISA)).toEqual([]);
      expect(t.host.links).toHaveLength(1);
      expect(await t.sync()).toMatchObject({ diverted: 0, cleaned: 0, failed: [] });
    });

    it("the second try fails too: the error is kept, and the next run deletes the row", async () => {
      const t = await setup();
      await t.pay(640, PAID);
      await t.sync();
      await t.arrive(640, LANDED);
      await t.later("2026-05-20T11:00:00.000Z");
      const { saveMany } = t.ctx.api.activities;
      t.ctx.api.activities.saveMany = async (req) => {
        if (req.deleteIds?.length) throw new Error("locked");
        return saveMany(req);
      };
      const first = await t.sync();
      expect(first).toMatchObject({ diverted: 1 });
      expect(first.failed.join()).toMatch(/locked/);
      expect(t.host.rows(ISA)).toHaveLength(1);
      t.ctx.api.activities.saveMany = saveMany;
      expect(await t.sync()).toMatchObject({ cleaned: 1, failed: [] });
      expect(t.host.rows(ISA)).toEqual([]);
    });
  });

  describe("sync order must not undo a good side", () => {
    it("an Invest deposit that syncs before its own bank row does not take the Cash ISA payment's side", async () => {
      const t = await setup();
      const toIsa = await t.pay(640, "2026-05-20T10:00:00.000Z");
      await t.sync();
      const arrival = await t.arrive(640, "2026-05-21T10:05:00.000Z");
      expect(await t.sync()).toMatchObject({ removed: 0, diverted: 0, failed: [] });
      expect(t.types(ISA)).toEqual(["TRANSFER_IN 640"]);
      // The Invest payment's own bank row arrives, and Invest's sync links it.
      const toInvest = await t.add(BANK, "WITHDRAWAL", 640, "2026-05-21T10:00:00.000Z", "Trading 212 | Ref: 87654321");
      expect(await t.sync()).toMatchObject({ removed: 0, diverted: 0 });
      await linkMovesBetween(t.ctx, { mine: [INV], theirs: (a) => a.id === BANK, theirRow: (r) => /Ref: 87654321/.test(r.comment ?? "") });
      expect(t.host.links).toHaveLength(2);
      expect(t.host.links).toContainEqual([toInvest.id, arrival.id]);
      expect(t.host.links.flat()).toContain(toIsa.id);
      expect(t.types(ISA)).toEqual(["TRANSFER_IN 640"]);
    });

    it("a bank row dated far in the future does not count as the bank having caught up", async () => {
      const t = await setup();
      await t.pay(640, PAID);
      await t.sync();
      await t.arrive(640, LANDED);
      await t.later("2099-01-01T10:00:00.000Z");
      expect(await t.sync()).toMatchObject({ diverted: 0, removed: 0 });
      expect(t.types(ISA)).toEqual(["TRANSFER_IN 640"]);
    });

    it("a true diversion is repaired once a later bank row shows the bank has caught up", async () => {
      const t = await setup();
      await t.pay(640, PAID);
      await t.sync();
      await t.arrive(640, LANDED);
      expect(await t.sync()).toMatchObject({ diverted: 0, removed: 0 });
      expect(t.types(ISA)).toEqual(["TRANSFER_IN 640"]);
      await t.later("2026-05-20T10:30:00.000Z");
      expect(await t.sync(), "the look runs again when that row appears").toMatchObject({ diverted: 1, failed: [] });
      expect(t.host.rows(ISA)).toEqual([]);
    });
  });

  describe("afterwards", () => {
    async function diverted() {
      const t = await setup();
      await t.pay(640, PAID);
      await t.arrive(640, LANDED);
      await t.sync();
      return t;
    }

    it("a CSV without the payment changes nothing and lists nothing", async () => {
      const t = await diverted();
      const res = await t.csv(interest(1, "2026-06-10"));
      expect(res.moveNote).toBeUndefined();
      expect(t.types(ISA)).toEqual(["INTEREST 1.43"]);
      expect(await getUnmatchedMoves(t.ctx)).toEqual([]);
      expect(t.host.links).toHaveLength(1);
    });

    it("a CSV with the payment adds one deposit and no side is written again", async () => {
      const t = await diverted();
      await t.csv(deposit(1, "2026-05-20", 640));
      expect(t.types(ISA)).toEqual(["DEPOSIT 640"]);
      expect(await t.sync()).toMatchObject({ created: 0, removed: 0, diverted: 0, failed: [] });
      expect(t.types(ISA)).toEqual(["DEPOSIT 640"]);
      expect(t.host.links).toHaveLength(1);
    });

    it("a deposit confirmed by CSV 1 is not adopted a second time by CSV 2 after a later payment was diverted", async () => {
      const t = await setup();
      await t.pay(640, "2026-05-21T10:00:00.000Z");
      await t.sync();
      await t.csv(deposit(1, "2026-05-21", 640));
      await t.pay(640, "2026-05-23T10:00:00.000Z");
      await t.sync();
      await t.arrive(640, "2026-05-23T10:05:00.000Z");
      await t.later("2026-05-24T10:00:00.000Z");
      expect(await t.sync()).toMatchObject({ diverted: 1 });
      const res = await t.csv(deposit(1, "2026-05-21", 640), deposit(2, "2026-05-23", 640));
      expect(res).toMatchObject({ imported: 1, duplicates: 1 });
      expect(t.types(ISA)).toEqual(["DEPOSIT 640", "TRANSFER_IN 640"]);
      const again = await t.csv(deposit(1, "2026-05-21", 640), deposit(2, "2026-05-23", 640));
      expect(again).toMatchObject({ imported: 0, duplicates: 2 });
      expect(t.types(ISA)).toEqual(["DEPOSIT 640", "TRANSFER_IN 640"]);
    });

    it("a confirmed side from before this version (no export id) is still not adopted a second time", async () => {
      const t = await setup();
      await t.pay(640, "2026-05-21T10:00:00.000Z");
      await t.sync();
      await t.csv(deposit(1, "2026-05-21", 640));
      const key = "t212_cash_isa_bankref_sides";
      const sides = JSON.parse(t.host.storage.get(key)!) as Record<string, unknown>[];
      t.host.storage.set(key, JSON.stringify(sides.map(({ exportId: _gone, ...rest }) => rest)));
      await t.pay(640, "2026-05-23T10:00:00.000Z");
      await t.sync();
      await t.arrive(640, "2026-05-23T10:05:00.000Z");
      await t.later("2026-05-24T10:00:00.000Z");
      await t.sync();
      const res = await t.csv(deposit(1, "2026-05-21", 640), deposit(2, "2026-05-23", 640));
      expect(res).toMatchObject({ imported: 1, duplicates: 1 });
      expect(t.types(ISA)).toEqual(["DEPOSIT 640", "TRANSFER_IN 640"]);
    });

    it("the ledger write failing after a side was confirmed: the same CSV again stores the deposit once", async () => {
      const t = await setup();
      await t.pay(640, "2026-05-21T10:00:00.000Z");
      await t.sync();
      const { set } = t.ctx.api.storage;
      let failed = false;
      t.ctx.api.storage.set = async (k: string, v: string) => {
        if (k === "t212_cash_isa_ledger" && !failed) {
          failed = true;
          throw new Error("storage lost");
        }
        return set(k, v);
      };
      await expect(t.csv(deposit(1, "2026-05-21", 640), interest(1, "2026-06-10"))).rejects.toThrow(/storage lost/);
      t.ctx.api.storage.set = set;
      await t.csv(deposit(1, "2026-05-21", 640), interest(1, "2026-06-10"));
      expect(t.types(ISA)).toEqual(["INTEREST 1.43", "TRANSFER_IN 640"]);
      await t.csv(deposit(1, "2026-05-21", 640), interest(1, "2026-06-10"));
      expect(t.types(ISA)).toEqual(["INTEREST 1.43", "TRANSFER_IN 640"]);
    });

    it("Monzo's matching with the Cash ISA links nothing", async () => {
      const t = await diverted();
      const out = await linkMovesBetween(t.ctx, {
        mine: [BANK],
        theirs: (a) => a.providerAccountId === "t212-cash-isa",
        mineRow: () => true,
      });
      expect(out.linked).toBe(0);
    });
  });
});
