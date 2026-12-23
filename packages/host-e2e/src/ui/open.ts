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
