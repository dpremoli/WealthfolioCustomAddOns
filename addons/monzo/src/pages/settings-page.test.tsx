import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { AddonRouteLocation } from "@wealthfolio/addon-sdk";
import { describe, expect, it } from "vitest";
import { KEY_EXPIRES_AT, KEY_LAST_SYNC, SECRET_ACCESS_TOKEN } from "../constants";
import { saveSettings } from "../lib/auth";
import { runExclusive } from "../lib/busy";
import { json, makeCtx } from "../test-utils";
import SettingsPage from "./settings-page";

async function renderConnected() {
  const t = makeCtx({ handler: async () => json(200, {}) });
  await saveSettings(t.ctx, {
    clientId: "oauth2client_abc",
    clientSecret: "mnzconf.sec",
    redirectUrl: "https://example.com/cb",
  });
  t.secrets.set(SECRET_ACCESS_TOKEN, "acc");
  t.storage.set(KEY_EXPIRES_AT, String(Date.now() + 3_600_000));
  t.storage.set(KEY_LAST_SYNC, JSON.stringify(new Date(Date.now() - 86_400_000).toISOString()));
  (t.ctx.api as unknown as { navigation: unknown }).navigation = { navigate: () => {} };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <SettingsPage ctx={t.ctx} location={{} as AddonRouteLocation} />
    </QueryClientProvider>
  );
  await screen.findByRole("button", { name: /Reset/ });
  return t;
}


describe("SettingsPage: Reset and Disconnect", () => {
  it("does not say the first sync is importing while a Reset holds the lock, and refuses a second press", async () => {
    const t = await renderConnected();
    let release!: () => void;
    let holder!: Promise<void>;
    act(() => {
      holder = runExclusive(t.ctx, () => new Promise<void>((r) => (release = r)));
    });
    // Reset is refused while something else holds the lock: calm, titled, and not "importing".
    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    const confirm = (await screen.findAllByRole("button", { name: "Reset" })).at(-1)!;
    fireEvent.click(confirm);
    await screen.findByText("Not reset");
    expect(screen.queryByText(/Importing your Monzo history/)).toBeNull();
    expect(screen.getByText(/already running/)).toBeTruthy();
    release();
    await act(async () => {
      await holder;
    });
  });

  it("shows no 'importing' text while Reset itself runs", async () => {
    const t = await renderConnected();
    const hostDelete = t.ctx.api.storage.delete;
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    t.ctx.api.storage.delete = async (k: string) => {
      if (k === KEY_LAST_SYNC) await hold;
      return hostDelete(k);
    };
    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    const confirm = (await screen.findAllByRole("button", { name: "Reset" })).at(-1)!;
    fireEvent.click(confirm);
    await waitFor(() => expect(screen.queryByText(/Importing your Monzo history/)).toBeNull());
    expect(screen.queryByText(/Importing your Monzo history/)).toBeNull();
    release();
    await screen.findByText(/Sync history cleared/);
  });
});
