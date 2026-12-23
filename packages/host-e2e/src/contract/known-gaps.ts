import { judgeKnown } from "@wf-addons/kit/testing";
import type { Outcome, Scenario } from "./scenarios";

export const GAPS_FILE = "packages/host-e2e/src/contract/known-gaps.ts";

export interface Gap {
  reason: string;
  /** What the fake host answers today. A crash is listed by the message it throws. */
  fake: Outcome;
}

/**
 * Where the fake host differs from the real one, with the fake's present wrong answer. The test
 * passes while the fake still gives exactly that answer; the right answer fails it with good news
 * (delete the entry), and any other answer or crash fails it as a new problem.
 */
export const fakeHostGaps: Record<string, Gap> = {
  // PR #36 fixes these three (and adds unlinkTransfer): delete their entries at the rebase.
  "delete-linked-leg": {
    reason: "the fake deletes only the leg it is asked to; the real host deletes the pair",
    fake: { value: { left: 1, right: 0 } },
  },
  "linked-type-change": {
    reason:
      "the fake accepts a new type for a linked leg; the real host refuses and stores nothing",
    fake: { value: { refused: false, types: ["WITHDRAWAL"] } },
  },
  "unlink-then-delete": {
    reason: "the fake has no unlinkTransfer",
    fake: { threw: "activities.unlinkTransfer is not a function" },
  },
  "link-needs-transfer-types": {
    reason:
      "the fake links a WITHDRAWAL with a DEPOSIT; the real host wants TRANSFER_OUT and TRANSFER_IN",
    fake: { value: { withdrawalDeposit: "linked", transferOutIn: "linked" } },
  },
  "save-many-is-atomic": {
    reason:
      "the fake stores the good update of a call whose other update fails; the real host stores neither",
    fake: { value: { errors: 1, amountAfter: [9] } },
  },
  "delete-unknown-id": {
    reason: "the fake reports an unknown id as deleted; the real host has an entry in `errors`",
    fake: { value: { errors: [], deleted: 1 } },
  },
  "numbers-are-strings": {
    reason: "the fake's getAll answers numbers and a Date; the real host answers strings",
    fake: { value: { amount: "number", date: "object", daysAgo: 3 } },
  },
  "bad-date-stores-nothing": {
    reason: "the fake counts both rows of the call as skipped; the real host counts the bad one",
    fake: { value: { success: false, imported: 0, skipped: 2, stored: 0 } },
  },
  "undeclared-call": {
    reason:
      "the fake has no manifest, so it answers a call the real host's permission guard refuses",
    fake: { value: { getHoldings: "answered" } },
  },
  "rules-saved-once": {
    reason: "the fake has no spending API",
    fake: { threw: "ctx.api.spending is missing" },
  },
};

/** JSON with sorted keys, so two answers that differ only in key order are equal. */
const canon = (v: unknown): string =>
  JSON.stringify(v, (_k, x) =>
    x && typeof x === "object" && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1)))
      : x
  );

/** Throws unless the fake's `outcome` is the real host's answer, or the answer recorded for its gap. */
export function judgeFake(
  s: Scenario,
  outcome: Outcome,
  gaps: Record<string, Gap> = fakeHostGaps
): void {
  const correct: Outcome = { value: s.expected };
  const gap = gaps[s.id];
  if (gap) {
    judgeKnown({
      key: s.id,
      where: GAPS_FILE,
      reason: gap.reason,
      actual: outcome,
      today: gap.fake,
      correct,
    });
    return;
  }
  if (canon(outcome) !== canon(correct)) {
    throw new Error(
      [
        `${s.id} differs from the real host (${s.rule}). Not a listed gap: fix the fake host, or list it in ${GAPS_FILE}.`,
        `  real host: ${canon(correct)}`,
        `  fake host: ${canon(outcome)}`,
      ].join("\n")
    );
  }
}

/** Throws if a gap is listed for an id no scenario has (a typo, or a scenario that was renamed). */
export function unknownGapIds(ids: string[], gaps: Record<string, Gap> = fakeHostGaps): void {
  const unknown = Object.keys(gaps).filter((id) => !ids.includes(id));
  if (unknown.length > 0) {
    throw new Error(`${GAPS_FILE} lists scenarios that do not exist: ${unknown.join(", ")}`);
  }
}
