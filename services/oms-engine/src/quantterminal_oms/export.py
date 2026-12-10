"""Account-linked data export: an account's brackets and positions as canonical files.

The files are written by the SDK's :class:`quantterminal.DataLake`, so they follow the same
interchange contract (``schemas/INTERCHANGE.md``) as every other export: the browser lake, the
``quantterminal`` CLI and both SDKs import them as they are.
"""

from __future__ import annotations

import tempfile
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

from quantterminal import BracketOrder, DataLake, PortfolioPosition, PrimitiveKind
from quantterminal.interchange import ExportFormat, check_format

AccountTable = Literal["brackets", "positions"]

KINDS: dict[AccountTable, PrimitiveKind] = {
    "brackets": PrimitiveKind.BRACKET_ORDER,
    "positions": PrimitiveKind.PORTFOLIO_POSITION,
}
SUFFIXES: dict[ExportFormat, str] = {"parquet": ".parquet", "csv": ".csv", "arrow": ".arrow"}
MEDIA_TYPES: dict[ExportFormat, str] = {
    "parquet": "application/vnd.apache.parquet",
    "csv": "text/csv",
    "arrow": "application/vnd.apache.arrow.file",
}


@dataclass(frozen=True)
class AccountExport:
    filename: str
    media_type: str
    rows: int
    content: bytes


def export_account(
    account_id: str,
    table: AccountTable,
    rows: Sequence[BracketOrder] | Sequence[PortfolioPosition],
    format: str = "parquet",
) -> AccountExport:
    """Encodes ``rows`` (the account's brackets or positions) as one Parquet, CSV or Arrow file.

    Every row is validated on the way in; one invalid row refuses the whole export."""
    fmt = check_format(format)
    kind = KINDS[table]
    for row in rows:
        if row.account_id != account_id:
            raise ValueError(f"{type(row).__name__} of account {row.account_id} in {account_id}")
    with tempfile.TemporaryDirectory(prefix="qt-oms-export-") as scratch:
        target = Path(scratch) / f"export{SUFFIXES[fmt]}"
        with DataLake() as lake:
            lake.ingest(rows)
            result = lake.export(kind, target, format=fmt)
        content = target.read_bytes()
    safe = "".join(c if c.isalnum() or c in "-_." else "_" for c in account_id)
    return AccountExport(
        filename=f"{safe}-{table}{SUFFIXES[fmt]}",
        media_type=MEDIA_TYPES[fmt],
        rows=result.rows,
        content=content,
    )
