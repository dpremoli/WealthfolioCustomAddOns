/**
 * Wealthfolio 3.13 refuses a DEPOSIT into a credit card account ("DEPOSIT activities are not
 * supported for credit card accounts"). A positive Monzo row that is not a refund of a spending
 * category (a "general" credit, say) maps to a DEPOSIT; on the Flex account it must go in as a
 * credit, including when it is already waiting in the refused-rows list from an earlier sync.
 */
import type { ImportLedger } from "@wf-addons/kit";
import { FakeWealthfolio } from "@wf-addons/kit/testing";
import { describe, expect, it } from "vitest";
import { KEY_IMPORTED_IDS, KEY_REFUSED } from "../constants";
import { tx } from "../test-utils";
import { mapTransactionToActivity } from "./mapper";
import { importNew } from "./sync";

const FLEX = "wf-flex";
const flexHost = (accountType: string) =>
  new FakeWealthfolio([{ id: FLEX, name: "Monzo Flex", currency: "GBP", accountType }]);
const credit = () => tx({ amount: 2090, description: "Monzo", category: "general", created: "2026-11-29T10:00:00.000Z" });
const refusedOf = (h: FakeWealthfolio) =>
  JSON.parse(h.storage.get(KEY_REFUSED) ?? '{"entries":[]}') as { entries: { id: string; attempts: number; reason: string }[] };

describe("a positive row on a credit card account", () => {
  it("maps to a DEPOSIT (the host refuses that on a card), so the import files it as a refund credit", async () => {
    const h = flexHost("CREDIT_CARD");
    const t = credit();
    const row = mapTransactionToActivity(t, FLEX);
    expect(row.activityType).toBe("DEPOSIT");

    const out = await importNew(h.ctx, FLEX, [row]);
    expect(out).toMatchObject({ imported: 1, unsaved: [] });
    expect(h.rows(FLEX).map((r) => [r.activityType, r.subtype, r.amount])).toEqual([["CREDIT", "REFUND", 20.9]]);
    expect(Object.keys(JSON.parse(h.storage.get(KEY_IMPORTED_IDS) ?? "{}") as ImportLedger)).toEqual([t.id]);
    expect(h.storage.has(KEY_REFUSED)).toBe(false);

    // Importing it again adds nothing.
    const again = await importNew(h.ctx, FLEX, [row]);
    expect(again.imported).toBe(0);
    expect(h.rows(FLEX)).toHaveLength(1);
  });

  it("is imported from the refused list too: a row refused as a DEPOSIT by an earlier sync is sent as a credit, even when the source no longer serves it", async () => {
    // Refused earlier, as the DEPOSIT an older version sent (the account counts as cash here).
    const h = flexHost("CASH");
    h.policy = () => "Invalid data: DEPOSIT activities are not supported for credit card accounts";
    const t = credit();
    const first = await importNew(h.ctx, FLEX, [mapTransactionToActivity(t, FLEX)]);
    expect(first.unsaved).toHaveLength(1);
    expect(refusedOf(h).entries.map((e) => [e.id, e.attempts])).toEqual([[t.id, 1]]);
    expect(h.rows(FLEX)).toHaveLength(0);

    // The account is a credit card as far as Wealthfolio is concerned; the row is no longer served.
    h.policy = () => null;
    h.accounts[0].accountType = "CREDIT_CARD";
    const next = await importNew(h.ctx, FLEX, []);
    expect(next).toMatchObject({ imported: 1, unsaved: [] });
    expect(h.rows(FLEX).map((r) => [r.activityType, r.subtype])).toEqual([["CREDIT", "REFUND"]]);
    expect(h.storage.has(KEY_REFUSED)).toBe(false);
  });

  it("stays a DEPOSIT on a cash account", async () => {
    const h = flexHost("CASH");
    const out = await importNew(h.ctx, FLEX, [mapTransactionToActivity(credit(), FLEX)]);
    expect(out.imported).toBe(1);
    expect(h.rows(FLEX).map((r) => r.activityType)).toEqual(["DEPOSIT"]);
  });

  it("the fake host refuses a DEPOSIT on a card, as 3.13 does", async () => {
    const h = flexHost("CREDIT_CARD");
    const res = await h.ctx.api.activities.import([mapTransactionToActivity(credit(), FLEX)]);
    expect(res.summary.imported ?? 0).toBe(0);
  });
});
