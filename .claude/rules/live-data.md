---
paths:
  - "apps/web/src/{live,orderflow}/**"
  - "packages/sdk-ts/src/live/**"
  - "packages/sdk-ts/scripts/live-smoke.ts"
  - "packages/sdk-python/src/quantterminal/live.py"
  - "services/oms-engine/src/quantterminal_oms/{livefeed,paperfeed,lakelock}.py"
  - "fixtures/live/**"
  - "scripts/reference/live_fixtures.py"
---

# Live market data and the order book

Paths that start with `src/` or `e2e/` are in `apps/web`.

* Live: browsers never expose WebSocket ping frames (the browser answers Binance's pings
  itself), so the browser transport checks liveness with a `LIST_SUBSCRIPTIONS` probe. Node's
  `ws` runs with `autoPong: false` and pongs explicitly. Control messages stay at 4/s, one slot
  under Binance's 5 incoming messages/s, so a pong always fits.
* Live: browsers drop `:443` from `wss://data-stream.binance.vision:443/stream?...`; the E2E
  matches the URL without it.
* Live: `bookTicker` and `depth20@100ms` carry no time; they are stamped receive time + server
  clock offset (`depthUpdate` has its own). The hub waits for the first clock sync (at most 5 s) before it connects or
  backfills: rows stamped with offset 0 once froze `BookState`'s non-decreasing time hours
  ahead, and `LiveTape` trimmed every trade.
* Live: Hyperliquid candles carry no quote volume (estimated as volume × typical price) and the
  last push before a roll can miss trades. The browser layers trades on the candle and
  confirms the closed bucket from `candleSnapshot` 1.5 s after the roll; the Python feed
  confirms the same way and falls back to the last push. `l2Book` with `fast: true` is 5
  levels every 0.5 s (20 levels every 2–5 s without), so the book uses the `l2` channel instead:
  a 20-level snapshot, then a diff about every 0.5 s (`c` is base64 raw DEFLATE, read with
  `fflate`) whose removals are positions in the previous book. The hub falls back to the fast
  `l2Book` when a server answers `l2` with an error.
* Live book: `BookState` keeps two layers that never mix. The depth layer is the venue's sequenced
  messages only (Binance: `depth@100ms` diffs over `GET /api/v3/depth?limit=5000`, checked by
  update id; a missing id drops the book and takes a new snapshot, with a growing wait because each
  costs 250 of 6,000 weight a minute). The top layer is the newest `bookTicker` / `bbo`, laid over
  the depth while it is newer. Never write the top into the depth: the next diff would no longer fit
  the book the venue sent it for. `reach` says how far the book is known; `grouped()` leaves out a
  price step it knows only in part instead of showing too little size.
* Order book on screen (`src/orderflow/OrderBook.tsx`, `LiveLadder.tsx`): canvases that read
  `LiveBookView` in one `requestAnimationFrame` per change (`usePaint`), outside React. Footprints,
  icebergs, absorption and snapshots run in a worker (`src/orderflow/worker.ts` through `useFlow`,
  one run at a time, newest input wins). Recomputing them once a second on the main thread was the
  lag of the old ladder. Rewinding (`dom-rewind`) freezes the tape; `orderflow-follow` returns.
  The footprint settings (row ticks, imbalance, ratio, sides) are behind `orderflow-settings`.
* Live: the cloud container's proxy refuses the Binance hosts; Hyperliquid answers (REST and a
  WebSocket handshake, seen 2026-12-24). Unit tests run
  on `fixtures/live`, the E2E replays them through `page.routeWebSocket` and `page.route`, the
  Python tests through local websockets/HTTP servers, and `live:smoke` is the real-network
  check on a machine with internet access (it honours `HTTPS_PROXY` through `nodeFetch` and
  https-proxy-agent, since Node's fetch ignores it).
* Live: chart panes read live bars from `LiveSeriesStore` taps and apply `candles.update` on
  `requestAnimationFrame`; React snapshots the store at most once a second (closed bars and
  REST pages on the next frame), so a fast market never re-renders the workspace per trade.
* Live: the OMS opens its lake only through `lakelock.reading` / `writing`. DuckDB refuses a
  read-only open while the same process holds a read-write connection, and the `[live]`
  feeder writes the alerts lake that alerts, graduation, the ledger and the marketplace read.
* Live: a live chart's series is `BTCUSDT` on `binance` (`BTC` on `hyperliquid`); smart alerts
  created from it watch that series, which is what the OMS feeder streams for
  `follow_alerts`. Execution symbols (`BTC-USDT` on `paper`) live in the bracket action.
* Live: the top bar's venue, symbol and timeframe pickers and the badge describe the active
  chart (`src/live/controls.ts`); the saved settings fill them only when that chart is not on a
  live venue. A badge that read the last venue picked showed a streaming Binance chart as
  "Reconnecting" for a Hyperliquid market nothing streamed. A chart with no stream reads
  "This chart is not a live market"; before the first connection (clock sync) it reads "Connecting".
* Live: `BinanceHistory.syncClock` keeps the fastest of `CLOCK_SAMPLES` `/api/v3/time` round trips (NTP style). One
  cold sample includes DNS/TCP/TLS before the server stamps its time and overstated trade ages by ~300 ms.
* Live: when the lake holds older bars of a live series, the first backfill (newest 1,000 bars) leaves a hole between
  them; `useLiveFeed` finds it with `newestHole` and fills it with `LiveHub.stitch` (paged REST, once per hole). This
  was the vertical jump on `BTC@hyperliquid 1m`. Hyperliquid serves only its newest ~5,000 candles per interval, so
  an older hole can stay; the chart then shows it as a gap rather than joining unrelated prices.
* Live: a backfill or gap fill that fails is owed (`Series.owed`) and retried with backoff from the
  oldest missing bar; HTTP 4xx other than 408 and 429 is final. The hub passes each trade on once
  per market (`RecentIds`): rotations overlap two sockets, and tapes would double their CVD.
* Live: streams changed while a socket is still opening are aligned in `onOpen`, never earlier (a
  Binance URL has its streams fixed); a socket that has not opened after `deadAfterMs` is replaced.
* Live: rows wait for the lake in `LiveSaver` (`apps/web/src/live/saver.ts`), which keeps what a
  failed write left and drops only rows the lake can never accept.
* Live: Hyperliquid builder-deployed (HIP-3) perps are named `dex:COIN` (`xyz:SP500`,
  case-sensitive, lower-case dex) in every subscription and `candleSnapshot`. The market list
  asks `perpDexs` for the dex names and `metaAndAssetCtxs` with `dex` for each (`[meta,
  ctxs]`, aligned); the parser refuses coins without the asked dex's prefix. Each dex settles
  in its `collateralToken`, a spot token priced through its USDC pair (`spotMetaAndAssetCtxs`).
  Python `LiveMarket.parse` reads the
  timeframes after the last colon only when they look like timeframes (`xyz:SP500:5m`). The
  web market-list cache key is `qt.live.markets.v2.<venue>` (v1 lists had no dexes).
* Live: real Hyperliquid answers differ from the documented examples, so check community SDK
  types or recorded responses before trusting a doc page. `allPerpMetas` returns each dex's meta
  only (no asset contexts), and `spotMetaAndAssetCtxs` returns more contexts than spot pairs
  (1,209 against 361 on 2026-12-19), not in universe order, each named by `coin`; the first list
  built from the docs failed on the spot contexts and would have failed on `allPerpMetas`. Spot
  contexts are matched by `coin`.
* Live: market lists sort across quotes by dollar volume, each quote priced through its USDT
  pair (`EURUSDT`, or `1 / USDTTRY`). Binance lists symbols outside `A-Z0-9` (a Chinese-named
  pair in 2025); the stream client rejects them, so the list leaves them out (and halted or
  spot-disabled pairs), and Hyperliquid coins outside `[a-z0-9]:` + `[A-Za-z0-9]`.
