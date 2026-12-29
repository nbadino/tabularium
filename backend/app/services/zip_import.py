"""ZIP import into a project (docs/COLLECTIONS.md).

The archive arrives in chunks (the live instance sits behind a proxy that refuses
large bodies), is inspected from its central directory before anything is
written, and is extracted entry by entry with every path checked against the
extraction folder. Images and PDFs become pages through the same registration as
the folder scan; everything else is skipped and reported.

Layout: while the top level holds exactly one folder and no file, that folder is
the root (zipping the folder *Lloyds* gives `Lloyds/…`). Two or more folders at
the root are a choice for the user: one collection per first-level folder, or all
pages together. Deeper folders belong to their first-level folder.
"""

from __future__ import annotations

import json
import re
import shutil
import stat
import threading
import time
import uuid
import zipfile
from dataclasses import dataclass, field
from pathlib import Path, PurePosixPath

from .. import config
from ..adapters import collections as collectionstore
from ..adapters import pages as pagestore
from ..adapters import projects as projectstore
from ..db import connect
from . import bibliographic_metadata, content_identity, labeling
from . import images as imgmod
from . import scan as scanmod
from .i18n import msg

UPLOAD_ID = re.compile(r"^[0-9a-f]{32}$")
STALE_SECONDS = 24 * 3600
REPORTED_NAMES = 50
_JUNK_NAMES = {".ds_store", "thumbs.db", "desktop.ini"}
_ARCHIVE_EXTS = {".zip", ".rar", ".7z", ".tar", ".gz", ".tgz", ".bz2", ".xz"}
_DRIVE = re.compile(r"^[A-Za-z]:")
# The ratio check only applies above this size: a small blank image compresses
# well and is not a bomb.
_RATIO_FLOOR = 1024 * 1024
_COLLECTION_NAME_MAX = 120
# Claiming an archive for import is check-then-write on upload.json.
_claim_lock = threading.Lock()


class UploadError(Exception):
    """A refusal with an i18n code and an HTTP status."""

    def __init__(self, code: str, status: int = 400, **params) -> None:
        super().__init__(code)
        self.code = code
        self.status = status
        self.params = params


class TooLarge(Exception):
    """An entry wrote more bytes than allowed."""


@dataclass
class Entry:
    info: zipfile.ZipInfo
    parts: tuple[str, ...]  # path segments, after unwrapping
    raw_parts: tuple[str, ...] = ()  # original validated path segments before unwrapping

    def __post_init__(self) -> None:
        if not self.raw_parts:
            self.raw_parts = self.parts

    @property
    def folder(self) -> str | None:
        return self.parts[0] if len(self.parts) > 1 else None

    @property
    def raw_key(self) -> tuple[str, ...]:
        return tuple(p.lower() for p in self.raw_parts)


@dataclass
class Plan:
    entries: list[Entry] = field(default_factory=list)
    xml_entries: list[Entry] = field(default_factory=list)
    mets_entries: list[Entry] = field(default_factory=list)
    xml_formats: list[str] = field(default_factory=list)
    root: str = ""
    skipped: list[dict] = field(default_factory=list)
    ignored: int = 0

    def folders(self) -> dict[str, int]:
        counts: dict[str, int] = {}
        for entry in self.entries:
            if entry.folder is not None:
                counts[entry.folder] = counts.get(entry.folder, 0) + 1
        return counts

    def to_dict(self) -> dict:
        folders = self.folders()
        reasons: dict[str, int] = {}
        for item in self.skipped:
            reasons[item["reason"]] = reasons.get(item["reason"], 0) + 1
        return {
            "root": self.root,
            "files": len(self.entries),
            "folders": [
                {"name": name, "files": n}
                for name, n in sorted(folders.items(), key=lambda kv: kv[0].lower())
            ],
            "loose_files": sum(1 for e in self.entries if e.folder is None),
            "needs_choice": len(folders) >= 2,
            "xml_files": len(self.xml_entries),
            "has_mets": bool(self.mets_entries),
            "mets_filename": self.mets_entries[0].raw_parts[-1] if self.mets_entries else None,
            "xml_formats": list(self.xml_formats),
            "skipped": self.skipped[:REPORTED_NAMES],
            "skipped_counts": reasons,
            "skipped_total": len(self.skipped),
            "ignored": self.ignored,
        }


# --- the upload folder ---------------------------------------------------------
def uploads_root(project_id: int) -> Path:
    return config.DATA_DIR / str(project_id) / "uploads"


def upload_dir(project_id: int, upload_id: str) -> Path:
    if not UPLOAD_ID.match(upload_id):
        raise UploadError("zip_upload_not_found", 404)
    return uploads_root(project_id) / f"zip-{upload_id}"


def _state(project_id: int, upload_id: str) -> dict:
    path = upload_dir(project_id, upload_id) / "upload.json"
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise UploadError("zip_upload_not_found", 404) from exc


def _save_state(project_id: int, upload_id: str, state: dict) -> None:
    folder = upload_dir(project_id, upload_id)
    tmp = folder / "upload.json.tmp"
    tmp.write_text(json.dumps(state), encoding="utf-8")
    tmp.replace(folder / "upload.json")


def _remove_stale(project_id: int) -> None:
    """Unfinished uploads older than a day: the archive was never imported."""
    root = uploads_root(project_id)
    if not root.is_dir():
        return
    now = time.time()
    for folder in root.glob("zip-*"):
        try:
            state = json.loads((folder / "upload.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if not state.get("imported") and now - float(state.get("created", now)) > STALE_SECONDS:
            shutil.rmtree(folder, ignore_errors=True)


def start_upload(project_id: int, filename: str, size: int) -> dict:
    if Path(filename).suffix.lower() != ".zip":
        raise UploadError("zip_not_zip")
    if size <= 0:
        raise UploadError("zip_empty")
    if size > config.ZIP_MAX_ARCHIVE_BYTES:
        raise UploadError("zip_too_large", 413, mb=config.ZIP_MAX_ARCHIVE_BYTES // (1024 * 1024))
    _remove_stale(project_id)
    upload_id = uuid.uuid4().hex
    folder = upload_dir(project_id, upload_id)
    folder.mkdir(parents=True)
    (folder / "archive.zip").touch()
    _save_state(
        project_id,
        upload_id,
        {
            "filename": Path(filename).name,
            "size": size,
            "received": 0,
            "created": time.time(),
            "imported": False,
        },
    )
    return {"upload_id": upload_id, "chunk_size": config.ZIP_CHUNK_BYTES}


def append_chunk(project_id: int, upload_id: str, offset: int, data: bytes) -> dict:
    state = _state(project_id, upload_id)
    if state["imported"]:
        raise UploadError("zip_already_imported", 409)
    if offset != state["received"]:
        raise UploadError("zip_chunk_order", 409, expected=state["received"])
    if len(data) > config.ZIP_CHUNK_BYTES or state["received"] + len(data) > state["size"]:
        raise UploadError("zip_chunk_too_large", 413)
    with open(upload_dir(project_id, upload_id) / "archive.zip", "ab") as fh:
        fh.write(data)
    state["received"] += len(data)
    _save_state(project_id, upload_id, state)
    return {"received": state["received"], "size": state["size"]}


def status(project_id: int, upload_id: str) -> dict:
    """Bytes received so far, so an interrupted upload resumes where it stopped."""
    state = _state(project_id, upload_id)
    return {"received": state["received"], "size": state["size"], "imported": state["imported"]}


def upload_filename(project_id: int, upload_id: str) -> str:
    """Original archive filename recorded when the chunked upload started."""
    return str(_state(project_id, upload_id).get("filename") or "")


def cancel(project_id: int, upload_id: str) -> None:
    state = _state(project_id, upload_id)
    if state["imported"]:
        raise UploadError("zip_already_imported", 409)
    shutil.rmtree(upload_dir(project_id, upload_id), ignore_errors=True)


# --- inspection ----------------------------------------------------------------
def _safe_parts(name: str) -> tuple[str, ...] | None:
    """Path segments of an entry, or `None` when it could land outside the folder."""
    name = name.replace("\\", "/")
    if name.startswith("/") or _DRIVE.match(name) or "\0" in name:
        return None
    parts = tuple(p for p in PurePosixPath(name).parts if p not in ("", "."))
    if not parts or any(p == ".." for p in parts):
        return None
    return parts


def _is_junk(parts: tuple[str, ...]) -> bool:
    return (
        any(p == "__MACOSX" or p.startswith(".") for p in parts) or parts[-1].lower() in _JUNK_NAMES
    )


def _unix_type(info: zipfile.ZipInfo) -> int:
    return stat.S_IFMT(info.external_attr >> 16)


def _open_zip(project_id: int, upload_id: str) -> zipfile.ZipFile:
    state = _state(project_id, upload_id)
    if state["imported"]:
        raise UploadError("zip_already_imported", 409)
    if state["received"] != state["size"]:
        raise UploadError("zip_incomplete", 409)
    try:
        return zipfile.ZipFile(upload_dir(project_id, upload_id) / "archive.zip")
    except (zipfile.BadZipFile, OSError) as exc:
        raise UploadError("zip_invalid") from exc


def plan_archive(zf: zipfile.ZipFile) -> Plan:
    from . import xml_import as xmlmod  # noqa: PLC0415

    infos = zf.infolist()
    if len(infos) > config.ZIP_MAX_ENTRIES:
        raise UploadError("zip_too_many_entries", 413, n=config.ZIP_MAX_ENTRIES)
    plan = Plan()
    seen: set[tuple[str, ...]] = set()
    kept: list[tuple[zipfile.ZipInfo, tuple[str, ...], tuple[str, ...]]] = []
    kept_xml: list[tuple[zipfile.ZipInfo, tuple[str, ...]]] = []
    total = 0

    def skip(info: zipfile.ZipInfo, reason: str) -> None:
        plan.skipped.append({"name": info.filename, "reason": reason})

    for info in infos:
        if info.is_dir():
            continue
        parts = _safe_parts(info.filename)
        if parts is None:
            skip(info, "unsafe_path")
            continue
        if _is_junk(parts):
            plan.ignored += 1
            continue
        kind = _unix_type(info)
        if kind == stat.S_IFLNK:
            skip(info, "symlink")
            continue
        if kind not in (0, stat.S_IFREG):
            skip(info, "not_regular")
            continue
        if info.flag_bits & 0x1:
            skip(info, "encrypted")
            continue
        ext = PurePosixPath(parts[-1]).suffix.lower()
        if ext in _ARCHIVE_EXTS:
            skip(info, "nested_archive")
            continue
        is_xml = ext == ".xml"
        if not is_xml and ext not in imgmod.SUPPORTED_IMAGE_EXTS and ext != ".pdf":
            skip(info, "not_image")
            continue
        if info.file_size > config.ZIP_MAX_FILE_BYTES:
            skip(info, "too_large")
            continue
        if info.file_size > _RATIO_FLOOR and info.file_size > config.ZIP_MAX_RATIO * max(
            info.compress_size, 1
        ):
            skip(info, "suspicious_ratio")
            continue
        key = tuple(p.lower() for p in parts)
        if key in seen:
            skip(info, "duplicate_entry")
            continue
        seen.add(key)
        total += info.file_size
        if is_xml:
            kept_xml.append((info, parts))
        else:
            kept.append((info, parts, parts))
    if total > config.ZIP_MAX_TOTAL_BYTES:
        raise UploadError(
            "zip_too_large_unpacked", 413, mb=config.ZIP_MAX_TOTAL_BYTES // (1024 * 1024)
        )

    root: list[str] = []
    while (
        kept
        and all(len(parts) > 1 for _, parts, _ in kept)
        and len({parts[0] for _, parts, _ in kept}) == 1
    ):
        root.append(kept[0][1][0])
        kept = [(info, parts[1:], raw_parts) for info, parts, raw_parts in kept]
    plan.root = "/".join(root)
    plan.entries = [Entry(info, parts, raw_parts) for info, parts, raw_parts in kept]

    # Classify METS manifests vs candidate PAGE/ALTO XML entries.
    root_tuple = tuple(root)
    mets_candidates: list[tuple[zipfile.ZipInfo, tuple[str, ...]]] = []
    other_xml: list[tuple[zipfile.ZipInfo, tuple[str, ...]]] = []
    for info, raw_parts in kept_xml:
        if raw_parts[-1].lower() == "mets.xml":
            mets_candidates.append((info, raw_parts))
        else:
            other_xml.append((info, raw_parts))

    def _unwrap_xml_parts(raw_parts: tuple[str, ...]) -> tuple[str, ...]:
        if (
            root_tuple
            and len(raw_parts) > len(root_tuple)
            and raw_parts[: len(root_tuple)] == root_tuple
        ):
            return raw_parts[len(root_tuple) :]
        return raw_parts

    mets_candidates.sort(key=lambda item: (len(item[1]), item[1]))
    plan.mets_entries = [
        Entry(info, _unwrap_xml_parts(raw_parts), raw_parts) for info, raw_parts in mets_candidates
    ]

    formats_seen: list[str] = []
    final_xml: list[Entry] = []
    for info, raw_parts in other_xml:
        fmt: str | None = None
        try:
            with zf.open(info) as src:
                fmt = xmlmod.sniff_xml_format(src.read(4096))
        except (zipfile.BadZipFile, OSError, EOFError, RuntimeError, NotImplementedError):
            pass
        if fmt == "METS":
            plan.mets_entries.append(Entry(info, _unwrap_xml_parts(raw_parts), raw_parts))
            continue
        if fmt in ("PAGE XML", "ALTO XML") and fmt not in formats_seen:
            formats_seen.append(fmt)
        final_xml.append(Entry(info, _unwrap_xml_parts(raw_parts), raw_parts))

    plan.xml_entries = final_xml
    plan.xml_formats = formats_seen
    return plan


def inspect(project_id: int, upload_id: str) -> dict:
    with _open_zip(project_id, upload_id) as zf:
        return plan_archive(zf).to_dict()


# --- import ----------------------------------------------------------------------
def _copy_limited(src, target: Path, *, declared: int, budget: list[int]) -> None:
    """Stream an entry to disk, counting what is actually written.

    The declared size can lie; the bytes cannot. `budget` is the archive-wide
    allowance left, shared across entries.
    """
    limit = min(declared, config.ZIP_MAX_FILE_BYTES)
    written = 0
    try:
        with open(target, "wb") as out:
            while True:
                chunk = src.read(1024 * 1024)
                if not chunk:
                    break
                written += len(chunk)
                if written > limit or written > budget[0]:
                    raise TooLarge()
                out.write(chunk)
    except BaseException:
        target.unlink(missing_ok=True)
        raise
    budget[0] -= written


def _collection_name(folder: str) -> str:
    return folder.strip()[:_COLLECTION_NAME_MAX] or folder


def _page_units(target: Path) -> int:
    """Pages a file will become, for the progress bar (a PDF it cannot read counts 1)."""
    if target.suffix.lower() != ".pdf":
        return 1
    try:
        return max(1, scanmod.pdf_page_count(target))
    except Exception:  # noqa: BLE001 - registration reports the real error
        return 1


def run_import(
    project_id: int,
    upload_id: str,
    *,
    layout: str,
    collection_id: int | None,
    collection_name: str | None = None,
    include_folders: list[str] | None = None,
    import_annotations: bool = True,
    annotation_mode: str = "replace_drafts",
    lang: str = "it",
    on_progress=None,
) -> dict:
    """Extract and register the pages (and optional bundled XML annotations); returns the summary.

    A flat import goes into `collection_id`, or into the collection called
    `collection_name` (created if the project has none by that name), or into
    "no collection" when both are absent.
    """
    from xml.etree import ElementTree as ET  # noqa: PLC0415

    from . import xml_import as xmlmod  # noqa: PLC0415

    folder = upload_dir(project_id, upload_id)
    files_dir = folder / "files"
    files_dir.mkdir(exist_ok=True)
    base = files_dir.resolve()
    xml_dir = folder / "xml"
    with _claim_lock:
        zf = _open_zip(project_id, upload_id)
        state = _state(project_id, upload_id)
        state["imported"] = True  # claimed before the work: one import per archive
        _save_state(project_id, upload_id, state)

    mets = xmlmod.MetsManifest()
    xml_errors: list[str] = []
    extracted: list[tuple[Entry, Path]] = []
    extracted_xml: list[tuple[Entry, Path]] = []

    with zf:
        plan = plan_archive(zf)
        allowed_folders = set(include_folders) if include_folders is not None else None
        selected_entries = [
            entry
            for entry in plan.entries
            if allowed_folders is None or entry.folder is None or entry.folder in allowed_folders
        ]
        budget = [config.ZIP_MAX_TOTAL_BYTES]

        # Parse the METS manifests first (safe DTD-blocking parser within shared byte budget). An
        # archive of several volumes carries one each: their paths are full, so the maps add up.
        for mets_entry in plan.mets_entries:
            mets_name = "/".join(mets_entry.raw_parts)
            try:
                with zf.open(mets_entry.info) as src:
                    mets_bytes = xmlmod._read_zip_entry_limited(
                        src, declared=mets_entry.info.file_size, budget=budget
                    )
                mets.merge(
                    xmlmod.parse_mets_manifest(
                        mets_bytes, mets_dir=mets_entry.raw_parts[:-1], lang=lang
                    )
                )
            except TooLarge:
                plan.skipped.append({"name": mets_entry.info.filename, "reason": "too_large"})
            except xmlmod.XmlSafetyError:
                xml_errors.append(f"{mets_name}: {msg('xml_unsafe_dtd', lang)}")
            except xmlmod.XmlFormatError:
                xml_errors.append(f"{mets_name}: {msg('xml_unsupported_format', lang)}")
            except (ET.ParseError, ValueError):
                xml_errors.append(f"{mets_name}: {msg('xml_malformed', lang)}")
            except (zipfile.BadZipFile, OSError, EOFError, RuntimeError, NotImplementedError):
                plan.skipped.append({"name": mets_entry.info.filename, "reason": "corrupt"})
        xml_errors.extend(mets.warnings)
        if mets.metadata_fields or mets.metadata_custom:
            bibliographic_metadata.merge_project_metadata(
                project_id,
                fields=mets.metadata_fields,
                custom=mets.metadata_custom,
            )

        # Register pages in METS structMap order when a valid manifest is present,
        # falling back to archive/folder order for unlisted images or absent manifests.
        if mets.ordered_image_keys:
            order_pos = {key: idx for idx, key in enumerate(mets.ordered_image_keys)}
            fallback_base = len(order_pos)
            selected_entries = [
                entry
                for _, entry in sorted(
                    enumerate(selected_entries),
                    key=lambda pair: (
                        order_pos.get(pair[1].raw_key, fallback_base + pair[0]),
                        pair[0],
                    ),
                )
            ]

        selected_image_keys = {entry.raw_key for entry in selected_entries}
        selected_xml_entries: list[Entry] = []
        if import_annotations and plan.xml_entries:
            for xml_entry in plan.xml_entries:
                if (
                    allowed_folders is None
                    or xml_entry.folder is None
                    or xml_entry.folder in allowed_folders
                ):
                    selected_xml_entries.append(xml_entry)
                elif mets.xml_to_image.get(xml_entry.raw_key) in selected_image_keys:
                    selected_xml_entries.append(xml_entry)

        total_extract = len(selected_entries) + len(selected_xml_entries)
        extracted_count = 0

        for entry in selected_entries:
            extracted_count += 1
            target = (files_dir.joinpath(*entry.parts)).resolve()
            try:
                target.relative_to(base)
            except ValueError:
                plan.skipped.append({"name": entry.info.filename, "reason": "unsafe_path"})
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            try:
                with zf.open(entry.info) as src:
                    _copy_limited(src, target, declared=entry.info.file_size, budget=budget)
            except TooLarge:
                plan.skipped.append({"name": entry.info.filename, "reason": "too_large"})
                continue
            except (zipfile.BadZipFile, OSError, EOFError, RuntimeError, NotImplementedError):
                plan.skipped.append({"name": entry.info.filename, "reason": "corrupt"})
                continue
            extracted.append((entry, target))
            if on_progress is not None:
                on_progress("extracting", extracted_count, total_extract)

        # Extract bundled XML entries into a separate staging folder so scan.register_candidate
        # does not auto-import them as sidecars before the explicit annotating phase.
        if selected_xml_entries:
            xml_dir.mkdir(exist_ok=True)
            xml_base = xml_dir.resolve()
            for xml_entry in selected_xml_entries:
                extracted_count += 1
                target = (xml_dir.joinpath(*xml_entry.raw_parts)).resolve()
                try:
                    target.relative_to(xml_base)
                except ValueError:
                    plan.skipped.append({"name": xml_entry.info.filename, "reason": "unsafe_path"})
                    continue
                target.parent.mkdir(parents=True, exist_ok=True)
                try:
                    with zf.open(xml_entry.info) as src:
                        _copy_limited(src, target, declared=xml_entry.info.file_size, budget=budget)
                except TooLarge:
                    plan.skipped.append({"name": xml_entry.info.filename, "reason": "too_large"})
                    continue
                except (zipfile.BadZipFile, OSError, EOFError, RuntimeError, NotImplementedError):
                    plan.skipped.append({"name": xml_entry.info.filename, "reason": "corrupt"})
                    continue
                extracted_xml.append((xml_entry, target))
                if on_progress is not None:
                    on_progress("extracting", extracted_count, total_extract)

    (folder / "archive.zip").unlink(missing_ok=True)

    report = scanmod.ScanReport(found_files=len(extracted))
    collections: dict[str, dict] = {}
    unassigned = 0
    flat_created = False
    registered_abs_by_raw_key: dict[tuple[str, ...], str] = {}
    duplicate_sha_by_raw_key: dict[tuple[str, ...], str] = {}

    with connect() as conn:
        if layout == "flat" and collection_name:
            collection_id, _name, flat_created = collectionstore.ensure(
                conn,
                project_id,
                _collection_name(collection_name),
            )
        # A zip sent again adds only what is new; a skipped file's extracted copy goes.
        contents = content_identity.ProjectIndex(conn, project_id)
        # Progress counts pages, not files: one PDF can hold hundreds of them.
        units = [_page_units(target) for _entry, target in extracted]
        total_units = sum(units)
        units_done = 0
        for index, (entry, target) in enumerate(extracted, 1):
            target_collection = collection_id
            if layout == "collections":
                target_collection = None
                if entry.folder is not None:
                    key = _collection_name(entry.folder).lower()
                    if key not in collections:
                        cid, name, created = collectionstore.ensure(
                            conn, project_id, _collection_name(entry.folder)
                        )
                        collections[key] = {"id": cid, "name": name, "created": created, "pages": 0}
                    target_collection = collections[key]["id"]
            before = report.registered
            kind = "pdf" if target.suffix.lower() == ".pdf" else "image"
            base_done = units_done
            was_duplicate = False

            def on_page(done: int, _total: int, base_done: int = base_done) -> None:
                if on_progress is not None:
                    on_progress("registering", base_done + done, total_units)

            def on_dup(path: Path, raw_key: tuple[str, ...] = entry.raw_key) -> None:
                nonlocal was_duplicate
                was_duplicate = True
                try:
                    sha, _ = content_identity.hash_file(path)
                    duplicate_sha_by_raw_key[raw_key] = sha
                except OSError:
                    pass
                path.unlink(missing_ok=True)

            mets_page_no = mets.image_order_labels.get(entry.raw_key)
            scanmod.register_candidate(
                conn,
                project_id,
                scanmod.Candidate(target, kind),
                files_dir,
                report,
                lang=lang,
                collection_id=target_collection,
                on_page=on_page if kind == "pdf" else None,
                index=contents,
                on_duplicate=on_dup,
                page_no=mets_page_no,
            )
            if not was_duplicate:
                registered_abs_by_raw_key[entry.raw_key] = str(target.resolve())
            units_done = base_done + units[index - 1]
            added = report.registered - before
            if layout == "collections" and entry.folder is not None:
                collections[_collection_name(entry.folder).lower()]["pages"] += added
            elif target_collection is None:
                unassigned += added
            if on_progress is not None:
                on_progress("registering", units_done, total_units)

    # --- annotating phase -------------------------------------------------------
    annotations_pages_updated = 0
    annotations_blocks_imported = 0
    annotations_blocks_removed = 0
    annotations_unmatched = 0
    annotations_invalid = 0
    annotations_fallback_labels = 0
    annotations_ran = bool(import_annotations and extracted_xml)

    if annotations_ran:
        try:
            total_xml = len(extracted_xml)
            if on_progress is not None:
                on_progress("annotating", 0, total_xml)
            settings = projectstore.settings_json(project_id)
            schema = labeling.project_schema(settings)
            # A PDF is one file and many pages, all with its path.
            by_abs: dict[str, list[xmlmod.PageInfo]] = {}
            for page_info in xmlmod._load_project_pages(project_id):
                by_abs.setdefault(page_info.abs_path, []).append(page_info)

            image_key_to_pages: dict[tuple[str, ...], list[xmlmod.PageInfo]] = {}
            for raw_key, abs_path in registered_abs_by_raw_key.items():
                if abs_path in by_abs:
                    image_key_to_pages[raw_key] = by_abs[abs_path]
            if duplicate_sha_by_raw_key:
                sha_to_pages: dict[str, list[xmlmod.PageInfo]] = {}
                with connect() as conn:
                    for row in pagestore.content_rows(conn, project_id):
                        sha = row["content_sha256"]
                        if sha and row["abs_path"] in by_abs:
                            sha_to_pages.setdefault(sha, by_abs[row["abs_path"]])
                for raw_key, sha in duplicate_sha_by_raw_key.items():
                    if sha in sha_to_pages:
                        image_key_to_pages[raw_key] = sha_to_pages[sha]

            # The images left out (skipped, unreadable, in a folder not chosen) count too: their
            # XML must stay unmatched instead of going to a namesake.
            image_keys = {entry.raw_key for entry in plan.entries}
            for item in plan.skipped:
                parts = _safe_parts(item["name"])
                if parts and PurePosixPath(parts[-1]).suffix.lower() in (
                    *imgmod.SUPPORTED_IMAGE_EXTS,
                    ".pdf",
                ):
                    image_keys.add(tuple(p.lower() for p in parts))
            matcher = xmlmod.ArchiveImageMatcher(image_keys, mets.xml_to_image)

            grouped: dict[int, list[xmlmod.ParsedBlock]] = {}
            for idx, (xml_entry, xml_path) in enumerate(extracted_xml, 1):
                display_name = "/".join(xml_entry.raw_parts)
                try:
                    raw_bytes = xml_path.read_bytes()
                    parsed_pages = xmlmod.parse_xml_document(raw_bytes, display_name, schema.labels)
                except xmlmod.XmlSafetyError:
                    annotations_invalid += 1
                    xml_errors.append(f"{display_name}: {msg('xml_unsafe_dtd', lang)}")
                except xmlmod.XmlFormatError:
                    annotations_invalid += 1
                    xml_errors.append(f"{display_name}: {msg('xml_unsupported_format', lang)}")
                except (ET.ParseError, ValueError):
                    annotations_invalid += 1
                    xml_errors.append(f"{display_name}: {msg('xml_malformed', lang)}")
                except OSError as exc:
                    annotations_invalid += 1
                    xml_errors.append(f"{display_name}: {exc}")
                else:
                    if not parsed_pages:
                        annotations_invalid += 1
                        xml_errors.append(f"{display_name}: {msg('xml_no_pages', lang)}")
                    else:
                        multipage = len(parsed_pages) > 1
                        matched_keys = [
                            matcher.match(
                                xml_entry.raw_key, parsed.image_filename, multipage=multipage
                            )
                            for parsed in parsed_pages
                        ]
                        for position, parsed in enumerate(parsed_pages):
                            image_key = matched_keys[position]
                            candidates = image_key_to_pages.get(image_key, []) if image_key else []
                            page_match: xmlmod.PageInfo | None = None
                            if len(candidates) == len(parsed_pages):
                                page_match = candidates[position]
                            elif len(candidates) == 1 and matched_keys.count(image_key) == 1:
                                page_match = candidates[0]
                            if page_match is None:
                                annotations_unmatched += 1
                                continue
                            grouped.setdefault(page_match.id, []).extend(parsed.blocks)
                            annotations_fallback_labels += sum(
                                1 for b in parsed.blocks if b.used_fallback
                            )
                if on_progress is not None:
                    on_progress("annotating", idx, total_xml)

            if grouped:
                (
                    annotations_pages_updated,
                    annotations_blocks_imported,
                    annotations_blocks_removed,
                ) = xmlmod.apply_parsed_blocks(grouped, annotation_mode)  # type: ignore[arg-type]
        finally:
            shutil.rmtree(xml_dir, ignore_errors=True)
    elif xml_dir.exists():
        shutil.rmtree(xml_dir, ignore_errors=True)

    if xml_errors:
        report.errors.extend(xml_errors)

    if layout == "flat" and collection_id is not None:
        names = collectionstore.names(project_id)
        collections[names.get(collection_id, "")] = {
            "id": collection_id,
            "name": names.get(collection_id, ""),
            "created": flat_created,
            "pages": report.registered,
        }
    summary = plan.to_dict()
    summary.update(
        {
            "registered": report.registered,
            "duplicates": report.duplicates,
            "already_present": report.already_present[:REPORTED_NAMES],
            "unsupported": report.unsupported,
            "errors": report.errors[:REPORTED_NAMES],
            "collections": sorted(collections.values(), key=lambda c: c["name"].lower()),
            "unassigned_pages": unassigned,
            "annotations_imported": annotations_ran,
            "annotation_mode": annotation_mode,
            "annotations_pages_updated": annotations_pages_updated,
            "annotations_blocks_imported": annotations_blocks_imported,
            "annotations_blocks_removed": annotations_blocks_removed,
            "annotations_unmatched": annotations_unmatched,
            "annotations_invalid": annotations_invalid,
            "annotations_fallback_labels": annotations_fallback_labels,
        }
    )
    return summary
