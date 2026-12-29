"""Projects and pages API: CRUD, archive scan, metadata, previews."""

from __future__ import annotations

import asyncio
import json
import shutil
import threading
import uuid
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path
from typing import Annotated, Literal
from urllib.parse import quote

from fastapi import APIRouter, Depends, File, Query, Request, UploadFile
from fastapi.responses import JSONResponse, PlainTextResponse, Response, StreamingResponse

from .. import config
from ..adapters import collections as collectionstore
from ..adapters import projects as projectstore
from ..db import connect  # noqa: F401  (scan, membership, delete: P7.1)
from ..errors import AppError
from ..schemas import (
    ConventionItem,
    ConventionsIn,
    ConventionsOut,
    KnownTableHeaderIn,
    KnownTableHeaderOut,
    KnownTableHeadersOut,
    ProjectCreate,
    ProjectList,
    ProjectMemberIn,
    ProjectMemberOut,
    ProjectMetadataIn,
    ProjectMetadataOut,
    ProjectOut,
    ProjectOwnerIn,
    ScanReportOut,
    StudyProtocolIn,
    StudyProtocolOut,
    TableGuardIn,
    TableGuardOut,
    TableHintIn,
    TableHintOut,
    UploadCheckIn,
    UploadCheckOut,
    VirtualKeyboardIn,
    VirtualKeyboardOut,
)
from ..services import auth as authsvc
from ..services import bibliographic_metadata as metadata_svc
from ..services import collections as collectionsvc
from ..services import content_identity, domain_profiles, project_export
from ..services import corpus as corpusmod
from ..services import pilot as pilotmod
from ..services import project_members as members
from ..services import sample_project as sample_project_svc
from ..services import scan as scanmod
from ..services import table_guard as table_guard_svc
from ..services import table_hint as table_hint_svc
from ..services import trash as trashsvc
from ..services import virtual_keyboard as virtual_keyboard_svc
from ..services.evaluate import has_finished_training
from ..services.i18n import msg, parse_lang
from .deps import CurrentUser, ResourceRead, ResourceWrite

router = APIRouter(
    tags=["projects"],
    dependencies=[Depends(authsvc.get_current_user)],
)

_scan_jobs: dict[str, dict] = {}
_scan_jobs_lock = threading.Lock()


def _run_scan_job(job_id: str, project_id: int, lang: str, confirm_missing: bool) -> None:
    try:
        project = projectstore.get(project_id)
        if project is None:
            raise AppError(404, "project_not_found")
        archive_dir = project["archive_dir"]

        def progress(index: int, candidate, report) -> None:
            with _scan_jobs_lock:
                _scan_jobs[job_id].update(
                    current=index, current_file=candidate.path.name, report=report.to_dict()
                )

        with _scan_jobs_lock:
            _scan_jobs[job_id].update(phase="files")
        report = scanmod.run_scan(
            project_id,
            archive_dir,
            confirm_missing=confirm_missing,
            lang=lang,
            on_progress=progress,
        )
        with _scan_jobs_lock:
            _scan_jobs[job_id].update(
                status="done", total=report.found_files, report=report.to_dict()
            )
    except Exception as exc:  # noqa: BLE001
        with _scan_jobs_lock:
            _scan_jobs[job_id].update(status="failed", error=str(exc))


CONVENTIONS_DEFAULT = [
    ConventionItem(
        id="soft_hyphen",
        label="Rejoin words split at the end of a line (soft hyphen), without the hyphen",
        checked=True,
    ),
    ConventionItem(
        id="sigle",
        label="Keep the original spelling, abbreviations, and capitalization",
        checked=True,
    ),
    ConventionItem(
        id="corsivi",
        label="Italicized words → *word*",
        checked=True,
    ),
    ConventionItem(
        id="colonne_fantasma",
        label="Phantom columns are annotated in the grid, never in the text",
        checked=True,
    ),
    ConventionItem(
        id="filetti",
        label="Rules and row lines belong to the grid, never to the text",
        checked=True,
    ),
]


def _settings_or_404(project_id: int) -> dict:
    settings = projectstore.settings_json_or_none(project_id)
    if settings is None:
        raise AppError(404, "project_not_found")
    return settings


@contextmanager
def _editing_settings(project_id: int):
    """Settings to change, saved on exit in the same write transaction as the read:
    two saves at once no longer erase each other. An exception discards the change."""
    with projectstore.editing_settings(project_id) as settings:
        if settings is None:
            raise AppError(404, "project_not_found")
        yield settings


def _get_project_or_404(_conn, project_id: int):
    row = projectstore.get(project_id)
    if row is None:
        raise AppError(404, "project_not_found")
    return row


def _project_out(row, summary: dict, user: dict) -> ProjectOut:
    try:
        settings = json.loads(row["settings_json"] or "{}")
    except (TypeError, ValueError):
        settings = {}
    if authsvc.is_local(user) or authsvc.is_admin(user) or row["owner_id"] == user.get("id"):
        level = "owner"
    else:
        level = summary.get("role")
    source = (
        "local"
        if authsvc.is_local(user)
        else "admin"
        if authsvc.is_admin(user)
        else "owner"
        if row["owner_id"] == user.get("id")
        else "member"
    )
    return ProjectOut(
        id=row["id"],
        name=row["name"],
        owner_id=row["owner_id"],
        root_dir=row["root_dir"],
        archive_dir=row["archive_dir"],
        settings_json=settings if isinstance(settings, dict) else {},
        pages_count=int(summary.get("pages_count") or 0),
        approved_pages=int(summary.get("approved_pages") or 0),
        to_check_pages=int(summary.get("to_check_pages") or 0),
        cover_page_id=summary.get("cover_page_id"),
        last_activity_at=summary.get("last_activity_at"),
        created_at=row["created_at"],
        owner_name=summary.get("owner_name"),
        members_count=int(summary.get("members_count") or 0),
        access={
            "role": level,
            "source": source,
            "can_edit": level in ("owner", "editor"),
            "can_manage": level == "owner",
        },
    )


def _project_outs(rows: list, user: dict) -> list[ProjectOut]:
    summaries = projectstore.summaries([int(row["id"]) for row in rows], user.get("id"))
    return [_project_out(row, summaries.get(int(row["id"]), {}), user) for row in rows]


# Registering the candidates (images and PDFs) is domain logic: it lives in
# ``services/scan.py::register_candidate``, shared by scan and manual import. Only the HTTP
# endpoints stay here.


# --- endpoints ---------------------------------------------------------------
@router.post("/api/projects", response_model=ProjectOut, status_code=201)
def create_project(
    payload: ProjectCreate,
    user: CurrentUser,
) -> ProjectOut:
    # Whoever creates the project becomes its owner. In off mode `owner_id` stays NULL (there
    # are no users).
    authsvc.require_role(user, "editor")
    # A server path exposes whatever the process can read, so it is an admin
    # decision, like browsing the server's folders (`/api/system/fs/browse`).
    if payload.archive_dir:
        authsvc.require_role(user, "admin")
    archive_dir = (
        str(Path(payload.archive_dir).expanduser().resolve()) if payload.archive_dir else None
    )
    if archive_dir and not Path(archive_dir).is_dir():
        raise AppError(400, "archive_dir_missing")
    project_id = projectstore.create(
        payload.name,
        root_dir=str(config.DATA_DIR),
        archive_dir=archive_dir,
        owner_id=user.get("id"),
    )
    # the project's data directory (crops/runs come with later milestones)
    (config.DATA_DIR / str(project_id)).mkdir(parents=True, exist_ok=True)
    row = _get_project_or_404(None, project_id)
    return _project_outs([row], user)[0]


@router.post("/api/projects/sample", response_model=ProjectOut, status_code=201)
def create_sample_project(
    user: CurrentUser,
) -> ProjectOut:
    authsvc.require_role(user, "editor")
    project_id = sample_project_svc.create_sample_project(user)
    row = _get_project_or_404(None, project_id)
    return _project_outs([row], user)[0]


@router.get("/api/projects", response_model=ProjectList)
def list_projects(user: CurrentUser) -> ProjectList:
    rows = projectstore.list_for_user(
        user.get("id"),
        privileged=authsvc.is_local(user) or authsvc.is_admin(user),
    )
    return ProjectList(items=_project_outs(rows, user))


@router.get("/api/projects/trash")
def list_trashed_projects(user: CurrentUser) -> dict:
    """List soft-deleted projects the caller owns (or all trashed projects for admins)."""
    items = trashsvc.list_trashed_projects(
        user.get("id"),
        privileged=authsvc.is_local(user) or authsvc.is_admin(user),
    )
    return {
        "items": items,
        "total": len(items),
        "retention_days": trashsvc.TRASH_RETENTION_DAYS,
    }


@router.get("/api/projects/{project_id}", response_model=ProjectOut)
def get_project(
    project_id: int,
    _auth: ResourceRead,
) -> ProjectOut:
    return _project_outs([_get_project_or_404(None, project_id)], _auth)[0]


def _require_project_manager(project_id: int, user: dict) -> str:
    level = authsvc.require_project_access(project_id, user, write=True)
    if level != "owner" and not authsvc.is_admin(user):
        raise AppError(403, "only_owner_shares")
    return level


@router.get("/api/projects/{project_id}/members", response_model=list[ProjectMemberOut])
def list_project_members(project_id: int, user: CurrentUser) -> list[ProjectMemberOut]:
    authsvc.require_project_access(project_id, user, write=False)
    rows = members.members(project_id)
    return [ProjectMemberOut(**dict(row)) for row in rows]


@router.get("/api/projects/{project_id}/member-candidates", response_model=list[ProjectMemberOut])
def project_member_candidates(project_id: int, user: CurrentUser) -> list[ProjectMemberOut]:
    _require_project_manager(project_id, user)
    rows = members.candidates(project_id)
    return [ProjectMemberOut(**dict(row)) for row in rows]


@router.put("/api/projects/{project_id}/members/{user_id}", response_model=ProjectMemberOut)
def set_project_member(
    project_id: int,
    user_id: int,
    payload: ProjectMemberIn,
    user: CurrentUser,
) -> ProjectMemberOut:
    _require_project_manager(project_id, user)
    if payload.user_id not in (None, user_id):
        raise AppError(400, "user_id_mismatch")
    member = members.set_member(project_id, user_id, payload.role, actor=user)
    return ProjectMemberOut(**member)


@router.delete("/api/projects/{project_id}/members/{user_id}", status_code=204)
def remove_project_member(project_id: int, user_id: int, user: CurrentUser) -> None:
    _require_project_manager(project_id, user)
    members.remove_member(project_id, user_id, actor=user)


@router.post("/api/projects/{project_id}/owner", response_model=ProjectMemberOut)
def transfer_project_owner(
    project_id: int, payload: ProjectOwnerIn, user: CurrentUser
) -> ProjectMemberOut:
    _require_project_manager(project_id, user)
    member = members.transfer_owner(project_id, payload.user_id, actor=user)
    return ProjectMemberOut(**member)


@router.get("/api/projects/{project_id}/workflow")
def project_workflow(
    project_id: int,
    _auth: ResourceRead,
) -> dict:
    """Operational state and suggested next task for the researcher."""
    _get_project_or_404(None, project_id)
    counts, next_page = projectstore.workflow_stats(project_id)
    total = sum(counts.values())
    approved = sum(counts.get(s, 0) for s in ("approved", "exported"))
    return {
        "project_id": project_id,
        "counts": counts,
        "total_pages": total,
        "approved_pages": approved,
        "progress": approved / total if total else 0.0,
        # What the evaluation goes by: after a finished run it measures held-out pages only.
        "has_finished_training": has_finished_training(project_id),
        "next_page": next_page,
    }


@router.get("/api/projects/{project_id}/activity")
def project_activity(
    project_id: int, _auth: ResourceRead, limit: Annotated[int, Query(ge=1, le=200)] = 30
) -> dict:
    _get_project_or_404(None, project_id)
    return {"project_id": project_id, "items": projectstore.activity(project_id, limit)}


@router.get("/api/projects/{project_id}/annotation-queue")
def annotation_queue(
    project_id: int,
    request: Request,
    _auth: ResourceRead,
    limit: Annotated[int, Query(ge=1, le=500)] = 50,
) -> dict:
    """Deterministic queue: new/incomplete pages first, then QA and review."""
    lang = parse_lang(request.headers.get("accept-language"))
    with connect():
        _get_project_or_404(None, project_id)
        eval_actions: dict[int, list[str]] = {}
        eval_root = config.DATA_DIR / str(project_id) / "eval"
        reports = (
            sorted(eval_root.glob("eval_*/report.json"), reverse=True) if eval_root.exists() else []
        )
        if reports:
            try:
                latest = json.loads(reports[0].read_text(encoding="utf-8"))
                eval_actions = {
                    int(p["page_id"]): list(p.get("actions", []))
                    for p in latest.get("pages", [])
                    if p.get("actions")
                }
            except (OSError, TypeError, ValueError, KeyError):
                eval_actions = {}
        rows = projectstore.annotation_queue(project_id, limit)
        items = []
        for row in rows:
            status = row["status"]
            low_confidence = 0
            for source in projectstore.prefill_sources(row["id"]):
                try:
                    if ":" in source and float(source.rsplit(":", 1)[1]) < 0.75:
                        low_confidence += 1
                except ValueError:
                    pass
            page_actions = eval_actions.get(int(row["id"]), [])
            if page_actions:
                reason = page_actions[0]
            elif low_confidence:
                reason = msg("review_low_conf", lang, n=low_confidence)
            elif row["blocks"] and row["unconfirmed"]:
                reason = msg("confirm_ocr", lang)
            elif status == "new" or not row["blocks"]:
                reason = msg("annotate_structure", lang)
            elif status in {"qa", "review"}:
                reason = msg("quality_check", lang)
            else:
                reason = msg("already_worked", lang)
            items.append(
                {
                    **dict(row),
                    "low_confidence": low_confidence,
                    "evaluation_actions": page_actions,
                    "reason": reason,
                }
            )
        return {"project_id": project_id, "items": items}


@router.get("/api/projects/{project_id}/corpus-map")
def corpus_map(
    project_id: int,
    _auth: ResourceRead,
) -> dict:
    _settings_or_404(project_id)
    return corpusmod.corpus_map(project_id)


@router.get("/api/projects/{project_id}/study-protocol", response_model=StudyProtocolOut)
def get_study_protocol(
    project_id: int,
    _auth: ResourceRead,
) -> StudyProtocolOut:
    settings = _settings_or_404(project_id)
    protocol = settings.get("study_protocol") or {}
    if protocol.get("domain_profile"):
        protocol = {
            **protocol,
            "domain_profile": domain_profiles.canonical_id(protocol["domain_profile"]),
        }
    return (
        StudyProtocolOut(**protocol)
        if protocol
        else StudyProtocolOut(updated_at=datetime.now(UTC).isoformat())
    )


@router.put("/api/projects/{project_id}/study-protocol", response_model=StudyProtocolOut)
def put_study_protocol(
    project_id: int,
    payload: StudyProtocolIn,
    _auth: ResourceWrite,
) -> StudyProtocolOut:
    now = datetime.now(UTC).isoformat()
    with _editing_settings(project_id) as settings:
        previous = settings.get("study_protocol") or {}
        version = int(previous.get("version", 0)) + 1
        protocol = {**payload.model_dump(), "version": version, "updated_at": now}
        history = settings.setdefault("study_protocol_history", [])
        history.append(protocol)
        settings["study_protocol"] = protocol
    return StudyProtocolOut(**protocol)


@router.get("/api/projects/{project_id}/metadata", response_model=ProjectMetadataOut)
def get_project_metadata(
    project_id: int,
    _auth: ResourceRead,
) -> ProjectMetadataOut:
    """Return the project's bibliographic metadata from `settings_json`."""
    return metadata_svc.load_metadata(_settings_or_404(project_id))


@router.put("/api/projects/{project_id}/metadata", response_model=ProjectMetadataOut)
def put_project_metadata(
    project_id: int,
    payload: ProjectMetadataIn,
    _auth: ResourceWrite,
) -> ProjectMetadataOut:
    """Save the project's bibliographic metadata into `settings_json`."""
    with _editing_settings(project_id) as settings:
        return metadata_svc.save_metadata(settings, payload)


@router.post("/api/projects/{project_id}/gold-set")
def set_gold_set(
    project_id: int,
    page_ids: list[int],
    _auth: ResourceWrite,
) -> dict:
    """Protect a sample of pages that stays invisible to tuning."""
    valid = projectstore.valid_page_ids(project_id, page_ids)
    with _editing_settings(project_id) as settings:
        protocol = settings.setdefault("study_protocol", {})
        protocol["gold_pages"] = valid
        # A saved sample cannot become both tuning and gold: protecting a page removes it from
        # the persisted pilot.
        pilot_pages = {
            int(value)
            for value in protocol.get("pilot_pages", [])
            if str(value).lstrip("-").isdigit()
        }
        protocol["pilot_pages"] = sorted(pilot_pages - set(valid))
        protocol["version"] = int(protocol.get("version", 0)) + 1
        protocol["updated_at"] = datetime.now(UTC).isoformat()
    return {
        "project_id": project_id,
        "gold_pages": valid,
        "pilot_pages": protocol["pilot_pages"],
        "count": len(valid),
        "protected": True,
    }


@router.get("/api/projects/{project_id}/qa-report")
def qa_report(
    project_id: int,
    _auth: ResourceRead,
) -> dict:
    """Summary of the reviews and count of the recurring errors."""
    _settings_or_404(project_id)
    rows = projectstore.review_inputs(project_id)
    errors: dict[str, int] = {}
    for row in rows:
        try:
            values = json.loads(row["errors_json"] or "[]")
        except (TypeError, ValueError):
            values = []
        for value in values:
            errors[str(value)] = errors.get(str(value), 0) + 1
    return {
        "project_id": project_id,
        "reviews": {
            status: sum(1 for row in rows if row["status"] == status)
            for status in ("pending", "pass", "fail")
        },
        "recurring_errors": sorted(
            ({"error": key, "count": value} for key, value in errors.items()),
            key=lambda item: (-item["count"], item["error"]),
        ),
    }


@router.get("/api/projects/{project_id}/pilot-sample")
def pilot_sample(
    project_id: int,
    _auth: ResourceRead,
    target: Annotated[int, Query(ge=30, le=50)] = 40,
    seed: Annotated[int, Query(ge=0)] = 42,
) -> dict:
    with connect():
        _get_project_or_404(None, project_id)
    return pilotmod.sample_pilot(project_id, target, seed)


@router.post("/api/projects/{project_id}/pilot-sample/save")
def save_pilot_sample(
    project_id: int,
    page_ids: list[int],
    _auth: ResourceWrite,
) -> dict:
    valid = projectstore.valid_page_ids(project_id, page_ids)
    with _editing_settings(project_id) as settings:
        protocol = settings.setdefault("study_protocol", {})
        gold_pages = {
            int(value)
            for value in protocol.get("gold_pages", [])
            if str(value).lstrip("-").isdigit()
        }
        gold_excluded = len(set(valid) & gold_pages)
        valid = [page_id for page_id in valid if page_id not in gold_pages]
        protocol["pilot_pages"] = valid
        protocol["updated_at"] = datetime.now(UTC).isoformat()
    return {
        "project_id": project_id,
        "pilot_pages": valid,
        "gold_excluded": gold_excluded,
        "count": len(valid),
    }


@router.get("/api/projects/{project_id}/conventions", response_model=ConventionsOut)
def get_conventions(
    project_id: int,
    _auth: ResourceRead,
) -> ConventionsOut:
    settings = _settings_or_404(project_id)
    conv = settings.get("conventions")
    if not conv:
        return ConventionsOut(conventions=CONVENTIONS_DEFAULT)
    return ConventionsOut(
        conventions=[ConventionItem(**c) for c in conv],
    )


@router.put("/api/projects/{project_id}/conventions", response_model=ConventionsOut)
def put_conventions(
    project_id: int,
    payload: ConventionsIn,
    _auth: ResourceWrite,
) -> ConventionsOut:
    dumped = [c.model_dump() for c in payload.conventions]
    with _editing_settings(project_id) as settings:
        settings["conventions"] = dumped
    return ConventionsOut(conventions=payload.conventions)


@router.get("/api/projects/{project_id}/virtual-keyboard", response_model=VirtualKeyboardOut)
def get_virtual_keyboard(
    project_id: int,
    _auth: ResourceRead,
) -> VirtualKeyboardOut:
    """Return the project's shared virtual keyboard layout (or default if unset)."""
    return virtual_keyboard_svc.load_virtual_keyboard(_settings_or_404(project_id))


@router.put("/api/projects/{project_id}/virtual-keyboard", response_model=VirtualKeyboardOut)
def put_virtual_keyboard(
    project_id: int,
    payload: VirtualKeyboardIn,
    _auth: ResourceWrite,
) -> VirtualKeyboardOut:
    """Save the project's shared virtual keyboard layout in settings_json."""
    with _editing_settings(project_id) as settings:
        return virtual_keyboard_svc.save_virtual_keyboard(settings, payload)


@router.get("/api/projects/{project_id}/table-hint", response_model=TableHintOut)
def get_table_hint(
    project_id: int,
    _auth: ResourceRead,
) -> TableHintOut:
    """The project's table schema hint, and whether the active model accepts it."""
    return _table_hint_out(_settings_or_404(project_id))


@router.put("/api/projects/{project_id}/table-hint", response_model=TableHintOut)
def put_table_hint(
    project_id: int,
    payload: TableHintIn,
    _auth: ResourceWrite,
) -> TableHintOut:
    hint = table_hint_svc.clean_table_hint(payload.hint)
    with _editing_settings(project_id) as settings:
        if hint:
            settings["table_hint"] = hint
        else:
            # Empty = no hint: the key is deleted instead of saving "".
            settings.pop("table_hint", None)
    return _table_hint_out(settings)


def _table_hint_out(settings: dict) -> TableHintOut:
    """Response shared by GET and PUT: the state of the active model helps the UI say that the
    hint is ignored by engines with a protocol prompt."""
    from ..services import inference as inference_svc  # noqa: PLC0415 - evita import ciclico

    adapter_id = inference_svc.get_inference_config().get("adapter_id")
    display: str | None = None
    accepts = False
    if adapter_id:
        try:
            from ..services.model_adapters import get_adapter  # noqa: PLC0415

            capabilities = get_adapter(adapter_id).capabilities
            display = capabilities.display_name
            accepts = bool(capabilities.accepts_prompt_hint)
        except ValueError:
            display = None
    return TableHintOut(
        hint=table_hint_svc.get_table_hint(settings),
        active_model=display,
        accepts_hint=accepts,
    )


@router.get("/api/projects/{project_id}/table-guard", response_model=TableGuardOut)
def get_table_guard(
    project_id: int,
    _auth: ResourceRead,
) -> TableGuardOut:
    """Whether model tables pass through the structure guard, and why."""
    return _table_guard_out(_settings_or_404(project_id))


@router.put("/api/projects/{project_id}/table-guard", response_model=TableGuardOut)
def put_table_guard(
    project_id: int,
    payload: TableGuardIn,
    _auth: ResourceWrite,
) -> TableGuardOut:
    with _editing_settings(project_id) as settings:
        table_guard_svc.set_enabled(settings, payload.enabled)
    return _table_guard_out(settings)


def _table_guard_out(settings: dict) -> TableGuardOut:
    guard = table_guard_svc.resolve(settings)
    return TableGuardOut(
        enabled=guard.enabled,
        source=guard.source,
        profile_id=guard.profile_id,
        profile_default=guard.profile_default,
        declares_columns=bool(guard.columns),
    )


@router.get("/api/projects/{project_id}/table-headers", response_model=KnownTableHeadersOut)
def get_table_headers(
    project_id: int,
    _auth: ResourceRead,
) -> KnownTableHeadersOut:
    settings = _settings_or_404(project_id)
    items = settings.get("known_table_headers") or []
    valid = [KnownTableHeaderOut(**item) for item in items if isinstance(item, dict)]
    return KnownTableHeadersOut(items=valid)


@router.post(
    "/api/projects/{project_id}/table-headers",
    response_model=KnownTableHeaderOut,
    status_code=201,
)
def save_table_header(
    project_id: int,
    payload: KnownTableHeaderIn,
    _auth: ResourceWrite,
) -> KnownTableHeaderOut:
    name = payload.name.strip()
    if not name:
        raise AppError(422, "header_name_empty")
    now = datetime.now(UTC).isoformat()
    item = KnownTableHeaderOut(
        id=uuid.uuid4().hex,
        name=name,
        rows=payload.rows,
        cols=payload.cols,
        cells=payload.cells,
        created_at=now,
        updated_at=now,
    )
    with _editing_settings(project_id) as settings:
        items = [
            entry for entry in settings.get("known_table_headers", []) if isinstance(entry, dict)
        ]
        # A project library must stay light and easy to consult.
        items = [entry for entry in items if entry.get("name", "").casefold() != name.casefold()]
        items.append(item.model_dump())
        settings["known_table_headers"] = items[-50:]
    return item


@router.delete("/api/projects/{project_id}/table-headers/{header_id}")
def delete_table_header(
    project_id: int,
    header_id: str,
    _auth: ResourceWrite,
) -> dict:
    with _editing_settings(project_id) as settings:
        items = [
            entry for entry in settings.get("known_table_headers", []) if isinstance(entry, dict)
        ]
        kept = [entry for entry in items if entry.get("id") != header_id]
        if len(kept) == len(items):
            raise AppError(404, "header_not_found")
        settings["known_table_headers"] = kept
    return {"deleted": True, "id": header_id}


@router.delete("/api/projects/{project_id}")
def delete_project(
    project_id: int,
    _auth: ResourceWrite,
    confirm: Annotated[bool, Query(description="explicit confirmation required")] = False,
) -> dict:
    if not confirm:
        raise AppError(400, "destructive")
    # Only the owner (or an admin, who has "owner" level) can move a project to Trash.
    if authsvc.require_project_access(project_id, _auth, write=True) != "owner":
        raise AppError(403, "only_owner_deletes")
    try:
        project, pages_trashed = trashsvc.soft_delete_project(project_id, actor=_auth)
    except collectionsvc.PagesBusy as exc:
        raise AppError(409, "collection_pages_busy") from exc
    if project is None:
        raise AppError(404, "project_not_found")
    return {
        "deleted": True,
        "trashed": True,
        "project": project["name"],
        "pages_trashed": pages_trashed,
    }


@router.post("/api/projects/{project_id}/restore")
def restore_project(
    project_id: int,
    user: ResourceWrite,
) -> dict:
    """Restore a soft-deleted project and the pages deleted alongside it."""
    if authsvc.require_project_access(project_id, user, write=True) != "owner":
        raise AppError(403, "only_owner_deletes")
    project, pages_restored = trashsvc.restore_project(project_id, actor=user)
    if project is None:
        raise AppError(404, "trash_project_not_found")
    return {
        "restored": True,
        "project": project["name"],
        "pages_restored": pages_restored,
    }


@router.delete("/api/projects/{project_id}/purge")
def purge_project(
    project_id: int,
    user: ResourceWrite,
    confirm: Annotated[bool, Query(description="explicit confirmation required")] = False,
) -> dict:
    """Permanently delete a trashed project, its DB rows, and owned files."""
    if not confirm:
        raise AppError(400, "destructive")
    if authsvc.require_project_access(project_id, user, write=True) != "owner":
        raise AppError(403, "only_owner_deletes")
    project = trashsvc.purge_project(project_id, actor=user)
    if project is None:
        raise AppError(404, "trash_project_not_found")
    return {"purged": True, "project": project["name"]}


@router.post("/api/projects/{project_id}/scan/start")
def start_scan(
    project_id: int,
    request: Request,
    _auth: ResourceWrite,
    confirm_missing: Annotated[bool, Query()] = False,
):
    lang = parse_lang(request.headers.get("accept-language"))
    with connect():
        project = _get_project_or_404(None, project_id)
        if not project["archive_dir"] or not Path(project["archive_dir"]).is_dir():
            raise AppError(400, "archive_dir_invalid")
    job_id = uuid.uuid4().hex
    with _scan_jobs_lock:
        _scan_jobs[job_id] = {
            "id": job_id,
            "project_id": project_id,
            "status": "running",
            "current": 0,
            "total": 0,
            "phase": "discovering",
            "report": None,
        }
    threading.Thread(
        target=_run_scan_job, args=(job_id, project_id, lang, confirm_missing), daemon=True
    ).start()
    return {"job_id": job_id}


@router.get("/api/projects/{project_id}/scan/jobs/{job_id}")
def scan_job(project_id: int, job_id: str, _auth: ResourceRead):
    with _scan_jobs_lock:
        job = _scan_jobs.get(job_id)
    # The job must belong to the project the caller was authorised on.
    if not job or job.get("project_id") != project_id:
        raise AppError(404, "scan_job_not_found")
    return job


@router.post("/api/projects/{project_id}/scan", response_model=ScanReportOut)
def scan_project(
    project_id: int,
    request: Request,
    _auth: ResourceWrite,
    confirm_missing: Annotated[bool, Query()] = False,
) -> ScanReportOut:
    lang = parse_lang(request.headers.get("accept-language"))
    project = _get_project_or_404(None, project_id)
    archive_dir = project["archive_dir"]
    if not archive_dir or not Path(archive_dir).is_dir():
        raise AppError(400, "archive_dir_invalid")
    report = scanmod.run_scan(project_id, archive_dir, confirm_missing=confirm_missing, lang=lang)
    return ScanReportOut(**report.to_dict())


@router.post("/api/projects/{project_id}/import-upload/check", response_model=UploadCheckOut)
def check_upload(
    project_id: int,
    body: UploadCheckIn,
    _auth: ResourceWrite,
) -> UploadCheckOut:
    """Which files of a folder are not in the project yet (by name and size)."""
    _get_project_or_404(None, project_id)
    names = [Path(f.name.replace("\\", "/")).name for f in body.files]
    with connect() as conn:
        present, missing = content_identity.check_names(
            conn,
            project_id,
            [(name, f.size) for name, f in zip(names, body.files)],
        )
    return UploadCheckOut(
        present=[names[i] for i in present],
        missing=[names[i] for i in missing],
        present_indexes=present,
    )


def _upload_destination(session_dir: Path, filename: str, saved: int) -> Path:
    """The file keeps its own name and the folders it was in; a clash gets a counter."""
    # Only plain folder names: no `..`, no drive or root, nothing that leaves the session.
    *folders, name = [
        part
        for part in filename.replace("\\", "/").split("/")
        if part.strip(". ") and ":" not in part and "\0" not in part
    ]
    folder = session_dir.joinpath(*folders)
    folder.mkdir(parents=True, exist_ok=True)
    destination = folder / name
    if destination.exists():
        destination = folder / f"{saved:06d}_{name}"
    return destination


def _prepare_upload_session(
    project_id: int,
    collection_id: int | None,
    has_files: bool,
) -> Path:
    """Validate project/collection/files and create the upload session directory."""
    with connect():
        _get_project_or_404(None, project_id)
    if collection_id is not None and collectionstore.get(project_id, collection_id) is None:
        raise AppError(404, "collection_not_found")
    if not has_files:
        raise AppError(400, "no_file_selected")
    session_dir = config.DATA_DIR / str(project_id) / "uploads" / uuid.uuid4().hex
    session_dir.mkdir(parents=True, exist_ok=False)
    return session_dir


def _finalize_upload_session(
    project_id: int,
    session_dir: Path,
    report: scanmod.ScanReport,
    lang: str,
    collection_id: int | None,
) -> None:
    """Register uploaded files and clean up the session directory if empty."""
    scanmod.register_uploads(
        project_id, session_dir, report, lang=lang, collection_id=collection_id
    )
    # Every file was already there: no empty folder left behind.
    if not any(path.is_file() for path in session_dir.rglob("*")):
        shutil.rmtree(session_dir)


@router.post("/api/projects/{project_id}/import-upload", response_model=ScanReportOut)
async def import_uploaded_folder(
    project_id: int,
    request: Request,
    files: Annotated[list[UploadFile], File()],
    _auth: ResourceWrite,
    # The collection the pages go into; omitted: no collection.
    collection_id: Annotated[int | None, Query()] = None,
) -> ScanReportOut:
    """Import files chosen in the browser, without exposing local paths.

    Files whose content is already a page of the project are skipped and named in
    `already_present`, so sending a folder again (a retry, a second try at a whole
    year) only adds what is missing.
    """
    lang = parse_lang(request.headers.get("accept-language"))
    session_dir = await asyncio.to_thread(
        _prepare_upload_session,
        project_id,
        collection_id,
        bool(files),
    )
    saved = unsupported = 0
    errors: list[str] = []
    allowed = {".jpg", ".jpeg", ".png", ".bmp", ".webp", ".tif", ".tiff", ".pdf"}
    for upload in files:
        name = Path((upload.filename or "").replace("\\", "/")).name
        if not name or Path(name).suffix.lower() not in allowed:
            unsupported += 1
            errors.append(msg("file_unsupported_fmt", lang, name=upload.filename or name))
            continue
        try:
            destination = await asyncio.to_thread(
                _upload_destination,
                session_dir,
                upload.filename or name,
                saved,
            )
            # Copied in chunks: a whole scan is never held in memory.
            out = await asyncio.to_thread(destination.open, "wb")
            try:
                while chunk := await upload.read(1 << 20):
                    await asyncio.to_thread(out.write, chunk)
            finally:
                await asyncio.to_thread(out.close)
            saved += 1
        except OSError as exc:
            errors.append(f"{name}: {exc.strerror or 'write failed'}")
    report = scanmod.ScanReport(found_files=saved + unsupported, unsupported=unsupported)
    report.errors.extend(errors)
    await asyncio.to_thread(
        _finalize_upload_session,
        project_id,
        session_dir,
        report,
        lang,
        collection_id,
    )
    return ScanReportOut(**report.to_dict())


def _export_attachment(filename: str, *, inline: bool = False) -> dict[str, str]:
    fallback = filename.encode("ascii", "replace").decode().replace("?", "_").replace('"', "_")
    kind = "inline" if inline else "attachment"
    return {
        "Content-Disposition": f"{kind}; filename=\"{fallback}\"; filename*=UTF-8''{quote(filename)}"
    }


@router.get("/api/projects/{project_id}/export")
def export_project_route(
    project_id: int,
    _auth: ResourceRead,
    format: Literal[
        "page_zip", "alto_zip", "tei_xml", "docx", "pdf", "markdown", "text", "csv", "json"
    ] = "page_zip",
    collection: str | None = None,
    approved_only: bool = False,
    include_mets: bool = True,
    include_images: bool = False,
    page_ids: str | None = None,
    exclude_labels: str | None = None,
    tag_mode: Literal["none", "all", "selected"] = "all",
    tag_types: str | None = None,
    page_breaks: bool = True,
    line_breaks: bool = False,
    include_page_headers: bool = True,
):
    """Stream archival XML packages, TEI-XML, DOCX, or document exports for a project's pages."""
    body, filename = project_export.export_project(
        project_id,
        fmt=format,
        collection=collection,
        approved_only=approved_only,
        include_mets=include_mets,
        include_images=include_images,
        page_ids=page_ids,
        exclude_labels=exclude_labels,
        tag_mode=tag_mode,
        tag_types=tag_types,
        page_breaks=page_breaks,
        line_breaks=line_breaks,
        include_page_headers=include_page_headers,
    )
    if format in {"page_zip", "alto_zip"}:
        return StreamingResponse(
            body, media_type="application/zip", headers=_export_attachment(filename)
        )
    if format == "tei_xml":
        return Response(
            body, media_type="application/xml; charset=utf-8", headers=_export_attachment(filename)
        )
    if format == "docx":
        return StreamingResponse(
            body,
            media_type="application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            headers=_export_attachment(filename),
        )
    if format == "pdf":
        return StreamingResponse(
            body, media_type="application/pdf", headers=_export_attachment(filename)
        )
    if format == "markdown":
        return Response(
            body, media_type="text/markdown; charset=utf-8", headers=_export_attachment(filename)
        )
    if format == "text":
        return PlainTextResponse(body, headers=_export_attachment(filename))
    if format == "csv":
        return Response(
            "\ufeff" + body,
            media_type="text/csv; charset=utf-8",
            headers=_export_attachment(filename),
        )
    return JSONResponse(body, headers=_export_attachment(filename, inline=True))
