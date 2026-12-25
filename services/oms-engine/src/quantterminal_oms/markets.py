"""Whether two symbols name the same market.

The OMS writes ``BTC-USDT`` (``BTC-USD`` on Hyperliquid and dYdX, ``BTC-PERP`` on paper, a future
as ``ES-2026-03``), while bars carry the name of the exchange that they came from: ``BTCUSDT`` on
Binance, ``BTC`` or ``xyz:SP500`` on Hyperliquid. What is traded counts, not how it is written:
spot or perpetual, whichever dollar it is priced in and, for a future, whichever expiry.
"""

from __future__ import annotations

import re

_EXPIRY = re.compile(r"-\d{4}-\d{2}(-\d{2})?$")
_PERPETUAL = re.compile(r"(?<=.)[-_/]?(PERP|SWAP)$")
_DOLLARS = ("FDUSD", "USDT", "USDC", "TUSD", "BUSD", "USD")


def _market(symbol: str) -> str:
    name = _PERPETUAL.sub("", _EXPIRY.sub("", symbol.upper()))
    if "/" in name:  # CCXT: BASE/QUOTE:SETTLED
        name = name.split(":")[0]
    base, separator, quote = name.replace("/", "-").replace("_", "-").rpartition("-")
    if separator:
        return base if quote in _DOLLARS else base + quote
    if name in _DOLLARS:
        return name
    return next((name.removesuffix(d) for d in _DOLLARS if name.endswith(d)), name)


def same_market(a: str, b: str) -> bool:
    return _market(a) == _market(b)
