---
paths:
  - "apps/web/**"
  - "apps/desktop/**"
---

# Web app: shell, design, panels and the phone

Paths that start with `src/` or `e2e/` are in `apps/web`.

* Never read every stored bar in the web app (800,000 bars took 7 s and 213 MB at startup). `LakeSeries`
  (`apps/web/src/data/lakeSeries.ts`) lists the lake's series with summaries and reads bars only for the keys
  passed to `want` (`wantedSeries` in `App.tsx`: panes, compared symbols, the open panel).
  `SeriesCatalog.resolve` is `null` until they arrive: use `summary` for quotes, heatmap tiles and holdings, and
  `stored` to tell "loading" from "no bars". A panel that needs more bars must add its series to `wantedSeries`.
  `summarizeBars` (TypeScript) and `barSeriesSql` (DuckDB) must agree; `lake-series.test.ts` compares them.
* The web app's market tables open after the browser lake; import buttons stay disabled until
  then (E2E specs wait for them to be enabled).
* The OMS token lives in React state only, never in storage. The web app has one OMS session
  (`apps/web/src/oms/session.tsx`, `OmsProvider`/`useOms`), signed in from the top bar's account
  menu (`src/shell/AccountMenu.tsx`); only the address is remembered (`qt.oms.url`). Panels never
  take a URL or token: they read the session and show `ConnectOms` (opens the menu) when signed
  out. E2E specs sign in with `signInOms` (a real OMS) or `mockOmsSignIn` + `signInOms` (routed
  `/v1/me` and `/health`). The OMS accepts browser calls only from origins listed in
  `server.cors_origins` (no `*`).
* The service worker exists in production builds only (`pnpm build && pnpm preview`, or
  start.sh); `src/sw.ts` is type-checked by `tsconfig.sw.json`. The app registers it once the
  WASM core and the lake have loaded, and precache downloads use `cache: 'no-store'`: sharing an
  HTTP cache entry with the page's own fetch of the 33 MB DuckDB module made a private
  window's in-memory cache fail both reads, and the lake never opened. Private windows keep
  Cache Storage in memory, so the offline E2E uses a persistent profile.
* Phone (after TradingView's app, which Rodrigo asked for on 2026-12-23): `App.tsx` renders `PhoneShell` instead of the desktop
  shell when `useMobile()` says so (`?mobile=1` forces it) and marks `<html data-phone>`. Charts, dialogs and panels are the same
  components: style them for a phone with the variants `phone:` and `short:` (a phone on its side), and ask `onPhone()` where
  a class cannot say it. Never fork a component for the phone.
* Phone: pages lie on the chart in a pile (`phonePages.ts`, tested), and the chart itself can lie on top of them, so closing it
  leads back to the backtest a trade was opened from. `KEPT` pages stay mounted; a hidden page has no test ids of its own
  (`phone-page` is the one on screen). `useBackButton` keeps one history entry per thing on top, and each dialog and sheet
  adds one, so `page.goBack()` in a spec is the phone's back button.
* Phone: page contents, dialogs and sheets carry the class `.touch` (`src/index.css`): fields of 40 px with 16 px text (iOS zooms
  into smaller ones) and buttons of 40 px. Buttons with a `size-` class keep their own size. A grid that scrolls as a whole needs
  `phone:min-h-auto` on its sections, or a small screen squeezes them over each other.
* Phone: a finger hides what it points at, so drawing goes through `TouchAim` (drag anywhere to move the aim, tap to place, two
  fingers for the chart), and `hitTest` takes the nearest handle within a finger's width. E2E specs send raw touch points over
  CDP (`fingersOn` in `e2e/fingers.ts`) and measure a sheet's controls only once it rests (`restingBox`).
* `App.tsx` hands panels objects that effects depend on (`target`): memoize them. A new `target` per render made the smart alert
  panel's marker effect set state for ever.
* `showInstrument` moves the chart to the nearest interval an instrument has bars for (`SeriesCatalog.nearest`) when it is not streamed.
* Shell: price scales use `groupedPriceFormat` (`src/chart/priceFormat.ts`, a per-series LWC custom format with
  thousands separators); the order flow profile labels (POC, VAH, VAL) are price-axis views of the overlay primitive,
  never canvas text over the footprint. Market panel empty states use `src/ui/EmptyState.tsx`: one action (a
  `<label htmlFor>` opening the panel's import input, whose id is its test id), CLI commands only in the collapsed
  "Advanced: CLI command" disclosure. The live latency figure sits in the Live tooltip and the Data menu
  (`live-latency`), not on the toolbar.
* Design (after TradingView's dark theme, which Rodrigo asked for on 2026-12-22): charts, pages and panels are black
  (`--color-canvas`, `--color-panel`) and lie edge to edge, divided by one hairline (`--color-panel-edge`); the tab strip and
  what floats above (menus, dialogs, cards) are a step lighter. The root font is 15 px.
  Text is 13 px (`text-xs`) or 14 px (`text-sm`) and up; only badges and figures inside small cells go down to 11 px.
* Design: the interface is neutral and colour belongs to the market: green and red for price direction, coin icons, company
  logos, and `--color-mark` for what the user or the engine marks on a chart. Tokens are in `src/index.css`; canvases and
  Lightweight Charts read the same values from `src/ui/palette.ts` (`palette.test.ts` compares them), so never write a
  hex colour in a component (the heatmap's seven steps are in `src/heatmap/scale.ts`). No outlines around controls inside a
  panel: inputs and buttons are filled (`bg-panel-raised`), a chosen one is `bg-edge-strong`, the one primary action of a view is white (`bg-ink text-canvas`). Labels are sentence case, never all caps.
* Panels: a right panel's body is a Tailwind `@container`, so lay it out by its own width (`@[640px]:`), never by the
  window (`2xl:` made the risk cards overlap). The root font is not 16 px, so named container sizes (`@2xl`) are
  smaller than they read: write pixels. Controls nested in a `bg-panel-raised` surface step one shade up through the
  `.bg-panel-raised > *` rule in `src/index.css`.
* Tabs (`src/shell/pages.ts`, `useTabs.ts`): a tab is a symbol or `page:<module>`. `PAGE_MODULES` are the panels that can be a page;
  the same component renders in both places, so it must lay itself out by its container. While a page is shown the chart keeps
  its state and `withoutChart` switches its shortcuts off. E2E: `openPage`.
* Quotes in lists (`quoteOf`): price, reference and time come from one source, the newest of the live tick, the venue's market list
  and the saved bars. Mixing them gave the watchlist another change than the details beside it. `useMarketList` asks again every
  five minutes while the page is visible, or markets nobody streams would stand still.
* Dialogs lie on `z-[60]`; popovers, menus and submenus on `z-[65]`, or a colour picker opens behind the dialog that holds it.
* Settings that show on the chart at once live in a `SettingsWindow` (`src/ui/SettingsWindow.tsx`): not modal on a desktop, moved by its
  title bar, kept inside the page by `inside` (`place.ts`), opened again where the last one of its `kind` was left. Clicks outside do not
  close it. `useShortcuts` lets the keyboard reach the chart behind it (`data-floating`) unless the focus is inside, and `ChartDialogs`
  closes it when its indicator or drawing is gone or a page covers the chart. On a phone it is a bottom sheet like every dialog.
  What it changes on a pane is undone by that pane's id, not by the active one: the user can click another chart while it is open.
* Intervals: `src/shell/intervalGroups.ts` has the list, the names (`1D`, `1W`, `1M`) and the reading of what is typed (`readInterval`);
  `IntervalMenu` and the phone's `IntervalSheet` draw it. The dot is green only while that interval streams (`intervalLive` in `App.tsx`).
  Ticks and ranges are left out of the menu: they need every single trade of the past, and only those since the chart opened are known.
* `?` or `Ctrl+/` lists the shortcuts: `shortcutOf` and `SHORTCUTS` in `QuickDialogs.tsx` hold the same keys, change both.
* Shell: charts hide the Lightweight Charts logo (`attributionLogo: false`); the licence's attribution and link sit in
  the Data menu's About line instead, so keep them there. Canvas text names the fonts (`"IBM Plex Sans"`, `"IBM Plex
  Mono"`) and the service worker precaches the `woff2` files, so offline reloads keep the type.
