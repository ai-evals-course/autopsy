import csv
import io

import pytest
from fake_quail import FakeQuailExecutor
from fastapi.testclient import TestClient

from autopsy.config import Settings
from autopsy.demo_data import seed_demo_dataset
from autopsy.loop import ErrorAnalysisLoop, EventBus, comparison_text, compute_structural_divergence
from autopsy.server import create_app
from autopsy.store import DatasetStore


@pytest.mark.asyncio
async def test_notes_do_not_accept_labels_and_preview_has_no_side_effects(tmp_path):
    store = DatasetStore("local", str(tmp_path))
    await seed_demo_dataset(store)
    cfg = Settings()
    loop = ErrorAnalysisLoop(cfg, FakeQuailExecutor(cfg), EventBus())
    tid = store.query_traces(open_code_state="uncoded")["rows"][0]["trace_id"]
    await store.add_annotation(
        {"trace_id": tid, "note_text": "Check the action", "turn_number": 7, "is_exemplar": True}
    )
    assert store.get_trace_detail(tid)["review_status"] == "uncoded"
    assert (
        "Check the action] -> failure_mode | turn 7"
        in loop.preview_open_coding(store)["instruction_text"]
    )
    before = store.list_prompt_versions(), store.list_runs()
    assert (await loop.start_open_coding_run(store, dry_run=True))["status"] == "preview"
    assert (store.list_prompt_versions(), store.list_runs()) == before
    await loop.start_open_coding_run(store, await_completion=True)
    assert (await loop.start_open_coding_run(store))["status"] == "empty"
    assert store.get_trace_detail(tid)["review_status"] == "ai_draft"
    await store.review_open_codes(trace_ids=[tid])
    assert store.get_trace_detail(tid)["review_status"] == "accepted"
    await loop.start_open_coding_run(store, mode="refresh_all", await_completion=True)
    assert store.get_trace_detail(tid)["review_status"] == "ai_draft"


def test_full_exports_and_stable_pages_include_unknown_outcomes(tmp_path):
    app = create_app(Settings(storage_uri=str(tmp_path)))
    store = app.state.registry.get_dataset("sample")
    store.add_traces_and_spans(
        [
            {"trace_id": str(i), "external_id": str(i), "outcome": "", "ingested_at": "same"}
            for i in range(121)
        ],
        [],
    )
    with TestClient(app) as client:
        url = "/d/sample/traces."
        page = client.get(url + "json?outcome=unknown").json()
        tail = client.get(url + "json?outcome=unknown&offset=100").json()
        assert len(page["rows"]) == 100
        assert len({r["trace_id"] for r in page["rows"] + tail["rows"]}) == 121
        assert len(list(csv.DictReader(io.StringIO(client.get(url + "csv").text)))) == 121
        assert len(client.get(url + "json?export=true").json()["rows"]) == 121


@pytest.mark.asyncio
async def test_comparison_includes_both_transcripts_and_actual_outcomes(tmp_path):
    store = DatasetStore("sample", str(tmp_path))
    ids = (await seed_demo_dataset(store))["trace_ids"]
    left = store.get_trace_detail(ids["django__14915_sonnet"])
    right = store.get_trace_detail(ids["django__14915_qwen"])
    assert compute_structural_divergence(left, left) == 0
    text = comparison_text({"left": left, "right": right, "structural_div_turn": 5})
    assert text.count("Turn 5:") == 2
    assert f"[LEFT] {left['trace_id']} · pass" in text
    assert f"[RIGHT] {right['trace_id']} · fail" in text


async def test_existing_notes_gain_related_turns_without_reimport(tmp_path):
    import pyarrow as pa

    from autopsy.schemas import ANNOTATIONS_SCHEMA

    store = DatasetStore("local", str(tmp_path))
    schema = pa.schema([f for f in ANNOTATIONS_SCHEMA if f.name != "related_turns"])
    old = pa.Table.from_pylist(
        [{"annotation_id": "ann_sample", "note_text": "Original observation"}], schema=schema
    )
    store.db.create_table("annotations", data=old, mode="overwrite")
    reopened = DatasetStore("local", str(tmp_path))
    (note,) = reopened.list_annotations()
    assert note["note_text"] == "Original observation"
    await reopened.update_annotation("ann_sample", {"related_turns": [5, 8]})
    assert reopened.list_annotations()[0]["related_turns"] == [5, 8]
