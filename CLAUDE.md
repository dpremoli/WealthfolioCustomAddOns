# Repo notes for Claude

pnpm monorepo of Wealthfolio add-ons targeting Wealthfolio / addon SDK **3.11** (sandboxed runtime).

- `addons/<name>/` — one add-on each; `manifest.json` and `package.json` versions must match
  (`tooling/package-addon.mjs` refuses otherwise).
- `packages/addon-kit` (`@wf-addons/kit`, `@wf-addons/kit/ui`) — shared code. Put anything a
  second add-on would copy here instead of duplicating it.
- Dependency versions: `catalog:` in `pnpm-workspace.yaml`. Host-provided packages are
  externalised in `tooling/vite.addon.ts` and must match manifest `hostDependencies`.

Sandbox rules that bite:
- No `fetch`/localStorage/popups. HTTP only via `ctx.api.network.request` (use the kit's
  `brokeredRequest`): HTTPS, hosts in `manifest.network.allowedHosts`, no LAN hosts, no
  redirects, 2 MB response cap, `Authorization` only via `auth.secretKey`
  (needs the `secrets` → `use` permission).
- Settings/sync state → `ctx.api.storage`; credentials → `ctx.api.secrets`.
- No `<form>` and no `type="submit"`: the frame is sandboxed without `allow-forms`, so the browser drops
  the submit before `onSubmit` runs and the button does nothing (jsdom tests pass all the same). Use the
  kit's `FieldGroup` and the button's `onClick`; `pnpm check:rules` fails on a form.
- Routes: kit `registerPages` (host-managed `component`), ids must match `contributes.routes`.
- Never name a class method `import` (`async import(…) {}`): the host's loader runs es-module-lexer
  (pinned in the catalog to the host's version) over the bundle and rewrites what it reports as a
  dynamic `import(`, which turns that method into a syntax error and the add-on fails to load.
  `tooling/check-bundle.mjs` runs in every `bundle` and fails on any dynamic import.
- Host calls answer 200 when they save nothing, and 3.11 changes what you send them: `checkImport`
  gives every row a **new id** (match rows by position) and fills in the resolved asset, which
  `import` then requires; `import` stores **none** of a call's rows if any row fails validation
  (`summary.success: false`, `imported: 0`, reasons on the returned rows). Read the result row by
  row; record an id as imported only for a row the host stored. For cash importers use the kit's
  `importStoredRows` (it reads the answer, rejects the rows that fail and retries the rest) and
  `withoutUnsaved` (keeps unsaved rows out of the ledger); feed the unsaved rows to the refused-rows
  store below with `pendingRows` (before reconciling) and `recordRefused` (after importing).
  Test against the kit's fake host (`@wf-addons/kit/testing`), which behaves that
  way, not a mock that accepts whatever is sent.
- `saveMany` stores all of a call or none, and refuses by an entry in `errors` or by throwing (which names no
  row): one bad row costs the good ones their update. Use the kit's `saveUpdates` for independent updates;
  check `errors` yourself for deletes and linked pairs, which must stay in one call; always send `comment`
  (3.11 clears it when omitted).
- A row the host refuses on every call (unresolvable symbol, bad date) must not hold a sync's
  watermark: move the watermark on and keep the row in the kit's `refused-rows` store (own storage
  key per connection: row, host reason, attempts), retry it at the start of every sync, remove it once
  stored, and keep the sync error while the list is not empty.
- Every writer of activities (a sync, a CSV import, a background step) runs under the add-on's sync lock
  (`createSyncLock` in the kit; Monzo `lib/busy.ts`, Trading 212 `lib/sync-lock.ts`) and uses the guarded ctx
  it hands over, never the raw one: two tabs or devices must not both write. Never take the lock from inside
  a locked run, it refuses itself.
- One storage value is capped at ~244 KB ("too large to sync across devices"): never keep a list
  that grows with the user's history (imported ids, logs) in a single key. Shard it, or cap it.
- Manifest `permissions` must cover every `ctx.api.<category>.<fn>` the bundle calls.
- Cash activities use `cashSymbol(ccy)` (`$CASH-GBP`), never a bare currency code.
- Wealthfolio dedupes imports by content hash; for cash importers use the kit's
  `selectNewActivities` (reconcile + `forceImport`) so identical same-day rows survive.
- `checkImport` marks duplicates (`duplicateOfId` stored, `duplicateOfLineNumber` in the call);
  `import` stores a forced row but returns it still marked. Judge a row by `forceImport`, never by
  the marker, and force only a row your own count proves new (never one the account already has).
- Wealthfolio divides price, amount and fee of a minor-unit row (GBX/GBp, ZAc, ILA…) by 100 on
  import, whatever its type, but keeps `fxRate` as sent: send such rows in the major unit
  (`minorUnit`/`majorCurrency`), a `SPLIT` (ratio in `amount`) and a trade (price ÷ 100, rate per
  pound) alike.
- Since Wealthfolio 3.14 a thrown host error says only "The operation could not be completed."
  Reasons on rows returned by `import` and `checkImport` are still there.
- After a lost connection (`isConnectionLost`: no `code`, a whole known message) repeat only reads and
  same-value writes: wrap a sync's context once with the kit's `withRetries`. After a lost `import` read the
  account strictly (a row is stored only if the account holds more of its content than before) and never
  send the rows again.

UI: read `DESIGN.md` before changing a page (and `PRODUCT.md` for who it is for). Add-ons ship no CSS,
so a class missing from Wealthfolio's stylesheet silently does nothing; `pnpm check:classes`
fails on it (`tooling/host-classes.txt` lists the classes of Wealthfolio 3.14's add-on
stylesheet; the script says how to refresh it), and `pnpm check:rules` fails on what that lets through
(`dark:` and palette classes, emoji) and on the other written rules it can decide (manifest permissions,
routes, versions). The `/impeccable` skill is in `.claude/skills/impeccable`, installed without
its edit hook; update it with `npx impeccable update`.

Releasing: `pnpm bump <addon> <patch|minor|major>` and merge to main — `release.yml` publishes
every add-on whose `<addon>-v<version>` tag is missing (see `tooling/release-plan.mjs`). Bump in
the same PR as any user-facing add-on change you want shipped.

Installing a released add-on into the user's own Wealthfolio is `pnpm install:live` (stage 9 of `ship-it`):
- The host rewrites `manifest.json` on install (detected permissions, `approvedHosts`, `installedAt`, `source`,
  `enabled`) and checks the package, so the script takes the files from a throwaway container of the same
  image, never from the release zip. The host reads add-on files from disk on every load: a swapped folder
  needs no restart, only a reload of open tabs.
- Uninstalling through the API deletes the add-on's saved storage (an importer's ledger, say): never
  uninstall to update.

The full checks run on GitHub, not on the NAS: `ci.yml` runs everything `pnpm check` does (type-check,
tests, tooling tests, `check:classes`, build, then `check:rules`, which reads the built `dist/addon.js`
files). Locally, run only the tests for what you changed (`pnpm --filter <package> exec vitest run <file>`)
and `pnpm --filter <package> type-check`, then push and watch CI. Don't run `pnpm check`, `pnpm test` or
`pnpm test:host` on the NAS: it has no swap, and on 2026-12-23 three sessions' full runs at once froze it
for over an hour. Off GitHub Actions, Vitest runs at most 2 files at a time (`tooling/vitest.shared.ts`).
A separate workflow, `host.yml`, runs `pnpm test:host` on pull requests, weekly on the newest image, and by hand on
any version: the add-ons' host calls on a real, throwaway Wealthfolio in Docker (`packages/host-e2e`; it
refuses to touch one that has data). The image is pinned in
`packages/host-e2e/src/host-image.ts`: to move to a newer Wealthfolio, change both the version and the
digest there (`PINNED`), correct the contract scenarios' `expected` values the run shows, then the fake host
to match. A release waits
for `ci.yml`, not for `host.yml`. To take a change from idea to a green PR, follow `.claude/skills/ship-it`.

A test that says **Good news** means a listed gap or known bug is fixed: delete the entry it names (or
the `knownBug` wrapper) in the file it names, and keep the test. If it says **wrong in a new way**, look
for a new bug first; record a new answer only if you can explain it in the PR.
