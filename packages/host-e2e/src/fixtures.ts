import { test, type Frame, type Page } from "@playwright/test";
import { removeStartedContainers, startHost, type Host } from "./host";

/** Starts a host in beforeAll and stops it in afterAll: one per spec file. */
export function useHost(): () => Host {
  let host: Host | undefined;
  test.beforeAll(async () => {
    host = await startHost();
  });
  // afterAll runs after a failed test too, so a failure does not leave a container behind. A start that
  // was cut short has no host to stop, so what this process started and did not stop goes as well.
  test.afterAll(async () => {
    try {
      await host?.stop();
    } finally {
      removeStartedContainers();
    }
  });
  return () => {
    if (!host) throw new Error("the host is not running: call it inside a test, not at load time");
    return host;
  };
}

/**
 * Like `useHost`, but a new host for every test, for tests that must not see what an earlier one left
 * (accounts, an add-on's saved mapping and ledger).
 */
export function useHostPerTest(): () => Host {
  let host: Host | undefined;
  test.beforeEach(async () => {
    host = await startHost();
  });
  test.afterEach(async () => {
    try {
      await host?.stop();
    } finally {
      host = undefined;
      removeStartedContainers();
    }
  });
  return () => {
    if (!host) throw new Error("the host is not running: call it inside a test, not at load time");
    return host;
  };
}

/**
 * The sandbox frame, once `marker` is visible in it. A page shows its heading before its data, so a
 * check that waits for the heading alone sees the loading skeleton: callers name text only the loaded
 * page has. Fails after 15 s, naming the marker.
 */
export async function openAddon(
  page: Page,
  host: Host,
  addonId: string,
  path: string,
  marker: string
): Promise<Frame> {
  const sub = path.replace(/^\/+/, "");
  await page.goto(`${host.url}/addons/${addonId}${sub ? `/${sub}` : ""}`);
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    for (const frame of page.frames()) {
      if (frame === page.mainFrame()) continue;
      const seen = await frame
        .getByText(marker)
        .first()
        .isVisible()
        .catch(() => false);
      if (seen) return frame;
    }
    await page.waitForTimeout(200);
  }
  throw new Error(
    `"${marker}" did not appear in the add-on frame of ${addonId}/${sub} within 15 s`
  );
}
