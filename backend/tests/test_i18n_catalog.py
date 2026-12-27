"""The catalogue of the backend strings, in the three languages.

Tabularium speaks three languages in the messages the backend sends to the UI too. A key present
in Italian and absent in French does not produce an error: it produces the *key* on the screen,
or an Italian sentence inside a French interface. It is a silent error, so a test catches it.
"""

from __future__ import annotations

import re

import pytest
from app.services import i18n

# `{name}` placeholders: they must be the same in all the languages, otherwise a translation
# "works" until a value to interpolate arrives.
_PLACEHOLDER = re.compile(r"\{(\w+)\}")


def test_every_language_has_the_same_keys():
    keys = {lang: set(catalog) for lang, catalog in i18n.CATALOG.items()}
    reference = keys[i18n.SOURCE]
    for lang, actual in keys.items():
        assert actual == reference, (
            f"keys differ between {i18n.SOURCE} and {lang}: "
            f"missing={sorted(reference - actual)} extra={sorted(actual - reference)}"
        )


def test_placeholders_match_across_languages():
    """`{url}` in Italian and `{lien}` in French is not a translation: it is a message that
    loses the value (or raises) at interpolation time."""
    for key, italian in i18n.CATALOG[i18n.SOURCE].items():
        expected = set(_PLACEHOLDER.findall(italian))
        for lang, catalog in i18n.CATALOG.items():
            if lang == i18n.SOURCE:
                continue
            found = set(_PLACEHOLDER.findall(catalog[key]))
            assert found == expected, (
                f"{key!r} in {lang}: placeholders {sorted(found)} instead of {sorted(expected)}"
            )


@pytest.mark.parametrize("lang", i18n.SUPPORTED)
def test_no_message_is_empty(lang):
    for key, value in i18n.CATALOG[lang].items():
        assert value.strip(), f"{key!r} empty in {lang}"


def test_msg_falls_back_to_the_key_when_unknown():
    """An unknown code stays visible instead of becoming an empty string: a code to translate is
    better than a mute screen."""
    assert i18n.msg("chiave_che_non_esiste", "it") == "chiave_che_non_esiste"


def test_a_missing_translation_falls_back_to_english_then_italian():
    """A language that lacks a key serves English, and English falls back to the
    Italian source: the UI stays readable before the translation lands."""
    key = next(iter(i18n.CATALOG[i18n.SOURCE]))
    originals = {lang: i18n.CATALOG[lang] for lang in ("en", "fr")}
    try:
        i18n.CATALOG["fr"] = {k: v for k, v in originals["fr"].items() if k != key}
        assert i18n.msg(key, "fr") == originals["en"][key]
        i18n.CATALOG["en"] = {k: v for k, v in originals["en"].items() if k != key}
        assert i18n.msg(key, "en") == i18n.CATALOG[i18n.SOURCE][key]
    finally:
        i18n.CATALOG.update(originals)


def test_every_constant_error_detail_is_in_the_catalog():
    # R11: an Italian `detail` with no catalog entry reaches English and French UIs
    # untranslated. Codes (snake_case) are translated by the frontend instead.
    import ast
    from pathlib import Path

    app = Path(__file__).resolve().parents[1] / "app"
    untranslated = []
    for path in app.rglob("*.py"):
        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
            if not (
                isinstance(node, ast.Call)
                and getattr(node.func, "id", getattr(node.func, "attr", "")) == "HTTPException"
            ):
                continue
            for kw in node.keywords:
                value = getattr(kw.value, "value", None)
                if kw.arg != "detail" or not isinstance(value, str):
                    continue
                if re.fullmatch(r"[a-z0-9_.]+|not found", value):
                    continue
                if i18n.localize_detail(value, "en") == value:
                    untranslated.append(f"{path.relative_to(app)}:{node.lineno} {value!r}")
    assert not untranslated, "\n".join(untranslated)


def test_a_client_without_a_language_gets_english() -> None:
    from app.services.i18n import parse_lang

    assert parse_lang(None) == "en"
    assert parse_lang("de-DE,de;q=0.9") == "en"
    assert parse_lang("it-IT,it;q=0.9") == "it"


def test_every_error_code_is_in_all_i18n_catalogs() -> None:
    """Every canonical AppError code must have translations in it, en, and fr."""
    from app.errors import ERROR_CODES

    for lang in i18n.SUPPORTED:
        missing = sorted(ERROR_CODES - set(i18n.CATALOG[lang]))
        assert not missing, f"ERROR_CODES missing in i18n.{lang}: {missing}"


def test_no_raw_http_exception_raises_in_backend_app() -> None:
    """Backend routes and services must raise AppError / raise_mapped_error, never raw HTTPException.

    Specifically blocks regressions that pass `detail=str(exc)` or hardcoded Italian strings
    directly to `HTTPException(...)`.
    """
    import ast
    from pathlib import Path

    app_dir = Path(__file__).resolve().parents[1] / "app"
    violations: list[str] = []
    for path in sorted(app_dir.rglob("*.py")):
        if path.name == "errors.py":
            continue
        tree = ast.parse(path.read_text(encoding="utf-8"))
        for node in ast.walk(tree):
            if not isinstance(node, ast.Call):
                continue
            func_name = getattr(node.func, "id", getattr(node.func, "attr", ""))
            if func_name == "HTTPException":
                violations.append(
                    f"{path.relative_to(app_dir)}:{node.lineno} raw HTTPException(...)"
                )
    assert not violations, (
        "Use AppError or raise_mapped_error instead of HTTPException:\n" + "\n".join(violations)
    )


def test_all_app_error_codes_are_registered() -> None:
    """Every string literal code passed to AppError(...) or raise_mapped_error(...) must be in ERROR_CODES."""
    import ast
    from pathlib import Path

    from app.errors import ERROR_CODES

    app_dir = Path(__file__).resolve().parents[1] / "app"
    unregistered: list[str] = []
    for path in sorted(app_dir.rglob("*.py")):
        if path.name == "errors.py":
            continue
        tree = ast.parse(path.read_text(encoding="utf-8"))
        for node in ast.walk(tree):
            if not isinstance(node, ast.Call):
                continue
            func_name = getattr(node.func, "id", getattr(node.func, "attr", ""))
            if func_name not in {"AppError", "raise_mapped_error"}:
                continue
            code_node = None
            if len(node.args) >= 2:
                code_node = node.args[1]
            for kw in node.keywords:
                if kw.arg == "code":
                    code_node = kw.value
            if isinstance(code_node, ast.Constant) and isinstance(code_node.value, str):
                if code_node.value not in ERROR_CODES:
                    unregistered.append(
                        f"{path.relative_to(app_dir)}:{node.lineno} {code_node.value!r}"
                    )
    assert not unregistered, "Unregistered error codes:\n" + "\n".join(unregistered)


def test_no_hardcoded_italian_msg_calls_in_backend_app() -> None:
    """Backend code must not hardcode Italian in i18n.msg(..., 'it') calls."""
    import ast
    from pathlib import Path

    app_dir = Path(__file__).resolve().parents[1] / "app"
    violations: list[str] = []
    for path in sorted(app_dir.rglob("*.py")):
        if path.name == "i18n.py":
            continue
        tree = ast.parse(path.read_text(encoding="utf-8"))
        for node in ast.walk(tree):
            if not isinstance(node, ast.Call):
                continue
            func_name = getattr(node.func, "id", getattr(node.func, "attr", ""))
            if func_name != "msg":
                continue
            lang_node = node.args[1] if len(node.args) >= 2 else None
            for kw in node.keywords:
                if kw.arg == "lang":
                    lang_node = kw.value
            if isinstance(lang_node, ast.Constant) and lang_node.value == "it":
                violations.append(
                    f"{path.relative_to(app_dir)}:{node.lineno} hardcoded msg(..., 'it')"
                )
    assert not violations, "Do not hardcode 'it' in i18n.msg():\n" + "\n".join(violations)
