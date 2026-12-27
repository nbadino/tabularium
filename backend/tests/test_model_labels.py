"""Test of the native → canonical bridge (Tabularium's internal vocabulary)."""

from __future__ import annotations

from app.services import labeling, model_labels


def _labels(*, custom: list | None = None):
    settings = {"labels": custom} if custom else {}
    return labeling.project_schema(settings).labels


def test_normalize_unifies_separators_and_case():
    assert model_labels.normalize_label("Table_Document") == "table document"
    assert model_labels.normalize_label("List-Item") == "list item"
    assert model_labels.normalize_label("  PAGE   NUMBER ") == "page number"


def test_resolve_canonical_name_directly():
    # The models that already speak the canonical one (MonkeyOCRv2).
    assert model_labels.resolve_native_label("Table", _labels(), "monkeyocrv2-parsing") == "Table"
    assert model_labels.resolve_native_label("issue_date", _labels()) == "Issue-date"


def test_resolve_via_adapter_map():
    # PaddleOCR-VL: `number` → Issue-number; MinerU: `doc_title` → Title.
    assert model_labels.resolve_native_label("number", _labels(), "paddleocr-vl") == "Issue-number"
    assert model_labels.resolve_native_label("doc_title", _labels(), "mineru2.5") == "Title"


def test_resolve_via_default_alias():
    # Synonyms declared on the default classes: `document_date` → Issue-date.
    assert model_labels.resolve_native_label("document_date", _labels()) == "Issue-date"
    assert model_labels.resolve_native_label("grid", _labels()) == "Table"


def test_resolve_via_project_alias_bridges_a_new_model_token():
    labels = _labels(
        custom=[
            {
                "name": "Vessel-name",
                "color": "#3a5f7d",
                "short": "VSL",
                "prompt_kind": "text",
                "prompt": "text",
                "aliases": ["ship_name", "Table_document"],
            }
        ]
    )
    assert model_labels.resolve_native_label("ship_name", labels) == "Vessel-name"
    assert model_labels.resolve_native_label("Table_document", labels) == "Vessel-name"


def test_resolve_is_none_when_unmapped_or_out_of_schema():
    # A token never seen: no implicit coercion, the caller decides.
    assert model_labels.resolve_native_label("bogus_xyz", _labels()) is None
    # `footer` maps to Page-footer, which is NOT in the project: it stays out.
    assert model_labels.resolve_native_label("footer", _labels(), "mineru2.5") is None
    # If the project adds the public class, then it resolves.
    labels = _labels(
        custom=[
            {
                "name": "Page-footer",
                "color": "#45594f",
                "short": "PGF",
                "prompt_kind": "text",
                "prompt": "text",
            }
        ]
    )
    assert model_labels.resolve_native_label("footer", labels, "mineru2.5") == "Page-footer"


def test_adapter_map_wins_over_generic_alias():
    # For MinerU `page_number` is Page-footer, not Issue-number (the default alias of
    # Issue-number is `number`, not `page_number`): the model's semantics beats the generic
    # synonym.
    labels = _labels(
        custom=[
            {
                "name": "Page-footer",
                "color": "#45594f",
                "short": "PGF",
                "prompt_kind": "text",
                "prompt": "text",
            }
        ]
    )
    assert model_labels.resolve_native_label("page_number", labels, "mineru2.5") == "Page-footer"


def test_gemini_argon_knows_only_the_labels_its_prompt_offers():
    """Its prompt lists the classes it may answer with: it cannot "already know"
    Caption, Footnote or Page-footer, which the prompt never offers."""
    from app.services import model_adapters, model_labels

    adapter = model_adapters.get_adapter("gemini-argon")
    known = model_labels.known_canonical("gemini-argon")
    assert {"Caption", "Footnote", "Page-footer"}.isdisjoint(known)
    assert {"Title", "Table", "Section-header"} <= known
    for label in known:
        assert label in adapter.prompt_for("end2end")
