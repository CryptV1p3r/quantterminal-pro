"""Records a signed validation certificate that both SDKs verify.

Runs the chart-to-backtest pipeline of the Python SDK on the 3,000 one-hour candles of
``fixtures/indicators/candles.json`` (stored as BTCUSDT on binance), signs the certificate with
a throwaway Ed25519 key that exists only in this process, and writes
``fixtures/agent/signed-certificate.json``: the request, the issue time and the signed
certificate (public key, payload text and signature; never the private key).

The tests do not trust the recording blindly. pytest and vitest (through the WebAssembly and
native builds) re-run the pipeline on the same candles and require the byte-identical payload
text, verify the signature with their own Ed25519 code, and require tampered copies to fail.
A fresh key gives a different signature on every run, so ``verify.sh`` does not regenerate
this file; run the script again only when the certificate payload format changes:

    uv run scripts/reference/signed_certificate.py
"""

from __future__ import annotations

import json
import tempfile
from pathlib import Path

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from quantterminal import DataLake, PrimitiveKind, agent, decode

ROOT = Path(__file__).resolve().parents[2]
CANDLES = ROOT / "fixtures" / "indicators" / "candles.json"
OUT = ROOT / "fixtures" / "agent" / "signed-certificate.json"
REQUEST = (
    "fetch BTC 1h data -> find bullish engulfing -> build a strategy with $1,000 capital "
    "-> backtest"
)
ISSUED_AT_MS = 1_765_000_000_000


def main() -> None:
    c = json.loads(CANDLES.read_text())
    bars = [
        decode(
            PrimitiveKind.BAR,
            {
                "symbol": "BTCUSDT",
                "venue": "binance",
                "asset_class": "CRYPTO",
                "timeframe": "1h",
                "ts_open": t,
                "open": o,
                "high": h,
                "low": lo,
                "close": cl,
                "volume": v,
                "quote_volume": v * cl,
                "trades_count": 10,
            },
        )
        for t, o, h, lo, cl, v in zip(
            c["ts_open"], c["open"], c["high"], c["low"], c["close"], c["volume"], strict=True
        )
    ]
    key = Ed25519PrivateKey.generate()
    with tempfile.TemporaryDirectory() as tmp, DataLake(Path(tmp) / "lake.duckdb") as lake:
        lake.ingest(bars)
        run = agent.chart_to_backtest(
            lake, REQUEST, Path(tmp) / "run", signing_key=key, issued_at_ms=ISSUED_AT_MS
        )
    if run.certificate is None:
        raise SystemExit("the run produced no certificate")
    record = {
        "generator": "scripts/reference/signed_certificate.py",
        "request": REQUEST,
        "issued_at_ms": ISSUED_AT_MS,
        "candles": "fixtures/indicators/candles.json",
        "certificate": run.certificate,
    }
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(record, indent=2) + "\n")
    print(f"wrote {OUT.relative_to(ROOT)} (key {run.certificate['key_id']})")


if __name__ == "__main__":
    main()
