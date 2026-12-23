import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AddonRouteLocation } from "@wealthfolio/addon-sdk";
import type { ComponentType } from "react";
import type { AddonPageProps } from "@wf-addons/kit";
import { ACCOUNTS_KEY } from "../constants";
import CsvImportPage from "./csv-import-page";
import DashboardPage from "./dashboard-page";
import { makeCtx } from "../test-utils";

const HEADER = "Type,Product,Started Date,Completed Date,Description,Amount,Fee,Currency,State,Balance";
const csv = [
  HEADER,
  "Card Payment,Current,2026-03-05 14:30:00,2026-03-05 14:31:00,Cafe,-3.50,0.00,GBP,COMPLETED,96.50",
  "Card Payment,Current,2026-03-06 09:00:00,2026-03-06 09:01:00,Bakery,-2.00,0.00,EUR,COMPLETED,48.00",
].join("\n");

function renderPage(Page: ComponentType<AddonPageProps>) {
  const t = makeCtx({ wfAccounts: [{ id: "wf-1", name: "Revolut GBP" }] });
  const navigate = vi.fn();
  (t.ctx.api as unknown as { navigation: unknown }).navigation = { navigate };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const utils = render(
    <QueryClientProvider client={client}>
      <Page ctx={t.ctx} location={{} as AddonRouteLocation} />
    </QueryClientProvider>,
  );
  const input = utils.container.querySelector('input[type="file"]') as HTMLInputElement | null;
  return { ...t, navigate, input };
}

describe("DashboardPage", () => {
  it("has one page heading and the how-to as a section heading", () => {
    renderPage(DashboardPage);
    expect(screen.getByRole("heading", { level: 1, name: "Revolut" })).toBeTruthy();
    expect(screen.getByRole("heading", { level: 2, name: "How to export from Revolut" })).toBeTruthy();
  });
});

describe("CsvImportPage", () => {
  it("renders its heading and a back link to the add-on", () => {
    const { navigate } = renderPage(CsvImportPage);
    expect(screen.getByRole("heading", { level: 1, name: "Import Revolut CSV" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Revolut" }));
    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it("labels each currency's account select", async () => {
    const { input } = renderPage(CsvImportPage);
    fireEvent.change(input!, { target: { files: [new File([csv], "statement.csv")] } });

    expect((await screen.findByRole("status")).textContent).toContain("Parsed 2 transactions.");
    expect(screen.getByText("statement.csv")).toBeTruthy();
    expect(screen.getByLabelText(/^GBP/)).toBeTruthy();
    expect(screen.getByLabelText(/^EUR/)).toBeTruthy();
    expect(screen.getByLabelText("Savings account")).toBeTruthy();
  });

  it("creates every missing account and remembers all of them, not only the last", async () => {
    const { input, storage, ctx } = renderPage(CsvImportPage);
    let n = 0;
    ctx.api.accounts.create = vi.fn(async (a: { name: string }) => ({ id: `new-${++n}`, ...a })) as never;
    fireEvent.change(input!, { target: { files: [new File([csv], "statement.csv")] } });
    fireEvent.click(await screen.findByRole("button", { name: /Create all/ }));
    await waitFor(() => expect(ctx.api.accounts.create).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(Object.keys(JSON.parse(storage.get(ACCOUNTS_KEY) ?? "{}")).sort()).toEqual(["EUR", "GBP"]));
  });

  it("shows an error alert when the file is not a Revolut statement", async () => {
    const { input } = renderPage(CsvImportPage);
    fireEvent.change(input!, { target: { files: [new File(["not,a\nrevolut,file"], "junk.csv")] } });

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("No completed Revolut transactions found in junk.csv");
    expect(screen.queryByText(/Map currencies/)).toBeNull();
  });

  it("removes the chosen file", async () => {
    const { input } = renderPage(CsvImportPage);
    fireEvent.change(input!, { target: { files: [new File([csv], "statement.csv")] } });
    await screen.findByText("statement.csv");
    fireEvent.click(screen.getByRole("button", { name: "Remove statement.csv" }));
    await waitFor(() => expect(screen.queryByText("statement.csv")).toBeNull());
  });
});
