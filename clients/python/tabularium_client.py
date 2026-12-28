"""Read a Tabularium instance from a script.

One file, standard library only: copy it next to your script.

    from tabularium_client import Tabularium

    tab = Tabularium("https://tabularium.example.org")   # token in TABULARIUM_TOKEN
    for table in tab.tables(3):
        print(table["id"], table["columns"], table["rows"])
    rows = tab.rows(3, table["id"])                      # a list of dicts
    tab.download_table(3, table["id"], "ships.parquet")

Create the token in Settings > Account > API tokens. Keep it out of the script: whoever has
it reads what you can read.
"""

from __future__ import annotations

import csv
import io
import json
import os
from pathlib import Path
from typing import Any
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import Request, urlopen


class TabulariumError(RuntimeError):
    """The server refused; `status` is the HTTP code, the text is what the server says."""

    def __init__(self, status: int, message: str):
        super().__init__(f"{message} (HTTP {status})")
        self.status = status


class Tabularium:
    def __init__(self, url: str, token: str | None = None, timeout: float = 300):
        self.url = url.rstrip("/")
        self.token = token or os.environ.get("TABULARIUM_TOKEN", "")
        self.timeout = timeout

    def request(self, method: str, path: str, body: Any = None, **params: Any) -> bytes:
        """Any route of the API, `path` starting with /api. A list repeats its parameter."""
        query = {
            k: str(v).lower() if isinstance(v, bool) else v
            for k, v in params.items()
            if v is not None
        }
        request = Request(
            self.url + path + (f"?{urlencode(query, doseq=True)}" if query else ""),
            method=method,
            data=None if body is None else json.dumps(body).encode(),
            headers={
                "Accept-Language": "en",
                **({} if body is None else {"Content-Type": "application/json"}),
            },
        )
        if self.token:
            # Unredirected: a redirect to another host must not receive the token.
            request.add_unredirected_header("Authorization", f"Bearer {self.token}")
        try:
            with urlopen(request, timeout=self.timeout) as response:
                return response.read()
        except HTTPError as error:
            text = error.read().decode("utf-8", "replace")
            try:
                detail = json.loads(text)["detail"]
            except (ValueError, KeyError, TypeError):
                detail = text[:200] or error.reason
            raise TabulariumError(
                error.code, detail if isinstance(detail, str) else json.dumps(detail)
            ) from None

    def get(self, path: str, **params: Any) -> Any:
        return json.loads(self.request("GET", path, **params))

    def projects(self) -> list[dict]:
        """The projects you own or that are shared with you."""
        return self.get("/api/projects")["items"]

    def pages(self, project: int) -> list[dict]:
        return self.get(f"/api/projects/{project}/pages")["items"]

    def search(self, project: int, query: str, **params: Any) -> dict:
        """Passages of the project's text, as in the Search tab."""
        return self.get(f"/api/projects/{project}/search", q=query, **params)

    def tables(self, project: int, verified_only: bool = False) -> list[dict]:
        """The assembled tables: `id`, `columns`, and how many tables, pages and rows they gather."""
        return self.get(f"/api/projects/{project}/table-series", verified_only=verified_only)[
            "items"
        ]

    def rows(
        self, project: int, table: str, verified_only: bool = False, continuations: bool = True
    ) -> list[dict]:
        """One assembled table, each row a dict: origin columns first, then the columns as printed.

        Every value is text, as transcribed.
        """
        raw = self.request(
            "GET",
            f"/api/projects/{project}/table-series/{table}/export",
            format="csv",
            verified_only=verified_only,
            continuations=continuations,
        )
        return list(csv.DictReader(io.StringIO(raw.decode("utf-8"), newline="")))

    def download_table(
        self,
        project: int,
        table: str,
        path: str | Path,
        verified_only: bool = False,
        continuations: bool = True,
    ) -> Path:
        """One assembled table as Excel, Parquet or CSV, by the extension of `path`."""
        path = Path(path)
        path.write_bytes(
            self.request(
                "GET",
                f"/api/projects/{project}/table-series/{table}/export",
                format=path.suffix.lstrip(".").lower(),
                verified_only=verified_only,
                continuations=continuations,
            )
        )
        return path

    def download_deposit(self, project: int, path: str | Path, verified_only: bool = True) -> Path:
        """The citable package: CSV and Parquet, pages, column dictionary, citation, checksums."""
        path = Path(path)
        path.write_bytes(
            self.request(
                "GET", f"/api/projects/{project}/deposit/package", verified_only=verified_only
            )
        )
        return path
