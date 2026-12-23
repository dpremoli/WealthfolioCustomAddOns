import { describe, expect, it } from "vitest";
import { LOOKS_PER_PAGE, staleKnownIssues } from "./stale-issues";

const all = (n = LOOKS_PER_PAGE) => new Set(Array.from({ length: n }, (_, i) => `look ${i}`));

describe("staleKnownIssues", () => {
  const known = ["a:/one cut-off-text", "b:/two contrast"];

  it("names a known issue that did not occur on a page every look of which was audited", () => {
    const audited = new Map([["a:/one", all()], ["b:/two", all()]]);
    expect(staleKnownIssues(known, new Set(["a:/one cut-off-text"]), audited)).toEqual(["b:/two contrast"]);
  });

  it("names nothing for a page with a look that was not audited (failed to open, threw, wrong theme)", () => {
    const audited = new Map([["a:/one", all()], ["b:/two", all(LOOKS_PER_PAGE - 1)]]);
    expect(staleKnownIssues(known, new Set(["a:/one cut-off-text"]), audited)).toEqual([]);
  });

  it("names nothing for a page that was never looked at", () => {
    expect(staleKnownIssues(known, new Set(), new Map())).toEqual([]);
  });

  it("names nothing for an issue that did occur", () => {
    const audited = new Map([["a:/one", all()], ["b:/two", all()]]);
    expect(staleKnownIssues(known, new Set(known), audited)).toEqual([]);
  });
});
