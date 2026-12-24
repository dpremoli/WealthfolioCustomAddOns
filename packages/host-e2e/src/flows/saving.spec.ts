import { expect, test } from "@playwright/test";
import { openAddon, useHostPerTest } from "../fixtures";

// Fields saved with a button, pressed inside the host's real sandbox frame. That frame blocks form
// submits, so a button that relied on one did nothing here while its jsdom test passed. Each value is
// read back after the page is opened again.
const host = useHostPerTest();

for (const how of ["button", "Enter"] as const) {
  test(`Trading 212: the Cash ISA's bank reference is saved with ${how}`, async ({ page }) => {
    await host().installAddon("trading212");
    await host().api("POST", "/accounts", {
      name: "Trading 212 Cash ISA",
      accountType: "CASH",
      currency: "GBP",
      isDefault: false,
      isActive: true,
      trackingMode: "TRANSACTIONS",
      provider: "trading212-addon",
      providerAccountId: "t212-cash-isa",
    });
    const open = () => openAddon(page, host(), "trading212-addon", "settings", "Bank reference (optional)");

    const frame = await open();
    const field = frame.getByLabel("Bank reference (optional)");
    await field.fill("12345678");
    if (how === "button") await frame.getByRole("button", { name: "Save", exact: true }).click();
    else await field.press("Enter");
    await expect(frame.getByText("Saved. No new transfers to add.")).toBeVisible();

    await expect((await open()).getByLabel("Bank reference (optional)")).toHaveValue("12345678");
  });
}

test("Payslips: a pension statement is added", async ({ page }) => {
  await host().installAddon("payslips");
  const open = () => openAddon(page, host(), "payslips-addon", "pension", "Add statement");

  const frame = await open();
  await frame.getByLabel("Statement date").fill("2026-03-31");
  await frame.getByLabel("DB annual pension (£)").fill("1234");
  await frame.getByLabel("DB lump sum (£)").fill("3702");
  await frame.getByRole("button", { name: "Add statement" }).click();
  await expect(frame.getByRole("cell", { name: "2026-03-31", exact: true })).toBeVisible();

  await expect((await open()).getByRole("cell", { name: "2026-03-31", exact: true })).toBeVisible();
});
