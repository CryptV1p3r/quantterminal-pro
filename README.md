# QuantTerminal Pro

Open-source, local-first, offline-capable, execution-native quantitative trading workstation and
research operating system. See [`docs/SPEC.md`](docs/SPEC.md) for the product spec and
[`CLAUDE.md`](CLAUDE.md) for architecture, conventions and what is still open.

## Monorepo

| Path | Language | Purpose |
| --- | --- | --- |
| `crates/quant-core` | Rust → native + WASM | Primitives, validation, Arrow/Parquet, indicators and candlestick patterns, indicators written in the Pine language, backtests, the six validation checks, seasonals, order flow, sessions, screener, chart-to-backtest pipeline, alert compiler, portfolio risk |
| `crates/quant-py`, `crates/quant-node` | Rust | PyO3 and napi-rs bindings of the core |
| `packages/sdk-python` | Python | `quantterminal`: models, DuckDB/Parquet data lake, quant API, strategy builder, market data loaders, chart-to-backtest runs with signed certificates, risk, MCP server |
| `packages/sdk-ts` | TypeScript | `@quantterminal/sdk`: types, decoders, validators, DuckDB lake, market tables, certificate verification |
| `packages/quant-wasm`, `packages/quant-node` | TypeScript | The core for browsers and Node |
| `apps/web` | React 19 / Vite | Workstation: 1–16 synchronized charts, drawings, replay, Strategy Tester with the six checks, heatmaps, seasonals, fundamentals, macro calendar, order flow, sessions, screener, chart-to-backtest, smart alerts, risk cockpit |
| `services/oms-engine` | Python | `quantterminal_oms`: server-side OCO/OTO bracket OMS, venue adapters, paper engine, screener and smart alerts with Alert → Bracket hooks, Web Push, MCP server |
| `services/oms-engine/daemon` | TypeScript | dYdX v4 execution daemon with permissioned trading keys |
| `schemas/` | SQL / JSON | Canonical DuckDB DDL and cross-language conformance fixtures |

## Quick start

Requirements: Rust (pinned by `rust-toolchain.toml`, with the `wasm32-unknown-unknown` target),
`wasm-bindgen-cli` at the version in `Cargo.lock`, [uv](https://docs.astral.sh/uv/), Node 22
with pnpm 10, and Google Chrome for the E2E tests.

```bash
bash scripts/start.sh
```

One command starts everything on `127.0.0.1` and stops it all on Ctrl-C:

| Service | Address | What |
| --- | --- | --- |
| Web workstation | http://127.0.0.1:4173 | Production build with the service worker: installable, works offline |
| OMS | http://127.0.0.1:8710 | Paper trading, brackets, alerts, multiplayer rooms, social ledger, marketplace, copy trading |
| Research MCP server | http://127.0.0.1:8711/mcp | Lake, patterns, chart-to-backtest, six checks, alerts, risk |
| OMS MCP server | http://127.0.0.1:8712/mcp | Brackets, positions, previews, smart alerts (paper venues only) |

The first run creates `~/.quantterminal` (mode 700; set `QT_HOME` to move it) with a paper-only
`oms.toml`, the administrator token in `oms.token` and the token of the MCP servers in `mcp.token`
(both mode 600), the OMS databases, an empty server lake and the logs. Paper orders fill at the live
prices of Binance spot (`BTCUSDT`, `BTC-USDT`) and Hyperliquid (`BTC-PERP`), and positions are still
there after a restart; `live = false` under `[venues.paper]` turns the prices off. Paste the token
into a panel's token field to sign in: it stays in page memory, never in storage or a URL. Create
more users (for multiplayer rooms and the social feed) as the administrator:

```bash
curl -K <(printf 'header = "Authorization: Bearer %s"\n' "$(cat ~/.quantterminal/oms.token)") \
  -H 'Content-Type: application/json' -d '{"name": "alice", "accounts": ["alice-paper"]}' \
  http://127.0.0.1:8710/v1/users          # answers with alice's own token, once
```

The MCP servers answer only callers with the token in `mcp.token`. Claude Code reads it through the
`mcp-headers` script beside it:

```bash
claude mcp add-json quantterminal "{\"type\":\"http\",\"url\":\"http://127.0.0.1:8711/mcp\",\"headersHelper\":\"$HOME/.quantterminal/mcp-headers\"}"
```

Options: `--dev` (Vite dev server on :5173 with hot reload, no service worker), `--no-mcp`,
`--self-test` (start, check every endpoint, stop). Ports: `QT_OMS_PORT`, `QT_WEB_PORT`,
`QT_MCP_PORT`, `QT_OMS_MCP_PORT`. A port that another program already holds stops the launcher.
Add live venues by editing `oms.toml`
([`services/oms-engine/oms.example.toml`](services/oms-engine/oms.example.toml)); keys come
from environment variables or mode-600 files only. The dYdX daemon starts too when
`QT_DAEMON_TOKEN_FILE` is set.

Desktop app: see [`apps/desktop`](apps/desktop/README.md) (Tauri v2, embeds the web build).
Phones and small tablets get a layout of their own, see [On your phone](#on-your-phone).

Run every verification gate (Rust, WASM, Python, TypeScript, Playwright, the desktop smoke test
and the launcher self-test):

```bash
uv sync && pnpm install
bash scripts/verify.sh
```

### Your keys stay yours

The app reads exchange keys from environment variables or from private files in `~/.quantterminal`, never from the code.
Git ignores key, token and account files, and `scripts/check_secrets.py`, the first of the gates above, fails when a file
holds something that looks like a key, a token, a password or a wallet recovery phrase. It says where, never what.
`uv run --no-project scripts/check_secrets.py --history` looks through every past version too. A real key that was pushed
once is known to others: cancel it at the exchange, then make a new one.

## Charting

* 133 indicators from the Rust core plus a volume profile of the bars on screen. Add the same one twice, change its
  inputs, colours and line, hide it, move its pane: hover its name on the chart for the buttons.
* 18 chart types, among them Renko, line break, range bars, Kagi and point and figure with your own brick size; price
  scales that are logarithmic, in percent, indexed to 100 or upside down.
* 42 drawing tools with styles, templates per tool, lock, hide, copy and paste, on every chart of the same symbol.
* Right-click a chart, its price scale, an indicator or a drawing for what can be done there. The object list on the
  right rail shows everything on the chart and the values under the crosshair.
* **Chart settings** (right-click a chart) decide how every chart looks: separate colors for bodies, borders and wicks,
  coloring by the close before, the grid, the crosshair, a plain or gradient background, the text on the scales, the
  market's name, its change in percent and the bid and ask beside the price, lines between days, the date format and
  AM/PM. **Template** at the bottom keeps a look under a name and switches between the ones you kept.
  Drag this window, or the settings of an indicator or a drawing, by its title to see the chart behind it: every change
  shows at once, and the chart can be moved and zoomed while the window is open.
* **Intervals:** the arrow beside the intervals opens the menu, from one second to twelve months. A green dot means that the
  interval is live, a grey one that it is not. Type an interval to find or add it (`7m`, `2h`), click a star to keep it on the
  toolbar, and press the pencil to remove the ones you added.
* The workspace comes back as you left it. `Ctrl+S` saves it as a named layout.
* `Alt+A` sets an alert at the pointer: a level, a price channel, or a move in percent, once or every time, for as long
  as you say, with a sound. The bell of a selected drawing sets one on its line or area, and the alert follows when you
  move the drawing. Right-click an indicator, your own ones included, to be told when it reaches a level or another line.
  **Add a condition** joins up to five that have to hold on the same bar, such as the RSI below 30 while the price is
  above its EMA. These alerts work while the page is open; smart alerts on the OMS work without it. The volume, and
  whether messages stay until you close them, are in the chart settings under **Alerts**.
* **Orders on the chart:** connect the OMS and your paper orders and positions are lines on every chart of their market.
  Right-click a price to buy or sell there. Drag the entry, the stop or a target to change the order (the stop and targets
  come along with the entry), press `Esc` to let go, or close it with the X on its label. The label of a target or stop
  says what you would win or lose there. The two arrows on the label of a position turn it around: it is closed at the
  market and the same size opened the other way, with the stop and the targets at the same distances. An arrow marks
  every fill, with a sound. The chart settings under **Trading** hide any of it, show profit in money, percent or both, and
  take a sound file of your own for fills, which stays in your browser.
* **Sell and Buy** at the top left of the chart light up red and blue once the OMS is connected. One press places a paper
  trade at the market in the quantity between them, with a stop 0.5 % and a target 1 % away that you can drag. A buy and a
  sell on the same market are two positions side by side. On a real account the buttons open the order ticket first.
* The **economic calendar** fills itself: open it and this week's releases are there, with forecast and previous figures,
  a countdown to the next one, and the actual figure soon after its office publishes it. Move through the weeks, filter by
  country, kind and importance, click an event to see what it measures and its last figures, or press **Show on charts**
  to mark the releases on your charts. It needs no key and no file, only the app's own server (`scripts/start.sh`); the
  desktop app has none and still takes a file.
* **Replay** plays the past back: click the bar to start after, or take a date, the first bar or a random one. `Shift`
  with the arrow keys plays, pauses and steps, and paper orders fill on the replayed prices.
* The **Strategy Tester** reports the account beside buying and holding, drawdowns, results by month, quarter, year and
  side, and every trade: click one to see it on the chart, or save the list as CSV. Set the starting capital and costs.
  The code of a strategy runs in a sandbox without a network and without access to your data.
* Type a letter to search a symbol, a digit for an interval, `/` for indicators and `?` for every shortcut.
* Every symbol you open gets a tab, and so does every tool page. `+` opens the **New tab** page: your saved layouts
  (star the ones to keep first), a new layout, a symbol, or a tool such as the heatmaps, the screener, the calendar or
  the risk cockpit. **Show beside the chart** moves a tool from its page to the side panel.

## On your phone

A phone shows one chart over the whole screen, with two bars at the bottom:

* **Left bar:** tap the symbol to search another one, swipe along it for the next one of the watchlist, tap the interval
  for date ranges and intervals. Hold an interval to make it a favorite.
* **Right bar:** the pencil has the 42 drawing tools, the arrows open the trade page, the dots open every other tool:
  layouts, indicators, compare, alerts, replay, the tester, the heatmaps and the rest.
* **On the chart:** one finger moves it, two fingers stretch it. Hold for the cross hair and the plus that sets an alert at
  a price, or hold a drawing for its menu. Tap an indicator's name for its buttons.
* **Orders:** drag the label of an entry, stop or target with a finger to move it, and tap its X to close it.
* **Drawing:** drag anywhere to aim, so the finger never hides the point, then tap to place it. The small bar with your
  favorite tools can be moved, and switched off in the drawing sheet.
* The **X** closes the chart and leads to the watchlist, with the heatmaps and the alerts one tap away. The phone's back
  button closes whatever is on top.

To try it on the computer, make the browser window narrow or add `?mobile=1` to the address.

The app answers only the computer it runs on (127.0.0.1), so an Android phone reaches it through its USB cable:

1. Turn on USB debugging on the phone and plug it in.
2. Open `chrome://inspect/#devices` in Chrome on the computer and choose **Port forwarding**.
3. Check **Enable port forwarding**, and add port `4173` with the address `localhost:4173`. Add `8710` with `localhost:8710`
   too if you want to send paper orders from the phone.
4. Open `http://localhost:4173` in Chrome on the phone and install it from the browser menu.

Once installed it opens without the computer too, with the bars saved on the phone and live crypto prices.

## Your own indicators

Open the **Indicator editor** on the right rail (or from **New tab**, as a page of its own). Write an indicator, paste one, open
a `.pine` file, or start from one of five examples. It reads the Pine language, versions 4, 5 and 6, in an engine of our own
that is part of the app: scripts run on your bars, on your device, also offline, and never reach the network or your files.

* The editor suggests names and arguments, explains a function under the pointer, and underlines mistakes as you type, with
  the line and what to do about it. `Ctrl+S` saves the script and draws it. What you typed but did not save is kept.
* On the chart a script is an indicator like any other: hide, copy, move and remove it, open its code with the `<>` button.
  Its settings have the inputs the script asks for, the look of what it draws, and an alert for each of its conditions,
  when the bar closes or at once. These alerts work while the chart is on screen.
* It can draw lines, bands, fills, shapes, columns, candles, backgrounds, bar colors, levels, labels, boxes, polylines and
  tables, use its own functions, types, methods, arrays and maps, and read larger timeframes with `request.security`.
* A script runs on the newest 20,000 bars of its chart, and one that never ends is stopped.
* Not available yet, and said so where a script uses it: strategies (use the Strategy Tester), libraries of other authors,
  matrices, regular expressions, other symbols, and timeframes smaller than the chart's.

The same engine runs in Python (`quantterminal.script`), Node (`scriptRun` in `@quantterminal/quant-node`) and the browser
(`@quantterminal/quant-wasm`), with the same numbers. Scripts you copy from other people keep their authors' licenses.
Pine is a language by TradingView, which has no part in this project.

## Heatmaps

Open them from **New tab** or the right rail. They need no account and no API key:

* **Stocks**: S&P 500, Nasdaq 100, S&P 100 or the whole US market, by sector. Live prices come from tokenized shares on
  CoinGecko, which trade around the clock and can differ slightly from the exchange. Every other member shows its last
  session, close against close, from the daily file of the iShares fund that tracks the index.
* **Crypto**: the 500 largest coins, by market cap, fully diluted value or volume, with or without stablecoins and Bitcoin.
* **ETFs**: funds with a tokenized version, by asset class or issuer. Their tile is what was issued on chain, not the size
  of the fund.
* **Exchanges**: Binance spot pairs, and Hyperliquid perps by change, funding or open interest.
* **My symbols**: everything saved in the browser and on your watchlist, and snapshots kept in the lake.

Color them by the change over an hour, a day, a week, a month or a year. Scroll to zoom, drag to move, click a sector's name
to open it, click a tile for its card and double-click it for its chart. A click on the color scale shows only those tiles.
The table view sorts the same figures, and the camera saves the map as an image. CoinGecko answers a few requests a minute
without a key, so the figures refresh every five minutes; the last ones stay on this device and open at once, also offline.

The holdings files are fetched by the app's own server when you open a stock heatmap (iShares refuses other pages) and are
for your personal use: do not redistribute them. The desktop app has no such server: import a holdings file there, from the
heatmap's settings or with `quantterminal market LAKE sp500 --export sp500.parquet`.

## Live data

Crypto charts can run live with no account and no API key. Switch **Live** on in the top bar,
pick a venue (Binance spot or Hyperliquid perps), a symbol (★ adds it to the watchlist) and a
timeframe:

* The chart loads the last 1,000 bars from Binance's public market-data host
  (`data-api.binance.vision`) or Hyperliquid's `candleSnapshot`, saves them in the browser lake
  and pages further back as you scroll left.
* Every trade moves the forming candle, the crosshair price and the flashing `LIVE` price line
  (Binance `aggTrade` + `bookTicker` on `data-stream.binance.vision`, Hyperliquid `trades` +
  `bbo`); the venue's own klines/candles only settle bar boundaries. Closed bars and trades are
  saved to the lake, so charts, indicators and backtests keep working offline or with Live off.
* The badge shows `Live`, `Reconnecting` or `Offline` and the measured latency. Dropped
  connections, Binance `serverShutdown` notices and its 24-hour limit reconnect on their own
  and fill the gap from REST.
* **Order book** (the book icon on the right rail) shows the live market's book as it changes: on
  Binance every price level around the market (a REST snapshot of 5,000 levels a side kept in
  sequence with the `depth@100ms` stream), on Hyperliquid 20 levels a side. Pick the price per row
  at the top right; "In sync" means no update has been missed.
* With the order flow panel open, the same book and the live trades feed the footprint, CVD and
  DOM ladder, aggressor side from each trade.
* **Markets** lists every Binance spot pair and every Hyperliquid perp, including the
  builder-deployed dexes: `xyz:SP500` (Trade[XYZ]'s S&P 500 perp, licensed by S&P Dow Jones
  Indices) and `xyz:XYZ100` (its Nasdaq-100 perp) come up when you search `ES`, `NQ`, `S&P` or
  `Nasdaq`. They trade around the clock and follow the cash index, not the CME E-mini
  contracts: their price differs from ES and NQ by the futures basis, and outside US market
  hours it comes from the perp's own order book. Real CME prices are licensed and need an
  account with a data subscription; they are not part of the keyless feed.

Smart alerts on the OMS get the same bars as they close when `oms.toml` has a `[live]` table
(start.sh writes one; add it to an older `~/.quantterminal/oms.toml` yourself):

```toml
[live]
follow_alerts = true    # stream each enabled smart alert's series on binance or hyperliquid
# markets = ["binance:BTCUSDT:1m,5m", "hyperliquid:BTC:1m", "hyperliquid:xyz:SP500:1m"]
```

An alert created from a live chart (`BTCUSDT` on `binance`, `1m`) is then evaluated the moment
its bar closes, and an armed Alert → Bracket still goes to the paper venue unless
`[alerts] live_actions = true`. `GET /v1/live` shows the feed. From a shell:

```bash
uv run quantterminal live ~/.quantterminal/lake.duckdb --binance BTCUSDT:1m,5m --hyperliquid BTC:1m --hyperliquid xyz:SP500:5m
pnpm --filter @quantterminal/sdk live:smoke -- --venue both --seconds 70   # real-network check
```

## Claude Code

`.mcp.json` registers two MCP servers: `quantterminal` (the lake, pattern detector, strategy
compiler, backtester, six checks, alerts and risk; set `QT_LAKE` to a lake file) and
`quantterminal-oms` (brackets, positions and smart alerts on a running OMS at `QT_OMS_URL`, with
its token in `QT_OMS_TOKEN` or a mode-600 file named by `QT_OMS_TOKEN_FILE`; paper venues only
unless started with `--allow-live`). `/chart-to-backtest fetch BTC 1h data -> find bullish
engulfing -> build a strategy with $1,000 capital -> backtest` runs the whole pipeline and
leaves a verifiable run directory.
