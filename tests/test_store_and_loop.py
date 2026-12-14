"""Tests for LanceDB store, DataFusion SQL, open-coding loop, axial merge/apply, and divergence."""

from __future__ import annotations

from pathlib import Path

import pytest
from fake_quail import FakeQuailExecutor

from autopsy.agent import propose_axial_codes_with_agent
from autopsy.calibration import calibrate_axial_prevalence
from autopsy.config import Settings
from autopsy.demo_data import seed_demo_dataset
from autopsy.loop import ErrorAnalysisLoop, EventBus, PromptCompiler, compute_structural_divergence
from autopsy.quail_exec import (
    QuailExecutor,
    QuailUnavailableError,
    normalize_axial_apply_row,
    normalize_divergence_row,
    normalize_open_code_row,
)
from autopsy.store import DatasetStore


@pytest.mark.asyncio
async def test_store_crud_and_datafusion_sql(tmp_path: Path) -> None:
    store = DatasetStore("demo", str(tmp_path / "demo"))
    seed = await seed_demo_dataset(store)
    assert seed["imported_traces"] == 60

    # Check open_code_state filter clearly distinguishes coded, uncoded, no_issue
    uncoded = store.query_traces(open_code_state="uncoded")
    assert uncoded["total_count"] == 12
    assert uncoded["rows"][0]["open_code_state"] == "uncoded"

    no_issue = store.query_traces(open_code_state="no_issue")
    assert no_issue["total_count"] >= 10

    # Full DataFusion SQL on LanceDB tables (0 GPU)
    cols, rows = store.execute_datafusion_sql(
        "SELECT outcome, COUNT(*) AS n FROM traces GROUP BY outcome ORDER BY outcome"
    )
    assert "outcome" in cols
    assert len(rows) == 2

    # Note CRUD: add, update, delete
    tid = uncoded["rows"][0]["trace_id"]
    ann = await store.add_annotation({"trace_id": tid, "note_text": "Swallowed AssertionError"})
    assert len(store.list_annotations(trace_id=tid)) == 1
    await store.update_annotation(ann["annotation_id"], {"note_text": "Updated note"})
    assert store.list_annotations(trace_id=tid)[0]["note_text"] == "Updated note"
    assert await store.delete_annotation(ann["annotation_id"]) is True
    assert len(store.list_annotations(trace_id=tid)) == 0


@pytest.mark.asyncio
async def test_open_coding_uncoded_first_and_axial_flow(tmp_path: Path) -> None:
    cfg = Settings(storage_uri=str(tmp_path), rerun_debounce_s=0.05)
    store = DatasetStore("loop-test", str(tmp_path / "loop-test"))
    await seed_demo_dataset(store)

    bus = EventBus()
    loop = ErrorAnalysisLoop(cfg, FakeQuailExecutor(cfg), bus)

    # Start uncoded_first run: should code all 12 uncoded traces
    run = await loop.start_open_coding_run(store, mode="uncoded_first", await_completion=True)
    assert run["status"] == "succeeded"
    assert run["completed_rows"] == 12
    assert store.query_traces(open_code_state="uncoded")["total_count"] == 0

    # Agent proposes axial codes -> merge two -> Quail applies across open codes + span windows
    proposed = await propose_axial_codes_with_agent(store)
    assert len(proposed) >= 3

    active_ids = [a["axial_code_id"] for a in proposed if a["status"] == "active"]
    merged = await store.merge_axial_codes(active_ids[:2], target_name="Merged Failures")
    assert merged["name"] == "Merged Failures"

    applied = await loop.apply_axial_codes_with_quail(store)
    assert applied["run"]["status"] == "succeeded"
    assert applied["links_written"] >= 1


@pytest.mark.asyncio
async def test_structural_and_semantic_divergence(tmp_path: Path) -> None:
    cfg = Settings(storage_uri=str(tmp_path))
    store = DatasetStore("cmp-test", str(tmp_path / "cmp-test"))
    seed = await seed_demo_dataset(store)
    left_id = seed["trace_ids"]["django__14915_qwen"]
    right_id = seed["trace_ids"]["django__14915_sonnet"]

    left = store.get_trace_detail(left_id)
    right = store.get_trace_detail(right_id)
    assert left is not None and right is not None
    # Turns 1..4 match identically, Turn 5 diverges
    assert compute_structural_divergence(left, right) == 5

    loop = ErrorAnalysisLoop(cfg, FakeQuailExecutor(cfg), EventBus())
    res = await loop.run_semantic_divergence(store, left_id=left_id, right_id=right_id)
    assert len(res["comparisons"]) == 1
    assert "Turn 5" in res["comparisons"][0]["divergence_summary"]


@pytest.mark.asyncio
async def test_unconfigured_quail_raises_unavailable_instead_of_simulating(tmp_path: Path) -> None:
    cfg = Settings(storage_uri=str(tmp_path), quail_endpoint=None)
    store = DatasetStore("no-gpu", str(tmp_path / "no-gpu"))
    await seed_demo_dataset(store)
    exec_real = QuailExecutor(cfg)
    if exec_real.backend_mode == "unconfigured":
        loop = ErrorAnalysisLoop(cfg, exec_real, EventBus())
        with pytest.raises(QuailUnavailableError):
            await loop.start_open_coding_run(store, mode="uncoded_first", await_completion=True)


def test_real_quail_ai_sql_result_normalization() -> None:
    # 1. AI.MAP open-code output (`slug | turn N | root cause`)
    row_lookup = {"tr_1": {"trace_id": "tr_1", "turn_count": 12}}
    parsed_map = normalize_open_code_row(
        {
            "trace_id": "tr_1",
            "known_code": "other_new_issue",
            "open_code": "premature_truncation | turn 7 | Stopped parsing PDF after first page despite 4 remaining pages.",
        },
        row_lookup,
    )
    assert parsed_map["state"] == "coded"
    assert parsed_map["raw_code"] == "premature_truncation"
    assert parsed_map["evidence_turn"] == 7
    assert "4 remaining pages" in parsed_map["explanation"]

    # 2. AI.CLASSIFY stabilized code hit
    parsed_cls = normalize_open_code_row(
        {"trace_id": "tr_1", "known_code": "blind_retry_loop", "open_code": None},
        row_lookup,
    )
    assert parsed_cls["state"] == "coded"
    assert parsed_cls["raw_code"] == "blind_retry_loop"

    # 3. AI.CLASSIFY no_issue
    parsed_clean = normalize_open_code_row(
        {"trace_id": "tr_1", "known_code": "no_issue", "open_code": None},
        row_lookup,
    )
    assert parsed_clean["state"] == "no_issue"

    # 4. Fused multi-AI.IF axial-apply boolean columns
    axial_codes = [
        {"axial_code_id": "ax_1", "slug": "masked_test_failure"},
        {"axial_code_id": "ax_2", "slug": "blind_retry_loop"},
    ]
    ax_row = normalize_axial_apply_row(
        {"trace_id": "tr_1", "ax_masked_test_failure": False, "ax_blind_retry_loop": True},
        axial_codes,
        {"tr_1": {"evidence_turn": 7, "evidence_quote": "exit 1"}},
    )
    assert len(ax_row["matches"]) == 1
    assert ax_row["matches"][0]["axial_slug"] == "blind_retry_loop"
    assert ax_row["matches"][0]["evidence_turn"] == 7

    # 5. AI.MAP divergence over trace_pairs
    div = normalize_divergence_row(
        {
            "task_id": "task_10",
            "left_trace_id": "tr_fail",
            "right_trace_id": "tr_pass",
            "divergence_summary": "At turn 4, [FAIL] edited the vendored copy instead of the package module.",
        },
        {("tr_fail", "tr_pass"): {"left": {"task_id": "task_10"}, "structural_div_turn": 4}},
    )
    assert div["semantic_div_turn"] == 4
    assert div["structural_div_turn"] == 4


def test_compiled_queries_plan_in_real_quail_rust_planner() -> None:
    """Verify all compiled AI-SQL queries pass real Quail Rust/DataFusion planning on qwen4-35b-a3b-fp8."""
    import pyarrow as pa
    quail = pytest.importorskip("quail")
    from autopsy.loop import PromptCompiler

    compiler = PromptCompiler()
    cfg = quail.EngineConfig(model="qwen4-35b-a3b-fp8", device="h100-sxm")
    with quail.Session(config=cfg) as session:
        session.register(
            "trace_windows",
            pa.table(
                {
                    "window_id": ["tr_1::w0"],
                    "trace_id": ["tr_1"],
                    "start_turn": [1],
                    "end_turn": [6],
                    "window_text": ["[WINDOW 1/1 · Turns 1–6]\n[TURN 1] test failed"],
                }
            ),
            id_col="window_id",
        )
        session.register(
            "coding_windows",
            pa.table({"trace_id": ["tr_1"], "span_window": ["[OPEN CODE] edits_test_skip"]}),
            id_col="trace_id",
        )
        session.register(
            "trace_pairs",
            pa.table({
                "task_id": ["t1"],
                "left_trace_id": ["tr_f"],
                "right_trace_id": ["tr_p"],
                "pair_text": ["[FAIL] skipped\n[PASS] fixed"],
            }),
            id_col="task_id",
        )

        # 1. Cold-start AI.MAP
        p1 = str(session.sql(compiler.compile_open_coding([], [])["compiled_sql"]).explain())
        assert "ai_map" in p1

        # 2. Fused AI.CLASSIFY + conditional AI.MAP with shared KV pipeline
        p2 = str(
            session.sql(
                compiler.compile_open_coding([], ["edits_test_skip", "blind_retry_loop"])["compiled_sql"]
            ).explain()
        )
        assert "ai-classify:0 -> ai-map:0" in p2

        # 3. Fused multi-AI.IF axial apply with KV rewind, {braces} in definition, and apostrophes in name
        ax_sql = compiler.compile_axial_apply([
            {"slug": "masked_test_failure", "name": "Masked Test Failure", "definition": "Skips tests or emits {bad} JSON", "status": "active"},
            {"slug": "blind_retry_loop", "name": "Agent's Blind Retry Loop", "definition": "Repeats errors", "status": "active"},
            {"slug": "wrong_file_edit", "name": "Wrong File Edit", "definition": "Patches vendored copy", "status": "active"},
        ])
        p3 = str(session.sql(ax_sql).explain())
        assert "KV rewind=on" in p3
        assert "ai_filter:t -> ai_filter:t:1 -> ai_filter:t:2" in p3

        # 4. Pairwise semantic divergence AI.MAP
        p4 = str(session.sql(compiler.compile_semantic_divergence()).explain())
        assert "ai_map" in p4


def test_compile_axial_apply_document_first_kv_layout() -> None:
    import re

    compiler = PromptCompiler()
    axial_codes = [
        {"slug": "masked_test", "name": "Masked Test Failure", "definition": "Skips or weakens assertions", "status": "active"},
        {"slug": "retry_loop", "name": "Agent's Retry Loop", "definition": "Repeats failing command >=3x", "status": "active"},
        {"slug": "bad_json", "name": "Malformed JSON", "definition": "Returns invalid payload {error: null}", "status": "active"},
        {"slug": "wrong_file", "name": "Wrong File Edit", "definition": "Edits vendored copy", "status": "active"},
        {"slug": "ignored_cand", "name": "Candidate Only", "definition": "Should not appear", "status": "candidate"},
    ]
    sql = compiler.compile_axial_apply(axial_codes)
    assert "ignored_cand" not in sql
    assert "Agent''s Retry Loop" in sql

    templates = re.findall(r"AI\.IF\(PROMPT\('((?:''|[^'])*)',\s*t\.span_window\)\)", sql)
    assert len(templates) == 4

    sample_doc = "[OPEN CODE] edits_test_skip\n[TRACE WINDOW]\n" + ("turn output " * 80)
    rendered_prompts = []
    for tmpl in templates:
        assert tmpl.startswith("{0} "), f"Expected {{0}}-first template, got: {tmpl!r}"
        assert not tmpl.rstrip().endswith("{0}")
        rendered_prompts.append(tmpl.replace("{0}", sample_doc, 1))

    shared_prefix = f"{sample_doc} Does this trace window exhibit "
    for rendered in rendered_prompts:
        assert rendered.startswith(shared_prefix)
    # Suffixes must remain distinct across all K axial codes
    assert len(set(rendered_prompts)) == 4


def test_rogan_gladen_calibration_math_and_joint_bootstrap() -> None:
    # Biased judge: TPR=0.85, TNR=0.75 on true theta=0.20 inflates raw_rate to 0.37
    reviewed = (
        [(True, True)] * 17
        + [(True, False)] * 3
        + [(False, False)] * 60
        + [(False, True)] * 20
    )
    unlabeled = [True] * 333 + [False] * 567

    res1 = calibrate_axial_prevalence(reviewed, unlabeled, seed=42)
    res2 = calibrate_axial_prevalence(reviewed, unlabeled, seed=42)
    assert res1 == res2  # deterministic seed

    assert res1["calibratable"] is True
    assert res1["n_reviewed"] == 100
    assert res1["n_total"] == 1000
    assert res1["raw_rate"] == pytest.approx(0.37, abs=1e-4)
    assert res1["tpr"] == pytest.approx(0.85, abs=1e-4)
    assert res1["tnr"] == pytest.approx(0.75, abs=1e-4)
    assert res1["theta_hat"] == pytest.approx(0.20, abs=1e-4)
    assert 0.0 <= res1["ci_low"] < res1["theta_hat"] < res1["ci_high"] <= 1.0
    assert res1["calibration_note"] == ""

    # Joint bootstrap resamples BOTH reviewed and unlabeled sets: with a perfect judge on R,
    # a smaller unlabeled set must produce a strictly wider CI than a much larger one.
    perfect_reviewed = [(True, True)] * 10 + [(False, False)] * 10
    small_u = calibrate_axial_prevalence(perfect_reviewed, [True] * 15 + [False] * 15, seed=7)
    large_u = calibrate_axial_prevalence(perfect_reviewed, [True] * 1500 + [False] * 1500, seed=7)
    assert small_u["theta_hat"] == pytest.approx(0.5, abs=1e-4)
    assert large_u["theta_hat"] == pytest.approx(0.5, abs=1e-4)
    assert (small_u["ci_high"] - small_u["ci_low"]) > (large_u["ci_high"] - large_u["ci_low"])

    # Fully reviewed dataset (no unlabeled traces): reduces to human prevalence with valid CI
    all_rev = calibrate_axial_prevalence(
        [(True, True)] * 8 + [(True, False)] * 2 + [(False, False)] * 27 + [(False, True)] * 3,
        [],
        seed=42,
    )
    assert all_rev["calibratable"] is True
    assert all_rev["theta_hat"] == pytest.approx(0.25, abs=1e-4)
    assert 0.0 <= all_rev["ci_low"] < all_rev["theta_hat"] < all_rev["ci_high"] <= 1.0

    # Boundary clamping when raw_rate < 1 - TNR
    clamped = calibrate_axial_prevalence(
        [(True, True)] * 8 + [(True, False)] * 2 + [(False, False)] * 8 + [(False, True)] * 2,
        [False] * 200,
        seed=42,
    )
    assert clamped["calibratable"] is True
    assert clamped["theta_hat"] == 0.0
    assert 0.0 <= clamped["ci_low"] <= clamped["ci_high"] <= 1.0
    assert "clamped" in clamped["calibration_note"].lower()


def test_rogan_gladen_uncalibratable_edge_cases() -> None:
    # 1. Fewer than 20 human-reviewed traces
    too_few = calibrate_axial_prevalence([(True, True)] * 10 + [(False, False)] * 9, [True] * 50)
    assert too_few["calibratable"] is False
    assert too_few["theta_hat"] is None
    assert too_few["ci_low"] is None and too_few["ci_high"] is None
    assert too_few["n_reviewed"] == 19
    assert "20" in too_few["calibration_note"]

    # 2. Empty dataset
    empty = calibrate_axial_prevalence([], [])
    assert empty["calibratable"] is False
    assert empty["raw_rate"] == 0.0
    assert empty["tpr"] is None and empty["tnr"] is None

    # 3. Single-class reviews: all negative
    all_neg = calibrate_axial_prevalence([(False, False)] * 20 + [(False, True)] * 5, [True] * 30)
    assert all_neg["calibratable"] is False
    assert all_neg["tpr"] is None
    assert all_neg["tnr"] == pytest.approx(0.8, abs=1e-4)
    assert all_neg["theta_hat"] is None
    assert "positive" in all_neg["calibration_note"].lower()

    # 4. Single-class reviews: all positive
    all_pos = calibrate_axial_prevalence([(True, True)] * 20 + [(True, False)] * 5, [True] * 30)
    assert all_pos["calibratable"] is False
    assert all_pos["tpr"] == pytest.approx(0.8, abs=1e-4)
    assert all_pos["tnr"] is None
    assert all_pos["theta_hat"] is None
    assert "negative" in all_pos["calibration_note"].lower()

    # 5. TPR + TNR <= 1.0 (exact chance boundary and worse-than-chance)
    chance = calibrate_axial_prevalence(
        [(True, True)] * 5 + [(True, False)] * 5 + [(False, False)] * 5 + [(False, True)] * 5,
        [True] * 40 + [False] * 40,
    )
    assert chance["calibratable"] is False
    assert chance["theta_hat"] is None
    assert "<= 1" in chance["calibration_note"]

    inverted = calibrate_axial_prevalence(
        [(True, True)] * 3 + [(True, False)] * 7 + [(False, False)] * 6 + [(False, True)] * 4,
        [True] * 40 + [False] * 40,
    )
    assert inverted["calibratable"] is False
    assert inverted["tpr"] == pytest.approx(0.3, abs=1e-4)
    assert inverted["tnr"] == pytest.approx(0.6, abs=1e-4)
    assert inverted["theta_hat"] is None


@pytest.mark.asyncio
async def test_store_axial_calibration_joins_human_reviews(tmp_path: Path) -> None:
    store = DatasetStore("cal-test", str(tmp_path / "cal-test"))
    await seed_demo_dataset(store)

    # Initial seeded demo has only 3 annotations (<20 reviewed) -> uncalibratable
    before = {a["slug"]: a for a in store.list_axial_codes()}
    cal0 = before["masked_test_failure"]["calibration"]
    assert cal0["calibratable"] is False
    assert cal0["n_total"] == 60
    assert cal0["n_reviewed"] == 3

    # Passive page views alone must NOT count as human review labels
    all_traces = store.read_rows("traces")
    await store.record_human_view(all_traces[-1]["trace_id"])
    after_view = {a["slug"]: a for a in store.list_axial_codes()}
    assert after_view["masked_test_failure"]["calibration"]["n_reviewed"] == 3

    # Inject 4 false-positive Quail predictions for masked_test_failure on blind_retry_loop traces
    ax1 = before["masked_test_failure"]
    retry_tids = [
        c["trace_id"]
        for c in store.read_rows("codes")
        if c.get("is_active", True) and c.get("raw_code") == "blind_retry_loop"
    ]
    fp_links = [
        {
            "trace_id": tid,
            "axial_code_id": ax1["axial_code_id"],
            "axial_slug": ax1["slug"],
            "source": "quail_if",
            "confidence": 0.88,
        }
        for tid in retry_tids[:4]
    ]
    await store.set_trace_axial_codes(fp_links, replace_all=False)

    # Human reviews >=20 traces via accept + dismiss
    await store.review_open_codes(trace_ids=[], raw_code="edits_test_skip", status="accepted")
    await store.review_open_codes(trace_ids=[], raw_code="blind_retry_loop", status="accepted")
    await store.review_open_codes(trace_ids=[], raw_code="context_truncation_loop", status="accepted")
    before_dismiss_n = {a["slug"]: a for a in store.list_axial_codes()}["masked_test_failure"][
        "calibration"
    ]["n_reviewed"]

    # Dismissing unreviewed AI-draft traces persists `dismissed` and adds them as reviewed negatives
    ann_tids = {a["trace_id"] for a in store.list_annotations()}
    wrong_unreviewed = [
        c["trace_id"]
        for c in store.read_rows("codes")
        if c.get("is_active", True)
        and c.get("raw_code") == "wrong_file_edit"
        and c["trace_id"] not in ann_tids
    ]
    await store.review_open_codes(trace_ids=wrong_unreviewed[:3], status="dismissed")

    after = {a["slug"]: a for a in store.list_axial_codes()}
    cal = after["masked_test_failure"]["calibration"]
    assert cal["calibratable"] is True
    assert cal["n_reviewed"] == before_dismiss_n + 3
    assert cal["n_reviewed"] >= 20
    assert cal["n_total"] == 60
    assert cal["tpr"] is not None and cal["tnr"] is not None
    assert cal["tnr"] < 1.0
    assert cal["theta_hat"] < cal["raw_rate"]
    assert 0.0 <= cal["ci_low"] <= cal["theta_hat"] <= cal["ci_high"] <= 1.0

