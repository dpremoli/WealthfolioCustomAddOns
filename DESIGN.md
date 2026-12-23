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
    fontSize: "11px"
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
- Shared parts come from `@wf-addons/kit/ui` (`PageShell`, `StatTiles`, `SyncActivity`). Anything a second add-on needs goes there.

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
- **Title** (600, 16px on status cards, 20px on settings cards): card headings.
- **Body** (400, 14px): text and controls.
- **Label** (500, 12px, `text-xs`): tile labels, stepper labels, timestamps, hints.
- **Log** (400, 11px, `text-2xs`, mono): sync logs.

Numbers that line up or change use `tabular-nums`. Labels don't truncate when they could wrap; a tile reading "I…" says nothing.

## Layout

One centred column, 768px at most (`max-w-3xl`). Payslips uses 1024px (`max-w-5xl`) for its table. Page padding is 16px on phones and 24px from 640px. Cards are 24px apart.

There is one breakpoint, `sm` (640px). Write the phone layout first.

- **Page header:** stacked on phones, with the title at full width and the buttons beneath it. From `sm` the buttons move to the right.
- **Stat tiles:** two or three across. With three, the icons are hidden on phones so the labels fit.
- **Button rows:** always `flex-wrap`.
- **Text beside an icon:** `items-start` on the row and `shrink-0` on the icon.

**The Host Stylesheet Rule.** An add-on's class works only if Wealthfolio's own stylesheet contains it; otherwise it silently does nothing. Use direction-neutral spacing (`ms-*`, `me-*`, `ps-*`, `pe-*`, `text-start`, `text-end`), never `ml-*`, `mr-*`, `pl-*`, `pr-*` or `text-left`/`text-right`, and no arbitrary sizes such as `text-[11px]`. `tooling/check-classes.mjs` fails `pnpm check` on the known ones. Look up any class not already used in this repo in the stylesheet of the oldest Wealthfolio you support.

## Elevation & Depth

Depth belongs to the theme. `Card` brings its own border and shadow, and some themes have none. Add no shadows. Inside a card, separate things with a hairline, a muted fill or space, not with another `Card`.

## Shapes

Buttons and badges are pills, cards and tiles have 10px corners, and inputs and message boxes 8px, all from the theme. Icons are Phosphor from `@wealthfolio/ui`: `duotone` for objects and status, `bold` for actions. No emoji.

## Components

### Buttons

One primary button per page header, and it names its action ("Sync Now", "Add account"). The rest are `outline`. Header buttons are `size="lg"` (44px tall) with `className="flex-1 sm:flex-none"` where there are several, so they fill the row on a phone. A lone "Dashboard" button keeps its natural width. Icons sit before the label with `me-1`. While busy, a button is disabled, spins and says so ("Syncing…").

### Badges

Short facts next to a card title. A connection's health goes at the far end with `ms-auto`.

### Toggles

`Switch` for on/off settings, never a bare checkbox, always with a label. `ToggleGroup` for a choice between two or three. Wealthfolio dims the selected toggle's text, which looks disabled, so set it back to the foreground colour in weight 600.

### Inputs

Every input has a `Label` tied to it with `htmlFor`, or an `aria-label` in dense grids. A placeholder is not a label.

### Message boxes

Icon, text, and what to do next. Errors carry `role="alert"`.

### Sync view (`SyncActivity`)

The signature component: a row of steps, a progress line and bar, and a feed.

- Each step is an icon with a one-line label under it. Labels never sit beside the icons; on a phone that squeezes them to one letter per line.
- Put counts in `current` and `total`, never in `message`. The view prints them once, and a message that changes on every row adds a feed line every time.
- Send a new message for every stage that takes more than a second or two. A bar stuck at 6/6 looks broken.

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
