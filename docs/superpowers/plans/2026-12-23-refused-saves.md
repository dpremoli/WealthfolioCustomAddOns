# A refused save must not be counted as saved — implementation plan

Includes Task 12 of `2026-12-23-ci-and-ship-it.md` (the fake host's last differences in `saveMany` and
`linkTransfer`). Facts below were seen on throwaway 3.14.0 and 3.11.0 hosts.

## What the host does

| Case | 3.14.0 | 3.11.0 |
| --- | --- | --- |
| good update + unknown id | entry in `errors`, nothing stored | throws, nothing stored |
| good update + bad date | `errors`, nothing stored | same |
| good update + invalid type | throws, nothing stored | same |
| linked TRANSFER_OUT to WITHDRAWAL, or TRANSFER_IN to DEPOSIT | `errors`, names the row | accepted; breaks the link |
| linked TRANSFER_IN to CREDIT, or TRANSFER_OUT to DEPOSIT | throws, generic text | accepted |
| known + unknown `deleteIds` | `errors`, nothing deleted | same |
| delete one leg of a linked pair | `deleted` lists both legs | same |
| delete one leg of each of two pairs | all four rows go, and `deleted` lists all four | same |
| one call with both legs of 1,000 linked pairs | 2,000 deleted, no errors, 1.4 s | same, 1.3 s |
| SPLIT stored as 0.0096, its `amount` patched to 0.96 | stored as sent, asset kept; the holding goes from 0.096 to 9.6 | same |

- `saveMany` stores all of a call or none, on both versions, and refuses in two ways: `errors` or a throw. A
  throw names no row. `errors` can name a row we did not send (the linked counterpart) or none, so "every row
  not named in `errors`" is never a safe test.
- A throw can also be an unknown outcome (a timeout). Sending an **update** again is harmless; a **create** could be
  stored twice; a **delete** answers "not found". So only updates are retried.
- An update without `comment` clears it on 3.11.0. Other omitted fields are kept on both.
- `saveUpdates` as below, on 3.14.0: 10 rows that throw among 2,000 took 151 calls and 7 s, and saved 1,990; 500
  rows that all throw took 999 calls and 6 s.

## Callers

| Caller | Verdict |
| --- | --- |
| Monzo `importNew`, Revolut `importRows` | Fix: marks unsaved rows as saved in the ledger, so they are never retried |
| Monzo `stripRefTags` | Fix: wrong count, and one bad row blocks all |
| Trading 212 `healPennyRates` | Fix, and send `comment` |
| Trading 212 `use-sync.ts`, two deletes | Fix: ignores `errors`, logs "deleted"; the second can then fund the same card rows twice |
| Trading 212 `healSplitRatios` | Fix: adds a split, then ignores a refused delete and logs "Fixed" with both stored |
| Trading 212 `use-config.ts` (repair delete) | Leave: best effort, claims nothing |
| Trading 212 `clearAccountData` | Fix: deleted in chunks of 100, so the two legs of a linked pair in different chunks made the second call name a row the first had deleted, and all of it was refused with the account half deleted. One call now (2,000 rows took 1.4 s on the real host); it still checks `errors` and throws |
| Trading 212 `cash-isa-refs.ts`; Payslips; kit `move-match.ts` | Leave: each checks `errors` and treats the call as one unit. Calls that must stay together (linked pairs, update plus delete) are all here; none may use the retrying helper |

## Tasks

Order: 1 and 2, then 3, 4 and 5, then 6, then 7.

### Task 1: Kit helper

**Files:** new `packages/addon-kit/src/host-save.ts`, `host-save.test.ts`; exports in `index.ts`; `reconcile.ts`,
`reconcile.test.ts`.

```ts
export interface UnsavedUpdate { update: ActivityUpdate; reason: string }
/** Updates only: sending one again is harmless. Never for creates, deletes, or rows that must change together. */
export async function saveUpdates(
  saveMany: (req: ActivityBulkMutationRequest) => Promise<ActivityBulkMutationResult>,
  updates: ActivityUpdate[],
): Promise<{ saved: Set<string>; unsaved: UnsavedUpdate[] }>;   // saved: row ids
export function unsavedUpdatesNote(unsaved: UnsavedUpdate[]): string | undefined;
```

A work queue; new batches go to the end:
- Empty input makes no call. An id given twice is sent once, the last one.
- A call that returns with empty `errors`: all its rows are saved.
- `errors` names rows of this batch: those are unsaved, with their reason; send the rest again.
- A throw, or `errors` naming none of our rows: halve the batch. A batch of one is unsaved, with the reason.
- 20 s after the first refusal, no more calls: what is left is unsaved. This is the only limit.
- It never throws. Every row ends in exactly one list.

The note, exactly (not "the next sync": an incremental sync reads only recent transactions):

> Wealthfolio did not accept 2 changed rows, left as before and tried again when next read: WITHDRAWAL 2026-12-10
> 12 GBP (Move): Activity error: Invalid data: Unlink the transfer pair before changing its activity type (and 1 more)

"1 changed row" and no "(and …)" for one. `describeUnsaved` reads `date`, so pass it `date: update.activityDate`.

**A rewrite that was stored but not recorded.** The callers write the ledger once, after `saveUpdates`. If the tab
closes before that, or a call stores its rows and then throws, the row matches neither the ledger's old hash nor
any later change, and is never updated again. `reconcileWithLedger` repairs this: for an id the ledger holds for
this account with an old hash and no row, take an unclaimed row equal to what the source says now, and record the
new hash. It is a second pass, after the main loop over `desired` and on the rows that are left, so it never takes a
row that another transaction matches by content. Only for an id that appears once in `desired`, since a second
one's rewrite may still be pending, and only when the stored hash differs from the new one: otherwise a row the
user deleted on purpose would claim any identical row. A sync cut short has not moved its watermark, so the next
one reads the same rows.

**Tests** of `saveUpdates`, comparing `saved` with what the host stored:
- On `FakeWealthfolio` (after Task 2): a good row beside a linked leg changed to WITHDRAWAL (`errors`), to FEE (throws),
  and beside an unknown id: only the good row is saved.
- On a small in-memory host: all good is one call; a named bad row is two; 1 thrown bad row in 1,000 saves 999 in
  under 30 calls; 10 thrown in 2,000 saves 1,990; `errors` with an id we did not send, or none, still finds the bad
  row; all bad; an id given twice; the time limit (fake timers); a first call that stored its rows and then threw.
- The note's text, for one row and for two.

**Tests** of `reconcileWithLedger`: the ledger has the old hash and the account the new row: nothing is stale or
imported, the new hash is recorded, and the next change is stale. With the same id twice in `desired` and a rewrite
pending, the ledger does not change. A row deleted on purpose whose transaction is unchanged claims nothing. A
deleted row whose transaction changed does not take the row another transaction matches, so nothing is imported twice.

### Task 2: The fake host

**Files:** `packages/addon-kit/src/testing/fake-host.ts`, `fake-host.test.ts`; `packages/host-e2e/src/contract/known-gaps.ts`.

- `saveMany` checks everything, then applies all or nothing, as 3.14.0: an unknown update or delete id is an
  entry in `errors`; so is a linked OUT to WITHDRAWAL or IN to DEPOSIT; any other type change of a linked leg
  throws "The operation could not be completed."; the result has the full shape, with both legs in
  `deleted`, as objects with an `id` (the SDK's `Activity[]`), not bare ids.
- `linkTransfer` needs one TRANSFER_OUT and one TRANSFER_IN, in either order, and stores the pair as [out, in].
- Delete the gaps `link-needs-transfer-types`, `save-many-is-atomic` and `delete-unknown-id`.
- Four tests in `fake-host.test.ts` link a WITHDRAWAL with a DEPOSIT: give them transfer types. One of them,
  "refuses to change the type of a linked leg", expects the old message for FEE: split it into WITHDRAWAL
  (`errors`) and FEE (throws). Add: a good update with an unknown id stores nothing; a known id with an unknown
  one deletes nothing.

### Task 3: Monzo

**Files:** `addons/monzo/src/lib/sync.ts`, `csv-import.ts`; tests in `unsaved-rows.test.ts`.

- `importNew`: replace only the `if (stale.length > 0)` block. A ledger entry and the count need
  `saved.has(row.id)`. Remove `.catch(() => null)` and the early return.
- Optional `updateNote?: string` on `ImportOutcome`; `syncAll` logs it, `csv-import.ts` sends it through `onNote`.
- `stripRefTags` uses `saveUpdates`, returns `saved.size`, logs the note with `logger.warn`.
- Nothing near the forced import changes.

**Tests**, on the fake host: a changed comment beside a linked transfer whose transaction now maps to
WITHDRAWAL (refused in `errors`): the comment is stored, `updated` is 1, the linked row's ledger entry is
unchanged, and after unlinking the next import updates it. The same with FEE, which throws. The note shows in
the log and the CSV notes. `stripRefTags` with one refused row cleans the others and counts right.

### Task 4: Revolut

**Files:** `addons/revolut/src/lib/import.ts`, `unsaved-rows.test.ts`. The same block and field;
`importStatement` puts the note first in `notes`. The same first two tests, plus the note.

### Task 5: Trading 212

**Files:** `lib/minor-units.ts`, `lib/importer.ts`, `lib/split-repair.ts`, `hooks/use-sync.ts`, and their tests;
`overlap.test.ts`.

- `healPennyRates`: one `saveUpdates` call instead of its chunks; change `fxRate` in memory only for saved rows; keep
  the log line per trade; send `comment: row.comment ?? null`, with `comment?: string | null` added to `StoredTrade`.
- `healSplitRatios`: patch the wrong row's `amount` in place with `saveUpdates` (same currency, date and comment)
  instead of adding a split and deleting the old one, so the account never holds both. For a saved row, change
  `amount` in memory and log "Fixed"; for the others log "Could not fix" with the reason. If any was saved, set
  `importer.lastWriteAt`, so the check against Trading 212 waits for the recalculation, as it does today.
  If the account already holds the right split too (same symbol and day, amount within 1e-3 of the ratio; an earlier
  version's refused delete leaves this), delete the wrong row with `deleteRows` instead: patching it would apply the
  split twice. Catch a refusal and log it. Wrong rows for one split with no right one stored are the same case:
  rows of one symbol and day whose ratios are within 1e-3 of each other (relative, as for the right split; not by
  rounding, which a boundary would split) are one split, while really different splits stay apart. Keep and patch
  the first, delete the others the same way, and if that delete is refused patch none of that group, so it never ends
  with two right ones. A wrong row deleted because the right split is stored is logged "Fixed" and counted; an extra
  copy deleted because another wrong copy is kept is logged `Deleted an extra copy of the <symbol> split of <day>.`
  and not counted (the kept row's patch is the fix, and may still be refused). Any delete that was accepted also sets
  `importer.lastWriteAt`. Log what was stored before the amount is changed.
- `deleteRows` and a `healPennyRates` that fixed something (in `syncOne`) also set `importer.lastWriteAt`, for the
  same reason. The only other reader is `fundExistingCardRows`, which reloads both accounts when it is not 0: an
  extra reload only re-reads what the host holds.
- `clearAccountData` deletes in one call, like `deleteRows` (see the callers table).
- `ActivityImporter.deleteRows(ids): Promise<number>`: **one** call, no chunks, so two legs of a pair cannot fall into
  different calls. Throw if `errors` is not empty; otherwise forget every id in the answer's `deleted`, in every
  account it has read, and return how many there were. Both deletes in `fundExistingCardRows` use it, and log that
  number; their `catch` stays. If `refundTwins` picks legs of two pairs, the host deletes all four rows; as they are
  all forgotten, the funding step that follows adds the missing pair again.
- `fundExistingCardRows` starts with `importer.reload` of both accounts when `importer.lastWriteAt` is not 0: rows
  this sync stored are in the importer's view under the add-on's own ids, which the host does not know.

`overlap.test.ts` runs into that last bug: a delete of 25 such ids does nothing (Task 2's fake host refuses it),
is logged as done, and the spends are funded twice. Its known wrong answer becomes 159 rows and 0 duplicate keys (was 209 and 50; right is 109 and 0).
Update `WRONG` and its comment, and say why in the PR. The overlap itself stays a known bug.

**Tests:** one missing trade among good ones: the others are fixed and only they are counted; the update carries
the comment. A split is patched and keeps its id; a refused one logs no "Fixed", does not throw, and the next run
repairs it. With the wrong and the right split both stored, one is left and the holding is right. Two wrong rows
with ratios 0.9599999952 and 0.96 are one split, in either order (one is kept; if the delete is refused neither is
patched); a wrong 0.96 and a wrong 20 on one day stay two. An extra copy is logged as deleted, never "Fixed", and
only the patched row is counted, also when its patch is refused. A refused delete of orphaned funding never logs "deleted" and adds no second pair. `deleteRows`
forgets a linked partner it was not given, and nothing when refused. Two refund pairs on one day, linked crosswise,
end with one funding pair for the one refund left.

### Task 6: Contract scenarios and docs

**Files:** `packages/host-e2e/src/contract/scenarios.ts`, the CI spec, CLAUDE.md. (`host.yml` is done.)

- `refused-update-is-isolated`: the kit's own `saveUpdates` with two good rows and an unknown id saves exactly
  the two, on 3.14.0 (`errors`) and 3.11.0 (throws).
- `linked-type-change` also records how each change is refused: WITHDRAWAL in `errors`, CREDIT by throwing.
- `delete-linked-leg` also records that `deleted` lists both legs. New: `split-amount-patched`, a SPLIT's patched
  `amount` is stored as sent. Both hold on 3.11.0 too.
- The spec's "Weekly runs on 3.11.0" says two scenarios differ: there are four, as in `host.yml`.
- CLAUDE.md, one bullet: `saveMany` stores all of a call or none and refuses by `errors` or by throwing; use
  `saveUpdates` for independent updates; check `errors` for deletes and pairs; always send `comment`.

### Task 7: Versions

Patch bumps for Monzo, Revolut and Trading 212. None for Payslips: none of its code changes.

## Out of scope

- Ledger entries already wrong from earlier versions: they look the same as rows the user edited.
- A rewrite that was stored but not recorded, whose transaction then changes again before the next sync: no row
  matches the old or the new hash, and the ledger does not hold the one that was written.
- Editing one linked leg changes the other (both versions copy the comment, 3.14.0 also the date and amount). The
  fake host does not copy this.
- `refundTwins` choosing legs by position instead of by link: the balance comes out right, see Task 5.
- `convertAndLinkMoves` can say rows "are unlinked transfers now" when the conversion was refused.
- Moving Monzo's and Revolut's own `makeCtx` mocks to the fake host.
