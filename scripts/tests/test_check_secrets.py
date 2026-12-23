"""The check for secrets: what it must find, what it must leave alone, and that it never prints one.

Every key here is made up when the test runs. Written out, this file would be a finding itself,
and GitHub would refuse the push.
"""

from __future__ import annotations

import random
import string
import subprocess

import check_secrets
import pytest
from check_secrets import findings_in

RANDOM = random.Random(7)
LETTERS = string.ascii_letters + string.digits


def made(length: int, alphabet: str = LETTERS) -> str:
    return "".join(RANDOM.choice(alphabet) for _ in range(length))


def kinds(text: str, path: str = "src/app.py") -> list[str]:
    return [f.kind for f in findings_in(path, text.encode())]


NAMED = "a random-looking value with the name of a secret"
WORDS = " ".join(["ocean", "travel", "simple", "garden"] * 3)


@pytest.mark.parametrize(
    ("text", "kind"),
    [
        ("key = " + "AKIA" + made(16, string.ascii_uppercase + string.digits), "AWS access key"),
        ("gh" + "p_" + made(36), "GitHub token"),
        ("sk-" + "ant-" + made(40), "Anthropic or OpenAI key"),
        ("AI" + "za" + made(35), "Google key"),
        ("CG-" + made(24), "CoinGecko key"),
        ("12345678:" + "AA" + made(33), "Telegram bot token"),
        ("-----BEGIN " + "PRIVATE KEY-----\n" + made(64), "private key"),
        ("-----BEGIN EC " + "PRIVATE KEY-----\n" + made(64), "private key"),
        ("https://rodeo:" + made(10) + "@db.site.org/x", "password in an address"),
        ("mnemonic = '" + WORDS + "'", "wallet recovery phrase"),
        ("seed phrase: " + WORDS, "wallet recovery phrase"),
        ('BINANCE_API_KEY = "' + made(64) + '"', NAMED),
        ('{"apiKey": "' + made(40) + '"}', NAMED),
        ("const agentKey = '0x" + made(64, "0123456789abcdef") + "';", NAMED),
        ("export QT_BINANCE_SECRET=" + made(64), NAMED),
        ('password = "' + "T9" + made(18) + '"', NAMED),
    ],
)
def test_real_looking_secrets_are_found(text: str, kind: str) -> None:
    assert kinds(text) == [kind]


@pytest.mark.parametrize(
    "text",
    [
        'api_key_env = "QT_BINANCE_KEY"',
        'token_file = "~/.quantterminal/daemon.token"',
        'TOKEN = "test-token-0123456789abcdef"',
        'TOKEN_FILE="$QT_HOME/oms.token"',
        'private_key = "0x' + "11" * 32 + '"',
        'strategy_hash = "' + made(64, "0123456789abcdef") + '"',
        "token_file = Path(config.directory) / name_of_the_file_2026",
        "http://127.0.0.1:8710/v1/me",
        "wss://data-stream.binance.vision:443/stream?streams=btcusdt@aggTrade",
        "`-----BEGIN " + "PRIVATE KEY-----` starts such a file",
        "This mnemonic is easy to remember because it is short and it sounds like a rhyme",
    ],
)
def test_names_paths_and_made_up_values_are_left_alone(text: str) -> None:
    assert kinds(text) == []


@pytest.mark.parametrize(
    "path",
    [
        ".env",
        "apps/web/.env.local",
        "oms.token",
        "keys/vapid.pem",
        "wallet.KEY",
        "data/oms.sqlite-wal",
        "id_ed25519",
    ],
)
def test_files_that_hold_secrets_are_found_by_name(path: str) -> None:
    assert kinds("", path) == ["a file that holds secrets by its name"]


@pytest.mark.parametrize(
    "path", ["src/secret.ts", "docs/vapid.pem.md", "src/tokens.py", "keys.json"]
)
def test_other_files_are_not_refused_by_name(path: str) -> None:
    assert kinds("", path) == []


def test_a_finding_names_the_line_and_never_the_value() -> None:
    value = made(40)
    [finding] = findings_in("a.toml", f'x = 1\n\napi_secret = "{value}"\n'.encode())
    assert str(finding) == f"a.toml:3: {NAMED}"
    assert value not in repr(finding)


def test_git_ignores_every_file_the_check_refuses() -> None:
    names = [
        ".env",
        ".env.local",
        "a.pem",
        "a.key",
        "a.p12",
        "a.pfx",
        "a.jks",
        "a.keystore",
        "a.token",
    ]
    names += ["a.sqlite", "a.sqlite3", "a.sqlite-wal", "paper.state.json", "id_rsa", "id_ed25519"]
    assert all(check_secrets.SECRET_FILES.search(name) for name in names)
    root = check_secrets.ROOT
    asked = subprocess.run(
        ["git", "-C", str(root), "check-ignore", "--no-index", *names],
        capture_output=True,
        text=True,
        check=True,
    )
    assert asked.stdout.split() == names


def test_the_repository_is_clean(capsys: pytest.CaptureFixture[str]) -> None:
    assert check_secrets.main([]) == 0
    assert capsys.readouterr().out.startswith("No secrets in ")
