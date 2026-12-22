"""The model support rows: one derivation for the docs tables and the About page."""
from fastapi.testclient import TestClient

from app.db import init_db
from app.main import app
from app.services import custom_models, model_support

PLACES = ("nvidia", "apple", "rented")
RUNS = {"vllm", "sglang", "mlx", "onnxruntime", "hosted", "rented", "unavailable"}


def test_every_place_is_declared():
    rows = model_support.support_rows()
    assert rows
    for row in rows:
        assert {row[place] for place in PLACES} <= RUNS, row
        assert row["training"] in {"verified", "experimental", "planned", "unavailable"}, row
        assert any(row[place] != "unavailable" for place in PLACES), row


def test_the_api_lists_the_built_in_models_only():
    init_db()
    custom = custom_models.create({"display_name": "Mine", "hf_repo": "org/mine"})
    try:
        with TestClient(app) as client:
            res = client.get("/api/models/support")
        assert res.status_code == 200
        items = {item["adapter_id"]: item for item in res.json()["items"]}
        assert custom["id"] not in items
        assert items["monkeyocrv2-parsing"]["nvidia"] == "vllm"
        assert items["monkeyocrv2-parsing"]["training"] == "verified"
    finally:
        custom_models.delete(custom["id"])
