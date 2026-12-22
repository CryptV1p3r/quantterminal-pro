# /// script
# requires-python = ">=3.12"
# dependencies = []
# ///
"""Generates the live-feed fixtures: venue sessions in the documented wire formats, with the
ground truth an independent aggregation of every simulated trade gives.

A small simulated market (an order book on a 0.01 tick, taker orders that walk it, raw trade
ids) is replayed as the frames each venue would send, in send order:

* Binance (combined streams for BTCUSDT): ``aggTrade`` (sent 1 to 250 ms after the fills, in
  order), ``bookTicker`` on every best bid/ask change, ``depth@100ms`` diffs (every level that
  changed, with the update ids ``U``..``u`` they cover), ``depth20@100ms`` every 500 ms (the
  exchange's own top 20 at an update id, which checks the book built from the diffs),
  ``kline_1m`` and ``kline_3m`` every 2 s (``f``/``L`` = raw trade ids so far) and the closing
  kline (``x: true``) just after each boundary, sometimes after the first trades of the next
  bucket; a ``serverShutdown`` notice; and the REST responses of the backfill
  (``/api/v3/time``, ``/api/v3/klines``, and ``/api/v3/depth`` at three moments) taken while
  the socket was already open, plus a gap-fill page.
* Hyperliquid (BTC): ``trades`` batches, ``bbo`` changes, the ``l2`` book (a 20-level snapshot,
  then every 500 ms a diff naming removed levels by position, every other one as base64 raw
  DEFLATE), ``l2Book`` (fast, 5 levels) at the same moments as its check, ``candle`` 1m pushes
  every 500 ms, ``pong`` answers, and a ``candleSnapshot`` backfill.

Ground truth, computed here from the trades themselves with ``decimal.Decimal``: every closed
bar, and at checkpoints the bar a receiver can know (all raw trades up to the newest id the
received frames cover for that timeframe: trades, and that timeframe's klines) for each
timeframe. Before the first kline of the bucket the backfill
left forming, the volume a receiver can know exactly is not determined (the REST snapshot's
moment is only bracketed), so those checkpoints check prices only.

Market lists (``markets.json``): a Binance ``/api/v3/exchangeInfo`` answer (trading, halted,
spot-disabled and non-ASCII symbols) with its ``/api/v3/ticker/24hr?type=MINI`` answer (one
ticker of a delisted pair), a Hyperliquid ``perpDexs`` answer with the ``metaAndAssetCtxs``
answer of each dex (the first perp dex with a delisted coin and null mid and impact prices;
builder dexes ``xyz`` with S&P 500 and Nasdaq-100 index perps, ``flx`` settling in USDH,
``abc`` settling in a token without a USDC pair, and one with no coins yet) and its
``spotMetaAndAssetCtxs`` answer (contexts named by ``coin``, more of them than pairs and in
another order, as the venue answers), and the market rows
a ``Decimal`` reading of them gives: tradeable symbols only, 24 h change, quote volume, volume
in dollars (stablecoin and fiat quotes priced through their USDT pair on Binance, collateral
tokens through their USDC pair on Hyperliquid) and, for perps, funding and open interest,
sorted by dollar volume.

Output: ``fixtures/live/*.jsonl`` (one ``{"recv_ms", "frame"}`` per line) and ``*.json``.
Regenerate with:

    uv run scripts/reference/live_fixtures.py
"""

from __future__ import annotations

import base64
import json
import random
from dataclasses import dataclass, field
from datetime import UTC, datetime
from decimal import Decimal
from pathlib import Path

OUT = Path(__file__).resolve().parents[2] / "fixtures" / "live"
TICK = Decimal("0.01")
MINUTE = 60_000


def ms(dt: datetime) -> int:
    return int(dt.timestamp() * 1000)


def dec8(x: Decimal) -> str:
    return f"{x:.8f}"


def num(x: Decimal) -> float:
    return float(x)


@dataclass
class Trade:
    tid: int
    ts: int
    price: Decimal
    qty: Decimal
    buy: bool


@dataclass
class Book:
    bids: dict[Decimal, Decimal] = field(default_factory=dict)
    asks: dict[Decimal, Decimal] = field(default_factory=dict)
    uid: int = 1_000_000

    def best_bid(self) -> tuple[Decimal, Decimal]:
        p = max(self.bids)
        return p, self.bids[p]

    def best_ask(self) -> tuple[Decimal, Decimal]:
        p = min(self.asks)
        return p, self.asks[p]

    def top(self, n: int) -> tuple[list[tuple[Decimal, Decimal]], list[tuple[Decimal, Decimal]]]:
        bids = sorted(self.bids.items(), key=lambda kv: -kv[0])[:n]
        asks = sorted(self.asks.items(), key=lambda kv: kv[0])[:n]
        return bids, asks


class Market:
    """Order book plus taker flow; every change bumps the book update id."""

    def __init__(
        self, rng: random.Random, mid: Decimal, first_tid: int, tid_step: tuple[int, int] = (1, 1)
    ) -> None:
        self.rng = rng
        self.book = Book()
        self.tid = first_tid
        self.tid_step = tid_step
        for k in range(1, 41):
            self.book.bids[mid - k * TICK] = self.size()
            self.book.asks[mid + (k - 1) * TICK] = self.size()

    def size(self) -> Decimal:
        return Decimal(self.rng.randint(1, 4000)) / Decimal(1000)

    def refill(self) -> None:
        # Makers keep the spread within two ticks.
        while (
            self.book.bids
            and self.book.asks
            and min(self.book.asks) - max(self.book.bids) > 2 * TICK
        ):
            if self.rng.random() < 0.5:
                self.book.bids[max(self.book.bids) + TICK] = self.size()
            else:
                self.book.asks[min(self.book.asks) - TICK] = self.size()
        bb, _ = self.book.best_bid()
        ba, _ = self.book.best_ask()
        while len(self.book.bids) < 40:
            low = min(self.book.bids) if self.book.bids else ba - TICK
            self.book.bids[low - TICK] = self.size()
        while len(self.book.asks) < 40:
            high = max(self.book.asks) if self.book.asks else bb + TICK
            self.book.asks[high + TICK] = self.size()

    def maker_event(self) -> None:
        """A resting order is added, changed or cancelled near the top."""
        side = self.book.bids if self.rng.random() < 0.5 else self.book.asks
        best = max(side) if side is self.book.bids else min(side)
        step = -TICK if side is self.book.bids else TICK
        price = best + step * self.rng.randint(0, 6)
        roll = self.rng.random()
        if roll < 0.15 and len(side) > 5 and price != best:
            side.pop(price, None)
        elif roll < 0.25:
            # Improve the price inside the spread when there is room.
            bb, _ = self.book.best_bid()
            ba, _ = self.book.best_ask()
            if ba - bb > TICK:
                inside = bb + TICK if side is self.book.bids else ba - TICK
                side[inside] = self.size()
        else:
            side[price] = self.size()
        self.book.uid += 1
        self.refill()

    def taker(self, ts: int, buy: bool) -> list[Trade]:
        """One taker order: 1-4 fills at the best price (one aggregate trade)."""
        side = self.book.asks if buy else self.book.bids
        price = min(side) if buy else max(side)
        fills: list[Trade] = []
        for _ in range(self.rng.randint(1, 4)):
            avail = side.get(price, Decimal(0))
            if avail <= 0:
                break
            qty = min(avail, Decimal(self.rng.randint(1, 500)) / Decimal(1000))
            side[price] = avail - qty
            fills.append(Trade(self.tid, ts, price, qty, buy))
            self.tid += self.rng.randint(*self.tid_step)
            if side[price] <= 0:
                del side[price]
                break
        self.book.uid += 1
        if not self.book.bids:
            self.book.bids[min(self.book.asks) - TICK] = self.size()
        if not self.book.asks:
            self.book.asks[max(self.book.bids) + TICK] = self.size()
        self.refill()
        return fills


def bar_of(trades: list[Trade], open_ms: int, prev_close: Decimal | None) -> dict | None:
    if not trades:
        return None
    o = trades[0].price
    c = trades[-1].price
    return {
        "ts_open": open_ms,
        "open": num(o),
        "high": num(max(t.price for t in trades)),
        "low": num(min(t.price for t in trades)),
        "close": num(c),
        "volume": num(sum((t.qty for t in trades), Decimal(0))),
        "quote_volume": num(sum((t.qty * t.price for t in trades), Decimal(0))),
        "trades_count": len(trades),
    }


def bucket(ts: int, tf_ms: int) -> int:
    return ts - ts % tf_ms


@dataclass
class BookView:
    """The book right after an event: update id, the top 20 levels of each side and all of them."""

    uid: int
    bids: list[tuple[Decimal, Decimal]]
    asks: list[tuple[Decimal, Decimal]]
    all_bids: dict[Decimal, Decimal]
    all_asks: dict[Decimal, Decimal]


Levels = dict[Decimal, Decimal]


def changed(before: Levels, after: Levels) -> list[tuple[Decimal, Decimal]]:
    """The size now of every level that differs, 0 for those gone, in price order."""
    return [
        (p, after.get(p, Decimal(0)))
        for p in sorted(before.keys() | after.keys())
        if before.get(p) != after.get(p)
    ]


def raw_deflate(data: bytes) -> bytes:
    """A raw DEFLATE stream of one stored block (RFC 1951, 3.2.4): the same bytes with every
    zlib version, unlike a compressed one."""
    size = len(data)
    return b"\x01" + size.to_bytes(2, "little") + (size ^ 0xFFFF).to_bytes(2, "little") + data


def generate_flow(
    rng: random.Random, market: Market, start: int, end: int
) -> list[tuple[int, str, object, BookView]]:
    """Time-ordered market events ("trade" with its fills, or "book") and the book after each."""
    events: list[tuple[int, str, object, BookView]] = []
    t = start
    while t < end:
        t += max(1, int(rng.expovariate(1 / 140)))
        if rng.random() < 0.45:
            fills = market.taker(t, rng.random() < 0.5)
            if not fills:
                continue
            kind, payload = "trade", fills
        else:
            market.maker_event()
            kind, payload = "book", None
        bids, asks = market.book.top(20)
        book = market.book
        events.append(
            (t, kind, payload, BookView(book.uid, bids, asks, dict(book.bids), dict(book.asks)))
        )
    return events


# --------------------------------------------------------------------------------------------
# Binance
# --------------------------------------------------------------------------------------------


def binance() -> None:
    rng = random.Random(7_2026)
    symbol = "BTCUSDT"
    s = symbol.lower()
    history_start = ms(datetime(2026, 12, 17, 20, 30, tzinfo=UTC))
    t0 = ms(datetime(2026, 12, 17, 20, 58, 40, tzinfo=UTC))  # REST requests sent
    ws_open = t0 - 500
    end = ms(datetime(2026, 12, 17, 21, 2, 6, tzinfo=UTC))
    market = Market(rng, Decimal("97000.00"), first_tid=4_800_000_000)
    tfs = {"1m": MINUTE, "3m": 3 * MINUTE}

    # The pre-session tape: run the market from the history start, keeping every trade.
    all_trades: list[Trade] = []
    flow = generate_flow(rng, market, history_start, ws_open)
    for _, kind, payload, _ in flow:
        if kind == "trade":
            all_trades.extend(payload)  # type: ignore[arg-type]

    frames: list[tuple[int, int, str]] = []  # (recv_ms, order, frame)
    order = 0

    def send(at: int, stream: str, data: dict) -> None:
        nonlocal order
        frames.append(
            (at, order, json.dumps({"stream": stream, "data": data}, separators=(",", ":")))
        )
        order += 1

    agg_id = 3_100_000_000
    last_agg_event = 0
    last_top: tuple | None = None
    session = generate_flow(rng, market, ws_open, end)
    trades_by_tf_bucket: dict[str, dict[int, list[Trade]]] = {tf: {} for tf in tfs}
    for tr in all_trades:
        for tf, tfm in tfs.items():
            trades_by_tf_bucket[tf].setdefault(bucket(tr.ts, tfm), []).append(tr)

    def kline(tf: str, open_ms: int, upto_tid: int | None, final: bool, at: int) -> dict:
        tfm = tfs[tf]
        inb = [
            t
            for t in trades_by_tf_bucket[tf].get(open_ms, [])
            if upto_tid is None or t.tid <= upto_tid
        ]
        prev = [t for t in all_trades if t.ts < open_ms]
        if inb:
            o, c = inb[0].price, inb[-1].price
            h, lo = max(t.price for t in inb), min(t.price for t in inb)
            f, last = inb[0].tid, inb[-1].tid
        else:
            o = h = lo = c = prev[-1].price
            f = last = -1
        return {
            "e": "kline",
            "E": at,
            "s": symbol,
            "k": {
                "t": open_ms,
                "T": open_ms + tfm - 1,
                "s": symbol,
                "i": tf,
                "f": f,
                "L": last,
                "o": f"{o:.2f}",
                "c": f"{c:.2f}",
                "h": f"{h:.2f}",
                "l": f"{lo:.2f}",
                "v": dec8(sum((t.qty for t in inb), Decimal(0))),
                "n": len(inb),
                "x": final,
                "q": dec8(sum((t.qty * t.price for t in inb), Decimal(0))),
                "V": dec8(sum((t.qty for t in inb if t.buy), Decimal(0))),
                "Q": dec8(sum((t.qty * t.price for t in inb if t.buy), Decimal(0))),
                "B": "0",
            },
        }

    next_push = {tf: ws_open + 700 + 2000 for tf in tfs}
    next_depth = ws_open + 500
    next_diff = ws_open + 100
    pending_final: dict[
        str, tuple[int, int]
    ] = {}  # tf -> (closed bucket open, emit after this many new trades)
    current_bucket = {tf: bucket(ws_open, tfm) for tf, tfm in tfs.items()}
    shutdown_sent = False
    latency = 35

    def emit_top(at: int, view: BookView) -> None:
        nonlocal last_top
        (bb, bq), (ba, aq) = view.bids[0], view.asks[0]
        top = (bb, bq, ba, aq)
        if top != last_top:
            last_top = top
            send(
                at + latency,
                f"{s}@bookTicker",
                {
                    "u": view.uid,
                    "s": symbol,
                    "b": f"{bb:.2f}",
                    "B": dec8(bq),
                    "a": f"{ba:.2f}",
                    "A": dec8(aq),
                },
            )

    rest_requests: dict[str, dict] = {}
    view = session[0][3]
    diffed = view
    # REST depth answers: before the first diff, two seconds in, and halfway.
    depth_due = [ws_open, t0 + 2_000, t0 + 100_000]
    depth_answers: list[dict] = []
    for at, kind, payload, next_view in session:
        # Closing klines due before this event.
        for tf, tfm in tfs.items():
            b = bucket(at, tfm)
            if b != current_bucket[tf]:
                pending_final[tf] = (current_bucket[tf], rng.randint(0, 2))
                current_bucket[tf] = b
                next_push[tf] = at + 2000
        for tf in list(pending_final):
            closed, wait = pending_final[tf]
            if wait <= 0:
                send(at - 1 + latency, f"{s}@kline_{tf}", kline(tf, closed, None, True, at - 1))
                del pending_final[tf]
        for tf in tfs:
            if at >= next_push[tf] and tf not in pending_final:
                last_tid = all_trades[-1].tid if all_trades else None
                send(
                    at - 1 + latency,
                    f"{s}@kline_{tf}",
                    kline(tf, current_bucket[tf], last_tid, False, at - 1),
                )
                next_push[tf] += 2000
        while depth_due and at >= depth_due[0]:
            depth_due.pop(0)
            depth_answers.append(
                {
                    "at_ms": at - 1,
                    "body": {
                        "lastUpdateId": view.uid,
                        "bids": [
                            [f"{p:.8f}", dec8(q)]
                            for p, q in sorted(view.all_bids.items(), reverse=True)
                        ],
                        "asks": [[f"{p:.8f}", dec8(q)] for p, q in sorted(view.all_asks.items())],
                    },
                }
            )
        if at >= next_diff and view.uid > diffed.uid:
            send(
                at - 1 + latency,
                f"{s}@depth@100ms",
                {
                    "e": "depthUpdate",
                    "E": at - 1,
                    "s": symbol,
                    "U": diffed.uid + 1,
                    "u": view.uid,
                    "b": [
                        [f"{p:.8f}", dec8(q)] for p, q in changed(diffed.all_bids, view.all_bids)
                    ],
                    "a": [
                        [f"{p:.8f}", dec8(q)] for p, q in changed(diffed.all_asks, view.all_asks)
                    ],
                },
            )
            diffed = view
            next_diff = at + 100
        if at >= next_depth:
            send(
                at - 1 + latency,
                f"{s}@depth20@100ms",
                {
                    "lastUpdateId": view.uid,
                    "bids": [[f"{p:.2f}", dec8(q)] for p, q in view.bids],
                    "asks": [[f"{p:.2f}", dec8(q)] for p, q in view.asks],
                },
            )
            next_depth += 500
        if not shutdown_sent and at >= t0 + 150_000:
            shutdown_sent = True
            send(
                at + latency, "!serverShutdown", {"e": "serverShutdown", "E": at, "T": at + 300_000}
            )
        # REST snapshots are taken while the socket is open (sent at t0, answered 120 ms later).
        if not rest_requests and at >= t0 + 50:
            rest_requests["snapshot_tid"] = {"tid": all_trades[-1].tid, "at": at}
        if kind == "trade":
            fills: list[Trade] = payload  # type: ignore[assignment]
            all_trades.extend(fills)
            for tr in fills:
                for tf, tfm in tfs.items():
                    trades_by_tf_bucket[tf].setdefault(bucket(tr.ts, tfm), []).append(tr)
            # Aggregate trades leave a little after the fills (in order), so a kline snapshot
            # sometimes covers a trade whose aggTrade is still on its way.
            agg_event = max(last_agg_event, at + rng.randint(1, 250))
            last_agg_event = agg_event
            send(
                agg_event + latency,
                f"{s}@aggTrade",
                {
                    "e": "aggTrade",
                    "E": agg_event,
                    "s": symbol,
                    "a": agg_id,
                    "p": f"{fills[0].price:.2f}",
                    "q": dec8(sum((f.qty for f in fills), Decimal(0))),
                    "f": fills[0].tid,
                    "l": fills[-1].tid,
                    "T": at,
                    "m": not fills[0].buy,
                    "M": True,
                },
            )
            agg_id += 1
            for tf in list(pending_final):
                closed, wait = pending_final[tf]
                pending_final[tf] = (closed, wait - 1)
        view = next_view
        emit_top(at, view)

    frames.sort(key=lambda f: (f[0], f[1]))

    # REST: the backfill sent at t0, answered at t0 + 120, snapshot moment t0 + 50.
    snap_tid = rest_requests["snapshot_tid"]["tid"]
    server_now = t0 + 120
    rest: dict[str, object] = {
        "time": {"sent_ms": t0 - 200, "recv_ms": t0 - 120, "body": {"serverTime": t0 - 160}}
    }
    for tf, tfm in tfs.items():
        rows = []
        open_ms = bucket(history_start, tfm)
        last_open = bucket(t0 + 50, tfm)
        while open_ms <= last_open:
            inb = [t for t in trades_by_tf_bucket[tf].get(open_ms, []) if t.tid <= snap_tid]
            if inb:
                rows.append(
                    [
                        open_ms,
                        f"{inb[0].price:.2f}",
                        f"{max(t.price for t in inb):.2f}",
                        f"{min(t.price for t in inb):.2f}",
                        f"{inb[-1].price:.2f}",
                        dec8(sum((t.qty for t in inb), Decimal(0))),
                        open_ms + tfm - 1,
                        dec8(sum((t.qty * t.price for t in inb), Decimal(0))),
                        len(inb),
                        dec8(sum((t.qty for t in inb if t.buy), Decimal(0))),
                        dec8(sum((t.qty * t.price for t in inb if t.buy), Decimal(0))),
                        "0",
                    ]
                )
            open_ms += tfm
        rest[tf] = {"sent_ms": t0, "recv_ms": server_now, "rows": rows}
    rest["depth"] = depth_answers

    # Gap fill after a reconnect: from the 20:59 bar on, as the server answers at the end.
    gap_from = ms(datetime(2026, 12, 17, 20, 59, tzinfo=UTC))
    gap_rows = []
    for open_ms in range(gap_from, bucket(end, MINUTE) + MINUTE, MINUTE):
        inb = trades_by_tf_bucket["1m"].get(open_ms, [])
        if inb:
            gap_rows.append(
                [
                    open_ms,
                    f"{inb[0].price:.2f}",
                    f"{max(t.price for t in inb):.2f}",
                    f"{min(t.price for t in inb):.2f}",
                    f"{inb[-1].price:.2f}",
                    dec8(sum((t.qty for t in inb), Decimal(0))),
                    open_ms + MINUTE - 1,
                    dec8(sum((t.qty * t.price for t in inb), Decimal(0))),
                    len(inb),
                    "0",
                    "0",
                    "0",
                ]
            )
    rest["gap_1m"] = {
        "from_ms": gap_from,
        "sent_ms": end + 100,
        "recv_ms": end + 180,
        "rows": gap_rows,
    }

    # Ground truth by replaying what a receiver knows after each frame.
    truth_finals: dict[str, list[dict]] = {tf: [] for tf in tfs}
    checkpoints: list[dict] = []
    # What a receiver knows differs per timeframe: a kline covers trades only for its own series.
    known_trade = -1
    known_kline = {tf: -1 for tf in tfs}
    finalized: dict[str, set[int]] = {tf: set() for tf in tfs}
    rest_open = {tf: bucket(t0 + 50, tfm) for tf, tfm in tfs.items()}
    seen_kline_rest_bucket = {tf: False for tf in tfs}
    latest_kline: dict[str, dict] = {}
    for i, (_recv, _, frame) in enumerate(frames):
        msg = json.loads(frame)
        data = msg["data"]
        if data.get("e") == "aggTrade":
            known_trade = max(known_trade, data["l"])
        elif data.get("e") == "kline":
            k = data["k"]
            tf = k["i"]
            known_kline[tf] = max(known_kline[tf], k["L"])
            if k["t"] == rest_open[tf]:
                seen_kline_rest_bucket[tf] = True
            if k["x"]:
                finalized[tf].add(k["t"])
            else:
                latest_kline[tf] = k
            if k["x"]:
                truth_finals[tf].append(bar_of(trades_by_tf_bucket[tf][k["t"]], k["t"], None))
        if i % 7 != 0 and data.get("e") != "kline":
            continue
        entry: dict[str, object] = {"after": i, "bars": {}}
        for tf, tfm in tfs.items():
            known_max = max(known_trade, known_kline[tf])
            known = [t for t in all_trades if t.tid <= known_max]
            newest = known[-1] if known else None
            if newest is None:
                continue
            b = bucket(newest.ts, tfm)
            lk = latest_kline.get(tf)
            if lk is not None and lk["t"] > b and lk["t"] not in finalized[tf]:
                b = lk["t"]
            if b in finalized[tf]:
                entry["bars"][tf] = None  # type: ignore[index]
                continue
            inb = [t for t in trades_by_tf_bucket[tf].get(b, []) if t.tid <= known_max]
            bar = bar_of(inb, b, None)
            if bar is None and lk is not None:
                o = float(lk["o"])
                bar = {
                    "ts_open": b,
                    "open": o,
                    "high": o,
                    "low": o,
                    "close": o,
                    "volume": 0.0,
                    "quote_volume": 0.0,
                    "trades_count": 0,
                }
            prices_only = b == rest_open[tf] and not seen_kline_rest_bucket[tf]
            entry["bars"][tf] = {"bar": bar, "prices_only": prices_only}  # type: ignore[index]
        checkpoints.append(entry)

    OUT.mkdir(parents=True, exist_ok=True)
    with (OUT / "binance-btcusdt.jsonl").open("w") as fh:
        for recv, _, frame in frames:
            fh.write(json.dumps({"recv_ms": recv, "frame": frame}, separators=(",", ":")) + "\n")
    (OUT / "binance-btcusdt-rest.json").write_text(json.dumps(rest, separators=(",", ":")) + "\n")
    (OUT / "binance-btcusdt-truth.json").write_text(
        json.dumps(
            {"symbol": symbol, "finals": truth_finals, "checkpoints": checkpoints},
            separators=(",", ":"),
        )
        + "\n"
    )


# --------------------------------------------------------------------------------------------
# Hyperliquid
# --------------------------------------------------------------------------------------------


def hyperliquid() -> None:
    rng = random.Random(11_2026)
    coin = "BTC"
    history_start = ms(datetime(2026, 12, 17, 20, 40, tzinfo=UTC))
    t0 = ms(datetime(2026, 12, 17, 20, 58, 30, tzinfo=UTC))
    end = ms(datetime(2026, 12, 17, 21, 1, 20, tzinfo=UTC))
    market = Market(rng, Decimal("96990.00"), first_tid=900_000_000_000, tid_step=(3, 97))
    all_trades: list[Trade] = []
    for _, kind, payload, _ in generate_flow(rng, market, history_start, t0):
        if kind == "trade":
            all_trades.extend(payload)  # type: ignore[arg-type]
    by_bucket: dict[int, list[Trade]] = {}
    for tr in all_trades:
        by_bucket.setdefault(bucket(tr.ts, MINUTE), []).append(tr)

    def candle(open_ms: int) -> dict:
        inb = by_bucket.get(open_ms, [])
        return {
            "t": open_ms,
            "T": open_ms + MINUTE - 1,
            "s": coin,
            "i": "1m",
            "o": f"{inb[0].price:.2f}".rstrip("0").rstrip("."),
            "c": f"{inb[-1].price:.2f}".rstrip("0").rstrip("."),
            "h": f"{max(t.price for t in inb):.2f}".rstrip("0").rstrip("."),
            "l": f"{min(t.price for t in inb):.2f}".rstrip("0").rstrip("."),
            "v": f"{sum((t.qty for t in inb), Decimal(0)):.5f}",
            "n": len(inb),
        }

    def px(p: Decimal) -> str:
        return f"{p:.2f}".rstrip("0").rstrip(".")

    frames: list[tuple[int, int, str]] = []
    order = 0

    def send(at: int, channel: str, data: object) -> None:
        nonlocal order
        frames.append(
            (at, order, json.dumps({"channel": channel, "data": data}, separators=(",", ":")))
        )
        order += 1

    for sub in (
        {"type": "trades", "coin": coin},
        {"type": "bbo", "coin": coin},
        {"type": "l2", "c": coin},
        {"type": "l2Book", "coin": coin, "fast": True},
        {"type": "candle", "coin": coin, "interval": "1m"},
    ):
        send(t0 + 40, "subscriptionResponse", {"method": "subscribe", "subscription": sub})
    next_candle = t0 + 500
    next_book = t0 + 250
    last_bbo: tuple | None = None
    pushed_bucket: int | None = None
    dirty = False
    latency = 60
    session = generate_flow(rng, market, t0, end)
    view = session[0][3]
    l2_book: list[list[tuple[Decimal, Decimal]]] | None = None
    l2_count = 0

    def send_l2(at: int, bids: list, asks: list) -> None:
        """The 20 best levels as the ``l2`` stream sends them: all, then what changed."""
        nonlocal l2_book, l2_count
        after = [bids, asks]
        if l2_book is None:
            snapshot = {
                "coin": coin,
                "time": at,
                "levels": [[{"px": px(p), "sz": f"{q:.5f}", "n": 1} for p, q in x] for x in after],
            }
            send(at + latency, "l2", {"s": snapshot})
        else:
            diff = {
                "c": coin,
                "t": at,
                "l": [
                    [{"p": px(p), "s": f"{q:.5f}"} for p, q in new if dict(old).get(p) != q]
                    for old, new in zip(l2_book, after, strict=True)
                ],
                "r": [
                    [i for i, (p, _) in enumerate(old) if p not in dict(new)]
                    for old, new in zip(l2_book, after, strict=True)
                ],
            }
            l2_count += 1
            if l2_count % 2 == 1:
                send(at + latency, "l2", {"u": diff})
            else:
                packed = raw_deflate(json.dumps(diff, separators=(",", ":")).encode())
                send(at + latency, "l2", {"c": base64.b64encode(packed).decode()})
        l2_book = after

    for at, kind, payload, next_view in session:
        if at >= next_candle:
            b = bucket(at - 1, MINUTE)
            if dirty and b in by_bucket:
                send(at - 1 + latency, "candle", candle(b))
                pushed_bucket = b
                dirty = False
            next_candle += 500
        if at >= next_book:
            send_l2(at - 1, view.bids, view.asks)
            bids, asks = view.bids[:5], view.asks[:5]
            send(
                at - 1 + latency,
                "l2Book",
                {
                    "coin": coin,
                    "time": at - 1,
                    "levels": [
                        [{"px": px(p), "sz": f"{q:.5f}", "n": rng.randint(1, 9)} for p, q in bids],
                        [{"px": px(p), "sz": f"{q:.5f}", "n": rng.randint(1, 9)} for p, q in asks],
                    ],
                },
            )
            next_book += 500
        if kind == "trade":
            fills: list[Trade] = payload  # type: ignore[assignment]
            all_trades.extend(fills)
            for tr in fills:
                by_bucket.setdefault(bucket(tr.ts, MINUTE), []).append(tr)
            send(
                at + latency,
                "trades",
                [
                    {
                        "coin": coin,
                        "side": "B" if f.buy else "A",
                        "px": px(f.price),
                        "sz": f"{f.qty:.5f}",
                        "hash": f"0x{f.tid:064x}",
                        "time": at,
                        "tid": f.tid,
                        "users": ["0x" + "1" * 40, "0x" + "2" * 40],
                    }
                    for f in fills
                ],
            )
            dirty = True
            if pushed_bucket is not None and bucket(at, MINUTE) != pushed_bucket:
                # The first trade of a new bucket: the venue pushes the new candle right after it.
                send(at + latency, "candle", candle(bucket(at, MINUTE)))
                pushed_bucket = bucket(at, MINUTE)
                dirty = False
        view = next_view
        (bb, bq), (ba, aq) = view.bids[0], view.asks[0]
        if (bb, bq, ba, aq) != last_bbo:
            last_bbo = (bb, bq, ba, aq)
            send(
                at + latency,
                "bbo",
                {
                    "coin": coin,
                    "time": at,
                    "bbo": [
                        {"px": px(bb), "sz": f"{bq:.5f}", "n": 3},
                        {"px": px(ba), "sz": f"{aq:.5f}", "n": 2},
                    ],
                },
            )
    send(end + latency, "pong", None)
    frames.sort(key=lambda f: (f[0], f[1]))

    rows = [candle(b) for b in sorted(by_bucket) if b <= bucket(t0, MINUTE) and b >= history_start]
    # The snapshot was taken at t0 - 100: the forming candle holds only the trades before it.
    snap = [t for t in by_bucket[bucket(t0, MINUTE)] if t.ts <= t0 - 100]
    rows[-1] = {
        **rows[-1],
        "c": px(snap[-1].price),
        "h": px(max(t.price for t in snap)),
        "l": px(min(t.price for t in snap)),
        "v": f"{sum((t.qty for t in snap), Decimal(0)):.5f}",
        "n": len(snap),
    }
    rest = {"sent_ms": t0 - 300, "recv_ms": t0 - 20, "rows": rows}

    # Ground truth: closed bars are every trade of their bucket (the next bucket's candle closes
    # them); the forming bar is every trade received so far in the newest bucket.
    finals = [
        bar_of(by_bucket[b], b, None)
        for b in sorted(by_bucket)
        if bucket(t0, MINUTE) <= b < bucket(end, MINUTE)
    ]
    OUT.mkdir(parents=True, exist_ok=True)
    with (OUT / "hyperliquid-btc.jsonl").open("w") as fh:
        for recv, _, frame in frames:
            fh.write(json.dumps({"recv_ms": recv, "frame": frame}, separators=(",", ":")) + "\n")
    (OUT / "hyperliquid-btc-rest.json").write_text(json.dumps(rest, separators=(",", ":")) + "\n")
    (OUT / "hyperliquid-btc-truth.json").write_text(
        json.dumps({"coin": coin, "finals": finals}, separators=(",", ":")) + "\n"
    )


def pct(last: Decimal, base: Decimal) -> float | None:
    return num((last - base) / base * 100) if base > 0 else None


def markets() -> None:
    """Market lists in the documented formats and the rows the picker shows for them."""
    rng = random.Random(20_261_218)
    prices = {
        "BTC": Decimal("97000"),
        "ETH": Decimal("3600"),
        "SOL": Decimal("210"),
        "BNB": Decimal("690"),
        "XRP": Decimal("2.35"),
        "DOGE": Decimal("0.38"),
        "ADA": Decimal("1.04"),
        "LINK": Decimal("27.5"),
        "PEPE": Decimal("0.0000214"),
        "TRX": Decimal("0.27"),
        "AVAX": Decimal("48.2"),
        "SUI": Decimal("4.6"),
    }
    fiat_per_usdt = {"TRY": Decimal("35.21"), "BRL": Decimal("6.08")}
    usd_per = {
        "USDT": Decimal(1),
        "USDC": Decimal("0.9998"),
        "FDUSD": Decimal("0.9991"),
        "EUR": Decimal("1.043"),
    }

    def usd(asset: str) -> Decimal:
        if asset in prices:
            return prices[asset]
        if asset in usd_per:
            return usd_per[asset]
        return 1 / fiat_per_usdt[asset]

    # (symbol, base, quote, status, spot allowed)
    listed: list[tuple[str, str, str, str, bool]] = []
    for base in prices:
        for quote in ("USDT", "USDC", "FDUSD", "BTC", "EUR", "TRY", "BRL"):
            if base == quote or (quote in ("EUR", "TRY", "BRL", "BTC") and rng.random() < 0.4):
                continue
            listed.append((base + quote, base, quote, "TRADING", True))
    for quote in ("USDC", "FDUSD", "EUR"):
        listed.append((quote + "USDT", quote, "USDT", "TRADING", True))
    for fiat in fiat_per_usdt:
        listed.append(("USDT" + fiat, "USDT", fiat, "TRADING", True))
    listed.append(("LUNAUSDT", "LUNA", "USDT", "BREAK", True))
    listed.append(("OLDBTC", "OLD", "BTC", "HALT", True))
    listed.append(("MARGINUSDT", "MARGIN", "USDT", "TRADING", False))
    listed.append(
        ("\u5e01\u5b89\u4eba\u751fUSDT", "\u5e01\u5b89\u4eba\u751f", "USDT", "TRADING", True)
    )
    prices.update({"LUNA": Decimal("0.42"), "OLD": Decimal("0.0001"), "MARGIN": Decimal("1.2")})
    prices["\u5e01\u5b89\u4eba\u751f"] = Decimal("0.31")

    symbols = []
    tickers = []
    rows = []
    for symbol, base, quote, status, spot in listed:
        symbols.append(
            {
                "symbol": symbol,
                "status": status,
                "baseAsset": base,
                "baseAssetPrecision": 8,
                "quoteAsset": quote,
                "quotePrecision": 8,
                "quoteAssetPrecision": 8,
                "orderTypes": [
                    "LIMIT",
                    "LIMIT_MAKER",
                    "MARKET",
                    "STOP_LOSS_LIMIT",
                    "TAKE_PROFIT_LIMIT",
                ],
                "icebergAllowed": True,
                "ocoAllowed": True,
                "isSpotTradingAllowed": spot,
                "isMarginTradingAllowed": not spot,
                "filters": [
                    {
                        "filterType": "PRICE_FILTER",
                        "minPrice": "0.00000001",
                        "maxPrice": "1000000.00000000",
                        "tickSize": "0.00000001",
                    }
                ],
                "permissions": [],
                "permissionSets": [],
                "defaultSelfTradePreventionMode": "EXPIRE_MAKER",
                "allowedSelfTradePreventionModes": ["EXPIRE_TAKER", "EXPIRE_MAKER", "EXPIRE_BOTH"],
            }
        )
        last = (usd(base) / usd(quote)).quantize(Decimal("1e-8"))
        open_ = (last * (1 + Decimal(rng.randint(-1500, 1500)) / 10_000)).quantize(Decimal("1e-8"))
        quote_volume = (Decimal(rng.randint(1_000, 2_000_000_000)) / usd(quote)).quantize(
            Decimal("1e-8")
        )
        if rng.random() < 0.1:
            quote_volume = Decimal(0)  # a pair nobody traded in 24 h
        count = rng.randint(0, 3_000_000) if quote_volume > 0 else 0
        tickers.append(
            {
                "symbol": symbol,
                "openPrice": dec8(open_),
                "highPrice": dec8(max(open_, last) * Decimal("1.01")),
                "lowPrice": dec8(min(open_, last) * Decimal("0.99")),
                "lastPrice": dec8(last),
                "volume": dec8(quote_volume / last) if last > 0 else "0.00000000",
                "quoteVolume": dec8(quote_volume),
                "openTime": 1_797_454_800_000,
                "closeTime": 1_797_541_199_999,
                "firstId": 1000,
                "lastId": 1000 + count - 1 if count else -1,
                "count": count,
            }
        )
        if status == "TRADING" and spot and symbol.isascii():
            rows.append((symbol, base, quote, last, open_, quote_volume))
    # A ticker of a pair that is no longer listed: the exchange information decides what exists.
    tickers.append({**tickers[0], "symbol": "GONEUSDT"})
    rng.shuffle(symbols)

    # Dollar value of each quote: 1 for USDT, else its USDT pair's last price (or 1 / USDT<quote>).
    last_of = {symbol: last for symbol, _b, _q, last, _o, _v in rows}

    def quote_usd(quote: str) -> Decimal | None:
        if quote == "USDT":
            return Decimal(1)
        if quote + "USDT" in last_of:
            return last_of[quote + "USDT"]
        if "USDT" + quote in last_of and last_of["USDT" + quote] > 0:
            return 1 / last_of["USDT" + quote]
        return None

    binance_rows = []
    for symbol, base, quote, last, open_, quote_volume in rows:
        q_usd = quote_usd(quote)
        binance_rows.append(
            {
                "symbol": symbol,
                "base": base,
                "quote": quote,
                "price": num(last),
                "change_pct": pct(last, open_),
                "quote_volume": num(quote_volume),
                "volume_usd": num(quote_volume * q_usd) if q_usd is not None else None,
            }
        )

    coins = [
        ("BTC", 5, 40, Decimal("97010"), Decimal("95800")),
        ("ETH", 4, 25, Decimal("3602.5"), Decimal("3711.2")),
        ("SOL", 2, 20, Decimal("210.33"), Decimal("201.1")),
        ("HYPE", 2, 10, Decimal("27.412"), Decimal("25.03")),
        ("kPEPE", 0, 10, Decimal("0.021402"), Decimal("0.022113")),
        ("DOGE", 0, 10, Decimal("0.38012"), Decimal("0.37155")),
        ("XRP", 0, 20, Decimal("2.3511"), Decimal("2.4402")),
        ("LINK", 1, 10, Decimal("27.512"), Decimal("27.512")),
        ("AVAX", 2, 10, Decimal("48.21"), Decimal("45.98")),
        ("LUNA", 1, 3, Decimal("0.4201"), Decimal("0.4199")),
        ("NEW", 0, 3, Decimal("1.2"), Decimal("0")),
    ]
    universe = []
    ctxs = []
    perp_rows = []
    for name, sz, lev, mark, prev in coins:
        entry: dict[str, object] = {
            "name": name,
            "szDecimals": sz,
            "maxLeverage": lev,
            "marginTableId": lev,
        }
        if name == "LUNA":
            entry["isDelisted"] = True
            entry["onlyIsolated"] = True
        universe.append(entry)
        volume = Decimal(rng.randint(0, 4_000_000_000)) + Decimal(rng.randint(0, 99)) / 100
        oi = (Decimal(rng.randint(0, 200_000_000)) / mark).quantize(Decimal("1e-2"))
        funding = Decimal(rng.randint(-500, 1250)) / Decimal(100_000_000)
        mid = (
            None
            if name == "NEW"
            else mark + Decimal("0.5") * (TICK if mark > 1 else Decimal("0.000001"))
        )
        ctxs.append(
            {
                "dayNtlVlm": str(volume),
                "funding": str(funding),
                "impactPxs": None if name == "NEW" else [str(mark - TICK), str(mark + TICK)],
                "markPx": str(mark),
                "midPx": None if mid is None else str(mid),
                "openInterest": str(oi),
                "oraclePx": str(mark),
                "premium": None if name == "NEW" else "0.0",
                "prevDayPx": str(prev),
                "dayBaseVlm": str((volume / mark).quantize(Decimal("1e-2"))),
            }
        )
        if name != "LUNA":
            perp_rows.append(
                {
                    "symbol": name,
                    "base": name,
                    "quote": "USDC",
                    "dex": None,
                    "price": num(mark),
                    "change_pct": pct(mark, prev),
                    "quote_volume": num(volume),
                    "volume_usd": num(volume),
                    "funding": num(funding),
                    "open_interest_usd": num(oi * mark),
                    "max_leverage": lev,
                }
            )

    # Spot tokens and pairs: USDC is token 0; USDH has a USDC pair, ABCD only a USDH one.
    spot_tokens = [("USDC", 0), ("PURR", 1), ("USDH", 2), ("HFUN", 3), ("ABCD", 7)]
    # (pair name, [base, quote], midPx, markPx)
    spot_pairs: list[tuple[str, list[int], str | None, str]] = [
        ("PURR/USDC", [1, 0], "0.18215", "0.1821"),
        ("@3", [3, 0], None, "21.5"),
        ("@150", [2, 0], "0.9996", "0.9997"),
        ("@200", [7, 2], "1.02", "1.02"),
    ]
    collateral_usd = {0: Decimal(1), 2: Decimal("0.9996"), 7: None}
    # The venue names each context's pair in ``coin`` and answers contexts for more pairs than its
    # universe lists, not in universe order: contexts must be matched by name, never by position.
    # Their own generator keeps the other values as they were before contexts were shuffled.
    spot_rng = random.Random(1_209)

    def spot_ctx(name: str, mid: str | None, mark: str, volume: int) -> dict[str, object]:
        return {
            "dayNtlVlm": str(Decimal(volume)),
            "markPx": mark,
            "midPx": mid,
            "prevDayPx": mark,
            "circulatingSupply": "1000000000",
            "coin": name,
            "totalSupply": "1000000000",
            "dayBaseVlm": "0.0",
        }

    spot_ctxs = [
        spot_ctx(name, mid, mark, rng.randint(0, 9_000_000))
        for name, _legs, mid, mark in spot_pairs
    ]
    for name, mid, mark in [("@9", None, "3.1"), ("@512", "0.5", "0.5"), ("@1024", None, "77.0")]:
        spot_ctxs.append(spot_ctx(name, mid, mark, spot_rng.randint(0, 9_000_000)))
    spot_rng.shuffle(spot_ctxs)
    token_name = dict((index, name) for name, index in spot_tokens)
    spot_answer = [
        {
            "tokens": [
                {
                    "name": name,
                    "szDecimals": 2,
                    "weiDecimals": 8,
                    "index": index,
                    "tokenId": "0x" + f"{index:032x}",
                    "isCanonical": index < 2,
                    "evmContract": None,
                    "fullName": None,
                }
                for name, index in spot_tokens
            ],
            "universe": [
                {"name": name, "tokens": legs, "index": i, "isCanonical": name == "PURR/USDC"}
                for i, (name, legs, _mid, _mark) in enumerate(spot_pairs)
            ],
        },
        spot_ctxs,
    ]

    # Builder-deployed dexes: (name, collateral token, [(coin, szDecimals, maxLeverage, mark,
    # prev)]).
    builder_dexes: list[tuple[str, int, list[tuple[str, int, int, Decimal, Decimal]]]] = [
        (
            "xyz",
            0,
            [
                ("xyz:XYZ100", 4, 30, Decimal("27232.5"), Decimal("27010.25")),
                ("xyz:SP500", 3, 50, Decimal("7173.4"), Decimal("7150.2")),
                ("xyz:TSLA", 3, 20, Decimal("412.37"), Decimal("405.1")),
                ("xyz:GOLD", 4, 20, Decimal("4121.3"), Decimal("4130")),
                ("xyz:OLD", 2, 10, Decimal("5.5"), Decimal("5.6")),
            ],
        ),
        (
            "flx",
            2,
            [
                ("flx:CRCL", 2, 10, Decimal("98.44"), Decimal("101.2")),
                ("flx:OIL", 3, 10, Decimal("61.85"), Decimal("62.4")),
            ],
        ),
        ("abc", 7, [("abc:TEST", 0, 5, Decimal("1.5"), Decimal("1.4"))]),
        ("zero", 0, []),
    ]
    # ``perpDexs``: the first perp dex as null, then each builder dex.
    perp_dexs: list[dict[str, object] | None] = [None]
    # ``metaAndAssetCtxs`` of each dex by its ``dex`` parameter ("" for the first perp dex).
    dex_answers: dict[str, list[object]] = {
        "": [{"universe": universe, "marginTables": [], "collateralToken": 0}, ctxs]
    }
    for dex_name, collateral, dex_coins in builder_dexes:
        perp_dexs.append(
            {
                "name": dex_name,
                "fullName": dex_name.upper() + " markets",
                "deployer": "0x" + f"{len(perp_dexs):040x}",
                "oracleUpdater": None,
                "feeRecipient": None,
                "assetToStreamingOiCap": [],
            }
        )
        dex_universe = []
        dex_ctxs = []
        for name, sz, lev, mark, prev in dex_coins:
            entry = {
                "szDecimals": sz,
                "name": name,
                "maxLeverage": lev,
                "marginTableId": lev,
                "onlyIsolated": True,
                "marginMode": "strictIsolated",
                "growthMode": "enabled",
                "lastGrowthModeChangeTime": "2026-11-02T14:00:00.000",
            }
            if name == "xyz:OLD":
                entry["isDelisted"] = True
            dex_universe.append(entry)
            volume = Decimal(rng.randint(0, 900_000_000)) + Decimal(rng.randint(0, 99)) / 100
            oi = (Decimal(rng.randint(0, 250_000_000)) / mark).quantize(Decimal("1e-3"))
            funding = Decimal(rng.randint(-300, 900)) / Decimal(100_000_000)
            dex_ctxs.append(
                {
                    "funding": str(funding),
                    "openInterest": str(oi),
                    "prevDayPx": str(prev),
                    "dayNtlVlm": str(volume),
                    "premium": "0.0001",
                    "oraclePx": str(mark),
                    "markPx": str(mark),
                    "midPx": str(mark),
                    "impactPxs": [str(mark - TICK), str(mark + TICK)],
                    "dayBaseVlm": str((volume / mark).quantize(Decimal("1e-2"))),
                }
            )
            if name == "xyz:OLD":
                continue
            usd = collateral_usd[collateral]
            perp_rows.append(
                {
                    "symbol": name,
                    "base": name.split(":", 1)[1],
                    "quote": token_name[collateral],
                    "dex": name.split(":", 1)[0],
                    "price": num(mark),
                    "change_pct": pct(mark, prev),
                    "quote_volume": num(volume),
                    "volume_usd": None if usd is None else num(volume * usd),
                    "funding": num(funding),
                    "open_interest_usd": None if usd is None else num(oi * mark * usd),
                    "max_leverage": lev,
                }
            )
        dex_meta = {"universe": dex_universe, "marginTables": [], "collateralToken": collateral}
        dex_answers[dex_name] = [dex_meta, dex_ctxs]

    def by_volume(row: dict) -> tuple[bool, float, str]:
        v = row["volume_usd"]
        return (v is None, -(v or 0.0), row["symbol"])

    out = {
        "binance": {
            "exchange_info": {
                "timezone": "UTC",
                "serverTime": 1_797_541_200_000,
                "rateLimits": [
                    {
                        "rateLimitType": "REQUEST_WEIGHT",
                        "interval": "MINUTE",
                        "intervalNum": 1,
                        "limit": 6000,
                    }
                ],
                "exchangeFilters": [],
                "symbols": symbols,
            },
            "tickers_24h": tickers,
        },
        "hyperliquid": {
            "perp_dexs": perp_dexs,
            "meta_and_asset_ctxs": dex_answers,
            "spot_meta_and_asset_ctxs": spot_answer,
        },
        "truth": {
            "binance": sorted(binance_rows, key=by_volume),
            "hyperliquid": sorted(perp_rows, key=by_volume),
        },
    }
    (OUT / "markets.json").write_text(json.dumps(out, separators=(",", ":")) + "\n")


if __name__ == "__main__":
    binance()
    hyperliquid()
    markets()
