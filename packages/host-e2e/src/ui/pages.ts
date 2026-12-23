import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { AddonName } from "../host";

const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));

export const ADDONS: AddonName[] = ["monzo", "payslips", "revolut", "trading212"];

export interface PageRef {
  addon: AddonName;
  /** The manifest's id: the add-on's mount under /addons/. */
  addonId: string;
  /** "/" for the add-on's first page, else "/settings" and the like. */
  path: string;
}

/** `monzo:/settings`: the key of a page in `markers`, in the known issues and in the failure messages. */
export const pageKey = (p: Pick<PageRef, "addon" | "path">): `${AddonName}:${string}` =>
  `${p.addon}:${p.path}`;

function readPages(): PageRef[] {
  return ADDONS.flatMap((addon) => {
    const manifest = JSON.parse(readFileSync(`${REPO_ROOT}addons/${addon}/manifest.json`, "utf8")) as {
      id: string;
      contributes?: { routes?: { id: string; path?: string }[] };
    };
    return (manifest.contributes?.routes ?? []).map((route) => ({
      addon,
      addonId: manifest.id,
      path: route.path ? `/${route.path.replace(/^\/+/, "")}` : "/",
    }));
  });
}

/** Every route of every add-on, read from the manifests, so a new page is checked without anyone listing it. */
export const pages: PageRef[] = readPages();

/**
 * Text that shows once the data is there, for each page, empty and filled. The heading shows 240 to
 * 340 ms before the data, so a check that waits for it alone measures the loading skeleton. A page
 * without an entry here fails (`pages.test.ts`), and so does an entry whose text never appears.
 *
 * A page that looks the same with and without data has the same text twice; its filled state is then
 * the one `seeds.ts` makes with `afterOpen`. Filled text is a value from the seed.
 */
export const markers: Record<`${AddonName}:${string}`, { empty: string; filled: string }> = {
  "monzo:/": { empty: "Connect your Monzo account", filled: "Eating Out" },
  "monzo:/settings": { empty: "Have the Monzo app to hand", filled: "Access token valid until" },
  "monzo:/import": { empty: "Select Files", filled: "Select Files" },
  "payslips:/": { empty: "No payslips yet", filled: "Net pay differs from its lines" },
  "payslips:/tax": { empty: "No payslips yet", filled: "Months with no payslip" },
  "payslips:/pension": { empty: "No USS contributions found yet", filled: "Illustrative DB capital value" },
  "payslips:/settings": { empty: "No active GBP cash accounts found", filled: "Current account, joint with a very long name" },
  "revolut:/": { empty: "Import a Revolut statement", filled: "Import a Revolut statement" },
  "revolut:/import": { empty: "Choose a statement", filled: "Choose a statement" },
  "trading212:/": { empty: "Connect a Trading 212 account", filled: "Stocks and Shares ISA, joint with a very long name" },
  "trading212:/settings": { empty: "To connect Trading 212", filled: "Connected accounts" },
};
