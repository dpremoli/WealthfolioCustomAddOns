import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = (path: string) => fileURLToPath(new URL(`../${path}`, import.meta.url));
const repo = (path: string) => fileURLToPath(new URL(`../../../${path}`, import.meta.url));

/**
 * Builds the contract add-on and zips it to `dist/contract-addon.zip`, where `installAddon("contract")`
 * reads it. The bundle goes through the same loader check as a real add-on's. It lives outside
 * `addons/`, so `release-plan.mjs` never sees it. Always built fresh: a zip left by an earlier
 * run would test old scenarios.
 */
export function buildContractAddon(): string {
  const addon = root("contract-addon");
  const zip = root("dist/contract-addon.zip");
  rmSync(`${addon}/dist`, { recursive: true, force: true });
  rmSync(zip, { force: true });
  execFileSync(root("node_modules/.bin/vite"), ["build", "--logLevel", "warn"], {
    cwd: addon,
    stdio: "inherit",
  });
  execFileSync("node", [repo("tooling/check-bundle.mjs"), `${addon}/dist/addon.js`], {
    stdio: "inherit",
  });
  mkdirSync(root("dist"), { recursive: true });
  // The host reads manifest.json at the top of the zip and `main` from inside it.
  execFileSync("zip", ["-qr", zip, "manifest.json", "dist/addon.js"], { cwd: addon });
  return zip;
}

// Playwright's globalSetup, beside pull-image.ts.
export default function buildBeforeTests(): void {
  buildContractAddon();
}
