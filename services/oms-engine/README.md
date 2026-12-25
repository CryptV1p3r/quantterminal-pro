# services/oms-engine: execution OMS (Phase 2, graduation lock Phase 3, screener alerts Phase 4, smart alerts Phase 5)

Disconnect-safe, server-side OCO/OTO bracket orders over a SQLite WAL state machine, with venue
adapters for paper trading, Hyperliquid, CCXT Pro exchanges, Interactive Brokers, Tradovate and
dYdX v4. Python package `quantterminal_oms` (FastAPI, asyncio) plus a TypeScript execution
daemon (`daemon/`) for venues whose SDK lives in TypeScript.

```
client ── HTTP / WebSocket ──▶ api.py ──▶ engine.py ──▶ machine.py (pure state machine)
                                             │   └────▶ store.py   (SQLite WAL, commit before send)
                                             ▼
          venues/: paper · hyperliquid · ccxt_venue · ibkr · tradovate · remote ──▶ daemon (dYdX)
```

## How a bracket stays safe

* **One state machine, persisted first.** Every event (fill, cancel, price, user request) is
  applied by `machine.step` and the new state plus the venue commands it implies are committed
  in one SQLite transaction *before* anything is sent. A crash between commit and send is
  recovered on restart by looking the orders up, never by blind re-sending.
* **Client ids are identity.** Each venue order is `<order_id>.<slot>.<version>` (or a
  deterministic venue-legal encoding of it), so timeouts are resolved with `lookup` by client id.
* **Reconciliation, not scripts.** After each event the machine computes the exit orders the
  position needs (targets for each take-profit leg, a stop covering what is open, or a market
  flatten) and converges the working orders to them: OCO, partial fills and moved stops all
  follow from that. Working exit quantity never exceeds the open position.
* **Audit loop.** Every 30 s all working orders are looked up, so events lost while a stream
  was down are recovered.
* **A position always has an order protecting or closing it.** When the venue refuses a stop or a
  closing order, the engine raises an alert and tries again, waiting 1 s, then 2 s, up to 60 s,
  until it is taken. A stop the venue cancelled after it triggered is replaced by a market close.
* **Late fills count.** A fill that arrives after its order was cancelled, up to 15 minutes after
  the bracket ended, is applied: the bracket reopens and manages what was bought. Cancelled
  entries and targets are looked up once more after 5 s for this reason.

Policies per bracket: multi-leg take-profit allocations, breakeven ratchet (after N targets or at
an R multiple, with offset), percentage and ATR trailing stops (ATR from the Rust indicator core
on live bars seeded from venue history), and synthetic (server-side) stops where the venue locks
balance or has no native stop.

## Venues

| Kind | Module | Keys | Notes |
| --- | --- | --- | --- |
| `paper` | `venues/paper.py` | none | Realistic fill engine: book walk, queue position, latency, maker/taker fees, stop triggers on trades, persisted state; `live = true` (or `--paper-live`) fills at live Binance and Hyperliquid prices without a key |
| `hyperliquid` | `venues/hyperliquid.py` | Agent key approved by the wallet's EIP-712 `ApproveAgent` signature; stored encrypted in the vault | Official Python SDK; gas/slippage preview from the L2 book |
| `ccxt` | `venues/ccxt_venue.py` | Trade-only API key from the environment | CCXT Pro websockets for orders, fills, trades and books; spot keeps stops server-side |
| `ibkr` | `venues/ibkr.py` | TWS / IB Gateway session | `ib_async`; `orderRef` carries the client id |
| `tradovate` | `venues/tradovate.py` | Credentials from the environment | REST + user-sync websocket; token renewal |
| `remote` | `venues/remote.py` | Bearer token of the daemon | The execution daemon; today dYdX v4 |

**Wallet keys.** Master wallet private keys are never stored, logged or configured. Hyperliquid
trades with an agent (session) key that the wallet approves with an EIP-712 signature; the vault
(`keys.py`, AES-GCM) refuses to store a key whose address is the master's. dYdX v4 has no
EIP-712 trading; its equivalent is a **permissioned trading key** (an authenticator the owner
adds from their wallet that allows only order placement and cancellation on one subaccount,
optionally on chosen markets). The daemon generates that key and keeps it encrypted; see
[`daemon/README.md`](daemon/README.md).

## Running

```sh
uv sync                                   # from the repo root
cp services/oms-engine/oms.example.toml ~/.quantterminal/oms.toml   # then edit
(umask 077; python3 -c 'import secrets; print(secrets.token_urlsafe(32))' > ~/.quantterminal/oms.token)
quantterminal-oms --config ~/.quantterminal/oms.toml --check   # validate, list venues
quantterminal-oms --config ~/.quantterminal/oms.toml           # serve on 127.0.0.1:8710
```

The configuration format is documented in `oms.example.toml` and at the top of
`src/quantterminal_oms/server.py` (a test keeps the two in step).
Secrets are never written in the file: a secret field `x` is given as `x_env` (an environment
variable) or `x_file` (a file only its owner can read). `server.token_file` (or `token_env`) holds
the bearer token that clients send as `Authorization: Bearer`; `scripts/start.sh` creates it.
Without a token the server starts only on a loopback address and treats every local program as the
administrator. It then answers only requests addressed to a loopback name, and web pages only from
the origins in `server.cors_origins`.

## Graduation lock (Phase 3)

A bracket may carry a `strategy_hash`: the SHA-256 of a canonical `StrategySpec` (the same hash
the Strategy Tester, `quantterminal.quant.strategy_hash` and the WASM/Node bindings compute). On
every non-simulated venue such a bracket is refused unless the latest graduation of that hash on
the bracket's market passed all six checks and is younger than `max_age_days`. A strategy that
trades several markets is validated on each; `BTCUSDT`, `BTC-USD` and `BTC-PERP` are one market
(`markets.py`), and bars sent without a `symbol` are refused. `POST /v1/strategies/graduations`
never trusts a client's report: the OMS reruns the backtest and the six checks itself in the Rust
core (PyO3), on its own lake, with the gate thresholds and fill costs of the `[graduation]` table
and an annualization derived from the bars. Only the administrator may send the bars with the
request instead. A run takes `max_bars` bars at most (100,000). Passing and failing runs are both
stored with their full report and a fingerprint of the bars (the newest 100 of each user).

| Validated by | Counts for |
| --- | --- |
| A user | That user's accounts |
| The administrator | Every account |
| The marketplace, for a module on its way to live | Every account |

The latest run that counts for an account decides. `DELETE /v1/strategies/graduations/{hash}`
(administrator) revokes a strategy for every account, as suspending a listing does, also when it
was never validated or its checks are still running: from then on only a passing run of the
administrator, or of the marketplace for a module, opens it again. Accounts listed in
`require_strategy_accounts` accept only graduated strategies. Users see the strategies they
submitted themselves, the administrator sees all.

Validations, marketplace audits and module runs have two threads of their own (`workers.py`), so
venue calls never wait behind them. A user has one such job at a time; a second one gets 429.

| Check | Gate |
| --- | --- |
| Walk-forward analysis | 6 rolling windows, in-sample = 4 × out-of-sample; WFE > 0.60 |
| PBO (CSCV) | 16 blocks; PBO < 0.25 |
| Deflated Sharpe | annualized `(SR − SR*)·√ppy > 1.0` and `p = 1 − DSR < 0.05` (skew, kurtosis, trials) |
| Cost stress | profitable at 1×, 2×, 3× costs (fees, spread widening) with 0 and 1 bar latency |
| Sensitivity surface | ±10 % and ±20 % parameter grid; no drop > 40 %, base Sharpe > 0 |
| Monte Carlo | 10,000 bootstrap + 10,000 reshuffled paths; ruin (50 % drawdown) ≤ 1 %, p99 drawdown ≤ 50 % |

**Copy trading.** Followers get only the orders that a listing's strategy signalled itself. The OMS
runs the module on its own closed bars of the audited market and timeframe (`signals.py`) and copies
the first order on the signal's side within the bar in which the module opens a position; the others
are recorded as skipped, with the reason. The paper record that a listing needs before it goes live
counts the same orders. Both need current bars of the audit series in the server's lake: name the
series in `markets` of the `[live]` table, or keep `quantterminal live` running on that lake.

**Accounts of a venue.** Each adapter of a real venue knows which accounts it trades
(`Venue.holds`): the one in its configuration, those with an agent key (Hyperliquid), or
`dydx1…/<subaccount>` (the daemon). An order or a preview for another account is refused before
anything is sent, and positions are asked only of the venues that trade the account.

**Browser access.** The web workstation calls the API from its own origin. List those origins
in `server.cors_origins` (exact `scheme://host[:port]`; `*` is refused); the bearer token is still
required, and the workstation keeps it in memory only.

## Screener alerts (Phase 4)

With an `[alerts]` table naming a lake, the OMS turns plain-English screens into continuous
background alerts. A client sends the English query and the compiler's timeframe options, never
SQL: the server compiles the text itself (the Rust core through PyO3) on every scan, opens the
lake read-only, and compares the matches with the previous scan. `trigger = "enter"` reports
symbols that entered the result (the first scan reports all of them), `"every"` each scan with
matches. A failing scan reports its error once and the next good scan a recovery. Events go to
`/v1/alerts/events`, to the WebSocket stream as `{"type": "alert"}`, and optionally to a webhook:
the URL comes from `webhook_url_env` / `webhook_url_file` (https, or http to a loopback host) and
is never logged or echoed; with `webhook_secret_*` each POST carries
`X-QuantTerminal-Signature: sha256=<HMAC of "<timestamp>.<body>">` and
`X-QuantTerminal-Timestamp`. Deliveries retry on network errors, 429 and 5xx.

## Smart alerts and Alert → Bracket (Phase 5)

A smart alert is an English rule on one series of the `[alerts]` lake: *"alert me if BTC
reclaims 68k with volume > 2x 20-bar average and funding is positive"*. The OMS compiles it
itself (the Rust alert compiler through PyO3) into a tree of `and` / `or` / `not` / `sequence`
nodes (`then … within N bars`), stores only the text, and evaluates the tree in three-valued
logic every `interval_s` on bars newer than the last one it saw (unknown, such as a missing
funding rate, never fires). `trigger = "edge"` fires when the rule turns true, `"every_bar"`
on each bar where it holds; `cooldown_s` spaces fires by bar time.

An alert may carry a bracket template (account, venue, symbol, side, quantity, market or limit
entry, stop as a percentage or ATR multiple, targets as R multiples, trailing, `max_fires`). It
is stored disarmed; arming is a separate call (one click in the workstation). When an armed
alert fires, the OMS prices the bracket from the firing bar's close and submits it to its own
engine with `order_id = alert-<alert>-<bar time>`, after committing the fire as `pending`, so a
bar can never send twice and a crash never re-sends late (a pending action whose bracket the
engine lacks is marked `abandoned`). Live venues need `[alerts] live_actions = true`; brackets
with a `strategy_hash` still pass the graduation lock.

Events go to `/v1/smart-alerts/events`, the WebSocket stream (`{"type": "smart_alert"}`), the
signed webhook above (`webhook = true`) and Web Push (`push = true`). Web Push follows RFC 8291
(aes128gcm payload encryption) and RFC 8292 (VAPID): create the key with
`quantterminal-oms --vapid-keygen ~/.quantterminal/vapid.pem` (mode 600) and name it in
`[alerts.push] vapid_key_file`; browsers subscribe through `/v1/push/subscriptions`.

## Accountability ledger

A published call shows its prices, the venue, the bracket's id, why it closed and its R. The
account, the size, P&L and fees stay with the author; entries written before December 2026 still
hold some of them, because an entry cannot be changed. Each author has two records, one of calls on
simulated venues and one of live calls (`simulated` in the leaderboard and in
`GET /v1/social/authors/{id}?simulated=true`). A call cancelled before any fill resolves at 0 R, on
a live venue 15 minutes after its bracket ended, when no late fill can come any more.

`GET /v1/social/verify` checks the chain on the server. The workstation checks it in the browser
too, compares the feed with the entries and remembers the last entry it verified, so a ledger that
lost entries does not pass.

## MCP server

`quantterminal-oms-mcp --url http://127.0.0.1:8710` exposes the OMS to Claude Code over its HTTP
API (registered in the repository's `.mcp.json`): brackets, positions, previews, graduation
status and smart alerts. It holds no venue keys, only the OMS token from `QT_OMS_TOKEN` or a
mode-600 file named by `QT_OMS_TOKEN_FILE`. Every tool that places, cancels or closes an order
refuses venues the OMS does not report as simulated unless the server runs with `--allow-live`.

Over stdio only the client that started the server can use it. With `--http PORT` it listens on
127.0.0.1 and answers only requests with a bearer token of its own, from `QT_MCP_TOKEN` or a
mode-600 file named by `QT_MCP_TOKEN_FILE`; it does not start without one, nor with the OMS token
in its place. `scripts/start.sh` makes the token and shows how to add the server to Claude Code.

## API

A request without a valid token gets 401 before its body is read. A request body has 32 MiB at
most; a larger one gets 413. What one user can hold or ask for is limited, and a request over a
limit says which one it is:

| What | Limit |
| --- | --- |
| Active brackets of an account | `server.max_active_brackets` (200); a bracket has at most 20 targets |
| Moves of an entry, stop or target | 120 a minute per user (429) |
| Open `/v1/stream` sockets | 20 per user (closed with 4429); one that falls 1,000 updates behind is closed with 4408 |
| Rooms | 100 per user; a document 8 MiB, all documents of a user 64 MiB, a comment 12,000 bytes |
| Offline workspace | 2,000 orders in the document, 50 placed per turn; an order and its result leave after 30 days |
| Listings | `marketplace.max_listings` (50) per creator; `limit` and `offset` page through the list |
| Copy subscriptions | 20 active per user, one per listing, account and venue |
| Track records | one verification at a time, 6 an hour per user and 60 an hour per provider; 200 records kept |
| Live paper prices | 500 markets per exchange connection (Binance up to four connections, Hyperliquid one) |

The limits per user do not apply to the administrator; the sizes of documents do.

| Method | Path | |
| --- | --- | --- |
| GET | `/health` | Venues, journal mode, active brackets, stored brackets that could not be read (`unreadable_brackets`) |
| POST | `/v1/brackets` | Submit a bracket (`BracketOrder` fields plus `policy`) |
| GET | `/v1/brackets` | List (`account_id`, `state`, `active`, `limit`) |
| GET | `/v1/brackets/{id}` / `/journal` | One bracket; its event and command journal |
| POST | `/v1/brackets/{id}/cancel`, `/flatten` | Cancel before fill; close at market |
| POST | `/v1/brackets/{id}/reverse` | Close the position at the market, then open the same quantity the other way with stop and targets at the same distances. 409 when the position has not closed within 5 s: nothing else is sent then. Refused on spot venues for a long |
| PATCH | `/v1/brackets/{id}/stop`, `/targets/{leg}` | Move the stop or a target |
| PATCH | `/v1/brackets/{id}/entry` | Move a waiting entry (`entry_price`); `shift_exits` takes the stop and targets along. Refused once it has started to fill, and for a trigger the market has already passed |
| POST | `/v1/accounts/{account}/cancel-all` | Cancel every active bracket of the account |
| GET | `/v1/accounts/{account}/positions` | `PortfolioPosition` rows from the venues |
| GET | `/v1/accounts/{account}/fills` | Executions, newest first (`venue`, `symbol`, `since`, `limit`): role, side, quantity, price, fee and time |
| GET | `/v1/accounts/{account}/export/{brackets,positions}` | Account-linked export as canonical Parquet, CSV or Arrow (`format=`), importable by both SDKs and the browser lake |
| POST | `/v1/preview` | Expected fill, slippage, fees and gas |
| POST / GET | `/v1/strategies/graduations` | Validate a strategy (`spec` with a series of the server's `lake`, or with `bars` from the administrator; the OMS reruns the six checks); list the deciding run of each strategy the caller submitted (all for the administrator) |
| GET / DELETE | `/v1/strategies/graduations/{strategy_hash}` | Deciding run with its report (`history=true`: every run that counts for the caller); revoke for every account (administrator) |
| POST | `/v1/venues/{venue}/market/{symbol}/book`, `/trade` | Market data for paper venues (replay) |
| GET | `/v1/paper/prices` | The live prices paper venues fill at: markets followed, state of each connection (administrator) |
| POST | `/v1/dex/hyperliquid/agents`, `/agents/{address}/approve` | Create an agent key, submit the wallet's approval |
| GET / POST | `/v1/dex/keys`, `/v1/dex/keys/{venue}/{account}/{address}/revoke` | Delegated keys |
| POST | `/v1/screener/compile` | Compile an English screen (plan, explain, SQL); 422 carries the error span |
| POST / GET | `/v1/alerts` | Create a screener alert (`query`, `timeframe`, `intraday_timeframe`, `trigger`, `interval_s`, `webhook`); list |
| GET | `/v1/alerts/events` | Events of every alert (`after`, `limit`) |
| GET / PATCH / DELETE | `/v1/alerts/{id}` | One alert with its plan and last matches; change; delete |
| POST | `/v1/alerts/{id}/run`; GET `/v1/alerts/{id}/events` | Scan now; events of one alert |
| POST | `/v1/smart-alerts/compile` | Compile an English rule to its tree (422 carries the error span) |
| POST / GET | `/v1/smart-alerts` | Create a smart alert (`text`, `symbol`, `venue`, `timeframe`, `trigger`, `cooldown_s`, `interval_s`, `webhook`, `push`, optional `action`); list |
| GET | `/v1/smart-alerts/events` | Events of every smart alert |
| GET / PATCH / DELETE | `/v1/smart-alerts/{id}` | One alert; change; delete |
| POST | `/v1/smart-alerts/{id}/arm`, `/run`; GET `/events` | Arm or disarm its bracket action; evaluate now; its events |
| GET | `/v1/push/vapid` | The VAPID public key for `pushManager.subscribe` |
| GET / POST / DELETE | `/v1/push/subscriptions` | Web Push subscriptions |
| POST | `/v1/push/test` | Send a test notification to every subscription |
| WS | `/v1/stream` | Bracket updates, screener alert and smart alert events; closes with 4401 when the caller's access ends, 4408 when it does not keep up, 4429 over the number of sockets |

## Tests

`uv run pytest services/oms-engine`: the state machine (including property tests),
the store, the engine (crash and replay, lost sends, audit), the API and server, every adapter
against a protocol-level fake of its venue, and `tests/test_remote.py`, which runs a full
bracket from the Python engine through the real TypeScript daemon (needs `pnpm install`;
`QT_REQUIRE_CROSS_LANGUAGE=1` turns a missing toolchain into a failure).
