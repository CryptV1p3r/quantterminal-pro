"""When two symbols name the same market, and when they do not."""

from __future__ import annotations

import pytest

from quantterminal_oms.markets import same_market


@pytest.mark.parametrize(
    ("data", "order"),
    [
        ("BTCUSDT", "BTC-USDT"),  # Binance bars, any OMS venue
        ("BTCUSDT", "BTC-USD"),  # traded on Hyperliquid or dYdX
        ("BTCUSDT", "BTC-PERP"),
        ("BTC", "BTC-USD"),  # Hyperliquid bars
        ("BTC", "BTCUSDC"),
        ("BTC/USDT:USDT", "BTC-USDT"),
        ("xyz:SP500", "xyz:SP500-PERP"),
        ("ETHBTC", "ETH-BTC"),
        ("FDUSDUSDT", "FDUSD-USDT"),
        ("AAPL", "AAPL"),
        ("ES", "ES-2026-03"),
        ("ES-2025-12", "ES-2026-03"),  # a strategy outlives its contract
        ("SYN-USD", "SYN-USD"),
        ("USDT", "USDT-USD"),
    ],
)
def test_one_market_under_two_names(data: str, order: str) -> None:
    assert same_market(data, order)
    assert same_market(order, data)


@pytest.mark.parametrize(
    ("data", "order"),
    [
        ("BTCUSDT", "ETH-USDT"),
        ("BTCUSDT", "BTC-EUR"),
        ("ETHBTC", "ETH-USDT"),
        ("ETHBTC", "BTC-USDT"),
        ("WBTC", "BTC-USD"),
        ("xyz:SP500", "SP500-USD"),
        ("ES", "NQ-2026-03"),
        ("USDT", "USDC-USD"),
        ("TUSD", "T-USD"),
        ("", "BTC-USD"),
    ],
)
def test_two_markets(data: str, order: str) -> None:
    assert not same_market(data, order)
    assert not same_market(order, data)
