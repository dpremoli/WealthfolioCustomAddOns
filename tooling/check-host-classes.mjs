#!/usr/bin/env node
// Add-ons ship no CSS: a Tailwind class only works if the host's own stylesheet already has it.
// `tooling/host-classes.txt` lists the class names in the Wealthfolio host CSS (one per line,
// taken from Wealthfolio 3.14.0; refresh with `--refresh <file>`, where the file is
// `app/dist/__generated__/addon-sandbox-runtime.css` in the Wealthfolio image: the stylesheet the
// add-on frame loads, which has fewer classes than the app's own `assets/main-*.css`). This fails on any
// class in an add-on's className that the host doesn't define, so a dead class (`mr-1` after the
// host moved to logical properties, `text-amber-700`, `text-[11px]`) can't slip in unnoticed.
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LIST = path.join(ROOT, "tooling", "host-classes.txt");

/**
 * Families never to use, wherever in a file they appear (also in lookup tables the class scan
 * below doesn't see), with what to use instead. Most are missing from the host's stylesheet; the
 * palette colours that do exist there ignore the user's theme. See DESIGN.md.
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

/** Class names defined in a stylesheet (selectors only, unescaped). */
export function classesInCss(css) {
  const out = new Set();
  for (const m of css.matchAll(/\.((?:\\.|[\w-])+)/g)) out.add(m[1].replace(/\\(.)/g, "$1"));
  return out;
}

/** Literal class tokens in a source file's `className="…"`, `className={`…`}` and `cn("…")`. */
export function classesInSource(src) {
  const found = [];
  const add = (text, index) => {
    const line = src.slice(0, index).split("\n").length;
    for (const tok of text.split(/\s+/)) if (/^[!-]?[a-z\[]/.test(tok) && !tok.includes("${")) found.push({ cls: tok, line });
  };
  for (const m of src.matchAll(/className=(?:"([^"]*)"|\{`([^`]*)`\})/g)) add(m[1] ?? m[2].replace(/\$\{[^}]*\}/g, " "), m.index);
  for (const m of src.matchAll(/\bcn\(([^()]*(?:\([^()]*\)[^()]*)*)\)/g))
    // Skip lookup keys (`MAP[x ?? "default"]`, `x === "a"`): only class strings count.
    for (const q of m[1].matchAll(/(?<!(?:\?\?|\[|===?|!==?)\s*)"([^"]*)"/g)) add(q[1], m.index);
  // Lookup tables of classes (`const X_CLASSES = { tone: "text-…" }`) are checked too.
  for (const m of src.matchAll(/const \w+_CLASSES\b[^=]*=\s*\{([^}]*)\}/g))
    for (const q of m[1].matchAll(/"([^"]*)"/g)) add(q[1], m.index);
  return found;
}

function* sources(dir) {
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name);
    if (name === "node_modules" || name === "dist" || name.startsWith(".")) continue;
    if (statSync(p).isDirectory()) yield* sources(p);
    else if (/\.tsx$/.test(name) && !/\.test\.tsx$/.test(name)) yield p;
  }
}

/** The host's class names, from `host-classes.txt`. */
export const hostClasses = () => new Set(readFileSync(LIST, "utf8").split("\n").filter(Boolean));

export function missingClasses(known, root = ROOT) {
  const missing = [];
  for (const base of ["addons", "packages"]) {
    for (const file of sources(path.join(root, base))) {
      const src = readFileSync(file, "utf8");
      const rel = path.relative(root, file);
      const dead = deadClasses(src);
      for (const { found, use } of dead) missing.push(`${rel}  ${found} (use ${use})`);
      for (const { cls, line } of classesInSource(src)) {
        if (!known.has(cls) && !dead.some((d) => cls.endsWith(d.found))) missing.push(`${rel}:${line}  ${cls}`);
      }
    }
  }
  return missing;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const i = process.argv.indexOf("--refresh");
  if (i > 0) {
    const names = [...classesInCss(readFileSync(process.argv[i + 1], "utf8"))].sort();
    writeFileSync(LIST, names.join("\n") + "\n");
    console.log(`host-classes.txt: ${names.length} classes`);
  } else {
    const missing = missingClasses(hostClasses());
    if (missing.length > 0) {
      console.error(`Classes the host CSS doesn't define (they do nothing in an add-on):\n${missing.join("\n")}`);
      process.exit(1);
    }
    console.log("All add-on classes exist in the host CSS.");
  }
}
