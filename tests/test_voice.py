"""Voice sessions use normal trace/annotation APIs and separate audio resources."""

import io
import json
import zipfile
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from autopsy.config import Settings
from autopsy.importers import parse_text_payload
from autopsy.importers.voice import VoiceImportError
from autopsy.server import create_app


def test_overlapping_events_and_links() -> None:
    events = [
        {
            "type": "response.event",
            "offset_ms": 310,
            "parent_event_id": "evt",
            "event": {
                "type": "response.output_item.done",
                "item": {"type": "function_call", "name": "lookup", "arguments": '{"name":"Maya"}'},
            },
        },
        {"type": "session.input_transcript.delta", "start_ms": 80, "end_ms": 510, "delta": "Hi "},
        {
            "type": "session.delegation.created",
            "offset_ms": 210,
            "event_id": "evt",
            "delegation": {"id": "d", "target": "client"},
        },
        {"type": "session.output_transcript.delta", "start_ms": 210, "delta": "Hello"},
    ]
    fmt, traces = parse_text_payload(json.dumps({"id": "s1", "voice": {"events": events}}))
    assert fmt == "voice"
    trace = traces[0]
    assert trace.duration_ms == 510
    assert [s.metadata["lane"] for s in trace.spans] == ["caller", "model", "model", "background"]
    assert [s.turn_number for s in trace.spans] == [1, 2, 3, 4]
    assert trace.spans[0].content == "Hi "
    assert trace.spans[2].content == "Hello"
    assert trace.spans[3].kind == "tool_call"
    assert trace.spans[3].parent_external_id == "evt"


@pytest.mark.parametrize(
    "event",
    [
        {"type": "x"},
        {"type": "x", "offset_ms": -1},
        {"type": "x", "start_ms": 50, "end_ms": 10},
        {"type": "x", "offset_ms": 0, "lane": "other"},
    ],
)
def test_invalid_event(event: dict) -> None:
    with pytest.raises(VoiceImportError):
        parse_text_payload(json.dumps({"id": "s1", "voice": {"events": [event]}}))


def test_recordings_stay_with_their_trace(tmp_path: Path) -> None:
    client = TestClient(create_app(Settings(storage_uri=str(tmp_path))))
    base = "/api/v1/datasets/calls"
    secret = "sk-1234567890abcdefghijklmnop"

    def upload(caller: str, model: str, body: bytes = b"caller audio"):
        voice = {
            "tracks": {"caller": caller, "model": model},
            "events": [
                {
                    "type": "session.input_transcript.delta",
                    "event_id": "a",
                    "delta": "Hello " + secret,
                    "start_ms": 0,
                    "end_ms": 100,
                },
                {"type": "session.delegation.created", "parent_event_id": "a", "offset_ms": 50},
            ],
        }
        data = io.BytesIO()
        with zipfile.ZipFile(data, "w") as archive:
            archive.writestr("one/call.json", json.dumps({"id": "one", "voice": voice}))
            archive.writestr("one/caller.wav", body)
            archive.writestr("one/model.mp3", b"model audio")
        return client.post(base + "/import", files={"file": ("call.zip", data.getvalue())})

    assert upload("../caller.wav", "model.mp3").status_code == 422
    assert upload("caller.wav", "missing.wav").status_code == 422
    assert upload("caller.wav", "caller.wav").status_code == 422
    assert upload("caller.wav", "model.mp3").json()["imported_traces"] == 1
    assert upload("caller.wav", "model.mp3", b"replacement").json()["skipped_duplicates"] == 1
    row = client.get("/d/calls/traces.json").json()["rows"][0]
    tid = row["trace_id"]
    detail = client.get(f"/d/calls/traces/{tid}.json").json()
    assert detail["metadata"]["voice_tracks"] == ["caller", "model"]
    assert secret not in json.dumps(detail)
    assert "caller audio" not in json.dumps(detail)
    first, second = [t["spans"][0] for t in detail["turns"]]
    assert first["span_id"] == second["parent_span_id"]
    audio = f"{base}/traces/{tid}/audio"
    assert client.get(audio + "/caller").content == b"caller audio"
    model = client.get(audio + "/model")
    assert model.content == b"model audio"
    assert model.headers["content-type"] == "audio/mpeg"
    assert client.get(audio + "/background").status_code == 404
    assert client.get(audio.replace(tid, "missing") + "/model").status_code == 404


def test_manual_voice_notes_do_not_trigger_inference(tmp_path: Path, monkeypatch) -> None:
    app = create_app(Settings(storage_uri=str(tmp_path)))
    client = TestClient(app)
    monkeypatch.setattr(
        app.state.loop,
        "schedule_open_coding_after_note_change",
        lambda ds: pytest.fail("Manual voice notes should not start a coding job"),
    )
    base = "/api/v1/datasets/notes"
    voice = {"events": [{"type": "session.delegation.created", "offset_ms": 500}]}
    assert client.post(base + "/import", json={"id": "s1", "voice": voice}).is_success
    tid = client.get("/d/notes/traces.json").json()["rows"][0]["trace_id"]
    note = {"trace_id": tid, "note_text": "[0.350 s] No event yet", "trigger_rerun": False}
    saved = client.post(base + "/annotations", json=note).json()
    path = base + "/annotations/" + saved["annotation_id"]
    assert client.delete(path, params={"trigger_rerun": False}).is_success


def test_tau2voice_sim_conversion_and_balanced_selection() -> None:
    from autopsy.tau2voice import select_balanced_sims, tau2voice_sim_to_raw_trace

    index = [
        {"id": "p1", "task_id": "0", "reward": 1.0},
        {"id": "f1", "task_id": "1", "reward": 0.0},
        {"id": "p2", "task_id": "2", "reward": 1.0},
        {"id": "f2", "task_id": "3", "reward": 0.0},
    ]
    picked = select_balanced_sims(index, 3)
    assert [p["id"] for p in picked] == ["f1", "p1", "f2"]

    sim = {
        "id": "sim_abc",
        "task_id": "7",
        "duration": 1.2,
        "termination_reason": "user_stop",
        "reward_info": {"reward": 0.0},
        "ticks": [
            {
                "tick_duration_seconds": 0.2,
                "agent_chunk": {"content": "Hello!"},
                "user_chunk": {"content": ""},
            },
            {
                "tick_duration_seconds": 0.2,
                "user_chunk": {"content": "Cancel "},
            },
            {
                "tick_duration_seconds": 0.2,
                "user_chunk": {"content": "my flight."},
                "agent_tool_calls": [
                    {"id": "c1", "name": "get_reservation", "arguments": {"id": "ABC123"}}
                ],
            },
            {
                "tick_duration_seconds": 0.2,
                "agent_tool_results": [{"id": "c1", "content": '{"status":"ok"}'}],
            },
        ],
    }
    trace = tau2voice_sim_to_raw_trace(
        sim,
        domain="airline",
        model_name="pine-realtime-1.0-preview",
        repo_id="pine-ai/test",
        task_purpose="Refuse disallowed cancellation",
        has_audio=False,
    )
    assert trace.source_format == "voice"
    assert trace.outcome == "fail"
    assert trace.reward == 0.0
    assert trace.task_id == "airline:[task_7]"
    assert "Refuse disallowed cancellation" in trace.summary
    assert [s.metadata["lane"] for s in trace.spans] == [
        "model",
        "caller",
        "caller",
        "background",
        "background",
    ]
    assert trace.spans[3].kind == "tool_call"
    assert trace.spans[4].kind == "tool_result"
