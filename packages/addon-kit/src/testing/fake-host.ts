/**
 * A fake Wealthfolio host for end-to-end tests of the add-on, as of 3.14 (3.11.0 differs in a few
 * places; the CI spec lists them): it behaves where the real host does, and only counts what it
 * actually stores. What it reproduces (each learned the hard way, see
 * the host's `activities_service.rs` and storage API):
 *
 * - `checkImport` returns the rows in order with a **new random id on every row**, fills in the
 *   resolved asset (exchange MIC, quote currency, instrument type) and flags invalid rows.
 * - `import` is **all or nothing on validation**: if any row fails its checks (an equity row with
 *   no quote currency or instrument type, no account…) it answers 200 with `success: false`,
 *   `imported: 0`, no import run and the reasons on the rows, and stores not one row — not even
 *   the valid ones sent with it. A row its writer policy refuses is left out and marked invalid
 *   on the returned row while the rest are stored.
 * - A stored activity gets a new id of the host's own (the id sent is not kept).
 * - `storeNothing` makes `import` answer 200 and `success: true` while saving nothing and saying
 *   nothing about any row (the worst case: no reason anywhere).
 * - `storage.set` refuses a value above ~244 KB: "too large to sync across devices", and storage and
 *   secrets refuse a key with anything but letters, digits and `_ . : -` ("Invalid storage key").
 * - **Duplicates** (`activities_service.rs`, `idempotency.rs`), keyed like the host's idempotency
 *   key (account, type, day, asset@MIC, quantity, price, amount, currency, comment): `checkImport`
 *   marks a row matching a stored activity `duplicateOfId` and a row matching an earlier row of the
 *   same call `duplicateOfLineNumber` (with a `_duplicate` warning). `import` skips such a row
 *   unless it is sent with `forceImport`, and returns it marked; a forced row is stored even if it
 *   still carries a marker, and the marker it was sent with comes back on the returned row.
 * - A row in a minor-unit currency (GBX) is stored in its major unit: its price, amount and fee
 *   divided by 100, a SPLIT's ratio included (`activities_service.rs`, `fx/currency.rs`).
 * - A row in another currency with an `fxRate` settles in the account's currency at that rate, kept
 *   as sent (a GBX row's rate is not converted with its price); cash is held per currency.
 * - Holdings apply `SPLIT` rows (ratio in `amount`) to the lots held before the split day, and
 *   `saveMany` deletes activities (`deleteIds`) and patches them (`updates`, type and comment included).
 * - `linkTransfer` links two stored activities as a transfer pair; `getTransferPair` answers it for
 *   either leg (null when unlinked), and `unlinkTransfer` undoes it. **Deleting one leg of a linked
 *   pair (`saveMany` `deleteIds`) deletes the other leg too** (both come back in `deleted`), and
 *   changing a linked leg's type is refused: unlink first (`activities/repository.rs`). `linkTransfer`
 *   needs one TRANSFER_OUT and one TRANSFER_IN.
 * - **`saveMany` stores all of a call or none** (Wealthfolio 3.14): an unknown update or delete id, an
 *   invalid `activityDate`, or a linked OUT changed to WITHDRAWAL / IN to DEPOSIT, is an entry in
 *   `errors` (nothing stored); an unknown `activityType`, or any other type change of a linked leg,
 *   throws "The operation could not be completed." A valid new `activityDate` is stored like an
 *   imported one (a plain day at midnight UTC, a time as sent, an offset converted to UTC).
 *
 * Where it is known to differ from the real host (`known-gaps.ts` in `packages/host-e2e`): `import`
 * never links a matching TRANSFER_OUT / TRANSFER_IN pair sent in one call, as the real host does.
 */
import type { AddonContext, ActivityImport } from "@wealthfolio/addon-sdk";
import { minorUnit } from "../money";

export const STORAGE_CAP_BYTES = 244 * 1024;
/** The storage and secret keys the host accepts. */
export const STORAGE_KEY_RE = /^[A-Za-z0-9_.:-]+$/;

export interface StoredActivity {
  id: string;
  accountId: string;
  activityType: string;
  date: Date;
  assetSymbol: string | null;
  exchangeMic: string | null;
  quantity: number | null;
  unitPrice: number | null;
  amount: number | null;
  fee: number | null;
  currency: string;
  /** Account currency per unit of `currency`, as sent. */
  fxRate?: number | null;
  comment: string | null;
  /** As sent (a refund's `REFUND`, say). */
  subtype?: string | null;
}

export interface ImportCall {
  sent: number;
  /** The ids (as the add-on sent them) of the rows of the call. */
  sentIds: (string | undefined)[];
  stored: number;
  success: boolean;
  importRunId: string;
}

export interface FakeAccount {
  id: string;
  name: string;
  provider?: string;
  currency?: string;
  trackingMode?: string;
  providerAccountId?: string;
  accountType?: string;
}

const CASH_TYPES = new Set(["DEPOSIT", "WITHDRAWAL", "INTEREST", "FEE", "TAX", "CREDIT"]);
const ASSET_TYPES = new Set(["BUY", "SELL", "DIVIDEND", "SPLIT"]);
/**
 * An update's `activityDate` as the host reads it: a Date, `YYYY-MM-DD`, or that with an ISO 8601 time
 * (`T15:30`, seconds, fraction, `Z` or an offset), and the day has to exist. Anything else, which
 * `new Date(...)` would still read (`10/30/2026`, `2026`, `2026-02-30`), is an invalid date (an
 * Invalid Date here).
 */
function activityDate(v: unknown): Date {
  if (v instanceof Date) return new Date(v.getTime());
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.exec(String(v));
  if (!m) return new Date(NaN);
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const day = new Date(Date.UTC(y, mo - 1, d));
  if (day.getUTCFullYear() !== y || day.getUTCMonth() !== mo - 1 || day.getUTCDate() !== d) return new Date(NaN);
  // No zone means UTC, whatever the machine's zone is (a bare `T15:30` would read as local time).
  const text = String(v).replace(" ", "T");
  return new Date(/T/.test(text) && !/(Z|[+-]\d{2}:?\d{2})$/.test(text) ? `${text}Z` : text);
}

/** The activity types the host knows (the SDK's `ACTIVITY_TYPES`); an update with any other throws. */
const ACTIVITY_TYPES = new Set([
  ...ASSET_TYPES,
  ...CASH_TYPES,
  "TRANSFER_IN",
  "TRANSFER_OUT",
  "ADJUSTMENT",
  "UNKNOWN",
]);

let counter = 0;
const uuid = () => `00000000-0000-4000-8000-${(++counter).toString(16).padStart(12, "0")}`;
const num = (v: unknown): number | null => (v === null || v === undefined || v === "" ? null : Number(v));
const bytes = (s: string) => new TextEncoder().encode(s).length;

export class FakeWealthfolio {
  readonly storage = new Map<string, string>();
  readonly secrets = new Map<string, string>();
  readonly accounts: FakeAccount[];
  readonly stored = new Map<string, StoredActivity[]>();
  readonly importCalls: ImportCall[] = [];
  /** Transfer links made through `activities.linkTransfer`: [out id, in id]. */
  readonly links: [string, string][] = [];
  /** The ids (as the add-on sent them) of the rows of each `checkImport` call. */
  readonly checkedIds: (string | undefined)[][] = [];
  /** Largest value written to storage so far. */
  maxStoredValueBytes = 0;
  /** Returns a reason to make the host's writer policy refuse a row (the rest of the call is stored). */
  policy: (a: ActivityImport) => string | null = () => null;
  /** Returns a reason to make `checkImport` flag a row invalid (and `import` refuse the call). */
  validation: (a: ActivityImport) => string | null = () => null;
  /** Returns a reason to make only `import`'s own validation fail a row (the whole call stores nothing). */
  importValidation: (a: ActivityImport) => string | null = () => null;
  /** Wealthfolio's current exchange rates (`exchangeRates.getAll`). */
  rates: { fromCurrency: string; toCurrency: string; rate: number }[] = [];
  /** Makes `import` answer 200 and store nothing, with no reason on any row. */
  storeNothing = false;
  readonly ctx: AddonContext;

  constructor(accounts: FakeAccount[], opts: { search?: (q: string) => unknown[] } = {}) {
    this.accounts = [...accounts];
    const search = opts.search ?? ((q: string) => [{ symbol: q.split("_")[0], exchangeMic: "XLON", currency: "GBP", score: 1, quoteType: "EQUITY" }]);
    // Like the host, a key may only use letters, digits and `_ . : -`.
    const checkKey = (k: string) => {
      if (!STORAGE_KEY_RE.test(k)) {
        throw new Error("Invalid storage key: only letters, digits, and the characters _ . : - are allowed");
      }
    };
    const kv = (m: Map<string, string>, capped: boolean) => ({
      get: async (k: string) => (checkKey(k), m.get(k) ?? null),
      set: async (k: string, v: string) => {
        checkKey(k);
        const n = bytes(v);
        if (capped) {
          if (n > STORAGE_CAP_BYTES) {
            throw new Error(`Invalid storage value: too large to sync across devices (max ~244 KB) [${k}: ${n} bytes]`);
          }
          this.maxStoredValueBytes = Math.max(this.maxStoredValueBytes, n);
        }
        m.set(k, v);
      },
      delete: async (k: string) => (checkKey(k), void m.delete(k)),
    });
    this.ctx = {
      api: {
        storage: kv(this.storage, true),
        secrets: kv(this.secrets, false),
        // Each test installs its own Trading 212 API behaviour on `network`.
        network: { request: async () => ({ status: 404, headers: {}, body: "" }) },
        market: { searchTicker: async (q: string) => search(q) },
        accounts: {
          getAll: async () => this.accounts.map((a) => ({ providerAccountId: "", ...a })),
          create: async (a: Omit<FakeAccount, "id"> & Record<string, unknown>) => {
            // Everything the add-on sent is kept (provider ids included): it is how it finds the account again.
            const created = { ...a, id: `acc-${this.accounts.length + 1}` } as FakeAccount;
            this.accounts.push(created);
            return created;
          },
        },
        activities: {
          checkImport: async (rows: ActivityImport[]) => this.checkImport(rows),
          import: async (rows: ActivityImport[]) => this.importRows(rows),
          getAll: async (accountId?: string) => [...(this.stored.get(accountId ?? "") ?? [])],
          getTransferPair: async (id: string) => {
            const link = this.links.find((l) => l.includes(id));
            if (!link) return null;
            const [o, i] = link.map((x) => this.rows().find((r) => r.id === x));
            return o && i ? { transferOut: o, transferIn: i } : null;
          },
          linkTransfer: async (aId: string, bId: string) => {
            const [a, b] = [aId, bId].map((x) => this.rows().find((r) => r.id === x));
            if (!a || !b) throw new Error("Activity not found");
            // One TRANSFER_OUT and one TRANSFER_IN, given in either order; stored as [out, in].
            const o = a.activityType === "TRANSFER_OUT" ? a : b;
            const i = o === a ? b : a;
            if (o.activityType !== "TRANSFER_OUT" || i.activityType !== "TRANSFER_IN") {
              throw new Error("A transfer pair needs one TRANSFER_OUT and one TRANSFER_IN");
            }
            if (this.links.some((l) => l.includes(o.id) || l.includes(i.id))) throw new Error("Already linked");
            this.links.push([o.id, i.id]);
            return [o, i];
          },
          unlinkTransfer: async (aId: string, bId: string) => {
            const at = this.links.findIndex((l) => l.includes(aId) && l.includes(bId));
            if (at < 0) throw new Error("Not a linked transfer pair");
            const pair = this.links.splice(at, 1)[0]!;
            return pair.map((x) => this.rows().find((r) => r.id === x));
          },
          saveMany: async (req: { deleteIds?: string[]; updates?: Record<string, unknown>[] }) => this.saveMany(req),
        },
        snapshots: { getAll: async () => [], save: async () => {}, delete: async () => {} },
        portfolio: { getHoldings: async (accountId: string) => this.holdings(accountId) },
        exchangeRates: { getAll: async () => [...this.rates] },
        logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
      },
    } as unknown as AddonContext;
  }

  /**
   * `saveMany` as Wealthfolio 3.14 does it: everything is checked first, then all of the call is
   * stored or none of it. A refusal is an entry in `errors` (an unknown id, an invalid date, a linked
   * OUT changed to WITHDRAWAL or IN to DEPOSIT) or a throw that names no row (an unknown activity type,
   * any other type change of a linked leg).
   */
  private saveMany(req: { deleteIds?: string[]; updates?: Record<string, unknown>[] }) {
    const errors: { id?: string; action: string; message: string }[] = [];
    const all = this.rows();
    const gone = new Set<string>();
    for (const id of req.deleteIds ?? []) {
      if (all.some((r) => r.id === id)) gone.add(id);
      else errors.push({ id, action: "delete", message: "Activity not found" });
    }
    // Deleting one leg of a linked pair takes the other with it.
    for (const l of this.links) if (l.some((x) => gone.has(x))) l.forEach((x) => gone.add(x));
    const patches: [StoredActivity, Record<string, unknown>, Date | undefined][] = [];
    for (const u of req.updates ?? []) {
      const row = all.find((r) => r.id === u.id);
      if (!row) {
        errors.push({ id: String(u.id), action: "update", message: "Activity not found" });
        continue;
      }
      // The date is stored as `import` stores one.
      const when = u.activityDate === undefined ? undefined : activityDate(u.activityDate);
      if (when && Number.isNaN(when.getTime())) {
        errors.push({ id: row.id, action: "update", message: "Activity error: Invalid data: Invalid date format. Expected ISO 8601/RFC3339 or YYYY-MM-DD" });
        continue;
      }
      patches.push([row, u, when]);
      const type = u.activityType;
      if (type !== undefined && !ACTIVITY_TYPES.has(String(type))) throw new Error("The operation could not be completed.");
      if (gone.has(row.id) || typeof type !== "string" || type === row.activityType) continue;
      if (!this.links.some((l) => l.includes(row.id))) continue;
      if ((row.activityType === "TRANSFER_OUT" && type === "WITHDRAWAL") || (row.activityType === "TRANSFER_IN" && type === "DEPOSIT")) {
        errors.push({ id: row.id, action: "update", message: "Activity error: Invalid data: Unlink the transfer pair before changing its activity type" });
      } else {
        throw new Error("The operation could not be completed.");
      }
    }
    if (errors.length > 0) return { created: [], updated: [], deleted: [], createdMappings: [], errors };
    // An update patches the fields it carries (the host's patch semantics).
    for (const [row, u, when] of patches) {
      if (when) row.date = when;
      if (u.fxRate !== undefined) row.fxRate = num(u.fxRate);
      if (u.amount !== undefined) row.amount = num(u.amount);
      if (u.unitPrice !== undefined) row.unitPrice = num(u.unitPrice);
      if (u.fee !== undefined) row.fee = num(u.fee);
      if (u.quantity !== undefined) row.quantity = num(u.quantity);
      if (typeof u.currency === "string") row.currency = u.currency;
      if (typeof u.activityType === "string") row.activityType = u.activityType;
      if (u.comment !== undefined) row.comment = (u.comment as string | null) ?? null;
    }
    const deleted = all.filter((r) => gone.has(r.id)).map((r) => ({ ...r }));
    for (const [id, list] of this.stored) this.stored.set(id, list.filter((r) => !gone.has(r.id)));
    // A link cannot outlive either of its rows.
    for (let i = this.links.length - 1; i >= 0; i--) if (this.links[i]!.some((x) => gone.has(x))) this.links.splice(i, 1);
    const updated = patches.filter(([row]) => !gone.has(row.id)).map(([row]) => ({ ...row }));
    return { created: [], updated, deleted, createdMappings: [], errors };
  }

  /** Every row stored in `accountId`, or in all accounts. */
  rows(accountId?: string): StoredActivity[] {
    return accountId ? [...(this.stored.get(accountId) ?? [])] : [...this.stored.values()].flat();
  }

  /** How many stored rows of each activity type an account holds. */
  countsByType(accountId: string): Record<string, number> {
    const out: Record<string, number> = {};
    for (const r of this.rows(accountId)) out[r.activityType] = (out[r.activityType] ?? 0) + 1;
    return out;
  }

  /** The securities Wealthfolio derives from the stored rows, and the cash (account currency). */
  holdings(accountId: string) {
    const qty = new Map<string, number>();
    const base = this.currencyOf(accountId);
    const cash = new Map<string, number>([[base, 0]]);
    // A split scales the lots held before its day; rows of the split day come after it.
    const order = (r: StoredActivity) => (r.activityType === "SPLIT" ? 0 : 1);
    const rows = this.rows(accountId).sort((a, b) => {
      const d = a.date.toISOString().slice(0, 10).localeCompare(b.date.toISOString().slice(0, 10));
      return d !== 0 ? d : order(a) - order(b);
    });
    for (const r of rows) {
      const q = r.quantity ?? 0;
      if (r.assetSymbol && (r.activityType === "BUY" || r.activityType === "TRANSFER_IN")) qty.set(r.assetSymbol, (qty.get(r.assetSymbol) ?? 0) + q);
      else if (r.assetSymbol && (r.activityType === "SELL" || r.activityType === "TRANSFER_OUT")) qty.set(r.assetSymbol, (qty.get(r.assetSymbol) ?? 0) - q);
      else if (r.assetSymbol && r.activityType === "SPLIT") qty.set(r.assetSymbol, (qty.get(r.assetSymbol) ?? 0) * (r.amount ?? 1));
      const { currency, amount } = this.settlement(r, base);
      cash.set(currency, (cash.get(currency) ?? 0) + amount);
    }
    const securities = [...qty].filter(([, q]) => Math.abs(q) > 1e-9).map(([symbol, quantity]) => ({ holdingType: "security", instrument: { symbol }, quantity, localCurrency: base }));
    const wallets = [...cash].map(([currency, quantity]) => ({ holdingType: "cash", instrument: undefined as { symbol: string } | undefined, quantity, localCurrency: currency }));
    return [...securities, ...wallets];
  }

  /** Wealthfolio 3.13 refuses a DEPOSIT into a credit card account (a CREDIT or a transfer is accepted). */
  private creditCardRule(a: ActivityImport): string | null {
    const acc = this.accounts.find((x) => x.id === a.accountId);
    if (acc?.accountType === "CREDIT_CARD" && a.activityType === "DEPOSIT") {
      return "Invalid data: DEPOSIT activities are not supported for credit card accounts";
    }
    return null;
  }

  /** The account's cash in `currency` (its own currency by default). */
  cash(accountId: string, currency = this.currencyOf(accountId)): number {
    const base = this.currencyOf(accountId);
    return this.rows(accountId).reduce((n, r) => {
      const s = this.settlement(r, base);
      return s.currency === currency ? n + s.amount : n;
    }, 0);
  }

  private currencyOf(accountId: string): string {
    return this.accounts.find((a) => a.id === accountId)?.currency ?? "GBP";
  }

  /**
   * Where a row's cash lands: a row in another currency with a rate settles in the account's
   * currency at that rate (what makes a per-penny rate cost a hundredth); otherwise in its own.
   */
  private settlement(r: StoredActivity, base: string): { currency: string; amount: number } {
    const amount = this.cashEffect(r);
    if (r.currency !== base && r.fxRate) return { currency: base, amount: amount * r.fxRate };
    return { currency: r.currency, amount };
  }

  private cashEffect(r: StoredActivity): number {
    const amount = r.amount ?? 0;
    const gross = (r.quantity ?? 0) * (r.unitPrice ?? 0);
    switch (r.activityType) {
      case "DEPOSIT":
      case "INTEREST":
      case "DIVIDEND":
      case "CREDIT":
        return amount;
      case "WITHDRAWAL":
      case "FEE":
      case "TAX":
        return -amount;
      case "BUY":
        return -(gross + (r.fee ?? 0));
      case "SELL":
        return gross - (r.fee ?? 0);
      case "TRANSFER_IN":
        return r.assetSymbol ? 0 : amount;
      case "TRANSFER_OUT":
        return r.assetSymbol ? 0 : -amount;
      default:
        return 0;
    }
  }

  /** The host's idempotency key for a row as sent (the fields its key hashes). */
  private keyOf(a: ActivityImport): string {
    // In major units, as the host's key is (a GBX row matches the GBP row it was stored as).
    const minor = minorUnit(a.currency ?? "");
    const n = (v: unknown) => (v === null || v === undefined || v === "" ? "" : String(Math.abs(Number(v)) / (minor?.factor ?? 1)));
    const q = (v: unknown) => (v === null || v === undefined || v === "" ? "" : String(Math.abs(Number(v))));
    const asset = this.isAssetRow(a) ? `${a.symbol ?? ""}@${a.exchangeMic ?? ""}` : "";
    const comment = (a.comment ?? "").split(/\s+/).filter(Boolean).join(" ");
    const currency = minor ? minor.major : (a.currency ?? "");
    return [a.accountId, a.activityType, String(a.date ?? "").slice(0, 10), asset, q(a.quantity), n(a.unitPrice), n(a.amount), currency, comment, n(a.fee)].join("|");
  }

  private keyOfStored(r: StoredActivity): string {
    return this.keyOf({
      accountId: r.accountId,
      activityType: r.activityType as ActivityImport["activityType"],
      date: r.date.toISOString(),
      symbol: r.assetSymbol ?? "",
      exchangeMic: r.exchangeMic ?? undefined,
      quantity: r.quantity,
      unitPrice: r.unitPrice,
      amount: r.amount,
      fee: r.fee,
      currency: r.currency,
      comment: r.comment ?? undefined,
      isValid: true,
      isDraft: false,
    });
  }

  /** Stored activity ids by key, for duplicate detection. */
  private storedKeys(): Map<string, string> {
    const out = new Map<string, string>();
    for (const r of this.rows()) if (!out.has(this.keyOfStored(r))) out.set(this.keyOfStored(r), r.id);
    return out;
  }

  private isAssetRow(a: ActivityImport): boolean {
    return ASSET_TYPES.has(String(a.activityType)) || (!!a.symbol && !String(a.symbol).startsWith("$CASH") && !CASH_TYPES.has(String(a.activityType)));
  }

  private checkImport(rows: ActivityImport[]): ActivityImport[] {
    this.checkedIds.push(rows.map((a) => a.id));
    const stored = this.storedKeys();
    const firstInBatch = new Map<string, number>();
    return rows.map((a, i) => {
      const out: ActivityImport = { ...a, id: uuid(), isValid: true, errors: undefined, warnings: undefined };
      if (Number.isNaN(Date.parse(String(a.date)))) {
        out.isValid = false;
        out.errors = { activityDate: ["Invalid date"] };
        return out;
      }
      if (this.isAssetRow(a)) {
        out.exchangeMic = a.exchangeMic ?? "XLON";
        out.quoteCcy = a.quoteCcy ?? a.currency;
        out.instrumentType = a.instrumentType ?? "EQUITY";
      } else {
        out.symbol = "";
        out.exchangeMic = undefined;
        out.quoteCcy = undefined;
        out.instrumentType = undefined;
      }
      const why = this.validation(a);
      if (why) {
        out.isValid = false;
        out.errors = { general: [why] };
        return out;
      }
      // Duplicates, as the host's check marks them (on the filled-in row).
      const key = this.keyOf(out);
      const existing = stored.get(key);
      if (existing) {
        out.duplicateOfId = existing;
        out.warnings = { _duplicate: ["Duplicate activity already exists"] };
      } else if (firstInBatch.has(key)) {
        out.duplicateOfLineNumber = firstInBatch.get(key)! + 1;
        out.warnings = { _duplicate: [`Duplicate of line ${firstInBatch.get(key)! + 1} in this import batch`] };
      } else firstInBatch.set(key, i);
      return out;
    });
  }

  private importRows(rows: ActivityImport[]) {
    const total = rows.length;
    let duplicates = 0;
    const result = (activities: ActivityImport[], stored: number, success: boolean, runId: string, error?: string) => {
      this.importCalls.push({ sent: total, sentIds: rows.map((a) => a.id), stored, success, importRunId: runId });
      return {
        activities,
        importRunId: runId,
        summary: { total, imported: stored, skipped: total - stored, duplicates, assetsCreated: 0, success, errorMessage: error },
      };
    };

    // Step 3.5: validation, all or nothing.
    const checked = rows.map((a) => ({ ...a }));
    let failed = false;
    for (const a of checked) {
      const account = this.accounts.find((x) => x.id === a.accountId);
      const fail = (field: string, message: string) => {
        a.isValid = false;
        a.errors = { ...(a.errors ?? {}), [field]: [...(a.errors?.[field] ?? []), message] };
        failed = true;
      };
      if (!account) fail("accountId", "Account is required before importing activities.");
      if (Number.isNaN(Date.parse(String(a.date)))) fail("activityDate", "Invalid date");
      if (this.isAssetRow(a) && !a.assetId) {
        if (!a.quoteCcy?.trim()) fail("quoteCcy", "Price currency (quoteCcy) is required to import this activity.");
        if (!a.instrumentType?.trim()) fail("instrumentType", "Instrument type is required to import this activity.");
      }
      const why = this.validation(a) ?? this.importValidation(a);
      if (why) fail("general", why);
    }
    if (failed) return result(checked, 0, false, "", "Validation errors found in activities.");

    if (this.storeNothing) return result(checked, 0, true, "");

    // Writer policy: refuses some rows, stores the rest; then duplicates are left out unless forced
    // (a forced row is stored and keeps whatever marker it was sent with).
    const toStore: ActivityImport[] = [];
    const stored = this.storedKeys();
    const firstInBatch = new Map<string, number>();
    checked.forEach((a, i) => {
      const why = this.creditCardRule(a) ?? this.policy(a);
      if (why) {
        a.isValid = false;
        a.errors = { general: [why] };
        return;
      }
      const key = this.keyOf(a);
      const forced = (a as ActivityImport & { forceImport?: boolean }).forceImport === true;
      if (!forced && stored.has(key)) {
        a.duplicateOfId = stored.get(key);
        a.warnings = { _duplicate: ["Duplicate activity already exists"] };
        duplicates++;
        return;
      }
      if (!forced && firstInBatch.has(key)) {
        a.duplicateOfLineNumber = firstInBatch.get(key)! + 1;
        a.warnings = { _duplicate: [`Duplicate of line ${firstInBatch.get(key)! + 1} in this import batch`] };
        duplicates++;
        return;
      }
      if (!firstInBatch.has(key)) firstInBatch.set(key, i);
      toStore.push(a);
    });
    const runId = toStore.length > 0 ? uuid() : "";
    for (const a of toStore) {
      const list = this.stored.get(a.accountId) ?? [];
      // Like Wealthfolio, a minor-unit row (GBX) is stored in its major unit: price, amount and fee
      // divided by 100, whatever the row is (a SPLIT's ratio included). The rate is kept as sent,
      // so a rate per penny values the row at a hundredth.
      const minor = minorUnit(a.currency ?? "");
      const unit = (v: unknown) => (minor && num(v) !== null ? num(v)! / minor.factor : num(v));
      list.push({
        id: uuid(), // the host keeps no id of ours
        accountId: a.accountId,
        activityType: String(a.activityType),
        date: new Date(String(a.date)),
        assetSymbol: this.isAssetRow(a) ? (a.symbol ?? null) : null,
        exchangeMic: this.isAssetRow(a) ? (a.exchangeMic ?? null) : null,
        quantity: num(a.quantity),
        unitPrice: unit(a.unitPrice),
        amount: unit(a.amount),
        fee: unit(a.fee),
        currency: minor ? minor.major : (a.currency ?? "GBP"),
        fxRate: num(a.fxRate),
        comment: a.comment ?? null,
        subtype: (a as ActivityImport & { subtype?: string }).subtype ?? null,
      });
      this.stored.set(a.accountId, list);
    }
    return result(checked, toStore.length, true, runId);
  }
}
