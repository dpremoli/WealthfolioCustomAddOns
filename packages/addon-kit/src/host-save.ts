import type {
  ActivityBulkMutationRequest,
  ActivityBulkMutationResult,
  ActivityImport,
  ActivityUpdate,
} from "@wealthfolio/addon-sdk";
import { describeUnsaved } from "./host-import";

/**
 * Saving updates one call at a time, on Wealthfolio's `activities.saveMany`.
 *
 * A `saveMany` call stores all of its rows or none of them, and refuses in two ways: an entry in
 * `errors` (which can name a row we did not send, such as the linked counterpart of a leg, or none),
 * or a throw that names no row (and can also be an unknown outcome, such as a timeout). So one bad
 * row in a call must not cost the good ones their update.
 */

/** An update the host did not store, with its reason. */
export interface UnsavedUpdate {
  update: ActivityUpdate;
  reason: string;
}

/** After the first refusal, no call starts later than this. */
const GIVE_UP_AFTER_MS = 20_000;

type SaveMany = (req: ActivityBulkMutationRequest) => Promise<ActivityBulkMutationResult>;

interface Batch {
  rows: ActivityUpdate[];
  /** Why the call that split this batch was refused, if one was. */
  reason?: string;
}

/**
 * Sends `updates` and says which the host stored. Updates only: sending one again is harmless,
 * which a create (stored twice) and a delete (answers "not found") are not. Never use it for rows that
 * must change together (a linked pair, an update with a delete): call `saveMany` once for those.
 *
 * A work queue, new batches at the end. A call that returns no `errors` saved all its rows. `errors`
 * that name rows of the batch make those unsaved, and the rest is sent again. A throw, or `errors`
 * naming none of our rows, halves the batch; a batch of one is unsaved, with the reason. Once 20 s
 * have passed since the first refusal no more calls are made: what is left is unsaved. It never throws,
 * and every row ends in exactly one of the two lists.
 */
export async function saveUpdates(
  saveMany: SaveMany,
  updates: ActivityUpdate[],
): Promise<{ saved: Set<string>; unsaved: UnsavedUpdate[] }> {
  // An id given twice is sent once, the last one.
  const byId = new Map<string, ActivityUpdate>();
  for (const u of updates) byId.set(u.id, u);
  const saved = new Set<string>();
  const unsaved: UnsavedUpdate[] = [];
  const queue: Batch[] = byId.size > 0 ? [{ rows: [...byId.values()] }] : [];
  let firstRefusalAt: number | undefined;

  for (let batch = queue.shift(); batch; batch = queue.shift()) {
    if (firstRefusalAt !== undefined && Date.now() - firstRefusalAt >= GIVE_UP_AFTER_MS) {
      const reason = `${batch.reason ?? "refused"} (not tried again: the retries stopped after 20 seconds)`;
      unsaved.push(...batch.rows.map((update) => ({ update, reason })));
      continue;
    }
    let refusal: string;
    try {
      const answer = await saveMany({ updates: batch.rows });
      const errors = answer?.errors ?? [];
      if (errors.length === 0) {
        for (const u of batch.rows) saved.add(u.id);
        continue;
      }
      const named = new Map<string, string>();
      for (const e of errors) if (e.id !== undefined && !named.has(e.id)) named.set(e.id, e.message);
      const ours = batch.rows.filter((u) => named.has(u.id));
      firstRefusalAt ??= Date.now();
      if (ours.length > 0) {
        for (const update of ours) unsaved.push({ update, reason: named.get(update.id)! });
        const rest = batch.rows.filter((u) => !named.has(u.id));
        if (rest.length > 0) queue.push({ rows: rest });
        continue;
      }
      refusal = errors[0]!.message;
    } catch (e) {
      firstRefusalAt ??= Date.now();
      refusal = errText(e);
    }
    if (batch.rows.length === 1) {
      unsaved.push({ update: batch.rows[0]!, reason: refusal });
      continue;
    }
    const half = Math.ceil(batch.rows.length / 2);
    queue.push({ rows: batch.rows.slice(0, half), reason: refusal }, { rows: batch.rows.slice(half), reason: refusal });
  }
  return { saved, unsaved };
}

/**
 * The note for updates the host did not store, or undefined when there are none. Not "the next sync":
 * an incremental sync reads only recent transactions, so a row is tried again when it is next read.
 */
export function unsavedUpdatesNote(unsaved: UnsavedUpdate[]): string | undefined {
  if (unsaved.length === 0) return undefined;
  const n = unsaved.length;
  const first = unsaved[0]!;
  const u = first.update;
  const activity = {
    activityType: u.activityType,
    date: u.activityDate,
    amount: u.amount,
    currency: u.currency,
    comment: u.comment,
  } as unknown as ActivityImport;
  return (
    `Wealthfolio did not accept ${n} changed ${n === 1 ? "row" : "rows"}, left as before and tried again ` +
    `when next read: ${describeUnsaved({ activity, reason: first.reason })}` +
    (n > 1 ? ` (and ${n - 1} more)` : "")
  );
}

function errText(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === "string") return e;
  try {
    return JSON.stringify(e);
  } catch {
    return String(e);
  }
}
