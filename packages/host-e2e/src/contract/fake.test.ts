import { FakeWealthfolio } from "@wf-addons/kit/testing";
import { describe, expect, it } from "vitest";
import { fakeHostGaps, judgeFake, unknownGapIds } from "./known-gaps";
import { runScenario, SCENARIO_TIMEOUT_MS, scenarios } from "./scenarios";

// The fake host is what every add-on test runs against, so it has to answer as the real host does.
// `expected` is what the pinned real host answers (real.spec.ts checks it there); a place where
// the fake differs is listed in known-gaps.ts with the wrong answer it gives today.
describe("the fake host answers as the real one", () => {
  it("every scenario has its own id", () => {
    const ids = scenarios.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("every known gap names a scenario", () => {
    expect(() =>
      unknownGapIds(
        scenarios.map((s) => s.id),
        fakeHostGaps
      )
    ).not.toThrow();
  });

  for (const s of scenarios) {
    // The runner's limit is longer than the scenario's own, so a hang reports "timed out", not the runner's.
    it(
      `${s.id}: ${s.rule}`,
      async () => {
        const outcome = await runScenario(s, new FakeWealthfolio([]).ctx);
        judgeFake(s, outcome);
      },
      SCENARIO_TIMEOUT_MS + 2000
    );
  }
});
