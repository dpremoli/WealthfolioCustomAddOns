import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "src",
  testMatch: "**/*.spec.ts",
  globalSetup: ["./src/pull-image.ts", "./src/build-contract-addon.ts"],
  // Each spec file starts its own throwaway host, so two files can run side by side.
  workers: 2,
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  use: {
    // Fixed, so a page that formats a date does not depend on where the run happens.
    timezoneId: "Europe/London",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
});
