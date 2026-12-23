# Wealthfolio Custom Add-ons

Personal [Wealthfolio](https://wealthfolio.app) add-ons, built against
**Wealthfolio 3.11 / addon SDK 3.11** (the sandboxed add-on runtime introduced in 3.6).

| Add-on | What it does | Data source |
|---|---|---|
| [`addons/monzo`](addons/monzo) | Syncs Monzo current/Flex accounts into cash accounts; CSV backfill beyond the API's 90 days | Monzo API (OAuth) + CSV |
| [`addons/revolut`](addons/revolut) | Imports Revolut statements into one cash account per currency, with opening balances | CSV (Revolut has no personal API) |
| [`addons/trading212`](addons/trading212) | Syncs Trading 212 Invest/ISA trades, dividends, cash and card spending, or daily holdings snapshots | Trading 212 API |
| [`addons/payslips`](addons/payslips) | Reads SAP payslip PDFs inside the sandbox; matches net pay to your salary deposits, tracks tax, NI and USS pension per tax year, optional Payroll account | Payslip PDFs you choose (read on-device, no network) |

The Monzo, Revolut and Trading 212 add-ons feed Wealthfolio's Spending module (cash and credit-card accounts), and
none needs a server any more: Wealthfolio's network broker makes the API calls the
old Python proxies used to relay.

Related, kept in its own repo: **StocksBot** (FT fund prices as a Wealthfolio custom
market-data provider, plus fund sector/region look-through).

## Layout

```
addons/<name>/          one Wealthfolio add-on each (manifest.json at its root)
packages/addon-kit/     @wf-addons/kit — shared code, bundled into every add-on
tooling/                shared Vite/Vitest config and the packaging script
DESIGN.md, PRODUCT.md   design rules shared by all the add-ons, and what they are for
```

`@wf-addons/kit` holds what the add-ons used to copy between repos:

- `parseCsv` / `headerIndex` — RFC 4180 CSV parsing
- `cashSymbol`, `round2`, `fnv1a`
- `selectNewActivities` — reconcile against the account and force-import, so genuine
  same-day repeats survive Wealthfolio's content-hash dedupe while re-imports add nothing
- `brokeredRequest` / `brokeredJson` — `ctx.api.network` with 429 and transient-error retries
- `jsonStore`, `migrateSecretsToStorage` — settings in add-on storage, credentials in secrets
- `registerPages` — sandbox-safe routes wrapped in the add-on's React Query client
- UI: `PageShell`, `StatTiles`, `SyncActivity`

## Develop

```bash
pnpm install
pnpm check            # type-check + tests + build, all packages, then the written rules (pnpm check:rules)
pnpm test:host        # the host calls on a real Wealthfolio in Docker, in a real browser (CI runs it on pull requests)
pnpm --filter ./addons/revolut bundle   # → addons/revolut/dist/revolut-addon-<version>.zip
```

Dependency versions live once, in the `catalog:` of `pnpm-workspace.yaml`. Host-provided
packages (React, `@wealthfolio/ui`, the SDK, React Query) are externalised by
`tooling/vite.addon.ts` and listed in each manifest's `hostDependencies`.

To try an add-on live, run Wealthfolio with `VITE_ENABLE_ADDON_DEV_MODE=true` and
`pnpm dev:server` inside the add-on directory.

## Install

Download the add-on's zip from [Releases](https://github.com/dpremoli/WealthfolioCustomAddOns/releases) (or build it), then in
Wealthfolio: **Settings → Add-ons → Install from file**. Approve the permissions and,
for Monzo and Trading 212, the network hosts the add-on declares.

To install a new release into a Wealthfolio running in Docker without the UI, run `pnpm install:live --container <name>`
(`--dry-run` first to see what it would do). It installs each add-on of this repo that is already there and has a newer
release, backs up the database and the old add-on folders, and needs no restart (reload open Wealthfolio tabs). It
stops if a release asks for a network host you have not approved: install that one from file, as above, and approve
it there. Every run leaves a full copy of the database in the data folder's `backups/`, and nothing cleans these up.
See `tooling/install-live.mjs`.

## Release

Releases are automatic and driven by each add-on's version:

```bash
pnpm bump revolut patch      # or minor / major / 2.1.0 — updates manifest.json and package.json
```

Open a PR with the bump. CI shows a **Releases on merge to main** preview; once it merges,
`.github/workflows/release.yml` first runs the same checks as CI (without `pnpm test:host`, which the
pull request already ran), then tests, type-checks and bundles every add-on whose
`<addon>-v<version>` tag doesn't exist yet and publishes a GitHub release with the zip
(creating the tag). A release waits for the checks and is not published if they fail. Unbumped
add-ons are left alone.

To (re)release by hand, run the **Release** workflow from the Actions tab with a tag such as
`revolut-v2.0.1`, or push that tag; it must match the add-on's manifest version. These run the checks first too.

Releases run one at a time, and GitHub keeps only one waiting run per group. A release run by tag or by hand
that is waiting for the running one to finish is cancelled when another push to `main` arrives and takes its
place. If no release appears, run the **Release** workflow again with that tag.

The **Host** workflow runs `pnpm test:host` on every pull request against the pinned Wealthfolio image, and
against the newest image every week, or by hand against any version, so a host change shows before the
pinned version moves.

## History

Each add-on's full history was imported from its original repository
(`Wealthfolio-Monzo-AddOn`, `Wealthfolio-Revolut-AddOn`, `Wealthfolio-Trading212-Add-On`);
`git log --follow addons/<name>/src/...` traces back through it.

## License

GPL-3.0 — see [LICENSE](LICENSE).
