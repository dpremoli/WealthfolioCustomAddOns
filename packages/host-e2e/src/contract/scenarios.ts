// Browser-safe (no Node imports): the contract add-on bundles this for the real host's sandbox.
import type { ActivityImport, AddonContext } from "@wealthfolio/addon-sdk";
// By path: the kit exports no entry that carries only this.
import { saveUpdates } from "../../../addon-kit/src/host-save";
import { syncSpendingRules, type SpendingRuleSpec } from "../../../addon-kit/src/spending";
// Payslips' own code, by path, as it is: the scenario checks what that add-on does on the real host.
import type { Payslip } from "../../../../addons/payslips/src/lib/model";
import { recordPayroll } from "../../../../addons/payslips/src/lib/payroll";
import type { SalaryMatch } from "../../../../addons/payslips/src/lib/salary-match";
import { taxYearOf } from "../../../../addons/payslips/src/lib/tax-year";
import { daysBeforeToday, toNumber, utcDay } from "./normalise";

type Api = AddonContext["api"];

export interface Helpers {
  /** A new account for this scenario. */
  account(type?: "CASH" | "CREDIT_CARD" | "SECURITIES"): Promise<string>;
  /** The UTC day `n` days before the one "today" the run started on, as `YYYY-MM-DD`. */
  daysAgo(n: number): string;
  /** How many days before today a stored date is. */
  ago(stored: unknown): number | null;
  /**
   * "refused" when the host throws; the value otherwise. Only a `TypeError` is rethrown, as our own bug,
   * and that is a guard for the fake side alone: on the real host the bridge turns every failure into a plain
   * `Error` (a misspelt function, missing arguments, a TypeError inside the host), so it can pass for a refusal.
   * A scenario that expects a refusal therefore also makes a call that must succeed (the "control"), with no
   * `refused` around it, through the same function where there is one: if that throws, the scenario crashes
   * instead of passing. `undeclared-call` is the exception: no other `portfolio` function is declared, so its
   * control is another category's call.
   */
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

/** What one scenario may take, hung ones included. The real-host spec's wait is this times the number of scenarios. */
export const SCENARIO_TIMEOUT_MS = 5_000;

/**
 * Throws when there is nothing to compare, or an id is used twice. An empty list would pass every
 * loop over it, on the fake host and on the real one alike, and show a green run that checked nothing.
 */
export function assertScenarios(list: readonly Pick<Scenario, "id">[]): void {
  if (list.length === 0)
    throw new Error("there are no contract scenarios: nothing would be compared");
  const ids = list.map((s) => s.id);
  const twice = ids.filter((id, i) => ids.indexOf(id) !== i);
  if (twice.length > 0)
    throw new Error(`scenario ids used twice: ${[...new Set(twice)].join(", ")}`);
}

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
        // Catches our own mistake on the fake side (a missing function, say). The real host's bridge doesn't
        // pass a TypeError on, so a misspelt call or missing arguments look like a refusal there: see `refused` above.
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
  timeoutMs = SCENARIO_TIMEOUT_MS
): Promise<Outcome> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const value = await Promise.race([
      s.run(ctx, makeHelpers(ctx, START)),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timed out")), timeoutMs);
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
  outType: ActivityImport["activityType"] = "TRANSFER_OUT",
  inType: ActivityImport["activityType"] = "TRANSFER_IN"
) {
  const [from, to] = [await h.account(), await h.account()];
  const date = h.daysAgo(10);
  await ctx.api.activities.import([
    cash(from, outType, 50, "leg out", date),
    cash(to, inType, 50, "leg in", date),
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

type Saved = Awaited<ReturnType<AddonContext["api"]["activities"]["saveMany"]>>;

/** How a saveMany answer refused, if it did: "errors" for an entry in `errors`, "throws" for a throw. */
const how = (answer: Saved | "refused") =>
  answer === "refused" ? "throws" : answer.errors.length > 0 ? "errors" : "accepted";

/**
 * Two stored deposits, "one" (1) and "two" (2), then one saveMany that sets "one" to 9 and changes "two"
 * by `other`. Answers how the host took it and what the account holds after.
 */
async function updateTwo(ctx: AddonContext, h: Helpers, other: Record<string, unknown>) {
  const a = await h.account();
  const date = h.daysAgo(3);
  await ctx.api.activities.import([cash(a, "DEPOSIT", 1, "one", date), cash(a, "DEPOSIT", 2, "two", date)]);
  const rows = await ctx.api.activities.getAll(a);
  const row = (comment: string) => rows.find((r) => r.comment === comment)!;
  const answer = await h.refused(
    ctx.api.activities.saveMany({
      updates: [
        { ...retype(row("one"), "DEPOSIT", date), amount: 9, comment: "one" },
        { ...retype(row("two"), "DEPOSIT", date), comment: "two", ...other },
      ],
    })
  );
  return {
    how: how(answer),
    amounts: (await held(ctx.api, a)).map((r) => [r[2], r[1]]),
  };
}

/**
 * A made-up payslip: 3,000.00 of pay, taxed `tax`, with `ni` of National Insurance. The page's parser and
 * test helpers are not used (they need Node's zlib, which cannot be bundled for the browser), so the
 * object is written out. Changing `tax` and `ni` by the same amount in opposite directions changes the
 * recorded rows and leaves the net pay, so the same bank deposit still matches.
 */
function payslipOf(payDate: string, tax: number, ni: number): Payslip {
  return {
    payDate,
    taxYear: taxYearOf(payDate),
    period: 1,
    taxCode: "1257L",
    payments: [{ description: "Salary", amount: 3000 }],
    deductions: [
      { description: "Tax paid", amount: tax },
      { description: "Employee NIC", amount: ni },
    ],
    totalPayments: 3000,
    totalDeductions: tax + ni,
    netPay: 3000 - tax - ni,
    thisPeriod: { grossPay: 3000, taxablePay: 3000, tax, eeNic: ni },
    toDate: { grossPay: 3000, taxablePay: 3000, tax, eeNic: ni },
    warnings: [],
    importedAt: `${payDate}T09:00:00.000Z`,
  };
}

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
    rule: "changing the type of a linked leg is refused and stores nothing: OUT to WITHDRAWAL in `errors`, IN to CREDIT by throwing",
    expected: {
      control: { errors: 0, types: ["WITHDRAWAL"] },
      outToWithdrawal: "errors",
      inToCredit: "throws",
      types: [["TRANSFER_OUT"], ["TRANSFER_IN"]],
    },
    async run(ctx, h) {
      // Control: the same call with the same kind of update, a new type, on a row that is not a transfer
      // leg must go through. (A transfer leg is not a control: the host refuses a new type for any of
      // them, the unlinked-looking pair that `import` links by itself included.)
      const plain = await h.account();
      const when = h.daysAgo(10);
      await ctx.api.activities.import([cash(plain, "DEPOSIT", 50, "plain", when)]);
      const [stored] = await ctx.api.activities.getAll(plain);
      const accepted = await ctx.api.activities.saveMany({
        updates: [retype(stored!, "WITHDRAWAL", when)],
      });
      const p = await unlinkedPair(ctx, h);
      await ctx.api.activities.linkTransfer(p.out.id, p.inn.id);
      const toWithdrawal = await h.refused(
        ctx.api.activities.saveMany({ updates: [retype(p.out, "WITHDRAWAL", p.date)] })
      );
      const toCredit = await h.refused(
        ctx.api.activities.saveMany({ updates: [retype(p.inn, "CREDIT", p.date)] })
      );
      return {
        control: {
          errors: accepted.errors.length,
          types: (await held(ctx.api, plain)).map((r) => r[0]),
        },
        outToWithdrawal: how(toWithdrawal),
        inToCredit: how(toCredit),
        types: [
          (await held(ctx.api, p.from)).map((r) => r[0]),
          (await held(ctx.api, p.to)).map((r) => r[0]),
        ],
      };
    },
  },
  {
    id: "delete-linked-leg",
    rule: "deleting one leg of a linked pair deletes the other, and `deleted` lists both legs",
    expected: { left: 0, right: 0, errors: 0, deletedBoth: true, deletedCount: 2 },
    async run(ctx, h) {
      const p = await unlinkedPair(ctx, h);
      await ctx.api.activities.linkTransfer(p.out.id, p.inn.id);
      const result = await ctx.api.activities.saveMany({ deleteIds: [p.inn.id] });
      const listed = result.deleted.map((d) => d.id);
      return {
        left: (await held(ctx.api, p.from)).length,
        right: (await held(ctx.api, p.to)).length,
        errors: result.errors.length,
        deletedBoth: [p.out.id, p.inn.id].every((id) => listed.includes(id)),
        deletedCount: listed.length,
      };
    },
  },
  {
    id: "split-amount-patched",
    rule: "an update that changes a SPLIT's `amount` stores it as sent and keeps the asset",
    expected: { before: 0.0096, after: 0.96, symbol: "VUSA", errors: 0 },
    async run(ctx, h) {
      const a = await h.account("SECURITIES");
      const date = h.daysAgo(10);
      await ctx.api.activities.import([
        {
          accountId: a,
          activityType: "SPLIT",
          date,
          symbol: "VUSA",
          exchangeMic: "XLON",
          instrumentType: "EQUITY",
          quoteCcy: "GBP",
          amount: 0.0096,
          currency: "GBP",
          comment: "split",
          isValid: true,
          isDraft: false,
        },
      ]);
      const [row] = await ctx.api.activities.getAll(a);
      // Read before the update: the fake host's rows are live objects.
      const before = toNumber(row?.amount);
      const result = await ctx.api.activities.saveMany({
        updates: [
          {
            id: row!.id,
            accountId: a,
            activityType: "SPLIT",
            activityDate: date,
            amount: 0.96,
            currency: "GBP",
            comment: "split",
          },
        ],
      });
      const [after] = await ctx.api.activities.getAll(a);
      return {
        before,
        after: toNumber(after?.amount),
        symbol: after?.assetSymbol ?? null,
        errors: result.errors.length,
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
    id: "update-bad-date",
    rule: "an update with an invalid date is an entry in `errors` and stores none of the call",
    expected: {
      control: { how: "accepted", amounts: [["one", 9], ["two", 2]] },
      emptyDate: { how: "errors", amounts: [["one", 1], ["two", 2]] },
      notADate: { how: "errors", amounts: [["one", 1], ["two", 2]] },
      usDate: { how: "errors", amounts: [["one", 1], ["two", 2]] },
      noSuchDay: { how: "errors", amounts: [["one", 1], ["two", 2]] },
      yearOnly: { how: "errors", amounts: [["one", 1], ["two", 2]] },
      noLeapDay: { how: "errors", amounts: [["one", 1], ["two", 2]] },
      noSuchMonth: { how: "errors", amounts: [["one", 1], ["two", 2]] },
      noSuchHour: { how: "errors", amounts: [["one", 1], ["two", 2]] },
    },
    async run(ctx, h) {
      return {
        // Control: the same call with a valid date goes through.
        control: await updateTwo(ctx, h, { activityDate: h.daysAgo(5) }),
        emptyDate: await updateTwo(ctx, h, { activityDate: "" }),
        notADate: await updateTwo(ctx, h, { activityDate: "not-a-date" }),
        // Texts `new Date(...)` reads but that are neither YYYY-MM-DD nor ISO 8601.
        usDate: await updateTwo(ctx, h, { activityDate: "10/30/2026" }),
        noSuchDay: await updateTwo(ctx, h, { activityDate: "2026-02-30" }),
        yearOnly: await updateTwo(ctx, h, { activityDate: "2026" }),
        noLeapDay: await updateTwo(ctx, h, { activityDate: "2026-02-29" }),
        noSuchMonth: await updateTwo(ctx, h, { activityDate: "2026-13-01" }),
        noSuchHour: await updateTwo(ctx, h, { activityDate: "2026-10-30T25:00:00Z" }),
      };
    },
  },
  {
    id: "update-unknown-type",
    rule: "an update with an unknown activity type (ADJUSTMENT and UNKNOWN are known) throws and stores none of the call",
    expected: {
      control: { how: "accepted", amounts: [["one", 9], ["two", 2]] },
      adjustment: { how: "accepted", amounts: [["one", 9], ["two", 2]] },
      notAType: { how: "throws", amounts: [["one", 1], ["two", 2]] },
      lowerCase: { how: "throws", amounts: [["one", 1], ["two", 2]] },
    },
    async run(ctx, h) {
      return {
        control: await updateTwo(ctx, h, { activityType: "WITHDRAWAL" }),
        adjustment: await updateTwo(ctx, h, { activityType: "ADJUSTMENT" }),
        notAType: await updateTwo(ctx, h, { activityType: "NOT_A_TYPE" }),
        lowerCase: await updateTwo(ctx, h, { activityType: "deposit" }),
      };
    },
  },
  {
    id: "update-date-stored",
    rule: "an update's new date is stored in UTC: a plain day at midnight, a time as sent, an offset converted",
    expected: {
      plainDay: { errors: 0, daysAgo: 7, time: "00:00" },
      withTime: { errors: 0, daysAgo: 7, time: "15:30" },
      withOffset: { errors: 0, daysAgo: 6, time: "04:30" },
    },
    async run(ctx, h) {
      const a = await h.account();
      const date = h.daysAgo(3);
      await ctx.api.activities.import([cash(a, "DEPOSIT", 1, "one", date)]);
      const [row] = await ctx.api.activities.getAll(a);
      const day = h.daysAgo(7);
      const dateAfter = async (activityDate: string) => {
        const result = await ctx.api.activities.saveMany({
          updates: [{ ...retype(row!, "DEPOSIT", activityDate), comment: "one" }],
        });
        const [stored] = await ctx.api.activities.getAll(a);
        const when = new Date(stored!.date as unknown as string);
        return { errors: result.errors.length, daysAgo: h.ago(when), time: when.toISOString().slice(11, 16) };
      };
      return {
        plainDay: await dateAfter(day),
        withTime: await dateAfter(`${day}T15:30:00Z`),
        withOffset: await dateAfter(`${day}T23:30:00-05:00`),
      };
    },
  },
  {
    id: "import-links-transfer-pair",
    rule: "import links a TRANSFER_OUT and a TRANSFER_IN of the same day and amount sent in one call",
    expected: { sameCall: true, otherAmount: false, separateCalls: false },
    async run(ctx, h) {
      const date = h.daysAgo(10);
      const linked = async (inAmount: number, sameCall: boolean) => {
        const [from, to] = [await h.account(), await h.account()];
        const out = cash(from, "TRANSFER_OUT", 50, "leg out", date);
        const inn = cash(to, "TRANSFER_IN", inAmount, "leg in", date);
        if (sameCall) await ctx.api.activities.import([out, inn]);
        else {
          await ctx.api.activities.import([out]);
          await ctx.api.activities.import([inn]);
        }
        const [stored] = await ctx.api.activities.getAll(from);
        return !!(await ctx.api.activities.getTransferPair(stored!.id));
      };
      return {
        sameCall: await linked(50, true),
        otherAmount: await linked(40, true),
        separateCalls: await linked(50, false),
      };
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
    id: "refused-update-is-isolated",
    rule: "the kit's saveUpdates saves the good updates beside one for an unknown id, however the host refuses it",
    expected: { saved: 2, unsaved: ["no-such-activity"], amounts: [["one", 10], ["two", 20]] },
    async run(ctx, h) {
      const a = await h.account();
      const date = h.daysAgo(3);
      await ctx.api.activities.import([
        cash(a, "DEPOSIT", 1, "one", date),
        cash(a, "DEPOSIT", 2, "two", date),
      ]);
      const rows = await ctx.api.activities.getAll(a);
      const change = (comment: string, amount: number) => ({
        ...retype(rows.find((r) => r.comment === comment)!, "DEPOSIT", date),
        amount,
        comment,
      });
      const result = await saveUpdates(
        (request) => ctx.api.activities.saveMany(request),
        [
          change("one", 10),
          {
            id: "no-such-activity",
            accountId: a,
            activityType: "DEPOSIT",
            activityDate: date,
            amount: 5,
            currency: "GBP",
            comment: "none",
          },
          change("two", 20),
        ]
      );
      return {
        saved: result.saved.size,
        unsaved: result.unsaved.map((u) => u.update.id),
        amounts: (await held(ctx.api, a)).map((r) => [r[2], r[1]]),
      };
    },
  },
  {
    id: "storage-limits",
    rule: "storage refuses a value over 244 KB and a key with a slash; a missing key is null",
    expected: { control: "x", tooBig: "refused", badKey: "refused", missing: null },
    async run(ctx, h) {
      const storage = ctx.api.storage;
      const verdict = async (p: Promise<unknown>) =>
        (await h.refused(p)) === "refused" ? "refused" : "stored";
      // Control: `set` with a small value and a plain key must store it, so a refusal below is about the
      // size and the key, not about a misspelt call or missing arguments.
      await storage.set("contract-small", "x");
      return {
        control: await storage.get("contract-small"),
        tooBig: await verdict(storage.set("contract-big", "x".repeat(300 * 1024))),
        badKey: await verdict(storage.set("a/b", "x")),
        missing: await storage.get("contract-never-set"),
      };
    },
  },
  {
    id: "undeclared-call",
    rule: "a function the manifest does not declare is refused",
    expected: { getAll: "answered", getHoldings: "refused" },
    async run(ctx, h) {
      const a = await h.account();
      // Control: a call the manifest does declare, with the same kind of argument, must be answered. It is
      // another function, so it does not prove that the refusal below is about the permission: a misspelt or
      // renamed `getHoldings` would also look refused on the real host. The type-check catches that.
      await ctx.api.activities.getAll(a);
      const answer = await h.refused(ctx.api.portfolio.getHoldings(a));
      return { getAll: "answered", getHoldings: answer === "refused" ? "refused" : "answered" };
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
      // Touches data shared by all (with corrected-payslip): a host's rules belong to the add-on, not an account.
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
  {
    id: "corrected-payslip",
    rule: "recording a corrected payslip again keeps the salary deposit, linked to the new net-pay transfer",
    expected: {
      first: { stored: 4, replaced: 0, linked: 1 },
      second: { stored: 4, replaced: 1, linked: 1, linkFailed: [], skipped: [] },
      bank: [["TRANSFER_IN", 2470]],
      linkedToPayroll: true,
    },
    async run(ctx, h) {
      // Payslips' recordPayroll, as the add-on's own button calls it. The payroll account it makes is shared
      // by every run on one host, like the spending rules: no other scenario reads it.
      const bank = await h.account();
      const payDate = h.daysAgo(10);
      const original = payslipOf(payDate, 380, 150);
      await ctx.api.activities.import([cash(bank, "DEPOSIT", original.netPay, "Salary", payDate)]);
      const matchOf = async (p: Payslip): Promise<SalaryMatch[]> => {
        const [deposit] = await ctx.api.activities.getAll(bank);
        return [
          {
            payDate: p.payDate,
            status: "matched",
            activity: deposit as unknown as SalaryMatch["activity"],
            candidates: [],
          },
        ];
      };
      const first = await recordPayroll(ctx, [original], await matchOf(original), 5);
      // The correction moves 50 from income tax to NI: other rows, same net pay.
      const corrected = payslipOf(payDate, 330, 200);
      const second = await recordPayroll(ctx, [corrected], await matchOf(corrected), 5);

      const rows = await ctx.api.activities.getAll(bank);
      const pair = rows[0] && (await ctx.api.activities.getTransferPair(rows[0].id));
      return {
        first: { stored: first.stored, replaced: first.replaced, linked: first.linked },
        second: {
          stored: second.stored,
          replaced: second.replaced,
          linked: second.linked,
          linkFailed: second.linkFailed,
          skipped: second.skipped,
        },
        bank: rows.map((r) => [r.activityType, toNumber(r.amount)]),
        linkedToPayroll:
          !!pair && [pair.transferOut, pair.transferIn].some((l) => l.accountId !== bank),
      };
    },
  },
];
