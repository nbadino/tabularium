"""API routes package.

`register_routers(app)` gathers every router; add new modules here as the milestones introduce
them.
"""

from __future__ import annotations

from fastapi import FastAPI

from . import (
    auth,
    benchmark,
    blocks,
    cloud,
    collections,
    consensus,
    datasets,
    deposit,
    entities,
    evaluate,
    iiif,
    live,
    models,
    page_tags,
    page_work,
    pages,
    playground,
    prelabel,
    projects,
    quality_audit,
    recognition,
    risk_control,
    search,
    settings,
    system,
    table_series,
    training,
    users,
    value_layer,
    visual_search,
    xml_imports,
    zip_imports,
)


def register_routers(app: FastAPI) -> None:
    # Public: health/info and the whole authentication gate (status/setup/login).
    app.include_router(system.router)
    app.include_router(auth.router)
    # Restricted: the rest of the API, protected by get_current_user in every router.
    app.include_router(settings.router)
    app.include_router(users.router)
    app.include_router(projects.router)
    app.include_router(pages.router)
    app.include_router(page_tags.router)
    app.include_router(collections.router)
    app.include_router(consensus.router)
    app.include_router(zip_imports.router)
    app.include_router(xml_imports.router)
    app.include_router(iiif.router)
    app.include_router(page_work.router)
    app.include_router(blocks.router)
    # WebSocket (presence/notifications): authentication and access are handled inside it, the
    # router has no HTTP dependencies.
    app.include_router(live.router)
    app.include_router(datasets.router)
    app.include_router(models.router)
    app.include_router(training.router)
    app.include_router(evaluate.router)
    app.include_router(benchmark.router)
    app.include_router(playground.router)
    app.include_router(prelabel.router)
    app.include_router(recognition.router)
    app.include_router(search.router)
    app.include_router(table_series.router)
    app.include_router(value_layer.router)
    app.include_router(quality_audit.router)
    app.include_router(entities.router)
    app.include_router(risk_control.router)
    app.include_router(visual_search.router)
    app.include_router(deposit.router)
    app.include_router(cloud.router)
