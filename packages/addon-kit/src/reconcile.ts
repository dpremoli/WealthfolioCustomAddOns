import type { ActivityImport } from "@wealthfolio/addon-sdk";
import { fnv1a } from "./money";

/** The subset of an existing activity (`activities.getAll`) needed to reconcile. */
export interface ExistingActivityLike {
  activityType: string;
  date: Date | string;
  amount?: number | string | null;
  quantity?: number | string | null;
  unitPrice?: number | string | null;
  currency?: string | null;
  comment?: string | null;
  assetSymbol?: string | null;
}

function day(date: Date | string | undefined): string {
  if (!date) return "";
  return (date instanceof Date ? date.toISOString() : String(date)).slice(0, 10);
}

function num(v: number | string | null | undefined): string {
  if (v === null || v === undefined || v === "") return "";
  const n = Number(v);
  return Number.isFinite(n) ? String(Math.round(n * 1e6) / 1e6) : "";
}

function text(v: string | null | undefined): string {
  return stripSourceRef(v).split(/\s+/).filter(Boolean).join(" ");
}

// `[ref:<id>]` at the end of a comment: the source system's own id for the row.
const REF_RE = /\s*\[ref:([^\]\s]+)\]\s*$/;

/**
 * Appends the source system's record id (e.g. a Monzo transaction id) to a comment as
 * `[ref:<id>]`. Wealthfolio's import has no field for it, and the comment is the only
 * free text that survives into `activities.getAll`, so this is what lets
 * {@link selectNewActivities} recognise a row whose other details have since changed.
 */
export function withSourceRef(comment: string | null | undefined, ref: string): string {
  const base = stripSourceRef(comment).trim();
  return base ? `${base} [ref:${ref}]` : `[ref:${ref}]`;
}

/** The id stored by {@link withSourceRef}, if any. */
export function sourceRefOf(comment: string | null | undefined): string | undefined {
  return (comment ?? "").match(REF_RE)?.[1];
}

function stripSourceRef(comment: string | null | undefined): string {
  return (comment ?? "").replace(REF_RE, "");
}

/** Cash rows carry `$CASH-…` (or nothing); compare them as "no asset". */
function asset(symbol: string | null | undefined): string {
  return !symbol || symbol.startsWith("$CASH") ? "" : symbol.toUpperCase();
}

/**
 * Content key mirroring the fields Wealthfolio hashes into an activity's
 * idempotency key: day, type, asset, quantity, unit price, amount, currency and
 * the (whitespace-normalised) comment, without any `[ref:…]` tag.
 *
 * Cash rows (no asset) compare on amount only, since Wealthfolio may store a
 * placeholder quantity/price for them. Asset rows (trades, dividends) compare on
 * quantity and unit price but not amount: importers usually omit it and Wealthfolio
 * stores the derived final cash, so including it would make every re-import look new.
 */
export function contentKey(a: ExistingActivityLike | ActivityImport): string {
  const symbol = asset("assetSymbol" in a ? a.assetSymbol : (a as ActivityImport).symbol);
  const isCash = symbol === "";
  return [
    day(a.date ?? undefined),
    a.activityType,
    symbol,
    isCash ? "" : num(a.quantity),
    isCash ? "" : num(a.unitPrice),
    isCash || !num(a.quantity) ? num(a.amount) : "",
    (a.currency ?? "").toUpperCase(),
    text(a.comment),
  ].join("|");
}

/**
 * Picks the activities not already in the account and marks them `forceImport`.
 *
 * Wealthfolio drops an imported row whose content (see {@link contentKey}) matches
 * an existing activity *or another row in the same batch*, so two genuinely
 * separate transactions — two identical coffees on one day — collapse into one and
 * real money disappears. Forcing every row bypasses that, so idempotency is handled
 * here instead:
 *
 * - A row tagged with {@link withSourceRef} is skipped when an existing row carries the
 *   same ref, whatever else changed (notes, category labels, merchant details).
 * - Otherwise it is matched by **count** per content key: if the account already holds
 *   N rows for a key, the first N desired rows for that key are skipped and the rest
 *   kept. Tagged rows only count against untagged existing ones here (rows imported
 *   before refs were added); a tagged existing row is only ever matched by its ref.
 *
 * Re-importing the same data therefore adds nothing, an overlapping import adds only
 * the surplus, and genuine repeats all land.
 */
export function selectNewActivities(
  desired: ActivityImport[],
  existing: ExistingActivityLike[],
): ActivityImport[] {
  const refs = new Set<string>();
  const have = new Map<string, number>();
  const haveUntagged = new Map<string, number>();
  for (const e of existing) {
    const k = contentKey(e);
    have.set(k, (have.get(k) ?? 0) + 1);
    const ref = sourceRefOf(e.comment);
    if (ref) refs.add(ref);
    else haveUntagged.set(k, (haveUntagged.get(k) ?? 0) + 1);
  }
  const seen = new Map<string, number>();
  const out: ActivityImport[] = [];
  for (const a of desired) {
    const ref = sourceRefOf(a.comment);
    if (ref) {
      if (refs.has(ref)) continue;
      refs.add(ref); // the same record twice in one batch lands once
    }
    const k = contentKey(a);
    const idx = seen.get(k) ?? 0;
    seen.set(k, idx + 1);
    if (idx >= ((ref ? haveUntagged : have).get(k) ?? 0)) out.push({ ...a, forceImport: true });
  }
  return out;
}

/**
 * What an add-on has imported: source record id (e.g. a Monzo transaction id) →
 * `"<accountId>:<content hash>"` of the row it became. Kept in add-on storage, so the id
 * never has to appear in the activity itself.
 */
export type ImportLedger = Record<string, string>;

const ledgerValue = (accountId: string, a: ExistingActivityLike | ActivityImport) =>
  `${accountId}:${fnv1a(contentKey(a))}`;

export interface LedgerReconcileResult<E extends ExistingActivityLike = ExistingActivityLike> {
  /** Rows to import, marked `forceImport`. */
  toImport: ActivityImport[];
  /** Rows already in the account (by id, or matched to an older row by content). */
  present: ActivityImport[];
  /**
   * Present rows whose account row no longer matches what the source says now (e.g. a
   * better payee name, new notes, a settled amount). Rewrite `row` from `activity`, then
   * record `ledger[activity.id] = ledgerEntry(accountId, activity)`.
   */
  stale: { row: E; activity: ActivityImport }[];
  /** The ledger with every desired row recorded; persist it once the import succeeded. */
  ledger: ImportLedger;
}

/** The ledger value for `activity` in `accountId`. */
export function ledgerEntry(accountId: string, activity: ExistingActivityLike | ActivityImport): string {
  return ledgerValue(accountId, activity);
}

/** The account a ledger value (from {@link ledgerEntry}) records the row as imported into. */
export function ledgerAccountId(entry: string): string {
  return entry.slice(0, entry.lastIndexOf(":"));
}

/**
 * The account rows that `ids` became, found through the ledger (id → content hash of the row
 * as imported). An id the ledger holds for another account, or whose row has since been
 * edited or deleted, is left out. Rows with identical content go to different ids (in ledger
 * order), so two identical imports are never resolved to the same row.
 */
export function locateLedgerRows<E extends ExistingActivityLike>(
  existing: E[],
  ledger: ImportLedger,
  accountId: string,
  ids: string[],
): Map<string, E> {
  const pool = new Map<string, E[]>();
  for (const e of existing) {
    const v = ledgerValue(accountId, e);
    pool.set(v, [...(pool.get(v) ?? []), e]);
  }
  // Every id the ledger holds for this account claims its row, not only the ones asked for:
  // otherwise an id could be handed the row of an earlier, identical one.
  const wanted = new Set(ids);
  const found = new Map<string, E>();
  for (const [id, v] of Object.entries(ledger)) {
    if (!v.startsWith(`${accountId}:`)) continue;
    const row = pool.get(v)?.shift();
    if (row && wanted.has(id)) found.set(id, row);
  }
  return found;
}

/**
 * Takes out of `toImport` the rows that an account row made by hand already stands for.
 *
 * A move the user entered themselves (a transfer pair made in Wealthfolio, say) is not in the
 * import ledger and its comment differs, so reconciling by id or content would import the same
 * move again. A row in `toImport` is dropped when an existing row the ledger does not account
 * for has an `equivalents[type]` type (a `DEPOSIT` is the same move as a `TRANSFER_IN`), the same
 * currency and amount, and a date within `windowMs` (a day by default); each such row is used
 * once, nearest date first. `eligible` limits which incoming rows may do this. The ledger from
 * {@link reconcileWithLedger} already records the dropped ids, so they count as imported from
 * then on, and the hand-made row itself is never rewritten. `adoptedRows` are the account rows that
 * stood for `adopted`, in the same order.
 */
export function adoptUntrackedRows<E extends ExistingActivityLike>(
  toImport: ActivityImport[],
  existing: E[],
  ledger: ImportLedger,
  accountId: string,
  opts: {
    equivalents: Record<string, string[]>;
    eligible?: (a: ActivityImport) => boolean;
    windowMs?: number;
  },
): { toImport: ActivityImport[]; adopted: ActivityImport[]; adoptedRows: E[] } {
  const windowMs = opts.windowMs ?? 24 * 60 * 60 * 1000;
  const incoming = new Set(toImport.map((a) => a.id));
  const tracked = new Map<string, number>();
  for (const [id, v] of Object.entries(ledger)) {
    if (incoming.has(id) || !v.startsWith(`${accountId}:`)) continue;
    tracked.set(v, (tracked.get(v) ?? 0) + 1);
  }
  // A row an add-on converted in place (a WITHDRAWAL made a TRANSFER_OUT, say, keeping its amount,
  // date and comment) no longer matches the hash the ledger holds for it, but it is not a
  // hand-made row: it still matches when put back to the type it was imported as.
  const original: Record<string, string> = {};
  for (const [type, equivalent] of Object.entries(opts.equivalents)) {
    for (const e of equivalent) original[e] = type;
  }
  const claim = (v: string) => {
    const n = tracked.get(v) ?? 0;
    if (n === 0) return false;
    tracked.set(v, n - 1);
    return true;
  };
  const free = existing.filter((e) => {
    if (claim(ledgerValue(accountId, e))) return false;
    const was = original[e.activityType];
    return !(was && claim(ledgerValue(accountId, { ...e, activityType: was })));
  });

  const time = (d: Date | string | undefined | null) => new Date(d ?? 0).getTime();
  const keep: ActivityImport[] = [];
  const adopted: ActivityImport[] = [];
  const adoptedRows: E[] = [];
  for (const a of toImport) {
    const types = opts.equivalents[String(a.activityType)] ?? [];
    let best = -1;
    if (a.id && types.length > 0 && (opts.eligible?.(a) ?? true)) {
      let bestGap = Infinity;
      free.forEach((e, i) => {
        const gap = Math.abs(time(e.date) - time(a.date));
        if (
          types.includes(e.activityType) &&
          (e.currency ?? "").toUpperCase() === (a.currency ?? "").toUpperCase() &&
          Math.abs(Number(e.amount) - Number(a.amount)) < 0.005 &&
          gap <= windowMs &&
          gap < bestGap
        ) {
          best = i;
          bestGap = gap;
        }
      });
    }
    if (best >= 0) {
      adoptedRows.push(...free.splice(best, 1));
      adopted.push(a);
    } else keep.push(a);
  }
  return { toImport: keep, adopted, adoptedRows };
}

/**
 * {@link selectNewActivities} for rows that carry a stable source id (`ActivityImport.id`).
 *
 * - A row whose id is in the ledger for this account (or in a legacy `[ref:…]` comment tag)
 *   is already imported, whatever its comment says now; if its account row differs from what the
 *   source says now, it is reported as `stale`.
 * - Existing rows the ledger accounts for are taken out of content matching, so a genuinely
 *   new transaction identical to one imported earlier the same day (a second coffee) is not
 *   mistaken for it.
 * - Everything else is matched by content and count against the remaining rows: those
 *   imported before the ledger existed. `legacy` can supply the same row as an older version
 *   of the add-on would have written it, so a changed comment format still matches (and the
 *   old row is reported as `stale`).
 * - An id the ledger holds with an old hash and no row, whose source row has changed, takes an unclaimed
 *   row equal to what the source says now and records the new hash (a rewrite stored but not recorded).
 */
export function reconcileWithLedger<E extends ExistingActivityLike>(
  desired: ActivityImport[],
  existing: E[],
  ledger: ImportLedger,
  accountId: string,
  opts: { legacy?: (a: ActivityImport) => ActivityImport | undefined } = {},
): LedgerReconcileResult<E> {
  const next: ImportLedger = { ...ledger };
  // An id counts as imported only into the account it went to: if that account was deleted
  // and recreated (or the row was imported elsewhere), it has to be imported again here.
  const here = (id: string) => next[id]?.startsWith(`${accountId}:`) ?? false;
  for (const e of existing) {
    const ref = sourceRefOf(e.comment);
    if (ref && !here(ref)) next[ref] = ledgerValue(accountId, e);
  }

  // Existing rows by ledger value; ledger entries for this account claim theirs first.
  const pool = new Map<string, E[]>();
  for (const e of existing) {
    const v = ledgerValue(accountId, e);
    pool.set(v, [...(pool.get(v) ?? []), e]);
  }
  const take = (v: string): E | undefined => pool.get(v)?.shift();
  const claimed = new Map<string, E>();
  for (const [id, v] of Object.entries(next)) {
    const row = take(v);
    if (row) claimed.set(id, row);
  }

  const toImport: ActivityImport[] = [];
  const present: ActivityImport[] = [];
  const stale: { row: E; activity: ActivityImport }[] = [];
  const timesInDesired = new Map<string, number>();
  for (const a of desired) if (a.id) timesInDesired.set(a.id, (timesInDesired.get(a.id) ?? 0) + 1);
  // Ids the ledger records with an old hash and no row: see the second pass below.
  const unrecorded: ActivityImport[] = [];
  for (const a of desired) {
    const v = ledgerValue(accountId, a);
    if (a.id && here(a.id)) {
      present.push(a);
      const row = claimed.get(a.id);
      if (row && next[a.id] !== v) stale.push({ row, activity: a });
      else if (!row && next[a.id] !== v && timesInDesired.get(a.id) === 1) unrecorded.push(a);
      claimed.delete(a.id);
      continue;
    }
    const exact = take(v);
    if (exact) {
      present.push(a);
      if (a.id) next[a.id] = v;
      continue;
    }
    const old = opts.legacy?.(a);
    const oldValue = old ? ledgerValue(accountId, old) : undefined;
    const legacyRow = oldValue && oldValue !== v ? take(oldValue) : undefined;
    if (legacyRow) {
      present.push(a);
      stale.push({ row: legacyRow, activity: a });
      if (a.id) next[a.id] = oldValue!;
      continue;
    }
    toImport.push({ ...a, forceImport: true });
    if (a.id) next[a.id] = v;
  }
  // A rewrite the host stored but nobody recorded (the tab closed, or the call stored its rows and then
  // threw) leaves the ledger with the old hash and the account with the new row, which no later change
  // matches either. Now that every other row has found its match, a row left in the pool that equals what
  // the source says now is that rewrite: record it. Only for an id that appears once (a second
  // appearance's rewrite may still be pending), and only when the hash differs (otherwise a row the user
  // deleted on purpose would claim any identical row).
  for (const a of unrecorded) {
    if (take(ledgerValue(accountId, a))) next[a.id!] = ledgerValue(accountId, a);
  }
  return { toImport, present, stale, ledger: next };
}
