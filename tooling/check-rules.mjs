#!/usr/bin/env node
// Checks the written rules (CLAUDE.md, DESIGN.md, README, the Payslips spec) that no other check
// enforces. Every problem names the document and its heading, not a quote of the rule, which may be
// reworded, and says what to change.
//
//   node tooling/check-rules.mjs      (CI=true: a missing dist/addon.js is a problem, not a warning)
//
// Run it after `pnpm bundle`. It is not part of `test:tooling`, which runs before the bundles exist
// and would pay for the TypeScript program twice.
import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse } from "es-module-lexer/js";

/**
 * Permissions an add-on can reach in the kit but never switches on. An entry that stops being needed is
 * a problem, so this list only shrinks.
 */
export const EXCEPTIONS = [
  {
    addon: "trading212",
    permission: "spending.deleteRule",
    reason:
      "the kit's spending code can reach it, but Trading 212 never passes the option that calls it",
  },
];

/**
 * Files that may use palette classes: DESIGN.md makes the payslip PDF page the one exception, because it
 * is drawn as white paper. An entry that has no palette class left is a problem.
 */
export const PAPER_PAGES = ["addons/payslips/src/components/payslip-page-view.tsx"];

const DOC = {
  permissions: 'CLAUDE.md, "Sandbox rules that bite"',
  routes: 'CLAUDE.md, "Sandbox rules that bite"',
  hostDeps: 'CLAUDE.md, "Repo notes for Claude"',
  payslips: 'docs/superpowers/specs/2026-10-28-payslips-addon-design.md, "Hard constraints"',
  sdk: 'README.md, "Develop"',
  theme: 'DESIGN.md, "Colors" (The Theme Token Rule)',
  emoji: 'DESIGN.md, "Shapes"',
};

// SDK interface -> permission category, where the name does not give it away.
const CATEGORY_OF_INTERFACE = {
  MarketDataAPI: "market-data",
  ExchangeRatesAPI: "currency",
  GoalsAPI: "financial-planning",
  AlternativeAssetsAPI: "alternative-assets",
  ContributionLimitsAPI: "contribution-limits",
};
// Needs no permission, but is not in `isBaselineCategory` under its interface name.
const NO_PERMISSION_INTERFACES = new Set(["LoggerAPI", "NavigationAPI", "QueryAPI"]);

const rel = (root, file) => path.relative(root, file).split(path.sep).join("/");

/** `a/b.js` -> `a`, `@s/p/x` -> `@s/p`. */
const packageOf = (spec) =>
  spec
    .split("/")
    .slice(0, spec.startsWith("@") ? 2 : 1)
    .join("/");

export async function checkRules(
  root,
  { requireBundles = false, exceptions = EXCEPTIONS, paperPages = PAPER_PAGES } = {}
) {
  const problems = [];
  const warnings = [];
  const real = realpathSync(root);
  const kitRequire = createRequire(path.join(real, "packages/addon-kit/package.json"));
  const ts = kitRequire("typescript");
  // The SDK's `exports` map refuses require.resolve, so load the file itself.
  const { PERMISSION_CATEGORIES, isBaselineCategory } = await import(
    pathToFileURL(
      path.join(real, "packages/addon-kit/node_modules/@wealthfolio/addon-sdk/dist/permissions.js")
    ).href
  );

  const names = readdirSync(path.join(real, "addons"))
    .filter((n) => existsSync(path.join(real, "addons", n, "manifest.json")))
    .sort();
  const addons = names.map((name) => {
    const dir = path.join(real, "addons", name);
    const manifestFile = path.join(dir, "manifest.json");
    return {
      name,
      dir,
      manifestFile,
      manifest: JSON.parse(readFileSync(manifestFile, "utf8")),
      entry: path.join(dir, "src/addon.tsx"),
    };
  });
  const problem = (file, doc, message, line) =>
    problems.push({ file: rel(real, file), line, doc, message });

  // --- manifest: sdkVersion, minWealthfolioVersion, Payslips -------------------------------------
  const catalog = /^\s*"?@wealthfolio\/addon-sdk"?:\s*["']?[\^~]?(\d+\.\d+\.\d+)/m.exec(
    readFileSync(path.join(real, "pnpm-workspace.yaml"), "utf8")
  )?.[1];
  if (!catalog)
    warnings.push(
      "pnpm-workspace.yaml: no @wealthfolio/addon-sdk entry in the catalog; sdkVersion not checked"
    );
  for (const a of addons) {
    for (const field of ["sdkVersion", "minWealthfolioVersion"]) {
      if (catalog && a.manifest[field] !== catalog) {
        problem(
          a.manifestFile,
          DOC.sdk,
          `${field} is "${a.manifest[field]}" but the pnpm catalog pins @wealthfolio/addon-sdk at ^${catalog}. ` +
            `Set ${field} to "${catalog}" in manifest.json, or move the catalog entry in pnpm-workspace.yaml if that is the change.`
        );
      }
    }
    if (a.name === "payslips") {
      if (a.manifest.network) {
        problem(
          a.manifestFile,
          DOC.payslips,
          'manifest.json has a "network" block. Remove it: Payslips never leave the sandbox.'
        );
      }
      for (const p of a.manifest.permissions ?? []) {
        if (p.category === "network" || p.category === "secrets") {
          problem(
            a.manifestFile,
            DOC.payslips,
            `manifest.json declares the "${p.category}" permission. Remove it: Payslips never leave the sandbox.`
          );
        }
      }
    }
  }

  // --- bundles: hostDependencies ----------------------------------------------------------------
  for (const a of addons) {
    const bundle = path.join(a.dir, "dist/addon.js");
    if (!existsSync(bundle)) {
      const text = `${rel(real, bundle)} does not exist, so hostDependencies cannot be checked. Run pnpm bundle first.`;
      if (requireBundles) problem(bundle, DOC.hostDeps, text);
      else warnings.push(text);
      continue;
    }
    const declared = new Set(Object.keys(a.manifest.hostDependencies ?? {}));
    const [imports] = parse(readFileSync(bundle, "utf8"));
    const bare = new Set(
      imports.filter((i) => i.d === -1 && i.n && !/^[./]/.test(i.n)).map((i) => packageOf(i.n))
    );
    for (const pkg of [...bare].sort()) {
      if (declared.has(pkg)) continue;
      problem(
        a.manifestFile,
        DOC.hostDeps,
        `The bundle imports "${pkg}" but hostDependencies does not list it. If the host provides it, add it with the range from ` +
          `HOST_DEPENDENCIES in the SDK; if not, take it out of HOST_PROVIDED in tooling/vite.addon.ts so it is bundled.`
      );
    }
  }

  // --- classes and emoji in components ------------------------------------------------------------
  const unusedPaper = new Set(paperPages);
  for (const file of componentFiles(real)) {
    const paper = paperPages.includes(rel(real, file));
    const lines = readFileSync(file, "utf8").split("\n");
    lines.forEach((text, i) => {
      if (/^\s*(\/\/|\/\*|\*|\{\/\*)/.test(text)) return; // a comment is not rendered
      const dark = [...text.matchAll(/(?<![\w-])dark:[^\s"'`}]+/g)];
      for (const m of dark) {
        problem(
          file,
          DOC.theme,
          `"${m[0]}" is a dark: class. Use the theme token without a dark: pair (bg-card, text-success …); the theme already follows light and dark.`,
          i + 1
        );
      }
      for (const m of text.matchAll(PALETTE)) {
        if (dark.some((d) => m.index >= d.index && m.index < d.index + d[0].length)) continue;
        if (COVERED_BY_CHECK_CLASSES.test(m[0])) continue;
        if (paper) {
          unusedPaper.delete(rel(real, file));
          continue;
        }
        problem(
          file,
          DOC.theme,
          `"${m[0]}" is a palette class, which ignores the user's theme. Use a theme token (bg-muted, text-primary, text-success …).`,
          i + 1
        );
      }
      for (const m of new Set(text.match(EMOJI) ?? [])) {
        problem(
          file,
          DOC.emoji,
          `"${m}" is an emoji. Use a Phosphor icon from @wealthfolio/ui (duotone for objects and status, bold for actions), or words.`,
          i + 1
        );
      }
    });
  }

  for (const file of unusedPaper) {
    problem(
      path.join(real, "tooling/check-rules.mjs"),
      DOC.theme,
      `${file} is listed in PAPER_PAGES but uses no palette class (or is gone). Remove it from PAPER_PAGES.`
    );
  }

  // --- permissions and routes: one TypeScript program over every add-on -------------------------------
  const withEntry = addons.filter((a) => existsSync(a.entry));
  for (const a of addons.filter((x) => !withEntry.includes(x)))
    warnings.push(
      `${rel(real, a.entry)} does not exist; its permissions and routes were not checked`
    );
  if (withEntry.length === 0) return { problems, warnings };
  // A program per add-on took minutes on the NAS; one over all of them takes about 20 seconds.
  const config = ts.getParsedCommandLineOfConfigFile(
    path.join(withEntry[0].dir, "tsconfig.json"),
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic() {},
    }
  );
  const program = ts.createProgram(
    withEntry.map((a) => a.entry),
    config.options
  );
  const checker = program.getTypeChecker();
  const isOwn = (f) =>
    !f.includes("/node_modules/") &&
    !f.endsWith(".d.ts") &&
    /^(addons|packages)\//.test(rel(real, f));
  const isSdk = (f) => /@wealthfolio[/+]addon-sdk[/@]/.test(f);
  const line = (n) => n.getSourceFile().getLineAndCharacterOfPosition(n.getStart()).line + 1;
  const where = (n) => `${rel(real, n.getSourceFile().fileName)}:${line(n)}`;

  const sdkFunctions = new Set(PERMISSION_CATEGORIES.flatMap((c) => c.functions));
  // Only identifiers that can lead somewhere are resolved (a symbol lookup on every one is slow):
  // SDK function names, and anything this repo declares, imports or re-exports under that name.
  const interesting = new Set(sdkFunctions);
  for (const sf of program.getSourceFiles().filter((f) => isOwn(f.fileName))) {
    for (const st of sf.statements) {
      if (st.name?.text) interesting.add(st.name.text);
      if (ts.isVariableStatement(st))
        for (const d of st.declarationList.declarations)
          if (ts.isIdentifier(d.name)) interesting.add(d.name.text);
      if (ts.isImportDeclaration(st) && st.importClause) {
        const { name, namedBindings } = st.importClause;
        if (name) interesting.add(name.text);
        if (namedBindings && ts.isNamespaceImport(namedBindings))
          interesting.add(namedBindings.name.text);
        if (namedBindings && ts.isNamedImports(namedBindings))
          for (const e of namedBindings.elements) interesting.add(e.name.text);
      }
      if (ts.isExportDeclaration(st) && st.exportClause && ts.isNamedExports(st.exportClause)) {
        for (const e of st.exportClause.elements) interesting.add(e.name.text);
      }
    }
  }

  const categoryOf = (iface) => {
    const id = CATEGORY_OF_INTERFACE[iface] ?? iface.replace(/API$/, "").toLowerCase();
    if (NO_PERMISSION_INTERFACES.has(iface) || isBaselineCategory(id)) return "baseline";
    return PERMISSION_CATEGORIES.some((c) => c.id === id) ? id : undefined;
  };
  const topStatement = (n) => {
    while (n.parent && !ts.isSourceFile(n.parent)) n = n.parent;
    return n;
  };

  /**
   * What an add-on can reach from its addon.tsx: follows every identifier to its declaration, in the
   * add-on and the kit, one top-level statement at a time. Calls through `any` or a computed key are
   * invisible to it.
   */
  function reach(entry) {
    const used = new Map(); // "category.fn" -> { where, how }
    const unmapped = new Map(); // "Interface.member" -> where
    const seen = new Set();
    const note = (key, n, how) => used.has(key) || used.set(key, { where: where(n), how });
    const visit = (statement) => {
      if (seen.has(statement)) return;
      seen.add(statement);
      const walk = (n) => {
        // `auth: { type, secretKey }` on a network request makes the host read a secret (`secrets.use`).
        if (ts.isPropertyAssignment(n) && ts.isIdentifier(n.name) && n.name.text === "auth") {
          const t = checker.getTypeAtLocation(n.initializer);
          if (t.getProperty("secretKey") && t.getProperty("type"))
            note("secrets.use", n, "a request with auth.secretKey");
        }
        if (ts.isIdentifier(n) && interesting.has(n.text)) {
          let symbol = ts.isShorthandPropertyAssignment(n.parent)
            ? checker.getShorthandAssignmentValueSymbol(n.parent)
            : checker.getSymbolAtLocation(n);
          if (symbol && symbol.flags & ts.SymbolFlags.Alias)
            symbol = checker.getAliasedSymbol(symbol);
          for (const d of symbol?.declarations ?? []) {
            const file = d.getSourceFile().fileName;
            if (isOwn(file)) visit(topStatement(d));
            else if (isSdk(file) && (ts.isMethodSignature(d) || ts.isPropertySignature(d))) {
              let p = d.parent;
              while (p && !ts.isInterfaceDeclaration(p)) p = p.parent;
              const iface = p?.name.text;
              if (!iface || !/API$/.test(iface) || iface === "HostAPI") continue;
              const category = categoryOf(iface);
              if (category === "baseline") continue;
              if (!category) unmapped.set(`${iface}.${symbol.name}`, where(n));
              else if (
                PERMISSION_CATEGORIES.find((c) => c.id === category).functions.includes(symbol.name)
              )
                note(`${category}.${symbol.name}`, n, `ctx.api.${category}.${symbol.name}`);
            }
          }
        }
        ts.forEachChild(n, walk);
      };
      walk(statement);
    };
    for (const st of program.getSourceFile(entry).statements) visit(st);
    return { used, unmapped };
  }

  const stale = new Set(exceptions.map((e) => `${e.addon} ${e.permission}`));
  for (const a of withEntry) {
    const { used, unmapped } = reach(a.entry);
    for (const [member, at] of unmapped) {
      problem(
        a.entry,
        DOC.permissions,
        `${member} (${at}) belongs to an SDK interface that tooling/check-rules.mjs does not map to a permission category. Map it in CATEGORY_OF_INTERFACE or NO_PERMISSION_INTERFACES.`
      );
    }
    const declared = new Map(
      (a.manifest.permissions ?? []).map((p) => [p.category, new Set(p.functions)])
    );
    for (const [key, { where: at, how }] of [...used].sort()) {
      const [category, fn] = key.split(".");
      if (declared.get(category)?.has(fn)) continue;
      if (exceptions.some((e) => e.addon === a.name && e.permission === key)) {
        stale.delete(`${a.name} ${key}`);
        continue;
      }
      if (a.name === "payslips" && (category === "network" || category === "secrets")) {
        problem(
          a.manifestFile,
          DOC.payslips,
          `${how} (${at}) reaches the "${category}" permission. Remove the call: Payslips never leave the sandbox.`
        );
        continue;
      }
      const fix = declared.has(category)
        ? `add "${fn}" to the "${category}" permission`
        : `add a "${category}" permission that lists "${fn}"`;
      problem(
        a.manifestFile,
        DOC.permissions,
        `${how} is reachable from addon.tsx (${at}) but manifest.json does not declare ${key}. In manifest.json ${fix}, or remove the call.`
      );
    }
  }
  for (const s of stale) {
    const [addon, permission] = s.split(" ");
    problem(
      path.join(real, "tooling/check-rules.mjs"),
      DOC.permissions,
      `The exception for ${addon} ${permission} is no longer needed (the manifest declares it, or addon.tsx no longer reaches it). Remove it from EXCEPTIONS.`
    );
  }

  // --- routes: contributes.routes against registerPages ---------------------------------------------
  const literal = (e) => {
    const t = checker.getTypeAtLocation(e);
    return t.isStringLiteral() ? t.value : undefined;
  };
  for (const a of withEntry) {
    const pages = new Map(); // id -> { path, at }
    for (const sf of program
      .getSourceFiles()
      .filter(
        (f) =>
          f.fileName.startsWith(`${a.dir}/src/`) &&
          isOwn(f.fileName) &&
          !/\.test\.tsx?$/.test(f.fileName)
      )) {
      const find = (n) => {
        if (
          ts.isCallExpression(n) &&
          ts.isIdentifier(n.expression) &&
          n.expression.text === "registerPages"
        ) {
          const list = n.arguments[2];
          if (!list || !ts.isArrayLiteralExpression(list))
            warnings.push(
              `${where(n)}: registerPages is not given an array literal, so its route ids were not checked`
            );
          else {
            for (const el of list.elements) {
              const prop = (name) =>
                el.properties?.find((p) => ts.isPropertyAssignment(p) && p.name.getText() === name)
                  ?.initializer;
              const id = prop("id") && literal(prop("id"));
              const pagePath = prop("path") ? literal(prop("path")) : "";
              if (id === undefined || pagePath === undefined)
                warnings.push(
                  `${where(el)}: a registerPages route id or path is not a string literal, so it was not checked`
                );
              else pages.set(id, { path: pagePath, node: el });
            }
          }
        }
        ts.forEachChild(n, find);
      };
      find(sf);
    }
    const routes = new Map((a.manifest.contributes?.routes ?? []).map((r) => [r.id, r.path ?? ""]));
    for (const [id, manifestPath] of routes) {
      const page = pages.get(id);
      if (!page)
        problem(
          a.manifestFile,
          DOC.routes,
          `Route "${id}" is in manifest.json contributes.routes but not registered by registerPages in addon.tsx. Register it or remove it from the manifest.`
        );
      else if (page.path !== manifestPath) {
        problem(
          a.manifestFile,
          DOC.routes,
          `Route "${id}" has path "${manifestPath}" in manifest.json but "${page.path}" in registerPages (${where(page.node)}). Make them the same.`
        );
      }
    }
    for (const [id, { node }] of pages) {
      if (!routes.has(id))
        problem(
          node.getSourceFile().fileName,
          DOC.routes,
          `Route "${id}" is registered by registerPages but missing from contributes.routes in manifest.json. Add it there, or remove the page.`,
          line(node)
        );
    }
  }

  return { problems, warnings };
}

// The utilities that take a colour, for every Tailwind palette name with a shade number.
const PALETTE =
  /(?<![\w-])(?:accent|bg|border|caret|decoration|divide|fill|from|outline|placeholder|ring|shadow|stroke|text|to|via)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3}(?:\/\d+)?/g;
// check-classes.mjs already reports these (its RULES); not repeated here.
const COVERED_BY_CHECK_CLASSES = /^(?:text|bg|border)-(?:green|amber|red|yellow|emerald|orange)-/;
// Extended_Pictographic also holds ©, ®, ™ and the arrows, which are ordinary typography.
const EMOJI = /(?![©®™\u2190-\u21FF])\p{Extended_Pictographic}/gu;

/** Every component file: `.tsx` in `src` of each add-on and package, tests excluded. */
function componentFiles(root) {
  return ["addons", "packages"].flatMap((top) =>
    readdirSync(path.join(root, top)).flatMap((name) => {
      const dir = path.join(root, top, name, "src");
      if (!existsSync(dir)) return [];
      return readdirSync(dir, { recursive: true })
        .filter((f) => f.endsWith(".tsx") && !f.endsWith(".test.tsx"))
        .map((f) => path.join(dir, f));
    })
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const { problems, warnings } = await checkRules(root, {
    requireBundles: process.env.CI === "true",
  });
  for (const w of warnings) console.warn(`warning: ${w}`);
  for (const p of problems)
    console.error(`${p.file}${p.line ? `:${p.line}` : ""}\n  ${p.doc}\n  ${p.message}\n`);
  console.log(
    problems.length === 0
      ? "rules check: no problems"
      : `rules check: ${problems.length} problem(s)`
  );
  process.exit(problems.length > 0 ? 1 : 0);
}
