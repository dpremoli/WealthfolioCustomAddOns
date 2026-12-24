#!/usr/bin/env node
// Checks the written rules (CLAUDE.md, DESIGN.md, README, the Payslips spec) that no other check
// enforces. Every problem names the document and its heading, not a quote of the rule, which may be
// reworded, and says what to change.
//
//   node tooling/check-rules.mjs      (CI=true: a missing bundle, addon.tsx or SDK version is a problem)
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
  forms: 'CLAUDE.md, "Sandbox rules that bite"',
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
  // An input that is missing: a warning, but a problem in CI, which has built everything. Routes written
  // in a way this cannot read stay a warning in CI too.
  const unchecked = (file, doc, message) =>
    requireBundles ? problem(file, doc, message) : warnings.push(message);

  // --- manifest: sdkVersion, minWealthfolioVersion, Payslips -------------------------------------
  const catalog = /^\s*"?@wealthfolio\/addon-sdk"?:\s*["']?[\^~]?(\d+\.\d+\.\d+)/m.exec(
    readFileSync(path.join(real, "pnpm-workspace.yaml"), "utf8")
  )?.[1];
  if (!catalog)
    unchecked(
      path.join(real, "pnpm-workspace.yaml"),
      DOC.sdk,
      "pnpm-workspace.yaml: no @wealthfolio/addon-sdk entry in the catalog; sdkVersion and minWealthfolioVersion not checked"
    );
  for (const a of addons) {
    const { sdkVersion, minWealthfolioVersion: min } = a.manifest;
    const move = "or move the catalog entry in pnpm-workspace.yaml if that is the change";
    if (catalog && sdkVersion !== catalog)
      problem(
        a.manifestFile,
        DOC.sdk,
        `sdkVersion is "${sdkVersion}" but the pnpm catalog pins @wealthfolio/addon-sdk at ^${catalog}. ` +
          `Set sdkVersion to "${catalog}" in manifest.json, ${move}.`
      );
    // A host newer than the SDK is fine; one older than it lacks what the SDK calls.
    if (catalog && !(min && compareVersions(min, catalog) >= 0))
      problem(
        a.manifestFile,
        DOC.sdk,
        `minWealthfolioVersion is "${min ?? ""}", lower than the ^${catalog} the pnpm catalog pins @wealthfolio/addon-sdk at, ` +
          `which needs a host at least that new. Set it to "${catalog}" or higher in manifest.json, ${move}.`
      );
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
      unchecked(
        bundle,
        DOC.hostDeps,
        `${rel(real, bundle)} does not exist, so hostDependencies cannot be checked. Run pnpm bundle first.`
      );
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
    const lines = blankComments(ts, readFileSync(file, "utf8"), file).split("\n");
    lines.forEach((text, i) => {
      const dark = [...text.matchAll(DARK)];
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
        if (COVERED_BY_HOST_CLASSES.test(m[0])) continue;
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
      for (const m of new Set(text.match(FORM) ?? [])) {
        problem(
          file,
          DOC.forms,
          `"${m}" needs a form, and the host's sandbox drops every form submit before onSubmit runs. Use FieldGroup from @wf-addons/kit/ui and the button's onClick.`,
          i + 1
        );
      }
      for (const m of new Set(text.match(EMOJI) ?? [])) {
        problem(
          file,
          DOC.emoji,
          `"${m}" is an emoji. Use a Phosphor icon from @wealthfolio/ui, as DESIGN.md describes, or words.`,
          i + 1
        );
      }
    });
  }

  for (const file of unusedPaper) {
    problem(
      path.join(real, "tooling/check-rules.mjs"),
      DOC.theme,
      `Delete "${file}" from PAPER_PAGES in tooling/check-rules.mjs: it uses no palette class any more (or the file is gone).`
    );
  }

  // --- permissions and routes: one TypeScript program over every add-on -------------------------------
  const withEntry = addons.filter((a) => existsSync(a.entry));
  for (const a of addons.filter((x) => !withEntry.includes(x)))
    unchecked(
      a.entry,
      DOC.permissions,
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
   * add-on and the kit, one top-level statement at a time. It sees `ctx.api.x.y()`, a bracket call with a
   * string literal, and a destructured name or a nested pattern with plain or renamed keys. It still misses:
   * a string-literal or computed key inside a destructuring pattern (`const { "getAll": f } = ...`,
   * `const { [k]: f } = ...`), destructuring assignment (`({ getAll: f } = ctx.api.activities)`), a
   * `req.auth = { secretKey }` set after the request object was made, and calls through `any` or a computed
   * key. A permission used only that way is not reported as missing.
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
        // `auth: { type, secretKey }` on a network request makes the host read a secret (`secrets.use`),
        // whether it is written out, shorthand (`{ url, auth }`) or `cond ? { … } : undefined`.
        if (
          (ts.isPropertyAssignment(n) || ts.isShorthandPropertyAssignment(n)) &&
          n.name.text === "auth"
        ) {
          const t = checker.getNonNullableType(
            checker.getTypeAtLocation(ts.isPropertyAssignment(n) ? n.initializer : n.name)
          );
          if (t.getProperty("secretKey") && t.getProperty("type"))
            note("secrets.use", n, "a request with auth.secretKey");
        }
        // A member can be named by an identifier or by `obj["name"]`.
        const name =
          ts.isIdentifier(n) ||
          (ts.isStringLiteralLike(n) &&
            ts.isElementAccessExpression(n.parent) &&
            n.parent.argumentExpression === n);
        if (name && interesting.has(n.text)) {
          let symbol = ts.isShorthandPropertyAssignment(n.parent)
            ? checker.getShorthandAssignmentValueSymbol(n.parent)
            : checker.getSymbolAtLocation(n);
          // `const { getHoldings } = ctx.api.portfolio` names a new variable; the SDK member is on the
          // type being taken apart.
          const el = n.parent;
          if (ts.isBindingElement(el) && el.name === n && !el.propertyName) {
            const taken = checker.getNonNullableType(checker.getTypeAtLocation(el.parent));
            symbol = taken.getProperty(n.text) ?? symbol;
          }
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
  // The string a property of an object literal holds, if it is a literal type (a `const` counts).
  const literal = (p) => {
    const t = ts.isShorthandPropertyAssignment(p)
      ? checker.getTypeOfSymbolAtLocation(checker.getShorthandAssignmentValueSymbol(p), p)
      : ts.isPropertyAssignment(p) && checker.getTypeAtLocation(p.initializer);
    return t?.isStringLiteral() ? t.value : undefined;
  };
  // `pages` in `registerPages(ctx, id, pages)` -> the array literal in `const pages = [...]`. If the name
  // is used anywhere else (`pages.push(...)`, a reassignment, an export), the literal is not what
  // registerPages gets: `changed` is true and the list is treated as unreadable.
  const arrayOf = (e) => {
    const symbol = ts.isIdentifier(e) ? checker.getSymbolAtLocation(e) : undefined;
    const d = symbol?.valueDeclaration;
    if (!d || !ts.isVariableDeclaration(d) || !d.initializer) return { list: e };
    let changed = d.parent.parent?.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    const look = (n) => {
      if (
        ts.isIdentifier(n) &&
        n !== d.name &&
        n !== e &&
        checker.getSymbolAtLocation(n) === symbol
      )
        changed = true;
      if (!changed) ts.forEachChild(n, look);
    };
    for (const f of program.getSourceFiles().filter((f) => isOwn(f.fileName))) look(f);
    return { list: d.initializer, changed };
  };
  for (const a of withEntry) {
    const pages = new Map(); // id -> { path, node }
    let unreadable = false;
    const skip = (n, why) => {
      unreadable = true;
      warnings.push(`${where(n)}: ${why}, so the routes of ${a.name} were not checked`);
    };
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
          const { list, changed } = n.arguments[2] ? arrayOf(n.arguments[2]) : {};
          if (changed)
            skip(
              n,
              "the list given to registerPages is also used elsewhere (push, reassignment, export)"
            );
          else if (!list || !ts.isArrayLiteralExpression(list))
            skip(n, "registerPages is not given an array literal");
          // One unreadable list is enough to skip the comparison, so its elements don't matter then.
          for (const el of unreadable ? [] : list.elements) {
            const prop = (name) => el.properties?.find((x) => x.name?.text === name);
            const id = prop("id") && literal(prop("id"));
            const pagePath = prop("path") ? literal(prop("path")) : "";
            if (id === undefined || pagePath === undefined)
              skip(el, "a registerPages route id or path is not a string literal");
            else pages.set(id, { path: pagePath, node: el });
          }
        }
        ts.forEachChild(n, find);
      };
      find(sf);
    }
    if (unreadable) continue;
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

// The utilities that take a colour (`border` and `ring` with a side or `-offset`), for every Tailwind
// palette name with a shade number, and for black and white.
const COLORS =
  "(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\\d{2,3}|black|white";
const PALETTE = new RegExp(
  `(?<![\\w-])(?:accent|bg|border(?:-[xytblrse])?|caret|decoration|divide|fill|from|outline|placeholder|ring(?:-offset)?|shadow|stroke|text|to|via)-(?:${COLORS})(?:/\\d+)?(?![\\w-])`,
  "g"
);
const DARK = /(?<![\w-])(?:group-|peer-)?dark:[^\s"'`}]+/g;
// The host-classes check already reports these; not repeated here.
const COVERED_BY_HOST_CLASSES = /^(?:text|bg|border)-(?:green|amber|red|yellow|emerald|orange)-/;
// `<form`, or a button that needs one. Comments are blanked out before this is matched.
const FORM = /<form(?=[\s>]|$)|type="submit"/g;
// A flag is two regional indicators. Extended_Pictographic also holds ©, ®, ™ and the arrows, which
// are ordinary typography.
const EMOJI = /\p{Regional_Indicator}{2}|(?![©®™\u2190-\u21FF])\p{Extended_Pictographic}/gu;

/** 3.11.0 vs 3.9.2: negative, zero or positive. */
function compareVersions(a, b) {
  const [x, y] = [a, b].map((v) => v.split(".").map((n) => Number.parseInt(n, 10) || 0));
  return x.reduce((d, n, i) => d || n - (y[i] ?? 0), 0);
}

/**
 * `text` with every comment replaced by spaces (newlines kept, so line numbers hold). The parser says
 * what is a comment: `//` in a string or in JSX text is not one, and `{/* … *\/}` is.
 */
export function blankComments(ts, text, file) {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const spans = new Map(); // start -> end
  const walk = (n) => {
    if (n.kind === ts.SyntaxKind.JsxText) return;
    // The text of a JSDoc comment is not code and holds no comments of its own; its tags are nodes whose
    // positions fall inside it, so a `//` there would otherwise start a "comment" that runs on past its end.
    if (n.kind >= ts.SyntaxKind.FirstJSDocNode && n.kind <= ts.SyntaxKind.LastJSDocNode) return;
    // A SyntaxList starts where its first child does, which may be JSX text; its children are walked.
    if (n.kind !== ts.SyntaxKind.SyntaxList)
      for (const c of [
        ...(ts.getLeadingCommentRanges(text, n.pos) ?? []),
        ...(ts.getTrailingCommentRanges(text, n.pos) ?? []),
      ])
        spans.set(c.pos, c.end);
    n.getChildren(sf).forEach(walk);
  };
  walk(sf);
  let out = "";
  let at = 0;
  for (const [start, end] of [...spans].sort((x, y) => x[0] - y[0])) {
    if (start < at) continue; // inside a span already blanked: never repeat text
    out += text.slice(at, start) + text.slice(start, end).replace(/[^\n]/g, " ");
    at = end;
  }
  return out + text.slice(at);
}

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
