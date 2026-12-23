// Browser-safe (no Node imports): the contract add-on bundles this for the real host's sandbox.
import type { ActivityImport, AddonContext } from "@wealthfolio/addon-sdk";
// By path: the kit exports no entry that carries only this, and its index pulls in React.
import { syncSpendingRules, type SpendingRuleSpec } from "../../../addon-kit/src/spending";
import { daysBeforeToday, toNumber, utcDay } from "./normalise";

type Api = AddonContext["api"];

export interface Helpers {
  /** A new account for this scenario. */
  account(type?: "CASH" | "CREDIT_CARD" | "SECURITIES"): Promise<string>;
  /** The UTC day `n` days before the one "today" the run started on, as `YYYY-MM-DD`. */
  daysAgo(n: number): string;
  /** How many days before today a stored date is. */
  ago(stored: unknown): number | null;
  /** "refused" when the host throws; the value otherwise. A `TypeError` is our bug, so it is rethrown. */
  refused<T>(p: Promise<T>): Promise<T | "refused">;
}

export interface Scenario {
  id: string;
  /** The rule it protects, in a sentence. */
  rule: string;
  /** What the real pinned host answers, confirmed by running it. Plain JSON. */
  expected: unknown;
  run(ctx: AddonContext, h: Helpers): Promise<unknown>;
}

export type Outcome = { value: unknown } | { threw: string };

export const SCENARIO_TIMEOUT_MS = 10_000;

export function makeHelpers(ctx: AddonContext, today: Date): Helpers {
  let made = 0;
  return {
    async account(type = "CASH") {
      const account = await ctx.api.accounts.create({
        name: `Contract ${type} ${++made}`,
        accountType: type,
        currency: "GBP",
        group: null,
        isDefault: false,
        isActive: true,
        trackingMode: "TRANSACTIONS",
      });
      return account.id;
    },
    daysAgo: (n) => utcDay(new Date(Date.parse(utcDay(today)) - n * 86_400_000)),
    ago: (stored) => daysBeforeToday(stored, today),
    async refused(p) {
      try {
        return await p;
      } catch (error) {
        // Our own mistake (a missing function, say) is not the host saying no.
        if (error instanceof TypeError) throw error;
        return "refused";
      }
    },
  };
}

const START = new Date();

/**
 * One scenario in its own try/catch and time limit, so one that throws or hangs is that scenario's
 * answer and the rest still run. Never throws. The value goes through JSON, as the real host's does
 * on its way out of the browser, so both sides compare the same shape.
 */
export async function runScenario(
  s: Scenario,
  ctx: AddonContext,
  opts: { today?: Date; timeoutMs?: number } = {}
): Promise<Outcome> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const value = await Promise.race([
      s.run(ctx, makeHelpers(ctx, opts.today ?? START)),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("timed out")),
          opts.timeoutMs ?? SCENARIO_TIMEOUT_MS
        );
      }),
    ]);
    return { value: JSON.parse(JSON.stringify(value ?? null)) };
  } catch (error) {
    return { threw: error instanceof Error ? error.message : String(error) };
  } finally {
    clearTimeout(timer);
  }
}

// --- rows ---------------------------------------------------------------------------------------

const cash = (
  accountId: string,
  activityType: ActivityImport["activityType"],
  amount: number,
  comment: string,
  date: string,
  currency = "GBP"
): ActivityImport => ({
  accountId,
  activityType,
  date,
  symbol: "$CASH-GBP",
  amount,
  currency,
  comment,
  isValid: true,
  isDraft: false,
});

/** What an account holds, as [type, amount, comment], in comment order. */
async function held(api: Api, accountId: string) {
  const rows = await api.activities.getAll(accountId);
  return rows
    .map((r) => [r.activityType, toNumber(r.amount), r.comment ?? null] as const)
    .sort((a, b) => String(a[2]).localeCompare(String(b[2])));
}

/** Two accounts with a transfer pair stored in them, not yet linked. */
async function unlinkedPair(
  ctx: AddonContext,
  h: Helpers,
  outType = "TRANSFER_OUT",
  inType = "TRANSFER_IN"
) {
  const [from, to] = [await h.account(), await h.account()];
  const date = h.daysAgo(10);
  await ctx.api.activities.import([
    cash(from, outType as ActivityImport["activityType"], 50, "leg out", date),
    cash(to, inType as ActivityImport["activityType"], 50, "leg in", date),
  ]);
  const [out] = await ctx.api.activities.getAll(from);
  const [inn] = await ctx.api.activities.getAll(to);
  return { from, to, out: out!, inn: inn!, date };
}

/** An update for a stored activity, with only the type changed. */
const retype = (
  row: { id: string; accountId: string; amount: unknown },
  activityType: string,
  activityDate: string
) => ({
  id: row.id,
  accountId: row.accountId,
  activityType,
  activityDate,
  amount: toNumber(row.amount) ?? 0,
  currency: "GBP",
});

// --- scenarios ----------------------------------------------------------------------------------

const rulesToSave: SpendingRuleSpec[] = [
  {
    ruleKey: "contract-groceries",
    name: "Contract groceries",
    pattern: "Groceries",
    kind: "expense",
    categories: ["groceries"],
    activityType: "WITHDRAWAL",
    priority: 90,
  },
  {
    ruleKey: "contract-eating-out",
    name: "Contract eating out",
    pattern: "Eating out",
    matchType: "contains",
    kind: "expense",
    categories: ["restaurants", "dining", "eating out"],
  },
  {
    ruleKey: "contract-income",
    name: "Contract income",
    pattern: "Wages",
    kind: "income",
    categories: ["other income", "salary"],
    activityType: "DEPOSIT",
    priority: 90,
  },
];

export const scenarios: Scenario[] = [
  {
    id: "check-new-ids",
    rule: "checkImport answers the rows in order, each with a new id",
    expected: { comments: ["one", "two", "three"], idKept: [false, false, false], distinctIds: 3 },
    async run(ctx, h) {
      const a = await h.account();
      const sent = ["one", "two", "three"].map((c, i) => ({
        ...cash(a, "DEPOSIT", 10 + i, c, h.daysAgo(3)),
        id: `mine-${i}`,
      }));
      const back = await ctx.api.activities.checkImport(sent);
      return {
        comments: back.map((r) => r.comment),
        idKept: back.map((r, i) => r.id === sent[i]!.id),
        distinctIds: new Set(back.map((r) => r.id)).size,
      };
    },
  },
  {
    id: "batch-duplicate",
    rule: "checkImport marks the second of two identical rows of one call",
    expected: { duplicateOfLineNumber: [null, 1], duplicateOfId: [false, false] },
    async run(ctx, h) {
      const a = await h.account();
      const row = cash(a, "DEPOSIT", 12, "same", h.daysAgo(3));
      const back = await ctx.api.activities.checkImport([row, { ...row }]);
      return {
        duplicateOfLineNumber: back.map((r) => r.duplicateOfLineNumber ?? null),
        duplicateOfId: back.map((r) => r.duplicateOfId !== undefined),
      };
    },
  },
  {
    id: "reimport-skipped",
    rule: "importing a stored row again stores nothing and marks the row",
    expected: { first: 1, again: 0, marked: [true], stored: 1 },
    async run(ctx, h) {
      const a = await h.account();
      const row = cash(a, "DEPOSIT", 12, "again", h.daysAgo(3));
      const first = await ctx.api.activities.import([row]);
      const again = await ctx.api.activities.import([{ ...row }]);
      return {
        first: first.summary.imported,
        again: again.summary.imported,
        marked: again.activities.map((r) => r.duplicateOfId !== undefined),
        stored: (await held(ctx.api, a)).length,
      };
    },
  },
  {
    id: "forced-duplicate",
    rule: "a row sent with forceImport is stored even when the account has it",
    expected: { imported: 1, stored: 2 },
    async run(ctx, h) {
      const a = await h.account();
      const row = cash(a, "DEPOSIT", 12, "twice", h.daysAgo(3));
      await ctx.api.activities.import([row]);
      const forced = await ctx.api.activities.import([{ ...row, forceImport: true }]);
      return { imported: forced.summary.imported, stored: (await held(ctx.api, a)).length };
    },
  },
  {
    id: "credit-card-deposit",
    rule: "a deposit into a credit card account is refused for that row alone",
    expected: { valid: [false, true], imported: 1, stored: [["WITHDRAWAL", 8, "a purchase"]] },
    async run(ctx, h) {
      const card = await h.account("CREDIT_CARD");
      const date = h.daysAgo(3);
      const result = await ctx.api.activities.import([
        cash(card, "DEPOSIT", 20, "refused deposit", date),
        cash(card, "WITHDRAWAL", 8, "a purchase", date),
      ]);
      return {
        valid: result.activities.map((r) => r.isValid),
        imported: result.summary.imported,
        stored: await held(ctx.api, card),
      };
    },
  },
  {
    id: "bad-date-stores-nothing",
    rule: "one row with a bad date makes import store none of the call's rows",
    expected: { success: false, imported: 0, skipped: 1, stored: 0 },
    async run(ctx, h) {
      const a = await h.account();
      const result = await ctx.api.activities.import([
        cash(a, "DEPOSIT", 5, "good", h.daysAgo(3)),
        cash(a, "DEPOSIT", 6, "bad", "not-a-date"),
      ]);
      return {
        success: result.summary.success,
        imported: result.summary.imported,
        skipped: result.summary.skipped,
        stored: (await held(ctx.api, a)).length,
      };
    },
  },
  {
    id: "trade-without-currency",
    rule: "a trade with no quote currency or instrument type is refused, naming both",
    expected: {
      success: false,
      imported: 0,
      errorFields: ["instrumentType", "quoteCcy"],
      stored: 0,
    },
    async run(ctx, h) {
      const a = await h.account("SECURITIES");
      const result = await ctx.api.activities.import([
        {
          accountId: a,
          activityType: "BUY",
          date: h.daysAgo(5),
          symbol: "VUSA",
          quantity: 2,
          unitPrice: 50,
          currency: "GBP",
          isValid: true,
          isDraft: false,
        },
      ]);
      return {
        success: result.summary.success,
        imported: result.summary.imported,
        errorFields: Object.keys(result.activities[0]?.errors ?? {}).sort(),
        stored: (await ctx.api.activities.getAll(a)).length,
      };
    },
  },
  {
    id: "gbx-stored-in-pounds",
    rule: "a row in a minor unit (GBX) is stored in the major one, divided by 100",
    expected: { amount: 5, currency: "GBP" },
    async run(ctx, h) {
      const a = await h.account();
      await ctx.api.activities.import([cash(a, "DEPOSIT", 500, "pence", h.daysAgo(3), "GBX")]);
      const [row] = await ctx.api.activities.getAll(a);
      return { amount: toNumber(row?.amount), currency: row?.currency };
    },
  },
  {
    id: "link-needs-transfer-types",
    rule: "linkTransfer needs TRANSFER_OUT and TRANSFER_IN, not a withdrawal and a deposit",
    expected: { withdrawalDeposit: "refused", transferOutIn: "linked" },
    async run(ctx, h) {
      const wrong = await unlinkedPair(ctx, h, "WITHDRAWAL", "DEPOSIT");
      const right = await unlinkedPair(ctx, h);
      const link = async (p: typeof wrong) =>
        (await h.refused(ctx.api.activities.linkTransfer(p.out.id, p.inn.id))) === "refused"
          ? "refused"
          : "linked";
      return { withdrawalDeposit: await link(wrong), transferOutIn: await link(right) };
    },
  },
  {
    id: "pair-from-either-leg",
    rule: "getTransferPair answers the same pair from either leg",
    expected: { fromOut: [true, true], fromIn: [true, true] },
    async run(ctx, h) {
      const p = await unlinkedPair(ctx, h);
      await ctx.api.activities.linkTransfer(p.out.id, p.inn.id);
      const fromOut = await ctx.api.activities.getTransferPair(p.out.id);
      const fromIn = await ctx.api.activities.getTransferPair(p.inn.id);
      // Ids are new on every run, so only say whether each leg is the one we put in.
      const legs = (x: typeof fromOut) => [
        x?.transferOut.id === p.out.id,
        x?.transferIn.id === p.inn.id,
      ];
      return { fromOut: legs(fromOut), fromIn: legs(fromIn) };
    },
  },
  {
    id: "linked-type-change",
    rule: "changing the type of a linked leg is refused and stores nothing",
    expected: { refused: true, types: ["TRANSFER_OUT"] },
    async run(ctx, h) {
      const p = await unlinkedPair(ctx, h);
      await ctx.api.activities.linkTransfer(p.out.id, p.inn.id);
      const answer = await h.refused(
        ctx.api.activities.saveMany({ updates: [retype(p.out, "WITHDRAWAL", p.date)] })
      );
      return {
        refused: answer === "refused" || answer.errors.length > 0,
        types: (await held(ctx.api, p.from)).map((r) => r[0]),
      };
    },
  },
  {
    id: "delete-linked-leg",
    rule: "deleting one leg of a linked pair deletes the other",
    expected: { left: 0, right: 0 },
    async run(ctx, h) {
      const p = await unlinkedPair(ctx, h);
      await ctx.api.activities.linkTransfer(p.out.id, p.inn.id);
      await ctx.api.activities.saveMany({ deleteIds: [p.inn.id] });
      return {
        left: (await held(ctx.api, p.from)).length,
        right: (await held(ctx.api, p.to)).length,
      };
    },
  },
  {
    id: "unlink-then-delete",
    rule: "after unlinkTransfer, one call can retype one leg and delete the other",
    expected: { errors: 0, kept: [["WITHDRAWAL", 50, "leg out"]], deleted: [] },
    async run(ctx, h) {
      const p = await unlinkedPair(ctx, h);
      const activities = ctx.api.activities;
      await activities.linkTransfer(p.out.id, p.inn.id);
      await activities.unlinkTransfer(p.out.id, p.inn.id);
      const result = await activities.saveMany({
        updates: [retype(p.out, "WITHDRAWAL", p.date)],
        deleteIds: [p.inn.id],
      });
      return {
        errors: result.errors.length,
        kept: await held(ctx.api, p.from),
        deleted: await held(ctx.api, p.to),
      };
    },
  },
  {
    id: "update-unknown-id",
    rule: "updating an id the host does not have is an entry in `errors`",
    expected: { errors: ["update"] },
    async run(ctx, h) {
      const a = await h.account();
      const result = await ctx.api.activities.saveMany({
        updates: [
          {
            id: "no-such-activity",
            accountId: a,
            activityType: "DEPOSIT",
            activityDate: h.daysAgo(3),
            amount: 1,
            currency: "GBP",
          },
        ],
      });
      return { errors: result.errors.map((e) => e.action) };
    },
  },
  {
    id: "delete-unknown-id",
    rule: "deleting an id the host does not have is an entry in `errors`",
    expected: { errors: ["delete"], deleted: 0 },
    async run(ctx) {
      const result = await ctx.api.activities.saveMany({ deleteIds: ["no-such-activity"] });
      return { errors: result.errors.map((e) => e.action), deleted: result.deleted.length };
    },
  },
  {
    id: "save-many-is-atomic",
    rule: "one bad update in a saveMany call stores none of the call's updates",
    expected: { errors: 1, amountAfter: [1] },
    async run(ctx, h) {
      const a = await h.account();
      const date = h.daysAgo(3);
      await ctx.api.activities.import([cash(a, "DEPOSIT", 1, "one", date)]);
      const [row] = await ctx.api.activities.getAll(a);
      const result = await ctx.api.activities.saveMany({
        updates: [
          { ...retype(row!, "DEPOSIT", date), amount: 9 },
          {
            id: "no-such-activity",
            accountId: a,
            activityType: "FEE",
            activityDate: date,
            amount: 1,
            currency: "GBP",
          },
        ],
      });
      return {
        errors: result.errors.length,
        amountAfter: (await held(ctx.api, a)).map((r) => r[1]),
      };
    },
  },
  {
    id: "storage-limits",
    rule: "storage refuses a value over 244 KB and a key with a slash; a missing key is null",
    expected: { tooBig: "refused", badKey: "refused", missing: null },
    async run(ctx, h) {
      const storage = ctx.api.storage;
      const verdict = async (p: Promise<unknown>) =>
        (await h.refused(p)) === "refused" ? "refused" : "stored";
      return {
        tooBig: await verdict(storage.set("contract-big", "x".repeat(300 * 1024))),
        badKey: await verdict(storage.set("a/b", "x")),
        missing: await storage.get("contract-never-set"),
      };
    },
  },
  {
    id: "undeclared-call",
    rule: "a function the manifest does not declare is refused",
    expected: { getHoldings: "refused" },
    async run(ctx, h) {
      const a = await h.account();
      const answer = await h.refused(ctx.api.portfolio.getHoldings(a));
      return { getHoldings: answer === "refused" ? "refused" : "answered" };
    },
  },
  {
    id: "numbers-are-strings",
    rule: "getAll answers amounts and dates as strings",
    expected: { amount: "string", date: "string", daysAgo: 3 },
    async run(ctx, h) {
      const a = await h.account();
      await ctx.api.activities.import([cash(a, "DEPOSIT", 12.5, "typed", h.daysAgo(3))]);
      const [row] = await ctx.api.activities.getAll(a);
      return { amount: typeof row?.amount, date: typeof row?.date, daysAgo: h.ago(row?.date) };
    },
  },
  {
    id: "rules-saved-once",
    rule: "the kit's syncSpendingRules saves rules once; an unchanged second run saves none",
    expected: {
      first: { saves: 3, saved: 3, unmatched: [], error: null },
      second: { saves: 0, saved: 3, error: null },
    },
    async run(ctx) {
      // The only scenario that touches data shared by all: a host's rules belong to the add-on, not an account.
      const spending = ctx.api.spending;
      if (!spending) throw new Error("ctx.api.spending is missing");
      let saves = 0;
      // Spread would lose the bridge's own properties, so the context is built by hand.
      const counting = {
        api: {
          storage: ctx.api.storage,
          spending: {
            getCategories: (kind?: Parameters<typeof spending.getCategories>[0]) =>
              spending.getCategories(kind),
            getRules: () => spending.getRules(),
            deleteRule: (key: string) => spending.deleteRule(key),
            rerunRules: (...args: Parameters<typeof spending.rerunRules>) =>
              spending.rerunRules(...args),
            saveRule: (rule: Parameters<typeof spending.saveRule>[0]) => {
              saves++;
              return spending.saveRule(rule);
            },
          },
        },
      } as unknown as AddonContext;
      const opts = { addonId: "wf-contract", pruneStale: { storageKey: "contract-rule-keys" } };
      const first = await syncSpendingRules(counting, rulesToSave, opts);
      const firstSaves = saves;
      saves = 0;
      const second = await syncSpendingRules(counting, rulesToSave, opts);
      return {
        first: {
          saves: firstSaves,
          saved: first.saved,
          unmatched: first.unmatched,
          error: first.error ?? null,
        },
        second: { saves, saved: second.saved, error: second.error ?? null },
      };
    },
  },
];
