import { mergeConfig } from "vitest/config";
import { sharedVitestConfig } from "../../tooling/vitest.shared";

// Node, not jsdom: this package drives Docker and the file system. The Playwright specs
// (`*.spec.ts`) are left to Playwright, which the include pattern keeps Vitest away from.
export default mergeConfig(sharedVitestConfig(), {
  test: { environment: "node", include: ["src/**/*.test.ts"] },
});
