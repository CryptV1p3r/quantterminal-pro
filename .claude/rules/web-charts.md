---
paths:
  - "apps/web/src/{chart,drawings,indicators,workspace,alerts,trade,sessions,replay,tester,live,scripts,shell}/**"
  - "apps/web/src/App.tsx"
---

# Charts, drawings, alerts on the chart, replay and tester

Paths that start with `src/` or `e2e/` are in `apps/web`.

* The Strategy Tester worker is an ES module worker (`worker.format: 'es'`); Pyodide is
  excluded from dependency optimisation and its runtime files are served/emitted by the
  `pyodideAssets` plugin in `vite.config.ts`, so Python strategies compile offline.
* The code of a strategy runs in neither the page nor that worker, but in a frame without an origin and without a network
  (`src/tester/sandbox.ts`), which answers with JSON. `guest.ts` is what runs there: it is read as text (`?raw`), so it may import
  `./builder.ts` only, and tests run it through `testing.ts`. Chrome starts no module worker from a blob in such a frame, a classic
  one with `import(blob:)` works. `SHELL` is named by its hash in the desktop app's policy too: a test fails when they differ.
* Sucrase drops imports whose bindings are unused; strategy sources must use what they import.
* LWC markers must be in time order; `ChartPane` snaps each marker to the bar containing it and
  drops those outside the bars (calendar events, fills, tester trades share this path).
* Lightweight Charts joins a line series across whitespace points; session VWAP and bands use
  `breakAtGaps` (a transparent segment after each run) so sessions do not connect.
* Charts: the countdown to the bar's close is a second label right under the price label, as wide as it (`scaleLabels.ts`); in
  the price's own label it hid the price. `offsetAfterResize` keeps the space right of the last bar in proportion when a pane
  changes its width; without it a small pane showed two candles.
* Charts: an indicator on a chart is an `IndicatorInstance` (key, catalog id, changed inputs, changed styles, hidden), so
  one can be added twice. Only changes are stored, and everything read from storage or a shared document goes through
  `readInstance`, `readWorkspace`, `readStyle`/`readProps`, which drop what they do not know.
* Charts: price-driven types (Renko, line break, range bars, Kagi, point and figure) are bars like any other, made by
  `shownBars`; indicators, drawings and the legend work on what is on screen. Their times are the source bar's, spread
  over its span, because Lightweight Charts needs strictly rising times in whole seconds. A brick size typed for one
  market can be tiny for the next: `stepOf` raises it before a series is cut into tens of thousands of bricks (that froze
  the page), and a pane that changes instrument goes back to the automatic size.
* Charts: Lightweight Charts raises no event for `setCrosshairPosition` or `clearCrosshairPosition`, so a pane that follows
  another calls `hoverBar` itself. A pane reports that the pointer left only after the next pane has it: `SyncHub` listens to
  the pane that leads and drops the others' reports.
* Charts: the legend of a small pane (grids of nine or sixteen) shows the market and its change only; everything else in it
  carries the `roomy:` variant (`src/index.css`, a container query on the pane).
* Chart settings (`src/chart/settings.ts`, `ChartSettingsDialog.tsx`): one object for the whole workspace. A new one needs a
  default, a line in `readChartSettings` and a control; `settings.test.ts` fails when a key is not read back. A template is a
  *look* (`lookOf`): everything but the keys of trading and alerts, so choosing one never hides an order. Templates are the
  `templates` map of the workspace document (`KeptList`); `templateOf` compares looks key by key, since the order of
  keys changes on the way through storage. Volumes and "messages stay" belong to the device (`src/alerts/notices.ts`, `qt.notices`), not to the workspace.
  So does the user's own fill sound (`src/alerts/fillSound.ts`, IndexedDB): never sent anywhere, and never commit a sound without a licence for it.
* Chart colours on a light background: `neutralsOn(background)` gives the greys, `inksOf(settings)` turns the lines and texts
  nobody has changed dark, and `ChartPane` sets `data-light`, which swaps the tokens under it (`[data-light]` in `index.css`,
  tested equal to `LIGHT` in `palette.ts`). Text over the chart must use tokens or `neutralsOn`, never `PALETTE.ink`.
* Charts: `logicalToCoordinate` answers 0 for an index that is not whole. A line between two bars (`dayBreaks.ts`) is the middle of
  the coordinates of both.
* Months, quarters and years (`1M`, `3M`, `6M`, `12M`) have no fixed length: `bucketStart` in `resample.ts` counts calendar months, and
  `barEnd`/`spanOf` (`src/workspace/barSpan.ts`) say when a bar ends. Never compute a bar's end as `ts_open` plus a timeframe in ms.
* Drawings: `placeDrawing` turns a drawing into shapes; the painter and `hitTest` use the same shapes. A new tool needs a
  kind, label, point count and rail icon plus a case in `Builder.build`; `shapes.test.ts` draws and clicks every kind.
* Drawings: a style or option the user picks for one kind becomes the default of the next one of that kind
  (`defaults.ts`, `qt.drawing.defaults`). Drawings live in the offline workspace document, never in a saved layout.
* Charts: `autoscaleInfoProvider: () => null` keeps far levels (pivot points) from squashing the candles, and
  `chart.priceScale('right', pane)` options merge into the chart's defaults, so `IndicatorLayer.rebuild` sets them for
  every pane again.
* Price alerts (`qt.price-alerts`) work while the page is open, with no server; the panel says so and offers smart alerts
  (OMS) for the rest. They compare looks at the market, so a wick between two looks counts and one already seen does not.
  A channel has two lines on the chart and a move in percent has its targets as lines: `levelsOf` names them. A line id is the
  alert's id and a part after `/` (`/2` the other edge, `/c1` the second condition, `/d0` a drawing followed), and
  `alertIdOf` gives the alert back. A move that fires again is measured from there.
* Price alerts are looked at in one of two ways (`needsBars`, `src/alerts/useAlertWatch.ts`). The price against numbers or a
  drawing: with every tick, and levels that moved since the last look carry the price along (`carried`), so dragging a
  line over the market never fires. Indicators, several conditions and "when the bar has closed": bar by bar in
  `onBars.ts`, on the alert's own interval, which `App.tsx` streams (`alertSeries`) and loads (`wantedSeries`). `null`
  values (bars or a script run missing) mean wait, never "false": the look must not move on.
* Alerts hold an indicator's id and inputs, not its place on a chart, and a drawing's id and line (`src/drawings/levels.ts`,
  whose test proves that every level lies on a shape the painter draws). A new drawing kind with lines needs a case in
  `linesOfDrawing` and `levelAt`; an indicator needs nothing (`options.test.ts` runs the whole catalog).
* Orders on the chart: `src/trade/orders.ts` has the rules (pure, tested), `useOrders` the one list and its polling, and
  `OrderLayer` the lines and tags, placed on every paint outside React. While a line is dragged or its request is under way the
  tag shows the asked price (`data-busy`), then what the OMS answered. Chart symbols become execution symbols in
  `executionSymbol` (`BTCUSDT@binance` → `BTC-USDT`, `BTC@hyperliquid` → `BTC-PERP`). Orders on a venue that is not simulated ask first.
* Sell and Buy on the chart (`src/shell/QuickOrder.tsx`, `data-state`): `instant` (signed in, a simulated venue) sends a market bracket
  with one press, with a stop 0.5 % and a target 1 % away (from the OMS's own price when the chart is not live); `ticket` (a real venue,
  lit too) and `off` (signed out, unlit) open the order ticket. The quantity is kept per market on the device
  (`src/trade/quantity.ts`). A press leaves no focus behind, or the space bar would trade again. `--color-buy` is for the Buy button only.
* Chart to backtest: the files of an imported run may come from anyone. `src/agent/runFiles.ts` checks their shape before anything
  is drawn, and a certified run shows the figures of the signed report, never those of `pipeline.json` or `equity.csv`, which no
  certificate covers. Only this browser's own key is shown as known (`signer`).
* Strategy Tester: `src/tester/report.ts` works out everything the report shows from the backtest and the bars it ran on
  (`Ran`), so a chart that has moved on cannot mix two series; trade marks are tied to the pane and its series key for the
  same reason. The equity chart is Lightweight Charts, never one SVG point per bar.
  Yearly growth and Calmar show only for runs of 30 days and more (`coversYearly`): a good afternoon grows to 10^17 % a year.
* Replay: opening the panel lets the next click on the chart pick the start (`useReplay().picking`, `onReplayPick` on
  `ChartPane`); the clicked bar stays as the last one shown. A drag still scrolls, so a click is a press without a move.
  E2E specs that click a chart with the replay panel open must press Escape or start the replay first.
* Charts: a tick redraws indicator and compare lines through `drawLine` (`changedFrom` in
  `src/indicators/series.ts`), which updates the newest points and calls `setData` only when an
  earlier value moved. `setData` on six lines of 50,000 bars blocks the page for about 375 ms.
