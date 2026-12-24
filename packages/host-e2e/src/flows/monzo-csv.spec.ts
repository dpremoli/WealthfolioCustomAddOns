import { expect, test, type Frame, type Page } from "@playwright/test";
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

test.beforeAll(async () => {
  await host().installAddon("monzo");
});

async function newAccount(name: string): Promise<string> {
  const account = (await host().api("POST", "/accounts", {
    name,
    accountType: "CASH",
    currency: "GBP",
    isDefault: false,
    isActive: true,
    trackingMode: "TRANSACTIONS",
  })) as { id: string };
  return account.id;
}

/** Opens the import page in `page` with `csv` (5 rows) chosen for `accountId`, ready to press Import. */
async function chooseStatement(page: Page, accountId: string, csv: string): Promise<Frame> {
  const frame = await openAddon(page, host(), "monzo-addon", "import", "Select Files");
  const chooser = page.waitForEvent("filechooser");
  await frame.getByRole("button", { name: "Choose CSV files" }).click();
  await (await chooser).setFiles({ name: "monzo.csv", mimeType: "text/csv", buffer: Buffer.from(csv) });
  await expect(frame.getByText("Parsed 5 transactions · 5 to import")).toBeVisible();
  await frame.getByLabel("Target account for monzo.csv").selectOption(accountId);
  return frame;
}

const importButton = (frame: Frame) =>
  frame.getByRole("button", { name: "Import 5 transactions from 1 file" });

test("Monzo: every row is stored, and a second import adds none", async ({ page }) => {
  const accountId = await newAccount("Monzo Current");
  const csv = monzoCsv(rows);

  async function importOnce(expected: RegExp) {
    const frame = await chooseStatement(page, accountId, csv);
    await importButton(frame).click();
    await expect(frame.getByText(expected)).toBeVisible();
  }

  await importOnce(/^5 imported$/);
  const stored = await storedActivities(host());
  expect(stored).toHaveLength(5);
  expect(stored.filter((a) => a.accountId === accountId)).toHaveLength(5);
  // Both identical same-day rows survived.
  expect(stored.filter((a) => a.comment?.includes("Corner Cafe"))).toHaveLength(2);

  await importOnce(/^0 imported$/);
  expect(await storedActivities(host())).toHaveLength(5);
});

test("Monzo: two tabs importing one statement at once store each row once", async ({ context }) => {
  // The add-on knows a transaction by its id, so these must not be the ones imported above.
  const csv = monzoCsv(rows.map((r) => ({ ...r, id: r.id.replace("tx_", "tx_tabs_") })));
  const accountId = await newAccount("Monzo Two Tabs");
  const stored = async () =>
    (await storedActivities(host())).filter((a) => a.accountId === accountId);

  // Two pages, each with its own copy of the add-on: only the claim in add-on storage links them.
  const frames = [
    await chooseStatement(await context.newPage(), accountId, csv),
    await chooseStatement(await context.newPage(), accountId, csv),
  ];
  await Promise.all(frames.map((f) => importButton(f).click()));

  const refusal = /already running in another tab or on another device|Not started: Wealthfolio answered too slowly/;
  const outcomes = await Promise.all(
    frames.map(async (f) => {
      const shown = f.getByText(/^5 imported$/).or(f.getByText(refusal));
      await expect(shown).toBeVisible({ timeout: 20_000 });
      return refusal.test((await shown.textContent()) ?? "") ? "refused" : "imported";
    })
  );
  expect([...outcomes].sort()).toEqual(["imported", "refused"]);
  expect(await stored()).toHaveLength(5);

  // The refused tab may try again straight away: the other one let go of its claim.
  const refused = frames[outcomes.indexOf("refused")]!;
  await importButton(refused).click();
  await expect(refused.getByText(/^0 imported$/)).toBeVisible({ timeout: 20_000 });
  expect(await stored()).toHaveLength(5);
});
