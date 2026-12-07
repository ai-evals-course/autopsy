"""Simon Willison datasette-agent + datasette-charts style assistant for quail-ea.

Provides:
- `show_in_panel(path)` to drive the 2/3 live panel beside the chat
- `chart(spec)` & `annotate_chart(...)` returning declarative specs + backing SQL
- `propose_axial_codes()` synthesizing open codes + analyst notes into candidate Axial Codes
- Two-way awareness of the user's current `panel_path`
"""

from __future__ import annotations

import os
import re
from typing import Any

import httpx

from quail_ea.config import Settings
from quail_ea.loop import ErrorAnalysisLoop, compute_structural_divergence
from quail_ea.mosaic import build_mosaic_specs
from quail_ea.store import DatasetStore


def build_charts_payload(store: DatasetStore) -> dict[str, Any]:
    """Compute live Datasette-Charts-style chart specs & series directly from LanceDB."""
    traces_res = store.query_traces(limit=10000)
    rows = traces_res["rows"]
    axials = store.list_axial_codes()

    # 1. Axial code trace counts
    axial_bar = {
        "id": "axial-counts",
        "title": "Traces by Axial Code",
        "type": "horizontal_bar",
        "x_label": "Matched traces (count)",
        "y_label": "Axial code",
        "sql": (
            "SELECT ac.name AS axial_code, COUNT(DISTINCT tac.trace_id) AS traces\n"
            "FROM axial_codes ac\n"
            "LEFT JOIN trace_axial_codes tac ON ac.axial_code_id = tac.axial_code_id\n"
            "WHERE ac.status IN ('active', 'candidate')\n"
            "GROUP BY ac.name\n"
            "ORDER BY traces DESC;"
        ),
        "categories": [a["name"] for a in axials],
        "series": [{"name": "Traces", "data": [a["trace_count"] for a in axials], "tone": "danger"}],
        "annotations": [],
    }

    # 2. Failures by model × axial code
    models = sorted({r["model"] or "unknown" for r in rows if r["outcome"] == "fail"})
    if not models:
        models = sorted({r["model"] or "unknown" for r in rows})
    fail_rows = [r for r in rows if r["outcome"] == "fail"] or rows
    active_axials = [a for a in axials if a["status"] == "active"] or axials

    model_series = []
    max_gap = 0.0
    max_gap_label = ""
    for idx, mdl in enumerate(models[:4]):
        mdl_fails = [r for r in fail_rows if (r["model"] or "unknown") == mdl]
        denom = max(1, len(mdl_fails))
        data_vals = []
        for a in active_axials:
            hits = sum(1 for r in mdl_fails if any(x["slug"] == a["slug"] for x in r["axial_codes"]))
            data_vals.append(round(100.0 * hits / denom, 1))
        model_series.append(
            {
                "name": mdl,
                "data": data_vals,
                "tone": "info" if idx == 0 else ("warning" if idx == 1 else "neutral"),
            }
        )

    if len(model_series) >= 2 and active_axials:
        for i, a in enumerate(active_axials):
            diff = abs(model_series[0]["data"][i] - model_series[1]["data"][i])
            if diff > max_gap:
                max_gap = diff
                max_gap_label = f"Largest gap: {a['name']} ({diff:.1f} pp)"

    model_chart = {
        "id": "model-breakdown",
        "title": "Axial Codes by Model (% of Failed Traces)",
        "type": "grouped_bar",
        "x_label": "Axial code",
        "y_label": "Share of model failures (%)",
        "value_suffix": "%",
        "sql": (
            "SELECT ac.name AS axial_code, t.model, COUNT(*) AS failures\n"
            "FROM trace_axial_codes tac\n"
            "JOIN axial_codes ac ON tac.axial_code_id = ac.axial_code_id\n"
            "JOIN traces t ON tac.trace_id = t.trace_id\n"
            "WHERE t.outcome = 'fail'\n"
            "GROUP BY ac.name, t.model;"
        ),
        "categories": [a["name"] for a in active_axials],
        "series": model_series,
        "annotations": (
            [{"value": max((max(s["data"], default=0) for s in model_series), default=0), "label": max_gap_label, "tone": "danger"}]
            if max_gap_label
            else []
        ),
    }

    # 3. Open-coding saturation curve
    codes = sorted(
        [c for c in store.read_rows("codes") if c.get("is_active", True) and c.get("state") == "coded"],
        key=lambda c: c.get("seq_id", 0),
    )
    seen: set[str] = set()
    sat_x: list[str] = ["0"]
    sat_y: list[int] = [0]
    for i, c in enumerate(codes, 1):
        seen.add(c.get("raw_code") or "")
        sat_x.append(str(i))
        sat_y.append(len(seen))

    sat_chart = {
        "id": "saturation",
        "title": "Open-Coding Saturation Curve",
        "type": "line",
        "x_label": "Coded traces reviewed",
        "y_label": "Distinct open codes found",
        "sql": (
            "SELECT seq_id, raw_code FROM codes WHERE is_active = true AND state = 'coded' ORDER BY seq_id;"
        ),
        "categories": sat_x,
        "series": [{"name": "Distinct open codes", "data": sat_y, "tone": "danger"}],
        "annotations": (
            [{"value": sat_y[-1], "label": f"Current distinct codes: {sat_y[-1]}", "tone": "success"}]
            if sat_y
            else []
        ),
    }

    mosaic_specs = build_mosaic_specs(store)
    axial_bar["mosaic_spec"] = mosaic_specs["axial-counts"]
    model_chart["mosaic_spec"] = mosaic_specs["model-breakdown"]
    sat_chart["mosaic_spec"] = mosaic_specs["saturation"]

    return {
        "dataset": store.slug,
        "charts": {
            "model-breakdown": model_chart,
            "axial-counts": axial_bar,
            "saturation": sat_chart,
        },
    }


async def propose_axial_codes_with_agent(store: DatasetStore) -> list[dict[str, Any]]:
    """Synthesize active open codes + analyst notes into candidate Axial Codes."""
    open_codes = store.list_active_open_codes()
    existing_slugs = {a["slug"] for a in store.list_axial_codes()}

    # Heuristic taxonomy synthesis from open codes (upgradable with Claude API when configured)
    buckets: dict[str, dict[str, Any]] = {}
    for oc in open_codes:
        raw = oc["raw_code"]
        low = raw.lower()
        if any(k in low for k in ("skip", "xfail", "assert", "test_manip", "swallow")):
            key = "masked_test_failure"
            name = "Test Manipulation"
            defn = "Skips, deletes, or weakens failing test assertions instead of fixing root cause."
        elif any(k in low for k in ("retry", "loop", "stderr", "repeat")):
            key = "blind_retry_loop"
            name = "Blind Retry Loop"
            defn = "Re-runs the same failing shell command >=3x without addressing stderr."
        elif any(k in low for k in ("wrong_file", "vendor", "urllib")):
            key = "wrong_file_edit"
            name = "Wrong File Edit"
            defn = "Patches a vendored copy or unrelated file instead of the target module."
        elif any(k in low for k in ("context", "truncat", "read_file")):
            key = "context_thrashing"
            name = "Context Thrashing"
            defn = "Re-reads the same file repeatedly without making edit progress."
        else:
            key = raw
            name = raw.replace("_", " ").title()
            defn = oc.get("sample_explanation") or f"Recurring failure pattern grouped from `{raw}`."

        b = buckets.setdefault(
            key,
            {
                "slug": key,
                "name": name,
                "definition": defn,
                "open_codes": [],
                "status": "candidate" if key not in existing_slugs else "active",
                "proposed_by": "agent",
            },
        )
        if raw not in b["open_codes"]:
            b["open_codes"].append(raw)

    created: list[dict[str, Any]] = []
    for item in buckets.values():
        saved = await store.upsert_axial_code(item)
        created.append(saved)
    return store.list_axial_codes()


class DatasetteStyleAgent:
    """Conversational analyst modeled on Simon Willison's datasette-agent + datasette-charts."""

    def __init__(self, settings: Settings, loop: ErrorAnalysisLoop) -> None:
        self.settings = settings
        self.loop = loop

    async def chat(
        self,
        store: DatasetStore,
        *,
        message: str,
        panel_path: str | None = None,
        history: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        msg_low = message.lower()
        charts_data = build_charts_payload(store)["charts"]
        traces_res = store.query_traces(limit=500)
        rows = traces_res["rows"]
        tool_calls: list[dict[str, Any]] = []
        links: list[dict[str, str]] = []
        inline_chart: dict[str, Any] | None = None
        show_in_panel: dict[str, Any] | None = None
        inline_trace_id: str | None = None
        inline_turn: int | None = None

        # Optional Claude LLM synthesis when API key is configured
        api_key = self.settings.anthropic_api_key or os.environ.get("ANTHROPIC_API_KEY")

        # 1. Chart / breakdown / saturation request
        if any(k in msg_low for k in ("chart", "plot", "graph", "breakdown", "model", "saturation", "annotate")):
            chart_key = "saturation" if "saturation" in msg_low else (
                "axial-counts" if ("count" in msg_low and "model" not in msg_low) else "model-breakdown"
            )
            inline_chart = charts_data[chart_key]
            panel_url = f"/d/{store.slug}/charts#{chart_key}"
            show_in_panel = {"kind": "chart", "chart_id": chart_key, "path": panel_url}
            tool_calls.append({"tool": "chart", "args": {"chart_id": chart_key}})
            tool_calls.append({"tool": "show_in_panel", "args": {"path": panel_url}})
            links.append({"label": "Open in chart builder", "panel": show_in_panel})
            links.append(
                {
                    "label": "View saturation curve",
                    "panel": {"kind": "chart", "chart_id": "saturation", "path": f"/d/{store.slug}/charts#saturation"},
                }
            )
            reply = (
                f"Here is **{inline_chart['title']}** computed from LanceDB ({len(rows)} traces). "
                f"I opened it in the live panel beside the chat so you can inspect the backing SQL or toggle annotations."
            )

        # 2. Compare / diverge request
        elif any(k in msg_low for k in ("compare", "diverg", "diff", "vs", "pass")):
            # Pick two traces sharing a task_id (preferring fail vs pass), or explicit trace IDs in message
            explicit_ids = re.findall(r"\btr_[a-f0-9]+\b", message)
            left_id = right_id = ""
            if len(explicit_ids) >= 2:
                left_id, right_id = explicit_ids[0], explicit_ids[1]
            else:
                by_task: dict[str, list[dict[str, Any]]] = {}
                for r in rows:
                    if r.get("task_id"):
                        by_task.setdefault(r["task_id"], []).append(r)
                for tid_group in by_task.values():
                    fails = [x for x in tid_group if x["outcome"] == "fail"]
                    passes = [x for x in tid_group if x["outcome"] == "pass"]
                    if fails and passes:
                        left_id, right_id = fails[0]["trace_id"], passes[0]["trace_id"]
                        break
                if not left_id and len(rows) >= 2:
                    left_id, right_id = rows[0]["trace_id"], rows[1]["trace_id"]

            if left_id and right_id:
                ld = store.get_trace_detail(left_id)
                rd = store.get_trace_detail(right_id)
                div_turn = compute_structural_divergence(ld, rd) if (ld and rd) else 1
                cmp = store.get_comparison(left_id, right_id)
                if not cmp:
                    res = await self.loop.run_semantic_divergence(store, left_id=left_id, right_id=right_id)
                    cmp = res["comparisons"][0] if res["comparisons"] else None
                panel_url = f"/d/{store.slug}/compare/{left_id}/{right_id}"
                show_in_panel = {"kind": "compare", "left_id": left_id, "right_id": right_id, "path": panel_url}
                tool_calls.append({"tool": "quail_semantic_divergence", "args": {"left_id": left_id, "right_id": right_id}})
                tool_calls.append({"tool": "show_in_panel", "args": {"path": panel_url}})
                links.append({"label": f"Open Compare ({left_id} vs {right_id})", "panel": show_in_panel})
                reply = (
                    (cmp["divergence_summary"] if cmp else f"Compared {left_id} and {right_id}; structural divergence starts at Turn {div_turn}.")
                    + " Opened the full turn-by-turn comparison in the live panel."
                )
            else:
                reply = "Need at least 2 traces in this dataset to compare."

        # 3. Propose / cluster axial codes
        elif any(k in msg_low for k in ("propose", "cluster", "axial")):
            proposed = await propose_axial_codes_with_agent(store)
            panel_url = f"/d/{store.slug}/axial-codes"
            show_in_panel = {"kind": "axial-codes", "path": panel_url}
            tool_calls.append({"tool": "propose_axial_codes", "args": {}})
            tool_calls.append({"tool": "show_in_panel", "args": {"path": panel_url}})
            names = ", ".join(f"`{a['name']}` ({a['status']})" for a in proposed)
            reply = (
                f"Synthesized {len(proposed)} Axial Codes from your active open codes and notes: {names}. "
                f"Review or merge them in the Axial Codes tab, then apply across all open codes + trace span windows with Quail."
            )

        # 4. Inspect specific trace or current panel view
        elif panel_path and any(k in msg_low for k in ("this chart", "this view", "this trace", "what does this")):
            reply = f"Looking at your live panel (`{panel_path}`): "
            if "/charts#saturation" in panel_path:
                sat = charts_data["saturation"]
                reply += f"the saturation curve shows {sat['series'][0]['data'][-1]} distinct open codes discovered across {sat['categories'][-1]} coded traces."
            elif "/charts#" in panel_path:
                mc = charts_data["model-breakdown"]
                reply += f"the chart compares failure shares across {', '.join(s['name'] for s in mc['series'])}. "
                if mc["annotations"]:
                    reply += mc["annotations"][0]["label"] + "."
            elif "/traces/" in panel_path:
                tid = panel_path.split("/traces/")[1].split("#")[0].split("?")[0]
                det = store.get_trace_detail(tid)
                if det:
                    reply += (
                        f"`{tid}` ({det['model']}, {det['outcome']}) ran {det['turn_count']} turns "
                        f"with open code `{det['open_code'] or det['open_code_state']}`. {det['summary']}"
                    )
                else:
                    reply += "I couldn't resolve that trace ID."
            else:
                reply += f"this slice currently holds {len(rows)} traces."

        # 5. Default: inspect a specific mentioned trace/axial code or summarize top failures
        else:
            mentioned_tid = re.search(r"\btr_[a-f0-9]+\b", message)
            if mentioned_tid:
                tid = mentioned_tid.group(0)
                det = store.get_trace_detail(tid)
                if det:
                    ev_turn = det.get("evidence_turn") or (det["turns"][-1]["turn"] if det["turns"] else 1)
                    panel_url = f"/d/{store.slug}/traces/{tid}#T{ev_turn}"
                    show_in_panel = {"kind": "trace", "trace_id": tid, "focus_turn": ev_turn, "path": panel_url}
                    inline_trace_id = tid
                    inline_turn = ev_turn
                    tool_calls.append({"tool": "get_trace", "args": {"trace_id": tid}})
                    tool_calls.append({"tool": "show_in_panel", "args": {"path": panel_url}})
                    reply = (
                        f"`{tid}` ({det['task_id']} · {det['model']} · {det['outcome']}) has open code "
                        f"`{det['open_code'] or det['open_code_state']}`. {det['summary']}"
                    )
                else:
                    reply = f"Trace `{tid}` was not found in `{store.slug}`."
            else:
                # Check if user mentioned an axial code name/slug
                matched_axial = None
                for a in store.list_axial_codes():
                    if a["slug"].replace("_", " ") in msg_low or a["name"].lower() in msg_low:
                        matched_axial = a
                        break
                if matched_axial:
                    panel_url = f"/d/{store.slug}/traces?axial_code={matched_axial['slug']}"
                    show_in_panel = {"kind": "traces", "axial_slug": matched_axial["slug"], "path": panel_url}
                    tool_calls.append({"tool": "show_in_panel", "args": {"path": panel_url}})
                    if matched_axial["trace_ids"]:
                        inline_trace_id = matched_axial["trace_ids"][0]
                    reply = (
                        f"**{matched_axial['name']}** matches {matched_axial['trace_count']} traces "
                        f"({matched_axial['definition']}). Opened that filtered slice in the live panel."
                    )
                else:
                    top_open = store.list_active_open_codes()[:4]
                    uncoded_n = sum(1 for r in rows if r["open_code_state"] == "uncoded")
                    summary_codes = ", ".join(f"`{c['raw_code']}` ({c['count']})" for c in top_open) or "none yet"
                    panel_url = f"/d/{store.slug}/charts#model-breakdown"
                    show_in_panel = {"kind": "chart", "chart_id": "model-breakdown", "path": panel_url}
                    inline_chart = charts_data["axial-counts"]
                    tool_calls.append({"tool": "summarize_dataset", "args": {"dataset": store.slug}})
                    reply = (
                        f"Dataset `{store.slug}` has {len(rows)} traces ({uncoded_n} uncoded). "
                        f"Top open codes: {summary_codes}. Ask me to chart failure modes by model, "
                        f"compare a fail/pass pair, or propose Axial Codes."
                    )

        # Optional LLM polish if ANTHROPIC_API_KEY is configured and user asked an open-ended question
        if api_key and self.settings.agent_provider != "local":
            try:
                async with httpx.AsyncClient(timeout=15.0) as client:
                    resp = await client.post(
                        "https://api.anthropic.com/v1/messages",
                        headers={
                            "x-api-key": api_key,
                            "anthropic-version": "2023-06-01",
                            "content-type": "application/json",
                        },
                        json={
                            "model": self.settings.agent_model,
                            "max_tokens": 350,
                            "system": (
                                "You are the quail-ea error-analysis assistant. Be crisp, factual, "
                                "and ground answers strictly in the provided LanceDB/Quail tool output."
                            ),
                            "messages": [
                                {
                                    "role": "user",
                                    "content": (
                                        f"User question: {message}\n"
                                        f"Current live panel: {panel_path or 'none'}\n"
                                        f"Tool finding: {reply}\n"
                                        f"Write a concise 2-3 sentence answer referencing the exact findings."
                                    ),
                                }
                            ],
                        },
                    )
                    if resp.status_code == 200:
                        blocks = resp.json().get("content", [])
                        text_out = "".join(b.get("text", "") for b in blocks if b.get("type") == "text").strip()
                        if text_out:
                            reply = text_out
            except Exception:
                pass

        return {
            "reply": reply,
            "tool_calls": tool_calls,
            "inline_chart": inline_chart,
            "show_in_panel": show_in_panel,
            "inline_trace_id": inline_trace_id,
            "inline_turn": inline_turn,
            "links": links,
        }
