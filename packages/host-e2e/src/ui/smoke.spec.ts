import { expect, test } from "@playwright/test";
import { useHost } from "../fixtures";
import { ADDONS, markers, pageKey, pages } from "./pages";
import { openPage } from "./open";

// Every route of every add-on, empty, in the real host: one heading, no page error and no console
// error that names the add-on or comes from its own code. A host of its own, never seeded: `audit.spec.ts`
// has the filled pages.
//
// Measured on the pinned host (3.14.0) with the browser in a Docker Playwright server: this file takes
// about 35 s for its 11 pages, `audit.spec.ts` about 2.5 min, and both together, side by side on two
// workers, about 2 min 45 s from `playwright test src/ui` (the image is already pulled). The pages take
// 2 to 3 s each to open; Trading 212's take about 7 s, because their connection badge says "Checking…"
// for the 5 s `openPage` waits for it.
const host = useHost();

/** What the host logs about itself, whichever add-on is open. */
const HOST_NOISE = [/restore_sync_session/, /asm\.js/i];

test("every page shows one heading and logs no error of its own", async ({ browser }) => {
  test.setTimeout(30_000 + pages.length * 30_000);
  for (const addon of ADDONS) await host().installAddon(addon);

  const context = await browser.newContext({ timezoneId: "Europe/London", viewport: { width: 1280, height: 800 } });
  const problems: string[] = [];
  try {
    const page = await context.newPage();
    let errors: string[] = [];
    let current = "";
    page.on("pageerror", (e) => errors.push(`page error: ${e.message}`));
    page.on("console", (m) => {
      if (m.type() !== "error") return;
      const text = m.text();
      if (HOST_NOISE.some((re) => re.test(text) || re.test(m.location().url))) return;
      // The add-on's: the message names it (the host logs "Addon <id> ..."), or its own code logged it. The host
      // loads that code from `blob:` URLs (`blob:null/<uuid>`), so the script address never holds the id, and
      // the host's own code comes from `http(s)://.../assets/`.
      if (current && (text.includes(current) || m.location().url.startsWith("blob:")))
        errors.push(`console error: ${text}`);
    });

    for (const p of pages) {
      const marker = markers[pageKey(p)]?.empty;
      if (!marker) {
        problems.push(`${pageKey(p)}: no marker in pages.ts`);
        continue;
      }
      errors = [];
      current = p.addonId;
      try {
        const frame = await openPage(page, host(), p, marker);
        // A moment more for what the page logs after it has drawn.
        await page.waitForTimeout(500);
        const headings = await frame.locator("h1").count();
        if (headings !== 1) problems.push(`${pageKey(p)}: ${headings} h1 elements, expected 1`);
      } catch (error) {
        problems.push(`${pageKey(p)}: ${error instanceof Error ? error.message : error}`);
      }
      for (const e of errors) problems.push(`${pageKey(p)}: ${e}`);
    }
  } finally {
    await context.close();
  }
  expect(problems, "pages that failed the smoke check").toEqual([]);
});
