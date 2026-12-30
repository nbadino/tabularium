"""Pure unit tests for selective risk control, optional logprobs, and weighted consensus."""

from __future__ import annotations

import math
import random

import pytest
from app.domain import audit as audit_domain
from app.domain import consensus as consensus_domain
from app.domain import inference as inference_domain
from app.domain import risk_control as rc
from app.services import inference as inference_svc


def test_binomial_cdf_and_clopper_pearson_exact_values() -> None:
    assert rc.binomial_cdf_le(0, 10, 0.5) == pytest.approx(0.5**10, rel=1e-12)
    assert rc.binomial_cdf_le(2, 5, 0.4) == pytest.approx(
        sum(math.comb(5, i) * (0.4**i) * (0.6 ** (5 - i)) for i in range(3)),
        rel=1e-12,
    )
    assert rc.binomial_cdf_le(0, 0, 0.5) == 1.0
    assert rc.binomial_cdf_le(-1, 5, 0.5) == 0.0
    assert rc.binomial_cdf_le(5, 5, 0.5) == 1.0
    assert rc.binomial_cdf_le(1, 5, 0.0) == 1.0
    assert rc.binomial_cdf_le(1, 5, 1.0) == 0.0

    # Large-n stability: must stay finite and bounded without overflow/underflow.
    large_p = rc.binomial_cdf_le(10, 5000, 0.02)
    assert 0.0 <= large_p <= 1.0
    assert large_p < 1e-12

    # Exact closed-form for k=0: 1 - delta^(1/n).
    cp_0_100 = rc.clopper_pearson_upper(0, 100, 0.05)
    assert cp_0_100 == pytest.approx(1.0 - 0.05 ** (1.0 / 100.0), abs=1e-12)

    # Known exact binomial upper bound for k=2, n=100, delta=0.05: Pr[Bin(100, p) <= 2] == 0.05.
    cp_2_100 = rc.clopper_pearson_upper(2, 100, 0.05)
    assert cp_2_100 == pytest.approx(0.06169, abs=1e-4)
    assert rc.binomial_cdf_le(2, 100, cp_2_100) == pytest.approx(0.05, abs=1e-10)

    # Edge cases and parameter validation.
    assert rc.clopper_pearson_upper(0, 0, 0.05) == 1.0
    assert rc.clopper_pearson_upper(5, 5, 0.05) == 1.0
    assert rc.clopper_pearson_p_value(0, 0, 0.02) == 1.0
    with pytest.raises(ValueError):
        rc.clopper_pearson_upper(0, 10, 0.0)
    with pytest.raises(ValueError):
        rc.clopper_pearson_upper(0, 10, 1.0)
    with pytest.raises(ValueError):
        rc.clopper_pearson_p_value(0, 10, -0.1)


def test_score_item_risk_monotonicity_and_unchecked_floor() -> None:
    clean = rc.RiskSignals(block_count=4, drafts=0, checked=True)
    assert rc.score_item_risk(clean) == 0.0

    with_sum = rc.RiskSignals(block_count=4, sums_failed=1, sums_checked=2, checked=True)
    with_more_sums = rc.RiskSignals(block_count=4, sums_failed=3, sums_checked=4, checked=True)
    assert 0.0 < rc.score_item_risk(with_sum) < rc.score_item_risk(with_more_sums) <= 1.0

    with_parse = rc.RiskSignals(block_count=4, value_parse_failed=2, checked=True)
    with_digits = rc.RiskSignals(block_count=4, digits_doubts=2, checked=True)
    with_text = rc.RiskSignals(block_count=4, text_doubts=2, checked=True)
    with_missing = rc.RiskSignals(block_count=4, missing_doubts=2, checked=True)
    for sig in (with_parse, with_digits, with_text, with_missing):
        assert rc.score_item_risk(sig) > 0.0
    assert rc.score_item_risk(with_digits) > rc.score_item_risk(with_text)

    low_ent = rc.RiskSignals(block_count=4, checked=True, mean_entropy=0.05, min_margin=4.0)
    high_ent = rc.RiskSignals(block_count=4, checked=True, mean_entropy=0.85, min_margin=4.0)
    low_mar = rc.RiskSignals(block_count=4, checked=True, mean_entropy=0.05, min_margin=0.05)
    assert rc.score_item_risk(high_ent) > rc.score_item_risk(low_ent)
    assert rc.score_item_risk(low_mar) > rc.score_item_risk(low_ent)

    unchecked = rc.RiskSignals(block_count=4, drafts=0, checked=False)
    assert rc.score_item_risk(unchecked) >= rc.UNCHECKED_RISK_FLOOR


def test_calibrate_ltt_holm_bonferroni_rejection_and_non_rejection() -> None:
    empty_res = rc.calibrate_ltt([], alpha=0.02, delta=0.05)
    assert empty_res.certified is False
    assert empty_res.threshold is None
    assert empty_res.reason == "no_observations"

    # 300 clean items at score 0.10, 100 noisy items at score 0.80 with high error rate.
    obs = [
        rc.RiskObservation(item_id=f"ok-{i}", stratum="col_a", score=0.10, is_error=False)
        for i in range(300)
    ] + [
        rc.RiskObservation(item_id=f"bad-{i}", stratum="col_a", score=0.80, is_error=(i % 2 == 0))
        for i in range(100)
    ]
    res = rc.calibrate_ltt(obs, alpha=0.02, delta=0.05, grid=(0.05, 0.20, 0.50, 0.90))
    assert res.certified is True
    assert res.threshold == 0.50
    assert res.selected_n == 300
    assert res.selected_k == 0
    assert res.upper_bound is not None and res.upper_bound <= 0.02
    assert res.grid[0].rejected is False  # n=0 cannot be rejected
    assert res.grid[1].rejected is True
    assert res.grid[2].rejected is True
    assert res.grid[3].rejected is False

    # High error rate everywhere fails to reject any threshold.
    bad_obs = [
        rc.RiskObservation(item_id=f"e-{i}", stratum="col_a", score=0.10, is_error=(i < 5))
        for i in range(50)
    ]
    uncert = rc.calibrate_ltt(bad_obs, alpha=0.02, delta=0.05, grid=(0.10, 0.50))
    assert uncert.certified is False
    assert uncert.threshold is None
    assert uncert.reason == "no_threshold_certified"

    # Verify Holm-Bonferroni stops at first failure instead of skipping a higher p-value.
    step_obs = [
        rc.RiskObservation(item_id=f"s1-{i}", stratum="a", score=0.10, is_error=False)
        for i in range(30)
    ] + [
        rc.RiskObservation(item_id=f"s2-{i}", stratum="a", score=0.30, is_error=(i == 0))
        for i in range(10)
    ]
    step_res = rc.calibrate_ltt(step_obs, alpha=0.10, delta=0.05, grid=(0.10, 0.30))
    # p(0.10) = 0.9^30 = 0.04239 > 0.05/2 = 0.025, so rank 1 fails and nothing is rejected.
    assert step_res.certified is False
    assert all(not pt.rejected for pt in step_res.grid)


def test_calibrate_mondrian_ltt_isolates_empty_and_allocates_delta() -> None:
    empty_only = [
        rc.RiskObservation(
            item_id=f"empty-{i}",
            stratum=audit_domain.EMPTY_STRATUM,
            score=0.0,
            is_error=False,
        )
        for i in range(250)
    ]
    only_res = rc.calibrate_mondrian_ltt(empty_only, alpha=0.02, delta=0.05)
    assert only_res.certified is False
    assert only_res.global_threshold is None
    assert only_res.reason == "no_nonempty_strata"
    assert only_res.empty_stratum is not None

    # Two active non-empty strata + noisy empty stratum that must NOT break certification.
    obs = (
        [
            rc.RiskObservation(item_id=f"a-{i}", stratum="Tons", score=0.05, is_error=False)
            for i in range(350)
        ]
        + [
            rc.RiskObservation(item_id=f"b-{i}", stratum="Port", score=0.15, is_error=False)
            for i in range(350)
        ]
        + [
            rc.RiskObservation(item_id=f"b-hi-{i}", stratum="Port", score=0.70, is_error=True)
            for i in range(40)
        ]
        + [
            rc.RiskObservation(
                item_id=f"emp-{i}",
                stratum=audit_domain.EMPTY_STRATUM,
                score=0.05,
                is_error=True,
            )
            for i in range(30)
        ]
    )
    res = rc.calibrate_mondrian_ltt(obs, alpha=0.02, delta=0.05, grid=(0.05, 0.20, 0.80))
    assert res.active_strata_count == 2
    assert res.delta_per_stratum == pytest.approx(0.025)
    assert res.all_strata_certified is True
    assert res.certified is True
    assert res.strata["Tons"].threshold == 0.80
    assert res.strata["Port"].threshold == 0.20
    assert res.global_threshold == 0.20
    assert res.empty_stratum is not None and res.empty_stratum.certified is False

    sentence = rc.citable_risk_sentence(
        {
            "certified": True,
            "threshold": res.global_threshold,
            "alpha": 0.02,
            "delta": 0.05,
            "calibration_cells": len(obs),
            "low_risk_pages": 12,
            "population_pages": 20,
        }
    )
    assert "Learn-Then-Test" in sentence
    assert "Clopper-Pearson" in sentence
    assert "Holm-Bonferroni" in sentence
    assert "·" not in sentence


def test_openai_logprobs_request_and_summary() -> None:
    content = inference_domain.openai_content("data:image/png;base64,AA==", "Parse")
    base = inference_domain.openai_request("m", content, max_tokens=100, stream=False)
    assert "logprobs" not in base
    assert "top_logprobs" not in base

    with_lp = inference_domain.openai_request(
        "m", content, max_tokens=100, stream=False, logprobs=True, top_logprobs=99
    )
    assert with_lp["logprobs"] is True
    assert with_lp["top_logprobs"] == 20

    assert inference_domain.summarize_openai_logprobs(None) is None
    assert inference_domain.summarize_openai_logprobs([]) is None
    assert inference_domain.summarize_openai_logprobs([{"token": "x", "logprob": "bad"}]) is None

    summary = inference_domain.summarize_openai_logprobs(
        [
            {
                "token": "1",
                "logprob": -0.05,
                "top_logprobs": [{"token": "1", "logprob": -0.05}, {"token": "7", "logprob": -3.0}],
            },
            {
                "token": "2",
                "logprob": -1.2,
                "top_logprobs": [{"token": "2", "logprob": -1.2}],
            },
        ]
    )
    assert summary is not None
    assert summary["token_count"] == 2
    assert summary["low_conf_tokens"] == 1
    assert summary["min_logprob"] == pytest.approx(-1.2)
    assert summary["min_margin"] == pytest.approx(2.95)
    assert 0.0 <= summary["mean_entropy"] <= 1.0

    # Extreme negative logprob does not raise math domain errors.
    extreme = inference_domain.summarize_openai_logprobs([{"token": "?", "logprob": -1000.0}])
    assert extreme is not None and math.isfinite(extreme["mean_entropy"])
    assert extreme["min_margin"] is None

    # Service extraction & stream accumulation helpers.
    payload = {
        "choices": [
            {
                "logprobs": {
                    "content": [
                        {
                            "token": "A",
                            "logprob": -0.1,
                            "top_logprobs": [
                                {"token": "A", "logprob": -0.1},
                                {"token": "B", "logprob": -2.1},
                            ],
                        }
                    ]
                }
            }
        ]
    }
    extracted = inference_svc.extract_openai_logprobs(payload)
    assert extracted is not None and extracted["token_count"] == 1
    acc: list[dict] = []
    inference_svc.accumulate_stream_logprobs(payload, acc)
    assert len(acc) == 1


def test_weighted_consensus_and_confidence_summary() -> None:
    assert consensus_domain.compute_model_weights(None) == {}
    assert consensus_domain.compute_model_weights({}) == {}
    weights = consensus_domain.compute_model_weights({"a": 0.9, "b": 0.1, "c": 0.5})
    assert sum(weights.values()) / len(weights) == pytest.approx(1.0)
    assert weights["a"] > weights["c"] > weights["b"]
    # Floor 0.2 ensures model b (score 0.1) equals floor ratio against 0.9 and 0.5.
    assert weights["b"] / weights["a"] == pytest.approx(0.2 / 0.9)

    outputs = {
        "strong": [{"label": "Table", "points": [[0, 0], [100, 100]], "content": "100"}],
        "weak1": [{"label": "Text", "points": [[0, 0], [100, 100]], "content": "100"}],
        "weak2": [{"label": "Text", "points": [[0, 0], [100, 100]], "content": "109"}],
    }
    plain = consensus_domain.compare_page(outputs)
    assert "confidence" not in plain
    assert plain["clusters"][0]["label"] == "Text"

    weighted = consensus_domain.compare_page(
        outputs,
        model_weights={"strong": 5.0, "weak1": 1.0, "weak2": 1.0},
        model_confidences={"strong": {"mean_entropy": 0.1, "min_margin": 2.0, "min_logprob": -0.2}},
    )
    assert weighted["clusters"][0]["label"] == "Table"
    assert weighted["confidence"]["has_logprobs"] is True
    assert weighted["confidence"]["mean_entropy"] == pytest.approx(0.1)
    assert weighted["confidence"]["min_margin"] == pytest.approx(2.0)
    assert weighted["confidence"]["min_logprob"] == pytest.approx(-0.2)


def _obs(stratum: str, score: float, n: int, *, wrong: bool = False) -> list[rc.RiskObservation]:
    return [
        rc.RiskObservation(
            item_id=f"{stratum}-{score}-{i}", stratum=stratum, score=score, is_error=wrong
        )
        for i in range(n)
    ]


def test_global_threshold_must_have_passed_in_every_stratum() -> None:
    # A passes only at a high threshold, B only at a low one. The minimum of the two (0.45) was
    # never certified in A, where all 5 audited cells below it are wrong.
    a = _obs("A", 0.05, 5, wrong=True) + _obs("A", 0.6, 1000)
    b = _obs("B", 0.05, 400) + _obs("B", 0.5, 100, wrong=True)
    res = rc.calibrate_mondrian_ltt(a + b, alpha=0.02, delta=0.05)
    assert res.strata["A"].certified and res.strata["B"].certified
    assert res.certified is False
    assert res.global_threshold is None
    assert res.reason == "no_common_threshold"


def test_stratum_without_audited_cells_blocks_the_certificate() -> None:
    res = rc.calibrate_mondrian_ltt(
        _obs("Tons", 0.05, 800), alpha=0.02, delta=0.05, required_strata=("Tons", "Port")
    )
    assert res.active_strata_count == 2
    assert res.strata["Port"].reason == "no_observations"
    assert res.certified is False


def test_random_draw_keeps_the_promised_confidence_when_errors_cluster_on_pages() -> None:
    # 400 pages of 25 cells; half the cells of 20 pages are wrong, so the true rate is 2.6%.
    population = [i % 2 == 0 and page < 20 for page in range(400) for i in range(25)]
    rate = sum(population) / len(population)
    rng = random.Random(3)
    runs = 400
    false_certificates = sum(
        rc.calibrate_ltt(
            [rc.RiskObservation("c", "a", 0.05, wrong) for wrong in rng.sample(population, 1000)],
            alpha=rate - 1e-4,
            delta=0.05,
            grid=(0.05,),
        ).certified
        for _ in range(runs)
    )
    assert false_certificates / runs <= 0.05
