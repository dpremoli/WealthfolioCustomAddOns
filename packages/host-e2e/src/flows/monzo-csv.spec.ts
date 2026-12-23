import { expect, test } from "@playwright/test";
import { openAddon, useHost } from "../fixtures";
import { monzoCsv, storedActivities, type StatementRow } from "./csv";

// The Monzo import page: choose a file, pick the account, press Import. What was stored is read from the host.
const host = useHost();

const rows: (StatementRow & { id: string })[] = [
  { id: "tx_0001", daysAgo: 6, hour: 8, description: "Employer", amount: 250, type: "Faster payment" },
  // Two rows that read alike, same second, each with its own Monzo id.
  { id: "tx_0002", daysAgo: 4, hour: 12, description: "Corner Cafe", amount: -12.5 },
  { id: "tx_0003", daysAgo: 4, hour: 12, description: "Corner Cafe", amount: -12.5 },
  { id: "tx_0004", daysAgo: 3, hour: 17, description: "Rail Tickets", amount: -40 },
  { id: "tx_0005", daysAgo: 1, hour: 9, description: "Bakery", amount: -3.2 },
];

test("Monzo: every row is stored, and a second import adds none", async ({ page }) => {
  await host().installAddon("monzo");
  const account = (await host().api("POST", "/accounts", {
    name: "Monzo Current",
    accountType: "CASH",
    currency: "GBP",
    isDefault: false,
    isActive: true,
    trackingMode: "TRANSACTIONS",
  })) as { id: string };
  const csv = monzoCsv(rows);

  async function importOnce(expected: RegExp) {
    const frame = await openAddon(page, host(), "monzo-addon", "import", "Select Files");
    const chooser = page.waitForEvent("filechooser");
    await frame.getByRole("button", { name: "Choose CSV files" }).click();
    await (await chooser).setFiles({ name: "monzo.csv", mimeType: "text/csv", buffer: Buffer.from(csv) });
    await expect(frame.getByText("Parsed 5 transactions · 5 to import")).toBeVisible();
    await frame.getByLabel("Target account for monzo.csv").selectOption(account.id);
    await frame.getByRole("button", { name: "Import 5 transactions from 1 file" }).click();
    await expect(frame.getByText(expected)).toBeVisible();
  }

  await importOnce(/^5 imported$/);
  const stored = await storedActivities(host());
  expect(stored).toHaveLength(5);
  expect(stored.filter((a) => a.accountId === account.id)).toHaveLength(5);
  // Both identical same-day rows survived.
  expect(stored.filter((a) => a.comment?.includes("Corner Cafe"))).toHaveLength(2);

  await importOnce(/^0 imported$/);
  expect(await storedActivities(host())).toHaveLength(5);
});
