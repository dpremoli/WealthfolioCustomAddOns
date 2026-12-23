import type { AddonContext } from "@wealthfolio/addon-sdk";
import { describe, expect, it } from "vitest";
import { judgeFake, unknownGapIds } from "./known-gaps";
import { makeHelpers, type Scenario } from "./scenarios";

const scenario: Scenario = {
  id: "demo",
  rule: "a made-up rule",
  expected: { stored: 1 },
  run: async () => ({ stored: 1 }),
};
const right = { value: { stored: 1 } };
const wrong = { value: { stored: 2 } };

describe("judging the fake host's answer", () => {
  it("passes the right answer when nothing is listed", () => {
    expect(() => judgeFake(scenario, right, {})).not.toThrow();
  });

  it("an unlisted disagreement fails", () => {
    expect(() => judgeFake(scenario, wrong, {})).toThrow(/demo.*differs from the real host/s);
  });

  it("a crash that is not listed fails", () => {
    expect(() => judgeFake(scenario, { threw: "boom" }, {})).toThrow(/demo.*boom/s);
  });

  it("a listed gap passes while the fake still gives the recorded answer", () => {
    const gaps = { demo: { reason: "r", fake: wrong } };
    expect(() => judgeFake(scenario, wrong, gaps)).not.toThrow();
  });

  it("a listed gap fails with good news when the fake gives the right answer", () => {
    const gaps = { demo: { reason: "r", fake: wrong } };
    expect(() => judgeFake(scenario, right, gaps)).toThrow(
      /Good news: demo is fixed.*known-gaps\.ts/s
    );
  });

  it("a listed gap fails when the fake gives yet another answer, or crashes differently", () => {
    const gaps = { demo: { reason: "r", fake: wrong } };
    expect(() => judgeFake(scenario, { value: { stored: 3 } }, gaps)).toThrow(/new way/);
    expect(() => judgeFake(scenario, { threw: "boom" }, gaps)).toThrow(/new way/);
  });

  it("a recorded crash passes only with that very message", () => {
    const gaps = { demo: { reason: "r", fake: { threw: "no spending API" } } };
    expect(() => judgeFake(scenario, { threw: "no spending API" }, gaps)).not.toThrow();
    expect(() => judgeFake(scenario, { threw: "another message" }, gaps)).toThrow(/new way/);
  });
});

describe("the gap list", () => {
  it("a gap for an unknown scenario id fails", () => {
    expect(() => unknownGapIds(["demo"], { demo: { reason: "r", fake: wrong } })).not.toThrow();
    expect(() => unknownGapIds(["demo"], { typo: { reason: "r", fake: wrong } })).toThrow(/typo/);
  });
});

describe("the refusal helper", () => {
  const h = makeHelpers({} as AddonContext, new Date("2026-12-23T12:00:00Z"));

  it("turns a host error into 'refused' and passes a value through", async () => {
    expect(await h.refused(Promise.reject(new Error("not allowed")))).toBe("refused");
    expect(await h.refused(Promise.resolve(7))).toBe(7);
  });

  it("a refusal helper doesn't hide a crash", async () => {
    await expect(h.refused(Promise.reject(new TypeError("x is not a function")))).rejects.toThrow(
      TypeError
    );
  });
});

describe("dates", () => {
  const h = makeHelpers({} as AddonContext, new Date("2026-12-23T23:30:00Z"));

  it("works dates out from one fixed today, in UTC", () => {
    expect(h.daysAgo(0)).toBe("2026-12-23");
    expect(h.daysAgo(30)).toBe("2026-11-23");
  });

  it("turns a stored date, whatever its type, back into days ago", () => {
    expect(h.ago("2026-12-20T00:00:00Z")).toBe(3);
    expect(h.ago(new Date("2026-12-20T00:00:00Z"))).toBe(3);
    expect(h.ago(h.daysAgo(5))).toBe(5);
  });
});
