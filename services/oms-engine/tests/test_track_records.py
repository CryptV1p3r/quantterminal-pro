"""Verified track records against protocol-level fakes of Hyperliquid's info API, Binance's
signed REST API and IBKR's Flex Web Service: ownership and read-only checks, signed immutable
records, and credentials that never reach storage, logs or responses."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import json
import logging
import sqlite3
import urllib.parse
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any

import httpx
import pytest
from eth_account import Account
from eth_account.messages import encode_defunct
from test_api import TOKEN, make_engine
from test_graduation import swing_bars

from quantterminal import social
from quantterminal_oms import track_records
from quantterminal_oms.api import create_app
from quantterminal_oms.attest import Attestor, canonical, sha256_hex, verify_envelope
from quantterminal_oms.identity import Identity
from quantterminal_oms.marketplace import Marketplace
from quantterminal_oms.track_records import (
    MAX_CHALLENGES,
    MAX_PER_HOUR,
    TrackRecords,
    TrackRecordSettings,
    hyperliquid_points,
    mask,
    redact,
)

pytestmark = pytest.mark.anyio

ROOT = Path(__file__).resolve().parents[3]
ADMIN = {"Authorization": f"Bearer {TOKEN}"}
DAY_MS = 86_400_000
T0 = 1_764_000_000_000
API_KEY = "vmPUZE6mv9SD5VNHk4HlWFsOr6aKE2zvsw0MuIgwCIPy6utIco14y7Ju91duEh8A"
API_SECRET = "NhqPtmdSJYdKjVHjA7PZj4Mge3R5YNiP1e3UZjInClVN65XAbvqqM6A7H5fATj0j"
FLEX_TOKEN = "391827364512987654321098"


def hl_portfolio() -> list[Any]:
    values = [0.0, 0.0, 1_000.0, 1_030.0, 1_010.0, 2_080.0, 2_150.0]
    # A 1,000 deposit lands between the 5th and 6th points: P&L does not move with it.
    pnls = [0.0, 0.0, 5.0, 35.0, 15.0, 85.0, 155.0]
    hist = [[T0 + i * DAY_MS, f"{v}"] for i, v in enumerate(values)]
    pnl = [[T0 + i * DAY_MS, f"{v}"] for i, v in enumerate(pnls)]
    period = {"accountValueHistory": hist, "pnlHistory": pnl, "vlm": "12345.6"}
    return [[name, period] for name in ("day", "week", "month", "allTime")]


def flex_ok(reference: str) -> str:
    return (
        '<FlexStatementResponse timestamp="16 December, 2026 10:00 AM EST">'
        f"<Status>Success</Status><ReferenceCode>{reference}</ReferenceCode>"
        "<Url>https://gdcdyn.interactivebrokers.com/Universal/servlet/"
        "FlexStatementService.GetStatement</Url></FlexStatementResponse>"
    )


def flex_warn(code: str, message: str) -> str:
    return (
        '<FlexStatementResponse timestamp="16 December, 2026 10:00 AM EST">'
        f"<Status>Warn</Status><ErrorCode>{code}</ErrorCode>"
        f"<ErrorMessage>{message}</ErrorMessage></FlexStatementResponse>"
    )


FLEX_NAV = [100_000.0, 100_400.0, 99_900.0, 101_200.0, 101_000.0, 102_300.0]


def flex_statement() -> str:
    rows = "".join(
        f'<EquitySummaryByReportDateInBase accountId="U7654321" currency="USD"'
        f' reportDate="202611{d + 2:02d}" cash="5000" stock="{v - 5000}" total="{v}" />'
        for d, v in enumerate(FLEX_NAV)
    )
    return (
        '<FlexQueryResponse queryName="nav" type="AF"><FlexStatements count="1">'
        '<FlexStatement accountId="U7654321" fromDate="20261102" toDate="20261107"'
        ' period="Custom" whenGenerated="20261216;100000">'
        f"<EquitySummaryInBase>{rows}</EquitySummaryInBase>"
        "</FlexStatement></FlexStatements></FlexQueryResponse>"
    )


class Upstream:
    """Fakes of the three venues, checking what the server sends them."""

    def __init__(self) -> None:
        self.restrictions: dict[str, Any] = {
            "ipRestrict": False,
            "createTime": 1_700_000_000_000,
            "enableReading": True,
            "enableWithdrawals": False,
            "enableInternalTransfer": False,
            "enableMargin": False,
            "enableFutures": False,
            "permitsUniversalTransfer": False,
            "enableVanillaOptions": False,
            "enableFixApiTrade": False,
            "enableFixReadOnly": False,
            "enableSpotAndMarginTrading": False,
            "enablePortfolioMarginTrading": False,
        }
        self.flex_pending = 2
        self.seen: list[str] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.seen.append(request.url.path)
        host = request.url.host
        if host == "api.hyperliquid.xyz":
            assert request.method == "POST"
            assert request.url.path == "/info"
            body = json.loads(request.content)
            assert body["type"] == "portfolio"
            assert body["user"] == body["user"].lower()
            return httpx.Response(200, json=hl_portfolio())
        if host == "api.binance.com":
            return self.binance(request)
        if host == "ndcdyn.interactivebrokers.com":
            return self.flex(request)
        return httpx.Response(404)

    def binance(self, request: httpx.Request) -> httpx.Response:
        if request.headers.get("X-MBX-APIKEY") != API_KEY:
            return httpx.Response(401, json={"code": -2015, "msg": "Invalid API-key."})
        query = request.url.query.decode()
        signed, _, signature = query.rpartition("&signature=")
        expected = hmac.new(API_SECRET.encode(), signed.encode(), hashlib.sha256).hexdigest()
        if signature != expected:
            return httpx.Response(400, json={"code": -1022, "msg": "Signature is not valid."})
        params = dict(urllib.parse.parse_qsl(signed))
        assert int(params["recvWindow"]) <= 60_000
        if request.url.path == "/sapi/v1/account/apiRestrictions":
            return httpx.Response(200, json=self.restrictions)
        if request.url.path == "/sapi/v1/accountSnapshot":
            assert params["type"] == "SPOT"
            # Binance lists the newest snapshot first.
            vos = [
                {
                    "type": "spot",
                    "updateTime": T0 + i * DAY_MS - 1,
                    "data": {
                        "balances": [{"asset": "BTC", "free": f"{btc}", "locked": "0"}],
                        "totalAssetOfBtc": f"{btc}",
                    },
                }
                for i, btc in enumerate([0.5, 0.52, 0.51, 0.55, 0.54, 0.6])
            ][::-1]
            return httpx.Response(200, json={"code": 200, "msg": "", "snapshotVos": vos})
        return httpx.Response(404)

    def flex(self, request: httpx.Request) -> httpx.Response:
        params = dict(request.url.params)
        assert params["v"] == "3"
        assert request.headers["User-Agent"].startswith("QuantTerminal")
        if params["t"] != FLEX_TOKEN:
            return httpx.Response(200, text=flex_warn("1015", "Token is invalid."))
        if request.url.path.endswith("/SendRequest"):
            assert params["q"] == "123456"
            return httpx.Response(200, text=flex_ok("5550001"))
        assert params["q"] == "5550001"
        if self.flex_pending:
            self.flex_pending -= 1
            return httpx.Response(200, text=flex_warn("1019", "Statement generation in progress."))
        return httpx.Response(200, text=flex_statement())


class Desk:
    def __init__(
        self, http: httpx.AsyncClient, upstream: Upstream, records: TrackRecords, db: Path
    ) -> None:
        self.http = http
        self.upstream = upstream
        self.records = records
        self.db = db
        self.sleeps: list[float] = []

    async def user(self, name: str, accounts: list[str]) -> dict[str, str]:
        r = await self.http.post(
            "/v1/users", json={"name": name, "accounts": accounts}, headers=ADMIN
        )
        return {"Authorization": f"Bearer {r.json()['token']}"}


@pytest.fixture
async def desk(tmp_path: Path) -> AsyncIterator[Desk]:
    engine, _ = make_engine(tmp_path)
    await engine.start()
    db = tmp_path / "oms.sqlite"
    identity = Identity(db)
    attestor = Attestor.from_file(tmp_path / "attest.pem")
    market = Marketplace(db, engine, identity, attestor, bars=lambda *_: swing_bars())
    upstream = Upstream()
    sleeps: list[float] = []

    async def sleep(seconds: float) -> None:
        sleeps.append(seconds)

    records = TrackRecords(
        db,
        identity,
        attestor,
        TrackRecordSettings(flex_attempts=4),
        marketplace=market,
        transport=httpx.MockTransport(upstream),
        clock=engine.clock,
        sleep=sleep,
    )
    app = create_app(
        engine,
        token=TOKEN,
        manage_engine=False,
        identity=identity,
        extensions=[market, records],
    )
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://oms") as http:
        d = Desk(http, upstream, records, db)
        d.sleeps = sleeps
        yield d
    await engine.stop()


def secrets_absent(desk: Desk, *texts: str) -> None:
    con = sqlite3.connect(desk.db)
    dump = "\n".join(con.iterdump())
    con.close()
    for secret in (API_KEY, API_SECRET, FLEX_TOKEN):
        assert secret not in dump
        for text in texts:
            assert secret not in text


def test_parsers() -> None:
    points = hyperliquid_points(hl_portfolio(), "allTime")
    assert [p["equity"] for p in points] == [1_000.0, 1_030.0, 1_010.0, 2_080.0, 2_150.0]
    assert [p["pnl"] for p in points] == [0.0, 30.0, 10.0, 80.0, 150.0]
    assert mask("U7654321") == "****4321"
    url = httpx.URL("https://x.example/GetStatement?t=SECRET&q=1&v=3")
    assert "SECRET" not in str(redact(url))
    assert redact(httpx.URL("https://x.example/info")) == httpx.URL("https://x.example/info")


async def test_hyperliquid_ownership_is_proven_by_a_wallet_signature(desk: Desk) -> None:
    alice = await desk.user("alice", ["a"])
    bob = await desk.user("bob", ["b"])
    wallet = Account.create()
    other = Account.create()

    async def challenge(who: dict[str, str], address: str) -> dict[str, Any]:
        r = await desk.http.post(
            "/v1/track-records/hyperliquid/challenge", json={"address": address}, headers=who
        )
        assert r.status_code == 201
        return dict(r.json())

    def sign(account: Any, message: str) -> str:
        signed = Account.sign_message(encode_defunct(text=message), private_key=account.key)
        return "0x" + bytes(signed.signature).hex()

    ch = await challenge(alice, wallet.address)
    lines = ch["message"].split("\n")
    assert lines[1:4] == [
        f"Account: {wallet.address.lower()}",
        f"User: {(await desk.http.get('/v1/me', headers=alice)).json()['user_id']}",
        f"Server: {desk.records.attestor.key_id}",
    ]
    assert "does not authorize any transaction" in ch["message"]
    # Signed by another wallet: refused, and the challenge is spent.
    wrong = await desk.http.post(
        "/v1/track-records/hyperliquid",
        json={"challenge_id": ch["challenge_id"], "signature": sign(other, ch["message"])},
        headers=alice,
    )
    assert wrong.status_code == 422
    assert "not made by the account's wallet" in wrong.json()["detail"]
    reused = await desk.http.post(
        "/v1/track-records/hyperliquid",
        json={"challenge_id": ch["challenge_id"], "signature": sign(wallet, ch["message"])},
        headers=alice,
    )
    assert "already used" in reused.json()["detail"]

    ch = await challenge(alice, wallet.address)
    stolen = await desk.http.post(
        "/v1/track-records/hyperliquid",
        json={"challenge_id": ch["challenge_id"], "signature": sign(wallet, ch["message"])},
        headers=bob,
    )
    assert stolen.status_code == 422
    r = await desk.http.post(
        "/v1/track-records/hyperliquid",
        json={"challenge_id": ch["challenge_id"], "signature": sign(wallet, ch["message"])},
        headers=alice,
    )
    assert r.status_code == 201, r.text
    view = r.json()
    record = view["record"]
    assert verify_envelope(view["envelope"], {desk.records.attestor.public_key})
    assert record["provider"] == "hyperliquid"
    assert record["account"] == wallet.address.lower()
    assert record["ownership"] == "eip191-signature"
    assert record["flows_adjusted"] is True
    assert record["net_pnl"] == 150.0
    assert (record["first_ts"], record["last_ts"], record["points"]) == (
        view["series"][0]["ts"],
        view["series"][-1]["ts"],
        5,
    )
    assert record["series_sha256"] == sha256_hex(canonical(view["series"]))
    assert record["metrics"] == social.track_record(view["series"])
    # The deposit is not a return: the P&L-based total is far below the equity ratio.
    assert record["metrics"]["pnl_based"] is True
    assert record["metrics"]["total_return"] < 0.2

    ch = await challenge(alice, wallet.address)
    desk.records.clock = lambda: ch["expires_at"] + 1
    expired = await desk.http.post(
        "/v1/track-records/hyperliquid",
        json={"challenge_id": ch["challenge_id"], "signature": sign(wallet, ch["message"])},
        headers=alice,
    )
    assert "expired" in expired.json()["detail"]


async def test_binance_needs_a_read_only_key_that_is_never_kept(
    desk: Desk, caplog: pytest.LogCaptureFixture
) -> None:
    alice = await desk.user("alice", ["a"])
    body = {"api_key": API_KEY, "api_secret": API_SECRET}
    caplog.set_level(logging.DEBUG)

    desk.upstream.restrictions["enableSpotAndMarginTrading"] = True
    desk.upstream.restrictions["enableWithdrawals"] = True
    refused = await desk.http.post("/v1/track-records/binance", json=body, headers=alice)
    assert refused.status_code == 422
    detail = refused.json()["detail"]
    assert "not read-only" in detail
    assert "enableWithdrawals" in detail
    assert "enableSpotAndMarginTrading" in detail
    assert "/sapi/v1/accountSnapshot" not in desk.upstream.seen

    desk.upstream.restrictions["enableSpotAndMarginTrading"] = False
    desk.upstream.restrictions["enableWithdrawals"] = False
    bad = await desk.http.post(
        "/v1/track-records/binance", json={**body, "api_secret": "x" * 64}, headers=alice
    )
    assert bad.status_code == 422
    assert "Signature is not valid" in bad.json()["detail"]

    r = await desk.http.post("/v1/track-records/binance", json=body, headers=alice)
    assert r.status_code == 201, r.text
    record = r.json()["record"]
    assert record["currency"] == "BTC"
    assert record["flows_adjusted"] is False
    assert record["points"] == 6
    assert record["first_equity"] == 0.5
    assert record["last_equity"] == 0.6
    # Balances alone do not tell a deposit from a profit, so nothing about performance is signed.
    assert record["metrics"] is None
    assert record["net_pnl"] is None
    assert json.loads(r.json()["envelope"]["payload"])["metrics"] is None
    assert record["account"] == "key:" + hashlib.sha256(API_KEY.encode()).hexdigest()[:16]
    secrets_absent(desk, r.text, refused.text, bad.text, caplog.text)


async def test_ibkr_flex_statement_with_retries(
    desk: Desk, caplog: pytest.LogCaptureFixture
) -> None:
    alice = await desk.user("alice", ["a"])
    caplog.set_level(logging.DEBUG)
    r = await desk.http.post(
        "/v1/track-records/ibkr", json={"token": FLEX_TOKEN, "query_id": "123456"}, headers=alice
    )
    assert r.status_code == 201, r.text
    assert desk.sleeps == [3.0, 3.0]
    view = r.json()
    record = view["record"]
    assert record["account"] == "****4321"
    assert record["currency"] == "USD"
    assert [p["equity"] for p in view["series"]] == FLEX_NAV
    assert view["series"][0]["ts"] == 1_793_577_600_000  # 2026-11-02 00:00 UTC
    assert record["flows_adjusted"] is False
    assert record["metrics"] is None
    assert record["net_pnl"] is None
    assert (record["first_ts"], record["last_ts"], record["points"]) == (
        view["series"][0]["ts"],
        view["series"][-1]["ts"],
        len(FLEX_NAV),
    )
    assert "GetStatement" in caplog.text
    secrets_absent(desk, r.text, caplog.text)

    invalid = await desk.http.post(
        "/v1/track-records/ibkr", json={"token": "0" * 24, "query_id": "123456"}, headers=alice
    )
    assert invalid.status_code == 422
    assert "1015" in invalid.json()["detail"]
    desk.upstream.flex_pending = 10
    slow = await desk.http.post(
        "/v1/track-records/ibkr", json={"token": FLEX_TOKEN, "query_id": "123456"}, headers=alice
    )
    assert "did not finish" in slow.json()["detail"]


async def test_records_are_immutable_and_shown_only_where_their_owner_links_them(
    desk: Desk,
) -> None:
    alice = await desk.user("alice", ["a"])
    bob = await desk.user("bob", ["b"])
    record = (
        await desk.http.post(
            "/v1/track-records/ibkr",
            json={"token": FLEX_TOKEN, "query_id": "123456"},
            headers=alice,
        )
    ).json()
    zscore = (ROOT / "fixtures/marketplace/qt_zscore.wasm").read_bytes()
    listing = await desk.http.post(
        "/v1/marketplace/listings",
        json={
            "title": "Z-score",
            "module": base64.b64encode(zscore).decode(),
            "pricing": {"model": "free"},
            "audit": {"symbol": "SYN-USD", "venue": "synthetic", "timeframe": "1d"},
        },
        headers=alice,
    )
    lid = listing.json()["listing_id"]
    link = {"record_id": record["record_id"]}

    # The account and what is in it are the owner's to show.
    one = f"/v1/track-records/{record['record_id']}"
    theirs = f"/v1/track-records?user_id={record['user_id']}"
    assert (await desk.http.get("/v1/track-records", headers=bob)).json() == []
    assert (await desk.http.get(theirs, headers=bob)).status_code == 403
    assert (await desk.http.get(one, headers=bob)).status_code == 404
    for who in (alice, ADMIN):
        for path in ("/v1/track-records", theirs):
            mine = (await desk.http.get(path, headers=who)).json()
            assert [x["record_id"] for x in mine] == [record["record_id"]]
            assert "series" not in mine[0]
        assert (await desk.http.get(one, headers=who)).json()["series"]

    assert (
        await desk.http.post(
            f"/v1/marketplace/listings/{lid}/track-records", json=link, headers=bob
        )
    ).status_code == 403
    linked = await desk.http.post(
        f"/v1/marketplace/listings/{lid}/track-records", json=link, headers=alice
    )
    assert linked.status_code == 201
    shown = (
        await desk.http.get(f"/v1/marketplace/listings/{lid}/track-records", headers=bob)
    ).json()
    assert [x["record_id"] for x in shown] == [record["record_id"]]
    assert (await desk.http.get(one, headers=bob)).json()["record_id"] == record["record_id"]
    assert (await desk.http.get("/v1/track-records", headers=bob)).json() == []
    with pytest.raises(sqlite3.DatabaseError, match="immutable"):
        desk.records._con.execute("UPDATE tr_records SET envelope = '{}'")
    with pytest.raises(sqlite3.DatabaseError, match="immutable"):
        desk.records._con.execute("DELETE FROM tr_records")


async def test_a_user_verifies_one_account_at_a_time_and_a_few_an_hour(
    desk: Desk, monkeypatch: pytest.MonkeyPatch
) -> None:
    alice = await desk.user("alice", ["a"])
    bob = await desk.user("bob", ["b"])
    desk.upstream.flex_pending = 1
    body = {"token": FLEX_TOKEN, "query_id": "123456"}
    waits = asyncio.Event()
    polled = asyncio.Event()

    async def sleep(_: float) -> None:
        polled.set()
        await waits.wait()

    monkeypatch.setattr(desk.records, "_sleep", sleep)
    first = asyncio.ensure_future(
        desk.http.post("/v1/track-records/ibkr", json=body, headers=alice)
    )
    await polled.wait()
    asked = len(desk.upstream.seen)
    second = await desk.http.post("/v1/track-records/ibkr", json=body, headers=alice)
    assert second.status_code == 429
    assert "one verification at a time" in second.json()["detail"]
    assert len(desk.upstream.seen) == asked
    # Another user does not wait for alice, and hers ends as usual.
    key = {"api_key": API_KEY, "api_secret": API_SECRET}
    other = await desk.http.post("/v1/track-records/binance", json=key, headers=bob)
    assert other.status_code == 201
    waits.set()
    assert (await first).status_code == 201

    # Failed ones count as well: they ask the exchange just the same.
    now = desk.records.clock()
    monkeypatch.setattr(desk.records, "clock", lambda: now)
    wrong = {"api_key": "example" * 4, "api_secret": API_SECRET}
    codes = [
        (await desk.http.post("/v1/track-records/binance", json=wrong, headers=alice)).status_code
        for _ in range(MAX_PER_HOUR)
    ]
    assert codes == [422] * (MAX_PER_HOUR - 1) + [429]
    monkeypatch.setattr(desk.records, "clock", lambda: now + 3_600_001)
    r = await desk.http.post("/v1/track-records/binance", json=key, headers=alice)
    assert r.status_code == 201


async def test_a_user_keeps_a_limited_number_of_records(
    desk: Desk, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(track_records, "MAX_RECORDS", 1)
    alice = await desk.user("alice", ["a"])
    key = {"api_key": API_KEY, "api_secret": API_SECRET}
    first = await desk.http.post("/v1/track-records/binance", json=key, headers=alice)
    assert first.status_code == 201
    asked = len(desk.upstream.seen)
    r = await desk.http.post("/v1/track-records/binance", json=key, headers=alice)
    assert r.status_code == 422
    assert "at most 1 " in r.json()["detail"]
    assert len(desk.upstream.seen) == asked


async def test_open_challenges_are_few_and_old_ones_are_removed(
    desk: Desk, monkeypatch: pytest.MonkeyPatch
) -> None:
    alice = await desk.user("alice", ["a"])
    bob = await desk.user("bob", ["b"])
    now = desk.records.clock()
    monkeypatch.setattr(desk.records, "clock", lambda: now)

    async def ask(who: dict[str, str]) -> httpx.Response:
        return await desk.http.post(
            "/v1/track-records/hyperliquid/challenge",
            json={"address": Account.create().address},
            headers=who,
        )

    assert [(await ask(alice)).status_code for _ in range(MAX_CHALLENGES)] == [201] * MAX_CHALLENGES
    refused = await ask(alice)
    assert refused.status_code == 422
    assert "wait" in refused.json()["detail"]
    assert (await ask(bob)).status_code == 201
    monkeypatch.setattr(desk.records, "clock", lambda: now + 600_001)
    assert (await ask(alice)).status_code == 201
    assert desk.records._read("SELECT count(*) FROM tr_challenges") == [(1,)]
