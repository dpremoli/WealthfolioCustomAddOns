import { expect, test } from "@playwright/test";
import { assertThrowaway } from "./host";
import { PINNED } from "./host-image";
import { useHost } from "./fixtures";

const host = useHost();

test("/app/info reports the pinned version (or the version asked for)", async () => {
  const asked = process.env.WF_E2E_TAG;
  const info = (await host().api("GET", "/app/info")) as { version: string };
  expect(info.version).toBe(host().version);
  // "latest" has no version to compare with, so it only has to be one.
  if (asked === "latest") expect(info.version).toMatch(/^\d+\.\d+\.\d+$/);
  else expect(info.version).toBe(asked || PINNED.version);
});

test("the guard sees an archived account", async () => {
  const account = (await host().api("POST", "/accounts", {
    name: "Archived",
    accountType: "CASH",
    currency: "GBP",
    isDefault: false,
    isActive: true,
    trackingMode: "TRANSACTIONS",
  })) as { id: string; name: string; accountType: string };
  await host().api("PUT", `/accounts/${account.id}`, {
    id: account.id,
    name: account.name,
    accountType: account.accountType,
    isDefault: false,
    isActive: true,
    isArchived: true,
  });

  // The plain list leaves archived accounts out, which is why the guard has to ask for them.
  const plain = (await host().api("GET", "/accounts")) as unknown[];
  expect(plain).toHaveLength(0);
  await expect(assertThrowaway((path) => fetch(`${host().url}/api/v1${path}`))).rejects.toThrow(
    /not a throwaway Wealthfolio/
  );
});
