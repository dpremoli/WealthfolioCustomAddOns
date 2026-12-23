export const HOST_REPO = "ghcr.io/wealthfolio/wealthfolio";

// Pinned by digest, so a re-tagged image cannot change what CI tests.
export const PINNED = {
  version: "3.14.0",
  digest: "sha256:71874b5f061ef7ce3f99fb6140e47e689ff9097aed2cce5054e3f3134ece02a4",
};

/**
 * The image to run. `WF_E2E_TAG` may be "latest" or "x.y.z"; anything else throws, so the variable can
 * never point the tests at another repository or registry. Unset or empty (a pull request, or a
 * workflow input left blank) is the pinned digest.
 */
export function imageRef(tag?: string): string {
  if (tag === undefined || tag === "") return `${HOST_REPO}@${PINNED.digest}`;
  if (tag === "latest" || /^\d+\.\d+\.\d+$/.test(tag)) return `${HOST_REPO}:${tag}`;
  throw new Error(`WF_E2E_TAG must be "latest" or a version like 3.14.0, got "${tag}"`);
}
