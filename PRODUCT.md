# Product

<!-- impeccable:product-schema 1 -->

Drafted from the README, CLAUDE.md and the code. Items marked *(inferred)* have not been confirmed by the owner.

## Platform

web

## Users

People who run their own Wealthfolio and bank with Monzo, Revolut or Trading 212, or have SAP payslips. The owner is the main user *(inferred)*. They open an add-on on a phone or a desktop to run a sync, check that it worked, and fix it when it didn't *(inferred)*.

## Product Purpose

Four add-ons bring data into Wealthfolio that it can't fetch itself: Monzo, Revolut and Trading 212 activity, and payslips. Success is that Wealthfolio's balances match the bank or broker, with no duplicates and no rows lost without a message.

## Operating Context

The pages open inside Wealthfolio, in its sandbox, next to its own pages. After the first set-up a visit is short: read the status, press Sync, read the result.

## Capabilities and Constraints

- Add-ons ship no CSS and no fonts. They can use only `@wealthfolio/ui` components and classes already in Wealthfolio's stylesheet.
- Wealthfolio's user picks the colour theme, light or dark. An add-on can't assume either.
- Credentials are entered once, stored in Wealthfolio's secret store and never shown again.
- A sync can take over a minute, so progress has to be visible throughout.
- Monzo gives full history only for 5 minutes after connecting, then the last 90 days.

## Product Principles

- Say what was stored, not what was sent. Refused rows and mismatches stay visible until they are resolved.
- An error names the problem and the next step.
- Feel like part of Wealthfolio, not a separate app.
- Every page works at 360 px wide.

## Accessibility & Inclusion

Target WCAG AA *(inferred)*: 4.5:1 text contrast, labelled inputs, and nothing conveyed by colour alone.
