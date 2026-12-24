import { describe, expect, it, vi } from "vitest";
import type { ActivityImport, AddonContext } from "@wealthfolio/addon-sdk";
import { FakeWealthfolio } from "@wf-addons/kit/testing";
import { ActivityImporter, describeRejected } from "./importer";

const cash = (id: string, amount: number, extra: Partial<ActivityImport> = {}): ActivityImport => ({
  id,
  accountId: "inv",
  activityType: "DEPOSIT",
  date: "2026-03-01T10:00:00.000Z",
  symbol: "$CASH-EUR",
  amount,
  currency: "EUR",
  isValid: true,
  isDraft: false,
  comment: id,
  ...extra,
});

function setup(opts: {
  existing?: Record<string, Partial<ActivityImport>[]>;
  checkImport?: (rows: ActivityImport[]) => Promise<ActivityImport[]>;
  importLimit?: number;
  refuse?: string[];
} = {}) {
  const calls: ActivityImport[][] = [];
  const getAll = vi.fn(async (accountId: string) => opts.existing?.[accountId] ?? []);
  const importFn = vi.fn(async (rows: ActivityImport[]) => {
    if (opts.importLimit && rows.length > opts.importLimit) throw new Error("payload too large");
    if (rows.some((r) => opts.refuse?.includes(r.id!))) throw new Error("bad row");
    calls.push(rows);
    return { summary: { imported: rows.length, skipped: 0 } };
  });
  const ctx = {
    api: { activities: { getAll, import: importFn, checkImport: opts.checkImport ?? (async (r: ActivityImport[]) => r) } },
  } as unknown as AddonContext;
  return { ctx, calls, getAll, importFn };
}

describe("ActivityImporter", () => {
  it("imports in large chunks, forces nothing the host did not mark, and reads each account once across calls", async () => {
    const t = setup();
    const imp = new ActivityImporter(t.ctx, 1000);
    const rows = Array.from({ length: 1500 }, (_, i) => [cash(`r${i}`, i + 1)]);
    const a = await imp.importRows(rows.slice(0, 1200));
    const b = await imp.importRows(rows.slice(1200));
    expect(a.imported + b.imported).toBe(1500);
    expect(t.calls.map((c) => c.length)).toEqual([1000, 200, 300]);
    expect(t.calls[0].some((r) => r.forceImport)).toBe(false);
    expect(t.getAll).toHaveBeenCalledTimes(1);
  });

  it("leaves out rows the account already holds, including ones it imported earlier in the sync", async () => {
    const t = setup({ existing: { inv: [{ ...cash("old", 5), date: new Date("2026-03-01T10:00:00Z") }] } });
    const imp = new ActivityImporter(t.ctx);
    const first = await imp.importRows([[cash("old", 5)], [cash("new", 6)]]);
    expect(first).toMatchObject({ imported: 1, duplicates: 1 });
    expect(first.accounted.sort()).toEqual(["new", "old"]);
    // A second window repeating the same row (an overlap) adds nothing.
    expect(await imp.importRows([[cash("new", 6)]])).toMatchObject({ imported: 0, duplicates: 1 });
  });

  it("halves a call the host refuses and reports the one bad row instead of failing", async () => {
    const t = setup({ refuse: ["r3"] });
    const out = await new ActivityImporter(t.ctx).importRows(Array.from({ length: 8 }, (_, i) => [cash(`r${i}`, i + 1)]));
    expect(out.imported).toBe(7);
    expect(out.rejected.map((r) => r.activity.id)).toEqual(["r3"]);
    expect(out.rejected[0].reason).toMatch(/import refused it: bad row/);
  });

  it("reports invalid rows with Wealthfolio's reason, and keeps a unit's rows together", async () => {
    const t = setup({
      checkImport: async (rows) =>
        rows.map((r) =>
          r.id === "buy" || r.id === "leg-out"
            ? { ...r, isValid: false, errors: { symbol: ["Could not find 'XYZ' in market data"] } }
            : r,
        ),
    });
    const out = await new ActivityImporter(t.ctx).importRows([
      [cash("buy", 1, { activityType: "BUY", symbol: "XYZ" })],
      [cash("leg-out", 9, { activityType: "TRANSFER_OUT" }), cash("leg-in", 9, { activityType: "TRANSFER_IN", accountId: "card" })],
      [cash("fine", 2)],
    ]);
    expect(out.imported).toBe(1);
    expect(t.calls.flat().map((r) => r.id)).toEqual(["fine"]);
    expect(out.rejected.map((r) => [r.activity.id, r.reason])).toEqual([
      ["buy", "Could not find 'XYZ' in market data"],
      ["leg-out", "Could not find 'XYZ' in market data"],
      ["leg-in", "left out with the row it belongs to (Could not find 'XYZ' in market data)"],
    ]);
  });

  it("never splits a unit across import calls", async () => {
    const t = setup();
    const pair = [cash("a", 1, { activityType: "TRANSFER_OUT" }), cash("b", 1, { activityType: "TRANSFER_IN", accountId: "card" })];
    await new ActivityImporter(t.ctx, 3).importRows([[cash("x", 5)], [cash("y", 6)], pair]);
    expect(t.calls.map((c) => c.map((r) => r.id))).toEqual([["x", "y"], ["a", "b"]]);
  });
});

describe("ActivityImporter when the connection drops", () => {
  const host = () => new FakeWealthfolio([{ id: "inv", name: "Invest", currency: "EUR" }]);
  const same = (id: string) => cash(id, 5, { comment: "same" });
  const noWait = async () => {};
  /** Makes the first `import` call fail with `message`, after storing its rows or without. */
  function dropImportOnce(h: FakeWealthfolio, when: "after" | "before", message = "Failed to fetch") {
    const real = h.ctx.api.activities.import;
    const spy = vi.fn(async (rows: ActivityImport[]) => {
      if (spy.mock.calls.length > 1) return real(rows);
      if (when === "after") await real(rows);
      throw new Error(message);
    });
    h.ctx.api.activities.import = spy as typeof real;
    return spy;
  }

  for (const message of ["Failed to fetch", "signal timed out"]) {
    it(`takes what the account holds after "${message}" for the answer: all stored, one call, identical rows once each`, async () => {
      const h = host();
      const importCall = dropImportOnce(h, "after", message);
      const out = await new ActivityImporter(h.ctx, undefined, { sleep: noWait }).importRows([[same("a1")], [same("a2")], [cash("b", 7)]]);
      expect(out).toMatchObject({ imported: 3, duplicates: 0, rejected: [] });
      expect(out.importedIds.sort()).toEqual(["a1", "a2", "b"]);
      expect(importCall).toHaveBeenCalledTimes(1);
      expect(h.rows("inv")).toHaveLength(3);
    });
  }

  it("throws when the call was lost before anything was stored, sends nothing twice, and a later importer stores the rows once", async () => {
    const h = host();
    const importCall = dropImportOnce(h, "before");
    const rows = [[cash("a", 1)], [cash("b", 2)]];
    await expect(new ActivityImporter(h.ctx, undefined, { sleep: noWait }).importRows(rows)).rejects.toThrow(
      "The connection dropped while Wealthfolio was saving 2 rows, and not all of them are there yet. The next sync checks again and adds what is missing.",
    );
    expect(importCall).toHaveBeenCalledTimes(1);
    expect(h.rows("inv")).toHaveLength(0);

    const next = await new ActivityImporter(h.ctx, undefined, { sleep: noWait }).importRows(rows);
    expect(next).toMatchObject({ imported: 2, duplicates: 0 });
    expect(h.rows("inv")).toHaveLength(2);
  });

  it("does not take a new row for one the account already holds just because their content is the same", async () => {
    const h = host();
    await new ActivityImporter(h.ctx, undefined, { sleep: noWait }).importRows([[same("old")]]);
    dropImportOnce(h, "before");
    // One of the two is the stored row; the other is new and, lost before it was stored, must not count.
    await expect(new ActivityImporter(h.ctx, undefined, { sleep: noWait }).importRows([[same("old")], [same("new")]])).rejects.toThrow(
      /saving 1 row, and it is not there yet\. The next sync checks again/,
    );
    expect(h.rows("inv")).toHaveLength(1);

    const next = await new ActivityImporter(h.ctx, undefined, { sleep: noWait }).importRows([[same("old")], [same("new")]]);
    expect(next).toMatchObject({ imported: 1, duplicates: 1 });
    expect(h.rows("inv")).toHaveLength(2);
  });

  it("throws when only some of the rows were stored, and the rest is stored by the next importer", async () => {
    const h = host();
    const real = h.ctx.api.activities.import;
    let first = true;
    h.ctx.api.activities.import = (async (rows: ActivityImport[]) => {
      if (first) {
        first = false;
        await real(rows.slice(0, 1));
        throw new Error("Failed to fetch");
      }
      return real(rows);
    }) as typeof real;
    const rows = [[cash("a", 1)], [cash("b", 2)], [cash("c", 3)]];
    await expect(new ActivityImporter(h.ctx, undefined, { sleep: noWait }).importRows(rows)).rejects.toThrow(/saving 3 rows/);
    expect(h.rows("inv")).toHaveLength(1);
    expect(await new ActivityImporter(h.ctx, undefined, { sleep: noWait }).importRows(rows)).toMatchObject({ imported: 2, duplicates: 1 });
    expect(h.rows("inv")).toHaveLength(3);
  });

  it("does not take a refusal for a lost connection: halves the call as before", async () => {
    const h = host();
    const real = h.ctx.api.activities.import;
    h.ctx.api.activities.import = (async (rows: ActivityImport[]) => {
      if (rows.some((r) => r.id === "bad")) throw new Error("The operation could not be completed.");
      return real(rows);
    }) as typeof real;
    const out = await new ActivityImporter(h.ctx, undefined, { sleep: noWait }).importRows([[cash("a", 1)], [cash("bad", 2)], [cash("c", 3)]]);
    expect(out.imported).toBe(2);
    expect(out.rejected.map((r) => r.activity.id)).toEqual(["bad"]);
  });

  it("throws at once when checkImport is lost: one call, nothing sent, nothing refused", async () => {
    const h = host();
    const check = vi.fn(async () => {
      throw new Error("Failed to fetch");
    });
    h.ctx.api.activities.checkImport = check as unknown as typeof h.ctx.api.activities.checkImport;
    const importCall = vi.spyOn(h.ctx.api.activities, "import");
    await expect(new ActivityImporter(h.ctx, undefined, { sleep: noWait }).importRows([[cash("a", 1)], [cash("b", 2)], [cash("c", 3)], [cash("d", 4)]])).rejects.toThrow("Failed to fetch");
    expect(check).toHaveBeenCalledTimes(1);
    expect(importCall).not.toHaveBeenCalled();
  });
  it("throws when twins are sent and only one of them was stored: the account holds one, so one is missing", async () => {
    const h = host();
    const real = h.ctx.api.activities.import;
    let first = true;
    h.ctx.api.activities.import = (async (rows: ActivityImport[]) => {
      if (first) {
        first = false;
        await real(rows.slice(0, 1));
        throw new Error("Failed to fetch");
      }
      return real(rows);
    }) as typeof real;
    const rows = [[same("t1")], [same("t2")]];
    await expect(new ActivityImporter(h.ctx, undefined, { sleep: noWait }).importRows(rows)).rejects.toThrow(/saving 2 rows/);
    expect(h.rows("inv")).toHaveLength(1);
    expect(await new ActivityImporter(h.ctx, undefined, { sleep: noWait }).importRows(rows)).toMatchObject({ imported: 1, duplicates: 1 });
    expect(h.rows("inv")).toHaveLength(2);
  });

  describe("a write the host finishes after the client is gone", () => {
    /** The first `import` fails; the rows reach the account when `landOn` waits have passed. */
    function lateHost(landAfterWaits: number | null) {
      const h = host();
      const real = h.ctx.api.activities.import;
      let calls = 0;
      let pending: ActivityImport[] | null = null;
      h.ctx.api.activities.import = (async (rows: ActivityImport[]) => {
        if (calls++ === 0) {
          pending = rows;
          throw new Error("Failed to fetch");
        }
        return real(rows);
      }) as typeof real;
      const waits: number[] = [];
      const sleep = async (ms: number) => {
        waits.push(ms);
        if (landAfterWaits !== null && waits.length === landAfterWaits && pending) await real(pending);
      };
      return { h, waits, sleep, calls: () => calls };
    }
    const rows = [[cash("a", 1)], [cash("b", 2)]];

    it("takes rows that land after 1 s as stored", async () => {
      const t = lateHost(1);
      const out = await new ActivityImporter(t.h.ctx, undefined, { sleep: t.sleep }).importRows(rows);
      expect(out).toMatchObject({ imported: 2, duplicates: 0 });
      expect(t.waits).toEqual([1_000]);
      expect(t.calls()).toBe(1);
    });

    it("takes rows that land after 3 s more as stored", async () => {
      const t = lateHost(2);
      const out = await new ActivityImporter(t.h.ctx, undefined, { sleep: t.sleep }).importRows(rows);
      expect(out.imported).toBe(2);
      expect(t.waits).toEqual([1_000, 3_000]);
    });

    it("counts a row that was there at the first look together with one that lands later, against what the account held before the call", async () => {
      const h = host();
      const real = h.ctx.api.activities.import;
      let calls = 0;
      h.ctx.api.activities.import = (async (r: ActivityImport[]) => {
        if (calls++ > 0) return real(r);
        await real([r[0]]); // one row is stored before the answer is lost, the other is still queued
        throw new Error("Failed to fetch");
      }) as typeof real;
      const waits: number[] = [];
      const sleep = async (ms: number) => {
        waits.push(ms);
        await real([rows[1][0]]);
      };
      const out = await new ActivityImporter(h.ctx, undefined, { sleep }).importRows(rows);
      expect(out).toMatchObject({ imported: 2, duplicates: 0 });
      expect(waits).toEqual([1_000]);
      expect(h.rows("inv")).toHaveLength(2);
    });

    it("throws when the rows never land, after waiting 1 s and then 3 s more", async () => {
      const t = lateHost(null);
      await expect(new ActivityImporter(t.h.ctx, undefined, { sleep: t.sleep }).importRows(rows)).rejects.toThrow(/not all of them are there yet/);
      expect(t.waits).toEqual([1_000, 3_000]);
      expect(t.calls()).toBe(1);
    });

    it("does not wait when every row is already there at the first look", async () => {
      const h = host();
      const real = h.ctx.api.activities.import;
      h.ctx.api.activities.import = (async (r: ActivityImport[]) => {
        await real(r);
        throw new Error("Failed to fetch");
      }) as typeof real;
      const waits: number[] = [];
      await new ActivityImporter(h.ctx, undefined, { sleep: async (ms) => void waits.push(ms) }).importRows(rows);
      expect(waits).toEqual([]);
    });
  });
});

describe("ActivityImporter.deleteRows", () => {
  /** An investing and a card account holding a linked funding pair and one more row, read by an importer. */
  async function linkedPair() {
    const wf = new FakeWealthfolio([
      { id: "inv", name: "Invest", currency: "EUR" },
      { id: "card", name: "Card", currency: "EUR" },
    ]);
    const out = cash("o", 5, { activityType: "TRANSFER_OUT" });
    const inn = cash("i", 5, { activityType: "TRANSFER_IN", accountId: "card" });
    await new ActivityImporter(wf.ctx).importRows([[out, inn], [cash("d", 9)]]);
    const importer = new ActivityImporter(wf.ctx);
    const [inv, card] = [await importer.existingIn("inv"), await importer.existingIn("card")];
    const idOf = (rows: unknown[], type: string) => (rows as { id: string; activityType: string }[]).find((r) => r.activityType === type)!.id;
    const [outId, inId] = [idOf(inv, "TRANSFER_OUT"), idOf(card, "TRANSFER_IN")];
    await wf.ctx.api.activities.linkTransfer(outId, inId);
    return { wf, importer, outId, inId };
  }

  it("forgets the linked partner it was not given, in the account it sits in, and counts both", async () => {
    const { wf, importer, outId, inId } = await linkedPair();
    expect(await importer.deleteRows([outId])).toBe(2);
    const held = async (account: string) => ((await importer.existingIn(account)) as unknown as { id: string }[]).map((r) => r.id);
    expect(await held("card")).not.toContain(inId);
    expect(await held("inv")).not.toContain(outId);
    expect(await held("inv")).toHaveLength(1);
    expect(wf.rows("card")).toHaveLength(0);
  });

  it("marks a write only when it deleted something, so the check against Trading 212 waits for the recalculation", async () => {
    const { importer, outId } = await linkedPair();
    expect(importer.lastWriteAt).toBe(0);
    await expect(importer.deleteRows([outId, "not-a-row"])).rejects.toThrow();
    await importer.deleteRows([]);
    expect(importer.lastWriteAt).toBe(0);
    await importer.deleteRows([outId]);
    expect(importer.lastWriteAt).not.toBe(0);
  });

  it("throws, forgets nothing and deletes nothing when Wealthfolio refuses", async () => {
    const { wf, importer, outId } = await linkedPair();
    const before = wf.rows().length;
    await expect(importer.deleteRows([outId, "not-a-row"])).rejects.toThrow(/not found/i);
    expect(wf.rows()).toHaveLength(before);
    expect(await importer.existingIn("inv")).toHaveLength(2);
    expect(await importer.existingIn("card")).toHaveLength(1);
  });

  it("does not take an answer that deleted nothing for a success", async () => {
    const { wf, importer, outId } = await linkedPair();
    wf.ctx.api.activities.saveMany = async () => ({ created: [], updated: [], deleted: [], createdMappings: [], errors: [] });
    await expect(importer.deleteRows([outId])).rejects.toThrow(/without deleting/);
    expect(await importer.existingIn("inv")).toHaveLength(2);
  });

  it("sends everything in one call and makes none for nothing", async () => {
    const { wf, importer, outId } = await linkedPair();
    const real = wf.ctx.api.activities.saveMany;
    const calls: unknown[] = [];
    wf.ctx.api.activities.saveMany = async (req) => (calls.push(req), real(req));
    expect(await importer.deleteRows([])).toBe(0);
    expect(calls).toHaveLength(0);
    const many = [outId, ...Array.from({ length: 250 }, (_, i) => `gone-${i}`)];
    await expect(importer.deleteRows(many)).rejects.toThrow();
    expect(calls).toHaveLength(1);
  });
});

describe("describeRejected", () => {
  it("says what the row was and why it was left out", () => {
    expect(
      describeRejected({
        activity: cash("t212-order-9", 0, {
          activityType: "BUY",
          symbol: "CRWD",
          exchangeMic: "XNAS",
          quantity: 0.5,
          amount: undefined,
          currency: "USD",
        }),
        reason: "Symbol is required",
      }),
    ).toBe("Not imported: BUY 2026-03-01 CRWD@XNAS qty 0.5 (t212-order-9): Symbol is required");
  });
});
