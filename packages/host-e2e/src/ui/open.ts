import type { Frame, Page } from "@playwright/test";
import { openAddon } from "../fixtures";
import type { Host } from "../host";
import type { PageRef } from "./pages";

/**
 * Opens a page and waits for its marker, then for the "Loading…" and "Checking…" a page may still show
 * while a second query answers. A page that keeps one for more than 5 s is looked at as it is.
 */
export async function openPage(page: Page, host: Host, p: PageRef, marker: string): Promise<Frame> {
  const frame = await openAddon(page, host, p.addonId, p.path, marker);
  const busy = frame.getByText(/^(Loading…|Checking…)$/);
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline && (await busy.count().catch(() => 0)) > 0) await page.waitForTimeout(100);
  return frame;
}

/** Sets the host's theme ("light" or "dark"); pages pick it up when they load. */
export async function setTheme(host: Host, theme: "light" | "dark"): Promise<void> {
  await host.api("PUT", "/settings", { theme });
}

/**
 * Says what is wrong, or null, if the add-on's frame does not show `theme`. The host puts `light` or `dark`
 * on the frame's `<html>` and paints the page in that theme's background (3.14.0: `rgb(248, 248, 248)` and
 * `rgb(15, 15, 16)`). Both are looked at, so a host that ignored the setting, or a page that did not pick it
 * up, cannot pass a dark run on light pages.
 */
export async function themeProblem(frame: Frame, theme: "light" | "dark"): Promise<string | null> {
  const seen = await frame.evaluate(() => {
    const paint = (el: Element) => getComputedStyle(el).backgroundColor.match(/[\d.]+/g)?.map(Number) ?? [];
    // The body's background, or the root's when the body is transparent.
    const [r, g, b] = [document.body, document.documentElement].map(paint).find((c) => (c[3] ?? 1) > 0) ?? [];
    return {
      classes: document.documentElement.className,
      brightness: r === undefined || g === undefined || b === undefined ? null : (r + g + b) / 3 / 255,
    };
  });
  const classes = seen.classes.split(/\s+/);
  if (!classes.includes(theme) || classes.includes(theme === "dark" ? "light" : "dark"))
    return `asked for the ${theme} theme, but the frame's classes are "${seen.classes}"`;
  if (seen.brightness === null) return `asked for the ${theme} theme, but the frame has no background`;
  if (theme === "dark" ? seen.brightness > 0.3 : seen.brightness < 0.7)
    return `asked for the ${theme} theme, but the frame's background has a brightness of ${seen.brightness.toFixed(2)}`;
  return null;
}
