# CI and "ship it" — implementation plan

> **For agentic workers:** use superpowers:subagent-driven-development or superpowers:executing-plans.
> Steps use checkboxes.

**Goal:** CI runs the add-ons in a real, throwaway Wealthfolio and checks the documented rules; the repo
defines the "ship it" process.

**Spec:** `docs/superpowers/specs/2026-12-23-ci-and-ship-it-design.md`. Read it first.

**Status:** red-teamed 2026-12-23, revised.

## Constraints

- **Do not edit** (owned by other sessions until their PRs merged; #35 to #37 have, so PR 2 may touch what it
  must): `packages/addon-kit/src/testing/fake-host.ts`
  and its test, `tooling/check-host-classes.mjs`, `tooling/host-classes.txt`,
  `tooling/tooling.test.mjs`, `DESIGN.md`, `PRODUCT.md`, add-on pages and components,
  `addons/trading212/src/lib/auto-sync*` and `addons/trading212/src/hooks/use-sync.ts`.
  If a check finds a bug there, list it and report it; don't fix it.
- Root `package.json`: script lines only, in Tasks 1 and 8 and at the rebase (below).
  `pnpm-lock.yaml` changes only in Tasks 1 and 4.
- Never use a live Wealthfolio: only containers these tests start.
- Made-up data only. Never commit the host's stylesheet or source.
- No `.tsx` files in `packages/host-e2e`: `check-host-classes.mjs` reads those in every package.
- `pnpm check` passes at the end of every task.

## Two pull requests

Merge order for the user: **#35, #36, #37, PR 1, PR 2.** #35 to #37 have merged.

| PR | Group | Tasks | Notes |
| --- | --- | --- | --- |
| 1 | A, now, in parallel | 1 harness, 6 rules check, 7 overlap tests, 9 ship-it | no shared files |
| 1 | B, after 1 and 7 | 2 contract, fake side | uses the judge from 7 |
| 1 | C, after 2 | 3 contract, real host | |
| 1 | D, after 3 and 6 | 8 workflows, then 10 docs | |
| 1 | E, after #35 to #37 merge | rebase, below | |
| 2 | after PR 1, in parallel | 12 fake host, 4 smoke and UI, 5 flows | no shared files |
| 2 | last | 11 sync code on the real host, if still worthwhile | |

**Rebase before PR 1 merges:**
- [x] Delete every list entry whose test now says it is fixed (as expected from #36: `delete-linked-leg`,
  `linked-type-change`, `unlink-then-delete`; seven entries remained then, four after Task 12).
- [x] Add the `corrected-payslip` scenario (Task 2). It fails on the real host with Payslips' `payroll.ts`
  from before #36, and passes with the merged code.
- [x] Record changed wrong answers again, and explain each in the PR text: none changed.
- [x] #36 and #37 both edit Trading 212's `manifest.json` and could conflict there. Keep #36's
  `unlinkTransfer` permission, and #37's changes besides (the rebase had no conflict; the permission is there).
- [x] Add `&& pnpm check:rules` to the end of the `check` script, which #37 has edited. It goes after
  `pnpm build`, which writes the `dist/addon.js` it reads (`pnpm bundle` is only that and the zips). The
  host-class check is also covered in CI: `pnpm test:tooling` runs the same `missingClasses` test as
  `pnpm check:classes`.
- [x] Mention `check:rules` beside `check:classes` in CLAUDE.md.
- [ ] `pnpm check` and both CI jobs pass.

## Review focus

1. Can any setting make the tests write to an existing Wealthfolio? → Task 1 tests, stubbed and real.
2. A gap that closes, and a test that crashes: does each fail, with the right message? → Task 7 tests.
3. Bundles left over from an earlier build (this happened in the spike). → `test:host` bundles first.
4. A pull request from a fork: no secrets, read-only token. → Task 8.
5. `release.yml` still publishes when a version is bumped, does nothing when none is, and never runs
   the real-host tests (`host.yml`). → Task 8.

---

# PR 1

### Task 1: The harness and its guard

**Files (all new unless said):**
- `packages/host-e2e/package.json`, `tsconfig.json`, `vitest.config.ts`, `playwright.config.ts`
- `packages/host-e2e/src/host-image.ts`, `pull-image.ts`, `host.ts`, `host.test.ts`, `fixtures.ts`,
  `harness.spec.ts`
- Modify: root `package.json`, `pnpm-lock.yaml`, `.gitignore` (`test-results/`, `playwright-report/`)

**Interface:**
```ts
// host-image.ts
export const HOST_REPO = "ghcr.io/wealthfolio/wealthfolio";
export const PINNED = { version: "3.14.0",
  digest: "sha256:71874b5f061ef7ce3f99fb6140e47e689ff9097aed2cce5054e3f3134ece02a4" };
/** WF_E2E_TAG may be "latest" or "x.y.z"; anything else throws. Unset = pinned digest. */
export function imageRef(tag?: string): string;

// host.ts
export interface Host { url: string; version: string; api(method, path, body?): Promise<unknown>;
  installAddon(name: AddonName | "contract"): Promise<void>;
  setStorage(addonId: string, key: string, value: unknown): Promise<void>; stop(): Promise<void> }
export async function startHost(deps?: { docker; fetch }): Promise<Host>;   // deps for tests only
/** Throws unless the host is empty. GETs only. */
export async function assertThrowaway(get: (path: string) => Promise<Response>): Promise<void>;

// fixtures.ts
/** Starts a host in beforeAll and stops it in afterAll: one per spec file. */
export function useHost(): () => Host;
/** The sandbox frame, once `marker` is visible in it. Fails after 15 s, naming the marker. */
export async function openAddon(page: Page, host: Host, addonId: string, path: string, marker: string): Promise<Frame>;
```

**Dependencies** of `@wf-addons/host-e2e`, all dev, so later tasks leave the lock file alone:
- `@wf-addons/kit` `workspace:*`; `@playwright/test` `1.49.1`, exact;
- from the catalog: `@tailwindcss/vite`, `@tanstack/react-query`, `@types/node`, `@types/react`,
  `@types/react-dom`, `@vitejs/plugin-react`, `@wealthfolio/addon-sdk`, `@wealthfolio/ui`, `jsdom`, `react`,
  `react-dom`, `tailwindcss`, `typescript`, `vite`, `vitest`. The shared Vite and Vitest configs load the
  plugins, and the kit's source needs the rest to type-check.

**Behaviour:**
- `docker run -d --rm --pull=never --name <chosen> --label wf-addons-e2e -p 127.0.0.1::8088 --tmpfs /data:uid=1000,gid=1000`,
  with `WF_AUTH_REQUIRED=false`, a random `WF_SECRET_KEY`, and `HTTP_PROXY`/`HTTPS_PROXY=http://127.0.0.1:9`.
- `pull-image.ts` is Playwright's `globalSetup`: it runs `docker pull` once, before any test and its time limit.
- Port from `docker port <id>`; wait up to 30 s for `/api/v1/healthz`; check `docker inspect` for mounts; then
  `assertThrowaway()`; then `PUT /settings {onboardingCompleted, baseCurrency: "GBP"}`.
- `assertThrowaway()` reads the accounts with **`includeArchived=true`** and the installed add-ons. Any
  accounts or add-ons, any status other than 2xx, or a body that isn't a JSON array: throw
  "not a throwaway Wealthfolio: stopped before writing". The host ignores `include_archived`.
- If anything fails after the container starts, `startHost` removes it before throwing. The container gets a
  name this process chooses (`wf-e2e-<pid>-<random>`), recorded before `docker run` and replaced by the id once it
  answers. Stop, `exit` and SIGINT/SIGTERM/SIGHUP remove what is recorded and nothing else, so Ctrl-C during
  the start leaves no container (`host.test.ts` covers it, and so does a real Ctrl-C 0.4 s into a run).
- Playwright: 2 workers, no retries, 60 s a test, 10 s an expectation, `timezoneId: "Europe/London"`, trace and
  screenshot on failure.
- Package scripts: `type-check`; `test`, which is
  `TZ=America/Los_Angeles vitest run && TZ=Pacific/Auckland vitest run` over `src/**/*.test.ts`; `test:host`
  (Playwright, `src/**/*.spec.ts`).
- Root script, directly after `"bundle"`:
  `"test:host": "pnpm bundle && pnpm --filter @wf-addons/host-e2e test:host"`.

- [ ] `host.test.ts`, stubbed Docker and fetch: `an existing account stops the run before any write`;
  `an installed add-on stops the run before any write`; `a 404, a 500 and an HTML page each stop the run`;
  `a mounted volume stops the run` (the stub's answers are keyed by the `includeArchived` path, so the tests above
  also fail if the guard stops asking for archived accounts);
  `only latest and x.y.z are accepted as a tag` (try a URL, another image, `3.14.0@sha256:…`);
  `the address comes from docker port, never from the environment` (set `BASE_URL`, `WF_URL`);
  `a failed start removes its container`.
- [ ] `harness.spec.ts`: `/app/info` reports the pinned version (or the version asked for); and
  `the guard sees an archived account`: create one, archive it, and `assertThrowaway()` must throw.
- [ ] After a run, `docker ps -a --filter label=wf-addons-e2e` is empty, including after a failed test.

A slow machine with no local browser can use a Playwright server in Docker. This works (tested):
`docker run -d --rm --network host mcr.microsoft.com/playwright:v1.49.1-noble npx -y playwright@1.49.1 run-server --port 34771 --host 127.0.0.1`,
then run the tests with `PW_TEST_CONNECT_WS_ENDPOINT=ws://127.0.0.1:34771/`.

### Task 2: Contract scenarios, fake side

**Files:** `packages/host-e2e/src/contract/scenarios.ts`, `normalise.ts`, `known-gaps.ts`, `fake.test.ts`,
`known-gaps.test.ts`.

**Interface:**
```ts
export interface Scenario { id: string; rule: string; expected: unknown;
  run(ctx: AddonContext, h: Helpers): Promise<unknown> }
export interface Helpers { account(type?: string): Promise<string>;   // a new account for this scenario
  daysAgo(n: number): string;                                         // from one "today", fixed at the start
  refused(p: Promise<unknown>): Promise<unknown> }                    // "refused", or the value; rethrows a TypeError, which only
                                                                      // the fake side raises: see "controls", below
export type Outcome = { value: unknown } | { threw: string };
export const scenarios: Scenario[];
/** One scenario, in its own try/catch, 5 s at most ("timed out"). Never throws. */
export function runScenario(s: Scenario, ctx: AddonContext): Promise<Outcome>;

// known-gaps.ts: scenario id → why, and what the fake host answers today
export const fakeHostGaps: Record<string, { reason: string; fake: Outcome }>;
```
- `scenarios.ts` and `normalise.ts` are browser-safe: no Node imports, because Task 3 bundles them.
- An `Outcome` is compared with `{ value: expected }`; a listed one goes through `judgeKnown` (Task 7), with
  `where: "packages/host-e2e/src/contract/known-gaps.ts"`. A missing API is a gap only if that very `threw`
  text is recorded (`rules-saved-once`).
- On the fake side each scenario gets a new `FakeWealthfolio`. On the real side they share one database and
  run in order, so a scenario may read only accounts it made. `rules-saved-once` (the spending rules) and `corrected-payslip` (the "Payroll" account and Payslips' link
  storage) touch global data; no other scenario reads either.
- `corrected-payslip` imports Payslips' `payroll.ts` by path, and with it the kit's index, which Playwright
  loads in Node as well as the bundle in the browser. Node's type stripping rejects a TypeScript parameter
  property (`constructor(readonly x)`), so the kit's `HttpError` and `HostNotApprovedError` hold their fields
  the long way. A parameter property anywhere in that import graph makes `real.spec.ts` fail at load, naming
  "TypeScript parameter property is not supported in strip-only mode".

Every result below was seen on the real 3.14.0 in the spike:

| id | expected |
| --- | --- |
| `check-new-ids` | rows in order, every id replaced |
| `batch-duplicate` | the second identical row has `duplicateOfLineNumber: 1` |
| `reimport-skipped` | nothing stored, row marked with `duplicateOfId` |
| `forced-duplicate` | stored |
| `credit-card-deposit` | that row invalid, the other row stored |
| `bad-date-stores-nothing` | `success: false`, `skipped: 1`, nothing stored, not even the good row |
| `trade-without-currency` | refused, errors on `quoteCcy` and `instrumentType` |
| `gbx-stored-in-pounds` | 500 GBX stored as 5 GBP |
| `link-needs-transfer-types` | WITHDRAWAL + DEPOSIT refused; TRANSFER_OUT + TRANSFER_IN accepted |
| `pair-from-either-leg` | the same pair from both |
| `linked-type-change` | refused, nothing stored: OUT to WITHDRAWAL in `errors`, IN to CREDIT by throwing |
| `delete-linked-leg` | both gone, and `deleted` lists both legs |
| `split-amount-patched` | a SPLIT stored as 0.0096, its `amount` patched to 0.96: stored as sent, asset kept |
| `unlink-then-delete` | after `unlinkTransfer`, one `saveMany` changes the bank row's type and deletes our leg; the bank row stays |
| `update-unknown-id`, `delete-unknown-id` | an entry in `errors` |
| `save-many-is-atomic` | one good and one unknown update: neither stored |
| `refused-update-is-isolated` | the kit's `saveUpdates` with two good updates and one for an unknown id saves exactly the two |
| `storage-limits` | 300 KB value refused; key `a/b` refused; missing key gives `null` |
| `undeclared-call` | refused |
| `numbers-are-strings` | `typeof amount` and `typeof date` from `getAll` are `string` |
| `rules-saved-once` | the kit's `syncSpendingRules` twice: the second run saves 0 |
| `corrected-payslip` | Payslips' `recordPayroll`, then again with a corrected payslip (50 moved from tax to NI, same net pay): the salary deposit is still there, linked to the new net-pay transfer. Written after #36 merged, since it fails on the code before it |

`corrected-payslip` needs payslip data written out as an object. The add-on's `test-utils.ts` imports
`node:zlib`, which can't be bundled for a browser.

- **Controls.** `h.refused` only rethrows a `TypeError`, and the real host's bridge passes none on (a misspelt
  function or missing arguments arrive as a plain `Error`), so a scenario that expects a refusal also makes a
  call that must succeed, unwrapped, through the same function: `link-needs-transfer-types`,
  `linked-type-change` (a new type for a deposit), `storage-limits` (a small value). `undeclared-call` is
  the exception: its control is a declared `activities.getAll`, another function, so it does not show the
  refusal is about the permission (a misspelt `getHoldings` would pass); the type-check catches that. Confirm any changed `expected` on the real host. Seen there: 3.14.0's `import`
  already links a same-day `TRANSFER_OUT`/`TRANSFER_IN` pair, so `unlinkedPair` is linked before `linkTransfer`
  and that scenario's "linked" shows only that the call is accepted; and the host refuses a new type for
  any transfer leg, which is why `linked-type-change`'s control is a deposit, not an unlinked leg.
- [ ] `known-gaps.test.ts`: `a gap for an unknown scenario id fails`; `an unlisted disagreement fails`;
  `a refusal helper doesn't hide a crash`.
- [ ] `fake.test.ts` passes with exactly the gaps in the spec's table, under both time zones.

### Task 3: Contract on the real host

**Files:** `packages/host-e2e/contract-addon/manifest.json`, `src/addon.ts`, `vite.config.ts`;
`packages/host-e2e/src/contract/real.spec.ts`; `packages/host-e2e/src/build-contract-addon.ts`.

- The add-on runs `scenarios` one after another with its own `ctx`, and renders the outcomes as JSON in
  `<pre data-testid="contract">` when all are done. Its manifest declares everything the scenarios use except
  `portfolio.getHoldings`, which `undeclared-call` needs to be refused. No classes, no JSX.
- `vite.config.ts` must override the entry, because `addonViteConfig` builds `src/addon.tsx`:
  `mergeConfig(addonViteConfig(), { build: { lib: { entry: "src/addon.ts" } } })`. Passing `build` to
  `addonViteConfig` itself would replace the whole `build` section.
- It is built, checked with `checkBundleFile`, and zipped into a temporary folder. It is outside `addons/`, so
  `release-plan.mjs` never sees it.
- [ ] `real.spec.ts`: one test, one page load, one `expect.soft` per scenario labelled `id: rule`. No gaps are
  allowed here. Not a test per scenario: each failure would restart the worker, start a new host and rerun all.
  The wait is `scenarios.length * SCENARIO_TIMEOUT_MS + 20 s`, longer than every scenario timing out in turn.
  An empty scenario list fails (`assertScenarios`), here and in `fake.test.ts`.
- [ ] Prove it: break two `expected` values: both are reported and one host starts (`docker events`); make one
  scenario throw, see the others still report; restore.

### Task 6: Rules check

**Files:** `tooling/check-rules.mjs`, `tooling/check-rules.test.mjs`.

**Interface:** `export function checkRules(root, { requireBundles }): { problems: Problem[]; warnings: string[] }`,
with `Problem { file, line?, doc, message }`; `doc` is a document and heading, not a quoted rule. The CLI
prints them, exits 1 on any problem, and sets `requireBundles` when `CI=true`.

- The checks are the spec's table D. One `ts.createProgram` over all four `addon.tsx` files: a program per
  add-on took minutes on a slow machine, one took about 20 seconds.
- Load `typescript` and the SDK's `dist/permissions.js` from `packages/addon-kit/node_modules`
  (the SDK's `exports` map refuses `require.resolve`).
- Map each SDK interface to its category (`MarketDataAPI` → `market-data`, `ExchangeRatesAPI` → `currency`,
  `GoalsAPI` → `financial-planning`, others by name). An unmapped interface is a problem, not a skip.
  Leave out `isBaselineCategory` ones and the logger, navigation and query APIs.
- A `network.request` whose argument has `auth` with a `secretKey` also counts as `secrets.use`: Monzo and
  Trading 212 use it only this way.
- The bundle check needs `dist/addon.js`. Missing: a problem with `requireBundles`, otherwise a warning.
- Exceptions live in the file with a reason; one that is no longer needed is a problem. Today's only one:
  `trading212: spending.deleteRule`.
- Classes: only `dark:` and numbered palette classes that #37's `RULES` don't match (`bg-blue-100`,
  `from-green-500/5`). Don't repeat its rules. Emoji: `\p{Extended_Pictographic}`. Both read `.tsx` files in
  `addons/` and `packages/addon-kit`; `main` (with #37) has no hit for either.
- [ ] Tests on small made-up projects in a temporary folder: an undeclared call made directly, through a
  destructured `activities`, and through a kit function, is found; an unused kit function is not;
  `auth: { secretKey }` without `secrets.use` declared is found; a route id that differs is found; a Payslips
  manifest with `network` is found; `dark:bg-card` and `bg-blue-100` are found; a missing bundle is a problem
  with `requireBundles` and a warning without.
- [ ] `pnpm bundle && CI=true node tooling/check-rules.mjs` passes on the repo. Not part of `test:tooling`, which runs
  before the bundles exist and would do the 20 seconds twice.

### Task 7: Known-bug helper and overlapping syncs

**Files:** new `packages/addon-kit/src/testing/known-bug.ts`, `known-bug.test.ts`; one export line in
`packages/addon-kit/src/testing/index.ts`; new `addons/trading212/src/overlap.test.ts`,
`addons/monzo/src/lib/overlap.test.ts`.

**Interface** (throws only; no vitest import, so Playwright can use it by relative path):
```ts
/** Passes only while `actual` equals `today`. */
export function judgeKnown(k: { key: string; where: string; reason: string;
  actual: unknown; today: unknown; correct: unknown }): void;
/** `id` is "<test file>#<name>". The body asserts the baseline itself, then returns what the bug gives. */
export async function knownBug(id: string, reason: string,
  body: () => Promise<{ actual: unknown; today: unknown; correct: unknown }>): Promise<void>;
```
Messages:
- `actual` is `correct`: "Good news: <key> is fixed. Delete the entry `<key>` in <where>, and keep the test."
- anything else but `today`: "<key> is wrong in a new way", with `today`, `correct` and `actual`.
- An error thrown by the body is passed on: a crash or a failed baseline is never the known bug.

**Overlap tests:** import the sync module, `vi.resetModules()`, import it again, run both on one fake host, and
count rows that appear twice. Baseline first: the same two syncs one after the other must give the
rows of a single sync (109 for Trading 212) and no duplicates.
- **Trap:** `installTrading212` in the end-to-end test serves the CSV only once per secret, so a copied mock
  gives the second sync nothing and shows no duplicates. Serve it on every request.
- [ ] `known-bug.test.ts`: one test for each message, and `a failing baseline is passed on`.
- [ ] Trading 212, two instances, and one instance started twice (manual plus background): both duplicate
  today, 209 rows with 50 duplicate keys. Wrap both in `knownBug`, with the missing
  shared lock as the reason.
- [ ] Monzo, two instances: not measured yet. Whoever adds the lock needs the answer: report it, and use `knownBug`
  only if it fails.
- Monzo, one instance, is already covered in `sync.test.ts`; don't repeat it.

### Task 8: Workflows

**Files:** modify `.github/workflows/ci.yml`, `.github/workflows/release.yml`, root `package.json`; new
`.github/workflows/host.yml`.

- Root scripts: `"check:rules": "node tooling/check-rules.mjs"` directly after `"test:host"`, and
  `tooling/check-rules.test.mjs` added to the end of `test:tooling`. With Task 1's line, this merged with #37
  without a conflict. At the rebase `check` also gained `&& pnpm check:rules` at its end.
- `ci.yml`: triggers `pull_request` and `workflow_call`, no inputs. Drop `push: main`, since `release.yml`
  calls it. It keeps one job, `check`, which gains one step, `pnpm check:rules`, **after** `pnpm bundle`.
- `host.yml`: triggers `pull_request`, a weekly schedule and `workflow_dispatch` with a version (default
  `latest`). One job, `host`: `runs-on: ubuntu-24.04`, `timeout-minutes: 10`, checkout, pnpm, Node, install,
  `pnpm --filter @wf-addons/host-e2e exec playwright install --only-shell chromium` (no system packages: the runner
  has the libraries, and apt once hung on a mirror until the job's limit),
  `pnpm test:host` (pulls the image first), and upload `test-results` for 7 days even on failure.
  `WF_E2E_TAG` is set through `env`, never written into a `run` line: empty on a pull request (the pinned
  image), `latest` on the schedule, the input on a manual run. `contents: read`. It is a workflow of its own
  because `release.yml` must not depend on a job that is skipped. Four scenarios are known to fail on 3.11.0
  (`linked-type-change`, `unlink-then-delete`, `update-unknown-id`, `save-many-is-atomic`).
- `release.yml`: add `checks: { uses: ./.github/workflows/ci.yml, permissions: { contents: read } }`, and make
  `release` need `[plan, checks]`. Change nothing else: it keeps its own type-check and tests.
- [ ] `check` and `host` green on this PR; put the measured `host` time in the spec in place of the estimate.
- [ ] Push a commit that breaks a route id and one `expected`; see `check` and `host` go red; revert it.
- [ ] Run `host.yml` by hand once it is on `main`.
- [ ] `release.yml` can only be proved after merging: tell the user to look at the first run. `checks` runs,
  `host.yml` does not run, and nothing is published unless a version was bumped.

### Task 9: The "ship it" process

**Files:** `.claude/skills/ship-it/SKILL.md`; `.claude/agents/ship-planner.md`, `ship-red-team.md`,
`ship-coder.md`, `ship-simplifier.md`, `ship-code-reviewer.md`, `ship-design-reviewer.md`.

`SKILL.md`:

````markdown
---
name: ship-it
description: This repo's process for taking a change from idea to a green pull request. Use when the user says "ship it", or asks to build, fix or change something in an add-on, the kit or the tooling and have it pushed.
---
# Ship it

Run the stages in order. Each stage is an agent from `.claude/agents/`, which sets its model and
effort: don't override them. Give an agent the files and the previous stage's output, not your opinion.
Agents never commit. You commit after stages 3, 4 and 6, because "the diff" is always
`git diff origin/main...HEAD` and an uncommitted change is not in it. An agent given an empty diff says so and stops.

**0. Look around (you).** `git fetch`, `git worktree list`, `gh pr list`, and `git status -s` in each
worktree. Work in your own worktree, branched from `origin/main`. If someone is changing a file you need,
agree it with that session or the user first.

**Choose the size.**
- *No product change* (README, docs/, comments, new tests): stages 3, 7, 8. This does **not** include CLAUDE.md,
  DESIGN.md, `.claude/`, `tooling/`, workflows, `package.json` or the known-gap lists. If 7 or 8 sends you
  to stage 6 at this size, ship-code-reviewer checks the fix.
- *Small fix* (one add-on, about 50 lines): 3, 5, 6, 7, 8.
- *Anything else*: every stage. Always every stage for the kit, importing, reconciling, transfer links,
  deleting activities, storage keys or migrations, manifest permissions, and workflows.

| Stage | Agent | Give it | You get | Stop if |
| --- | --- | --- | --- | --- |
| 1 Plan | ship-planner | the request, relevant docs | tasks, files, a test for each | only the user can answer something |
| 2 Red-team | ship-red-team | the plan | objections with failure cases | a blocker survives one revision: ask the user |
| 3 Code | ship-coder | the plan, or the bug | a failing test first where behaviour changes, then code; a user-facing change gets `pnpm bump`, once, here | a test can't be made to pass |
| 4 Simplify | ship-simplifier | the diff | a smaller diff | a test result changes: undo |
| 5 Review | ship-code-reviewer, and ship-design-reviewer if a page, component or its text changed; in parallel | the diff, the plan | findings | — |
| 6 Fix | ship-coder | blockers and majors | fixes; the same reviewer checks them | two rounds aren't enough: ask the user |

**7. Check locally (you).** `pnpm check` (it ends with `pnpm check:rules`; over 5 minutes on a slow machine: run it in the background).
Also `pnpm test:host` if pages or host calls changed and Docker is
available; if not, say CI will run it. On a failure, go back to 6.

**8. Push and watch (you).** Merge `origin/main` in if it moved. Push, open the PR, run
`gh pr checks <n> --watch` (right after the PR opens it may find no checks: wait and try again). On red, read `gh run view <id> --log-failed`, reproduce it, go back to 6. Rerun a
job only for a failure outside the change, and say so.

**Limits.** Stages 7 and 8 may go back to 6 three times in total; then stop and ask the user. Anything changed
after a review goes back to the same reviewer, including how a merge conflict was resolved.

**Never**
- push to `main`, force-push a shared branch, or merge a red PR;
- skip, weaken or delete a test to get green. A new known-gap, known-issue or known-bug entry needs its reason
  in the PR text;
- put real financial data in anything public: code, tests, screenshots, commits, PR text;
- test against the live Wealthfolio container. `pnpm test:host` starts its own.

**Finish at a green PR.** Merging to `main` publishes every bumped add-on. Say what `pnpm release:plan`
would publish and let the user merge, unless they told you to merge in this task.
````

Agents: frontmatter `name`, `description`, `model`, `effort`, and `disallowedTools: Write, Edit,
NotebookEdit` for the planner, red-team and both reviewers. The planner returns its plan as text; the main
session saves it. Bodies of at most 15 lines:

| Agent | Model, effort | Body says |
| --- | --- | --- |
| `ship-planner` | opus, high | Read CLAUDE.md, the add-on's docs and the code. Return ordered tasks: files, interface, the test that proves each, what may run in parallel, what is out of scope. Prefer the smallest change. List what you could not establish. |
| `ship-red-team` | sonnet, high | Try to break the plan. For each objection: the input or sequence, the wrong result, and blocker, major or minor. Check wrong assumptions about the host, data loss, duplicates, partial failure, two tabs, old stored data, other branches' files, simpler options. Verify in the code or on the fake host. "No objections" is a valid answer. |
| `ship-coder` | sonnet, high | Where behaviour changes, write the failing test, see it fail, make it pass (no test first for a README edit). Test host behaviour on the kit's fake host. Stay inside the task's files. Report the commands you ran and their results. |
| `ship-simplifier` | sonnet, high | Use the `simplify` skill on the diff only. Same behaviour, same tests. Move code a second add-on would copy into the kit. |
| `ship-code-reviewer` | opus, high | Review the diff for bugs and against CLAUDE.md. Each finding: file and line, the failure case, severity. Read callers. Check that the tests would fail without the change. Don't report style. |
| `ship-design-reviewer` | opus, high | Read DESIGN.md and PRODUCT.md now, not from memory, and look at what `check:classes`, `check:rules` and `test:host` check today, not assume; judge every rule there that none of them checks. Run `/impeccable audit` on the changed files, then judge them inline against `reference/critique-rubric.md`; don't run `critique`, which needs its own agents and questions to the user. Look at `packages/host-e2e/test-results/screens/`, or say there were none. |

- [ ] Start each agent once with "Reply with your model"; confirm the model, and that a reviewer can't
  edit files.
- [ ] Dry run: ask a fresh session to describe the stages it would use for a one-line README fix and for a
  change to `reconcile.ts`. The first must be 3, 7, 8; the second, all of them. Then ask about a one-line
  change to `ci.yml`: all of them.
- [ ] The skill stays at 60 lines or fewer.

### Task 10: Docs

**Files:** `CLAUDE.md` (last paragraph, one new sandbox rule, one new paragraph), `README.md` ("Develop" and
"Release"). #37 edits CLAUDE.md's UI paragraph: leave that one alone.

- [x] CLAUDE.md: `pnpm test:host`, `pnpm check:rules` (the end of `pnpm check`), the ship-it skill, how to move
  the host pin (`host-image.ts`), and:
  "Since 3.14 a thrown host error says only 'The operation could not be completed.' Reasons on returned
  rows are still there."
- [x] CLAUDE.md, one paragraph: "A test that says **Good news** means a listed gap or known bug is fixed.
  Delete the entry it names in the file it names, and keep the test. If it says **wrong in a new way**,
  look for a new bug first; record a new answer only if you can explain it in the PR."
- [x] README: the commands, and that a release waits for the checks.
- [x] `pnpm check:rules` passes.

---

# PR 2

After PR 1 has merged.

### Task 12: The fake host's last two differences

**Files:** `packages/addon-kit/src/testing/fake-host.ts`, `fake-host.test.ts`; `known-gaps.ts`. The session that
owned the fake host has left these to us: #36 has merged.

- [x] `linkTransfer` refuses anything but one TRANSFER_OUT and one TRANSFER_IN. #36's new tests link a
  WITHDRAWAL with a DEPOSIT: give them transfer types.
- [x] `saveMany` applies all of a request or none. An unknown id gives an entry in `errors`.
- [x] Delete `link-needs-transfer-types` and `save-many-is-atomic` from the gap list, and any other entry the
  test reports as fixed (`delete-unknown-id` is in the same function).
- [x] `pnpm test` for every add-on. If an add-on's test now fails, it may rely on something the real host
  refuses: that is a possible bug in the add-on. Report it before changing the test.

### Task 4: Smoke and UI checks

**Files:** `packages/host-e2e/package.json` and `pnpm-lock.yaml` (add `axe-core` `4.10.3`, exact);
`packages/host-e2e/src/ui/pages.ts`, `seeds.ts`, `audit.ts`, `ui-known-issues.ts`,
`audit.spec.ts`, `smoke.spec.ts`.

**Interface:**
```ts
export const pages: { addon: AddonName; path: string }[];            // read from the manifests, not typed out
/** Text that shows once the data is there, for each page, empty and filled. A page without one fails. */
export const markers: Record<`${AddonName}:${string}`, { empty: string; filled: string }>;
export async function seed(host: Host, addon: AddonName): Promise<void>;   // filled state via setStorage
export async function audit(frame: Frame): Promise<Finding[]>;
export interface Finding { check: "sideways-scroll" | "cut-off-text" | "contrast" | "no-name" | "no-label"; what: string }
```
- `ui-known-issues.ts`: `Record<"<addon>:<path> <check>", reason>`, by page and check, never by text. An entry
  with no matching finding fails.
- Always wait for the marker, through `openAddon`. The `h1` shows 240–340 ms before the data, so waiting for it
  alone checks the loading skeleton. A filled marker is a value from the seed, such as an account name.
- `smoke.spec.ts`: each page shows one `h1`; no page error; no console error naming the add-on. The host
  itself logs a 403 for `restore_sync_session` and an `asm.js` warning: ignore both.
- `audit.spec.ts`: filled at 360 light, 360 dark and 1280 light (`PUT /settings {theme}`); empty at 360 light.
  Inject axe with `frame.evaluate`, rules `color-contrast`, `button-name`, `select-name`,
  `aria-toggle-field-name`, `aria-input-field-name`. "no-label" is our own: an input, select, textarea or
  switch without `labels`, `aria-label` or `aria-labelledby`; a placeholder doesn't count. It skips hidden
  inputs: four pages have a hidden file input that a named button opens.
  Resizing doesn't need a reload.
- Smoke and audit use separate files and hosts, so empty pages stay empty. In `audit.spec.ts`, empty runs
  before the seeds.
- Seeds work out dates from now. They have today's `lastSync`, so no background sync starts, and no assets,
  so no price lookup fails and puts a host message over the page.
- Screenshots of every filled page go to `test-results/screens/`, in all three settings.
- [x] `audit.spec.ts` includes a page of deliberate faults (`page.setContent`): one of each finding is
  reported, and a clean version, with a hidden file input, reports none.
- [x] A seed whose marker is missing fails, and names the marker.
- [x] Prove it on old code: bundle Trading 212 at `b32d4fe` in a scratch worktree and confirm the cut-off
  tiles and contrast findings. Put the output in the PR text, then delete the worktree.
- [x] Before #37 the only finding was a cut-off account name in Trading 212's settings, a page #37 rewrites.
  List what remains after it, and report it.
- [x] Put the measured `host` time in the spec.

### Task 5: Import flows

**Files:** `packages/host-e2e/src/flows/revolut-csv.spec.ts`, `monzo-csv.spec.ts`, `csv.ts` (made-up rows,
dated from now).

- Upload with `setInputFiles`, press the page's own buttons, and count rows with
  `POST /activities/search`. Find controls by role and name.
- [x] Revolut, one currency: every row stored, two identical same-day rows both kept; a second import
  adds none.
- [x] Revolut, GBP and EUR with "Create all missing accounts": every row stored. #37 fixes this bug
  (spec, bug 1), so nothing is listed. If it still fails, report it.
- [x] Monzo: the same as the first Revolut test.

### Task 11 (if still worthwhile): Monzo and Trading 212 sync code on the real host

**Files:** `packages/host-e2e/src/contract/sync-scenarios.ts`, one import line in `scenarios.ts`.

The spike did this for Payslips; these two also need a stubbed network. Run Monzo's `runSync` and
Trading 212's `runSyncAll` in the contract add-on with the real `ctx`, except `network.request`, which
answers from made-up data. Cash and card rows only, because symbols can't be looked up offline.

- [ ] Run each twice: the second run stores no rows, saves no rules and calls no `saveMany`.
