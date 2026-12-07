"""Tests for LanceDB store, DataFusion SQL, open-coding loop, axial merge/apply, and divergence."""

from __future__ import annotations

from pathlib import Path

import pytest

from quail_ea.agent import propose_axial_codes_with_agent
from quail_ea.config import Settings
from quail_ea.demo_data import seed_demo_dataset
from quail_ea.loop import ErrorAnalysisLoop, EventBus, compute_structural_divergence
from quail_ea.quail_exec import (
    QuailExecutor,
    normalize_axial_apply_row,
    normalize_divergence_row,
    normalize_open_code_row,
)
from quail_ea.store import DatasetStore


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
    loop = ErrorAnalysisLoop(cfg, QuailExecutor(cfg), bus)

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

    loop = ErrorAnalysisLoop(cfg, QuailExecutor(cfg), EventBus())
    res = await loop.run_semantic_divergence(store, left_id=left_id, right_id=right_id)
    assert len(res["comparisons"]) == 1
    assert "Turn 5" in res["comparisons"][0]["divergence_summary"]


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

