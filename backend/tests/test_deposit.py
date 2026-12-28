"""The citable package: what is in it, what it admits, and what must never leave the server."""

from __future__ import annotations

import csv
import hashlib
import io
import json
import typing
import zipfile

import pyarrow.parquet as pq
import pytest
from app import db
from app.db import connect
from app.main import app
from app.schemas import DepositMetadata
from app.services import deposit
from fastapi.testclient import TestClient

META = {
    "title": "Ships in port, 1912",
    "description": "Weekly lists.",
    "version": "1.1",
    "license": "CC-BY-4.0",
    "creators": [
        {"name": "Rossi, Ada", "affiliation": "University: X", "orcid": "0000-0002-1825-0097"},
        {"name": "Port Archive"},
    ],
    "keywords": ["shipping"],
    "columns": {"Tons": {"description": "Net register tonnage", "unit": "ton"}},
}


def _grid(rows):
    return {
        "rows": len(rows),
        "cols": len(rows[0]),
        "cells": [
            {"r": r, "c": c, "text": t} for r, row in enumerate(rows) for c, t in enumerate(row)
        ],
    }


def _table(
    pid,
    name,
    rows,
    *,
    confirmed=1,
    source="model:/srv/secret/checkpoints/ships-v2:native",
    meta="{}",
):
    with connect() as conn:
        page = conn.execute(
            "INSERT INTO pages(project_id, rel_path, abs_path, width, height, content_sha256, meta_json) "
            "VALUES (?, ?, ?, 10, 20, 'abc', ?)",
            (pid, name, f"/t/{pid}/{name}", meta),
        ).lastrowid
        block = conn.execute(
            "INSERT INTO blocks(page_id, label, prefill_source, confirmed) VALUES (?, 'Table', ?, ?)",
            (page, source, confirmed),
        ).lastrowid
        conn.execute(
            "INSERT INTO tables(block_id, grid_json) VALUES (?, ?)",
            (block, json.dumps(_grid(rows))),
        )
    return page


@pytest.fixture
def project():
    db.init_db()
    with connect() as conn:
        pid = conn.execute("INSERT INTO projects(name, root_dir) VALUES ('Lists', '/t')").lastrowid
    iiif = {
        "iiif": {
            "manifest": "https://lib.example.org/m",
            "canvas": "https://lib.example.org/c1",
            "rights": "https://creativecommons.org/publicdomain/mark/1.0/",
            "attribution": "Example Library",
        }
    }
    _table(
        pid,
        "a.png",
        [["Port", "Tons"], ["Havre", "1,200"], ["=Total", "12½"]],
        meta=json.dumps(iiif),
    )
    _table(
        pid,
        "/home/alice/private/b.png",
        [["Port", "Tons"], ["Genoa", "900"]],
        confirmed=0,
        source=None,
    )
    _table(pid, "c.png", [["Name", "Rank", "Age"], ["Smith", "Mate", "31"]])
    return pid


def _call(method, pid, path="", **options):
    with TestClient(app) as client:
        return client.request(method, f"/api/projects/{pid}/deposit{path}", **options)


def _package(pid, **params):
    assert _call("PUT", pid, json=META).status_code == 200
    r = _call("GET", pid, "/package", params=params)
    assert r.status_code == 200, r.text
    archive = zipfile.ZipFile(io.BytesIO(r.content))
    return {name.split("/", 1)[1]: archive.read(name) for name in archive.namelist()}


def _csv(raw):
    return list(csv.DictReader(io.StringIO(raw.decode("utf-8"))))


def test_the_package_holds_the_tables_their_pages_and_their_dictionary(project):
    files = _package(project, verified_only=False)
    package = json.loads(files["datapackage.json"])
    assert {"README.md", "CITATION.cff", "SHA256SUMS", "pages.csv", "datapackage.json"} < set(files)
    ships = next(r for r in package["resources"] if r["name"].endswith("port-tons"))
    rows = _csv(files[ships["path"]])
    assert [(r["Port"], r["Tons"], r["verified"]) for r in rows] == [
        ("Genoa", "900", "false"),
        ("Havre", "1,200", "true"),
        ("=Total", "12½", "true"),
    ]
    assert {r["page_id"] for r in rows} <= {r["page_id"] for r in _csv(files["pages.csv"])}
    tons = next(f for f in ships["schema"]["fields"] if f["name"] == "Tons")
    assert tons == {
        "name": "Tons",
        "type": "string",
        "description": "Net register tonnage",
        "unit": "ton",
    }
    assert ships["hash"] == "sha256:" + hashlib.sha256(files[ships["path"]]).hexdigest()
    parquet = pq.read_table(
        io.BytesIO(files[ships["path"].replace(".csv", ".parquet")])
    ).to_pylist()
    assert parquet[2]["Tons"] == "12½" and parquet[0]["verified"] is False
    for line in files["SHA256SUMS"].decode().splitlines():
        digest, name = line.split("  ")
        assert hashlib.sha256(files[name]).hexdigest() == digest


def test_it_says_what_was_verified_and_that_no_error_rate_is_known(project):
    files = _package(project, verified_only=False)
    made = json.loads(files["datapackage.json"])["provenance"]
    assert (made["tables"], made["tables_verified"]) == (3, 2)
    assert made["models"] == {"ships-v2": 2, "none (entered by hand)": 1}
    assert made["error_rate_audit"]["performed"] is False
    readme = files["README.md"].decode()
    assert "2 of 3 tables were confirmed" in readme and deposit.NO_AUDIT in readme
    assert (
        "https://lib.example.org/m — Example Library — rights: https://creativecommons.org"
        in readme
    )
    assert "`Rank`" in readme  # not described: said, not hidden


def test_by_default_only_verified_tables_go_in(project):
    files = _package(project)
    assert json.loads(files["datapackage.json"])["provenance"]["tables"] == 2
    assert b"Genoa" not in b"".join(files.values())


def test_only_the_chosen_series(project):
    with TestClient(app) as client:
        items = client.get(f"/api/projects/{project}/table-series").json()["items"]
    crew = next(i["id"] for i in items if "Rank" in i["columns"])
    files = _package(project, series=[crew])
    assert len([n for n in files if n.endswith(".csv")]) == 2
    assert len(_csv(files["pages.csv"])) == 1
    assert _call("GET", project, "/package", params={"series": ["nope"]}).status_code == 404


def test_no_path_or_address_of_the_server_leaves_with_it(project):
    everything = b"".join(_package(project, verified_only=False).values())
    for secret in (b"/srv/", b"/home/", b"alice", b"/t/", b"testserver"):
        assert secret not in everything, secret


def test_the_citation_survives_awkward_text(project):
    yaml = pytest.importorskip("yaml")
    cff = yaml.safe_load(_package(project)["CITATION.cff"])
    assert cff["title"] == "Ships in port, 1912" and cff["license"] == "CC-BY-4.0"
    assert cff["authors"][0] == {
        "family-names": "Rossi",
        "given-names": "Ada",
        "affiliation": "University: X",
        "orcid": "https://orcid.org/0000-0002-1825-0097",
    }
    assert cff["authors"][1] == {"name": "Port Archive"}


def test_a_package_needs_a_title_an_author_and_a_table(project):
    assert _call("GET", project).json()["title"] == "Lists"
    r = _call("GET", project, "/package", headers={"Accept-Language": "fr"})
    assert r.status_code == 409 and "auteur" in r.json()["detail"]
    with connect() as conn:
        conn.execute("UPDATE blocks SET confirmed=0")
    _call("PUT", project, json=META)
    assert _call("GET", project, "/package").status_code == 409


def test_the_description_is_kept_and_checked(project):
    _call("PUT", project, json=META)
    assert _call("GET", project).json() == {
        **META,
        "creators": [META["creators"][0], {"name": "Port Archive", "affiliation": "", "orcid": ""}],
    }
    assert _call("PUT", project, json={**META, "license": "MIT"}).status_code == 422
    assert (
        _call("PUT", project, json={**META, "creators": [{"name": "A", "orcid": "12"}]}).status_code
        == 422
    )
    assert _call("GET", 999999).status_code == 404


def test_the_licences_offered_are_the_ones_the_package_can_name():
    offered = typing.get_args(
        typing.get_args(DepositMetadata.model_fields["license"].annotation)[0]
    )
    assert set(offered) == set(deposit.LICENSES)


def test_deposit_build_scans_project_tables_once_and_reads_selected_block_ids(
    project, monkeypatch, tmp_path
):
    from app.adapters import pages as pagestore

    with TestClient(app) as client:
        items = client.get(f"/api/projects/{project}/table-series").json()["items"]
    crew = next(i["id"] for i in items if "Rank" in i["columns"])
    assert _call("PUT", project, json=META).status_code == 200

    pt_calls = 0
    fetched_batches: list[list[int]] = []
    orig_pt = pagestore.project_tables
    orig_bg = pagestore.table_grids_by_block_ids

    def spy_pt(*args, **kwargs):
        nonlocal pt_calls
        pt_calls += 1
        return orig_pt(*args, **kwargs)

    def spy_bg(block_ids):
        fetched_batches.append(list(block_ids))
        return orig_bg(block_ids)

    monkeypatch.setattr(pagestore, "project_tables", spy_pt)
    monkeypatch.setattr(pagestore, "table_grids_by_block_ids", spy_bg)

    archive_path = deposit.build(
        project,
        tmp_path,
        series_ids=[crew],
        continuations=True,
        verified_only=False,
    )
    assert archive_path.exists()
    assert pt_calls == 1
    assert len(fetched_batches) == 1
    assert len(fetched_batches[0]) == 1
