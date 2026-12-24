import type { AddonContext } from "@wealthfolio/addon-sdk";
import { jsonStore, migrateSecretsToStorage, releaseTransfers, type ExistingActivityLike } from "@wf-addons/kit";
import { orphanFundingLegs } from "../lib/card-funding";
import {
  KEYS,
  MAX_STORED_BYTES,
  PROVIDER,
  REF_SHARDS,
  V1_KEYS,
  authSecretKey,
  dividendsKey,
  lastResultKey,
  pendingAuthSecretKey,
  refsKey,
  refusedKey,
  syncKey,
} from "../constants";
import { lock } from "../lib/sync-lock";
import { Trading212Client } from "../lib/t212-client";
import type {
  AccountSummary,
  ConnectionSyncState,
  SyncResult,
  T212Config,
  T212Connection,
  T212Env,
  T212Settings,
  T212TrackingMode,
} from "../types";

export { KEYS, PROVIDER };

/** Typed JSON access to add-on storage (settings, connections, sync state, symbol map). */
const store = (ctx: AddonContext) => jsonStore(ctx.api.storage);
/** Typed JSON access to the keyring — credentials, plus the v1 layout read once by the migration. */
const vault = (ctx: AddonContext) => jsonStore(ctx.api.secrets);

/** Generates a unique id. Wealthfolio's webview lacks crypto.randomUUID (it
 *  requires a secure context), so fall back to getRandomValues, then Math.random. */
export function randomId(): string {
  const c = (globalThis as { crypto?: Crypto }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  if (c?.getRandomValues) {
    const b = c.getRandomValues(new Uint8Array(16));
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  }
  return `t212-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

// --- shared settings -----------------------------------------------------

export async function getSettings(ctx: AddonContext): Promise<T212Settings | null> {
  return store(ctx).get<T212Settings | null>(KEYS.settings, null);
}

export async function setSettings(ctx: AddonContext, s: T212Settings): Promise<void> {
  await store(ctx).set(KEYS.settings, s);
}

// --- connections (whole-array CRUD; no credentials) ----------------------

export async function getConnections(ctx: AddonContext): Promise<T212Connection[]> {
  return store(ctx).get<T212Connection[]>(KEYS.connections, []);
}

async function saveConnections(ctx: AddonContext, conns: T212Connection[]): Promise<void> {
  await store(ctx).set(KEYS.connections, conns);
}

export async function addConnection(ctx: AddonContext, conn: T212Connection): Promise<void> {
  const conns = await getConnections(ctx);
  conns.push(conn);
  await saveConnections(ctx, conns);
}

export async function updateConnection(
  ctx: AddonContext,
  id: string,
  patch: Partial<T212Connection>,
): Promise<void> {
  const conns = await getConnections(ctx);
  const next = conns.map((c) => (c.id === id ? { ...c, ...patch, id: c.id } : c));
  await saveConnections(ctx, next);
}

/** Forgets the credentials + sync state. The Wealthfolio account is left intact
 *  (the SDK has no accounts.delete); the user removes it natively if desired. If its investing
 *  account is already gone, the funding transfers left in its card account are deleted too. */
export async function removeConnection(ctx: AddonContext, id: string): Promise<void> {
  // Under the sync lock, with its guarded ctx (it deletes activities, and a running sync would save
  // the connection and its state again). From the UI only: inside a locked run it would refuse itself.
  // Rejects with a `SyncBusyError`, and removes nothing, while a sync or import runs.
  await lock.run(ctx, async (locked) => {
    const conns = await getConnections(locked);
    const conn = conns.find((c) => c.id === id);
    if (conn?.cardAccountId) await deleteOrphanedFunding(locked, conn.cardAccountId, conn.accountId);
    // The key goes first: a stop partway then leaves a row the user can remove again (it fails to sync,
    // and Remove works), not an API key nobody lists any more.
    await locked.api.secrets.delete(authSecretKey(id));
    await locked.api.secrets.delete(pendingAuthSecretKey(id));
    await saveConnections(locked, conns.filter((c) => c.id !== id));
    await resetSyncState(locked, id);
  });
}

/**
 * Deletes the funding transfers in a card account whose other half is gone (see
 * `orphanFundingLegs`): what is left when its investing account was deleted. Best effort.
 */
async function deleteOrphanedFunding(ctx: AddonContext, cardAccountId: string, mainAccountId: string): Promise<void> {
  try {
    const legs: (ExistingActivityLike & { id?: string; accountId: string })[] = [];
    for (const acc of await ctx.api.accounts.getAll()) {
      for (const r of (await ctx.api.activities.getAll(acc.id)) as (ExistingActivityLike & { id?: string })[]) legs.push({ ...r, accountId: acc.id });
    }
    const ids = orphanFundingLegs(legs, [cardAccountId, mainAccountId])
      .filter((l) => l.accountId === cardAccountId)
      .map((l) => l.id)
      .filter((x): x is string => !!x);
    for (let i = 0; i < ids.length; i += CLEAR_CHUNK_SIZE) await ctx.api.activities.saveMany({ deleteIds: ids.slice(i, i + CLEAR_CHUNK_SIZE) });
  } catch {
    /* best effort: the next sync of a connection using this card account cleans up as well */
  }
}

/** `deleteOrphanedFunding` deletes in chunks of this size (best effort, and its rows are orphans, so no pair is split). */
const CLEAR_CHUNK_SIZE = 100;

// --- credentials (secrets) -----------------------------------------------

/**
 * Encodes API key ID + secret as the base64 `keyId:secret` value the network broker
 * expects for `auth: { type: "basic" }` (the host prepends `Basic `).
 */
export function encodeCredentials(keyId: string, secret: string): string {
  const id = keyId.trim();
  const sec = secret.trim();
  if (!id || !sec) throw new Error("Enter both the API key ID and the API secret.");
  try {
    return btoa(`${id}:${sec}`);
  } catch {
    throw new Error("The API key ID and secret must be plain ASCII text.");
  }
}

/** Last 4 characters of a key ID, kept for display only. */
export function keyIdLast4(keyId: string): string {
  return keyId.trim().slice(-4);
}

/**
 * Checks new credentials against Trading 212 (`account/summary`) by storing them under a
 * temporary secret, so a typo can't clobber working credentials. The temporary secret is
 * always removed. Throws "UNAUTHORIZED" on a 401.
 */
export async function verifyCredentials(
  ctx: AddonContext,
  env: T212Env,
  connectionId: string,
  keyId: string,
  secret: string,
): Promise<AccountSummary> {
  const pending = pendingAuthSecretKey(connectionId);
  await ctx.api.secrets.set(pending, encodeCredentials(keyId, secret));
  try {
    return await new Trading212Client(ctx, { env, secretKey: pending }).getAccountSummary();
  } finally {
    await ctx.api.secrets.delete(pending);
  }
}

/** Installs verified credentials for a connection and clears its `needsCredentials` flag. */
export async function saveCredentials(
  ctx: AddonContext,
  connectionId: string,
  keyId: string,
  secret: string,
): Promise<void> {
  await ctx.api.secrets.set(authSecretKey(connectionId), encodeCredentials(keyId, secret));
  const conns = await getConnections(ctx);
  if (conns.some((c) => c.id === connectionId)) {
    await updateConnection(ctx, connectionId, {
      keyIdLast4: keyIdLast4(keyId),
      needsCredentials: undefined,
    });
  }
}

/** Finds the Wealthfolio account previously created for this Trading 212 account
 *  (matched by providerAccountId), or creates one. Returns its Wealthfolio id. */
export async function ensureProviderAccount(
  ctx: AddonContext,
  name: string,
  summary: AccountSummary,
  trackingMode: T212TrackingMode = "TRANSACTIONS",
): Promise<string> {
  const accounts = await ctx.api.accounts.getAll();
  const providerId = String(summary.id);
  const match = accounts.find(
    (a) => (a as { providerAccountId?: string }).providerAccountId === providerId,
  );
  if (match) return match.id;

  const created = await ctx.api.accounts.create({
    name,
    accountType: "SECURITIES",
    currency: summary.currency || "GBP",
    isDefault: false,
    isActive: true,
    trackingMode,
    provider: PROVIDER,
    providerAccountId: providerId,
  });
  return created.id;
}

/** Finds (or creates) the dedicated "<name> Card" account that receives this connection's
 *  card spending, and records its id on the connection. Deduped by a `${summary.id}-card`
 *  providerAccountId so it never collides with the investing account. `accountType` defaults
 *  to CASH (debit-card accurate); CREDIT_CARD models it as a credit-card liability. The type is
 *  only applied at creation — there's no accounts.update, so changing the setting later won't
 *  retype an existing card account (do that in Wealthfolio's Update Account dialog). */
export async function ensureCardAccount(
  ctx: AddonContext,
  conn: T212Connection,
  summary: AccountSummary,
  accountType: "CASH" | "CREDIT_CARD" = "CASH",
): Promise<string> {
  const providerId = `${summary.id}-card`;
  const accounts = await ctx.api.accounts.getAll();
  const match = accounts.find(
    (a) => (a as { providerAccountId?: string }).providerAccountId === providerId,
  );
  if (match) {
    if (conn.cardAccountId !== match.id) await updateConnection(ctx, conn.id, { cardAccountId: match.id });
    return match.id;
  }

  const created = await ctx.api.accounts.create({
    name: `${conn.name} Card`,
    accountType,
    currency: summary.currency || "GBP",
    isDefault: false,
    isActive: true,
    trackingMode: "TRANSACTIONS",
    provider: PROVIDER,
    providerAccountId: providerId,
  });
  await updateConnection(ctx, conn.id, { cardAccountId: created.id });
  return created.id;
}

/**
 * Gets an account ready to re-sync after its tracking mode changed away from `mode`, then resets
 * the connection's sync state so the new mode starts from scratch. Returns a line for the log.
 *
 * - Away from TRANSACTIONS: the imported activities are deleted (a HOLDINGS account is read from
 *   its snapshots, and the old trades would otherwise linger in Activities and income).
 * - Away from HOLDINGS: nothing is deleted. Wealthfolio reads a TRANSACTIONS account from its
 *   activities and keeps the old snapshots aside, unread, for a switch back
 *   (`snapshot_service.rs` `is_read`). It would not let them be deleted anyway: a snapshot of an
 *   account with a provider id can only be deleted when its date is invalid, so the delete failed
 *   on every try and the backfill never started.
 */
export async function clearAccountData(
  ctx: AddonContext,
  connectionId: string,
  accountId: string,
  mode: T212TrackingMode,
): Promise<string> {
  let note: string;
  if (mode === "HOLDINGS") {
    note =
      "Kept the Holdings snapshots: Wealthfolio ignores them in Transactions mode and reads them " +
      "again if you switch back.";
  } else {
    const activities = await ctx.api.activities.getAll(accountId);
    const ids = activities.map((a) => a.id).filter((id): id is string => Boolean(id));
    // Deleting half of a linked transfer deletes the other half, so the bank's (or the Cash ISA's)
    // half is unlinked first. Card funding goes whole: half of it would unbalance the card account.
    const cards = new Set(
      (await ctx.api.accounts.getAll())
        .filter((a) => a.provider === PROVIDER && a.providerAccountId?.endsWith("-card"))
        .map((a) => a.id),
    );
    await releaseTransfers(ctx, activities, (other) => cards.has(other.accountId));
    // One call: deleting one leg of a linked pair deletes the other, so the two must not fall into
    // different calls (the second would name a row that is gone and be refused). 2,000 rows take
    // about 1.4 s on the real host.
    if (ids.length > 0) {
      const res = await ctx.api.activities.saveMany({ deleteIds: ids });
      const errors = (res as { errors?: { message: string }[] } | undefined)?.errors ?? [];
      if (errors.length > 0) throw new Error(errors.map((e) => e.message).join("; "));
    }
    note = `Deleted ${ids.length} Transactions-mode activities.`;
  }
  await resetSyncState(ctx, connectionId);
  return note;
}

/** Builds the API-client config for one connection from the shared settings. */
export function connectionConfig(settings: T212Settings, conn: T212Connection): T212Config {
  return { env: settings.env, secretKey: authSecretKey(conn.id) };
}

// --- per-connection sync state -------------------------------------------

/**
 * Whether a connection is an Invest or a Stocks ISA account. Trading 212's API doesn't say,
 * so it is chosen when connecting; connections carried over from v1 have no choice recorded
 * and are recognised by name ("Trading 212 (ISA)", "My ISA", …).
 */
export function connectionKind(conn: Pick<T212Connection, "kind" | "name">): "invest" | "isa" {
  return conn.kind ?? (/\bisa\b/i.test(conn.name) ? "isa" : "invest");
}

export const kindLabel = (kind: "invest" | "isa") => (kind === "isa" ? "Stocks ISA" : "Invest");

/**
 * The card account a connection's card spending is currently synced into: only while card
 * extraction is on, and never for a Stocks ISA (no card; an older version could still have
 * recorded one).
 */
export function activeCardAccountId(
  conn: T212Connection,
  settings: Pick<T212Settings, "extractCard"> | null | undefined,
): string | undefined {
  return cardEnabled(conn, settings) ? conn.cardAccountId : undefined;
}

/**
 * Whether card spending is synced for this connection: its own choice (Edit panel) when it made
 * one, else the shared setting. Never for a Stocks ISA.
 */
export function cardEnabled(
  conn: Pick<T212Connection, "kind" | "name" | "card">,
  settings: Pick<T212Settings, "extractCard"> | null | undefined,
): boolean {
  if (connectionKind(conn) === "isa") return false;
  return conn.card ?? settings?.extractCard === true;
}

export async function getSyncState(
  ctx: AddonContext,
  id: string,
): Promise<ConnectionSyncState> {
  return store(ctx).get<ConnectionSyncState>(syncKey(id), { lastSync: null, importedRefs: [] });
}

async function patchSyncState(
  ctx: AddonContext,
  id: string,
  patch: Partial<ConnectionSyncState>,
): Promise<void> {
  const state = await getSyncState(ctx, id);
  await store(ctx).set(syncKey(id), { ...state, ...patch });
}

export function setLastSync(ctx: AddonContext, id: string, iso: string | null): Promise<void> {
  return patchSyncState(ctx, id, { lastSync: iso });
}

export function setBackfillCheckpoint(
  ctx: AddonContext,
  id: string,
  iso: string | null,
): Promise<void> {
  return patchSyncState(ctx, id, { backfillCheckpoint: iso });
}

export function setBackfillStartedAt(
  ctx: AddonContext,
  id: string,
  iso: string | null,
): Promise<void> {
  return patchSyncState(ctx, id, { backfillStartedAt: iso });
}

export function setCardLastSync(ctx: AddonContext, id: string, iso: string): Promise<void> {
  return patchSyncState(ctx, id, { cardLastSync: iso });
}

export function setVerification(
  ctx: AddonContext,
  id: string,
  verification: ConnectionSyncState["verification"],
): Promise<void> {
  return patchSyncState(ctx, id, { verification });
}

/** A value's size in storage (UTF-8 bytes of its JSON). */
function storedBytes(raw: string): number {
  return typeof TextEncoder === "undefined" ? raw.length : new TextEncoder().encode(raw).length;
}

/**
 * Writes JSON to storage, refusing a value over the cap here with a message naming the key: the
 * host's own refusal ("too large to sync across devices") says nothing about which value it was.
 */
async function setSized<T>(ctx: AddonContext, key: string, value: T): Promise<void> {
  const raw = JSON.stringify(value);
  const bytes = storedBytes(raw);
  if (bytes > MAX_STORED_BYTES) {
    throw new Error(`Cannot store ${key}: ${bytes} bytes is over the ${MAX_STORED_BYTES}-byte limit for one value.`);
  }
  await ctx.api.storage.set(key, raw);
}

/**
 * A 32-bit hash that spreads ids over the shards the same way every time: FNV-1a, then murmur3's
 * finalizer. FNV-1a alone leaves the low bits (the ones a modulo reads) poorly mixed for ids that
 * differ only in a few digits, which put a fifth of 20,000 sequential ids into one shard.
 */
function hash32(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35) >>> 0;
  h ^= h >>> 16;
  return h >>> 0;
}
const shardOf = (ref: string) => hash32(ref) % REF_SHARDS;
const allShards = () => Array.from({ length: REF_SHARDS }, (_, i) => i);

/**
 * The ids of the rows this connection has imported, read from their shards. Ids an older version
 * kept inside the sync state (one value that outgrew the host's cap) are moved into the shards
 * the first time they are read.
 */
export async function getImportedRefs(ctx: AddonContext, id: string): Promise<Set<string>> {
  const out = new Set<string>();
  const shards = await Promise.all(allShards().map((i) => store(ctx).get<string[]>(refsKey(id, i), [])));
  for (const shard of shards) for (const r of shard) out.add(r);
  const state = await getSyncState(ctx, id);
  if (state.importedRefs?.length) {
    for (const r of state.importedRefs) out.add(r);
    await addImportedRefs(ctx, id, state.importedRefs);
    await patchSyncState(ctx, id, { importedRefs: [] });
  }
  return out;
}

/** Records ids as imported. Only the shards that gain an id are rewritten. */
export async function addImportedRefs(ctx: AddonContext, id: string, refs: string[]): Promise<void> {
  if (refs.length === 0) return;
  const byShard = new Map<number, string[]>();
  for (const r of refs) byShard.set(shardOf(r), [...(byShard.get(shardOf(r)) ?? []), r]);
  for (const [shard, add] of byShard) {
    const have = await store(ctx).get<string[]>(refsKey(id, shard), []);
    const set = new Set(have);
    for (const r of add) set.add(r);
    if (set.size > have.length) await setSized(ctx, refsKey(id, shard), [...set]);
  }
}

/** Forgets every imported id, so the next sync reads the rows again (the account's own rows are deduped by content). */
export async function clearImportedRefs(ctx: AddonContext, id: string): Promise<void> {
  for (const i of allShards()) await store(ctx).delete(refsKey(id, i));
  const state = await getSyncState(ctx, id);
  if (state.importedRefs?.length) await patchSyncState(ctx, id, { importedRefs: [] });
}

/** What a dividend row says about a position: it was paid on `shares` on `day`. */
export interface DividendShare {
  isin: string;
  day: string;
  shares: number;
}

/**
 * The dividend share counts kept for a connection, by ISIN, from their own key. Counts 2.6.1 kept
 * in the sync state are moved there the first time they are read.
 */
export async function getDividendShares(ctx: AddonContext, id: string): Promise<Record<string, [string, number][]>> {
  const own = await store(ctx).get<Record<string, [string, number][]>>(dividendsKey(id), {});
  const state = await getSyncState(ctx, id);
  if (!state.dividendShares) return own;
  const merged = mergeDividends(own, state.dividendShares);
  await setSized(ctx, dividendsKey(id), merged);
  const { dividendShares: _moved, ...rest } = state;
  await store(ctx).set(syncKey(id), rest);
  return merged;
}

function mergeDividends(
  into: Record<string, [string, number][]>,
  more: Record<string, [string, number][]>,
): Record<string, [string, number][]> {
  const out: Record<string, [string, number][]> = { ...into };
  for (const [isin, rows] of Object.entries(more)) {
    const list = (out[isin] = [...(out[isin] ?? [])]);
    for (const [d, n] of rows) if (!list.some(([d2, n2]) => d2 === d && n2 === n)) list.push([d, n]);
  }
  return out;
}

/** Adds dividend share counts to what is kept for a connection (a pair already held is not repeated). */
export async function addDividendShares(ctx: AddonContext, id: string, entries: DividendShare[]): Promise<void> {
  if (entries.length === 0) return;
  const have = await getDividendShares(ctx, id);
  const more: Record<string, [string, number][]> = {};
  for (const e of entries) (more[e.isin] ??= []).push([e.day, e.shares]);
  const merged = mergeDividends(have, more);
  const count = (r: Record<string, unknown[]>) => Object.values(r).reduce((n, l) => n + l.length, 0);
  if (count(merged) > count(have)) await setSized(ctx, dividendsKey(id), merged);
}

/**
 * The UI's reset of one connection's sync state: under the sync lock, so a running sync cannot save
 * its watermark over it. Rejects with a `SyncBusyError`, and resets nothing, while a sync or import
 * runs. Never call it inside a locked run (it would refuse itself): there use {@link resetSyncState}.
 */
export function resetConnectionSyncState(ctx: AddonContext, id: string): Promise<void> {
  return lock.run(ctx, (locked) => resetSyncState(locked, id));
}

/** Deletes what the sync keeps for a connection. Unlocked: for code that already runs under the lock (and tests). */
export async function resetSyncState(ctx: AddonContext, id: string): Promise<void> {
  await store(ctx).delete(syncKey(id));
  for (const i of allShards()) await store(ctx).delete(refsKey(id, i));
  await store(ctx).delete(dividendsKey(id));
  await store(ctx).delete(refusedKey(id));
  // Its log would describe a watermark that no longer exists.
  await store(ctx).delete(lastResultKey(id));
}

// --- the last sync's result, kept so the dashboard still shows it after a reload ------------

/** Most of a saved result's size: the log is cut to fit well inside one storage value. */
const MAX_RESULT_BYTES = 120_000;
const MAX_LOG_LINE = 600;

/** A copy of `result` small enough to store: long lines cut, and the middle of a long log dropped. */
export function fitResult(result: SyncResult): SyncResult {
  const cut = (l: string) => (l.length > MAX_LOG_LINE ? `${l.slice(0, MAX_LOG_LINE)}…` : l);
  let log = result.log.map(cut);
  let out: SyncResult = { ...result, log };
  const size = () => storedBytes(JSON.stringify(out));
  // Keep the start (what the sync set out to do) and the end (how it finished).
  let keep = 600;
  while (size() > MAX_RESULT_BYTES && keep > 20) {
    if (log.length > keep) {
      const head = Math.floor(keep / 4);
      const tail = keep - head;
      log = [...log.slice(0, head), `… ${log.length - keep} log lines left out to fit the saved copy …`, ...log.slice(-tail)];
      out = { ...result, log };
    }
    keep = Math.floor(keep / 2);
  }
  if (out.verification && out.verification.mismatches.length > 50) {
    out = { ...out, verification: { ...out.verification, mismatches: out.verification.mismatches.slice(0, 50) } };
  }
  return out;
}

/** Most steps of the activity feed kept (each is one short line), so the saved value stays small. */
const MAX_SAVED_STEPS = 200;

/** Remembers the last sync's activity feed. Best effort. */
export async function saveLastSteps(ctx: AddonContext, steps: SyncStepLike[]): Promise<void> {
  try {
    await setSized(ctx, KEYS.lastSteps, steps.slice(-MAX_SAVED_STEPS));
  } catch {
    /* best effort */
  }
}

/** The saved activity feed, or none. */
export async function loadLastSteps(ctx: AddonContext): Promise<SyncStepLike[]> {
  const v = await store(ctx).get<unknown>(KEYS.lastSteps, []);
  return Array.isArray(v) ? (v.filter((x) => x && typeof x === "object" && typeof (x as SyncStepLike).message === "string") as SyncStepLike[]) : [];
}

export type SyncStepLike = { phase: string; message: string; ts: string; status: "active" | "done"; current?: number; total?: number };

/** Remembers a connection's last sync result. Best effort: a storage failure must not fail the sync. */
export async function saveLastResult(ctx: AddonContext, id: string, result: SyncResult): Promise<void> {
  try {
    await setSized(ctx, lastResultKey(id), fitResult(result));
  } catch {
    /* best effort */
  }
}

/** The saved results of these connections (the ones that have one), or none. */
export async function loadLastResults(ctx: AddonContext, ids: string[]): Promise<SyncResult[]> {
  const out: SyncResult[] = [];
  for (const id of ids) {
    const r = await store(ctx).get<Partial<SyncResult> | null>(lastResultKey(id), null);
    if (r && typeof r === "object" && Array.isArray(r.log) && typeof r.imported === "number") out.push(r as SyncResult);
  }
  return out;
}

// --- shared symbol map (account-independent) -----------------------------

export async function getSymbolMap(ctx: AddonContext): Promise<Record<string, string>> {
  return store(ctx).get<Record<string, string>>(KEYS.symbolMap, {});
}

export async function setSymbolMap(
  ctx: AddonContext,
  map: Record<string, string>,
): Promise<void> {
  await store(ctx).set(KEYS.symbolMap, map);
}

// --- one-time migration: v1 (everything in the keyring) → v2 --------------

/** v1 connection record as stored in the keyring: credentials inline. */
interface V1Connection extends Omit<T212Connection, "keyIdLast4" | "needsCredentials"> {
  apiKey?: string;
  apiSecret?: string;
}

/** v1 shared settings (the proxy URL is dropped; everything else carries over). */
interface V1Settings extends Partial<T212Settings> {
  proxyUrl?: string;
}

/** The pre-multi-account single-key layout. */
interface V1LegacyConfig {
  proxyUrl?: string;
  env?: T212Env;
  apiKey?: string;
  apiSecret?: string;
}

export interface MigrationReport {
  /** True when any v1 data was found and moved. */
  migrated: boolean;
  /** Connections kept but flagged `needsCredentials` (legacy single-key, no secret). */
  needsCredentials: number;
}

/**
 * Moves the v1 layout to v2 and deletes what it moved. Idempotent and crash-safe: every
 * write is skipped when the destination already has a value, and the v1 secrets that act
 * as the "not yet migrated" marker (`t212_connections`, then `t212_settings`) are deleted
 * last, so an interrupted run simply redoes the remaining steps.
 *
 *  - connections list → storage, WITHOUT the key/secret (keeps a masked last-4 of the key ID)
 *  - key ID + secret → secret `t212_auth_<id>` as base64(`keyId:secret`)
 *  - connections with only a legacy single key (no secret) → kept, flagged `needsCredentials`
 *  - shared settings (minus `proxyUrl`), per-connection sync state, symbol map → storage
 *  - the even older single-account layout (`t212_config` + `t212_account_id`) is folded in too
 */
export async function migrateV1ToV2(ctx: AddonContext): Promise<MigrationReport> {
  const keyring = vault(ctx);
  const db = store(ctx);
  const report: MigrationReport = { migrated: false, needsCredentials: 0 };

  // Superseded symbol caches are simply dropped.
  for (const k of V1_KEYS.oldSymbolMaps) await ctx.api.secrets.delete(k);

  let v1Settings = await keyring.get<V1Settings | null>(V1_KEYS.settings, null);
  let v1Conns = await keyring.get<V1Connection[]>(V1_KEYS.connections, []);
  let legacySingle = false;

  // Even older layout: a single key/secret + account id, no connections list.
  if (v1Conns.length === 0 && !v1Settings && (await db.get<T212Connection[]>(KEYS.connections, [])).length === 0) {
    const legacy = await keyring.get<V1LegacyConfig | null>(V1_KEYS.legacyConfig, null);
    const legacyAccountId = await ctx.api.secrets.get(V1_KEYS.legacyAccountId);
    if (legacy && legacyAccountId) {
      const id = randomId();
      v1Conns = [
        {
          id,
          name: "Trading 212 (Invest)",
          apiKey: legacy.apiKey,
          apiSecret: legacy.apiSecret,
          accountId: legacyAccountId,
        },
      ];
      v1Settings = { env: legacy.env ?? "live" };
      legacySingle = true;
      const lastSync = await keyring.get<string | null>(V1_KEYS.legacyLastSync, null);
      const importedRefs = await keyring.get<string[]>(V1_KEYS.legacyImportedRefs, []);
      await db.set(syncKey(id), { lastSync, importedRefs });
    }
  }

  if (v1Conns.length > 0) {
    report.migrated = true;
    const converted: T212Connection[] = [];
    for (const c of v1Conns) {
      const { apiKey, apiSecret, ...rest } = c;
      const hasCredentials = Boolean(apiKey && apiSecret);
      if (hasCredentials) {
        await ctx.api.secrets.set(authSecretKey(c.id), encodeCredentials(apiKey!, apiSecret!));
      } else {
        report.needsCredentials++;
      }
      converted.push({
        ...rest,
        keyIdLast4: apiKey ? keyIdLast4(apiKey) : undefined,
        needsCredentials: hasCredentials ? undefined : true,
      });
    }
    // Never overwrite a v2 list that already exists (partial earlier run).
    if ((await db.get<T212Connection[] | null>(KEYS.connections, null)) === null) {
      await db.set(KEYS.connections, converted);
    }
    // Sync state: copied when storage has none yet, then removed from the keyring.
    await migrateSecretsToStorage(ctx, v1Conns.map((c) => syncKey(c.id)));
  }

  if (v1Settings) {
    report.migrated = true;
    if ((await db.get<T212Settings | null>(KEYS.settings, null)) === null) {
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { proxyUrl: _proxyUrl, ...rest } = v1Settings;
      await db.set(KEYS.settings, { ...rest, env: rest.env ?? "live" });
    }
  }

  // Symbol map: not a secret.
  const movedMap = await migrateSecretsToStorage(ctx, [KEYS.symbolMap]);
  if (movedMap.length > 0) report.migrated = true;

  // Delete the moved v1 secrets — the connections list and settings (the markers) last.
  if (legacySingle) {
    for (const k of [V1_KEYS.legacyConfig, V1_KEYS.legacyAccountId, V1_KEYS.legacyLastSync, V1_KEYS.legacyImportedRefs]) {
      await ctx.api.secrets.delete(k);
    }
  }
  if (v1Conns.length > 0 && !legacySingle) await ctx.api.secrets.delete(V1_KEYS.connections);
  if (v1Settings && !legacySingle) await ctx.api.secrets.delete(V1_KEYS.settings);

  return report;
}

const migrations = new WeakMap<AddonContext, Promise<MigrationReport>>();

/**
 * Runs {@link migrateV1ToV2} at most once per add-on context and shares the result, so
 * the enable hook, the pages and the auto-sync scheduler can all `await` it before
 * reading storage. A failed run is forgotten so the next caller retries.
 */
export function ensureMigrated(ctx: AddonContext): Promise<MigrationReport> {
  let p = migrations.get(ctx);
  if (!p) {
    p = migrateV1ToV2(ctx).catch((err) => {
      migrations.delete(ctx);
      throw err;
    });
    migrations.set(ctx, p);
  }
  return p;
}
