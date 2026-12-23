---
name: Wealthfolio Custom Add-ons
description: Shared design rules for the Monzo, Revolut, Trading 212 and Payslips add-ons
# Values below are Wealthfolio 3.13's default theme in light mode, for reference and mock-ups.
# In code always use the theme token (bg-card, text-success …), never the hex.
colors:
  background: "#fffcf0"
  foreground: "#100f0f"
  card: "#faf8eb"
  primary: "#100f0f"
  primary-foreground: "#fffcf0"
  secondary: "#dad8ce"
  muted: "#e7e5da"
  muted-foreground: "#5f5e59"
  border: "#e7e5da"
  success: "#627a0b"
  warning: "#8e6b01"
  destructive: "#ae2f29"
typography:
  headline:
    fontFamily: "Inter Variable, Inter, ui-sans-serif, system-ui, sans-serif"
    fontSize: "24px"
    fontWeight: 600
    lineHeight: 1.33
    letterSpacing: "-0.025em"
  title:
    fontFamily: "Inter Variable, Inter, ui-sans-serif, system-ui, sans-serif"
    fontSize: "16px"
    fontWeight: 600
  body:
    fontFamily: "Inter Variable, Inter, ui-sans-serif, system-ui, sans-serif"
    fontSize: "14px"
    fontWeight: 400
    lineHeight: 1.43
  label:
    fontFamily: "Inter Variable, Inter, ui-sans-serif, system-ui, sans-serif"
    fontSize: "12px"
    fontWeight: 500
  log:
    fontFamily: "JetBrains Mono, ui-monospace, SFMono-Regular, Menlo, monospace"
    fontSize: "12px"
    fontWeight: 400
    lineHeight: 1.625
rounded:
  md: "8px"
  lg: "10px"
  full: "9999px"
spacing:
  xs: "4px"
  sm: "8px"
  md: "12px"
  lg: "16px"
  xl: "24px"
components:
  button-primary:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.primary-foreground}"
    rounded: "{rounded.full}"
    height: "44px"
    padding: "0 20px"
  card:
    backgroundColor: "{colors.card}"
    textColor: "{colors.foreground}"
    rounded: "{rounded.lg}"
    padding: "24px"
  stat-tile:
    backgroundColor: "{colors.card}"
    textColor: "{colors.foreground}"
    rounded: "{rounded.lg}"
    padding: "10px 12px"
  badge-success:
    backgroundColor: "{colors.success}"
    textColor: "{colors.background}"
    rounded: "{rounded.full}"
---

# Design System: Wealthfolio Custom Add-ons

## Overview

These pages are rooms in Wealthfolio's house. They use its components, its colours and its type, and add as little as possible of their own. Someone moving from Holdings to Trading 212 shouldn't notice a change of app.

The work is operational: connect an account, sync it, check the result. Status and errors come first; explanation is quiet and sits below.

**Key characteristics:**

- One centred column of cards, the same on every page.
- Colour only for state: imported, needs attention, failed.
- Shared parts come from `@wf-addons/kit/ui` (see Components). Anything a second add-on needs goes there.
- The everyday state comes first. Set-up forms and rarely used lists fold behind a button once they have done their job.

## Colors

Wealthfolio has several themes, each with a light and a dark version, and the user chooses. Use the theme's tokens and nothing else.

### Primary

- **Primary** (`bg-primary`, `text-primary-foreground`): the page's one main action, and progress. It is near-black in the default light theme and pale in dark, so a full progress bar is black in light mode.

### Neutral

- **Background, card, muted, border**: page, cards, icon wells and hairlines.
- **Muted foreground** (`text-muted-foreground`): descriptions, timestamps, log text.

### State

- **Success** (`text-success`, `bg-success`): stored, connected, matches.
- **Warning** (`text-warning`, `border-warning/30`): works, but needs the user.
- **Destructive** (`text-destructive`, `border-destructive/30`): failed or refused.

**The Theme Token Rule.** Never use palette classes such as `text-green-600` or `bg-amber-500`, or `dark:` colour pairs. They ignore the user's theme, and many aren't in Wealthfolio's stylesheet. The one exception is the payslip PDF page, which is drawn as white paper.

**The Toned Icon Rule.** In a tinted message box, colour the icon and the border and leave the text in the normal foreground. State-coloured text on its own tint falls below 4.5:1.

**The Visible Dot Rule.** A dot inside a badge is `bg-current`. A dot in the badge's own colour can't be seen.

## Typography

**Body font:** the theme's sans, Inter by default. **Mono:** the theme's mono, only for logs, tickers and codes.

### Hierarchy

- **Headline** (600, 20px on phones, 24px from 640px): the page name, once, from `PageShell`.
- **Title**: card headings, as `SectionTitle`, at the size the theme gives `CardTitle`.
- **Body** (400, 14px): text and controls.
- **Label** (500, 12px, `text-xs`): tile labels, stepper labels, timestamps, hints.
- **Log** (400, 12px, `text-xs`, mono): sync logs, as `SyncLog`.

Numbers that line up or change use `tabular-nums`. Labels don't truncate when they could wrap; a tile reading "I…" says nothing.

## Layout

One centred column, 768px at most (`max-w-3xl`). Payslips uses 1024px (`max-w-5xl`) for its table. Page padding is 16px on phones and 24px from 640px. Cards are 24px apart.

There is one breakpoint, `sm` (640px). Write the phone layout first.

- **Page header:** stacked on phones, with the title at full width and the buttons beneath it. From `sm` the buttons move to the right.
- **Stat tiles:** two or three across. With three, the icons are hidden on phones so the labels fit.
- **Button rows:** always `flex-wrap`.
- **Text beside an icon:** `items-start` on the row and `shrink-0` on the icon.

**The Host Stylesheet Rule.** An add-on's class works only if Wealthfolio's own stylesheet contains it; otherwise it silently does nothing. Use direction-neutral spacing (`ms-*`, `me-*`, `ps-*`, `pe-*`, `text-start`, `text-end`), never `ml-*`, `mr-*`, `pl-*`, `pr-*` or `text-left`/`text-right`, and no arbitrary sizes such as `text-[11px]`. `pnpm check:classes` (part of `pnpm check`) fails on any class missing from `tooling/host-classes.txt`, the list for Wealthfolio 3.14's add-on stylesheet.

## Elevation & Depth

Depth belongs to the theme. `Card` brings its own border and shadow, and some themes have none. Add no shadows. Inside a card, separate things with a hairline, a muted fill or space, not with another `Card`.

## Shapes

Buttons and badges are pills, cards and tiles have 10px corners, and inputs and message boxes 8px, all from the theme. Icons are Phosphor from `@wealthfolio/ui`: `duotone` throughout. No emoji.

## Components

### Buttons

One primary button per page header, and it names its action ("Sync now", "Add account"). It comes last, and the rest are `outline`. Header buttons take `className="flex-1 sm:flex-none"` where there are several, so they fill the row on a phone. A sub-page goes back with `PageShell`'s `back` link, not a header button. Icons sit before the label with `me-1`, `duotone` and `aria-hidden`. While busy, a button is disabled, spins and says so ("Syncing…").

### Badges

Short facts next to a card title. A connection's state is a `StatusBadge`: Connected, Not connected, Needs attention, Checking…

### Toggles

`Switch` for on/off settings, never a bare checkbox, always with a label. `Choice` for one out of two or three; it fixes Wealthfolio's dimmed selected text, which looks disabled. Both save as soon as they change, and go back if saving failed. Only forms with typed text have a Save button.

### Inputs

Every input has a `Label` tied to it with `htmlFor`, or an `aria-label` in dense grids. A placeholder is not a label.

### Message boxes

Icon, text, and what to do next. `AlertFeedback` (`role="alert"`) is for something that just went wrong, `Notice` for what is there when the page opens, `StatusMessage` for the result of an action ("Saved.").

Call a problem by its size: a sync that ran but left something out, or whose totals differ, is "Synced, but …", not "Sync failed". Put the details in the box; a tooltip can't be read on a phone.

### Destructive actions

Always behind `ActionConfirm`, which says what goes, what stays and how to undo it. **Delete** removes data, **Remove** takes something off the add-on's list, **Disconnect** forgets credentials, **Reset** forgets sync history.

### Editing a connection

In place, in a panel under its row. Nobody should have to remove and re-add an account to change it.

### Sync view (`SyncActivity`)

The signature component: a row of steps, a progress line and bar, and a feed.

- Each step is an icon with a one-line label under it. Labels never sit beside the icons; on a phone that squeezes them to one letter per line.
- Put counts in `current` and `total`, never in `message`. The view prints them once, and a message that changes on every row adds a feed line every time.
- Steps are verbs (Fetch, Match, Import, Check). "Done" is not a step that spins.
- A sync that another page or the automatic sync started shows its progress too.
- Once finished, the steps fold away behind a button after a reload.
- Send a new message for every stage that takes more than a second or two. A bar stuck at 6/6 looks broken.

## Voice

Plain and short: what happened, and what to do next. Sentence case everywhere.

| Say | Not |
|---|---|
| Sync now | Sync Now, Refresh, Sync All (one button that syncs everything is still "Sync now") |
| Last synced: 4 mins ago / Last synced: never | Never synced, Last sync: Never |
| Connected · Not connected · Checking… | Auth failed, Unreachable, OK |
| Key rejected · Needs a new API key | Needs credentials, 401 |
| Already imported | Duplicates, duplicates skipped, already there |
| Skipped | Left out, Unmatched (when rows were not imported) |
| Edit · Reset · Remove · Delete · Disconnect | Forget, Clear, Update key |
| Save changes / Saved. | Verify & save, Saved! |
| add-on | addon, plugin, extension |
| bank transfer, transfer in / out | TRANSFER_IN, DEPOSIT |

Don't show internal names: activity types, HTTP codes, storage keys, "watermark".

## Do's and Don'ts

### Do:

- **Do** build every page on `PageShell`, including import pages.
- **Do** look at each page at 360px and 1280px, in light and dark, with long names, three-digit counts and an error showing. Empty states hide most layout bugs.
- **Do** keep every page free of sideways scrolling at 360px; wide tables scroll inside their own card.

### Don't:

- **Don't** use palette colours, physical left/right classes or arbitrary pixel sizes.
- **Don't** give buttons `shrink-0` next to a title that has to share the row on a phone.
- **Don't** truncate a label, an error or a progress message.
- **Don't** rely on colour alone; pair it with an icon or a word.
