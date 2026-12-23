import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

/**
 * Add-ons ship no CSS: a Tailwind class only works if Wealthfolio's own stylesheet contains it.
 * These families are known to be missing or partly missing there (checked against 3.13), so they
 * silently do nothing. See DESIGN.md, "Layout" and "Colors".
 */
const RULES = [
  { re: /(?<![\w-])-?m[lr]-(?:\d|auto|px|\[)[\w.\]]*/g, use: "ms-*/me-*" },
  { re: /(?<![\w-])p[lr]-(?:\d|px|\[)[\w.\]]*/g, use: "ps-*/pe-*" },
  { re: /(?<![\w-])text-(?:left|right)(?![\w-])/g, use: "text-start/text-end" },
  { re: /(?<![\w-])text-\[\d+px\]/g, use: "text-2xs/text-xs" },
  {
    re: /(?<![\w-])(?:text|bg|border)-(?:green|amber|red|yellow|emerald|orange)-\d{2,3}(?:\/\d+)?/g,
    use: "the theme's success/warning/destructive colours",
  },
];

/** Every class in `source` the host doesn't provide, with its replacement. */
export function deadClasses(source) {
  return RULES.flatMap(({ re, use }) => [...source.matchAll(re)].map((m) => ({ found: m[0], use })));
}

export function componentFiles(root) {
  const dirs = ["addons", "packages"].flatMap((top) =>
    readdirSync(path.join(root, top)).map((name) => path.join(root, top, name, "src")),
  );
  return dirs.flatMap((dir) =>
    readdirSync(dir, { recursive: true })
      .filter((f) => f.endsWith(".tsx") && !f.endsWith(".test.tsx"))
      .map((f) => path.join(dir, f)),
  );
}

export function checkClasses(root) {
  return componentFiles(root).flatMap((file) =>
    deadClasses(readFileSync(file, "utf8")).map(
      ({ found, use }) => `${path.relative(root, file)}: "${found}" is not in the host's CSS, use ${use}`,
    ),
  );
}
