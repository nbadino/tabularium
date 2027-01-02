"""The assembled tables of a project as a package that can be published and cited.

A ZIP for a data repository (Zenodo, Dataverse, a university's own): each table as CSV and
Parquet, the list of the source pages, the column dictionary as a Frictionless `datapackage.json`,
a README, a CITATION.cff and the checksums. It says how the data was made and how much of it a
person verified; what is not known is written as not known (R5), never left out.

The scans are not in it: their rights belong to whoever holds them. Neither are user names,
server addresses or paths.
"""

from __future__ import annotations

import csv
import hashlib
import json
import re
import unicodedata
import zipfile
from collections import Counter
from datetime import date
from fractions import Fraction
from pathlib import Path, PurePosixPath, PureWindowsPath
from typing import Any

from .. import config
from ..adapters import cell_values as cellvaluestore
from ..adapters import pages as pagestore
from ..adapters import projects as projectstore
from ..adapters import runs as runstore
from ..domain import entities as entity_domain
from ..domain import table_series as domain
from ..domain import values as value_domain
from ..errors import AppError
from . import entities as entity_service
from . import quality_audit, risk_control, table_series, value_layer
from .table_checks import check_grid

_NUMERIC_RULE_TYPES = frozenset({"number", "money", "quantity"})

LICENSES = {
    "CC-BY-4.0": "https://creativecommons.org/licenses/by/4.0/",
    "CC-BY-SA-4.0": "https://creativecommons.org/licenses/by-sa/4.0/",
    "CC0-1.0": "https://creativecommons.org/publicdomain/zero/1.0/",
    "ODbL-1.0": "https://opendatacommons.org/licenses/odbl/1-0/",
}
DEFAULTS: dict[str, Any] = {
    "title": "",
    "description": "",
    "version": "1.0",
    "license": None,
    "creators": [],
    "keywords": [],
    "columns": {},
}
# Columns before those of the table: (name, type, description).
ORIGIN = (
    ("page_id", "integer", "Source page, as listed in pages.csv"),
    ("table_id", "integer", "Table the row comes from; one page can hold several"),
    ("table_row", "integer", "Row number inside that table, from 1, header included"),
    ("verified", "boolean", "Whether a person confirmed this table against the scan"),
)
PAGES = (
    ("page_id", "integer", "Identifier used in the tables"),
    ("source_file", "string", "File name of the scan"),
    ("source_page", "integer", "Page inside the file, from 1, when the file is a PDF"),
    ("page_no", "string", "Page number as printed or as given by the library"),
    ("issue_date", "string", "Date of the issue, when it was recorded"),
    ("width", "integer", "Width of the image, in pixels"),
    ("height", "integer", "Height of the image, in pixels"),
    ("sha256", "string", "SHA-256 of the source file"),
    ("iiif_manifest", "string", "IIIF manifest the page was imported from"),
    ("iiif_canvas", "string", "IIIF canvas of the page"),
    ("rights", "string", "Rights statement the library gives for the image"),
)
AUDIT_COLUMNS = (
    ("audit_id", "integer", "Identifier of the closed quality audit"),
    ("stratum", "string", "Sampling stratum (__empty__ isolates blank cells)"),
    ("block_id", "integer", "Table block identifier at draw time"),
    ("page_id", "integer", "Source page identifier"),
    ("r", "integer", "Zero-based row index inside the table grid"),
    ("c", "integer", "Zero-based column index inside the table grid"),
    ("column_name", "string", "Column header name"),
    ("issue_date", "string", "Issue date of the source page, when recorded"),
    ("text_at_draw", "string", "Dataset cell transcription frozen when the sample was drawn"),
    ("reading", "string", "Independent blind reading entered by the auditor"),
    ("illegible", "boolean", "Whether the auditor marked the print illegible"),
    ("verdict", "string", "Settlement outcome (match, dataset_wrong, auditor_misread, ambiguous)"),
    ("read_at", "string", "UTC timestamp when the blind reading was recorded"),
)
ENTITIES_COLUMNS = (
    (
        "entity_id",
        "string",
        "Stable entity identifier matching *_entity_id columns (authority:id or entity:id)",
    ),
    ("kind", "string", "Entity kind (place, person, vessel, organization, commodity, other)"),
    ("canonical_name", "string", "Canonical name assigned in the project"),
    ("authority", "string", "External authority vocabulary (wikidata, geonames, viaf, custom)"),
    ("external_id", "string", "Identifier in the external authority"),
    ("notes", "string", "Editorial notes recorded for this entity"),
)
NO_AUDIT = (
    "No random sample of cells was checked against the scans, so the error rate is not known."
)


def get_metadata(project_id: int) -> dict[str, Any]:
    """What was typed last time; the project's name stands in for a title never given."""
    project = projectstore.get(project_id)
    saved = projectstore.settings_json(project_id).get("deposit")
    saved = saved if isinstance(saved, dict) else {}
    return {**DEFAULTS, "title": project["name"] if project else "", **saved}


def save_metadata(project_id: int, metadata: dict[str, Any]) -> dict[str, Any]:
    with projectstore.editing_settings(project_id) as settings:
        if settings is not None:
            settings["deposit"] = metadata
    return metadata


def _slug(text: str, limit: int = 40) -> str:
    plain = unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode().lower()
    return re.sub(r"[^a-z0-9]+", "-", plain).strip("-")[:limit].strip("-")


def _file_name(rel_path: str) -> str:
    """The path inside the archive; only the name of a file that was outside it."""
    if PurePosixPath(rel_path).is_absolute() or PureWindowsPath(rel_path).is_absolute():
        return re.split(r"[\\/]", rel_path)[-1]
    return rel_path.replace("\\", "/")


def _model(source: str | None, run_id: int | None, runs: dict[int, dict]) -> str:
    """The model that proposed a table, without the server path of a local checkpoint."""
    if not source:
        return "none (entered by hand)"
    if run_id and run_id not in runs:
        runs[run_id] = runstore.get(run_id) or {}
    run = runs.get(run_id or 0, {})
    name = run.get("model_name") or (
        source.split(":", 1)[1].rsplit(":", 1)[0] if source.startswith("model:") else source
    )
    name = re.split(r"[\\/]", name)[-1] if _file_name(name) != name.replace("\\", "/") else name
    adapter = run.get("adapter_id")
    return f"{name} ({adapter})" if adapter and adapter != name else name


class _Table:
    """One series on its way to disk."""

    def __init__(
        self,
        folder: Path,
        number: int,
        series: domain.Series,
        rules: dict[str, value_domain.ColumnRule] | None = None,
        entity_columns: dict[str, str] | None = None,
    ):
        titles = _slug("-".join(series.titles))
        self.name = f"table-{number:02d}" + (f"-{titles}" if titles else "")
        self.path = folder / f"{self.name}.csv"
        self.reserved = tuple(name for name, _, _ in ORIGIN)
        self.columns = domain.column_names(series.titles, series.tables[0].cols, self.reserved)
        self.active_rules = (
            {col: rules[col] for col in self.columns if col in rules} if rules else {}
        )
        self.active_entity_columns = (
            {col: entity_columns[col] for col in self.columns if col in entity_columns}
            if entity_columns
            else {}
        )
        self.needs_buffer = bool(self.active_rules or self.active_entity_columns)
        self.continuation_ids = {s.block_id for s in series.continuations}
        self.export_columns: list[str] = []
        for col in self.columns:
            self.export_columns.append(col)
            if col in self.active_rules:
                self.export_columns.append(f"{col}_value")
                self.export_columns.append(f"{col}_rule")
            if col in self.active_entity_columns:
                self.export_columns.append(f"{col}_entity")
                self.export_columns.append(f"{col}_entity_id")
        self.rows = self.tables = self.verified = 0
        self._buffered: list[tuple[dict[str, Any], value_domain.RowInput]] = []
        self._evaluated: list[dict[str, value_domain.EvaluatedCell]] = []
        self._resolved_entities: list[dict[str, tuple[str | None, str | None]]] = []
        self.used_entity_ids: set[int] = set()
        self._finalized = False
        with self.path.open("w", encoding="utf-8", newline="") as out:
            csv.writer(out).writerow([*self.reserved, *self.export_columns])

    def add(self, row: dict, shape: domain.Shape, grid: dict) -> None:
        verified = bool(row["confirmed"])
        self.tables += 1
        self.verified += verified
        width = len(self.columns)
        if not self.needs_buffer:
            with self.path.open("a", encoding="utf-8", newline="") as out:
                writer = csv.writer(out)
                for number, cells in domain.data_rows(shape, grid):
                    cells = (cells + [""] * width)[:width]
                    writer.writerow(
                        [row["page_id"], row["block_id"], number, str(verified).lower(), *cells]
                    )
                    self.rows += 1
            return
        block_id = int(row["block_id"])
        page_id = int(row["page_id"])
        is_cont = block_id in self.continuation_ids
        for number, cells, coords, raw_cells in domain.data_rows_with_coords(shape, grid):
            padded_cells = (cells + [""] * width)[:width]
            padded_coords = (coords + [(number - 1, idx) for idx in range(width)])[:width]
            padded_raw = (raw_cells + [""] * width)[:width]
            meta = {
                "page_id": page_id,
                "block_id": block_id,
                "table_row": number,
                "verified": verified,
                "cells": padded_cells,
            }
            self._buffered.append(
                (
                    meta,
                    value_domain.RowInput(
                        block_id=block_id,
                        page_id=page_id,
                        table_row=number,
                        issue_date=row.get("issue_date"),
                        is_continuation=is_cont,
                        cells=tuple(padded_cells),
                        coords=tuple(padded_coords),
                        raw_cells=tuple(padded_raw),
                    ),
                )
            )
            self.rows += 1

    def finalize(
        self,
        manual_values: dict[tuple[int, int, int], dict[str, Any]],
        confirmed_links: dict[tuple[str, str], dict[str, Any]] | None = None,
        entities_by_id: dict[int, dict[str, Any]] | None = None,
    ) -> None:
        if self._finalized or not self.needs_buffer:
            return
        if self.active_rules:
            self._evaluated = value_domain.evaluate_rows(
                self.columns,
                self.active_rules,
                [item[1] for item in self._buffered],
                manual_values,
            )
        else:
            self._evaluated = [{} for _ in self._buffered]
        links = confirmed_links or {}
        ents = entities_by_id or {}
        self._resolved_entities = []
        for meta, _ in self._buffered:
            resolved_row: dict[str, tuple[str | None, str | None]] = {}
            if self.active_entity_columns:
                for idx, col in enumerate(self.columns):
                    if col not in self.active_entity_columns:
                        continue
                    raw_text = meta["cells"][idx]
                    canon, ref = entity_domain.resolve_cell_entity(raw_text, col, links, ents)
                    resolved_row[col] = (canon, ref)
                    if canon is not None:
                        link = links.get((col, entity_domain.normalize_mention(raw_text)))
                        if link is not None and link.get("entity_id") is not None:
                            self.used_entity_ids.add(int(link["entity_id"]))
            self._resolved_entities.append(resolved_row)
        with self.path.open("a", encoding="utf-8", newline="") as out:
            writer = csv.writer(out)
            for (meta, _), eval_row, ent_row in zip(
                self._buffered, self._evaluated, self._resolved_entities
            ):
                record: list[Any] = [
                    meta["page_id"],
                    meta["block_id"],
                    meta["table_row"],
                    str(meta["verified"]).lower(),
                ]
                for idx, col in enumerate(self.columns):
                    record.append(meta["cells"][idx])
                    if col in self.active_rules:
                        cell = eval_row[col]
                        record.append(value_domain.format_value(cell.value))
                        record.append(cell.rule)
                    if col in self.active_entity_columns:
                        canon, ref = ent_row[col]
                        record.append(canon or "")
                        record.append(ref or "")
                writer.writerow(record)
        self._finalized = True

    def write_parquet(self) -> Path:
        import pyarrow as pa
        import pyarrow.csv as pacsv
        import pyarrow.parquet as pq

        kinds = {"integer": pa.int64(), "boolean": pa.bool_()}
        path = self.path.with_suffix(".parquet")
        if not self.needs_buffer:
            types = {name: kinds[kind] for name, kind, _ in ORIGIN} | {
                name: pa.string() for name in self.columns
            }
            reader = pacsv.open_csv(
                self.path, convert_options=pacsv.ConvertOptions(column_types=types)
            )
            with reader, pq.ParquetWriter(path, reader.schema) as out:
                for batch in reader:
                    out.write_batch(batch)
            return path

        schema_fields: list[tuple[str, pa.DataType]] = [
            (name, kinds[kind]) for name, kind, _ in ORIGIN
        ]
        for col in self.columns:
            schema_fields.append((col, pa.string()))
            rule = self.active_rules.get(col)
            if rule is not None:
                val_type = pa.float64() if rule.type in _NUMERIC_RULE_TYPES else pa.string()
                schema_fields.append((f"{col}_value", val_type))
                schema_fields.append((f"{col}_rule", pa.string()))
            if col in self.active_entity_columns:
                schema_fields.append((f"{col}_entity", pa.string()))
                schema_fields.append((f"{col}_entity_id", pa.string()))
        schema = pa.schema(schema_fields)
        data: dict[str, list[Any]] = {name: [] for name, _ in schema_fields}
        for (meta, _), eval_row, ent_row in zip(
            self._buffered, self._evaluated, self._resolved_entities
        ):
            data["page_id"].append(meta["page_id"])
            data["table_id"].append(meta["block_id"])
            data["table_row"].append(meta["table_row"])
            data["verified"].append(meta["verified"])
            for idx, col in enumerate(self.columns):
                data[col].append(meta["cells"][idx])
                rule = self.active_rules.get(col)
                if rule is not None:
                    cell = eval_row[col]
                    is_num = rule.type in _NUMERIC_RULE_TYPES
                    if cell.value is None:
                        data[f"{col}_value"].append(None)
                    elif isinstance(cell.value, Fraction):
                        data[f"{col}_value"].append(
                            float(cell.value)
                            if is_num
                            else value_domain.fraction_to_decimal_str(cell.value)
                        )
                    elif is_num:
                        data[f"{col}_value"].append(None)
                    else:
                        data[f"{col}_value"].append(str(cell.value))
                    data[f"{col}_rule"].append(cell.rule)
                if col in self.active_entity_columns:
                    canon, ref = ent_row[col]
                    data[f"{col}_entity"].append(canon)
                    data[f"{col}_entity_id"].append(ref)
        arrays = [pa.array(data[name], type=dtype) for name, dtype in schema_fields]
        pq.write_table(pa.Table.from_arrays(arrays, schema=schema), path)
        return path


def _write_pages(path: Path, project_id: int, page_ids: set[int]) -> list[dict[str, str]]:
    """The source pages; returns the library volumes among them, each once."""
    volumes: dict[str, dict[str, str]] = {}
    with path.open("w", encoding="utf-8", newline="") as out:
        writer = csv.writer(out)
        writer.writerow([name for name, _, _ in PAGES])
        for page in pagestore.sources(project_id, page_ids):
            try:
                origin = json.loads(page["meta_json"] or "{}").get("iiif") or {}
            except (ValueError, AttributeError):
                origin = {}
            if manifest := origin.get("manifest"):
                volumes.setdefault(
                    manifest,
                    {
                        "manifest": manifest,
                        "rights": origin.get("rights") or "",
                        "attribution": origin.get("attribution") or "",
                    },
                )
            writer.writerow(
                [
                    page["id"],
                    _file_name(page["rel_path"]),
                    page["pdf_page"] + 1 if page["pdf_page"] is not None else "",
                    page["page_no"] or "",
                    page["issue_date"] or "",
                    page["width"] or "",
                    page["height"] or "",
                    page["content_sha256"] or "",
                    origin.get("manifest", ""),
                    origin.get("canvas", ""),
                    origin.get("rights", ""),
                ]
            )
    return list(volumes.values())


def _write_audit_csv(path: Path, audit_entries: list[tuple[int, list[dict[str, Any]]]]) -> None:
    """Write frozen sample evidence of all matched closed quality audits."""
    with path.open("w", encoding="utf-8", newline="") as out:
        writer = csv.writer(out)
        writer.writerow([name for name, _, _ in AUDIT_COLUMNS])
        for audit_id, cells in audit_entries:
            for cell in cells:
                writer.writerow(
                    [
                        audit_id,
                        cell["stratum"],
                        cell["block_id"],
                        cell["page_id"],
                        cell["r"],
                        cell["c"],
                        cell["column_name"],
                        cell.get("issue_date") or "",
                        cell["text_at_draw"],
                        "" if cell.get("reading") is None else cell["reading"],
                        "true" if cell.get("illegible") else "false",
                        cell.get("verdict") or "",
                        cell.get("read_at") or "",
                    ]
                )


def _write_entities_csv(path: Path, entities: list[dict[str, Any]]) -> None:
    """Write confirmed entities referenced in the deposited tables."""
    with path.open("w", encoding="utf-8", newline="") as out:
        writer = csv.writer(out)
        writer.writerow([name for name, _, _ in ENTITIES_COLUMNS])
        for entity in entities:
            writer.writerow(
                [
                    entity_domain.entity_ref(entity),
                    str(entity["kind"]),
                    str(entity["canonical_name"]),
                    str(entity.get("authority") or ""),
                    str(entity.get("external_id") or ""),
                    str(entity.get("notes") or ""),
                ]
            )


def _sha256(path: Path) -> str:
    with path.open("rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()


def _resource(
    path: Path, base: Path, name: str, title: str, fields: list[dict], keys: dict
) -> dict[str, Any]:
    return {
        "name": name,
        "title": title,
        "path": path.relative_to(base).as_posix(),
        "profile": "tabular-data-resource",
        "format": "csv",
        "mediatype": "text/csv",
        "encoding": "utf-8",
        "bytes": path.stat().st_size,
        "hash": f"sha256:{_sha256(path)}",
        # An empty cell is an empty cell of the print, not a value that went missing.
        "schema": {"fields": fields, "missingValues": [""], **keys},
    }


def _fields(columns) -> list[dict[str, str]]:
    return [{"name": name, "type": kind, "description": text} for name, kind, text in columns]


def _citation(meta: dict[str, Any]) -> str:
    # A JSON string is a valid YAML double-quoted one, whatever it holds.
    q = lambda value: json.dumps(value, ensure_ascii=False)  # noqa: E731
    lines = [
        "cff-version: 1.2.0",
        'message: "If you use this dataset, please cite it as below."',
        "type: dataset",
        f"title: {q(meta['title'])}",
        f"version: {q(meta['version'])}",
        f"date-released: {q(date.today().isoformat())}",
    ]
    if meta["description"]:
        lines.append(f"abstract: {q(meta['description'])}")
    if meta["license"]:
        lines.append(f"license: {q(meta['license'])}")
    lines.append("authors:")
    for person in meta["creators"]:
        family, comma, given = person["name"].partition(",")
        named = (
            [f"family-names: {q(family.strip())}", f"given-names: {q(given.strip())}"]
            if comma and given.strip()
            else [f"name: {q(person['name'])}"]
        )
        if person.get("affiliation") and len(named) == 2:
            named.append(f"affiliation: {q(person['affiliation'])}")
        if person.get("orcid"):
            named.append(f"orcid: {q('https://orcid.org/' + person['orcid'])}")
        lines += [f"  {'-' if i == 0 else ' '} {item}" for i, item in enumerate(named)]
    if meta["keywords"]:
        lines += ["keywords:", *(f"  - {q(word)}" for word in meta["keywords"])]
    return "\n".join(lines) + "\n"


def _readme_one_audit(entry: dict[str, Any], deposit_verified_only: bool) -> list[str]:
    lines: list[str] = []
    table_ref = entry.get("table") or entry.get("series_key") or "unknown table"
    prefix = f"`{table_ref}` (series `{entry['series_key']}`, audit #{entry['audit_id']})"
    if entry.get("performed") and entry.get("headline"):
        line = f"- Audited {prefix}: {entry['headline']}"
        if entry.get("illegible_count"):
            share = float(entry.get("illegible_share") or 0.0) * 100.0
            line += f" ({entry['illegible_count']} illegible, {share:.1f} % of sample)."
        lines.append(line)
        if entry.get("stale"):
            n = int(entry.get("changed_since_audit") or 0)
            lines.append(
                f"- Warning: audit #{entry['audit_id']} is older than the data ({n} sampled "
                "cell(s) changed since the audit was drawn)."
            )
    else:
        reason = entry.get("reason") or NO_AUDIT
        lines.append(
            f"- Audit #{entry['audit_id']} for {prefix} closed with no readable cells ({reason})."
        )
    audit_verified_only = bool((entry.get("scope") or {}).get("verified_only", False))
    if audit_verified_only != deposit_verified_only:
        if audit_verified_only:
            lines.append(
                f"- Warning: scope mismatch — audit #{entry['audit_id']} sampled verified tables "
                "only, while this deposit includes unverified tables."
            )
        else:
            lines.append(
                f"- Warning: scope mismatch — audit #{entry['audit_id']} sampled all tables "
                "(including unverified), while this deposit contains verified tables only."
            )
    return lines


def _readme_audit_lines(audit_meta: dict[str, Any]) -> list[str]:
    entries = audit_meta.get("series_audits") or []
    if not audit_meta.get("audit_id") and not entries:
        return [f"- {NO_AUDIT}"]
    deposit_verified_only = bool(
        (audit_meta.get("deposit_scope") or {}).get("verified_only", False)
    )
    lines: list[str] = []
    if entries:
        for entry in entries:
            lines.extend(_readme_one_audit(entry, deposit_verified_only))
    else:
        lines.extend(_readme_one_audit(audit_meta, deposit_verified_only))
    unaudited = audit_meta.get("unaudited_tables") or []
    if unaudited:
        names = ", ".join(f"`{name}`" for name in unaudited)
        lines.append(f"- Not audited in this package: {names}.")
    lines.append("- Full sample evidence is included in `audit.csv`.")
    if note := audit_meta.get("unrecognized_rows_note"):
        lines.append(f"- {note}")
    return lines


def _readme(
    meta: dict, tables: list[_Table], made: dict, volumes: list[dict], columns: dict
) -> str:
    people = "; ".join(
        p["name"] + (f" ({p['affiliation']})" if p.get("affiliation") else "")
        for p in meta["creators"]
    )
    share = f"{made['tables_verified']} of {made['tables']}"
    sums = made["sums"]
    out = [
        f"# {meta['title']}",
        "",
        *([meta["description"], ""] if meta["description"] else []),
        f"- Authors: {people}",
        f"- Version: {meta['version']}, {date.today().isoformat()}",
        f"- Licence of the data: {meta['license'] or 'not declared'}",
        "",
        "## Contents",
        "",
        "| File | Rows | Tables | Verified tables |",
        "|---|---|---|---|",
        *(
            f"| `tables/{t.name}.csv`, `.parquet` | {t.rows} | {t.tables} | {t.verified} |"
            for t in tables
        ),
        "",
        "`pages.csv` lists the source pages; `page_id` joins it to the tables. `datapackage.json` describes every "
        "column (Frictionless Data Package). `SHA256SUMS` holds the checksums.",
        "",
        *(
            [
                "Source columns are given as transcribed (text). When value rules are configured for a column, "
                "derived `<column>_value` and `<column>_rule` columns follow it, and the rules are declared in "
                "`datapackage.json` (`unread` marks cells no rule understood).",
            ]
            if any(t.active_rules for t in tables)
            else [
                "Cells are given as transcribed: numbers, fractions, ditto marks and abbreviations are not interpreted, "
                "so every column of the source is text.",
            ]
        ),
        *(
            [
                "",
                "When entity resolution is configured for a column, `<column>_entity` and `<column>_entity_id` "
                "columns follow it and are populated only for explicitly confirmed links (empty otherwise), "
                "with `entityKind` declared in `datapackage.json`."
                + (
                    " Confirmed entities referenced in the tables are listed in `entities.csv`."
                    if made.get("entities_count")
                    else " No entity mentions have been confirmed yet, so `entities.csv` is omitted."
                ),
            ]
            if any(t.active_entity_columns for t in tables)
            else []
        ),
        "",
        "## Quality",
        "",
        f"- {share} tables were confirmed by a person against the scan (column `verified`)"
        + ("." if made["tables_verified"] == made["tables"] else "; nobody confirmed the others."),
        f"- {sums['passed']} of {sums['checked']} printed sums add up"
        + (f"; {sums['misprints']} more are misprints of the source." if sums["misprints"] else ".")
        if sums["checked"]
        else "- The tables have no printed sums to check.",
        *_readme_audit_lines(made["error_rate_audit"]),
        *([f"- {made['risk_control']['citable_sentence']}"] if made.get("risk_control") else []),
        "",
        "## How it was made",
        "",
        f"Produced with Tabularium {config.VERSION}. Tables by the model that first read them:",
        "",
        *(f"- {name}: {n}" for name, n in made["models"].items()),
        "",
        "## Sources",
        "",
        *(
            [
                f"- {v['manifest']}"
                + (f" — {v['attribution']}" if v["attribution"] else "")
                + f" — rights: {v['rights'] or 'not stated'}"
                for v in volumes
            ]
            or ["The scans were supplied by the authors; `pages.csv` names each file."]
        ),
        "",
        "The scans are not included.",
    ]
    if missing := sorted(name for name, text in columns.items() if not text):
        out += [
            "",
            "## Columns without a description",
            "",
            ", ".join(f"`{name}`" for name in missing),
        ]
    return "\n".join(out) + "\n"


def build(
    project_id: int,
    work: Path,
    *,
    series_ids: list[str] | None,
    continuations: bool,
    verified_only: bool,
) -> Path:
    """Write the package under `work` and return the ZIP."""
    meta = get_metadata(project_id)
    if not meta["title"].strip() or not meta["creators"]:
        raise AppError(409, "deposit_incomplete")
    found, table_meta = table_series.read(project_id, verified_only)
    chosen = [s for s in found if series_ids is None or s.id in series_ids]
    if series_ids is not None and len(chosen) != len(set(series_ids)):
        raise AppError(404, "table_series_gone")
    if not chosen:
        raise AppError(409, "deposit_empty")

    base = work / (_slug(meta["title"]) or f"project-{project_id}")
    (base / "tables").mkdir(parents=True)
    project_rules = value_layer.load_project_rules(project_id)
    project_entity_columns = entity_service.load_project_entity_columns(project_id)
    tables = [
        _Table(
            base / "tables",
            n,
            series,
            rules=project_rules,
            entity_columns=project_entity_columns,
        )
        for n, series in enumerate(chosen, 1)
    ]
    target = {
        shape.block_id: (table, shape)
        for table, series in zip(tables, chosen)
        for shape in series.tables + (series.continuations if continuations else [])
    }
    pages: set[int] = set()
    models: Counter[str] = Counter()
    sums: Counter[str] = Counter()
    runs: dict[int, dict] = {}
    selected_rows = [row for block_id, row in table_meta.items() if block_id in target]
    # Read only the chosen blocks in archive order, in bounded chunks.
    for row, raw_grid in table_series.iter_table_grids(selected_rows):
        table, shape = target[row["block_id"]]
        grid = table_series.read_grid(raw_grid)
        table.add(row, shape, grid)
        pages.add(row["page_id"])
        models[_model(row["prefill_source"], row["recognition_run_id"], runs)] += 1
        outcome = check_grid(grid)
        for key in ("passed", "failed", "misprints"):
            sums[key] += outcome[key]
    confirmed_links: dict[tuple[str, str], dict[str, Any]] = {}
    entities_by_id: dict[int, dict[str, Any]] = {}
    if any(t.needs_buffer for t in tables):
        ruled_block_ids = [
            block_id for block_id, (table, _) in target.items() if table.active_rules
        ]
        manual_values = cellvaluestore.get_for_blocks(ruled_block_ids) if ruled_block_ids else {}
        if any(t.active_entity_columns for t in tables):
            confirmed_links, entities_by_id = entity_service.load_resolution_context(project_id)
        for table in tables:
            if table.needs_buffer:
                table.finalize(manual_values, confirmed_links, entities_by_id)
    used_entity_ids = sorted(set().union(*(t.used_entity_ids for t in tables)))
    used_entities = [entities_by_id[eid] for eid in used_entity_ids if eid in entities_by_id]
    volumes = _write_pages(base / "pages.csv", project_id, pages)

    described = {name: meta["columns"].get(name) or {} for t in tables for name in t.columns}
    table_files_by_series = {
        series.id: f"tables/{table.name}.csv" for series, table in zip(chosen, tables)
    }
    audit_infos = quality_audit.deposit_summaries(project_id, [s.id for s in chosen])
    error_rate_audit: dict[str, Any]
    if not audit_infos:
        error_rate_audit = {"performed": False, "reason": NO_AUDIT}
    else:
        deposit_scope = {
            "verified_only": bool(verified_only),
            "continuations": bool(continuations),
        }
        series_audits: list[dict[str, Any]] = []
        matched_series_ids: set[str] = set()
        for info in audit_infos:
            audit_row = info["audit"]
            report = info["report"]
            changed_since_audit = int(info["changed_since_audit"])
            series_key = str(audit_row["series_key"])
            matched_series_ids.add(series_key)
            scope = dict(audit_row.get("scope") or {})
            audit_verified_only = bool(scope.get("verified_only", False))
            entry: dict[str, Any] = {
                "performed": bool(report["performed"]),
                "audit_id": int(audit_row["id"]),
                "series_key": series_key,
                "table": table_files_by_series.get(series_key),
                "scope": scope,
                "scope_mismatch": audit_verified_only != bool(verified_only),
                "seed": int(audit_row["seed"]),
                "size": int(audit_row["size"]),
                "population": int(audit_row["population"]),
                "closed_at": audit_row["closed_at"],
                "error_rate": report["rate"],
                "ci_95": report["ci_95"],
                "digits_error_rate": report["digits_error_rate"],
                "digits_ci_95": report["digits_ci_95"],
                "checked_nonempty": report["checked_nonempty"],
                "wrong_nonempty": report["wrong_nonempty"],
                "illegible_count": report["illegible_count"],
                "illegible_share": report["illegible_share"],
                "ambiguous_count": report["ambiguous_count"],
                "empty_checked": report["empty_checked"],
                "empty_missed": report["empty_missed"],
                "empty_missed_rate": report["empty_missed_rate"],
                "changed_since_audit": changed_since_audit,
                "stale": changed_since_audit > 0,
                "by_column": report["by_column"],
                "by_period": report["by_period"],
                "headline": report["headline"],
                "unrecognized_rows_note": report["unrecognized_rows_note"],
            }
            if not report["performed"]:
                entry["reason"] = report["reason"]
            series_audits.append(entry)

        primary = max(
            series_audits,
            key=lambda e: (str(e["closed_at"] or ""), int(e["audit_id"])),
        )
        audited_tables = [table_files_by_series[s.id] for s in chosen if s.id in matched_series_ids]
        unaudited_tables = [
            table_files_by_series[s.id] for s in chosen if s.id not in matched_series_ids
        ]
        error_rate_audit = {
            **primary,
            "deposit_scope": deposit_scope,
            "scope_mismatch": any(bool(e["scope_mismatch"]) for e in series_audits),
            "audited_tables": audited_tables,
            "unaudited_tables": unaudited_tables,
            "series_audits": series_audits,
        }

    matched_audit_ids = [int(info["audit"]["id"]) for info in audit_infos]
    risk_cert = (
        risk_control.deposit_certificate(
            project_id,
            matched_audit_ids,
            verified_only=bool(verified_only),
        )
        if matched_audit_ids
        else None
    )
    made = {
        "software": f"Tabularium {config.VERSION}",
        "tables": sum(t.tables for t in tables),
        "tables_verified": sum(t.verified for t in tables),
        "models": dict(models.most_common()),
        "sums": {
            "checked": sums["passed"] + sums["failed"],
            "passed": sums["passed"],
            "failed": sums["failed"],
            "misprints": sums["misprints"],
        },
        "error_rate_audit": error_rate_audit,
        **(
            {"entities_count": len(used_entities)}
            if any(t.active_entity_columns for t in tables)
            else {}
        ),
        **({"risk_control": risk_cert} if risk_cert is not None else {}),
    }
    resources = [
        _resource(
            base / "pages.csv",
            base,
            "pages",
            "Source pages",
            _fields(PAGES),
            {"primaryKey": "page_id"},
        )
    ]
    if used_entities:
        entities_csv = base / "entities.csv"
        _write_entities_csv(entities_csv, used_entities)
        refs = [entity_domain.entity_ref(e) for e in used_entities]
        ent_keys = {"primaryKey": "entity_id"} if len(refs) == len(set(refs)) else {}
        resources.append(
            _resource(
                entities_csv,
                base,
                "entities",
                "Resolved entities",
                _fields(ENTITIES_COLUMNS),
                ent_keys,
            )
        )
    if audit_infos:
        audit_csv = base / "audit.csv"
        _write_audit_csv(
            audit_csv, [(int(info["audit"]["id"]), info["cells"]) for info in audit_infos]
        )
        resources.append(
            _resource(
                audit_csv,
                base,
                "audit",
                "Quality audit sample",
                _fields(AUDIT_COLUMNS),
                {},
            )
        )
    link = {
        "foreignKeys": [
            {"fields": "page_id", "reference": {"resource": "pages", "fields": "page_id"}}
        ]
    }
    for table in tables:
        table.write_parquet()
        fields: list[dict[str, Any]] = list(_fields(ORIGIN))
        for name in table.columns:
            text, unit = (described[name].get(key, "") for key in ("description", "unit"))
            rule = table.active_rules.get(name)
            entity_kind = table.active_entity_columns.get(name)
            field_entry: dict[str, Any] = {
                "name": name,
                "type": "string",
                **({"description": text} if text else {}),
                **({"unit": unit} if unit else {}),
            }
            if rule is not None:
                field_entry["valueRule"] = value_domain.rule_to_dict(rule)
            if entity_kind is not None:
                field_entry["entityKind"] = entity_kind
            fields.append(field_entry)
            if rule is not None:
                val_kind = (
                    "number"
                    if rule.type in _NUMERIC_RULE_TYPES
                    else ("date" if rule.type == "date" else "string")
                )
                derived_unit = rule.unit or ("gbp" if rule.type == "money" else unit)
                fields.append(
                    {
                        "name": f"{name}_value",
                        "type": val_kind,
                        "description": f"Derived value for {name} (rule type: {rule.type})",
                        **({"unit": derived_unit} if derived_unit else {}),
                        "valueRule": value_domain.rule_to_dict(rule),
                    }
                )
                fields.append(
                    {
                        "name": f"{name}_rule",
                        "type": "string",
                        "description": f"Rule that produced {name}_value (unread means no rule understood the cell)",
                    }
                )
            if entity_kind is not None:
                fields.append(
                    {
                        "name": f"{name}_entity",
                        "type": "string",
                        "description": f"Confirmed canonical entity name for {name} (empty when unconfirmed)",
                        "entityKind": entity_kind,
                    }
                )
                fields.append(
                    {
                        "name": f"{name}_entity_id",
                        "type": "string",
                        "description": f"Stable identifier of the confirmed entity for {name} (matches entities.csv)",
                        "entityKind": entity_kind,
                    }
                )
        resources.append(
            _resource(table.path, base, table.name, ", ".join(table.columns), fields, link)
        )
    package = {
        "profile": "tabular-data-package",
        "name": base.name,
        "title": meta["title"],
        **({"description": meta["description"]} if meta["description"] else {}),
        "version": meta["version"],
        "created": f"{date.today().isoformat()}T00:00:00Z",
        **({"keywords": meta["keywords"]} if meta["keywords"] else {}),
        "contributors": [
            {
                "title": p["name"],
                "role": "author",
                **({"organization": p["affiliation"]} if p.get("affiliation") else {}),
                **({"path": f"https://orcid.org/{p['orcid']}"} if p.get("orcid") else {}),
            }
            for p in meta["creators"]
        ],
        **(
            {"licenses": [{"name": meta["license"], "path": LICENSES[meta["license"]]}]}
            if meta["license"]
            else {}
        ),
        **(
            {
                "sources": [
                    {"title": v["attribution"] or v["manifest"], "path": v["manifest"]}
                    for v in volumes
                ]
            }
            if volumes
            else {}
        ),
        "resources": resources,
        "provenance": made,
    }
    (base / "datapackage.json").write_text(
        json.dumps(package, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    (base / "CITATION.cff").write_text(_citation(meta), encoding="utf-8")
    texts = {name: entry.get("description", "") for name, entry in described.items()}
    (base / "README.md").write_text(_readme(meta, tables, made, volumes, texts), encoding="utf-8")
    files = sorted(path for path in base.rglob("*") if path.is_file())
    (base / "SHA256SUMS").write_text(
        "".join(f"{_sha256(path)}  {path.relative_to(base).as_posix()}\n" for path in files),
        encoding="utf-8",
    )
    archive = work / f"{base.name}.zip"
    with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as out:
        for path in [*files, base / "SHA256SUMS"]:
            out.write(path, path.relative_to(work).as_posix())
    return archive
