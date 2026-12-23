import { expect, test } from "@playwright/test";
import { openAddon, useHost } from "../fixtures";
import { assertScenarios, SCENARIO_TIMEOUT_MS, scenarios, type Outcome } from "./scenarios";

// The same scenarios fake.test.ts runs on the fake host, run here by the real pinned host, inside its
// sandbox, through its own SDK bridge and permission guard. `expected` is what this host answers, so no
// known gaps are allowed here: a difference means the host changed and `expected` is to be corrected
// (after which fake.test.ts shows what the fake host must follow).
//
// One test, one soft check per scenario. A test per scenario made every failure restart Playwright's
// worker, which started a new host and ran all the scenarios again, so a run with a few failures took
// minutes and the hangs among them outlasted the wait. Now one host and one run report every difference.
const host = useHost();

// All scenarios timing out in turn, plus the time to see the page; the test limit adds installing the
// add-on and opening the page. Together well inside the workflow's 10 minutes (host.yml).
const WAIT_MS = scenarios.length * SCENARIO_TIMEOUT_MS + 20_000;
const TEST_MS = WAIT_MS + 90_000;

test("every scenario gets the answer the pinned host gives", async ({ browser }) => {
  test.setTimeout(TEST_MS);
  // An empty list compares nothing and would pass.
  assertScenarios(scenarios);
  await host().installAddon("contract");
  const context = await browser.newContext({ timezoneId: "Europe/London" });
  let outcomes: Record<string, Outcome>;
  try {
    const page = await context.newPage();
    // The heading is always there. The scenarios may finish before the first look, so the wait for
    // their outcomes (JSON, which starts with "{") does not depend on ever seeing "running".
    const frame = await openAddon(page, host(), "wf-contract", "", "Contract scenarios");
    const shown = frame.getByTestId("contract");
    await expect(shown).toHaveText(/^\{/, { timeout: WAIT_MS });
    outcomes = JSON.parse(await shown.innerText());
  } finally {
    await context.close();
  }

  // The add-on ran the scenarios of its own bundle: these must be the ones listed here.
  expect(Object.keys(outcomes).sort(), "the scenarios the add-on ran").toEqual(
    scenarios.map((s) => s.id).sort()
  );
  for (const s of scenarios) {
    expect.soft(outcomes[s.id], `${s.id}: ${s.rule}`).toEqual({ value: s.expected });
  }
});
