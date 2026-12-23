import { expect, test, type Frame, type Page } from "@playwright/test";
import { openAddon, useHostPerTest } from "../fixtures";
import { revolutCsv, storedActivities, type StatementRow } from "./csv";

// The Revolut import page, driven the way a person uses it: choose a file, map the currencies, press
// Import. What was stored is read from the host, not from the page.
// A new host for each test: the second must not meet the first one's accounts or saved mapping.
const host = useHostPerTest();

const ADDON = "revolut-addon";
const PAGE_MARKER = "Choose a statement";

const gbp: StatementRow[] = [
  { daysAgo: 6, hour: 8, description: "Salary top-up", amount: 200 },
  // Two rows that read alike, same second: Wealthfolio's own de-duplication would drop one.
  { daysAgo: 4, hour: 12, description: "Corner Cafe", amount: -12.5 },
  { daysAgo: 4, hour: 12, description: "Corner Cafe", amount: -12.5 },
  { daysAgo: 3, hour: 17, description: "Rail Tickets", amount: -40 },
  { daysAgo: 1, hour: 9, description: "Bakery", amount: -3.2 },
];
const eur: StatementRow[] = [
  { daysAgo: 5, hour: 10, description: "Euro top-up", amount: 80 },
  { daysAgo: 2, hour: 19, description: "Harbour Bistro", amount: -24.9 },
];

async function openImport(page: Page): Promise<Frame> {
  return openAddon(page, host(), ADDON, "import", PAGE_MARKER);
}

/** Chooses `csv` with the page's own "Choose file" button. */
async function chooseFile(page: Page, frame: Frame, name: string, csv: string) {
  const chooser = page.waitForEvent("filechooser");
  await frame.getByRole("button", { name: "Choose file" }).click();
  await (await chooser).setFiles({ name, mimeType: "text/csv", buffer: Buffer.from(csv) });
}

test("Revolut, one currency: every row is stored, and a second import adds none", async ({ page }) => {
  await host().installAddon("revolut");
  const frame = await openImport(page);
  const csv = revolutCsv("GBP", gbp);

  await chooseFile(page, frame, "statement.csv", csv);
  await expect(frame.getByText("Parsed 5 transactions.")).toBeVisible();
  await frame.getByRole("button", { name: "Create Revolut GBP" }).click();
  await expect(frame.getByText("1 of 1 currency mapped.")).toBeVisible();
  await frame.getByRole("button", { name: "Import 5 transactions" }).click();
  await expect(frame.getByText("Import finished: 5 imported, 0 already imported.")).toBeVisible();

  const stored = await storedActivities(host());
  expect(stored).toHaveLength(5);
  expect(stored.filter((a) => a.accountName === "Revolut GBP")).toHaveLength(5);
  // Both identical same-day rows survived.
  expect(stored.filter((a) => a.comment === "Corner Cafe")).toHaveLength(2);

  // The same statement again, on a fresh page: the saved mapping and the add-on's ledger do the work.
  const again = await openImport(page);
  await chooseFile(page, again, "statement.csv", csv);
  await expect(again.getByText("Parsed 5 transactions.")).toBeVisible();
  await expect(again.getByText("1 of 1 currency mapped.")).toBeVisible();
  await again.getByRole("button", { name: "Import 5 transactions" }).click();
  await expect(again.getByText("Import finished: 0 imported, 5 already imported.")).toBeVisible();
  expect(await storedActivities(host())).toHaveLength(5);
});

test("Revolut, GBP and EUR with Create all missing accounts: every row is stored", async ({ page }) => {
  await host().installAddon("revolut");
  const frame = await openImport(page);
  // One file holds one currency's rows per statement, so the two are joined into one export.
  const [header, ...rest] = revolutCsv("GBP", gbp).trimEnd().split("\n");
  const euros = revolutCsv("EUR", eur).trimEnd().split("\n").slice(1);
  const csv = [header, ...rest, ...euros].join("\n") + "\n";

  await chooseFile(page, frame, "statement.csv", csv);
  await expect(frame.getByText("Parsed 7 transactions.")).toBeVisible();
  await frame.getByRole("button", { name: "Create all missing accounts" }).click();
  // Each account was made and remembered. Soft, so that a failure also shows how many rows were stored.
  await expect.soft(frame.getByText("2 of 2 currencies mapped.")).toBeVisible();
  await frame.getByRole("button", { name: "Import 7 transactions" }).click();
  await expect(frame.getByText(/^Import finished: \d+ imported/)).toBeVisible();

  const stored = await storedActivities(host());
  expect(stored).toHaveLength(7);
  expect(stored.filter((a) => a.accountName === "Revolut GBP" && a.accountCurrency === "GBP")).toHaveLength(5);
  expect(stored.filter((a) => a.accountName === "Revolut EUR" && a.accountCurrency === "EUR")).toHaveLength(2);
});
