"""Tests for all 5 trace format importers and secret scrubbing."""

from __future__ import annotations

import json
from pathlib import Path

from autopsy.importers import import_text_into_store, parse_text_payload
from autopsy.store import DatasetStore


def test_claude_code_importer_and_secret_scrubbing(tmp_path: Path) -> None:
    lines = [
        {
            "type": "user",
            "sessionId": "sess-001",
            "cwd": "/repo/my-app",
            "gitBranch": "fix/auth",
            "timestamp": "2026-12-06T10:00:00Z",
            "message": {
                "role": "user",
                "content": "Fix auth bug using key sk-1234567890abcdefghijklmnop",
            },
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
                    {
                        "type": "tool_use",
                        "id": "tu_1",
                        "name": "bash",
                        "input": {"command": "pytest tests/"},
                    },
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
                    {
                        "type": "tool_result",
                        "tool_use_id": "tu_1",
                        "is_error": True,
                        "content": "FAILED test_login",
                    }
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
                "resource": {
                    "attributes": [{"key": "service.name", "value": {"stringValue": "my-agent"}}]
                },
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
                                    {
                                        "key": "gen_ai.request.model",
                                        "value": {"stringValue": "qwen4-35b"},
                                    },
                                    {
                                        "key": "gen_ai.prompt",
                                        "value": {"stringValue": "Summarize this"},
                                    },
                                    {
                                        "key": "gen_ai.completion",
                                        "value": {"stringValue": "Here is the summary."},
                                    },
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
            {
                "id": "o1",
                "type": "GENERATION",
                "name": "answer",
                "model": "qwen3.8",
                "input": "Hi",
                "output": "Hello",
            }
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


def test_codex_cursor_antigravity_and_zip_importers(tmp_path: Path) -> None:
    import io
    import zipfile

    from autopsy.importers import import_zip_bytes_into_store

    codex_lines = [
        {
            "type": "session_meta",
            "timestamp": "2026-12-06T12:00:00Z",
            "payload": {"id": "cx-1", "cwd": "/repo/api", "model": "gpt-5.4-codex"},
        },
        {"type": "event_msg", "payload": {"type": "user_message", "message": "Fix flaky test"}},
        {
            "type": "response_item",
            "payload": {
                "type": "function_call",
                "call_id": "c1",
                "name": "shell",
                "arguments": '{"cmd":"pytest"}',
            },
        },
        {
            "type": "response_item",
            "payload": {
                "type": "function_call_output",
                "call_id": "c1",
                "output": "Exit code: 1\nFAILED test_foo",
            },
        },
    ]
    fmt_cx, cx_traces = parse_text_payload("\n".join(json.dumps(x) for x in codex_lines))
    assert fmt_cx == "codex"
    assert len(cx_traces) == 1
    assert any(s.is_error for s in cx_traces[0].spans)

    cursor_txt = "user:\nFix bug in parser\n\nassistant:\n[Thinking] Checking parser.py\n[Tool call] bash: pytest\n[Tool result] Exit code: 1\nError: AssertionError\nDone."
    fmt_cur, cur_traces = parse_text_payload(cursor_txt, source_name="session-abc.txt")
    assert fmt_cur == "cursor"
    assert len(cur_traces) == 1
    assert len(cur_traces[0].spans) >= 4

    ag_payload = {
        "cascadeId": "ag-99",
        "model": "gemini-4-neon",
        "steps": [
            {
                "type": "CORTEX_STEP_TYPE_USER_INPUT",
                "userInput": {"userResponse": "Refactor router"},
            },
            {
                "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
                "plannerResponse": {"thinking": "Inspect routes", "response": "Updating router.ts"},
            },
            {
                "type": "CORTEX_STEP_TYPE_RUN_COMMAND",
                "runCommand": {"commandLine": "npm test", "combinedOutput": "FAIL", "exitCode": 1},
            },
        ],
    }
    fmt_ag, ag_traces = parse_text_payload(json.dumps(ag_payload))
    assert fmt_ag == "antigravity"
    assert ag_traces[0].external_id == "ag-99"

    # Pack all 3 into one .zip archive and batch-import
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("codex/rollout-1.jsonl", "\n".join(json.dumps(x) for x in codex_lines))
        zf.writestr("cursor/session-abc.txt", cursor_txt)
        zf.writestr("antigravity/ag-99.json", json.dumps(ag_payload))

    store = DatasetStore("zip-test", str(tmp_path / "zip-test"))
    res = import_zip_bytes_into_store(store, buf.getvalue())
    assert res["imported_traces"] == 3
    assert set(res["formats"]) == {"antigravity", "codex", "cursor"}


def test_openclaw_wildclawbench_importer(tmp_path: Path) -> None:
    oc_lines = [
        {
            "type": "session",
            "version": 3,
            "id": "vllm--Qwen3.8-27B_run1",
            "timestamp": "2026-08-15T23:31:22Z",
            "harness": "openclaw",
            "model": "Qwen3.8 27B",
            "task_id": "01_Productivity_Flow_task_10_pdf_digest",
            "task_category": "Productivity Flow",
            "score": 0.0,
            "trace_status": "interrupted",
            "trace_status_reason": "Trace ended before tool result",
        },
        {
            "type": "message",
            "timestamp": "2026-08-15T23:31:23Z",
            "message": {
                "role": "user",
                "content": [{"type": "text", "text": "Extract 65 PDFs from papers.tar."}],
            },
        },
        {
            "type": "message",
            "timestamp": "2026-08-15T23:31:27Z",
            "message": {
                "role": "assistant",
                "content": [
                    {"type": "thinking", "thinking": "Check workspace tools first."},
                    {
                        "type": "toolCall",
                        "id": "tc1",
                        "name": "exec",
                        "arguments": {"command": "which pdftotext"},
                    },
                ],
            },
        },
        {
            "type": "message",
            "timestamp": "2026-08-15T23:31:28Z",
            "message": {
                "role": "toolResult",
                "toolCallId": "tc1",
                "toolName": "exec",
                "isError": True,
                "details": {"exitCode": 1, "durationMs": 45},
                "content": [{"type": "text", "text": "pdftotext not found"}],
            },
        },
    ]
    raw = "\n".join(json.dumps(x) for x in oc_lines)
    store = DatasetStore("oc-test", str(tmp_path / "oc-test"))
    res = import_text_into_store(store, raw, fmt="auto")
    assert res["format"] == "openclaw"
    assert res["imported_traces"] == 1
    row = store.query_traces()["rows"][0]
    assert row["outcome"] == "fail"
    assert row["reward"] == 0.0
    assert row["metadata"]["task_category"] == "Productivity Flow"
    assert row["metadata"]["trace_status"] == "interrupted"
    assert "Extract 65 PDFs from papers.tar." in row["summary"]
    assert row["tool_error_count"] == 1
    assert row["task_id"] == "01_Productivity_Flow_task_10_pdf_digest"


def test_codex_keeps_one_copy_of_each_message_and_leaves_outcome_unknown():
    from autopsy.importers.coding_agents import parse_codex_jsonl

    (trace,) = parse_codex_jsonl(
        [
            {"type": "session_meta", "payload": {"id": "session", "cwd": "/work/project"}},
            {"type": "event_msg", "payload": {"type": "user_message", "message": "Find the file"}},
            {
                "type": "response_item",
                "payload": {
                    "type": "message",
                    "role": "user",
                    "content": [{"text": "Find the file"}],
                },
            },
            {
                "type": "response_item",
                "payload": {"type": "function_call", "name": "read", "call_id": "c"},
            },
            {
                "type": "response_item",
                "payload": {
                    "type": "function_call_output",
                    "call_id": "c",
                    "output": "Process exited with code 1",
                },
            },
            {
                "type": "event_msg",
                "payload": {"type": "agent_message", "message": "I found another copy"},
            },
        ]
    )
    assert [s.kind for s in trace.spans] == ["user", "tool_call", "tool_result", "assistant"]
    assert trace.spans[2].is_error
    assert trace.outcome == ""
