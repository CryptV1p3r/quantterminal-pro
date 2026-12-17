# services/oms-engine: execution OMS (Phase 2)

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

Policies per bracket: multi-leg take-profit allocations, breakeven ratchet (after N targets or at
an R multiple, with offset), percentage and ATR trailing stops (ATR from the Rust indicator core
on live bars seeded from venue history), and synthetic (server-side) stops where the venue locks
balance or has no native stop.

## Venues

| Kind | Module | Keys | Notes |
| --- | --- | --- | --- |
| `paper` | `venues/paper.py` | none | Realistic fill engine: book walk, queue position, latency, maker/taker fees, stop triggers on trades, persisted state |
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
quantterminal-oms --config ~/.quantterminal/oms.toml --check   # validate, list venues
quantterminal-oms --config ~/.quantterminal/oms.toml           # serve on 127.0.0.1:8710
```

The configuration format is documented in `oms.example.toml` and at the top of
`src/quantterminal_oms/server.py` (a test keeps the two in step).
Secrets are never written in the file: a secret field `x` is given as `x_env` (an environment
variable) or `x_file` (a file only its owner can read). Binding to a non-loopback address
requires `server.token_env` or `server.token_file`; clients then send `Authorization: Bearer`.

## API

| Method | Path | |
| --- | --- | --- |
| GET | `/health` | Venues, journal mode |
| POST | `/v1/brackets` | Submit a bracket (`BracketOrder` fields plus `policy`) |
| GET | `/v1/brackets` | List (`account_id`, `state`, `active`, `limit`) |
| GET | `/v1/brackets/{id}` / `/journal` | One bracket; its event and command journal |
| POST | `/v1/brackets/{id}/cancel`, `/flatten` | Cancel before fill; close at market |
| PATCH | `/v1/brackets/{id}/stop`, `/targets/{leg}` | Move the stop or a target |
| POST | `/v1/accounts/{account}/cancel-all` | Cancel every active bracket of the account |
| GET | `/v1/accounts/{account}/positions` | `PortfolioPosition` rows from the venues |
| GET | `/v1/accounts/{account}/export/{brackets,positions}` | Account-linked export as canonical Parquet, CSV or Arrow (`format=`), importable by both SDKs and the browser lake |
| POST | `/v1/preview` | Expected fill, slippage, fees and gas |
| POST | `/v1/venues/{venue}/market/{symbol}/book`, `/trade` | Market data for paper venues (replay) |
| POST | `/v1/dex/hyperliquid/agents`, `/agents/{address}/approve` | Create an agent key, submit the wallet's approval |
| GET / POST | `/v1/dex/keys`, `/v1/dex/keys/{venue}/{account}/{address}/revoke` | Delegated keys |
| WS | `/v1/stream` | Bracket updates |

## Tests

`uv run pytest services/oms-engine` (132 tests): the state machine (including property tests),
the store, the engine (crash and replay, lost sends, audit), the API and server, every adapter
against a protocol-level fake of its venue, and `tests/test_remote.py`, which runs a full
bracket from the Python engine through the real TypeScript daemon (needs `pnpm install`;
`QT_REQUIRE_CROSS_LANGUAGE=1` turns a missing toolchain into a failure).
