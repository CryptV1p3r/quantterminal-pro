# @quantterminal/oms-daemon: dYdX v4 execution daemon

The OMS (`quantterminal_oms`) trades dYdX v4 through this daemon, because dYdX's maintained
client is the TypeScript `@dydxprotocol/v4-client-js` (its Python client cannot be installed on
Python 3.13). The daemon serves the OMS venue contract over JSON-RPC 2.0 on a loopback
WebSocket (`venues/remote.py` is the client) and signs orders with a **permissioned trading
key**, never with the owner's wallet key.

## Trading keys (dYdX's delegated session keys)

dYdX v4 orders are Cosmos transactions, not EIP-712 messages. The secure equivalent of an
EIP-712 session key is a permissioned key: the owner adds an *authenticator* to their account
that lets one extra key place and cancel orders on one subaccount (optionally only on chosen
markets) and do nothing else: no transfers, no withdrawals.

```sh
export QT_DAEMON_KEYSTORE_PASSPHRASE_FILE=~/.quantterminal/daemon-keystore.pass   # mode 600

# 1. Generate a trading key inside the daemon; prints its public key and the authenticator.
node src/main.ts keys prepare --owner dydx1… --subaccount 0 --market BTC-USD --market ETH-USD
# 2. From the owner's wallet (dYdX web app or any Cosmos signer), send MsgAddAuthenticator
#    with authenticator_type "AllOf" and the printed data.
# 3. Confirm it on chain and start using the key.
node src/main.ts keys activate --owner dydx1… --subaccount 0
```

A daemon that is already running takes over what the `keys` commands change, so it needs no
restart. The passphrase of a new key store has at least 12 characters.

`keys import` (hex key on stdin only, never as an argument) adopts a trading key created
elsewhere; it is refused if it is the owner's own key or not yet authorized. `keys forget`
deletes a key locally and prints the `MsgRemoveAuthenticator` that revokes it on chain.
Keys are kept AES-256-GCM encrypted (scrypt passphrase or a raw 32-byte key) in a mode 600 file;
the file is refused if others can read it. Private keys never cross the RPC connection and are
never logged.

## Serving

```sh
export QT_DAEMON_TOKEN_FILE=~/.quantterminal/daemon.token   # mode 600, at least 16 characters
QT_DYDX_NETWORK=testnet node src/main.ts serve               # ws://127.0.0.1:8765
```

and in the OMS configuration:

```toml
[venues.dydx]
kind = "remote"
url = "ws://127.0.0.1:8765"
token_file = "~/.quantterminal/daemon.token"
```

The server binds to loopback only, requires the bearer token and rejects any request that
carries an `Origin` header (browsers). Brackets then use account ids `dydx1…/<subaccount>`, with
the subaccount written without leading zeros, and markets by their dYdX name (`BTC-USD`).

| Variable | Default | |
| --- | --- | --- |
| `QT_DYDX_NETWORK` | `testnet` | `mainnet` or `testnet` |
| `QT_DYDX_VALIDATOR_URL`, `QT_DYDX_CHAIN_ID` | the SDK's for the network | |
| `QT_DYDX_INDEXER_URL`, `QT_DYDX_INDEXER_WS_URL` | the SDK's for the network | |
| `QT_DYDX_SLIPPAGE` | `0.05` | worst-price distance of market and stop-market orders |
| `QT_DYDX_ORACLE_BAND` | twice the slippage, at least `0.1` | how far from the oracle price a market order may fill |
| `QT_DYDX_TIMESTAMP_NONCE` | `1` | sign with timestamp nonces (`0`: account sequences) |
| `QT_DAEMON_VENUE` | `dydx` | venue name reported to the OMS |
| `QT_DAEMON_HOST`, `QT_DAEMON_PORT` | `127.0.0.1`, `8765` | loopback only |
| `QT_DAEMON_TOKEN` or `QT_DAEMON_TOKEN_FILE` | required for `serve` | RPC bearer token |
| `QT_DAEMON_KEYSTORE` | `~/.quantterminal/dydx-trading-keys.json` | encrypted trading keys |
| `QT_DAEMON_KEYSTORE_KEY` | | 32 bytes, base64 |
| `QT_DAEMON_KEYSTORE_PASSPHRASE` or `..._PASSPHRASE_FILE` | | instead of a raw key |

## How orders map

| OMS order | dYdX order |
| --- | --- |
| `MARKET` | short-term IOC, good until block height + 15, worst price touch × (1 ± slippage), never beyond the band around the oracle price |
| `LIMIT` | long-term (stateful), good for 90 days |
| `STOP_MARKET` | conditional stop-loss, IOC at trigger × (1 ∓ slippage) |
| `STOP_LIMIT` | conditional, resting at the limit price |

Sizes and prices become exact integer quantums and subticks (orders off the step or tick grid
are refused, never rounded silently). Reduce-only is only allowed on IOC orders on dYdX, so stops
and flattens are reduce-only and resting targets are not (`reduce_only` capability false; the
OMS never lets exits exceed the position). dYdX cannot amend orders, so the OMS cancels and
re-places with a new client id. There is no gas for placing or cancelling orders; previews say
so and walk the live order book for slippage.

When the best price itself lies outside the band around the oracle price, an entry is refused and
a closing order waits: the OMS sends it again until the book is back. The daemon asks the indexer
for markets, books, fees and positions once for all who need them within a short time.

The indexer lags the chain: for 30 s after a send (and until a short-term order's last block)
a lookup answers "unavailable" rather than "not found", so the OMS never mistakes a fresh order
for a lost one.

## Tests

`pnpm test` (vitest) runs the gateway, keystore, numeric conversions and RPC server
against `test/fake-dydx.ts`, a simulated chain and indexer (matching, oracle-triggered
conditional orders, authenticator checks, REST and WebSocket feeds). `test/serve-fake.ts` serves
the real daemon in front of that simulation for the OMS's Python integration tests
(`services/oms-engine/tests/test_remote.py`). `pnpm typecheck` runs `tsc --noEmit`.
