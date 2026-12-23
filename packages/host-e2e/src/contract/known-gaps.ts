import { judgeKnown, sortedJson } from "@wf-addons/kit/testing";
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
    fake: { value: { getAll: "answered", getHoldings: "answered" } },
  },
  "import-links-transfer-pair": {
    reason:
      "the real host's import links a TRANSFER_OUT and a TRANSFER_IN of the same day and amount sent in one call; the fake never links on import (a test that needs a pair calls linkTransfer)",
    fake: { value: { sameCall: false, otherAmount: false, separateCalls: false } },
  },
  "rules-saved-once": {
    reason: "the fake has no spending API",
    fake: { threw: "ctx.api.spending is missing" },
  },
};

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
  if (sortedJson(outcome) !== sortedJson(correct)) {
    throw new Error(
      [
        `${s.id} differs from the real host (${s.rule}). Not a listed gap: fix the fake host, or list it in ${GAPS_FILE}.`,
        `  real host: ${sortedJson(correct)}`,
        `  fake host: ${sortedJson(outcome)}`,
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
