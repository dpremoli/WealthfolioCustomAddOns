import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test, type Frame, type Page } from "@playwright/test";
import { useHost } from "../fixtures";
import { audit, type Check, type Finding, type Undecided } from "./audit";
import { openPage, setTheme, themeProblem } from "./open";
import { ADDONS, markers, pageKey, pages, type PageRef } from "./pages";
import { fillPage, seed } from "./seeds";
import { staleKnownIssues } from "./stale-issues";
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
  <p style="background:linear-gradient(#fff,#eee)">Text over a gradient</p>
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

  // Contrast axe cannot decide is no finding: it is counted, by axe's reason.
  const undecided: Undecided = {};
  await audit(page.mainFrame(), undecided);
  expect(undecided, "contrast axe could not decide on the faults page").toEqual({ bgGradient: 1 });

  await page.setContent(CLEAN);
  const none: Undecided = {};
  expect(await audit(page.mainFrame(), none)).toEqual([]);
  expect(none).toEqual({});
});

interface Look {
  state: "empty" | "filled";
  width: number;
  theme: "light" | "dark";
}

// Pages that failed to open, before the run stops and reports what it has: every page failing at 15 s each,
// 33 opens, would take 8 minutes and report nothing if the limit came first.
const MAX_UNOPENED = 3;

test("every page keeps the design rules", async ({ browser }) => {
  // About 2 to 2.5 minutes when it passes; the job (host.yml) has 10, which is for installing and pulling too.
  test.setTimeout(6 * 60_000);
  mkdirSync(SCREENS, { recursive: true });
  for (const addon of ADDONS) await host().installAddon(addon);

  const context = await browser.newContext({ timezoneId: "Europe/London", viewport: { width: 360, height: 800 } });
  const problems: string[] = [];
  const accepted = new Set<string>();
  const unopened = new Set<string>();
  // The looks each page was audited in: a known issue is called gone only for a page audited in every one.
  const audited = new Map<string, Set<string>>();
  const stopped = () => unopened.size >= MAX_UNOPENED;
  // Contrast axe could not decide, over every look (see `Undecided`): logged at the end, not a finding.
  const undecided: Undecided = {};

  const record = (p: PageRef, look: Look, findings: Finding[]) => {
    const seen = audited.get(pageKey(p)) ?? new Set<string>();
    audited.set(pageKey(p), seen.add(`${look.state} ${look.width}px ${look.theme}`));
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
    let frame: Frame;
    try {
      frame = await openPage(page, host(), p, marker);
    } catch (error) {
      unopened.add(pageKey(p));
      problems.push(`${pageKey(p)} (${l.state}, ${l.width}px, ${l.theme}): ${error instanceof Error ? error.message : error}`);
      return;
    }
    if (process.env.WF_E2E_TIMING) console.log(`${pageKey(p)} ${l.state} opened in ${Date.now() - t0} ms`);
    try {
      // A page that shows the wrong theme would be judged by the wrong colours, so it is not audited.
      const wrongTheme = await themeProblem(frame, l.theme);
      if (wrongTheme) {
        problems.push(`${pageKey(p)} (${l.state}, ${l.width}px, ${l.theme}): ${wrongTheme}`);
        return;
      }
      if (l.state === "filled") await fillPage(frame, p);
      await page.setViewportSize({ width: l.width, height: 800 });
      record(p, l, await audit(frame, undecided));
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
    for (const p of pages) {
      if (stopped()) break;
      await look(page, p, { state: "empty", width: 360, theme: "light" }, false);
    }

    if (!stopped()) for (const addon of ADDONS) await seed(host(), addon);

    // Filled: light at 360px, then the same open page at 1280px (resizing needs no reload), then dark.
    for (const p of pages) {
      if (stopped()) break;
      const frame = await look(page, p, { state: "filled", width: 360, theme: "light" }, true);
      if (!frame) continue;
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.waitForTimeout(150);
      const wide: Look = { state: "filled", width: 1280, theme: "light" };
      try {
        record(p, wide, await audit(frame, undecided));
        await shoot(page, frame, p, wide);
      } catch (error) {
        problems.push(`${pageKey(p)} (filled, 1280px, light): ${error instanceof Error ? error.message : error}`);
      }
    }
    await setTheme(host(), "dark");
    for (const p of pages) {
      if (stopped()) break;
      await look(page, p, { state: "filled", width: 360, theme: "dark" }, true);
    }
  } finally {
    await context.close();
  }

  const reasons = Object.entries(undecided).map(([why, n]) => `${why} ${n}`).join(", ");
  console.log(`axe could not decide the contrast of ${Object.values(undecided).reduce((a, b) => a + b, 0)} elements${reasons ? ` (${reasons})` : ""}`);

  if (stopped()) {
    // Pages never looked at would all show up as "known issue that no longer occurs".
    problems.unshift(
      `stopped early: ${unopened.size} pages failed to open (${[...unopened].join(", ")}); the rest were not looked at, so these are the findings so far`
    );
  } else {
    // Only for pages looked at in every look: one that failed to open, threw or showed the wrong theme
    // already has its problem above, and its known issue may only have gone unseen.
    for (const key of staleKnownIssues(Object.keys(uiKnownIssues), accepted, audited)) {
      problems.push(`known issue that no longer occurs, delete it from ui-known-issues.ts: ${key}`);
    }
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
