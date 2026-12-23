import type { AddonContext } from "@wealthfolio/addon-sdk";
import { describe, expect, it } from "vitest";
import { runScenario, type Scenario } from "./scenarios";

const ctx = {} as AddonContext;
const make = (run: Scenario["run"]): Scenario => ({ id: "demo", rule: "r", expected: null, run });

describe("running one scenario", () => {
  it("answers its value", async () => {
    expect(
      await runScenario(
        make(async () => ({ n: 1, gone: undefined })),
        ctx
      )
    ).toEqual({
      value: { n: 1 },
    });
  });

  it("a scenario that throws is its own result and does not throw", async () => {
    const out = await runScenario(
      make(async () => {
        throw new TypeError("x is not a function");
      }),
      ctx
    );
    expect(out).toEqual({ threw: "x is not a function" });
  });

  it("a scenario that hangs is 'timed out', and the next one still runs", async () => {
    const hang = make(() => new Promise(() => {}));
    expect(await runScenario(hang, ctx, { timeoutMs: 30 })).toEqual({ threw: "timed out" });
    expect(
      await runScenario(
        make(async () => 1),
        ctx
      )
    ).toEqual({ value: 1 });
  });
});
