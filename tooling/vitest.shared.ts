import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

/** Shared Vitest config: jsdom + globals, used by every workspace package. */
export function sharedVitestConfig() {
  return defineConfig({
    plugins: [react()],
    test: {
      globals: true,
      environment: "jsdom",
      setupFiles: [fileURLToPath(new URL("./vitest.setup.ts", import.meta.url))],
      include: ["src/**/*.test.{ts,tsx}"],
      // Off GitHub Actions, at most 2 test files at a time: the NAS these add-ons are developed on
      // has no swap, and full parallel runs from several sessions at once froze it (2026-12-23).
      ...(process.env.GITHUB_ACTIONS ? {} : { maxWorkers: 2, minWorkers: 1 }),
    },
  });
}
