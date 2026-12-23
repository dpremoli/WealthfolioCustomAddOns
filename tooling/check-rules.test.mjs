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
import { checkRules } from "./check-rules.mjs";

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
  payslips: {
    manifest: manifest({
      network: { allowedHosts: ["x.test"] },
      permissions: [perm("network", "request")],
    }),
    src: enable("void 0;"),
  },
  oldsdk: { manifest: manifest({ sdkVersion: "3.10.0" }), src: enable("void 0;") },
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
        // Not hits: theme tokens, a class RULES in check-classes.mjs already reports, a copyright
        // sign, an arrow, and the same words in a comment.
        'export const D = () => <p className="bg-card text-red-500">\u00A9 \u2197</p>;',
        "// dark:bg-card, bg-blue-100 and \u{1F4B0} in a comment are not rendered",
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

function makeProject() {
  const root = mkdtempSync(path.join(tmpdir(), "check-rules-"));
  write(path.join(root, "pnpm-workspace.yaml"), catalog("^3.11.0"));
  copyFileSync(path.join(repo, "tsconfig.base.json"), path.join(root, "tsconfig.base.json"));
  const kit = path.join(root, "packages/addon-kit");
  write(
    path.join(kit, "package.json"),
    JSON.stringify({ name: "@wf-addons/kit", type: "module", exports: { ".": "./src/index.ts" } })
  );
  write(path.join(kit, "src/index.ts"), KIT);
  symlinkSync(kitModules, path.join(kit, "node_modules"));
  for (const [name, a] of Object.entries(addons)) {
    const dir = path.join(root, "addons", name);
    write(path.join(dir, "manifest.json"), JSON.stringify(a.manifest));
    write(
      path.join(dir, "tsconfig.json"),
      '{ "extends": "../../tsconfig.base.json", "include": ["src"] }'
    );
    write(path.join(dir, "src/addon.tsx"), a.src ?? enable("void 0;"));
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

  test("Payslips with network or secrets is found, citing its spec", () => {
    const p = of("payslips");
    assert.equal(p.length, 2, "the manifest's network block and its network permission");
    assert.ok(p.every((x) => /payslips-addon-design\.md, "Hard constraints"/.test(x.doc)));
    assert.match(p.map((x) => x.message).join("\n"), /remove/i);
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

  test("dark: and numbered palette classes are found; theme tokens, check-classes' own hits and prose are not", () => {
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

  test("a palette class on the listed white-paper page is allowed; a listing that is no longer needed is a problem", () => {
    assert.deepEqual(
      of("paper").filter((p) => p.file.endsWith("paper.tsx")),
      []
    );
    const [p, ...rest] = result.problems.filter(
      (x) => x.file === "tooling/check-rules.mjs" && /PAPER_PAGES/.test(x.message)
    );
    assert.equal(rest.length, 0);
    assert.match(p.message, /plain\.tsx/);
    assert.match(p.message, /remove/i);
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
    assert.deepEqual(strict.warnings, []);
  });
});
