"""Page metadata inferred from the archive's file name.

The reference corpus's scans come with a name that already encodes masthead, issue number and
page — `LSI_17186_015.tif` = index page, no. 17,186, page 15 — that is, exactly the fields the
page registry keeps in `issue_no`, `page_no` and `page_type`.

The issue's date is **not** inferred from the file name and must never be taken from EXIF: that
is when the archive was digitised (2018 for the current corpus), not the newspaper's date. It
ends up in `meta_json.scan_date`, where it is useful data and does not pollute the split by
year; `issue_date` stays empty until it is read from the masthead or filled in by hand.

The page type is not a decoration: it decides which annotation recipe applies. Index pages are a
single wide table (→ `Table` + OTSL), those of the Voyage Supplement are parallel columns of
ship entries (→ `Column` + `List-item`, no OTSL).
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from pathlib import Path

# Recognised masthead prefixes → page type.
PAGE_TYPES: dict[str, str] = {
    "LSI": "index",
    "LSIVS": "voyage-supplement",
}

# `PREFIX_number_page` with any extension. The longest prefix wins (LSIVS before LSI), which the
# explicit search below guarantees.
_PATTERN = re.compile(r"^(?P<prefix>[A-Za-z]+)[_-](?P<issue>\d+)[_-](?P<page>\d+)$")


@dataclass(frozen=True)
class FileMeta:
    """What the file name says with certainty. Unknown fields are None."""

    issue_no: str | None = None
    page_no: str | None = None
    page_type: str | None = None
    publication: str | None = None

    def as_updates(self) -> dict[str, str]:
        """Only the fields that have a value, ready for a partial UPDATE."""
        return {
            key: value
            for key, value in (
                ("issue_no", self.issue_no),
                ("page_no", self.page_no),
                ("page_type", self.page_type),
            )
            if value
        }


def parse_filename(name: str | Path) -> FileMeta:
    """Extract masthead, number and page from the file name. Tolerant: never an exception."""
    stem = Path(str(name)).stem
    match = _PATTERN.match(stem)
    if not match:
        return FileMeta()

    prefix = match.group("prefix").upper()
    # Leading zeros are the archive's pagination, not part of the number.
    issue_no = match.group("issue").lstrip("0") or "0"
    page_no = match.group("page").lstrip("0") or "0"
    return FileMeta(
        issue_no=issue_no,
        page_no=page_no,
        page_type=PAGE_TYPES.get(prefix),
        publication=prefix,
    )
