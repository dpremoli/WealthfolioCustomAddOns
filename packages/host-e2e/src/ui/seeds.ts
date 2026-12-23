import type { Frame } from "@playwright/test";
import type { AddonName, Host } from "../host";
import { pageKey, type PageRef } from "./pages";

// Made-up data only. Dates are worked out from now, so a seed never ages: `lastSync` is today (no
// background sync starts, and none would find a network), and no account holds an asset (no price
// lookup fails and puts a host message over the page).

const DAY = 86_400_000;
const now = () => Date.now();
const iso = (msFromNow = 0) => new Date(now() + msFromNow).toISOString();
const day = (msFromNow = 0) => iso(msFromNow).slice(0, 10);

interface NewAccount {
  name: string;
  accountType: "CASH" | "SECURITIES" | "CREDIT_CARD";
  currency?: string;
  provider?: string;
  providerAccountId?: string;
}

async function account(host: Host, a: NewAccount): Promise<string> {
  const made = (await host.api("POST", "/accounts", {
    currency: "GBP",
    isDefault: false,
    isActive: true,
    trackingMode: "TRANSACTIONS",
    ...a,
  })) as { id: string };
  return made.id;
}

/** A key the add-on reads as it is, not as JSON: `setStorage` would put quotes round the text. */
const raw = (host: Host, addonId: string, key: string, value: string) =>
  host.api("PUT", `/addons/storage/${addonId}/${key}`, { value });

const step = (phase: string, message: string, ago: number, current?: number, total?: number) => ({
  phase,
  message,
  ts: iso(-ago),
  status: "done" as const,
  ...(current === undefined ? {} : { current, total }),
});

const LOG = Array.from({ length: 14 }, (_, n) => `Sample log line ${n + 1}: made-up row, nothing to see`);

async function seedTrading212(host: Host) {
  const A = "trading212-addon";
  const invest = await account(host, { name: "Trading 212 (Invest)", accountType: "SECURITIES" });
  const card = await account(host, { name: "Trading 212 (Invest) Card", accountType: "CASH" });
  const isa = await account(host, {
    name: "Trading 212 (Stocks and Shares ISA, joint with a very long name)",
    accountType: "SECURITIES",
  });
  await account(host, {
    name: "Trading 212 Cash ISA",
    accountType: "CASH",
    provider: "trading212-addon",
    providerAccountId: "t212-cash-isa",
  });
  const long = "Trading 212 (Stocks and Shares ISA, joint with a very long name)";
  const connections = [
    { id: "ui-a", name: "Trading 212 (Invest)", keyIdLast4: "A1B2", accountId: invest, kind: "invest", trackingMode: "TRANSACTIONS", cardAccountId: card, card: true },
    { id: "ui-b", name: long, keyIdLast4: "C3D4", accountId: isa, kind: "isa", trackingMode: "TRANSACTIONS" },
  ];
  await host.setStorage(A, "t212_settings", { env: "live", extractCard: true, autoSync: true });
  await host.setStorage(A, "t212_connections", connections);
  await host.setStorage(A, "t212_sync_ui-a", {
    lastSync: iso(),
    importedRefs: [],
    verification: {
      ok: false,
      positions: 12,
      settled: false,
      checkedAt: iso(),
      mismatches: [
        "EUR cash is 1234.56 in Wealthfolio and 1228.87 in Trading 212.",
        "VWRL: 118.5 shares in Wealthfolio, 120 in Trading 212, a difference that is long enough to wrap on a phone.",
      ],
    },
  });
  await host.setStorage(A, "t212_sync_ui-b", { lastSync: iso(-DAY / 2), importedRefs: [], verification: { ok: true, positions: 4, settled: true, checkedAt: iso() } });
  await host.setStorage(A, "t212_last_result_ui-a", {
    connectionId: "ui-a",
    accountId: invest,
    accountName: "Trading 212 (Invest)",
    imported: 128,
    duplicates: 1204,
    unresolved: 2,
    error: "Does not match Trading 212: EUR cash is 1234.56 in Wealthfolio and 1228.87 in Trading 212.",
    log: LOG,
    breakdown: { BUY: 301, SELL: 112, DIVIDEND: 92, INTEREST: 61, DEPOSIT: 14, Card: 120 },
    card: { imported: 120, duplicates: 310 },
    finishedAt: iso(),
    verification: {
      ok: false,
      positions: 12,
      settled: false,
      checkedAt: iso(),
      mismatches: ["EUR cash is 1234.56 in Wealthfolio and 1228.87 in Trading 212."],
    },
  });
  await host.setStorage(A, "t212_last_result_ui-b", {
    connectionId: "ui-b",
    accountId: isa,
    accountName: long,
    imported: 44,
    duplicates: 560,
    unresolved: 0,
    error: "Wealthfolio refused 2 rows: made-up reason, listed in the log.",
    log: LOG,
    breakdown: { BUY: 30, DIVIDEND: 14 },
    finishedAt: iso(),
  });
  await host.setStorage(A, "t212_last_steps", [
    step("export", "Fetching history from Trading 212", 9000, 3, 3),
    step("map", "Matching 214 instruments to symbols", 6000, 214, 214),
    step("import", "Importing 172 activities", 3000, 172, 172),
    step("done", "Checking holdings and cash against Trading 212", 1000),
  ]);
}

async function seedMonzo(host: Host) {
  const A = "monzo-addon";
  const current = await account(host, { name: "Monzo Current Account", accountType: "CASH" });
  await account(host, { name: "Monzo Flex, the credit card with a very long name", accountType: "CREDIT_CARD" });
  await raw(host, A, "monzo_client_id", "oauth2client_0000made-up");
  await raw(host, A, "monzo_redirect_url", "https://localhost/monzo-callback");
  await raw(host, A, "monzo_expires_at", String(now() + 6 * 3_600_000));
  await host.setStorage(A, "monzo_account_mapping", { acc_made_up: current });
  await host.setStorage(A, "monzo_last_run", iso(-2 * DAY));
  await host.setStorage(A, "monzo_last_sync", iso(-2 * DAY));
  await host.setStorage(A, "monzo_auto_sync_error", {
    at: iso(-3_600_000),
    message: "Monzo did not answer (made-up reason that runs long enough to wrap on a phone).",
  });
  await host.setStorage(A, "monzo_last_result", {
    result: {
      imported: 214,
      skipped: 3,
      duplicates: 1456,
      breakdown: { "Eating Out": 63, Groceries: 91, Transport: 38, Shopping: 22 },
      log: LOG,
      finishedAt: iso(-2 * DAY),
      error: "Wealthfolio refused 3 rows (made-up reason); they are kept and retried on the next sync.",
    },
    steps: [
      step("fetch", "Fetching transactions from Monzo", 9000, 3, 3),
      step("import", "Importing 214 transactions", 4000, 214, 214),
      step("done", "Done", 1000),
    ],
  });
}

async function seedRevolut(host: Host) {
  const A = "revolut-addon";
  const gbp = await account(host, { name: "Revolut GBP", accountType: "CASH" });
  // No EUR account: its exchange rate would be looked up, fail offline and put a message over the page.
  const savings = await account(host, { name: "Savings pot, joint with a very long name", accountType: "CASH" });
  await host.setStorage(A, "revolut_accounts", { GBP: gbp });
  await host.setStorage(A, "revolut_savings_account", savings);
}

/** The UK tax year (the calendar year it starts in) and tax month of a date: 6 April starts month 1. */
function taxPeriod(date: string): { taxYear: number; period: number } {
  const y = Number(date.slice(0, 4));
  const m = Number(date.slice(5, 7));
  const d = Number(date.slice(8, 10));
  const taxYear = m < 4 || (m === 4 && d < 6) ? y - 1 : y;
  const started = d >= 6 ? m : m - 1 || 12;
  return { taxYear, period: ((started - 4 + 12) % 12) + 1 };
}

function payslip(payDate: string, warnings: string[]) {
  const ytd = { grossPay: 13_000, taxablePay: 13_000, tax: 1_722.4, eeNic: 760.8 };
  return {
    payDate,
    ...taxPeriod(payDate),
    taxCode: "1257L",
    payments: [
      { description: "Salary", amount: 3500 },
      { description: "USS(CRB) 16 SS", amount: -250 },
    ],
    deductions: [
      { description: "Income Tax", amount: 430.6 },
      { description: "Employee NI", amount: 190.2 },
      { description: "Student Loan Plan 2", amount: 120 },
    ],
    totalPayments: 3250,
    totalDeductions: 740.8,
    netPay: 2509.2,
    thisPeriod: { grossPay: 3250, taxablePay: 3250, tax: 430.6, eeNic: 190.2 },
    toDate: ytd,
    warnings,
    importedAt: iso(),
  };
}

async function seedPayslips(host: Host) {
  const A = "payslips-addon";
  const current = await account(host, { name: "Current account, joint with a very long name", accountType: "CASH" });
  // The 25th of the last four months, none in the future.
  const dates: string[] = [];
  const t = new Date(now());
  let y = t.getUTCFullYear();
  let m = t.getUTCMonth();
  if (t.getUTCDate() < 25) m -= 1;
  for (let n = 0; n < 4; n++, m--) {
    if (m < 0) {
      m += 12;
      y -= 1;
    }
    dates.push(`${y}-${String(m + 1).padStart(2, "0")}-25`);
  }
  dates.reverse();
  const slips = dates.map((d, i) =>
    payslip(d, i === 1 ? ["Net pay differs from its lines by £0.01 (a made-up warning, long enough to wrap)"] : [])
  );
  const years = [...new Set(slips.map((s) => s.taxYear))].sort();
  await host.setStorage(A, "payslips:index", years);
  for (const year of years) {
    await host.setStorage(A, `payslips:${year}`, slips.filter((s) => s.taxYear === year));
  }
  await host.setStorage(A, "uss-statements", [
    { date: day(-400 * DAY), dbPension: 12_345.67, dbLumpSum: 37_037.01, dcPot: 4_321.5, employerContribution: 210 },
    { date: day(-35 * DAY), dbPension: 13_001.1, dbLumpSum: 39_003.3, dcPot: 6_100, employerContribution: 235.5 },
  ]);
  await host.setStorage(A, "settings", { accountIds: [current], windowDays: 4, payroll: { enabled: true } });
}

/** Writes a page's filled state through the host: accounts, and each add-on's own storage keys. */
export async function seed(host: Host, addon: AddonName): Promise<void> {
  switch (addon) {
    case "trading212":
      return seedTrading212(host);
    case "monzo":
      return seedMonzo(host);
    case "revolut":
      return seedRevolut(host);
    case "payslips":
      return seedPayslips(host);
  }
}

/**
 * What a page needs after it is open to show its filled state, for the pages whose data is a file the
 * user chooses: made-up CSV text, and text that shows once the page has read it.
 */
export interface AfterOpen {
  file: { name: string; mimeType: string; text: string };
  marker: string;
}

const stamp = (n: number) => {
  const d = new Date(now() - n * DAY);
  return { iso: d.toISOString().slice(0, 10), uk: `${String(d.getUTCDate()).padStart(2, "0")}/${String(d.getUTCMonth() + 1).padStart(2, "0")}/${d.getUTCFullYear()}` };
};

const REVOLUT_CSV = [
  "Type,Product,Started Date,Completed Date,Description,Amount,Fee,Currency,State,Balance",
  ...Array.from({ length: 6 }, (_, n) => {
    const eur = n % 3 === 0;
    return `Card Payment,Current,${stamp(n + 1).iso} 10:00:00,${stamp(n + 1).iso} 10:00:00,Made-up shop ${n},-${(n + 1) * 3}.50,0.00,${eur ? "EUR" : "GBP"},COMPLETED,${100 - n}.00`;
  }),
].join("\n");

const MONZO_CSV = [
  "Transaction ID,Date,Time,Type,Name,Emoji,Category,Amount,Currency,Local amount,Local currency,Notes and #tags,Address,Receipt,Description,Category split,Money Out,Money In",
  ...Array.from(
    { length: 6 },
    (_, n) =>
      `tx_made_up_${n},${stamp(n + 1).uk},10:00:00,Card payment,Made-up shop ${n},,Groceries,-${(n + 1) * 3}.50,GBP,-${(n + 1) * 3}.50,GBP,,,,Made-up shop ${n},,${(n + 1) * 3}.50,`
  ),
].join("\n");

export const afterOpen: Partial<Record<`${AddonName}:${string}`, AfterOpen>> = {
  "revolut:/import": { file: { name: "statement.csv", mimeType: "text/csv", text: REVOLUT_CSV }, marker: "Map currencies to accounts" },
  "monzo:/import": { file: { name: "current-account.csv", mimeType: "text/csv", text: MONZO_CSV }, marker: "Import Options" },
};

/** Chooses the page's made-up file, if its filled state needs one, and waits for the page to show it. */
export async function fillPage(frame: Frame, page: Pick<PageRef, "addon" | "path">): Promise<void> {
  const step = afterOpen[pageKey(page)];
  if (!step) return;
  await frame.locator('input[type="file"]').setInputFiles({
    name: step.file.name,
    mimeType: step.file.mimeType,
    buffer: Buffer.from(step.file.text),
  });
  try {
    await frame.getByText(step.marker).first().waitFor({ state: "visible", timeout: 10_000 });
  } catch {
    throw new Error(`"${step.marker}" did not appear after choosing a file on ${pageKey(page)}`);
  }
}
