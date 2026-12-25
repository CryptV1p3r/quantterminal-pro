"""Server configuration of the Phase 6 services: users, rooms, the ledger, the marketplace,
copy trading, track records and the attestation key."""

from __future__ import annotations

import stat
from pathlib import Path
from typing import Any

import httpx
import pytest

from quantterminal_oms.api import create_app
from quantterminal_oms.copytrade import CopyRouter
from quantterminal_oms.ledger import SignalLedger
from quantterminal_oms.marketplace import Marketplace
from quantterminal_oms.server import ConfigError, build, describe, load
from quantterminal_oms.track_records import TrackRecords
from quantterminal_oms.workspace import WorkspaceReconciler

pytestmark = pytest.mark.anyio

PAPER = {
    "kind": "paper",
    "instruments": {"BTC-USDT": {"tick_size": 0.1, "lot_size": 0.001, "min_qty": 0.001}},
}


def config(tmp_path: Path, **tables: Any) -> dict[str, Any]:
    return {
        "server": {"database": str(tmp_path / "db" / "oms.sqlite")},
        "venues": {"paper": PAPER},
        **tables,
    }


async def test_every_service_is_on_by_default_and_served(tmp_path: Path) -> None:
    built = build(config(tmp_path))
    kinds = [type(e) for e in built.extensions]
    assert kinds == [WorkspaceReconciler, SignalLedger, Marketplace, CopyRouter, TrackRecords]
    assert built.identity is not None
    assert built.collab is not None
    key = tmp_path / "db" / "oms-attest.pem"
    assert stat.S_IMODE(key.stat().st_mode) == 0o600
    assert "services: WorkspaceReconciler, SignalLedger" in "\n".join(describe(built))
    app = create_app(
        built.engine,
        identity=built.identity,
        collab=built.collab,
        extensions=built.extensions,
    )
    transport = httpx.ASGITransport(app=app, client=("127.0.0.1", 50000))
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(transport=transport, base_url="http://127.0.0.1") as http,
    ):
        assert (await http.get("/v1/marketplace/limits")).json()["abi"] == 1
        key_view = (await http.get("/v1/social/ledger/key")).json()
        assert "PRIVATE" not in str(key_view)
        assert (await http.get("/v1/copy/subscriptions")).status_code == 200
        assert (await http.get("/v1/track-records")).status_code == 200
        assert (await http.get("/v1/rooms")).status_code == 200
    built.close()
    # The same key is used again on the next start.
    again = build(config(tmp_path))
    ledger = next(e for e in again.extensions if isinstance(e, SignalLedger))
    assert ledger.attestor.public_key == key_view["public_key"]
    again.close()


def test_services_can_be_turned_off_and_are_checked(tmp_path: Path) -> None:
    off = {"enabled": False}
    built = build(config(tmp_path, collab=off, social=off, marketplace=off, track_records=off))
    assert built.extensions == []
    assert built.collab is None
    assert not (tmp_path / "db" / "oms-attest.pem").exists()
    built.close()
    no_copy = build(config(tmp_path, copy=off))
    assert CopyRouter not in [type(e) for e in no_copy.extensions]
    no_copy.close()
    custom = build(
        config(
            tmp_path,
            server={
                "database": str(tmp_path / "db" / "oms.sqlite"),
                "attestation_key_file": str(tmp_path / "keys" / "attest.pem"),
            },
            marketplace={
                "min_paper_trades": 3,
                "audit_symbol": "ETH-USDT",
                "audit_venue": "x",
                "max_audit_bars": 5_000,
                "max_fuel": 10_000_000_000,
            },
        )
    )
    market = next(e for e in custom.extensions if isinstance(e, Marketplace))
    assert market.settings.min_paper_trades == 3
    assert market.settings.audit_symbol == "ETH-USDT"
    assert (market.settings.max_audit_bars, market.settings.max_fuel) == (5_000, 10_000_000_000)
    assert (tmp_path / "keys" / "attest.pem").exists()
    custom.close()

    for tables, message in (
        ({"social": {"max_fill_s": 1}}, "unknown keys max_fill_s"),
        ({"marketplace": {"max_paper_drawdown": 1.5}}, "max_paper_drawdown"),
        ({"marketplace": {"min_audit_bars": 10}}, "min_audit_bars"),
        ({"marketplace": {"max_audit_bars": 100}}, "max_audit_bars"),
        ({"marketplace": {"max_fuel": 0}}, "max_fuel"),
        ({"marketplace": {"max_listings": 0}}, "max_listings"),
        ({"server": {"max_active_brackets": 0}}, "max_active_brackets"),
        ({"track_records": {"binance_url": "http://api.binance.com"}}, "https"),
        ({"collab": {"enabled": "yes"}}, "true or false"),
        ({"copy": {"interval": 1}}, "unknown keys interval"),
    ):
        with pytest.raises(ConfigError, match=message):
            build(config(tmp_path / "bad", **tables))


def test_the_example_configures_phase6() -> None:
    raw = load(Path(__file__).resolve().parents[1] / "oms.example.toml")
    for table in ("collab", "social", "marketplace", "copy", "track_records"):
        assert table in raw
