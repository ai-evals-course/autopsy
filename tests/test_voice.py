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
