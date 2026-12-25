"""The launcher (scripts/start.sh) beside another program on one of its ports.

What answers on a port of the launcher may be anyone's program: it must not get the
administrator's token, and the page or tools it serves must not pass for the app. The real services
do not run here: a stand-in for ``uv`` plays them. ``start.sh --self-test`` starts the real ones.
"""

from __future__ import annotations

import os
import socket
import stat
import subprocess
import threading
import time
from pathlib import Path

import pytest

START = Path(__file__).resolve().parents[1] / "start.sh"

STAND_IN = """#!/usr/bin/env bash
# Plays `uv`: an OMS that cannot have its port says so and ends, a little later than it began.
case "$*" in
  *quantterminal-oms*)
    touch "$QT_HOME/started"
    sleep 2
    echo "address in use" >&2
    exit 1
    ;;
  *DataLake*) touch "${@: -1}" ;;
esac
"""


class Listener:
    """Another program on a port: it answers every request with 200 and keeps what it was sent."""

    def __init__(self, port: int = 0) -> None:
        self.received = b""
        self._socket = socket.create_server(("127.0.0.1", port))
        self.port: int = self._socket.getsockname()[1]
        threading.Thread(target=self._answer, daemon=True).start()

    def _answer(self) -> None:
        while True:
            try:
                connection, _ = self._socket.accept()
            except OSError:
                return
            with connection:
                connection.settimeout(1)
                try:
                    self.received += connection.recv(65_536)
                    connection.sendall(b"HTTP/1.1 200 OK\\r\\nContent-Length: 2\\r\\n\\r\\nok")
                except OSError:
                    pass

    def close(self) -> None:
        self._socket.close()


def free_port() -> int:
    with socket.create_server(("127.0.0.1", 0)) as free:
        port: int = free.getsockname()[1]
        return port


@pytest.fixture
def launcher(tmp_path: Path) -> dict[str, str]:
    """The environment of a launch with a home and ports of its own and the stand-in for uv."""
    tools = tmp_path / "bin"
    tools.mkdir()
    (tools / "uv").write_text(STAND_IN)
    (tools / "uv").chmod(0o755)
    ports = {
        name: str(free_port())
        for name in ("QT_OMS_PORT", "QT_WEB_PORT", "QT_MCP_PORT", "QT_OMS_MCP_PORT")
    }
    kept = {k: v for k, v in os.environ.items() if not k.startswith("QT_")}
    return {
        **kept,
        **ports,
        "QT_HOME": str(tmp_path / "home"),
        "PATH": f"{tools}:{os.environ['PATH']}",
    }


def start(env: dict[str, str], *options: str) -> subprocess.Popen[str]:
    return subprocess.Popen(
        ["bash", str(START), *options],
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )


@pytest.mark.parametrize(
    "variable", ["QT_OMS_PORT", "QT_WEB_PORT", "QT_MCP_PORT", "QT_OMS_MCP_PORT"]
)
def test_a_port_in_use_stops_the_launcher_before_anything_starts(
    launcher: dict[str, str], variable: str
) -> None:
    other = Listener()
    try:
        output, _ = start({**launcher, variable: str(other.port)}).communicate(timeout=60)
    finally:
        other.close()
    assert f"port {other.port} is already in use" in output
    assert variable in output
    assert not (Path(launcher["QT_HOME"]) / "started").exists()
    assert b"Bearer" not in other.received


def test_a_program_that_takes_the_port_later_never_gets_the_token(
    launcher: dict[str, str],
) -> None:
    process = start(launcher, "--no-mcp")
    started = Path(launcher["QT_HOME"]) / "started"
    deadline = time.monotonic() + 30
    while not started.exists():
        assert time.monotonic() < deadline
        assert process.poll() is None
        time.sleep(0.02)
    other = Listener(int(launcher["QT_OMS_PORT"]))
    try:
        output, _ = process.communicate(timeout=60)
    finally:
        other.close()
    assert process.returncode == 1
    assert "oms stopped before it was ready" in output
    assert "address in use" in output  # the end of its log
    token = (Path(launcher["QT_HOME"]) / "oms.token").read_text().strip()
    assert token.encode() not in other.received


def test_secrets_are_private_files(launcher: dict[str, str]) -> None:
    start(launcher).communicate(timeout=60)
    home = Path(launcher["QT_HOME"])
    tokens = {name: (home / name).read_text().strip() for name in ("oms.token", "mcp.token")}
    assert len(set(tokens.values())) == 2
    assert all(len(token) >= 32 for token in tokens.values())
    for name in tokens:
        assert stat.S_IMODE((home / name).stat().st_mode) == 0o600
