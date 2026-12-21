# Design system

Money's interface is dense and quiet, in the spirit of GitHub's Primer product
UI: one control size, six text sizes, three radii and a 4px spacing grid. The
tokens live at the top of `app/public/css/money.css`; use them rather than raw
values.

## Type

Two families. Calibre (`--font-display`) is for titles and money figures and is
always weight 700. The system font (`--font-system`) is for everything else,
at weight 400 or 600.

| Style    | Token            | Size        | Family  | Weight   | Used for                              |
| -------- | ---------------- | ----------- | ------- | -------- | ------------------------------------- |
| Display  | `--text-display` | 40–56px     | Calibre | 700      | Money heroes (`.display-money`)       |
| Title 1  | `--text-title1`  | 32–40px     | Calibre | 700      | Page titles (`h1`)                    |
| Title 2  | `--text-title2`  | 24px        | Calibre | 700      | Section figures, summary headings     |
| Title 3  | `--text-heading` | 20px        | Calibre | 700      | Card, dialog and section titles       |
| Body     | `--text-body`    | 14px        | System  | 400, 600 | Text, controls, small headings        |
| Caption  | `--text-caption` | 12px        | System  | 400, 600 | Labels, metadata, notes               |

Calibre draws small: at the same size its x-height is about 16% smaller and
its capitals about 13% smaller than the system font's (measured: 18px Calibre
has 11.05px capitals, a 16px system figure 11.27px). So Calibre Title 3 is
20px, which reads like a 17px system heading and sits one step above the 16px
`--text-title3` used for system-font figures.

- A heading smaller than Title 3 uses the system font at 600, never Calibre.
- `strong` and `b` are 600. Only Calibre text is 700.
- Labels are sentence case. No uppercase or letter-spaced labels.

## Spacing

A 4px grid: `--space-1` 4, `--space-2` 8, `--space-3` 12, `--space-4` 16,
`--space-5` 24, `--space-6` 32, `--space-7` 48. Gaps of 2px and 6px are allowed
inside controls. Cards pad with `--card-pad`: 20px, or 16px at 720px and below.

## Radii

| Token              | Value | Used for                                       |
| ------------------ | ----- | ---------------------------------------------- |
| `--radius-control` | 6px   | Buttons, fields, segmented controls, menu rows |
| `--radius-panel`   | 8px   | Nested panels, menus, disclosures              |
| `--radius-card`    | 12px  | Cards and dialogs                              |
| `--radius-pill`    | 999px | Tags and status pills                          |

Buttons are rectangles (`--button-radius`); tags are pills (`--tag-radius`).

## Controls

Every control is 28px tall (`--control-height`).

| Control           | Size                         | Notes                                    |
| ----------------- | ---------------------------- | ---------------------------------------- |
| Button            | 28px, 12px side padding      | `.button` plus a variant                 |
| Tag, status pill  | 28px, pill                   | `.tag`, `.status-pill`, `.category-classification` share one rule |
| Segmented control | 28px track, 24px options     | Selected option is a raised surface      |
| Icon button       | 28 × 28px, 16px glyph        | `.icon-button`                           |
| Field             | 28px (`--field-height`)      | Inputs, selects, textareas share one look |
| Menu row          | 28px (`--menu-row-height`)   | Account, card and connection menus       |
| Checkbox, radio   | 16px                         | Green accent                             |

On touch screens (`pointer: coarse`):

- Buttons, icon buttons, tags with links and segmented options keep their
  visible size and get an invisible 44px hit area from a `::after` overlay.
- Fields grow to 36px with 16px text, so iOS does not zoom on focus. A button
  that sits beside a field, like the transactions Apply button, takes
  `--field-height` so the two stay level.
- Menu rows grow to 40px.

A segmented control with a few short options fills its row on narrow screens
instead of scrolling, because a scrolling container clips the touch overlay.

### Buttons

- `.button--dark`: the primary action. One per view or dialog.
- `.button--secondary`: bordered surface, for everything else.
- `.button--ghost`: no border, for low-emphasis actions in dense rows.
- `.button--danger`: with `.button--dark`, for destructive confirms.

File pickers (`input[type="file"]`) draw their button like `.button--secondary`.

### Fields

Fields get their look from one zero-specificity base rule, so a contextual rule
sets layout only (width, grid placement) and never restates borders, height or
text size. Selects draw their own chevron inside the field. Wrappers that hold
an icon and an input (`.field-shell` and friends) carry the border and the
focus ring; the inner input is bare.

### Lists

The date-sorted transactions ledger groups rows under a day header: a caption
in a muted band that sticks under the site header (`--site-header-height`)
until the next day pushes it off. Rows under a header show the time, or
nothing for date-only rows, rather than the date again. Sticky bars elsewhere
offset from the same token.

### Confirmations

Use `confirmAction({ title, message, confirmLabel, destructive })` from
`money.js`, never `window.confirm`. Destructive asks focus Cancel and show the
red icon.

## Color

Colors are `light-dark()` pairs on `:root`. The page is neutral gray and white;
green and blue carry financial meaning, charts and status, never page tint.

- Surfaces: `--canvas`, `--surface`, `--surface-muted`, `--segmented-track`
- Text: `--ink`, `--ink-soft`, `--ink-faint`
- Lines: `--line`, `--line-strong`
- Meaning: `--green`, `--green-dark`, `--blue`, `--amber`, `--red`, each with a
  `-soft` fill

## Depth

Controls have a little depth, in the manner of GitHub's Primer: a hairline
border, a 1px drop at the bottom edge and a very faint top-to-bottom sheen laid
over the control's own fill. Filled buttons (Primary, Danger) take the same
bottom drop as Secondary, with no highlight along the top. Each is a token on
`:root`.

| Token                    | Used on                                              |
| ------------------------ | ---------------------------------------------------- |
| `--control-border`       | Buttons, the selected segment, icon buttons on hover |
| `--control-shadow`       | Buttons and icon buttons on hover (bottom drop)      |
| `--control-sheen`        | Buttons, tags, filter chips, the selected segment, as `background-image` |
| `--control-shadow-pressed` | Buttons while pressed (the sheen drops away)       |
| `--field-shadow`         | Fields and the segmented track, which sit recessed   |

Set a control's fill with `background-color`, never the `background`
shorthand, so the sheen stays. Ghost buttons have no border, shadow or sheen,
and buttons don't lift on hover.

## Copy

- Titles name the thing: "Settings", "Spending this month", "Location".
- No eyebrows or kickers above titles. A kicker is allowed only when it is data:
  a count ("8 active"), a period ("Jul 1–Jul 26"), or the type of the selected
  item.
- No slogan subtitles, no "not X but Y" phrasing, no filler such as "Make one
  useful change, then come back."
- Page freshness ("Synced 3 minutes ago") sits under the title as
  `.page-heading__meta`.
- Empty states say what is missing and, if there is one, the next step.

## Checking a change

- `npm run check` runs the syntax check and the Node suite, which pins the key
  tokens in `test/static-assets.test.js`.
- `npm run test:browser` measures control sizes, the touch hit area and
  overflow at 390px and 320px.
- Look at the page in light and dark mode and at 390px before updating any
  Playwright screenshot.
