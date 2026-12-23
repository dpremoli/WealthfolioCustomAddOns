import type { Host } from "../host";

// Made-up statements, dated from now so a host that rejects old or future dates does not matter.
// Revolut writes its timestamps as UTC "YYYY-MM-DD H:MM:SS", Monzo as "DD/MM/YYYY" and "HH:MM:SS".

/** A day `n` days back, at the given hour, as UTC parts. */
function dayAt(n: number, hour: number): Date {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - n);
  d.setUTCHours(hour, 15, 30, 0);
  return d;
}

const two = (n: number) => String(n).padStart(2, "0");

export interface StatementRow {
  daysAgo: number;
  hour: number;
  description: string;
  /** Major units, signed. */
  amount: number;
  /** Revolut's own type column. */
  type?: string;
}

/** Revolut's account statement: the columns the add-on reads, balances running from zero. */
export function revolutCsv(currency: string, rows: StatementRow[]): string {
  const lines = ["Type,Product,Started Date,Completed Date,Description,Amount,Fee,Currency,State,Balance"];
  let balance = 0;
  for (const r of rows) {
    balance = Math.round((balance + r.amount) * 100) / 100;
    const d = dayAt(r.daysAgo, r.hour);
    const stamp = `${d.getUTCFullYear()}-${two(d.getUTCMonth() + 1)}-${two(d.getUTCDate())} ${d.getUTCHours()}:${two(d.getUTCMinutes())}:${two(d.getUTCSeconds())}`;
    const type = r.type ?? (r.amount < 0 ? "Card Payment" : "Topup");
    lines.push(
      [type, "Current", stamp, stamp, r.description, r.amount.toFixed(2), "0.00", currency, "COMPLETED", balance.toFixed(2)].join(",")
    );
  }
  return lines.join("\n") + "\n";
}

/** Monzo's export. Every row has its own transaction id, as in a real export, even when two rows read alike. */
export function monzoCsv(rows: (StatementRow & { id: string })[]): string {
  const lines = [
    "Transaction ID,Date,Time,Type,Name,Emoji,Category,Amount,Currency,Local amount,Local currency,Notes and #tags,Address,Receipt,Description,Category split,Money Out,Money In",
  ];
  for (const r of rows) {
    const d = dayAt(r.daysAgo, r.hour);
    const date = `${two(d.getUTCDate())}/${two(d.getUTCMonth() + 1)}/${d.getUTCFullYear()}`;
    const time = `${two(d.getUTCHours())}:${two(d.getUTCMinutes())}:${two(d.getUTCSeconds())}`;
    const out = r.amount < 0 ? Math.abs(r.amount).toFixed(2) : "";
    const inn = r.amount > 0 ? r.amount.toFixed(2) : "";
    lines.push(
      [
        r.id, date, time, r.type ?? "Card payment", r.description, "", r.amount < 0 ? "eating_out" : "income",
        r.amount.toFixed(2), "GBP", r.amount.toFixed(2), "GBP", "", "", "", r.description, "", out, inn,
      ].join(",")
    );
  }
  return lines.join("\n") + "\n";
}

export interface Stored {
  accountId: string;
  accountName: string;
  accountCurrency: string;
  activityType: string;
  amount: number;
  currency: string;
  comment: string | null;
}

/**
 * Every activity the host holds, by `POST /activities/search`. A count on the page would only show what
 * the add-on believes it stored.
 */
export async function storedActivities(host: Host): Promise<Stored[]> {
  const answer = (await host.api("POST", "/activities/search", { page: 0, pageSize: 1000 })) as {
    data: Record<string, unknown>[];
    meta: { totalRowCount: number };
  };
  // A page of 1000 holds a whole made-up statement; a longer list would silently be cut.
  if (answer.meta.totalRowCount > answer.data.length) {
    throw new Error(`the host holds ${answer.meta.totalRowCount} activities but answered ${answer.data.length}`);
  }
  return answer.data.map((a) => ({
    accountId: String(a.accountId),
    accountName: String(a.accountName),
    accountCurrency: String(a.accountCurrency),
    activityType: String(a.activityType),
    amount: Number(a.amount),
    currency: String(a.currency),
    comment: (a.comment as string | null | undefined) ?? null,
  }));
}
