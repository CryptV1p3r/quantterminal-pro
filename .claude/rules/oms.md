---
paths:
  - "services/oms-engine/**"
  - "scripts/start.sh"
  - "apps/web/src/{oms,trade}/**"
---

# Order management (OMS)

* OMS: `dydx-v4-client` (Python) cannot be installed on Python 3.13 (pins coincurve 20 and
  httpx<0.28), hence the TypeScript daemon. Load `@dydxprotocol/v4-client-js` through its CJS
  build (`createRequire`); its ESM build breaks in Node. Its `placeOrder` swallows errors and its
  REST client has no timeouts, so the daemon composes and broadcasts messages itself.
* OMS: the daemon runs `.ts` directly on Node 22 type stripping, so its `src/` must be erasable
  syntax (no enums, no parameter properties).
* OMS: `websockets` ≥ 15 honours proxy variables; pass `proxy=None` for loopback connections and
  pin adapter loggers at INFO (handshake headers carrying tokens are logged at DEBUG).
* OMS: CCXT sends Binance USD-M stops to the algo-order service (`clientAlgoId`; cancel and fetch
  need `{"trigger": True}`); Binance amends limit orders only, hence `amend_stops`.
* OMS: Starlette's `TestClient` wants httpx 2; API stream tests run a real uvicorn server.
* OMS: a fill can arrive after its order's cancel, even after the bracket ended. The engine
  re-applies fills of ended brackets for `LATE_FILL_MS` (15 min) and looks a cancelled entry or
  target up once more after `confirm_s` (5 s); a late entry fill reopens the bracket so its stop
  goes back on. Never drop an event because its bracket is closed.
* OMS: refused closing orders (stop, flatten) are retried with doubling waits (1 s to 60 s,
  `RetryDue`) until the venue takes them, with one alert; only take-profits are given up after
  `MAX_REJECTIONS`. A position is never left without an order trying to protect or close it.
* OMS: spot venues take a buy's fee in the coin bought (Binance unless BNB pays), so the account
  holds less than it filled. `OrderFilled.base_fee` carries that part, `position` subtracts it and
  exit quantities round down to the lot; what is left below the smallest order is dust.
* OMS: the Hyperliquid SDK's websocket never reconnects, so the adapter runs its own
  (`venues/hyperliquid_stream.py`: backoff, resubscribe, ping, silence watchdog) and opens the
  SDK's `Info` with `skip_ws=True`.
* OMS: a venue can push an order's fill before the answer to its placement. Adapters hold fills
  they cannot attribute in `EarlyFills` and claim them once the order id is known.
* Smart alerts fire only on bars newer than the last evaluated one (the first evaluation looks
  at the latest bar only); an armed bracket's id is `alert-<alert>-<bar time>` and the fire
  commits as `pending` before the send, so a bar never sends twice and a crash never re-sends
  late. Live venues need `[alerts] live_actions = true`.
* R multiples on the ledger use the bracket's `realized_pnl`, which is already net of fees.
* A browser's WebSocket carries the token as the subprotocol `qt.bearer.<base64url>` beside `qt.v1` (`src/oms/socket.ts`,
  `auth.py`), never in the address, which servers and proxies log. `?token=` still works for programs, and the log masks it.
* The text a wallet signs for a Hyperliquid track record is checked by the web app word for word (`src/marketplace/challenge.ts`):
  change it in `challenge_message` and there together.
* The OMS `/health` route needs the bearer token like every other route (start.sh and the E2E
  helpers send it); curl reads the header from a `-K <(…)` config so a token never appears on a
  command line.
* A buy and a sell on one market are two positions, each with its own stop and target (decided on 2026-12-24): a Sell never closes
  or shrinks a Buy. The paper venue keys positions by account, symbol and side (`position_id` ends in `:long` or `:short`), and sorts a
  state file from before that by its fills. Risk adds both sides up, and leaves out a market where they come to nothing.
* OMS: `POST /v1/brackets/{id}/reverse` (`reverse.py`) flattens first and opens the other way only once the old bracket has ended; 409
  means it is still closing and nothing else was sent. `position` of a bracket is its size and never negative: the side is
  `order.side`. `GET /v1/accounts/{id}/fills` reads the fills the arrows and the fill sound come from; the page asks for them
  again from 15 minutes back, because a venue may report one late, and rings only for ids it has not seen.
* OMS: a paper venue with `live = true` (what `start.sh --paper-live` gives) fills at live Binance and Hyperliquid prices;
  it connects only for markets with an order or a position. Without it nothing fills until someone posts a book. Its state
  file is `<database directory>/<venue>.state.json` unless `state` says otherwise.
* OMS: a waiting entry moves through `EntryMoveRequested` in the state machine; the OMS refuses a trigger
  the market has passed already, and the chart also a limit that would trade at once (`moveProblem`). `shift_exits` keeps the
  distance of stop and targets.
* OMS: work that a user can start and that takes long (audits, module runs, the six checks) goes through `Workers.run` (`workers.py`),
  never `asyncio.to_thread`: the default threads also carry Hyperliquid's order calls, alert scans and live bar writes. A new use names
  the user (`owner_of(who)`) and gives the sandbox a `fuel_total`.
* OMS: reading and converting the input of such work belongs in the job too: `graduate` takes a function that returns the bars, so a
  request for 100,000 of them does not hold up the event loop. `BodyLimit` (`auth.py`) refuses a body above 32 MiB before it is parsed.
* `start.sh` never sends a token to find out whether a service is up: whatever holds the port would get it. It checks that the ports are
  free and then waits for the line the service itself writes when it listens (`wait_for`); a new service needs its pattern there.
* OMS: Python's `json` reads `Infinity` and `NaN`, and SQLite stores infinite numbers, so request and settings models set
  `allow_inf_nan=False`. A stored bracket that no longer decodes is logged, counted in `/health` (`unreadable_brackets`) and left out;
  it does not stop the start.
* OMS: on Hyperliquid a fill or status belongs to a bracket only by an order id that an authenticated answer (place, modify, lookup) gave.
  The client id in a stream message only decides whether the message is held until that answer arrives.
* Copy router: whether the follower still holds the account is read again at every copy, and until the leader's entry fills its price
  is only what the leader wrote down, so the market's own price counts too for the size of a copy and for its slippage.
* Copy router: the entry price of a stop-limit is its trigger. The worst price it can fill at is `policy.entry_limit_price`.
* Ledger: `draft` screens a call on a thread (it may read the lake) and `record` publishes it on the event loop, where the bracket
  cannot change in between. A new way to move an order of a published call goes through the engine's guard (`_keep_published_call`).
* OMS MCP server: an id goes into an address only through `_segment`; httpx resolves `..` in a path before it sends it.
* Paper venue: `Venue` code runs inside the price feed, which serves every account, so an error with one order must not leave it.
  `_too_large` keeps values finite, `_emit` and `PaperFeed._deliver` go on with the next event or market, `_run` connects again.
* Paper venue: an ended order is forgotten an hour after its end or, if it ended before a restart, an hour after that start. The engine
  has asked about it by then; forgetting it by its own time would lose a fill that the engine had not stored before a long stop.
* OMS: compare the symbol of an order with that of bars or of a validation by `same_market` (`markets.py`), never as text: the lake says
  `BTCUSDT`, an order `BTC-USDT`, `BTC-USD` or `BTC-PERP`.
* Copy router and paper record: which brackets are the module's own comes from `judge` (`signals.py`), by the module's signals on closed bars.
  It needs current bars of the audit series in the server's lake (`[live]`, or `quantterminal live`). A copy waits up to 15 s for the bar that
  has just closed, then is recorded as skipped. Tests send the leader's orders at `Market.next_signal()`, or take the `unchecked` fixture
  where the signal is not what they test.
* Track records: `metrics` and `net_pnl` are `null` where the source gives balances only, so read `flows_adjusted` before you show or compare them.
* OMS: a limit per user is counted by `Rate` (`limits.py`) or by a count before the write, never applies to the administrator, and its message
  names the number. The list is in the README of the OMS under "API": a new one goes there too.
* OMS: `KnownCaller` (`auth.py`) answers 401 before the body is read, so a route's own check of the token is never the first one. A request
  reaches a venue only for an account that `Venue.holds` accepts; a new adapter says which ones it trades.
* OMS: what a venue wrote (a refusal, an account, a size) stays out of what other users read: calls go through `public_reason` and `_EXECUTION`
  (`ledger.py`). The ledger is signed and append-only, so a field that gets into an entry can never be taken out again.
* Ledger: an author has one record of simulated calls and one of live ones (`simulated`); never mix them in a score.
* OMS: httpx logs every address it asks. A request to a secret address (webhook, push endpoint) runs inside `_hidden_address()` (`notify.py`).
* dYdX daemon: an account has one spelling, `dydx1…/<n>` without leading zeros, and a market its dYdX name; prices and positions are matched by them.
  A market order stays inside a band around the oracle price: outside it an entry is refused, and an exit is unavailable, so the engine retries.
* dYdX daemon: the key store file is shared with the `keys` commands, so a change goes through its lock file and reads the file again first.
* Packages: `overrides` in `pnpm-workspace.yaml` replace old versions that the dYdX client pins. Before you change one, sign the same
  transaction with both versions and compare the bytes: a test against the fake chain does not notice a wrong encoding.
