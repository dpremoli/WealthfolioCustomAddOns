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
  jsonStore,
  moveUpdate,
  type MoveRow,
} from "@wf-addons/kit";
import { PROVIDER } from "../constants";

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
 */

/** {@link WrittenSide}[], newest last. */
const SIDES_KEY = "t212_cash_isa_bankref_sides";
/** {@link UnmatchedMove}[]: what the last run could not match, for the settings page. */
const UNMATCHED_KEY = "t212_cash_isa_bankref_unmatched";
/** One storage value is capped at ~244 KB; an entry takes about 110 bytes. */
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
  /** Bank moves the export covers without showing that amount. */
  unmatched: UnmatchedMove[];
  failed: string[];
}

const none = (): BankRefOutcome => ({ created: 0, linked: 0, removed: 0, unmatched: [], failed: [] });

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

/** Notes that the export has these Cash ISA rows too. Call it with the rows an import adopted. */
export async function confirmWrittenSides(ctx: AddonContext, rowIds: string[]): Promise<void> {
  const store = jsonStore(ctx.api.storage);
  const sides = await store.get<WrittenSide[]>(SIDES_KEY, []);
  const ids = new Set(rowIds);
  if (!sides.some((s) => s.row && ids.has(s.row) && !s.confirmed)) return;
  await store.set(SIDES_KEY, sides.map((s) => (s.row && ids.has(s.row) ? { ...s, confirmed: true } : s)));
}

/**
 * Brings the Cash ISA in step with the bank moves that quote one of `refs`:
 *
 * 1. a side written earlier that the export has since contradicted is removed again;
 * 2. a bank move with no Cash ISA side gets one, linked as a transfer, unless the export already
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

    if (await removeContradicted(ctx, isaAccountId, bankRows, sides, out)) await store.set(SIDES_KEY, sides);

    const quoting = refs.length
      ? bankRows.filter((r) => quotesRef(r.comment, refs) && (r.currency ?? "").toUpperCase() === currency)
      : [];
    const open: MoveRow[] = [];
    for (const r of quoting) {
      if ((await linkState(ctx, r.id)) === "unlinked") open.push(r); // linked, or unknown: leave it alone
    }
    if (open.length === 0) {
      await saveUnmatched(ctx, []);
      return out;
    }
    const evidence = await readExport(ctx, isaAccountId, sides);
    const seen = new Set(sides.map((s) => s.bank));
    const wanted: MoveRow[] = [];
    for (const r of open) {
      if (evidence.unlinked.some((i) => isMoveMatch(r, i))) continue; // the matching step can pair these
      if (evidence.contradicts(r)) {
        out.unmatched.push({
          id: r.id,
          date: new Date(r.date ?? 0).toISOString(),
          amount: Number(r.amount),
          currency,
          direction: isMoneyOut(r) ? "to" : "from",
        });
      } else if (!seen.has(r.id)) wanted.push(r);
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
 * bank rows quoting a reference (and those a written side belongs to), the Cash ISA's rows, what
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
  const isaRows = (await ctx.api.activities.getAll(isaAccountId)) as unknown as MoveRow[];
  const byId = (a: unknown[], b: unknown[]) => String(a[0]).localeCompare(String(b[0]));
  const signature = JSON.stringify({
    isa: [isaAccountId, isa?.currency ?? null],
    refs,
    sides,
    unmatched,
    bank: relevant.map(pick).sort(byId),
    rows: isaRows.map(pick).sort(byId),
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

/**
 * Removes the sides the export contradicts. The host deletes BOTH halves of a linked pair when one
 * is deleted, so the pair is always unlinked first, and the bank row goes back to what it was in
 * the same call that deletes ours. Returns whether `sides` changed.
 */
async function removeContradicted(
  ctx: AddonContext,
  isaAccountId: string,
  bankRows: MoveRow[],
  sides: WrittenSide[],
  out: BankRefOutcome,
): Promise<boolean> {
  const open = sides.filter((s) => s.row && !s.confirmed);
  if (open.length === 0) return false;
  const evidence = await readExport(ctx, isaAccountId, sides);
  const isaRows = new Map((await moveRows(ctx, isaAccountId)).map((r) => [r.id, r]));
  let changed = false;
  for (const side of open) {
    const row = isaRows.get(side.row!);
    const bank = bankRows.find((r) => r.id === side.bank);
    if (!row || !bank || !evidence.contradicts(bank)) continue;
    // Edited since, so it is the user's row now.
    if (row.comment !== COMMENT_IN && row.comment !== COMMENT_OUT) continue;
    try {
      const pair = await ctx.api.activities.getTransferPair(row.id);
      if (pair) {
        const ids = [pair.transferOut?.id, pair.transferIn?.id];
        if (!ids.includes(row.id) || !ids.includes(bank.id)) continue; // linked with something else by hand
        await ctx.api.activities.unlinkTransfer(row.id, bank.id);
      }
      // Never delete on a guess: a pair still linked would take the bank row with it.
      if ((await ctx.api.activities.getTransferPair(row.id)) != null) throw new Error("the transfer is still linked");
      const res = await ctx.api.activities.saveMany({
        updates: [moveUpdate(bank, isMoneyOut(bank) ? "WITHDRAWAL" : "DEPOSIT")],
        deleteIds: [row.id],
      });
      if (res?.errors?.length) throw new Error(res.errors.map((e) => e.message).join("; "));
      delete side.row;
      changed = true;
      out.removed++;
    } catch (err) {
      out.failed.push(`${side.bank}: ${(err as Error).message}`); // tried again on the next run
    }
  }
  return changed;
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
