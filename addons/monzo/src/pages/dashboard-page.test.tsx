import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { AddonRouteLocation } from "@wealthfolio/addon-sdk";
import { describe, expect, it } from "vitest";
import { KEY_AUTO_SYNC_ERROR, KEY_EXPIRES_AT, KEY_LAST_SYNC } from "../constants";
import { runExclusive } from "../lib/busy";
import { makeCtx } from "../test-utils";
import DashboardPage from "./dashboard-page";

describe("DashboardPage", () => {
  it("shows a refusal as a calm status notice, and keeps the automatic sync warning visible with it", async () => {
    const t = makeCtx();
    t.storage.set(KEY_EXPIRES_AT, String(Date.now() + 3_600_000));
    t.storage.set(KEY_LAST_SYNC, JSON.stringify(new Date(Date.now() - 86_400_000).toISOString()));
    t.storage.set(
      KEY_AUTO_SYNC_ERROR,
      JSON.stringify({ at: new Date().toISOString(), message: "Monzo refused access" })
    );
    // Another tab holds the claim: the manual sync is refused.
    t.storage.set("monzo_sync_claim", JSON.stringify({ owner: "another-tab", at: Date.now(), n: 1 }));
    (t.ctx.api as unknown as { navigation: unknown }).navigation = { navigate: () => {} };
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <DashboardPage ctx={t.ctx} location={{} as AddonRouteLocation} />
      </QueryClientProvider>
    );

    await screen.findByText("Automatic sync failed");
    const button = (await screen.findByRole("button", { name: /Sync now/ })) as HTMLButtonElement;
    await waitFor(() => expect(button.disabled).toBe(false));
    fireEvent.click(button);

    const message = await screen.findByText(/already running in another tab or on another device/);
    expect(message.closest('[role="status"]'), "read out by screen readers").not.toBeNull();
    expect(screen.queryByText("Sync failed")).toBeNull();
    expect(screen.getByText("Automatic sync failed")).toBeTruthy();
  });

  it("says that a too-slow automatic sync tries again by itself, and shows Busy while an import holds the lock", async () => {
    const t = makeCtx();
    t.storage.set(KEY_EXPIRES_AT, String(Date.now() + 3_600_000));
    t.storage.set(KEY_LAST_SYNC, JSON.stringify(new Date(Date.now() - 86_400_000).toISOString()));
    t.storage.set(
      KEY_AUTO_SYNC_ERROR,
      JSON.stringify({ at: new Date().toISOString(), message: "Wealthfolio answered too slowly.", slow: true })
    );
    (t.ctx.api as unknown as { navigation: unknown }).navigation = { navigate: () => {} };
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <DashboardPage ctx={t.ctx} location={{} as AddonRouteLocation} />
      </QueryClientProvider>
    );

    expect(await screen.findByText(/answered too slowly\. It tries again by itself\./)).toBeTruthy();
    expect(screen.queryByText(/check the connection in Settings/)).toBeNull();

    let release!: () => void;
    const job = runExclusive(t.ctx, () => new Promise<void>((r) => (release = r)));
    const busy = (await screen.findByRole("button", { name: /Busy/ })) as HTMLButtonElement;
    expect(busy.disabled).toBe(true);
    await waitFor(() => expect(release).toBeDefined());
    release();
    await job;
    expect(await screen.findByRole("button", { name: /Sync now/ })).toBeTruthy();
  });
});
