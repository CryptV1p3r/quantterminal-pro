"""Fails when the repository holds something that looks like a real key, token or password.

    uv run scripts/check_secrets.py             # every file Git tracks or would add
    uv run scripts/check_secrets.py --history   # every version of every file on every branch

It looks for the key formats of common services, private key blocks, wallet recovery phrases,
passwords inside addresses, random-looking values given to a name such as ``api_key``, and files
that hold secrets by their name. A finding names the place and the kind, never the value: the
output of this check is public wherever the repository is.

A value that only looks secret belongs in ``PUBLIC`` as the first 16 digits of its SHA-256, with
the reason. Made-up values in tests say so themselves: ``test``, ``example`` or ``0123456789``.
"""

from __future__ import annotations

import hashlib
import math
import re
import subprocess
import sys
from collections import Counter
from collections.abc import Iterator
from dataclasses import dataclass
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

PUBLIC = {
    "5ba1ed8425baaa72": "API key of the signing example in Binance's documentation",
    "23e9efa3ced6e70c": "secret of the signing example in Binance's documentation",
}

SECRET_FILES = re.compile(
    r"(^|/)(\.env(\..+)?|id_(rsa|dsa|ecdsa|ed25519)|.+\.(pem|key|p12|pfx|jks|keystore|token)"
    r"|.+\.sqlite3?(-wal|-shm)?|.+\.state\.json)$",
    re.IGNORECASE,
)

FORMATS = {
    "AWS access key": r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b",
    "GitHub token": r"\bgh[pousr]_[A-Za-z0-9]{30,}|\bgithub_pat_[A-Za-z0-9_]{30,}",
    "Anthropic or OpenAI key": r"\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{24,}",
    "Slack token or webhook": r"\bxox[abeprs]-[A-Za-z0-9-]{10,}|hooks\.slack\.com/services/T\w+",
    "Google key": r"\bAIza[0-9A-Za-z_-]{35}|\bGOCSPX-[A-Za-z0-9_-]{20,}",
    "Stripe key": r"\b[srp]k_live_[A-Za-z0-9]{16,}|\bwhsec_[A-Za-z0-9]{20,}",
    "CoinGecko key": r"\bCG-[A-Za-z0-9]{20,}\b",
    "npm or PyPI token": r"\bnpm_[A-Za-z0-9]{36}\b|\bpypi-[A-Za-z0-9_-]{50,}",
    "Telegram bot token": r"\b\d{8,10}:AA[A-Za-z0-9_-]{33}\b",
    "Discord webhook": r"discord(?:app)?\.com/api/webhooks/\d+/[\w-]+",
    "private key": r"-----BEGIN (?:[A-Z]+ )*PRIVATE KEY(?: BLOCK)?-----\s*[A-Za-z0-9+/=]{16}",
    "signed token (JWT)": r"\beyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]{10,}",
    "password in an address": r"\b[a-z][a-z0-9+.-]*://[^\s/:@\"'`<>{}$]+:[^\s/@\"'`<>{}$]+@[\w.-]+",
    "wallet recovery phrase": r"(?i:mnemonic|(?:seed|recovery)[ _-]?phrase)\W{1,6}"
    r"(?:[a-z]{3,8} ){11,23}[a-z]{3,8}\b",
}
PATTERNS = {kind: re.compile(pattern) for kind, pattern in FORMATS.items()}

_NAME = (
    r"[\w-]*(?:api[_-]?key|private[_-]?key|agent[_-]?key|secret|passw(?:or)?d|passphrase|token)"
    r"[\w-]*"
)
# `api_key = "…"`, `"api_key": "…"`, `apiKey: '…'`, and `API_KEY=…` as an environment file has it.
NAMED = re.compile(
    rf"(?i)\b{_NAME}[\"']?\s*(?:=|:|=>)\s*(?:Bearer\s+)?[\"'`]([^\s\"'`]{{16,}})[\"'`]"
)
ENVIRONMENT = re.compile(rf"(?im)^\s*(?:export\s+)?{_NAME}=([^\s\"'`$<(]{{16,}})\s*$")
MADE_UP = re.compile(r"(?i)test|example|0123456789")
ENTROPY_BITS = 3.2
"""A random key of 16 characters has at least this much per character; words and paths have less
variety, or no digits."""


@dataclass(frozen=True, order=True)
class Finding:
    path: str
    line: int
    kind: str

    def __str__(self) -> str:
        return f"{self.path}:{self.line}: {self.kind}" if self.line else f"{self.path}: {self.kind}"


def _entropy(text: str) -> float:
    return -sum(n / len(text) * math.log2(n / len(text)) for n in Counter(text).values())


def _random_looking(value: str) -> bool:
    return (
        MADE_UP.search(value) is None
        and re.search(r"\d", value) is not None
        and re.search(r"[A-Za-z]", value) is not None
        and re.fullmatch(r"[A-Za-z0-9+/=_.:~-]+", value) is not None
        and _entropy(value) >= ENTROPY_BITS
    )


def _is_public(value: str) -> bool:
    return hashlib.sha256(value.encode()).hexdigest()[:16] in PUBLIC


def findings_in(path: str, data: bytes) -> list[Finding]:
    """What looks secret in one file."""
    found = (
        {Finding(path, 0, "a file that holds secrets by its name")}
        if SECRET_FILES.search(path)
        else set()
    )
    if b"\0" in data[:8000]:
        return sorted(found)
    text = data.decode("utf-8", "replace")

    def at(start: int, kind: str) -> None:
        found.add(Finding(path, text.count("\n", 0, start) + 1, kind))

    for kind, pattern in PATTERNS.items():
        for match in pattern.finditer(text):
            if not _is_public(match[0]):
                at(match.start(), kind)
    for pattern in (NAMED, ENVIRONMENT):
        for match in pattern.finditer(text):
            if _random_looking(match[1]) and not _is_public(match[1]):
                at(match.start(1), "a random-looking value with the name of a secret")
    return sorted(found)


def _git(*args: str, stdin: bytes | None = None) -> bytes:
    return subprocess.run(
        ["git", "-C", str(ROOT), *args], input=stdin, capture_output=True, check=True
    ).stdout


def files() -> Iterator[tuple[str, bytes]]:
    """The files as they are now: tracked ones and those Git would add."""
    names = (
        _git("ls-files", "-z", "--cached", "--others", "--exclude-standard").decode().split("\0")
    )
    for name in sorted({n for n in names if n}):
        file = ROOT / name
        if file.is_file() and not file.is_symlink():
            yield name, file.read_bytes()


def history() -> Iterator[tuple[str, bytes]]:
    """Every version of every file that a branch or tag still reaches."""
    names: dict[str, str] = {}
    for line in _git("rev-list", "--all", "--objects").decode("utf-8", "replace").splitlines():
        object_id, _, name = line.partition(" ")
        if name:
            names.setdefault(object_id, name)
    answer = _git("cat-file", "--batch", stdin="\n".join(names).encode())
    at = 0
    while at < len(answer):
        end = answer.index(b"\n", at)
        object_id, kind, size = answer[at:end].decode().split()
        at = end + 1 + int(size) + 1
        if kind == "blob":
            yield names[object_id], answer[end + 1 : at - 1]


def main(argv: list[str]) -> int:
    if argv not in ([], ["--history"]):
        print(__doc__, file=sys.stderr)
        return 2
    count = 0
    found: set[Finding] = set()
    for name, data in history() if argv else files():
        count += 1
        found.update(findings_in(name, data))
    for finding in sorted(found):
        print(finding, file=sys.stderr)
    if found:
        print(
            f"{len(found)} possible secrets. Remove them. A real key that was pushed is known to "
            "others: cancel it where it was made.",
            file=sys.stderr,
        )
        return 1
    print(f"No secrets in {count} files.")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
