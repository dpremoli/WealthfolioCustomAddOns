# A refused save must not be counted as saved — implementation plan

Includes Task 12 of `2026-12-23-ci-and-ship-it.md` (the fake host's last differences in `saveMany` and
`linkTransfer`). Facts below were seen on throwaway 3.14.0 and 3.11.0 hosts.

## What the host does

| Case | 3.14.0 | 3.11.0 |
| --- | --- | --- |
| good update + unknown id | entry in `errors`, nothing stored | throws, nothing stored |
| good update + bad date | `errors`, nothing stored | same |
| good update + invalid type | throws, nothing stored | same |
| linked TRANSFER_OUT to WITHDRAWAL | `errors`, names the row | accepted; breaks the link |
| linked TRANSFER_IN to CREDIT | throws, generic text | accepted |
| known + unknown `deleteIds` | `errors`, nothing deleted | same |

- `saveMany` stores all of a call or none, on both versions, and refuses in two ways: `errors` or a throw. A
  throw names no row. `errors` can name a row we did not send (the linked counterpart) or none, so "every row
  not named in `errors`" is never a safe test.
- A throw can also be an unknown outcome (a timeout). Sending an **update** again is harmless; a **create** could be
  stored twice; a **delete** answers "not found". So only updates are retried.
- An update without `comment` clears it on 3.11.0. Other omitted fields are kept on both.
- An accepted call costs about 1.2 ms a row, a refused one 0.27 ms.

## Callers

| Caller | Verdict |
| --- | --- |
| Monzo `importNew`, Revolut `importRows` | Fix: marks unsaved rows as saved in the ledger, so they are never retried |
| Monzo `stripRefTags` | Fix: wrong count, and one bad row blocks all |
| Trading 212 `healPennyRates` | Fix, and send `comment` |
| Trading 212 `use-sync.ts`, two deletes | Fix: ignores `errors`, logs "deleted"; the second can then fund the same card rows twice |
| Trading 212 `healSplitRatios` | Fix: ignores `errors`, logs "Fixed" while both splits are stored |
| Trading 212 `use-config.ts` (repair delete) | Leave: best effort, claims nothing |
| Trading 212 `clearAccountData`, `cash-isa-refs.ts`; Payslips; kit `move-match.ts` | Leave: each checks `errors` and treats the call as one unit. Calls that must stay together (linked pairs, update plus delete) are all here; none may use the retrying helper |

## Tasks

Order: 1 and 2, then 3, 4 and 5, then 6, then 7.

### Task 1: Kit helper

**Files:** new `packages/addon-kit/src/host-save.ts`, `host-save.test.ts`; exports in `index.ts`.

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
- Empty input makes no call.
- A call that returns with empty `errors`: all its rows are saved.
- `errors` names rows of this batch: those are unsaved, with their reason; send the rest again.
- A throw, or `errors` naming none of our rows: halve the batch. A batch of one is unsaved, with the reason.
- 60 s after starting, no more retries: what is left is unsaved. The first call is always made.
- It never throws. Every row ends in exactly one list.

The note: how many changed rows Wealthfolio did not accept, that they were left as they were, the first row
(reuse `describeUnsaved`) and its reason, and that they are tried again when next read. Not "the next sync": an
incremental sync reads only recent transactions.

**Tests**, against a small in-memory host, comparing `saved` with what it stored: all good is one call; a named
bad row is two; 1 thrown bad row in 1,000 saves 999 in under 30 calls; 10 thrown in 2,000 saves 1,990; `errors`
with an id we did not send, or none, still finds the bad row; all bad; the time limit (fake timers); a first
call that stored its rows and then threw stores nothing twice.

### Task 2: The fake host

**Files:** `packages/addon-kit/src/testing/fake-host.ts`, `fake-host.test.ts`; `packages/host-e2e/src/contract/known-gaps.ts`.

- `saveMany` checks everything, then applies all or nothing, as 3.14.0: an unknown update or delete id is an
  entry in `errors`; so is a linked OUT to WITHDRAWAL or IN to DEPOSIT; any other type change of a linked leg
  throws "The operation could not be completed."; the result has the full shape.
- `linkTransfer` needs one TRANSFER_OUT and one TRANSFER_IN, in either order, and stores the pair as [out, in].
- Delete the gaps `link-needs-transfer-types`, `save-many-is-atomic` and `delete-unknown-id`.
- Four tests in `fake-host.test.ts` link a WITHDRAWAL with a DEPOSIT: give them transfer types. Add: a good
  update with an unknown id stores nothing; a known id with an unknown one deletes nothing.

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

**Files:** `lib/minor-units.ts`, `lib/importer.ts`, `lib/split-repair.ts`, `hooks/use-sync.ts`, and their tests.

- `healPennyRates`: `saveUpdates` per chunk; change `fxRate` in memory only for saved rows; keep the log line per
  trade; send `comment: row.comment ?? null`.
- `ActivityImporter.deleteRows(ids)`: per chunk of 100, call `saveMany`, throw if `errors` is not empty, and
  only then forget those ids. Used by both deletes in `use-sync.ts` and by `healSplitRatios`.
- `healSplitRatios` catches the failure itself (`runSync` calls it without a `try`), logs that the corrected
  split was added but the wrong one is still there and will be tried again, and returns 0.

**Tests:** one missing trade among good ones: the others are fixed and only they are counted; the update carries
the comment; a refused delete of orphaned funding never logs "deleted" and adds no second pair; a refused split
delete logs no "Fixed", does not throw, and the next run repairs it; `deleteRows` forgets nothing from a
refused chunk.

### Task 6: Contract scenarios and docs

**Files:** `packages/host-e2e/src/contract/scenarios.ts`, the CI spec, CLAUDE.md. (`host.yml` is done.)

- `refused-update-is-isolated`: the kit's own `saveUpdates` with two good rows and an unknown id saves exactly
  the two, on 3.14.0 (`errors`) and 3.11.0 (throws).
- `linked-type-change` also records how each change is refused: WITHDRAWAL in `errors`, CREDIT by throwing.
- The spec's "Weekly runs on 3.11.0" says two scenarios differ: there are four, as in `host.yml`.
- CLAUDE.md, one bullet: `saveMany` stores all of a call or none and refuses by `errors` or by throwing; use
  `saveUpdates` for independent updates; check `errors` for deletes and pairs; always send `comment`.

### Task 7: Versions

Patch bumps for Monzo, Revolut and Trading 212. None for Payslips: none of its code changes.

## Out of scope

- Ledger entries already wrong from earlier versions: they look the same as rows the user edited.
- Editing one linked leg changes the other (both versions copy the comment, 3.14.0 also the date and amount). The
  fake host does not copy this.
- `convertAndLinkMoves` can say rows "are unlinked transfers now" when the conversion was refused.
- Moving Monzo's and Revolut's own `makeCtx` mocks to the fake host.
