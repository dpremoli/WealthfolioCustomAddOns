import { expect, test } from "@playwright/test";
import { openAddon, useHost } from "../fixtures";
import { scenarios, type Outcome } from "./scenarios";

// The same scenarios fake.test.ts runs on the fake host, run here by the real pinned host, inside its
// sandbox, through its own SDK bridge and permission guard. `expected` is what this host answers, so no
// known gaps are allowed here: a difference means the host changed and `expected` is to be corrected
// (after which fake.test.ts shows what the fake host must follow).
const host = useHost();
let outcomes: Record<string, Outcome>;

test.beforeAll(async ({ browser }) => {
  test.setTimeout(120_000);
  await host().installAddon("contract");
  const context = await browser.newContext({ timezoneId: "Europe/London" });
  try {
    const page = await context.newPage();
    // The page says "running" until every scenario is done, then shows their outcomes as JSON.
    const frame = await openAddon(page, host(), "wf-contract", "", "running");
    const shown = frame.getByTestId("contract");
    await expect(shown).not.toHaveText("running", { timeout: 90_000 });
    outcomes = JSON.parse(await shown.innerText());
  } finally {
    await context.close();
  }
});

for (const s of scenarios) {
  test(`${s.id}: ${s.rule}`, () => {
    expect(outcomes[s.id]).toEqual({ value: s.expected });
  });
}
