import assert from "node:assert/strict";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { blankComments, checkRules } from "./check-rules.mjs";

// Small made-up projects in a temporary folder, with the real TypeScript and SDK linked in. One
// project holds an add-on per scenario, so the slow part (a TypeScript program) runs once or twice.

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const kitModules = path.join(repo, "packages/addon-kit/node_modules");
const sdk = realpathSync(path.join(kitModules, "@wealthfolio/addon-sdk"));

const PURPOSE = "test";
const perm = (category, ...functions) => ({ category, functions, purpose: PURPOSE });
const HOST = { react: "^19.2.0" };

function manifest(extra = {}) {
  return {
    id: "x-addon",
    version: "1.0.0",
    sdkVersion: "3.11.0",
    minWealthfolioVersion: "3.11.0",
    hostDependencies: HOST,
    permissions: [],
    ...extra,
  };
}

const SDK_IMPORT = 'import type { AddonEnableFunction } from "@wealthfolio/addon-sdk";\n';
const enable = (body, imports = "") =>
  `${SDK_IMPORT}${imports}const enable: AddonEnableFunction = (ctx) => {\n${body}\n};\nexport default enable;\n`;

// The shared kit: `usedByKit` calls accounts.create, `neverCalled` calls spending.deleteRule.
const KIT = `
import type { AddonContext, NetworkRequest } from "@wealthfolio/addon-sdk";
export function usedByKit(ctx: AddonContext) { return ctx.api.accounts.create({} as never); }
export function neverCalled(ctx: AddonContext) { return ctx.api.spending.deleteRule("x"); }
export function brokered(ctx: AddonContext, req: NetworkRequest) { return ctx.api.network.request(req); }
export function registerPages(_ctx: AddonContext, _id: string, _pages: { id: string; path?: string; component: unknown }[]) {}
`;

const DIST = (...pkgs) => pkgs.map((p) => `import "${p}";`).join("\n") + "\nexport default 1;\n";

const addons = {
  clean: {
    manifest: manifest({ permissions: [perm("activities", "getAll")] }),
    // Baseline calls (logger, storage, navigation) need no permission.
    src: enable(
      "void ctx.api.activities.getAll('a'); ctx.api.logger.info('x'); void ctx.api.storage.get('k'); ctx.api.navigation.navigate('/');"
    ),
  },
  direct: {
    manifest: manifest({ permissions: [perm("activities", "getAll")] }),
    src: enable("void ctx.api.activities.import([]);"),
  },
  destructured: {
    manifest: manifest(),
    src: enable("const { activities } = ctx.api;\nvoid activities.saveMany([]);"),
  },
  viakit: {
    manifest: manifest(),
    src: enable("void usedByKit(ctx);", 'import { usedByKit } from "@wf-addons/kit";\n'),
  },
  secretkey: {
    manifest: manifest({ permissions: [perm("network", "request")] }),
    src: enable(
      'void brokered(ctx, { url: "https://x.test", auth: { type: "bearer", secretKey: "k" } });',
      'import { brokered } from "@wf-addons/kit";\n'
    ),
  },
  secretok: {
    manifest: manifest({ permissions: [perm("network", "request"), perm("secrets", "use")] }),
    src: enable(
      'void ctx.api.network.request({ url: "https://x.test", auth: { type: "basic", secretKey: "k" } });'
    ),
  },
  excepted: {
    manifest: manifest(),
    src: enable(
      "void neverCalledHere(ctx);",
      'import { neverCalled as neverCalledHere } from "@wf-addons/kit";\n'
    ),
  },
  routes: {
    manifest: manifest({
      contributes: { routes: [{ id: "a" }, { id: "b", path: "settings" }, { id: "c" }] },
    }),
    src: enable(
      'registerPages(ctx, "x-addon", [{ id: "a", component: 1 }, { id: "b", path: "setting", component: 1 }, { id: "d", component: 1 }]);',
      'import { registerPages } from "@wf-addons/kit";\n'
    ),
  },
  // Permission calls the symbol lookup used to miss: the symbol of a destructured name is the local
  // variable, and a string-literal key has no identifier.
  bindplain: {
    manifest: manifest(),
    src: enable('const { getHoldings } = ctx.api.portfolio;\nvoid getHoldings("a");'),
  },
  bindrename: {
    manifest: manifest(),
    src: enable('const { getHoldings: holdings } = ctx.api.portfolio;\nvoid holdings("a");'),
  },
  bindnested: {
    manifest: manifest(),
    src: enable('const { api: { portfolio: { getHoldings } } } = ctx;\nvoid getHoldings("a");'),
  },
  elemaccess: {
    manifest: manifest(),
    src: enable('void ctx.api.portfolio["getHoldings"]("a");'),
  },
  authshort: {
    manifest: manifest({ permissions: [perm("network", "request")] }),
    src: enable(
      'const auth = { type: "bearer" as const, secretKey: "k" };\nvoid ctx.api.network.request({ url: "https://x.test", auth });'
    ),
  },
  authoptional: {
    manifest: manifest({ permissions: [perm("network", "request")] }),
    src: enable(
      'const signedIn = ctx.api.logger !== undefined;\nvoid ctx.api.network.request({ url: "https://x.test", auth: signedIn ? { type: "bearer" as const, secretKey: "k" } : undefined });'
    ),
  },
  // Pages in a const, and `{ id, path }` shorthand: read, and compared.
  routesconst: {
    manifest: manifest({ contributes: { routes: [{ id: "a" }, { id: "b", path: "settings" }] } }),
    src: enable(
      'const pages = [{ id: "a", component: 1 }, { id: "b", path: "setting", component: 1 }];\nregisterPages(ctx, "x-addon", pages);',
      'import { registerPages } from "@wf-addons/kit";\n'
    ),
  },
  routesshort: {
    manifest: manifest({ contributes: { routes: [{ id: "a", path: "settings" }, { id: "b" }] } }),
    src: enable(
      'const id = "a";\nconst path = "settings";\nregisterPages(ctx, "x-addon", [{ id, path, component: 1 }]);',
      'import { registerPages } from "@wf-addons/kit";\n'
    ),
  },
  // Anything unreadable: a warning, and no comparison for this add-on.
  routesopaque: {
    manifest: manifest({ contributes: { routes: [{ id: "a" }, { id: "z" }] } }),
    src: enable(
      'const build = () => [{ id: "a", component: 1 }];\nregisterPages(ctx, "x-addon", build());',
      'import { registerPages } from "@wf-addons/kit";\n'
    ),
  },
  routesdynamic: {
    manifest: manifest({ contributes: { routes: [{ id: "a" }, { id: "z" }] } }),
    src: enable(
      'registerPages(ctx, "x-addon", [{ id: "a", component: 1 }, { id: String(Date.now()), component: 1 }]);',
      'import { registerPages } from "@wf-addons/kit";\n'
    ),
  },
  // The list is changed after it is declared: what registerPages gets is not what the literal says.
  routespush: {
    manifest: manifest({ contributes: { routes: [{ id: "a" }, { id: "z" }] } }),
    src: enable(
      'const pages = [{ id: "a", component: 1 }];\npages.push({ id: "z", component: 1 });\nregisterPages(ctx, "x-addon", pages);',
      'import { registerPages } from "@wf-addons/kit";\n'
    ),
  },
  routesused: {
    manifest: manifest({ contributes: { routes: [{ id: "a" }, { id: "z" }] } }),
    src: enable(
      'const pages = [{ id: "a", component: 1 }];\nvoid pages.length;\nregisterPages(ctx, "x-addon", pages);',
      'import { registerPages } from "@wf-addons/kit";\n'
    ),
  },
  routesnone: {
    manifest: manifest({ contributes: { routes: [{ id: "a" }] } }),
    src: enable(
      'registerPages(ctx, "x-addon");',
      'import { registerPages } from "@wf-addons/kit";\n'
    ),
  },
  payslips: {
    manifest: manifest({
      network: { allowedHosts: ["x.test"] },
      permissions: [perm("network", "request")],
    }),
    src: enable("void 0;"),
  },
  oldsdk: { manifest: manifest({ sdkVersion: "3.10.0" }), src: enable("void 0;") },
  oldmin: { manifest: manifest({ minWealthfolioVersion: "3.10.0" }), src: enable("void 0;") },
  newmin: { manifest: manifest({ minWealthfolioVersion: "3.12.0" }), src: enable("void 0;") },
  hostdep: {
    manifest: manifest({ hostDependencies: { ...HOST, "@wealthfolio/ui": "^3.11.0" } }),
    dist: DIST("react", "recharts", "@wealthfolio/ui/chart", "./x.js"),
  },
  ui: {
    manifest: manifest(),
    files: {
      "src/components.tsx": [
        "export const A = () => <div className={`dark:bg-card ${'bg-blue-100'}`} />;",
        'export const B = () => <div className="from-green-500/5 ring-red-500" />;',
        "export const C = () => <span>{'\u{1F4B0}'}</span>;",
        // Not hits: theme tokens, a class the host-classes check already reports, a copyright
        // sign, an arrow, and the same words in a comment.
        'export const D = () => <p className="bg-card text-red-500">\u00A9 \u2197</p>;',
        "// dark:bg-card, bg-blue-100 and \u{1F4B0} in a comment are not rendered",
      ].join("\n"),
    },
  },
  comments: {
    manifest: manifest(),
    files: {
      "src/comments.tsx": [
        'export const A = () => <div className="bg-card" />; // was bg-blue-100',
        "/*",
        " * inner line: dark:bg-card, bg-blue-100",
        " */",
        "export const B = () => (",
        "  <div>",
        "    {/*",
        "      bg-blue-100 and \u{1F4B0} in a JSX comment",
        "    */}",
        '    <i className="ring-red-500" /> {/* bg-blue-100 */}',
        "  </div>",
        ");",
        // `//` inside a string or JSX text is not a comment.
        'export const C = () => <b title="http://x.test" className="text-blue-300">a // b</b>;',
        'export const D = () => <p>// b <i className="ring-blue-300" /></p>;',
      ].join("\n"),
    },
  },
  jsdoc: {
    manifest: manifest(),
    files: {
      // `//` inside a JSDoc comment: the code after the comment, on the same line, is still code.
      "src/jsdoc.tsx": [
        '/** @see // x */ export const A = () => <div className="ring-red-500" />;',
        '/** @see {@link http://x.test} */ export const B = () => <div className="ring-blue-300" />;',
      ].join("\n"),
    },
  },
  classes: {
    manifest: manifest(),
    files: {
      "src/classes.tsx": [
        'export const A = () => <div className="border-l-blue-500 border-t-red-500" />;',
        'export const B = () => <div className="ring-offset-blue-500 group-dark:bg-card" />;',
        'export const C = () => <div className="bg-black text-white/80" />;',
        "export const D = () => <span>{'\u{1F1E9}\u{1F1EA}'}</span>;",
        // Not hits: sizes, theme tokens, and a longer word.
        'export const E = () => <div className="border-l-4 ring-offset-2 ring-offset-background border-l-primary bg-whitespace" />;',
      ].join("\n"),
    },
  },
  forms: {
    manifest: manifest(),
    files: {
      "src/forms.tsx": [
        "// not a <form>",
        "export const A = () => <form onSubmit={() => {}} />;",
        'export const B = () => <button type="submit" />;',
        "export const C = () => <Formatted />;",
        "export const D = () => <form",
        "  onSubmit={() => {}} />;",
      ].join("\n"),
    },
  },
  paper: {
    manifest: manifest(),
    files: {
      "src/paper.tsx": 'export const P = () => <div className="border-neutral-300 bg-white" />;',
      "src/plain.tsx": 'export const Q = () => <div className="bg-card" />;',
    },
  },
  nobundle: { manifest: manifest(), dist: null },
};

const catalog = (sdkRange) =>
  `packages:\n  - "addons/*"\n\ncatalog:\n  "@wealthfolio/addon-sdk": ${sdkRange}\n  react: ^19.2.4\n`;

function write(file, text) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}

// `src: null` leaves an add-on without src/addon.tsx.
function makeProject(specs = addons, workspace = catalog("^3.11.0")) {
  const root = mkdtempSync(path.join(tmpdir(), "check-rules-"));
  write(path.join(root, "pnpm-workspace.yaml"), workspace);
  copyFileSync(path.join(repo, "tsconfig.base.json"), path.join(root, "tsconfig.base.json"));
  const kit = path.join(root, "packages/addon-kit");
  write(
    path.join(kit, "package.json"),
    JSON.stringify({ name: "@wf-addons/kit", type: "module", exports: { ".": "./src/index.ts" } })
  );
  write(path.join(kit, "src/index.ts"), KIT);
  symlinkSync(kitModules, path.join(kit, "node_modules"));
  for (const [name, a] of Object.entries(specs)) {
    const dir = path.join(root, "addons", name);
    write(path.join(dir, "manifest.json"), JSON.stringify(a.manifest));
    write(
      path.join(dir, "tsconfig.json"),
      '{ "extends": "../../tsconfig.base.json", "include": ["src"] }'
    );
    if (a.src !== null) write(path.join(dir, "src/addon.tsx"), a.src ?? enable("void 0;"));
    for (const [f, text] of Object.entries(a.files ?? {})) write(path.join(dir, f), text);
    if (a.dist !== null) write(path.join(dir, "dist/addon.js"), a.dist ?? DIST("react"));
    mkdirSync(path.join(dir, "node_modules/@wealthfolio"), { recursive: true });
    mkdirSync(path.join(dir, "node_modules/@wf-addons"), { recursive: true });
    symlinkSync(sdk, path.join(dir, "node_modules/@wealthfolio/addon-sdk"));
    symlinkSync(kit, path.join(dir, "node_modules/@wf-addons/kit"));
  }
  return root;
}

const paperPages = ["addons/paper/src/paper.tsx", "addons/paper/src/plain.tsx"];
const exceptions = [
  {
    addon: "excepted",
    permission: "spending.deleteRule",
    reason: "reachable in the kit, never switched on",
  },
  { addon: "clean", permission: "spending.deleteRule", reason: "stale: clean never reaches it" },
];

describe("checkRules on a made-up project", () => {
  let root;
  let result; // requireBundles off
  let strict; // requireBundles on
  before(async () => {
    root = makeProject();
    result = await checkRules(root, { requireBundles: false, exceptions, paperPages });
    strict = await checkRules(root, { requireBundles: true, exceptions, paperPages });
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  const of = (addon, r = result) => r.problems.filter((p) => p.file.startsWith(`addons/${addon}/`));
  const messages = (addon, r = result) => of(addon, r).map((p) => p.message);

  test("an add-on that declares what it calls, and calls only baseline APIs besides, is clean", () => {
    assert.deepEqual(of("clean"), []);
    assert.deepEqual(of("secretok"), []);
  });

  test("an undeclared call made directly is found, and the failure says what to change", () => {
    const [p, ...rest] = of("direct");
    assert.equal(rest.length, 0);
    assert.equal(p.file, "addons/direct/manifest.json");
    assert.match(p.doc, /^CLAUDE\.md, "/);
    assert.match(p.message, /activities\.import/);
    assert.match(p.message, /addon\.tsx:\d+/, "names where the call is");
    assert.match(p.message, /add "import" to the "activities" permission/i);
  });

  test("a call through a destructured `activities` is found", () => {
    assert.match(messages("destructured").join("\n"), /activities\.saveMany/);
  });

  test("a call in a kit function the add-on uses is found; one it never uses is not", () => {
    const text = messages("viakit").join("\n");
    assert.match(text, /accounts\.create/);
    assert.match(text, /packages\/addon-kit\/src\/index\.ts:\d+/);
    assert.doesNotMatch(text, /deleteRule/);
  });

  test("auth: { secretKey } on a request counts as secrets.use", () => {
    const text = messages("secretkey").join("\n");
    assert.match(text, /secrets\.use/);
    assert.match(text, /secretKey/);
    assert.doesNotMatch(text, /network\.request/);
  });

  test("a call through a destructured name, a nested pattern or a string key is found", () => {
    for (const name of ["bindplain", "bindrename", "bindnested", "elemaccess"]) {
      assert.equal(of(name).length, 1, name);
      assert.match(of(name)[0].message, /portfolio\.getHoldings/, name);
    }
  });

  test("auth passed as shorthand, or as a value that may be undefined, counts as secrets.use", () => {
    for (const name of ["authshort", "authoptional"]) {
      assert.match(messages(name).join("\n"), /secrets\.use/, name);
    }
  });

  test("an exception is honoured, and one that is no longer needed is a problem", () => {
    assert.deepEqual(of("excepted"), []);
    const [p, ...rest] = result.problems.filter(
      (x) => /spending\.deleteRule/.test(x.message) && x.file.includes("check-rules")
    );
    assert.equal(rest.length, 0);
    assert.match(p.message, /clean/);
    assert.match(p.message, /remove/i);
  });

  test("a route id or path that differs between manifest and registerPages is found", () => {
    const text = messages("routes").join("\n");
    assert.match(text, /"b".*"settings".*"setting"/s, "same id, different path");
    assert.match(text, /"c".*manifest.*not registered/s, "in the manifest only");
    assert.match(text, /"d".*registered.*manifest/s, "in registerPages only");
    assert.equal(of("routes").length, 3);
    assert.match(of("routes")[0].doc, /^CLAUDE\.md, "/);
  });

  test("pages in a const and shorthand `{ id, path }` are read and compared", () => {
    const [p, ...rest] = of("routesconst");
    assert.equal(rest.length, 0);
    assert.match(p.message, /"b".*"settings".*"setting"/s);
    const [q, ...more] = of("routesshort");
    assert.equal(more.length, 0, "a and its path match; only b is missing");
    assert.match(q.message, /"b".*not registered/s);
  });

  test("an add-on whose pages cannot be read gets a warning and no route comparison", () => {
    for (const name of [
      "routesopaque",
      "routesdynamic",
      "routespush",
      "routesused",
      "routesnone",
    ]) {
      assert.deepEqual(of(name), [], name);
      assert.ok(
        result.warnings.some(
          (w) => w.includes(`addons/${name}/`) && /not checked|not given/.test(w)
        ),
        name
      );
    }
  });

  test("Payslips with network or secrets is found, citing its spec", () => {
    const p = of("payslips");
    assert.equal(p.length, 2, "the manifest's network block and its network permission");
    assert.ok(p.every((x) => /payslips-addon-design\.md, "Hard constraints"/.test(x.doc)));
    assert.match(p.map((x) => x.message).join("\n"), /remove/i);
  });

  test("minWealthfolioVersion below the SDK version is found; a higher one is fine", () => {
    const [p, ...rest] = of("oldmin");
    assert.equal(rest.length, 0);
    assert.match(p.message, /minWealthfolioVersion/);
    assert.match(p.message, /lower/);
    assert.match(p.message, /3\.10\.0/);
    assert.match(p.message, /"3\.11\.0" or higher/);
    assert.deepEqual(of("newmin"), []);
  });

  test("sdkVersion that differs from the pnpm catalog is found", () => {
    const [p, ...rest] = of("oldsdk");
    assert.equal(rest.length, 0);
    assert.match(p.message, /sdkVersion/);
    assert.match(p.message, /3\.10\.0/);
    assert.match(p.message, /3\.11\.0/);
    assert.match(p.doc, /^README\.md, "/);
  });

  test("a host package the bundle imports must be in hostDependencies", () => {
    const [p, ...rest] = of("hostdep");
    assert.equal(
      rest.length,
      0,
      "react and a subpath of @wealthfolio/ui are declared; only recharts is missing"
    );
    assert.match(p.message, /recharts/);
    assert.match(p.message, /hostDependencies/);
  });

  test("dark: and numbered palette classes are found; theme tokens, the host-classes check's own hits and prose are not", () => {
    const found = of("ui").map((p) => `${p.file}:${p.line} ${p.message.match(/"([^"]+)"/)[1]}`);
    assert.deepEqual(found.sort(), [
      "addons/ui/src/components.tsx:1 bg-blue-100",
      "addons/ui/src/components.tsx:1 dark:bg-card",
      "addons/ui/src/components.tsx:2 from-green-500/5",
      "addons/ui/src/components.tsx:2 ring-red-500",
      "addons/ui/src/components.tsx:3 \u{1F4B0}",
    ]);
    assert.ok(of("ui").every((p) => /^DESIGN\.md, "/.test(p.doc)));
  });

  test("a comment is blanked out whole: a trailing one, and the inner lines of block and JSX comments", () => {
    const found = of("comments").map(
      (p) => `${p.file}:${p.line} ${p.message.match(/"([^"]+)"/)[1]}`
    );
    assert.deepEqual(found.sort(), [
      "addons/comments/src/comments.tsx:10 ring-red-500",
      "addons/comments/src/comments.tsx:13 text-blue-300",
      "addons/comments/src/comments.tsx:14 ring-blue-300",
    ]);
  });

  test("a JSDoc comment with `//` in it hides nothing after it, and the text keeps its length", () => {
    const found = of("jsdoc").map((p) => `${p.line} ${p.message.match(/"([^"]+)"/)[1]}`);
    assert.deepEqual(found.sort(), ["1 ring-red-500", "2 ring-blue-300"]);
    const ts = createRequire(import.meta.url)(path.join(kitModules, "typescript"));
    assert.equal(
      blankComments(ts, "/** bg-blue-100 */ x", "x.tsx").trim(),
      "x",
      "the comment itself goes"
    );
    for (const text of [
      '/** @see // x */ export const A = () => <div className="ring-red-500" />;',
      "/** a */ /** b */ const x = 1; // c\n{/* d */}\n/* e */",
      "export const C = () => <b>a // b</b>; /* tail */",
      "",
    ])
      assert.equal(blankComments(ts, text, "x.tsx").length, text.length, text);
  });

  test("side borders, ring offsets, group-dark:, black and white, and flag emoji are found", () => {
    const found = of("classes").map((p) => `${p.line} ${p.message.match(/"([^"]+)"/)[1]}`);
    assert.deepEqual(found.sort(), [
      "1 border-l-blue-500",
      "1 border-t-red-500",
      "2 group-dark:bg-card",
      "2 ring-offset-blue-500",
      "3 bg-black",
      "3 text-white/80",
      "4 \u{1F1E9}\u{1F1EA}",
    ]);
  });

  test("a form and a submit button are found, a comment and a longer name are not", () => {
    const found = of("forms").filter((p) => /FieldGroup/.test(p.message));
    assert.deepEqual(
      found.map((p) => p.line),
      [2, 3, 5]
    );
  });

  test("the emoji message points at DESIGN.md for icons and leaves the weight rule there", () => {
    const [p] = of("ui").filter((x) => /emoji/.test(x.message));
    assert.match(p.message, /DESIGN\.md/);
    assert.doesNotMatch(p.message, /duotone|bold/i);
  });

  test("a palette class on the listed white-paper page is allowed; a listing that is no longer needed is a problem", () => {
    assert.deepEqual(
      of("paper").filter((p) => p.file.endsWith("paper.tsx")),
      []
    );
    const [p, ...rest] = result.problems.filter(
      (x) => x.file === "tooling/check-rules.mjs" && /PAPER_PAGES/.test(x.message)
    );
    assert.equal(rest.length, 0);
    assert.match(
      p.message,
      /Delete "addons\/paper\/src\/plain\.tsx" from PAPER_PAGES in tooling\/check-rules\.mjs/
    );
  });

  test("a missing bundle is a warning, and a problem when bundles are required", () => {
    assert.deepEqual(of("nobundle"), []);
    assert.ok(
      result.warnings.some(
        (w) => /addons\/nobundle\/dist\/addon\.js/.test(w) && /pnpm bundle/.test(w)
      )
    );
    const [p, ...rest] = of("nobundle", strict);
    assert.equal(rest.length, 0);
    assert.equal(p.file, "addons/nobundle/dist/addon.js");
    assert.match(p.message, /pnpm bundle/);
    assert.ok(!strict.warnings.some((w) => /pnpm bundle/.test(w)));
  });
});

describe("checkRules when bundles are required (CI)", () => {
  // No add-on has a src/addon.tsx, and the catalog has no SDK entry.
  const bare = { noentry: { manifest: manifest(), src: null } };
  let root;
  before(() => {
    root = makeProject(bare, 'packages:\n  - "addons/*"\n\ncatalog:\n  react: ^19.2.4\n');
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  test("an unreadable SDK catalog entry and a missing addon.tsx are warnings, and problems in CI", async () => {
    const lax = await checkRules(root, { requireBundles: false, paperPages: [] });
    assert.deepEqual(lax.problems, []);
    assert.equal(lax.warnings.length, 2);
    const strict = await checkRules(root, { requireBundles: true, paperPages: [] });
    assert.deepEqual(strict.warnings, []);
    assert.deepEqual(strict.problems.map((p) => p.file).sort(), [
      "addons/noentry/src/addon.tsx",
      "pnpm-workspace.yaml",
    ]);
  });
});
