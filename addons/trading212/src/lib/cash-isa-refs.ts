import type { Account, ActivityImport, AddonContext } from "@wealthfolio/addon-sdk";
import {
  MOVE_MATCH_WINDOW_MS,
  cashSymbol,
  convertAndLinkMoves,
  escapeRegex,
  importStoredRows,
  isMoneyIn,
  isMoneyOut,
  isMoveMatch,
  isTrading212Payee,
  jsonStore,
  matchNearest,
  moveUpdate,
  trading212Refs,
  type MoveRow,
} from "@wf-addons/kit";
import { PROVIDER } from "../constants";
import { CARD_FUNDING_COMMENT } from "./card-funding";

/**
 * Bank moves to and from the Cash ISA, recognised by the Cash ISA's own bank reference.
 *
 * The Cash ISA has no API: its rows only arrive with a CSV export. Until then a bank payment to it
 * has no other half, and Wealthfolio counts it as spending. A bank transfer to the Cash ISA quotes
 * its Trading 212 reference ("… | Ref: 12345678" in Monzo), so once the user has told the add-on
 * that reference, the add-on writes the Cash ISA's side straight away and links the two.
 *
 * That side is an assumption: Trading 212 may put only part of a payment into the Cash ISA. So the
 * export always wins. When it has the same amount, `importCashIsa` takes the row written here for
 * the export's own; when it shows something else, the row written here is removed, the bank row is
 * put back as it was, and the payment is reported ({@link UnmatchedMove}) for the user to look at.
 *
 * The money can also land in Invest or the Stocks ISA instead (the yearly ISA limit is used up, say).
 * Then that account holds an unlinked row of the same amount ("arrival"), and the payment is linked to
 * it: no Cash ISA row is written, and one written earlier is removed again.
 */

/** {@link WrittenSide}[], newest last. */
const SIDES_KEY = "t212_cash_isa_bankref_sides";
/** {@link UnmatchedMove}[]: what the last run could not match, for the settings page. */
const UNMATCHED_KEY = "t212_cash_isa_bankref_unmatched";
/** One storage value is capped at ~244 KB; an entry takes about 165 bytes. */
const SIDES_CAP = 1000;
const UNMATCHED_CAP = 50;
/** Shortest and longest reference accepted (Trading 212 references are 8 digits). */
const MIN_REF = 5;
const MAX_REF = 20;

const COMMENT_IN = "Bank transfer in, added from the bank's side (Cash ISA reference)";
const COMMENT_OUT = "Bank transfer out, added from the bank's side (Cash ISA reference)";

/** A Cash ISA row this add-on wrote for a bank move. */
interface WrittenSide {
  /** The bank row it was written for. Never gets a second one, whatever happened to the first. */
  bank: string;
  /** The Cash ISA row; absent once it was removed again. */
  row?: string;
  /** The Cash ISA export has this move too, so the row is no longer an assumption. */
  confirmed?: boolean;
  /** The export row (its id in the import ledger) that confirmed it; absent for sides confirmed before 2.8.6. */
  exportId?: string;
}

/** A bank move quoting the reference for which the Cash ISA export shows no equal amount. */
export interface UnmatchedMove {
  id: string;
  date: string;
  amount: number;
  currency: string;
  /** Money that left the bank for the Cash ISA, or came back from it. */
  direction: "to" | "from";
}

export interface ParsedRefs {
  refs: string[];
  /** Pieces of the input that are not a reference (not digits, or too short or long). */
  invalid: string[];
}

/** Splits what the user typed (commas, spaces or new lines between references) and checks it. */
export function parseRefs(input: string): ParsedRefs {
  const refs: string[] = [];
  const invalid: string[] = [];
  for (const piece of input.split(/[\s,;]+/).filter(Boolean)) {
    if (/^\d+$/.test(piece) && piece.length >= MIN_REF && piece.length <= MAX_REF) {
      if (!refs.includes(piece)) refs.push(piece);
    } else invalid.push(piece);
  }
  return { refs, invalid };
}

/** Whether `text` quotes one of `refs` as a whole number (not inside a longer one). */
export function quotesRef(text: string | null | undefined, refs: string[]): boolean {
  const t = text ?? "";
  return refs.some((r) => new RegExp(`(^|\\D)${escapeRegex(r)}(\\D|$)`).test(t));
}

export interface BankRefOutcome {
  /** Cash ISA rows written for bank moves that had none. */
  created: number;
  /** Pairs linked as transfers in this run. */
  linked: number;
  /** Cash ISA rows written earlier and removed now, because the export shows something else. */
  removed: number;
  /** Bank moves linked with an Invest or Stocks ISA row, because the money landed there instead (counted once, when linked). */
  diverted: number;
  /** Cash ISA rows left behind (their bank transfer got linked to another account without this run) and deleted now. */
  cleaned: number;
  /** Bank moves the export covers without showing that amount. */
  unmatched: UnmatchedMove[];
  failed: string[];
}

const none = (): BankRefOutcome => ({ created: 0, linked: 0, removed: 0, diverted: 0, cleaned: 0, unmatched: [], failed: [] });

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** "£250.00 on 3 Feb 2026", for a message. */
export function describeMove(m: UnmatchedMove): string {
  const amount = new Intl.NumberFormat("en-GB", { style: "currency", currency: m.currency }).format(m.amount);
  const date = new Date(m.date).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
  return `${amount} on ${date}`;
}

/** One line for a {@link BankRefOutcome}, or null when nothing happened. */
export function bankRefNote(o: BankRefOutcome): string | null {
  const parts: string[] = [];
  if (o.created > 0) {
    parts.push(`Cash ISA: added ${plural(o.created, "bank transfer")} by its bank reference (${o.linked} linked).`);
  }
  if (o.diverted > 0) {
    parts.push(
      `Cash ISA: linked ${plural(o.diverted, "bank transfer")} to a match in Invest or the Stocks ISA instead, ` +
        `and removed any Cash ISA row added for ${o.diverted === 1 ? "it" : "them"} earlier.`,
    );
  }
  if (o.cleaned > 0) {
    parts.push(
      `Cash ISA: removed ${plural(o.cleaned, "leftover row")}, because ${o.cleaned === 1 ? "its bank transfer is" : "their bank transfers are"} linked to another account.`,
    );
  }
  if (o.removed > 0) {
    parts.push(`Cash ISA: removed ${plural(o.removed, "row")} added from the bank's side, because the export shows a different amount.`);
  }
  if (o.unmatched.length > 0) {
    parts.push(
      `${plural(o.unmatched.length, "bank transfer")} to or from the Cash ISA not found in its export: ` +
        `${o.unmatched.slice(0, 5).map(describeMove).join(", ")}${o.unmatched.length > 5 ? ", …" : ""}.`,
    );
  }
  if (o.failed.length > 0) parts.push(`Cash ISA: ${plural(o.failed.length, "bank transfer")} could not be updated: ${o.failed[0]}`);
  return parts.length > 0 ? parts.join(" ") : null;
}

/** The moves the last run could not match (see {@link UnmatchedMove}). */
export function getUnmatchedMoves(ctx: AddonContext): Promise<UnmatchedMove[]> {
  return jsonStore(ctx.api.storage).get<UnmatchedMove[]>(UNMATCHED_KEY, []);
}

/**
 * The Cash ISA rows an earlier import already confirmed as the export's own, which must not be adopted
 * again: those whose export row the `ledger` holds (an import that failed before saving the ledger
 * leaves the row confirmed but its deposit unknown, so the same export must adopt it once more), and
 * those confirmed before 2.8.6, which carry no export id and were recorded in the ledger as always.
 */
export async function confirmedSideRows(ctx: AddonContext, ledger: Record<string, string>): Promise<Set<string>> {
  const sides = await jsonStore(ctx.api.storage).get<WrittenSide[]>(SIDES_KEY, []);
  return new Set(sides.filter((s) => s.row && s.confirmed && (!s.exportId || ledger[s.exportId] !== undefined)).map((s) => s.row!));
}

/**
 * The bank rows the Cash ISA step looks at: quoting one of `refs`, in the Cash ISA's currency, in an
 * active cash or card account of the user's. The sync of an investing account leaves out exactly these.
 */
export function cashIsaBankRows(accounts: Account[], isa: Account, refs: string[]): (r: MoveRow) => boolean {
  const banks = new Set(accounts.filter((a) => isBankAccount(a, isa.id)).map((a) => a.id));
  const currency = (isa.currency ?? "").toUpperCase();
  return (r) =>
    refs.length > 0 &&
    !!r.accountId &&
    banks.has(r.accountId) &&
    quotesRef(r.comment, refs) &&
    (r.currency ?? "").toUpperCase() === currency;
}

/** Notes that the export has these Cash ISA rows too. Call it with the rows an import adopted and the export row (id) each stood for. */
export async function confirmWrittenSides(ctx: AddonContext, adopted: { row: string; exportId?: string }[]): Promise<void> {
  const store = jsonStore(ctx.api.storage);
  const sides = await store.get<WrittenSide[]>(SIDES_KEY, []);
  const by = new Map(adopted.map((a) => [a.row, a.exportId]));
  const stale = (s: WrittenSide) => s.row && by.has(s.row) && (!s.confirmed || (by.get(s.row) && s.exportId !== by.get(s.row)));
  if (!sides.some(stale)) return;
  await store.set(
    SIDES_KEY,
    sides.map((s) => (stale(s) ? { ...s, confirmed: true, ...(by.get(s.row!) ? { exportId: by.get(s.row!) } : {}) } : s)),
  );
}

/**
 * Brings the Cash ISA in step with the bank moves that quote one of `refs`:
 *
 * 1. a payment that an unlinked row of the same amount in Invest or the Stocks ISA explains is linked
 *    to that row instead, and a side written for it earlier is removed (see {@link findArrivals});
 * 2. a side written earlier that the export has since contradicted is removed again;
 * 3. a bank move with no Cash ISA side gets one, linked as a transfer, unless the export already
 *    covers it and shows something else (then it is reported in `unmatched`).
 *
 * Bank moves that are linked, that an unlinked Cash ISA row of the same amount can still match
 * (the CSV got there first), or in another currency are left alone. Safe to repeat; never throws.
 * Call it under the sync lock (`lib/sync-lock`), with the guarded ctx.
 */
export async function syncBankSides(ctx: AddonContext, isaAccountId: string, refs: string[]): Promise<BankRefOutcome> {
  const out = none();
  try {
    const store = jsonStore(ctx.api.storage);
    const sides = await store.get<WrittenSide[]>(SIDES_KEY, []);
    if (refs.length === 0 && !sides.some((s) => s.row && !s.confirmed)) {
      await saveUnmatched(ctx, []);
      return out;
    }
    const accounts = await ctx.api.accounts.getAll();
    const isa = accounts.find((a) => a.id === isaAccountId);
    if (!isa) return out;
    const banks = accounts.filter((a) => isBankAccount(a, isaAccountId));
    const currency = (isa.currency ?? "").toUpperCase();
    const bankRows = (await Promise.all(banks.map((b) => moveRows(ctx, b.id)))).flat();
    const quotes = cashIsaBankRows(accounts, isa, refs);

    const open: MoveRow[] = [];
    for (const r of bankRows.filter(quotes)) {
      if ((await linkState(ctx, r.id)) === "unlinked") open.push(r); // linked, or unknown: leave it alone
    }
    const assumed = await assessSides(ctx, isaAccountId, bankRows, sides, out);
    if (assumed.length === 0 && open.length === 0) {
      await saveUnmatched(ctx, []);
      return out;
    }
    const evidence = await readExport(ctx, isaAccountId, sides);

    // Payments an arrival in another Trading 212 account may explain: the export has no row of its own for them.
    const sideBanks = new Set(assumed.map((a) => a.bank.id));
    const csvHas = (r: MoveRow) => evidence.unlinked.some((i) => isMoveMatch(r, i));
    const payments = [
      ...assumed.filter((a) => a.state !== "orphan" && !csvHas(a.bank)).map((a) => a.bank),
      ...open.filter((r) => !sideBanks.has(r.id) && !csvHas(r)),
    ];
    const arrivals = payments.length > 0 ? await findArrivals(ctx, accounts, bankRows, refs, payments, evidence) : [];
    const matched = matchArrivals(payments, arrivals);
    const { tied } = matched;
    // An uncontradicted side is taken away only once the payment's bank account has rows from after the
    // arrival: until then the arrival may be the deposit of a payment that bank has not synced yet.
    const rowsOf = new Map<string, Promise<MoveRow[]>>();
    const pairs: typeof matched.pairs = [];
    for (const p of matched.pairs) {
      const side = assumed.find((a) => a.bank.id === p.key.id);
      if (side && !evidence.contradicts(side.bank)) {
        const id = side.bank.accountId ?? "";
        if (!rowsOf.has(id)) rowsOf.set(id, ctx.api.activities.getAll(id) as unknown as Promise<MoveRow[]>);
        if (!caughtUp(await rowsOf.get(id)!, side.bank, p.match)) continue;
      }
      pairs.push(p);
    }
    const arrivalOf = new Map(pairs.map((p) => [p.key.id, p.match]));

    const removal = await removeSides(ctx, assumed, arrivalOf, evidence, out);
    if (removal.changed) await store.set(SIDES_KEY, sides);
    let cleaned = false;
    // One pair at a time, so the kit's nearest-date matching has exactly one choice.
    const linked = new Set<string>();
    const unlinkable = new Set(tied.map((r) => r.id));
    for (const { key, match } of pairs) {
      const bank = removal.restored.get(key.id) ?? key;
      const res = await convertAndLinkMoves(ctx, [match], [bank]);
      if (res.linked > 0) linked.add(key.id);
      else unlinkable.add(key.id);
      out.diverted += res.linked;
      out.failed.push(...res.failed);
    }
    // A removal that stopped after the unlink left our row behind; the bank row is linked with the arrival now.
    for (const { found, error } of removal.stuck) {
      const { side, row } = found;
      if (!linked.has(side.bank)) continue;
      try {
        await deleteAlone(ctx, row);
        delete side.row;
        cleaned = true; // our own link was counted in `diverted`; the first error no longer applies
        const at = out.failed.indexOf(error);
        if (at >= 0) out.failed.splice(at, 1);
      } catch (err) {
        out.failed.push(`${side.bank}: ${(err as Error).message}`);
      }
    }
    if (cleaned) await store.set(SIDES_KEY, sides);

    const stillOpen = new Map<string, MoveRow>();
    for (const r of [...open, ...removal.restored.values()]) if (quotes(r) && !linked.has(r.id)) stillOpen.set(r.id, r);
    if (stillOpen.size === 0) {
      await saveUnmatched(ctx, []);
      return out;
    }
    const seen = new Set(sides.map((s) => s.bank));
    const wanted: MoveRow[] = [];
    for (const r of stillOpen.values()) {
      if (csvHas(r)) continue; // the matching step can pair these
      if (evidence.contradicts(r)) {
        out.unmatched.push({
          id: r.id,
          date: new Date(r.date ?? 0).toISOString(),
          amount: Number(r.amount),
          currency,
          direction: isMoneyOut(r) ? "to" : "from",
        });
      } else if (!seen.has(r.id) && !unlinkable.has(r.id)) wanted.push(r);
    }
    if (wanted.length > 0) await writeSides(ctx, isaAccountId, currency, wanted, sides, out);
    await saveUnmatched(ctx, out.unmatched);
  } catch (err) {
    out.failed.push((err as Error).message);
  }
  return out;
}

/**
 * What `syncBankSides` would look at, as one string, read with plain reads (no lock needed): the
 * bank rows quoting a reference (and those a written side belongs to), the Cash ISA's rows, the
 * Invest and Stocks ISA rows that one of the bank rows without a confirmed side could match, what
 * is stored about written sides and unmatched moves, and the settings used. `idle` is true when
 * the look has certainly nothing to do: no bank row quotes a reference, no written side awaits
 * the export, and nothing is listed as unmatched.
 */
export async function bankLookSignature(
  ctx: AddonContext,
  isaAccountId: string,
  refs: string[],
): Promise<{ signature: string; idle: boolean }> {
  const store = jsonStore(ctx.api.storage);
  const sides = await store.get<WrittenSide[]>(SIDES_KEY, []);
  const unmatched = await store.get<UnmatchedMove[]>(UNMATCHED_KEY, []);
  const accounts = await ctx.api.accounts.getAll();
  const isa = accounts.find((a) => a.id === isaAccountId);
  const banks = accounts.filter((a) => isBankAccount(a, isaAccountId));
  const sideBanks = new Set(sides.map((s) => s.bank));
  const pick = (r: MoveRow) => [r.id, r.activityType, r.date, r.amount, r.currency, r.comment];
  const bankRows = (await Promise.all(banks.map((b) => moveRows(ctx, b.id)))).flat();
  const relevant = bankRows.filter((r) => quotesRef(r.comment, refs) || sideBanks.has(r.id));
  // What a new arrival in Invest or the Stocks ISA could still change: the payments with no confirmed side.
  const confirmed = new Set(sides.filter((s) => s.confirmed).map((s) => s.bank));
  const unconfirmed = new Set(sides.filter((s) => s.row && !s.confirmed).map((s) => s.bank));
  const watch = relevant.filter((r) => !confirmed.has(r.id) && (quotesRef(r.comment, refs) || unconfirmed.has(r.id)));
  const investing =
    watch.length > 0 ? (await Promise.all(accounts.filter(isInvesting).map((a) => moveRows(ctx, a.id)))).flat() : [];
  const arrivals = investing.filter((a) => watch.some((w) => isMoveMatch(w, a)));
  const t212 = trading212Refs(accounts);
  // Whether the bank has caught up with each arrival (see `caughtUp`): only that, so an unrelated new bank row changes nothing.
  const bankAll = new Map<string, MoveRow[]>();
  const arrivalRows: unknown[][] = [];
  for (const a of arrivals) {
    let caught = false;
    for (const w of watch.filter((w) => isMoveMatch(w, a))) {
      const id = w.accountId ?? "";
      if (!bankAll.has(id)) bankAll.set(id, (await ctx.api.activities.getAll(id)) as unknown as MoveRow[]);
      caught ||= caughtUp(bankAll.get(id)!, w, a);
    }
    // And the rows that could explain it instead (see `findArrivals`): a new one takes the arrival off limits.
    const explainers = [
      ...bankRows.filter((b) => !quotesRef(b.comment, refs) && isTrading212Payee(b.comment, t212) && isMoveMatch(b, a)),
      ...investing.filter((r) => r.accountId !== a.accountId && isMoveMatch(a, r)),
    ].map((r) => r.id);
    arrivalRows.push([...pick(a), caught, explainers.sort()]);
  }
  const isaRows = (await ctx.api.activities.getAll(isaAccountId)) as unknown as MoveRow[];
  const byId = (a: unknown[], b: unknown[]) => String(a[0]).localeCompare(String(b[0]));
  const signature = JSON.stringify({
    isa: [isaAccountId, isa?.currency ?? null],
    refs,
    sides,
    unmatched,
    bank: relevant.map(pick).sort(byId),
    rows: isaRows.map(pick).sort(byId),
    arrivals: arrivalRows.sort(byId),
  });
  const idle =
    relevant.length === 0 && !sides.some((s) => s.row && !s.confirmed) && unmatched.length === 0;
  return { signature, idle };
}

/** What the Cash ISA's own rows (those this add-on did not write as an assumption) say. */
async function readExport(ctx: AddonContext, isaAccountId: string, sides: WrittenSide[]) {
  const assumed = new Set(sides.filter((s) => s.row && !s.confirmed).map((s) => s.row));
  const own = ((await ctx.api.activities.getAll(isaAccountId)) as unknown as MoveRow[]).filter((r) => !assumed.has(r.id));
  const coveredTo = own.reduce((latest, r) => Math.max(latest, time(r)), -Infinity);
  const unlinked: MoveRow[] = [];
  for (const r of own) {
    if (!MOVE_TYPES.has(r.activityType)) continue;
    if ((await linkState(ctx, r.id)) !== "linked") unlinked.push(r);
  }
  return {
    unlinked,
    /**
     * Whether the export rules out that `bank`'s whole amount went to (or came from) the Cash ISA:
     * it shows an unexplained move the same way around that time, or it runs past the time the
     * money could still have been on its way.
     */
    contradicts: (bank: MoveRow) =>
      time(bank) + MOVE_MATCH_WINDOW_MS < coveredTo ||
      unlinked.some(
        (i) =>
          (isMoneyOut(bank) ? isMoneyIn(i) : isMoneyOut(i)) && Math.abs(time(i) - time(bank)) <= MOVE_MATCH_WINDOW_MS,
      ),
  };
}

/** An assumed side, with the state of its links: both rows linked to each other, neither linked, or orphaned. */
interface AssumedSide {
  side: WrittenSide;
  row: MoveRow;
  bank: MoveRow;
  /**
   * `pair`: our row and the bank row are linked to each other. `free`: neither is linked (an earlier removal
   * stopped half-way). `orphan`: our row is unlinked while the bank row is linked with a row outside the Cash ISA.
   */
  state: "pair" | "free" | "orphan";
}

/**
 * The sides written earlier and still waiting for the export, that this add-on may still act on: the
 * Cash ISA row exists and still carries our comment (else it is the user's now), and it is not linked
 * with anything else by hand. A link that cannot be read leaves the side alone.
 */
async function assessSides(
  ctx: AddonContext,
  isaAccountId: string,
  bankRows: MoveRow[],
  sides: WrittenSide[],
  out: BankRefOutcome,
): Promise<AssumedSide[]> {
  const open = sides.filter((s) => s.row && !s.confirmed);
  if (open.length === 0) return [];
  const isaRows = new Map((await moveRows(ctx, isaAccountId)).map((r) => [r.id, r]));
  const found: AssumedSide[] = [];
  for (const side of open) {
    const row = isaRows.get(side.row!);
    const bank = bankRows.find((r) => r.id === side.bank);
    if (!row || !bank || (row.comment !== COMMENT_IN && row.comment !== COMMENT_OUT)) continue;
    try {
      const pair = await ctx.api.activities.getTransferPair(row.id);
      if (pair) {
        const ids = [pair.transferOut?.id, pair.transferIn?.id];
        if (ids.includes(row.id) && ids.includes(bank.id)) found.push({ side, row, bank, state: "pair" });
        continue; // otherwise linked with something else by hand
      }
      const bankPair = await ctx.api.activities.getTransferPair(bank.id);
      if (!bankPair) found.push({ side, row, bank, state: "free" });
      else {
        const other = bankPair.transferOut?.id === bank.id ? bankPair.transferIn : bankPair.transferOut;
        // Linked with a row in the Cash ISA itself: not ours to judge.
        if (other?.accountId && other.accountId !== isaAccountId) found.push({ side, row, bank, state: "orphan" });
      }
    } catch (err) {
      out.failed.push(`${side.bank}: ${(err as Error).message}`); // tried again on the next run
    }
  }
  return found;
}

/**
 * Removes the sides the export contradicts, those whose payment an arrival explains (`arrivalOf`, by
 * bank row id), and those left behind as orphans. The host deletes BOTH halves of a linked pair when
 * one is deleted, so the pair is always unlinked first, and the bank row goes back to what it was in
 * the same call that deletes ours. An orphan (its bank row is linked with another account's row
 * already) is deleted alone: the host refuses to change the type of a linked leg.
 * `changed`: whether `sides` changed; `restored`: the bank rows put back, as they are now.
 */
async function removeSides(
  ctx: AddonContext,
  assumed: AssumedSide[],
  arrivalOf: Map<string, MoveRow>,
  evidence: Awaited<ReturnType<typeof readExport>>,
  out: BankRefOutcome,
): Promise<{ changed: boolean; restored: Map<string, MoveRow>; stuck: { found: AssumedSide; error: string }[] }> {
  const result = { changed: false, restored: new Map<string, MoveRow>(), stuck: [] as { found: AssumedSide; error: string }[] };
  for (const found of assumed) {
    const { side, row, bank, state } = found;
    const contradicted = evidence.contradicts(bank);
    if (state !== "orphan" && !contradicted && !arrivalOf.has(bank.id)) continue;
    try {
      if (state === "orphan") {
        await deleteAlone(ctx, row);
        out.cleaned++;
      } else {
        if (state === "pair") await ctx.api.activities.unlinkTransfer(row.id, bank.id);
        // Never delete on a guess: a pair still linked would take the bank row with it.
        if ((await ctx.api.activities.getTransferPair(row.id)) != null) throw new Error("the transfer is still linked");
        const type = isMoneyOut(bank) ? "WITHDRAWAL" : "DEPOSIT";
        await saveOrThrow(ctx, { updates: [moveUpdate(bank, type)], deleteIds: [row.id] });
        result.restored.set(bank.id, { ...bank, activityType: type });
        if (contradicted) out.removed++;
      }
      delete side.row;
      result.changed = true;
    } catch (err) {
      const error = `${side.bank}: ${(err as Error).message}`;
      if (state !== "orphan") result.stuck.push({ found, error });
      out.failed.push(error); // tried again on the next run
    }
  }
  return result;
}

/** Whether the bank account holds a row (any type, not `payment` itself) dated from the `arrival` on and not in the future. */
function caughtUp(rows: MoveRow[], payment: MoveRow, arrival: MoveRow): boolean {
  return rows.some((r) => r.id !== payment.id && time(r) >= time(arrival) && time(r) <= Date.now());
}

/** Deletes our row alone. Read again right before: another add-on (its own lock) may have linked it since, and the host would delete the other half too. */
async function deleteAlone(ctx: AddonContext, row: MoveRow): Promise<void> {
  if ((await ctx.api.activities.getTransferPair(row.id)) != null) throw new Error("the transfer is still linked");
  await saveOrThrow(ctx, { deleteIds: [row.id] });
}

async function saveOrThrow(ctx: AddonContext, req: Parameters<AddonContext["api"]["activities"]["saveMany"]>[0]): Promise<void> {
  const res = await ctx.api.activities.saveMany(req);
  if (res?.errors?.length) throw new Error(res.errors.map((e) => e.message).join("; "));
}

/**
 * The unlinked rows in Invest and the Stocks ISA that one of `payments` could have paid for: equal
 * amount the other way round, within the kit's window. Left out: a row that an unlinked move of the
 * same amount from another Trading 212 account (or the Cash ISA's own export) explains, and one that
 * an unlinked Trading 212 bank row not quoting the Cash ISA's reference explains (that payment went to
 * Invest on purpose, and `linkWithBankAccounts` pairs them). A link that cannot be read leaves a row alone.
 */
async function findArrivals(
  ctx: AddonContext,
  accounts: Account[],
  bankRows: MoveRow[],
  refs: string[],
  payments: MoveRow[],
  evidence: Awaited<ReturnType<typeof readExport>>,
): Promise<MoveRow[]> {
  const investing = (await Promise.all(accounts.filter(isInvesting).map((a) => moveRows(ctx, a.id))))
    .flat()
    .filter((r) => r.comment !== CARD_FUNDING_COMMENT);
  const t212 = trading212Refs(accounts);
  const notLinked = async (rows: MoveRow[]) => {
    for (const r of rows) if ((await linkState(ctx, r.id)) !== "linked") return true;
    return false;
  };
  const arrivals: MoveRow[] = [];
  for (const a of investing.filter((r) => payments.some((p) => isMoveMatch(p, r)))) {
    if ((await linkState(ctx, a.id)) !== "unlinked") continue;
    const bankOthers = bankRows.filter((b) => !quotesRef(b.comment, refs) && isTrading212Payee(b.comment, t212) && isMoveMatch(b, a));
    const internal = [...investing.filter((r) => r.accountId !== a.accountId), ...evidence.unlinked].filter((r) => isMoveMatch(a, r));
    if ((await notLinked(bankOthers)) || (await notLinked(internal))) continue;
    arrivals.push(a);
  }
  return arrivals;
}

/**
 * Pairs each payment with the nearest-dated arrival, and again with what is left until no pair is
 * found (one pass can leave a pair behind when two payments prefer the same arrival). `tied`: the
 * payments left with an arrival they match, because the nearest was not unique: nothing is done for those.
 */
function matchArrivals(payments: MoveRow[], arrivals: MoveRow[]) {
  const pairs: { key: MoveRow; match: MoveRow }[] = [];
  let keys = payments;
  let free = arrivals;
  for (;;) {
    const found = matchNearest(keys, free, (p, a) => isMoveMatch(p, a), (p, a) => Math.abs(time(p) - time(a)));
    if (found.pairs.length === 0) break;
    pairs.push(...found.pairs);
    keys = keys.filter((k) => !found.pairs.some((p) => p.key === k));
    free = free.filter((a) => !found.pairs.some((p) => p.match === a));
  }
  return { pairs, tied: keys.filter((k) => free.some((a) => isMoveMatch(k, a))) };
}

async function writeSides(
  ctx: AddonContext,
  isaAccountId: string,
  currency: string,
  wanted: MoveRow[],
  sides: WrittenSide[],
  out: BankRefOutcome,
): Promise<void> {
  const before = new Set((await moveRows(ctx, isaAccountId)).map((r) => r.id));
  const sentId = (r: MoveRow) => `t212-bankref-${r.id}`;
  const res = await importStoredRows(
    (batch) => ctx.api.activities.import(batch),
    wanted.map(
      (r): ActivityImport => ({
        id: sentId(r),
        accountId: isaAccountId,
        activityType: (isMoneyOut(r) ? "TRANSFER_IN" : "TRANSFER_OUT") as ActivityImport["activityType"],
        date: r.date ?? undefined,
        symbol: cashSymbol(currency),
        amount: Number(r.amount),
        currency,
        comment: isMoneyOut(r) ? COMMENT_IN : COMMENT_OUT,
        isValid: true,
        isDraft: false,
        forceImport: true,
      }),
    ),
  );
  for (const u of res.unsaved) out.failed.push(u.reason);
  const stored = new Set(res.stored.map((a) => a.id));

  // The host gives stored rows ids of its own: find each new one by type, amount and date, so two
  // equal transfers on one day still pair one to one.
  const fresh = (await moveRows(ctx, isaAccountId)).filter((r) => !before.has(r.id));
  const pairs: { bank: MoveRow; row: MoveRow }[] = [];
  for (const bank of wanted) {
    if (!stored.has(sentId(bank))) continue;
    out.created++;
    const type = isMoneyOut(bank) ? "TRANSFER_IN" : "TRANSFER_OUT";
    const at = fresh.findIndex(
      (f) => f.activityType === type && Math.abs(Number(f.amount) - Number(bank.amount)) < 0.005 && time(f) === time(bank),
    );
    const row = at >= 0 ? fresh.splice(at, 1)[0] : undefined;
    sides.push({ bank: bank.id, ...(row ? { row: row.id } : {}) });
    if (row) pairs.push({ bank, row });
    else out.failed.push(`${bank.id}: the Cash ISA row was saved but could not be found to link it.`);
  }
  // Recorded before linking, so a row is never left behind that the add-on doesn't know it wrote.
  await jsonStore(ctx.api.storage).set(SIDES_KEY, sides.slice(-SIDES_CAP));
  for (const { bank, row } of pairs) {
    // One pair at a time, so the kit's nearest-date matching has exactly one choice.
    const linked = await convertAndLinkMoves(ctx, [row], [bank]);
    out.linked += linked.linked;
    out.failed.push(...linked.failed);
  }
}

async function saveUnmatched(ctx: AddonContext, moves: UnmatchedMove[]): Promise<void> {
  const next = [...moves].sort((a, b) => b.date.localeCompare(a.date)).slice(0, UNMATCHED_CAP);
  if (JSON.stringify(next) === JSON.stringify(await getUnmatchedMoves(ctx))) return;
  await jsonStore(ctx.api.storage).set(UNMATCHED_KEY, next);
}

const MOVE_TYPES = new Set(["WITHDRAWAL", "DEPOSIT", "TRANSFER_OUT", "TRANSFER_IN"]);

const time = (r: MoveRow) => new Date(r.date ?? 0).getTime();

async function linkState(ctx: AddonContext, id: string): Promise<"linked" | "unlinked" | "unknown"> {
  try {
    return (await ctx.api.activities.getTransferPair(id)) != null ? "linked" : "unlinked";
  } catch {
    return "unknown";
  }
}

/** An Invest or Stocks ISA account this add-on keeps: its provider id is the numeric Trading 212 account number. */
function isInvesting(a: Account): boolean {
  return a.provider === PROVIDER && /^\d+$/.test(a.providerAccountId ?? "");
}

/** A cash or card account the user banks with: not the Cash ISA, not one this add-on created. */
function isBankAccount(a: Account, isaAccountId: string): boolean {
  if (a.id === isaAccountId || a.provider === PROVIDER) return false;
  if (a.isArchived || a.isActive === false) return false;
  return a.accountType === "CASH" || a.accountType === "CREDIT_CARD";
}

async function moveRows(ctx: AddonContext, accountId: string): Promise<MoveRow[]> {
  const rows = (await ctx.api.activities.getAll(accountId)) as unknown as MoveRow[];
  return rows.filter((r) => MOVE_TYPES.has(r.activityType));
}
