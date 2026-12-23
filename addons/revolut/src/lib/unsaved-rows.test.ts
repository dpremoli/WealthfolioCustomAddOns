/**
 * Wealthfolio 3.11's `activities.import` answers 200 even when it stores nothing (see the kit's
 * `host-import.ts`). These run the Revolut import against the kit's fake 3.11 host and check that
 * a row the host did not store is reported and not remembered as imported, so the next import
 * stores it.
 */
import type { ActivityImport } from "@wealthfolio/addon-sdk";
import type { ImportLedger } from "@wf-addons/kit";
import { FakeWealthfolio } from "@wf-addons/kit/testing";
import { describe, expect, it } from "vitest";
import { KEY_IMPORTED_IDS, KEY_REFUSED } from "../constants";
import { parseRevolutCsv } from "./csv-parser";
import { importRows, importStatement } from "./import";
import { mapTransactionToActivity } from "./mapper";

const HEADER = "Type,Product,Started Date,Completed Date,Description,Amount,Fee,Currency,State,Balance";
const row = (type: string, when: string, description: string, amount: number, balance: number) =>
  `${type},Current,${when},${when},${description},${amount},0,GBP,COMPLETED,${balance}`;
const statement = () =>
  parseRevolutCsv(
    [
      HEADER,
      row("Topup", "2024-01-02 09:00:00", "Payment from Employer", 2000, 2100),
      row("Card Payment", "2024-01-05 12:00:00", "Coffee", -3, 2097),
      row("Card Payment", "2024-01-06 10:00:00", "Tesco", -20, 2077),
    ].join("\n"),
  );
const MAPPING = { GBP: "wf-gbp" };
const host = () => new FakeWealthfolio([{ id: "wf-gbp", name: "Revolut GBP", currency: "GBP" }]);
const ledgerOf = (h: FakeWealthfolio) => JSON.parse(h.storage.get(KEY_IMPORTED_IDS) ?? "{}") as ImportLedger;
const isTesco = (a: ActivityImport) => Number(a.amount) === 20;
const idsOf = (h: FakeWealthfolio) => Object.keys(ledgerOf(h));

describe("importStatement when the host does not store every row", () => {
  it("a call refused as a whole: the rest is stored, the bad row is reported and not recorded, and the next import stores it", async () => {
    const h = host();
    h.importValidation = (a) => (isTesco(a) ? "Invalid date" : null);

    const first = await importStatement(h.ctx, statement(), MAPPING);
    const stored = h.rows("wf-gbp").length;
    expect(first.unsaved).toHaveLength(1);
    expect(first.unsaved[0].reason).toBe("Invalid date");
    expect(first.error).toMatch(/1 row is refused by Wealthfolio/);
    expect(first.imported).toBe(stored);
    expect(idsOf(h)).toHaveLength(stored); // every recorded id is a stored row
    expect(idsOf(h)).not.toContain(first.unsaved[0].activity.id);

    h.importValidation = () => null;
    const second = await importStatement(h.ctx, statement(), MAPPING);
    expect(second).toMatchObject({ imported: 1, unsaved: [] });
    expect(second.error).toBeUndefined();
    expect(h.rows("wf-gbp")).toHaveLength(stored + 1);
  });

  it("a row the writer policy refuses is reported and imported by the next import", async () => {
    const h = host();
    h.policy = (a) => (isTesco(a) ? "Preparation failed" : null);

    const first = await importStatement(h.ctx, statement(), MAPPING);
    expect(first.unsaved.map((u) => u.reason)).toEqual(["Preparation failed"]);
    expect(first.error).toContain("Preparation failed");

    h.policy = () => null;
    expect(await importStatement(h.ctx, statement(), MAPPING)).toMatchObject({ imported: 1, unsaved: [] });
  });

  it("a 200 that stored nothing is an error with nothing recorded, and the next import stores everything", async () => {
    const h = host();
    h.storeNothing = true;

    const first = await importStatement(h.ctx, statement(), MAPPING);
    expect(first.imported).toBe(0);
    expect(first.unsaved.length).toBeGreaterThan(0);
    expect(first.error).toMatch(/rows are refused by Wealthfolio/);
    expect(ledgerOf(h)).toEqual({});

    h.storeNothing = false;
    const second = await importStatement(h.ctx, statement(), MAPPING);
    expect(second.imported).toBe(first.unsaved.length);
    expect(second.unsaved).toEqual([]);
  });
});

const refusedOf = (h: FakeWealthfolio) => JSON.parse(h.storage.get(KEY_REFUSED) ?? '{"entries":[]}') as { entries: { id: string; attempts: number }[] };
const later = () =>
  parseRevolutCsv([HEADER, row("Card Payment", "2024-02-03 18:00:00", "Uber", -8.5, 2068.5)].join("\n"));

describe("importStatement when the host refuses a row on every call", () => {
  it("keeps the row in its own list, sends it again with every import (alone when the statement has nothing new), keeps the error, and stores it once the host accepts it", async () => {
    const h = host();
    h.policy = (a) => (isTesco(a) ? "Preparation failed" : null);

    const first = await importStatement(h.ctx, statement(), MAPPING);
    const refusedId = first.unsaved[0].activity.id;
    expect(refusedOf(h).entries.map((e) => [e.id, e.attempts])).toEqual([[refusedId, 1]]);

    // A statement with other rows: the refused one rides along.
    const calls = h.importCalls.length;
    const second = await importStatement(h.ctx, later(), MAPPING);
    expect(h.importCalls).toHaveLength(calls + 1);
    expect(h.importCalls.at(-1)!.sentIds).toContain(refusedId);
    expect(h.importCalls.at(-1)!.sentIds.length).toBeGreaterThan(1); // the new rows, with the refused one
    expect(second.error).toMatch(/1 row is refused by Wealthfolio/);
    expect(refusedOf(h).entries[0].attempts).toBe(2);

    // The same statement again: only the refused row is sent.
    const third = await importStatement(h.ctx, later(), MAPPING);
    expect(h.importCalls.at(-1)!.sentIds).toEqual([refusedId]);
    expect(third.error).toBeDefined();
    expect(refusedOf(h).entries[0].attempts).toBe(3);

    h.policy = () => null;
    const stored = h.rows("wf-gbp").length;
    const fixed = await importStatement(h.ctx, later(), MAPPING);
    expect(fixed.imported).toBe(1);
    expect(fixed.error).toBeUndefined();
    expect(h.storage.has(KEY_REFUSED)).toBe(false);
    expect(h.rows("wf-gbp")).toHaveLength(stored + 1);
  });

  it("retries a refused row of a currency the statement does not contain", async () => {
    const h = new FakeWealthfolio([
      { id: "wf-gbp", name: "Revolut GBP", currency: "GBP" },
      { id: "wf-eur", name: "Revolut EUR", currency: "EUR" },
    ]);
    h.policy = (a) => (isTesco(a) ? "Preparation failed" : null);
    await importStatement(h.ctx, statement(), { GBP: "wf-gbp", EUR: "wf-eur" });
    expect(refusedOf(h).entries).toHaveLength(1);

    h.policy = () => null;
    const eur = parseRevolutCsv([HEADER, "Card Payment,Current,2024-03-01 10:00:00,2024-03-01 10:00:00,Carrefour,-5,0,EUR,COMPLETED,95"].join("\n"));
    const out = await importStatement(h.ctx, eur, { GBP: "wf-gbp", EUR: "wf-eur" });
    expect(out.error).toBeUndefined();
    expect(h.storage.has(KEY_REFUSED)).toBe(false);
    expect(h.rows("wf-gbp").some((r) => r.amount === 20)).toBe(true);
  });
});

/**
 * `saveMany` stores all of a call or none, and refuses by `errors` (a linked transfer leg changed to
 * WITHDRAWAL) or by throwing (changed to FEE). A rewrite the host refuses must not be counted or
 * recorded, and must not cost the other rewrites of the call their update.
 */
const ACC = "wf-gbp";
const line = (type: string, id: string, amount: number, comment: string): ActivityImport =>
  ({ id, accountId: ACC, activityType: type, date: "2024-01-06T10:00:00.000Z", amount, currency: "GBP", comment, isValid: true, isDraft: false }) as ActivityImport;

describe.each([
  ["WITHDRAWAL", "an entry in errors"],
  ["FEE", "a throw"],
])("importRows when the host refuses to rewrite a linked leg as %s (%s)", (type) => {
  it("stores the other rewrites, counts only those, keeps the refused row's ledger entry, says so, and updates it once unlinked", async () => {
    const h = host();
    await importRows(h.ctx, ACC, [line("TRANSFER_OUT", "move", 12, "Move"), line("TRANSFER_IN", "move-in", 12, "Move"), line("WITHDRAWAL", "coffee", 3, "Coffee")]);
    const out = h.rows(ACC).find((r) => r.activityType === "TRANSFER_OUT")!;
    const inn = h.rows(ACC).find((r) => r.activityType === "TRANSFER_IN")!;
    await h.ctx.api.activities.linkTransfer(out.id, inn.id);
    const before = ledgerOf(h);
    const desired = () => [line(type, "move", 12, "Move (edited)"), line("WITHDRAWAL", "coffee", 3, "Coffee (edited)")];

    const first = await importRows(h.ctx, ACC, desired());
    expect(first.updated).toBe(1);
    expect(first.updateNote).toMatch(/^Wealthfolio did not accept 1 changed row,.*\b12 GBP \(Move \(edited\)\)/);
    expect(h.rows(ACC).find((r) => r.comment?.startsWith("Coffee"))!.comment).toBe("Coffee (edited)");
    expect(h.rows(ACC).find((r) => r.id === out.id)).toMatchObject({ activityType: "TRANSFER_OUT", comment: "Move" });
    const after = ledgerOf(h);
    expect(after.move).toBe(before.move);
    expect(after.coffee).not.toBe(before.coffee);

    // Unlinked, the next import rewrites it.
    await h.ctx.api.activities.unlinkTransfer(out.id, inn.id);
    const second = await importRows(h.ctx, ACC, desired());
    expect(second).toMatchObject({ updated: 1, updateNote: undefined });
    expect(h.rows(ACC).find((r) => r.id === out.id)).toMatchObject({ activityType: type, comment: "Move (edited)" });
    expect(ledgerOf(h).move).not.toBe(before.move);
  });
});

describe("importStatement when the host refuses a rewrite", () => {
  it("puts the note first in notes and leaves the row as it was", async () => {
    const h = host();
    const tesco = statement().find((t) => t.description === "Tesco")!;
    const [row] = mapTransactionToActivity(tesco, ACC);
    // As an earlier version imported it: a linked transfer leg, which the statement now maps to WITHDRAWAL.
    await importRows(h.ctx, ACC, [{ ...row!, activityType: "TRANSFER_OUT" }, { ...row!, id: "partner", activityType: "TRANSFER_IN" }]);
    const out = h.rows(ACC).find((r) => r.activityType === "TRANSFER_OUT")!;
    const inn = h.rows(ACC).find((r) => r.activityType === "TRANSFER_IN")!;
    await h.ctx.api.activities.linkTransfer(out.id, inn.id);

    const result = await importStatement(h.ctx, statement(), MAPPING);
    expect(result.updated).toBe(0);
    expect(result.notes[0]).toMatch(/^Wealthfolio did not accept 1 changed row/);
    expect(result.notes.length).toBeGreaterThan(1);
    expect(h.rows(ACC).find((r) => r.id === out.id)!.activityType).toBe("TRANSFER_OUT");
  });
});
