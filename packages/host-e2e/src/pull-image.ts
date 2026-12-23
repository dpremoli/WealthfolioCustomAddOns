import { execFileSync } from "node:child_process";
import { imageRef } from "./host-image";

// Playwright's globalSetup: pulls once, before any test and outside any test's time limit.
// `startHost` runs with `--pull=never`, so a missing image fails here, in one place.
export default function pullImage(): void {
  const ref = imageRef(process.env.WF_E2E_TAG);
  execFileSync("docker", ["pull", ref], { stdio: "inherit" });
}
