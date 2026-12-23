import { describe, expect, it } from "vitest";
import { afterOpen } from "./seeds";
import { markers, pageKey, pages } from "./pages";
import { uiKnownIssues } from "./ui-known-issues";

describe("the pages the UI checks look at", () => {
  it("reads the routes of all four add-ons from their manifests", () => {
    expect(pages.map(pageKey).sort()).toEqual(
      [
        "monzo:/",
        "monzo:/import",
        "monzo:/settings",
        "payslips:/",
        "payslips:/pension",
        "payslips:/settings",
        "payslips:/tax",
        "revolut:/",
        "revolut:/import",
        "trading212:/",
        "trading212:/settings",
      ].sort()
    );
  });

  it("has an empty and a filled marker for every page, and none for a page that is gone", () => {
    for (const p of pages) {
      expect(markers[pageKey(p)], `${pageKey(p)} needs markers in pages.ts`).toBeDefined();
      expect(markers[pageKey(p)].empty.trim()).not.toBe("");
      expect(markers[pageKey(p)].filled.trim()).not.toBe("");
    }
    expect(Object.keys(markers).sort()).toEqual(pages.map(pageKey).sort());
  });

  it("has a filled marker that a seed can show: a page that looks the same either way needs a chosen file", () => {
    for (const p of pages) {
      const m = markers[pageKey(p)];
      if (m.empty === m.filled && pageKey(p).endsWith("/import")) expect(afterOpen[pageKey(p)]).toBeDefined();
    }
  });

  it("lists known issues for pages that exist, with a reason", () => {
    const keys = new Set(pages.map(pageKey));
    const checks = ["sideways-scroll", "cut-off-text", "contrast", "no-name", "no-label"];
    for (const [key, reason] of Object.entries(uiKnownIssues)) {
      const [page, check] = key.split(" ");
      expect(keys.has(page as never), `${key}: no such page`).toBe(true);
      expect(checks).toContain(check);
      expect(reason.trim()).not.toBe("");
    }
  });
});
