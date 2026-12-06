"""Tests for all 5 trace format importers and secret scrubbing."""

from __future__ import annotations

import json
from pathlib import Path

from quail_ea.importers import import_text_into_store, parse_text_payload
from quail_ea.store import DatasetStore


def test_claude_code_importer_and_secret_scrubbing(tmp_path: Path) -> None:
    lines = [
        {
            "type": "user",
            "sessionId": "sess-001",
            "cwd": "/repo/my-app",
            "gitBranch": "fix/auth",
            "timestamp": "2026-12-06T10:00:00Z",
            "message": {"role": "user", "content": "Fix auth bug using key sk-1234567890abcdefghijklmnop"},
        },
        {
            "type": "assistant",
            "sessionId": "sess-001",
            "timestamp": "2026-12-06T10:00:02Z",
            "message": {
                "role": "assistant",
                "model": "claude-sonnet-4-5",
                "usage": {"input_tokens": 120, "output_tokens": 45},
                "content": [
                    {"type": "thinking", "thinking": "Let me inspect auth.py"},
                    {"type": "text", "text": "Running pytest now."},
                    {"type": "tool_use", "id": "tu_1", "name": "bash", "input": {"command": "pytest tests/"}},
                ],
            },
        },
        {
            "type": "user",
            "sessionId": "sess-001",
            "timestamp": "2026-12-06T10:00:05Z",
            "message": {
                "role": "user",
                "content": [
                    {"type": "tool_result", "tool_use_id": "tu_1", "is_error": True, "content": "FAILED test_login"}
                ],
            },
        },
    ]
    raw = "\n".join(json.dumps(x) for x in lines)
    store = DatasetStore("cc-test", str(tmp_path / "cc-test"))
    res = import_text_into_store(store, raw, fmt="auto")

    assert res["format"] == "claude_code"
    assert res["imported_traces"] == 1
    assert res["imported_spans"] == 5

    traces = store.query_traces()["rows"]
    assert len(traces) == 1
    assert traces[0]["tool_error_count"] == 1
    det = store.get_trace_detail(traces[0]["trace_id"])
    assert det is not None
    # Verify secret was redacted
    assert "sk-1234567890" not in json.dumps(det)
    assert "[REDACTED]" in json.dumps(det)


def test_otlp_importer() -> None:
    payload = {
        "resourceSpans": [
            {
                "resource": {"attributes": [{"key": "service.name", "value": {"stringValue": "my-agent"}}]},
                "scopeSpans": [
                    {
                        "spans": [
                            {
                                "traceId": "abc123",
                                "spanId": "sp1",
                                "name": "llm.chat",
                                "startTimeUnixNano": "1000000000",
                                "endTimeUnixNano": "2500000000",
                                "attributes": [
                                    {"key": "gen_ai.request.model", "value": {"stringValue": "qwen4-35b"}},
                                    {"key": "gen_ai.prompt", "value": {"stringValue": "Summarize this"}},
                                    {"key": "gen_ai.completion", "value": {"stringValue": "Here is the summary."}},
                                ],
                            }
                        ]
                    }
                ],
            }
        ]
    }
    fmt, traces = parse_text_payload(json.dumps(payload))
    assert fmt == "otlp"
    assert len(traces) == 1
    assert traces[0].model == "qwen4-35b"
    assert traces[0].duration_ms == 1500
    assert len(traces[0].spans) == 2


def test_langfuse_and_braintrust_importers() -> None:
    lf = {
        "trace": {"id": "lf_1", "name": "eval-run"},
        "observations": [
            {"id": "o1", "type": "GENERATION", "name": "answer", "model": "qwen3.8", "input": "Hi", "output": "Hello"}
        ],
        "scores": [{"name": "correct", "value": 0.0}],
    }
    fmt, lf_traces = parse_text_payload(json.dumps(lf))
    assert fmt == "langfuse"
    assert lf_traces[0].outcome == "fail"

    bt = [
        {
            "id": "bt_1",
            "experiment_name": "exp-v1",
            "dataset_record_id": "task-9",
            "input": "2+2?",
            "output": "4",
            "scores": {"exact": 1.0},
            "metadata": {"model": "sonnet-4"},
        }
    ]
    fmt2, bt_traces = parse_text_payload(json.dumps(bt))
    assert fmt2 == "braintrust"
    assert bt_traces[0].outcome == "pass"
    assert bt_traces[0].task_id == "task-9"
