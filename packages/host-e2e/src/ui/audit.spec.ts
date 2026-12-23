import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test, type Frame, type Page } from "@playwright/test";
import { useHost } from "../fixtures";
import { audit, type Check, type Finding } from "./audit";
import { openPage, setTheme } from "./open";
import { ADDONS, markers, pageKey, pages, type PageRef } from "./pages";
import { fillPage, seed } from "./seeds";
import { uiKnownIssues } from "./ui-known-issues";

// The design rules of `DESIGN.md` that a browser can decide, on every page of every add-on, in the real
// host with its real stylesheet: filled at 360px in light and dark and at 1280px in light, empty at 360px
// in light. Smoke and audit use hosts of their own, so the empty pages stay empty here too: empty runs
// before the seeds.
//
// One test, one host: a failing test restarts Playwright's worker, which starts a new host, and the
// pages would then be empty when they should be filled.
const host = useHost();

// Where the screenshots go. WF_E2E_SCREENS is for a run next to another Playwright run of this package,
// whose start empties `test-results/`.
const SCREENS = process.env.WF_E2E_SCREENS
  ? `${process.env.WF_E2E_SCREENS.replace(/\/*$/, "")}/`
  : fileURLToPath(new URL("../../test-results/screens/", import.meta.url));

const FAULTS = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>faults</title></head>
<body style="margin:0;background:#fff;color:#111;font:14px sans-serif">
  <div style="width:600px;height:10px"></div>
  <div style="width:60px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis">A very long account name</div>
  <p style="color:#aaa">Pale grey text on white</p>
  <button><svg width="16" height="16" aria-hidden="true"></svg></button>
  <input placeholder="Search accounts">
</body></html>`;

const CLEAN = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>clean</title></head>
<body style="margin:0;background:#fff;color:#111;font:14px sans-serif">
  <h1>Clean page</h1>
  <button>Choose file</button>
  <input type="file" hidden>
  <input type="file" class="hidden" style="display:none">
  <input type="hidden" name="token" value="x">
  <label for="name">Account name</label><input id="name" placeholder="My account">
  <input aria-label="Amount" placeholder="0.00">
  <div style="overflow-x:auto;width:300px"><table style="width:900px"><tr><td>A wide table scrolls inside its own card</td></tr></table></div>
</body></html>`;

test("the audit reports one finding of each kind on a page of deliberate faults, and none on a clean one", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await page.setContent(FAULTS);
  const faults = await audit(page.mainFrame());
  const count = (check: Check) => faults.filter((f) => f.check === check).length;
  expect(
    {
      "sideways-scroll": count("sideways-scroll"),
      "cut-off-text": count("cut-off-text"),
      contrast: count("contrast"),
      "no-name": count("no-name"),
      "no-label": count("no-label"),
    },
    JSON.stringify(faults)
  ).toEqual({ "sideways-scroll": 1, "cut-off-text": 1, contrast: 1, "no-name": 1, "no-label": 1 });

  await page.setContent(CLEAN);
  expect(await audit(page.mainFrame())).toEqual([]);
});

interface Look {
  state: "empty" | "filled";
  width: number;
  theme: "light" | "dark";
}

test("every page keeps the design rules", async ({ browser }) => {
  test.setTimeout(10 * 60_000);
  mkdirSync(SCREENS, { recursive: true });
  for (const addon of ADDONS) await host().installAddon(addon);

  const context = await browser.newContext({ timezoneId: "Europe/London", viewport: { width: 360, height: 800 } });
  const problems: string[] = [];
  const accepted = new Set<string>();

  const record = (p: PageRef, look: Look, findings: Finding[]) => {
    for (const f of findings) {
      const key = `${pageKey(p)} ${f.check}`;
      if (key in uiKnownIssues) {
        accepted.add(key);
        continue;
      }
      problems.push(`${pageKey(p)} ${f.check} at ${look.width}px, ${look.theme}, ${look.state}: ${f.what}`);
    }
  };

  const look = async (page: Page, p: PageRef, l: Look, screenshot: boolean) => {
    const marker = markers[pageKey(p)]?.[l.state];
    if (!marker) {
      problems.push(`${pageKey(p)}: no ${l.state} marker in pages.ts`);
      return;
    }
    const t0 = Date.now();
    try {
      const frame = await openPage(page, host(), p, marker);
      if (process.env.WF_E2E_TIMING) console.log(`${pageKey(p)} ${l.state} opened in ${Date.now() - t0} ms`);
      if (l.state === "filled") await fillPage(frame, p);
      await page.setViewportSize({ width: l.width, height: 800 });
      record(p, l, await audit(frame));
      if (screenshot) await shoot(page, frame, p, l);
      return frame;
    } catch (error) {
      problems.push(`${pageKey(p)} (${l.state}, ${l.width}px, ${l.theme}): ${error instanceof Error ? error.message : error}`);
    }
  };

  try {
    const page = await context.newPage();

    // Empty, before anything is seeded.
    await setTheme(host(), "light");
    for (const p of pages) await look(page, p, { state: "empty", width: 360, theme: "light" }, false);

    for (const addon of ADDONS) await seed(host(), addon);

    // Filled: light at 360px, then the same open page at 1280px (resizing needs no reload), then dark.
    for (const p of pages) {
      const frame = await look(page, p, { state: "filled", width: 360, theme: "light" }, true);
      if (!frame) continue;
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.waitForTimeout(150);
      const wide: Look = { state: "filled", width: 1280, theme: "light" };
      try {
        record(p, wide, await audit(frame));
        await shoot(page, frame, p, wide);
      } catch (error) {
        problems.push(`${pageKey(p)} (filled, 1280px, light): ${error instanceof Error ? error.message : error}`);
      }
    }
    await setTheme(host(), "dark");
    for (const p of pages) await look(page, p, { state: "filled", width: 360, theme: "dark" }, true);
  } finally {
    await context.close();
  }

  for (const key of Object.keys(uiKnownIssues)) {
    if (!accepted.has(key)) problems.push(`known issue that no longer occurs, delete it from ui-known-issues.ts: ${key}`);
  }
  expect(problems, "findings of the page checks").toEqual([]);
});

/** The whole page: the host scrolls the add-on inside its own frame, so the window is made as tall as the content. */
async function shoot(page: Page, frame: Frame, p: PageRef, l: Look) {
  const name = `${p.addon}${p.path === "/" ? "" : p.path.replace(/\//g, "-")}-${l.width}-${l.theme}.png`;
  const content = await frame.evaluate(() => document.documentElement.scrollHeight);
  await page.setViewportSize({ width: l.width, height: Math.min(Math.max(800, content + 160), 8000) });
  await page.screenshot({ path: `${SCREENS}${name}` });
  await page.setViewportSize({ width: l.width, height: 800 });
}
