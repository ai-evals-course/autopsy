import asyncio
import json

import pytest
from fastapi.testclient import TestClient

from autopsy.config import Settings
from autopsy.demo_data import seed_demo_dataset
from autopsy.server import create_app


@pytest.fixture
def client(tmp_path):
    app = create_app(Settings(storage_uri=str(tmp_path)))
    asyncio.run(seed_demo_dataset(app.state.registry.get_dataset("sample")))
    with TestClient(app) as c:
        yield c


api = "/api/v1/datasets/sample"


def queue(client, mode, **kwargs):
    r = client.post(api + "/queue", json={"mode": mode, **kwargs})
    r.raise_for_status()
    return r.json()


def decide(client, batch, hit, verdict):
    body = {
        key: batch[key] for key in ["scope", "revision", "seed", "mode", "filters", "population"]
    }
    return client.post(
        api + "/assessments", json={**body, "trace_id": hit["trace_id"], "verdict": verdict}
    )


def test_sample_respects_filters_seed_and_prior_decisions(client):
    batch = queue(client, "sample", seed=82, size=5, outcome="fail")
    assert batch == queue(client, "sample", seed=82, size=5, outcome="fail")
    assert len({h["trace_id"] for h in batch["hits"]}) == 5
    first = batch["hits"][0]
    assert decide(client, batch, first, "ok").is_success
    assert first["trace_id"] not in [
        h["trace_id"] for h in queue(client, "sample", size=500)["hits"]
    ]
    all_hits = queue(client, "random", size=500, outcome="fail")["hits"]
    assert len(all_hits) == batch["population"]
    assert any(h["verdict"] == "ok" for h in all_hits)
    assert decide(client, batch, first, "clear").is_success
    assert batch == queue(client, "sample", seed=82, size=5, outcome="fail")


def test_audit_freezes_predictions_and_rejects_stale_definitions(client):
    tid = queue(client, "random", size=1)["hits"][0]["trace_id"]
    note = client.post(
        api + "/annotations",
        json={
            "trace_id": tid,
            "turn_number": 1,
            "related_turns": [2],
            "note_text": "Check command output",
            "quoted_excerpt": "test",
        },
    ).json()
    assert note["related_turns"] == [2]
    assert not note["is_exemplar"]
    hits = queue(client, "similar", source=note["annotation_id"])["hits"]
    assert hits and all(h["trace_id"] != tid and h["turn"] for h in hits)
    body = {
        "name": "Missing output",
        "definition": "Did not read test output",
        "annotation_ids": [note["annotation_id"]],
    }
    category = client.post(api + "/axial-codes", json=body).json()["axial_code_id"]
    assert client.post(api + "/axial-codes", json=body).status_code == 409
    audit = queue(client, "audit", source=category)
    assert sum(h["reason"] == "Tagged" for h in audit["hits"]) == 1
    for hit in audit["hits"]:
        assert decide(client, audit, hit, "miss" if hit["trace_id"] == tid else "match").is_success

    def checks():
        rows = client.get("/d/sample/axial-codes.json").json()["axial_codes"]
        return next(r for r in rows if r["axial_code_id"] == category)["checks"]

    assert checks()["false_positives"] == 1
    assert checks()["missed"] == 9
    discovery = queue(client, "counterexamples", source=category)
    assert discovery["hits"]
    assert decide(client, discovery, discovery["hits"][0], "unsure").is_success
    assert checks()["missed"] == 9
    report = client.get(f"/d/sample/findings/{category}.json").json()
    assert report["checked"] == 10
    assert next(r for r in report["evidence"] if r["trace_id"] == tid)["tag_at_audit"] == "human"
    assert client.patch(
        api + "/axial-codes/" + category, json={"definition": "New boundary"}
    ).is_success
    assert not any(checks().values())
    assert decide(client, audit, audit["hits"][0], "match").status_code == 400
    assert len(client.get("/d/sample/assessments.json").json()["rows"]) == 11


def test_sessions_cannot_cross_datasets_or_providers(client, monkeypatch):
    async def stream(store, provider, session_id, **_):
        assert session_id in (None, "native")
        yield {"type": "session", "session_id": "native"}
        yield {"type": "done", "session_id": "native"}

    monkeypatch.setattr(client.app.state.agent, "chat_stream", stream)
    url = api + "/agent/chat/stream"
    body = {"provider": "codex", "message": "Compare"}
    assert client.post(url, json=body, headers={"origin": "https://example.com"}).status_code == 403
    response = client.post(url, json=body)
    token = json.loads(response.text.splitlines()[0])["session_id"]
    assert token != "native"
    body["session_id"] = token
    assert client.post(url, json=body).is_success
    assert client.post(url.replace("sample", "other"), json=body).status_code == 409
    assert client.post(url, json={**body, "provider": "claude"}).status_code == 409


def test_reviewers_can_split_examples_and_measure_frequency_separately(client):
    rows = queue(client, "unannotated", size=500)["hits"]
    trace_ids = [r["trace_id"] for r in rows[:3]]
    notes = []
    for tid in trace_ids:
        n = client.post(
            api + "/annotations",
            json={
                "trace_id": tid,
                "turn_number": 1,
                "note_text": "Did not verify the result",
                "suggested_code": "missing verification",
                "related_notes": notes[:1],
            },
        ).json()
        notes.append(n["annotation_id"])
    assert n["related_notes"] == notes[:1]
    assert not set(trace_ids).intersection(
        r["trace_id"] for r in queue(client, "unannotated", size=500)["hits"]
    )
    assert queue(client, "outliers")["hits"]
    for mode in ("next", "previous"):
        assert queue(client, mode, source=trace_ids[0])["hits"][0]["trace_id"] not in trace_ids
    progress = client.get("/d/sample/discovery.json").json()
    assert ["missing verification", 3] in progress["labels"]
    source = client.post(
        api + "/axial-codes", json={"name": "Verification", "annotation_ids": notes}
    ).json()["axial_code_id"]
    moved = client.post(
        api + "/axial-codes",
        json={"name": "Missing verification", "split_from": source, "move_traces": trace_ids[:1]},
    )
    assert moved.is_success
    assert {h["trace_id"] for h in queue(client, "examples", source=source)["hits"]} == set(
        trace_ids[1:]
    )
    batch = queue(client, "estimate", source=source, size=12)
    assert batch["population"] == 60
    assert decide(client, batch, batch["hits"][0], "match").is_success
    audit = queue(client, "audit", source=source, size=60)
    assert not any(h["verdict"] for h in audit["hits"])
    assert queue(client, "estimate", source=source, size=12)["hits"][0]["verdict"] == "match"


def test_quail_cost_previews_use_no_gpu_and_leave_history_untouched(client):
    ids = [hit["trace_id"] for hit in queue(client, "random", size=2)["hits"]]
    store = client.app.state.registry.get_dataset("sample")
    before = store.list_runs()
    for path in [
        "axial-codes/apply?dry_run=true",
        f"compare/divergence?dry_run=true&left_id={ids[0]}&right_id={ids[1]}",
    ]:
        response = client.post(api + "/" + path)
        assert response.is_success
        assert response.json()["estimated_tokens"] > 0
    assert store.list_runs() == before


def test_a_failed_tool_outranks_a_shared_task_with_a_different_error(tmp_path):
    app = create_app(Settings(storage_uri=str(tmp_path)))
    store = app.state.registry.get_dataset("sample")
    prompt = " ".join(f"account{i}" for i in range(50))
    trace_ids = ["source", "different_task", "same_task"]
    spans = []
    for tid in trace_ids:
        for i, (kind, name, failed) in enumerate(
            [
                ("tool_call", "refund", False),
                ("tool_result", "refund", tid != "same_task"),
                ("tool_result", "lookup", tid == "same_task"),
            ]
        ):
            spans.append(
                {
                    "trace_id": tid,
                    "turn_number": 1,
                    "span_id": f"{tid}_{i}",
                    "seq": i,
                    "kind": kind,
                    "name": name,
                    "is_error": failed,
                    "content": prompt if tid != "different_task" else "Different account",
                }
            )
    store.add_traces_and_spans(
        [{"trace_id": tid, "external_id": tid, "ingested_at": "same"} for tid in trace_ids], spans
    )
    with TestClient(app) as c:
        note = c.post(
            api + "/annotations",
            json={
                "trace_id": "source",
                "turn_number": 1,
                "quoted_excerpt": prompt,
                "note_text": "Refund failed",
            },
        ).json()
        hits = queue(c, "similar", source=note["annotation_id"])["hits"]
        assert hits[0]["trace_id"] == "different_task"
        assert hits[0]["reason"].startswith("Same tool reported an error")
        assert hits[1]["reason"].startswith("Shared terms")


def test_approving_a_group_checks_the_reviewed_notes_and_preserves_provenance(client):
    tid = queue(client, "random", size=1)["hits"][0]["trace_id"]
    note = client.post(
        api + "/annotations",
        json={"trace_id": tid, "turn_number": 1, "note_text": "Changed the identifier"},
    ).json()
    key = note["annotation_id"]
    proposal = {
        "name": "Changes valid identifiers",
        "definition": "Include altered IDs. Exclude user corrections.",
        "annotation_ids": [key],
        "note_versions": {key: note["updated_at"]},
        "proposed_by": "agent",
    }
    changed = client.patch(
        api + "/annotations/" + key, json={"note_text": "Dropped a required prefix"}
    ).json()
    assert client.post(api + "/axial-codes", json=proposal).status_code == 409

    def categories():
        return client.get("/d/sample/axial-codes.json").json()["axial_codes"]

    assert all(c["name"] != proposal["name"] for c in categories())
    proposal["note_versions"][key] = changed["updated_at"]
    assert client.post(api + "/axial-codes", json=proposal).is_success
    category = next(c for c in categories() if c["name"] == proposal["name"])
    assert category["proposed_by"] == "agent"
    assert category["trace_ids"] == [tid]
    assert category["status"] == "active"


def test_round_requires_a_new_note_and_decision_per_trace_before_regrouping(client):
    baseline = client.get(api + "/round").json()["annotated"]
    current = client.post(api + "/round/manual").json()
    batch = current["queue"]
    assert len(batch["hits"]) == 30 and "predictions" not in current
    finish = api + "/round/" + current["run_id"] + "/finish"
    assert client.post(finish).status_code == 400
    assert client.post(api + "/round/manual").status_code == 400
    assert client.post(api + "/runs", json={"dry_run": True}).status_code == 400
    first = batch["hits"][0]
    assert decide(client, batch, first, "ok").status_code == 400
    client.post(
        api + "/annotations",
        json={"trace_id": first["trace_id"], "note_text": "Model draft", "author": "agent"},
    ).raise_for_status()
    assert decide(client, batch, first, "ok").status_code == 400
    for hit in batch["hits"]:
        client.post(
            api + "/annotations",
            json={"trace_id": hit["trace_id"], "turn_number": 1, "note_text": "No issue observed"},
        ).raise_for_status()
        assert decide(client, batch, hit, "ok").is_success
    completed = client.get(api + "/round").json()
    assert completed["stage"] == "regroup"
    assert completed["predictions"] == {}
    assert client.post(finish).json()["annotated"] == baseline + 30
    next_round = client.post(api + "/round/manual").json()
    assert not {h["trace_id"] for h in next_round["queue"]["hits"]} & set(completed["verdicts"])


def test_a_reviewer_can_extend_an_existing_category_without_changing_its_rule(client):
    category = next(
        c
        for c in client.get("/d/sample/axial-codes.json").json()["axial_codes"]
        if c["status"] == "active"
    )
    tid = next(
        h["trace_id"]
        for h in queue(client, "random", size=60)["hits"]
        if h["trace_id"] not in category["trace_ids"]
    )
    note = client.post(
        api + "/annotations",
        json={"trace_id": tid, "turn_number": 1, "note_text": "Another example"},
    ).json()
    body = {
        "name": "New draft",
        "annotation_ids": [note["annotation_id"]],
        "extend_id": category["axial_code_id"],
        "extend_revision": "stale",
    }
    assert client.post(api + "/axial-codes", json=body).status_code == 409
    body["extend_revision"] = category["updated_at"]
    client.post(api + "/axial-codes", json=body).raise_for_status()
    revised = next(
        c
        for c in client.get("/d/sample/axial-codes.json").json()["axial_codes"]
        if c["axial_code_id"] == category["axial_code_id"]
    )
    assert revised["definition"] == category["definition"]
    assert set(revised["trace_ids"]) == {*category["trace_ids"], tid}
