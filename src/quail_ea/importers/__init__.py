"""Unified batch trace import pipeline with format auto-detection."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from quail_ea.importers.claude_code import parse_claude_code_jsonl
from quail_ea.importers.common import RawTrace, normalize_raw_trace
from quail_ea.importers.formats import parse_braintrust, parse_generic_jsonl, parse_langfuse
from quail_ea.importers.otlp import parse_otlp_json
from quail_ea.store import DatasetStore


def detect_format(payload: Any) -> str:
    if isinstance(payload, dict):
        if "resourceSpans" in payload:
            return "otlp"
        if "observations" in payload or ("trace" in payload and isinstance(payload["trace"], dict)):
            return "langfuse"
        if "scores" in payload and ("experiment_name" in payload or "dataset_record_id" in payload):
            return "braintrust"
        return "jsonl"

    if isinstance(payload, list) and payload:
        first = payload[0]
        if isinstance(first, dict):
            if "sessionId" in first or (
                first.get("type") in ("user", "assistant", "system", "summary")
                and isinstance(first.get("message"), dict)
            ):
                return "claude_code"
            if "resourceSpans" in first:
                return "otlp"
            if "observations" in first or ("trace" in first and isinstance(first["trace"], dict)):
                return "langfuse"
            if "scores" in first and (
                "experiment_name" in first
                or "dataset_record_id" in first
                or "span_attributes" in first
                or "metrics" in first
            ):
                return "braintrust"
    return "jsonl"


def parse_text_payload(
    raw_text: str,
    *,
    fmt: str = "auto",
    source_name: str = "upload",
) -> tuple[str, list[RawTrace]]:
    text = raw_text.strip()
    if not text:
        return "jsonl", []

    parsed: Any
    try:
        parsed = json.loads(text)
    except json.JSONDecodeError:
        parsed = []
        for line in text.splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                parsed.append(json.loads(line))
            except json.JSONDecodeError:
                continue

    chosen = detect_format(parsed) if fmt == "auto" else fmt

    if chosen == "otlp":
        if isinstance(parsed, list):
            out: list[RawTrace] = []
            for item in parsed:
                if isinstance(item, dict):
                    out.extend(parse_otlp_json(item))
            return "otlp", out
        return "otlp", parse_otlp_json(parsed)

    records = parsed if isinstance(parsed, list) else [parsed]
    records = [r for r in records if isinstance(r, dict)]

    if chosen == "claude_code":
        return "claude_code", parse_claude_code_jsonl(records, source_name=source_name)
    if chosen == "langfuse":
        return "langfuse", parse_langfuse(records)
    if chosen == "braintrust":
        return "braintrust", parse_braintrust(records)
    return "jsonl", parse_generic_jsonl(records)


def import_text_into_store(
    store: DatasetStore,
    raw_text: str,
    *,
    fmt: str = "auto",
    source_name: str = "upload",
    scrub_secrets: bool = True,
) -> dict[str, Any]:
    detected, raw_traces = parse_text_payload(raw_text, fmt=fmt, source_name=source_name)
    trace_rows: list[dict[str, Any]] = []
    span_rows: list[dict[str, Any]] = []
    for rt in raw_traces:
        tr_row, sp_rows = normalize_raw_trace(rt, scrub_secrets=scrub_secrets)
        trace_rows.append(tr_row)
        span_rows.extend(sp_rows)

    counts = store.add_traces_and_spans(trace_rows, span_rows)
    return {"format": detected, **counts}


def import_path_into_store(
    store: DatasetStore,
    path: str | Path,
    *,
    fmt: str = "auto",
    scrub_secrets: bool = True,
) -> dict[str, Any]:
    p = Path(path).expanduser()
    files: list[Path]
    if p.is_dir():
        files = sorted(
            f for f in p.rglob("*") if f.is_file() and f.suffix.lower() in (".jsonl", ".json")
        )
    elif p.is_file():
        files = [p]
    else:
        raise FileNotFoundError(f"Trace path not found: {p}")

    total_traces = 0
    total_skipped = 0
    total_spans = 0
    formats_seen: set[str] = set()
    for f in files:
        res = import_text_into_store(
            store,
            f.read_text(encoding="utf-8", errors="replace"),
            fmt=fmt,
            source_name=f.name,
            scrub_secrets=scrub_secrets,
        )
        formats_seen.add(res["format"])
        total_traces += res["imported_traces"]
        total_skipped += res["skipped_duplicates"]
        total_spans += res["imported_spans"]

    return {
        "files_processed": len(files),
        "formats": sorted(formats_seen),
        "imported_traces": total_traces,
        "skipped_duplicates": total_skipped,
        "imported_spans": total_spans,
    }
