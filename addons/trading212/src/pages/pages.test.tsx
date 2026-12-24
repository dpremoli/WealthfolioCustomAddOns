import { describe, it, expect, vi } from "vitest";
import { act, render, screen, waitFor, fireEvent, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AddonContext, AddonRouteLocation } from "@wealthfolio/addon-sdk";
import DashboardPage from "./dashboard-page";
import SettingsPage from "./settings-page";
import { CashIsaImport } from "../components/cash-isa-import";
import { lock } from "../lib/sync-lock";

function makeCtx(
  opts: { secrets?: [string, string][]; storage?: [string, string][]; accounts?: Record<string, unknown>[] } = {},
) {
  const secrets = new Map<string, string>(opts.secrets ?? []);
  const storage = new Map<string, string>(opts.storage ?? []);
  const kv = (m: Map<string, string>) => ({
    get: async (k: string) => m.get(k) ?? null,
    set: async (k: string, v: string) => void m.set(k, v),
    delete: async (k: string) => void m.delete(k),
  });
  const request = vi.fn(async () => ({ status: 200, headers: {}, body: JSON.stringify({ id: 1, currency: "GBP" }) }));
  const ctx = {
    api: {
      secrets: kv(secrets),
      storage: kv(storage),
      network: { request },
      accounts: {
        getAll: async () =>
          opts.accounts ?? [{ id: "acc-1", providerAccountId: "1", trackingMode: "TRANSACTIONS" }],
        create: vi.fn(async (input: Record<string, unknown>) => ({ id: "wf-new", ...input })),
      },
      activities: {
        getAll: async () => [],
        import: vi.fn(async (rows: unknown[]) => ({ summary: { imported: rows.length, skipped: 0 } })),
      },
      navigation: { navigate: vi.fn() },
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    },
  } as unknown as AddonContext;
  return { ctx, secrets, storage, request };
}

function renderPage(Page: typeof DashboardPage, ctx: AddonContext) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <Page ctx={ctx} location={{} as AddonRouteLocation} />
    </QueryClientProvider>,
  );
}

// A v1 install: keys + proxy URL in the keyring; one connection with key+secret, one legacy single key.
const V1 = (): [string, string][] => [
  ["t212_settings", JSON.stringify({ proxyUrl: "http://p", env: "demo" })],
  [
    "t212_connections",
    JSON.stringify([
      { id: "c1", name: "Invest", apiKey: "AKID1234", apiSecret: "shh", accountId: "acc-1" },
      { id: "c2", name: "Old ISA", apiKey: "LEGACY9876", accountId: "acc-2", kind: "isa" },
    ]),
  ],
];

// Base UI's switch builds a PointerEvent on click; jsdom has none.
window.PointerEvent ??= class extends MouseEvent {} as unknown as typeof PointerEvent;

describe("pages (smoke)", () => {
  it("settings: no proxy field, key ID + secret fields, flagged legacy connection surfaced", async () => {
    const { ctx, secrets } = makeCtx({ secrets: V1() });
    renderPage(SettingsPage, ctx);

    // Migrated connections render with masked last-4 and the legacy one is flagged.
    await waitFor(() => expect(screen.getByText("Old ISA")).toBeTruthy());
    expect(screen.getByText("••••1234")).toBeTruthy();
    expect(screen.getByText("••••9876")).toBeTruthy();
    expect(screen.getAllByText(/Needs a new API key/i).length).toBeGreaterThan(0);
    expect(screen.getByText(/old single API key, which Trading 212 no longer accepts/i)).toBeTruthy();

    expect(screen.queryByText(/proxy url/i)).toBeNull();
    expect(screen.getAllByText("API key ID").length).toBeGreaterThan(0);
    expect(screen.getAllByText("API secret").length).toBeGreaterThan(0);

    // Credentials were moved to the per-connection secret; nothing else is left in the keyring.
    expect(secrets.get("t212_auth_c1")).toBe(btoa("AKID1234:shh"));
    expect(secrets.has("t212_connections")).toBe(false);
  });

  it("settings: updating a flagged connection's credentials verifies then clears the flag", async () => {
    const { ctx, secrets, storage, request } = makeCtx({ secrets: V1() });
    renderPage(SettingsPage, ctx);
    await waitFor(() => expect(screen.getByText("Old ISA")).toBeTruthy());

    // The flagged row opens its Edit panel automatically; the add form has the same labels.
    const edit = screen.getByRole("form", { name: /Edit Old ISA/ });
    fireEvent.change(within(edit).getByLabelText("API key ID"), { target: { value: "NEWKEY5555" } });
    fireEvent.change(within(edit).getByLabelText("API secret"), { target: { value: "newsecret" } });
    fireEvent.click(within(edit).getByRole("button", { name: "Save changes" }));

    await waitFor(() => expect(secrets.get("t212_auth_c2")).toBe(btoa("NEWKEY5555:newsecret")));
    const conns = JSON.parse(storage.get("t212_connections")!);
    expect(conns.find((c: { id: string }) => c.id === "c2")).toMatchObject({ keyIdLast4: "5555" });
    expect(conns.find((c: { id: string }) => c.id === "c2").needsCredentials).toBeUndefined();
    expect(secrets.has("t212_auth_pending_c2")).toBe(false);
    // Verified against the live API via the broker with the temporary secret.
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({ auth: { type: "basic", secretKey: "t212_auth_pending_c2" } }),
    );
  });

  it("dashboard: banners connections that need credentials and cards render", async () => {
    const { ctx } = makeCtx({ secrets: V1() });
    renderPage(DashboardPage, ctx);

    await waitFor(() => expect(screen.getByText("Old ISA")).toBeTruthy());
    // Both the page notice and the connection card say a new API key is needed, and where.
    expect(screen.getAllByText(/needs? a new API key/i).length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText(/Settings → Edit/).length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText("Invest").length).toBeGreaterThan(0);
  });

  it("settings: Edit changes an account in place (type, card) without a new key", async () => {
    const { ctx, storage } = makeCtx({
      secrets: [["t212_auth_c1", btoa("AKIDABCD:s")]],
      storage: [
        ["t212_settings", JSON.stringify({ env: "live", extractCard: true })],
        [
          "t212_connections",
          JSON.stringify([{ id: "c1", name: "Trading 212 (Invest)", keyIdLast4: "ABCD", accountId: "acc-1", kind: "invest" }]),
        ],
      ],
      accounts: [{ id: "acc-1", name: "My Invest", providerAccountId: "1", trackingMode: "TRANSACTIONS" }],
    });
    renderPage(SettingsPage, ctx);
    // The row shows Wealthfolio's current account name, not the one saved at creation.
    await waitFor(() => expect(screen.getByRole("heading", { name: "My Invest" })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const form = screen.getByRole("form", { name: "Edit My Invest" });
    const card = within(form).getByRole("switch", { name: "Sync card spending" });
    expect(card.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(card);
    fireEvent.click(within(form).getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(within(form).getByRole("status").textContent).toMatch(/Saved/));
    const [conn] = JSON.parse(storage.get("t212_connections")!);
    expect(conn).toMatchObject({ id: "c1", kind: "invest", card: false, keyIdLast4: "ABCD" });
  });

  it("settings: an option is saved as soon as it is changed, and put back when it could not be", async () => {
    const { ctx, storage } = makeCtx({
      storage: [["t212_settings", JSON.stringify({ env: "live", autoSync: true, extractCard: false })]],
    });
    renderPage(SettingsPage, ctx);
    const auto = await screen.findByRole("switch", { name: "Automatic sync" });
    // It can be changed once the saved options have loaded.
    await waitFor(() => expect(auto.hasAttribute("data-disabled")).toBe(false));
    expect(auto.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(auto);
    await waitFor(() => expect(JSON.parse(storage.get("t212_settings")!).autoSync).toBe(false));
    expect(screen.queryByRole("button", { name: /Save settings/ })).toBeNull();

    vi.spyOn(ctx.api.storage, "set").mockRejectedValue(new Error("disk full"));
    fireEvent.click(auto);
    await waitFor(() => expect(screen.getByText("disk full")).toBeTruthy());
    expect(auto.getAttribute("aria-checked")).toBe("false");
  });

  it("settings: options can't be changed before the saved ones have loaded", async () => {
    const saved = { env: "demo", autoSync: true, extractCard: true, cardAccountType: "CREDIT_CARD", monthlyInterest: true };
    const { ctx, storage } = makeCtx({ storage: [["t212_settings", JSON.stringify(saved)]] });
    let load = () => {};
    const loading = new Promise<void>((resolve) => (load = resolve));
    const get = ctx.api.storage.get;
    vi.spyOn(ctx.api.storage, "get").mockImplementation(async (key) => {
      if (key === "t212_settings") await loading;
      return get(key);
    });
    renderPage(SettingsPage, ctx);
    // Still showing the defaults: saving one now would write the other defaults over the saved options.
    const auto = await screen.findByRole("switch", { name: "Automatic sync" });
    expect(auto.hasAttribute("data-disabled")).toBe(true);
    fireEvent.click(auto);
    load();
    const card = screen.getByRole("switch", { name: "Extract card transactions" });
    await waitFor(() => expect(card.getAttribute("aria-checked")).toBe("true"));
    expect(JSON.parse(storage.get("t212_settings")!)).toEqual(saved);
    fireEvent.click(auto);
    await waitFor(() => expect(JSON.parse(storage.get("t212_settings")!)).toEqual({ ...saved, autoSync: false }));
  });

  it("settings: the Cash ISA is added from several CSV exports, with no API key fields", async () => {
    const { ctx, storage } = makeCtx();
    renderPage(SettingsPage, ctx);
    await waitFor(() => expect(screen.getByText("Cash ISA")).toBeTruthy());
    fireEvent.click(screen.getByText("Cash ISA"));

    expect(screen.queryByPlaceholderText("API key ID")).toBeNull();
    // The name field appears once the Cash ISA lookup has found there is no account yet.
    expect(((await screen.findByPlaceholderText("Trading 212 Cash ISA")) as HTMLInputElement).value).toBe(
      "Trading 212 Cash ISA",
    );
    const input = screen.getByTestId("t212-cash-isa-files") as HTMLInputElement;
    expect(input.multiple).toBe(true);

    const header = "Action,Time (UTC),Notes,ID,Total,Currency (Total)";
    const a = "Deposit,2025-12-10 09:00:00+00:00,Bank Transfer,id-1,500.00,GBP";
    const b = "Interest on cash,2026-01-03 06:45:21+00:00,Interest on cash,id-2,1.50,GBP";
    // jsdom's File has no text(); the host's browser does.
    const csv = (name: string, rows: string[]) => {
      const body = [header, ...rows].join("\n");
      return Object.assign(new File([body], name, { type: "text/csv" }), { text: async () => body });
    };
    const files = [csv("2025.csv", [a]), csv("2026.csv", [a, b])];
    fireEvent.change(input, { target: { files } });

    await waitFor(() => expect(screen.getByText("2026.csv")).toBeTruthy());
    expect(screen.getByText("2025.csv")).toBeTruthy();
    // The deposit in both exports is imported once.
    fireEvent.click(screen.getByText("Import 2 rows"));
    await waitFor(() => expect(screen.getByText(/2 imported, 0 already there/)).toBeTruthy());
    expect(ctx.api.accounts.create).toHaveBeenCalledWith(
      expect.objectContaining({ name: "Trading 212 Cash ISA", accountType: "CASH" }),
    );
    expect(JSON.parse(storage.get("t212_cash_isa")!)).toMatchObject({ accountId: "wf-new" });
  });

  it("settings: ?add=cash-isa opens Add account on the Cash ISA", async () => {
    const { ctx } = makeCtx();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <SettingsPage ctx={ctx} location={{ search: "?add=cash-isa" } as AddonRouteLocation} />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("t212-cash-isa-files")).toBeTruthy());
  });

  const dashboardCtx = (extractCard: boolean) =>
    makeCtx({
      storage: [
        [
          "t212_connections",
          JSON.stringify([
            { id: "c1", name: "T212 Invest", keyIdLast4: "1234", accountId: "acc-1", kind: "invest", cardAccountId: "card-1" },
            // A stale card id on an ISA connection is not shown.
            { id: "c2", name: "T212 ISA", keyIdLast4: "5678", accountId: "acc-2", kind: "isa", cardAccountId: "card-2" },
          ]),
        ],
        ["t212_settings", JSON.stringify({ env: "live", extractCard })],
        ["t212_cash_isa", JSON.stringify({ accountId: "cash-isa", lastImport: "2026-10-01T10:00:00Z" })],
      ],
      accounts: [
        { id: "acc-1", providerAccountId: "1", trackingMode: "TRANSACTIONS" },
        { id: "acc-2", providerAccountId: "2", trackingMode: "TRANSACTIONS" },
        { id: "card-1", name: "T212 Invest Card", accountType: "CASH" },
        { id: "card-2", name: "T212 ISA Card", accountType: "CASH" },
        { id: "cash-isa", name: "My Cash ISA", accountType: "CASH" },
      ],
    });

  it("settings: saves the Cash ISA's bank reference, refuses one that isn't a number, and lists mismatches", async () => {
    const { ctx, storage } = dashboardCtx(false);
    storage.set("t212_cash_isa", JSON.stringify({ accountId: "cash-isa", refs: ["11112222"] }));
    storage.set(
      "t212_cash_isa_bankref_unmatched",
      JSON.stringify([{ id: "x", date: "2026-07-14T09:00:00.000Z", amount: 1000, currency: "GBP", direction: "to" }]),
    );
    renderPage(SettingsPage, ctx);
    const input = (await screen.findByLabelText(/Bank reference/)) as HTMLInputElement;
    expect(input.value).toBe("11112222");
    expect(screen.getByText(/If the same amount turns up in Invest or your Stocks ISA instead, the transfer is linked there \(Transactions mode only\)\./)).toBeTruthy();
    expect(screen.getByText(/£1,000\.00 on 14 Jul 2026/)).toBeTruthy();

    fireEvent.change(input, { target: { value: "Ref" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(await screen.findByText(/Not a bank reference: Ref/)).toBeTruthy();

    fireEvent.change(input, { target: { value: "12345678" } });
    expect(input.form).toBeNull(); // the host's frame blocks forms
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(JSON.parse(storage.get("t212_cash_isa")!).refs).toEqual(["12345678"]));
    expect(await screen.findByText(/Saved\. No new transfers to add/)).toBeTruthy();
  });

  it("dashboard: lists the card account and the Cash ISA next to the API connections", async () => {
    const { ctx } = dashboardCtx(true);
    renderPage(DashboardPage, ctx);

    await waitFor(() => expect(screen.getByText("My Cash ISA")).toBeTruthy());
    expect(screen.getByText("T212 Invest")).toBeTruthy();
    expect(screen.getByText("T212 ISA")).toBeTruthy();
    expect(screen.getByText("T212 Invest Card")).toBeTruthy();
    expect(screen.queryByText("T212 ISA Card")).toBeNull();
    expect(screen.queryByText("Import Cash ISA")).toBeNull();

    // The Cash ISA is imported right here, not on another page.
    fireEvent.click(screen.getByRole("button", { name: "Import CSV" }));
    expect(screen.getByRole("button", { name: "Choose CSV files" })).toBeTruthy();
    expect(ctx.api.navigation.navigate).not.toHaveBeenCalled();
  });

  it("dashboard: a finished sync that differs from Trading 212 is not called failed, and lists the differences", async () => {
    const { ctx } = makeCtx({
      storage: [
        ["t212_settings", JSON.stringify({ env: "live" })],
        ["t212_connections", JSON.stringify([{ id: "c1", name: "T212 Invest", keyIdLast4: "ABCD", accountId: "acc-1" }])],
        [
          "t212_last_result_c1",
          JSON.stringify({
            connectionId: "c1", accountId: "acc-1", accountName: "T212 Invest", imported: 1, duplicates: 0, unresolved: 0,
            breakdown: { BUY: 1 }, log: [], finishedAt: "2026-10-24T00:00:00.000Z",
            error: "Does not match Trading 212: 1 difference (see the log). First: Cash: 5 here, 0 there",
            verification: { ok: false, settled: true, positions: 2, checkedAt: "2026-10-24T00:00:00.000Z", mismatches: ["Cash: 5 here, 0 there"] },
          }),
        ],
      ],
      secrets: [["t212_auth_c1", btoa("AKIDABCD:s")]],
    });
    renderPage(DashboardPage, ctx);
    await waitFor(() => expect(screen.getByText("Synced, but it doesn't match Trading 212")).toBeTruthy());
    expect(screen.getByText("Cash: 5 here, 0 there")).toBeTruthy();
    expect(screen.queryByText("Sync failed")).toBeNull();
  });

  it("dashboard: a check saved before it ran is shown as not checked yet, with no differences", async () => {
    const { ctx } = makeCtx({
      storage: [
        ["t212_settings", JSON.stringify({ env: "live" })],
        ["t212_connections", JSON.stringify([{ id: "c1", name: "T212 Invest", keyIdLast4: "ABCD", accountId: "acc-1" }])],
        [
          "t212_sync_c1",
          JSON.stringify({
            lastSync: "2026-10-24T00:00:00.000Z",
            verification: { ok: false, settled: false, pending: true, positions: 0, checkedAt: "2026-10-24T00:00:00.000Z", mismatches: [] },
          }),
        ],
      ],
      secrets: [["t212_auth_c1", btoa("AKIDABCD:s")]],
    });
    renderPage(DashboardPage, ctx);
    await waitFor(() => expect(screen.getByText("Not checked against Trading 212 yet")).toBeTruthy());
    expect(screen.queryByText(/difference/)).toBeNull();
    expect(screen.queryByText(/Matches Trading 212/)).toBeNull();
  });

  it("dashboard: after a reload the last sync's result and Log tab are still there", async () => {
    const saved = {
      connectionId: "c1", accountId: "acc-1", accountName: "T212 Invest", imported: 42, duplicates: 3, unresolved: 0,
      breakdown: { BUY: 40, DEPOSIT: 2 },
      log: ["Full backfill (no previous sync) via CSV export.", "Import: 42 imported, 3 duplicates, 0 not imported.", "Matches Trading 212: 2 positions and the cash balance."],
      finishedAt: "2026-10-24T00:00:00.000Z",
    };
    const { ctx } = makeCtx({
      storage: [
        ["t212_connections", JSON.stringify([{ id: "c1", name: "T212 Invest", keyIdLast4: "1234", accountId: "acc-1", kind: "invest" }])],
        ["t212_settings", JSON.stringify({ env: "live" })],
        ["t212_last_result_c1", JSON.stringify(saved)],
      ],
    });
    renderPage(DashboardPage, ctx);

    // No sync was run on this page; the saved one is shown, its Log tab enabled, its lines readable.
    const logTab = await waitFor(() => {
      const tab = screen.getByRole("tab", { name: "Log" });
      expect(tab.hasAttribute("disabled") || tab.getAttribute("aria-disabled") === "true").toBe(false);
      return tab;
    });
    fireEvent.click(logTab);
    await waitFor(() => expect(screen.getByText(/Matches Trading 212: 2 positions and the cash balance\./)).toBeTruthy());
    expect(screen.getByText(/Full backfill \(no previous sync\)/)).toBeTruthy();
  });

  it("dashboard: a sync that failed still shows its Log tab, open, since the error points at it", async () => {
    const saved = {
      connectionId: "c1", accountId: "acc-1", accountName: "T212 Invest", imported: 40, duplicates: 0, unresolved: 0,
      breakdown: { BUY: 40 },
      log: ["Import: 40 imported, 0 duplicates, 0 not imported.", "Does not match Trading 212 (1 difference):", "  Cash EUR: Trading 212 1822.43, Wealthfolio 2400.95."],
      finishedAt: "2026-10-24T00:00:00.000Z",
      error: "1 difference from Trading 212 (see the log).",
    };
    const { ctx } = makeCtx({
      storage: [
        ["t212_connections", JSON.stringify([{ id: "c1", name: "T212 Invest", keyIdLast4: "1234", accountId: "acc-1", kind: "invest" }])],
        ["t212_settings", JSON.stringify({ env: "live" })],
        ["t212_last_result_c1", JSON.stringify(saved)],
      ],
    });
    renderPage(DashboardPage, ctx);

    await waitFor(() => expect(screen.getByText("1 difference from Trading 212 (see the log).")).toBeTruthy());
    const tab = screen.getByRole("tab", { name: "Log" });
    expect(tab.hasAttribute("disabled") || tab.getAttribute("aria-disabled") === "true").toBe(false);
    expect(screen.getByText(/Cash EUR: Trading 212 1822\.43, Wealthfolio 2400\.95\./)).toBeTruthy();
  });

  it("dashboard: the Sync button stays disabled after leaving the page and coming back mid-sync", async () => {
    const { ctx, request } = makeCtx({
      storage: [
        ["t212_connections", JSON.stringify([{ id: "c1", name: "T212 Invest", keyIdLast4: "1234", accountId: "acc-1", kind: "invest" }])],
        ["t212_settings", JSON.stringify({ env: "demo" })],
        ["t212_sync_c1", JSON.stringify({ lastSync: "2026-01-01T00:00:00.000Z", importedRefs: [] })],
      ],
      secrets: [["t212_auth_c1", btoa("kid:sec")]],
    });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let reached!: () => void;
    const fetching = new Promise<void>((r) => (reached = r));
    request.mockImplementation(async () => {
      reached();
      await gate;
      return { status: 200, headers: {}, body: JSON.stringify({ items: [], nextPagePath: null }) };
    });

    const first = renderPage(DashboardPage, ctx);
    const button = async () => (await screen.findByRole("button", { name: /Sync now|Syncing|Busy/ })) as HTMLButtonElement;
    await waitFor(async () => expect((await button()).disabled).toBe(false));
    fireEvent.click(await button());
    await fetching;
    await waitFor(async () => expect((await button()).disabled).toBe(true));
    first.unmount();

    renderPage(DashboardPage, ctx);
    await waitFor(async () => expect((await button()).textContent).toMatch(/Syncing/));
    expect((await button()).disabled, "a new page knows the sync is still running").toBe(true);

    release();
    await waitFor(async () => expect((await button()).disabled).toBe(false));
  });

  it("dashboard: the Sync button says Busy while something other than a sync holds the lock", async () => {
    const { ctx } = makeCtx();
    let release!: () => void;
    renderPage(DashboardPage, ctx);
    await screen.findByRole("button", { name: /Sync now/ });
    const job = lock.run(ctx, () => new Promise<void>((r) => (release = r)));
    const busy = (await screen.findByRole("button", { name: /Busy/ })) as HTMLButtonElement;
    expect(busy.disabled).toBe(true);
    await waitFor(() => expect(release).toBeDefined());
    release();
    await job;
    expect(await screen.findByRole("button", { name: /Sync now/ })).toBeTruthy();
  });

  it("cash isa import: the Import button is disabled while a sync holds the lock in this tab, and a refusal is a calm status notice", async () => {
    const { ctx } = makeCtx();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = render(
      <QueryClientProvider client={client}>
        <CashIsaImport ctx={ctx} />
      </QueryClientProvider>,
    );
    const csv = [
      "Action,Time (UTC),Notes,ID,Total,Currency (Total)",
      "Deposit,2026-01-05 09:00:00+00:00,Bank Transfer,9f1c2d3e-0000-4000-8000-000000000001,50.00,GBP",
    ].join("\n");
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    const file = Object.assign(new File([csv], "isa.csv"), { text: async () => csv }); // jsdom's File has no text()
    fireEvent.change(input, { target: { files: [file] } });
    const button = async () => (await screen.findByRole("button", { name: /Import 1 rows/ })) as HTMLButtonElement;
    await waitFor(async () => expect((await button()).disabled).toBe(false));

    let release!: () => void;
    let holder!: Promise<void>;
    act(() => {
      holder = lock.run(ctx, () => new Promise<void>((r) => (release = r)));
    });
    await waitFor(async () => expect((await button()).disabled).toBe(true));
    await act(async () => {
      release();
      await holder;
    });
    await waitFor(async () => expect((await button()).disabled).toBe(false));

    // Another tab holds the claim: the click is refused, and the refusal is information.
    await ctx.api.storage.set("t212_sync_claim", JSON.stringify({ owner: "another-tab", at: Date.now(), n: 1 }));
    fireEvent.click(await button());
    const notice = await screen.findByRole("status");
    expect(notice.textContent).toMatch(/already running in another tab or on another device/);
    expect(screen.queryByText("Import failed")).toBeNull();
  });

  it("settings: a Reset refused by the sync lock is a titled, calm notice, and nothing is reset", async () => {
    const { ctx, storage } = makeCtx({ secrets: V1() });
    renderPage(SettingsPage, ctx);
    await waitFor(() => expect(screen.getAllByText("Invest").length).toBeGreaterThan(0));
    storage.set("t212_sync_c1", JSON.stringify({ lastSync: "2026-01-01T00:00:00.000Z", importedRefs: [] }));
    let release!: () => void;
    let holder!: Promise<void>;
    act(() => {
      holder = lock.run(ctx, () => new Promise<void>((r) => (release = r)));
    });
    fireEvent.click(screen.getAllByRole("button", { name: "Reset" })[0]!);
    fireEvent.click((await screen.findAllByRole("button", { name: "Reset" })).at(-1)!);
    await screen.findByText("Not reset");
    expect(screen.getByText(/already running/)).toBeTruthy();
    expect(storage.has("t212_sync_c1")).toBe(true);
    await act(async () => {
      release();
      await holder;
    });
  });

  it("dashboard: no card account card while card extraction is off", async () => {
    const { ctx } = dashboardCtx(false);
    renderPage(DashboardPage, ctx);
    await waitFor(() => expect(screen.getByText("My Cash ISA")).toBeTruthy());
    expect(screen.queryByText("T212 Invest Card")).toBeNull();
  });
});
