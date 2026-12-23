# CI that catches real bugs, and the "ship it" process — design

Status: red-teamed 2026-12-23, revised. Plan: `docs/superpowers/plans/2026-12-23-ci-and-ship-it.md`.

## Goal

1. Pull requests fail in CI for the kinds of bug that have reached users, including the ones only a
   real Wealthfolio or a real browser shows.
2. The rules in `CLAUDE.md`, `DESIGN.md` and `PRODUCT.md` that a machine can decide are checked by
   one; a reviewer judges the rest, reading the documents as they are that day.
3. "Ship it" is a written process in the repo, with the model and effort of each stage fixed by files.

## Delivery

Two pull requests. **PR 1:** harness, contract suite, rules check, overlap tests, workflows, "ship it",
docs. **PR 2:** smoke and UI checks, import flows, and the fake host's last two differences.

Merge order: #35, #36, #37, PR 1, PR 2. #35, #36 and #37 have merged; PR 1 is rebased on them and its gap
lists are trimmed (the rebase list is in the plan). PR 2 starts now that #37, which rewrote the pages it
tests, is in.

## What the spikes showed

All run on 2026-12-23 against throwaway containers, not taken from documentation.

| Question | Answer |
| --- | --- |
| Can the real host run unattended? | Yes. `ghcr.io/wealthfolio/wealthfolio` (same digest as Docker Hub) starts in about a second with `WF_AUTH_REQUIRED=false`, a random `WF_SECRET_KEY` and `/data` on tmpfs. |
| Can an add-on be installed over the API? | Yes. `PUT /api/v1/settings {onboardingCompleted: true, baseCurrency}`, then `POST /api/v1/addons/install-zip {zipDataB64, enableAfterInstall, approvedNetworkHosts}`. |
| Does a headless browser load the real pages? | Yes. All 11 pages of the four add-ons render at `/addons/<addon-id>/<path>`, inside the host's sandbox iframe with its real stylesheet and themes. Same on 3.11.0, the version the manifests declare as the minimum. |
| Can we call the real `ctx.api`? | Yes, from a small test-only add-on. This goes through the host's own SDK bridge, permission guard and server. 20 scenarios took 5 seconds. |
| Do fake and real host disagree? | Yes; see "Known gaps". Both reported cases (deleting one linked leg deletes the other; changing a linked leg's type is refused) reproduced. |
| Does the browser check catch the bugs from before #34? | Yes. On a bundle built before #34 it reported clipped "Imported / Duplicates / Unmatched" tiles at 360px, contrast of 4.43 (light) and 3.85 (dark), and three switches with no name. On `main` it reports one item, a cut-off account name in Trading 212's settings. |
| Can the add-ons' own code run on the real host inside that test add-on? | Yes. Payslips' `recordPayroll` did, unchanged. |
| Which stylesheet does an add-on page get? | `app/dist/__generated__/addon-sandbox-runtime.css` (host source, `addon-sandbox-assets.ts`; the iframe's content policy lets it load nothing else). It has 3,930 classes, exactly the list in PR #37. The app's own `main-*.css` has the same ones and 140 more. |
| Did it find anything new? | One new bug, and two suspected ones confirmed; see below. |

**Bug 1, Revolut, new, on `main` at the time; PR #37 fixed it.** "Create all missing accounts" with two or more currencies remembers only the
last account. `createAllMissing` loops over `createAccountForCurrency`, which spreads a stale
`mapping`. With GBP and EUR, both accounts were created, GBP was left unmapped, and 4 of the 5 rows
were not imported.

**Bug 2, Trading 212, confirmed, on `main`.** Two overlapping `runSyncAll` calls store the card spending
and its funding transfers twice: 209 rows instead of 109 on the end-to-end test's data, plus a second card
account (100 rows too many: the second card account holds the 25 spends again with 50 funding transfers in, and
Invest holds each of its 25 transfers out twice). Trades, deposits, dividends and interest are stored once. It happens
with two add-on instances (two browser tabs) and equally within one instance (manual plus background
sync). PR #35 (merged) stops only background-with-background overlaps, as its description says.

**Bug 3, Payslips, confirmed on the real host, on `main`.** Recording a corrected payslip again deletes
the salary deposit from the bank account, because deleting one leg of a linked transfer deletes the
other. The same run with PR #36's code (merged) keeps the deposit and links it again; the contract scenario
`corrected-payslip` runs Payslips' own `recordPayroll` on the real host and fails with the code from before #36.

**A host change to know about.** 3.14.0 replaces the text of a thrown host error with "The operation
could not be completed." (3.11.0 passed the reason on). Reasons on rows returned by `import` and
`checkImport` are still there. The fake host throws detailed text, so tests can pass on messages a
user of 3.14 never sees. The pinned version is 3.14.0. 3.11.0 also allowed changing a linked leg's type; 3.14.0 refuses it.

## Checks

### A. Contract suite: one set of scenarios, fake host and real host

`packages/host-e2e/src/contract/scenarios.ts` holds the scenarios. Each has an id, the rule it
protects, a `run(api)` that makes its own accounts, and a literal `expected`.

- **Fake side:** vitest runs every scenario on `FakeWealthfolio`. Part of `pnpm test`; no Docker.
- **Real side:** a test-only add-on bundles the same module, runs it in the real sandbox and prints
  JSON, which Playwright compares with the same `expected`.

`expected` describes the pinned real host. If the host changes, the real side fails and `expected` is
corrected; then the fake side fails until the fake host is corrected. Neither can drift quietly.

The real side is one Playwright test with one `expect.soft` per scenario, labelled with its id and rule, so
one run on one host reports every difference. A test per scenario made each failure restart the worker, start
a new host and run everything again. The wait for the outcomes is the scenario limit times the number of
scenarios plus 20 s, so even if every scenario hangs it lasts longer than they take; the whole test stays well
inside the workflow's 10 minutes.

Results are normalised before comparison: numbers through `Number`, dates to "days ago", ids to labels,
refusals to "refused". Host wording is not compared, because it differs between versions.

`refused()` cannot tell a refusal from our own mistake on the real host. It rethrows a `TypeError`, which
protects the fake side only: the real host's bridge passes none on, so a misspelt function ("Unknown addon
host API method") or missing arguments reach the add-on as a plain `Error`, and look like a refusal.
Therefore every scenario that expects a refusal also makes a call that must succeed, with no `refused()`
around it (the "control"): a new type for a deposit through `saveMany`, a small value through `storage.set`,
a `TRANSFER_OUT`/`TRANSFER_IN` pair next to a `WITHDRAWAL`/`DEPOSIT` pair, each through the function that
is refused elsewhere in the scenario. If the control throws, the scenario crashes instead of passing. The
exception is `undeclared-call`: the manifest declares no other `portfolio` function, so its control is a
declared `activities.getAll`. That does not prove the refusal is about the permission; a misspelt
`getHoldings` would pass too, and the type-check is what catches that.

Each scenario runs in its own try/catch with a time limit (5 s), so one that throws or hangs is that
scenario's result and the rest still run. An empty scenario list fails on both sides: it would compare nothing. On the real side all scenarios share one database and run in order: each
makes its own accounts and reads only those. On the fake side each gets a new fake host. Dates are worked
out from today, never written out, and the fake side runs under two time zones.

**What this covers.** The kit's fake host, as of 3.14. Monzo's and Revolut's own mocks
(`addons/monzo/src/test-utils.ts`, `addons/revolut/src/test-utils.ts`) accept anything they are sent, and
nothing here checks them. Moving those tests to the kit's fake host is a follow-up, not in these PRs.

**Known gaps** live in `known-gaps.ts`, with a reason and the fake host's current wrong answer. A listed
scenario must give exactly that answer:

- the right answer: the test fails with good news, and names the file and the key to delete;
- the recorded wrong answer: the test passes;
- anything else, including a crash with any other message than a recorded one: the test fails as a new problem.

Seen in the spike, for the fake host before #35 to #37 merged. The first six rows are fixed and have no entry; five gaps
remain in `known-gaps.ts` (the last five rows; the fifth was found later, by a scenario for `import`):

| Scenario | Real 3.14.0 | Fake host |
| --- | --- | --- |
| delete one leg of a linked pair | deletes both, `deleted` lists both | deletes one (fixed in #36) |
| change a linked leg's type | refused, nothing stored | accepted (fixed in #36) |
| `unlinkTransfer` | works; the bank row then survives deleting the other | missing (added in #36) |
| link a WITHDRAWAL with a DEPOSIT | refused; needs TRANSFER_OUT and TRANSFER_IN | accepted (fixed in PR 2) |
| `saveMany` with one good update and one for an unknown id | stores neither, answers with `errors` | stores the good one (fixed in PR 2) |
| `saveMany` deleting an unknown id | an entry in `errors` | reported as deleted (fixed in PR 2) |
| amounts and dates from `getAll` | strings | numbers and a `Date` |
| rows skipped when one has a bad date | 1 | 2 |
| calling a function the manifest doesn't declare | refused | accepted |
| spending rules | second unchanged sync saves none | no spending API |
| `import` of a TRANSFER_OUT and a TRANSFER_IN of the same day and amount, in one call | links them (not when sent in two calls, nor with different amounts) | never links; a test that needs a pair calls `linkTransfer` |

### B. Smoke and UI checks in the real host (PR 2)

For each route in each manifest, in the real host:

- it loads and shows one `h1`, with no page error and no console error that names the add-on;
- no sideways scrolling, no cut-off text, text contrast of 4.5:1 (axe-core), every button and switch
  named, and every visible input labelled. axe accepts a placeholder as a label and `DESIGN.md` doesn't,
  so that last rule is our own check. Hidden inputs are skipped: four pages have a hidden file input
  that a named button opens.

Filled pages are checked at 360px in light and dark and at 1280px in light; empty pages at 360px in light.

Filled states are made-up data written through the host's storage API: long names, three-digit counts and
an error showing. A page shows its `h1` 240–340 ms before its data, so a check that waits for the `h1` alone
measures the loading skeleton. Every page and state therefore has a marker text; the check waits for it and
fails if it doesn't appear. Screenshots are uploaded for the design review.

This replaces the preview harness in CI. The page gets the host's real stylesheet, so nothing
AGPL-licensed is copied into this repo, and no API is faked.

Findings accepted for now go in `ui-known-issues.ts`, keyed by page and check, not by text, so rewording a
label doesn't break the list. An entry that no longer occurs fails, like a known gap that has closed.

### C. Flows in the real host (PR 2)

Import a made-up CSV through the Revolut page, then again; do the same for Monzo. The first import
stores every row and the second stores none. Two identical same-day rows are in the file, because
Wealthfolio's own de-duplication would drop one. This is the check that found bug 1;
#37 is merged, so it should pass with nothing listed.

### D. Rules check (`tooling/check-rules.mjs`)

Static, about 20 seconds on a slow machine, less in CI. Every failure names the document and rule.

| Check | Rule |
| --- | --- |
| Every `ctx.api` function an add-on can reach, kit code included, is in its manifest. `auth: { secretKey }` in a `network.request` counts as using `secrets.use`. | CLAUDE.md, "Manifest `permissions` must cover…" (nothing enforces it today) |
| Manifest routes and `registerPages` have the same ids and paths | CLAUDE.md, "Routes" |
| Host packages the bundle imports are in `hostDependencies` | CLAUDE.md, "Host-provided packages" |
| Payslips has no `network` or `secrets` permission | payslips spec, "Hard constraints" |
| `sdkVersion` and `minWealthfolioVersion` agree with the SDK entry in the pnpm catalog | README |
| No `dark:` classes, and no palette classes that `check-host-classes.mjs` lets through | DESIGN.md, "The Theme Token Rule" |
| No emoji (`\p{Extended_Pictographic}`) in components | DESIGN.md, "Shapes" |

The permission check uses TypeScript's type checker, so `const { activities } = ctx.api` is seen, and
follows calls from `addon.tsx`, so unused kit code doesn't count. It passes on `main` with one listed
exception: Trading 212 can reach `spending.deleteRule` in the kit but never passes the option that
calls it.

`tooling/check-host-classes.mjs` (from #37) already bans the green, amber, red, yellow, emerald and orange classes,
physical left/right classes and pixel text sizes, and any class the add-on stylesheet lacks. This check
adds only what that lets through because the stylesheet has it: 81 `dark:` classes and 16 other palette classes.
`main`, which has #37, uses none. `packages/host-e2e` is not checked. It must contain no `.tsx` files, because
`check-host-classes.mjs` reads those in every package.

The bundle check needs built bundles, so CI runs `pnpm check:rules` after `pnpm bundle`. With `CI=true` a
missing bundle is a failure; elsewhere it is a warning.

Failure messages name the document and its heading. They don't quote the rule, which may be reworded.

### E. Overlapping syncs

A test per add-on (Trading 212 and Monzo) runs two instances of the add-on against one fake host and
expects no duplicate rows; a third runs a manual and a background sync in one Trading 212 instance.

Those that fail today are wrapped in `knownBug(id, reason, body)`, a small kit test helper. The body first
runs the same syncs one after the other and asserts the result is right, so a broken test setup can't pass
for the bug. It then returns the overlapping result, and the helper judges it like a known gap: the
recorded wrong result passes, the right one fails with good news, and anything else fails. Whoever
adds the lock has its test ready.

## Which bug is caught by what

| Bug | Caught by |
| --- | --- |
| a. Fake host differs from real host | A |
| b. Method named `import` | `check-bundle.mjs` (exists), and B |
| c. Class missing from the host's stylesheet | `check-host-classes.mjs` (PR #37); B shows the effect |
| d. Crushed layout, clipped tiles, contrast, labels | B |
| e. Rules saved on every sync | kit test (exists, `spending.test.ts`); A repeats it on the real host |
| f. Overlapping syncs | E |

## Rules only a reviewer can judge

The design reviewer reads `DESIGN.md` and `PRODUCT.md` as they are at review time, and judges every rule there
that B, D and `check-host-classes.mjs` don't check, using the screenshots from B. The code reviewer does the
same with `CLAUDE.md`. The rules aren't listed here, because a copy would go stale.

## CI layout

| Workflow | When | Jobs |
| --- | --- | --- |
| `ci.yml` | pull requests, and called by `release.yml` | `check`: today's steps plus D and the fake side of A |
| `host.yml` | pull requests; weekly on `latest`; by hand on any version, such as 3.11.0 | `host`: the real side of A (B and C from PR 2). A pull request uses the pinned image. |
| `release.yml` | push to `main`, tags, by hand | as now, but publishing waits for `ci.yml` |

`host` is its own workflow, not a job in `ci.yml` that `release.yml` skips. A job skipped by an `if` is
reported as skipped, and we could not show that GitHub never counts that as a skipped dependency, which
would stop releases without a message. `release.yml` calls `ci.yml`, which has one job and no inputs.

**Time.** Measured on GitHub: PR 1 over three runs, PR 2 over one.

| | Now | PR 1 | PR 2 |
| --- | --- | --- | --- |
| `check` | 1.2–1.5 min | 1.1 min | 1.8 min |
| `host` | — | 0.9 min | 2.2 min |
| Pull request (the two workflows run in parallel) | 1.2–1.5 min | 1.1 min | 2.2 min |

**Release.** `release.yml` already runs type-check and tests for the add-on it releases, the kit's tests, and
the bundle check. It skips the other add-ons, the tooling tests and the rules check, and doesn't wait for
`ci.yml`, which runs beside it on `main`. Calling `ci.yml` first closes that and delays a release by
under 2 minutes. `ci.yml` then no longer needs its own `main` trigger.
`host.yml` isn't called: the pull request ran it, merged with `main` as it was then.

**Stable results.** Image pinned by digest and Playwright by exact version; `runs-on: ubuntu-24.04`.
The host's outbound traffic goes to a dead proxy, so market-data lookups fail at once (blocking only
DNS cost 5 seconds a lookup). The image is pulled before any test starts, so a slow download can't use up a
test's time. Two workers; every spec file starts its own host, so files can't affect each other. Every wait
has its own time limit and waits for content, never a fixed time. No retries, so an unstable test shows
itself.

**Security.** `pull_request`, never `pull_request_target`; `permissions: contents: read`; no secrets.
Safe for forks. Synthetic data only, so uploaded screenshots can be public.

## It must never touch a live Wealthfolio

The tests cannot be pointed at a server:

1. `startHost()` is the only source of an address. It starts its own container, publishes it on
   `127.0.0.1` with a port Docker picks, and asks Docker for the port of that container id. No
   setting, argument or environment variable takes a URL, port or container name.
2. The image name is fixed in code. The weekly run may choose only a tag, `latest` or `x.y.z`.
3. `/data` is tmpfs. The run fails if `docker inspect` shows any volume or bind mount.
4. Before the first write, `assertThrowaway()` requires no accounts, archived included, and no installed
   add-ons. Otherwise it stops without writing. Any answer other than a 2xx with readable JSON also means
   "not throwaway: stop".
5. Only containers this process started are removed, each recorded under a name it chose before `docker run`
   (an interrupt reaches the docker client too) and under the id once `docker run` answers. They are removed
   on stop, on exit and on SIGINT, SIGTERM and SIGHUP. No container is found by label for removal.

The parameter for archived accounts is `includeArchived`. The host silently ignores `include_archived`, so a
misspelling would make the guard blind to a database whose accounts are all archived. A test on the real host
therefore creates an account, archives it, and checks that the guard refuses.

Tests cover 1 to 4 with a stubbed Docker and HTTP client.

## The "ship it" process

`.claude/skills/ship-it/SKILL.md`, one page, plus six agent files in `.claude/agents/` which fix the
model and effort. The full text is in the plan.

| Stage | Agent | Model, effort | Output | Stops the line |
| --- | --- | --- | --- | --- |
| 0 Look around | main session | — | worktrees, open PRs, files others are changing | another session owns a file you need |
| 1 Plan | `ship-planner` | Opus, high | short plan with a test for each task | a question only the user can answer |
| 2 Red-team | `ship-red-team` | Sonnet, high | ranked objections, each with a failure case | a blocker still open after one revision |
| 3 Code | `ship-coder` | Sonnet, high | failing test first, then code | a test it can't make pass |
| 4 Simplify | `ship-simplifier` | Sonnet, high | smaller diff, same behaviour | a test changes result |
| 5 Review | `ship-code-reviewer`; `ship-design-reviewer` if UI changed | Opus, high | findings with file, line and failure case | — |
| 6 Fix | `ship-coder` | Sonnet, high | fixes, checked by the reviewer who found them | two rounds without a clean review |
| 7 Local checks | main session | — | `pnpm check`, and `pnpm test:host` if UI or host calls changed | three trips back to 6, counted with stage 8 |
| 8 Push, PR, watch CI | main session | — | a green PR | the same three trips |
| 9 Install | main session | — | after the merge and a green `release.yml`: `pnpm install:live`, `--dry-run` first | the script needs a network host approved in the UI, or fails |

Every loop has a limit, after which the user decides. Anything changed after a review, a merge-conflict
resolution included, goes back to the reviewer who covers it.

It ends at a green pull request. Merging publishes releases, so the user merges unless they said
otherwise in this task. When the merge is done, stage 9 installs the new releases into the user's own
Wealthfolio with `tooling/install-live.mjs`. That is the one contact with the live container, and it is not part of
the tests: it calls only the API of a throwaway container, and writes to the live data folder only the add-on
folders and `backups/`.

## Decided against

- **Comparing one fake run with one real run.** Literal `expected` values let the fake side run without
  Docker and make a host change visible as a diff.
- **Calling the REST API directly for the contract.** The host's SDK bridge renames fields and
  enforces permissions; skipping it would mean a second imitation host.
- **Syncing against a fake Trading 212 or Monzo server through the real host.** Requests are made by the
  Wealthfolio server over HTTPS to approved hosts, so it would need a fake certificate authority inside
  the image. Running the sync code in the contract add-on with only `network` stubbed gets most of the
  value. That was done for Payslips in the spike; Monzo and Trading 212 are an optional task in PR 2.
- **A container with `--network none`, driven by `docker exec`.** It is the strongest isolation and suits
  REST-only checks. But `ctx.api` and the pages exist only in a browser, which would then have to run in a
  2.5 GB container sharing the host's network namespace, together with the test runner. A loopback port that
  Docker picks, looked up by container id, plus the empty-database check, gives the same protection against
  the live instance. The container can still open outbound connections in principle; the dead proxy stops
  the lookups the host makes.
- **Screenshot comparison.** Fonts and host updates would fail it constantly.
- **`format:check`, even for changed files only.** About 164 files are unformatted, so touching one means
  reformatting all of it, which would collide with every open branch. Do it as one commit when no other
  branch is open.
- **Enforcing unused permissions.** Not a rule in this repo. Trading 212 does declare
  `snapshots.getAll` and `snapshots.delete` without calling them; worth a look.
- **Pull requests against `latest`.** A host release would turn unrelated PRs red. The weekly run does it.
- **Weekly runs on 3.11.0.** The pinned version is 3.14.0. It can be run by hand; four contract scenarios are known
  to differ there (`linked-type-change`, `unlink-then-delete`, `update-unknown-id`, `save-many-is-atomic`), as `host.yml` says. The page
  audit also finds `revolut:/import` contrast 1.85:1 at 360px, dark, filled there: a button drawn by that host's own
  stylesheet, which the add-on does not change.
- **Checking versions quoted in the README.** Parsing prose is brittle, and a stale number there breaks nothing.

## Risks

- The contract add-on relies on the sandbox iframe's structure (`#addon-sandbox-parking iframe`). A host
  update may move it; the weekly run shows that before the pin moves.
- GitHub disables scheduled workflows after 60 days without repository activity.
- No branch protection: a red PR can still be merged. Requiring `check` and `host` is a repository
  setting only the owner can change.
- Recorded wrong answers may change when other PRs merge. At the rebase onto #35 to #37 three entries closed
  (the fake host now answers as the real one) and no other answer changed; seven gaps remained, and four remained
  after PR 2 closed `link-needs-transfer-types`, `save-many-is-atomic` and `delete-unknown-id`. A later scenario,
  `import-links-transfer-pair`, made it five.
