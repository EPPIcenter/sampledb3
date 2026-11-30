# Design tokens

The SampleDB web app uses a single set of design tokens for colors and typography. All themed pages, floating UI, and modals share these tokens so the interface stays consistent.

This page is for people changing the web app. Lab staff do not need it. Theme choice lives in **Application Settings → Appearance**.

## Where tokens live

The tokens, the fonts, the base styles and the shared classes come from [`@eppicenter/ui`](https://github.com/EPPIcenter/eppicenter-ui), the design toolkit SampleDB shares with EPPIcenter Commander. `index.css` imports it once, so every page and component has the same `--app-*` custom properties. The toolkit's README lists every token and what it is for.

`index.css` holds only what is specific to SampleDB. The files in this folder are page-scoped styles that use the tokens.

## Using tokens in CSS

```css
.my-component {
  background: rgb(var(--app-card));
  color: rgb(var(--app-text));
  border: 1px solid rgb(var(--app-border));
}

.my-component:hover {
  background: rgb(var(--app-accent-muted));
  color: rgb(var(--app-accent-on-tint));
}
```

Values are stored as space-separated RGB (for example `248 250 252`) so you can use them with `rgb(var(--app-bg))` and with alpha: `rgb(var(--app-accent) / 0.5)`.

## Which token for which job

- **Text on an accent fill** (primary buttons, active toggles, avatars): `--app-on-accent` / `text-app-on-accent`, not white. In dark themes it is dark.
- **Text on the accent tint** (`--app-accent-muted`: active nav items, selected chips, search matches, focused grid cells): `--app-accent-on-tint`, not `--app-accent` or `--app-accent-hover`.
- **Status words** (errors, success messages, warnings): `--app-danger-text`, `--app-success-text`, `--app-warning-text`. The fills `--app-trend-down`, `--app-trend-up` and `--app-standard` are for dots, tints and borders.
- **Status pill:** the text token on its fill at 10 % (12 % for warning), with a 30 % border, for example `bg-app-trend-up/10 text-app-success-text border border-app-trend-up/30`.
- **Warning banner:** `bg-app-standard-muted text-app-warning-text border-app-standard/30`.
- **Categories** (entity types, collection types, strains): the toolkit's six category hues, for labels, tiles and swatches. Not for chart marks; see Charts below. Take a kind's hue from `src/lib/category-tones.ts`, so a Specimen or a Cryovial Box has the same colour on every page. A label is a toolkit `Pill` with that tone. An icon tile is `tone-tint` and words alone are `tone-text`, each with `toneClassName(tone)` from `@eppicenter/ui/react`.
- **No raw Tailwind palette colours or hex values** (`bg-purple-100`, `text-gray-500`, `#3b82f6`): they ignore the theme and skip the toolkit's contrast checks. Use a token, a tone or a category hue instead.

## Tailwind utilities

`@eppicenter/ui/theme.css` maps the tokens to Tailwind v4 utilities:

- Colors: `bg-app-bg`, `text-app-accent`, `text-app-on-accent`, `text-app-danger-text`, `ring-app-accent`, `border-app-border`
- Fonts: `font-sans`, `font-display`, `font-mono`

Global form controls (`.form-input`, `.form-select`, `.form-textarea`), file inputs, `.app-card`, `.app-section-title`, `.app-link`, `.app-mono` and `.app-skeleton-bar` also come from the toolkit.

## Adding or changing tokens

Shared tokens and classes belong in the toolkit, not here. Change them in `eppicenter-ui` (its contrast test checks every theme), tag a release, and bump the version in `packages/web/package.json`. Do not redefine toolkit tokens in SampleDB's CSS.

## Themes

The app supports eight themes. Each theme uses the same token names; values come from `:root` (light) or from `[data-theme="…"]` blocks in the toolkit's `tokens.css`.

**Theme options:** Light (default), Dark, Sepia, Ocean, Warm dark, High contrast, Forest, Rose.

- Theme selector: the theme control in the bottom-right floating cluster, or **Application Settings → Appearance**.
- Persistence: a blocking script in `index.html` sets `document.documentElement.dataset.theme` from `localStorage` before first paint.
- Charts: the toolkit's series colours (`--app-series-1` to `--app-series-8`, `--app-series-other`) for marks that tell things apart, such as pie slices or one colour per specimen type, and `--app-chart-1` through `--app-chart-8` for ordered values. `getAppSeriesColors()` in `src/lib/chart-colors.ts` resolves them for the current theme.
  - A thing keeps its colour across charts and filters: give StatChart data a `seriesIndex` from `seriesIndexes()` in `src/lib/chart-series.ts`, against a fixed list such as the source types or the Study's specimen types.
  - Never a ninth colour: past eight series the rest share the grey Other. StatChart draws a pie with more than six slices as a bar chart.
  - A scatter plot keeps only three colours apart in every pair, so past three series each also takes a marker shape (`src/lib/chart-markers.ts`), as the Study's Collection Timeline does.
