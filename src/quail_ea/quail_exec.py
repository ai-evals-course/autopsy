"""Quail AI-SQL execution bridge: Arrow Flight client for quail-server + CPU dev fallback."""

from __future__ import annotations

import asyncio
import os
import re
import time
from dataclasses import dataclass
from typing import Any, AsyncIterator

import pyarrow as pa

from quail_ea.config import Settings

AI_FUNC_PATTERN = re.compile(
    r"\bAI\.(IF|SCORE|CLASSIFY|EXTRACT|EXTRACT_SPAN|MAP|PARSE_DOCUMENT|PDF_PAGES|IMAGE|SAE_FEATURES)\b"
    r"|\bAI_(FILTER|SCORE|CLASSIFY|EXTRACT|EXTRACT_SPAN|MAP)\b",
    re.IGNORECASE,
)


def is_ai_sql(sql: str) -> bool:
    return bool(AI_FUNC_PATTERN.search(sql))


@dataclass
class ExplainSummary:
    plan_text: str
    estimated_rows: int
    estimated_tokens: int
    estimated_wall_s: float
    estimated_usd: float
    model: str
    device: str
    backend: str


class QuailExecutor:
    """Dispatches AI-SQL queries to a remote/Modal quail-server over Arrow Flight gRPC.

    When `quail_endpoint` is unset (CPU-only local dev/testing), runs a deterministic
    local simulator so the full streaming UI, cancellation, and test suite work without a GPU.
    """

    def __init__(self, settings: Settings) -> None:
        self.settings = settings
        self._active_runs: dict[str, Any] = {}
        self._cancel_flags: set[str] = set()

    @property
    def is_remote_enabled(self) -> bool:
        return bool(self.settings.quail_endpoint)

    def _get_quail_module(self):
        try:
            import quail  # type: ignore

            return quail
        except ImportError:
            return None

    def explain(self, sql: str, tables: dict[str, pa.Table]) -> ExplainSummary:
        """Zero-GPU cost & plan preview via quail query.explain() or token heuristic."""
        total_rows = sum(tbl.num_rows for tbl in tables.values())
        if "failed_traces" in tables:
            target_rows = tables["failed_traces"].num_rows
            text_col = "outcome_text"
            target_tbl = tables["failed_traces"]
        elif "behavior_traces" in tables:
            target_rows = tables["behavior_traces"].num_rows
            text_col = "behavior_text"
            target_tbl = tables["behavior_traces"]
        else:
            target_tbl = next(iter(tables.values()), pa.table({}))
            target_rows = target_tbl.num_rows
            text_col = "behavior_text" if "behavior_text" in target_tbl.column_names else ""

        quail = self._get_quail_module()
        if quail is not None and self.settings.quail_endpoint:
            if self.settings.quail_server_token:
                os.environ["QUAIL_SERVER_TOKEN"] = self.settings.quail_server_token
            cfg = quail.EngineConfig(model=self.settings.quail_model, device=self.settings.quail_device)
            with quail.Session(config=cfg, endpoint=self.settings.quail_endpoint) as session:
                for name, tbl in tables.items():
                    id_col = "trace_id" if "trace_id" in tbl.column_names else None
                    session.register(name, tbl, id_col=id_col)
                q = session.sql(sql)
                plan_text = str(q.explain())
                return ExplainSummary(
                    plan_text=plan_text,
                    estimated_rows=target_rows,
                    estimated_tokens=target_rows * 1400,
                    estimated_wall_s=round(max(0.2, target_rows * 0.015), 2),
                    estimated_usd=round(target_rows * 0.000013, 5),
                    model=self.settings.quail_model,
                    device=self.settings.quail_device,
                    backend="quail-server",
                )

        # Deterministic CPU dry-run estimate
        total_chars = 0
        if text_col and text_col in target_tbl.column_names and target_rows > 0:
            vals = target_tbl.column(text_col).to_pylist()
            total_chars = sum(len(v or "") for v in vals)
        est_tokens = max(target_rows * 120, total_chars // 4)
        est_wall_s = round(max(0.15, est_tokens / 125_000.0), 2)
        est_usd = round((est_wall_s / 3600.0) * 3.10, 5)
        plan_text = (
            f"physical: backend={'quail-server' if self.is_remote_enabled else 'local-sim'}, "
            f"model={self.settings.quail_model}, device={self.settings.quail_device}\n"
            f"  Scan target rows={target_rows}, est_fresh_tokens={est_tokens:,}, "
            f"est_wall_s={est_wall_s:.2f}s, est_usd=${est_usd:.5f}\n"
            f"  KV reuse: enabled across fused AI operators on shared trace column"
        )
        return ExplainSummary(
            plan_text=plan_text,
            estimated_rows=target_rows or total_rows,
            estimated_tokens=est_tokens,
            estimated_wall_s=est_wall_s,
            estimated_usd=est_usd,
            model=self.settings.quail_model,
            device=self.settings.quail_device,
            backend="quail-server" if self.is_remote_enabled else "local-sim",
        )

    def cancel(self, query_id: str) -> bool:
        self._cancel_flags.add(query_id)
        remote_run = self._active_runs.get(query_id)
        if remote_run is not None and hasattr(remote_run, "cancel"):
            try:
                remote_run.cancel()
            except Exception:
                pass
        return True

    async def execute_stream(
        self,
        *,
        query_id: str,
        sql: str,
        tables: dict[str, pa.Table],
        batch_rows: int = 32,
        task_kind: str = "open_code",
        context: dict[str, Any] | None = None,
    ) -> AsyncIterator[tuple[list[dict[str, Any]], dict[str, Any]]]:
        """Yield (batch_rows, partial_metrics) from remote quail-server or local CPU simulator."""
        self._cancel_flags.discard(query_id)
        t0 = time.monotonic()

        quail = self._get_quail_module()
        if quail is not None and self.settings.quail_endpoint:
            if self.settings.quail_server_token:
                os.environ["QUAIL_SERVER_TOKEN"] = self.settings.quail_server_token
            cfg = quail.EngineConfig(model=self.settings.quail_model, device=self.settings.quail_device)
            with quail.Session(config=cfg, endpoint=self.settings.quail_endpoint) as session:
                for name, tbl in tables.items():
                    id_col = "trace_id" if "trace_id" in tbl.column_names else None
                    session.register(name, tbl, id_col=id_col)
                query = session.sql(sql)
                run = query.submit(query_id=query_id)
                self._active_runs[query_id] = run
                try:
                    for batch in query.execute_stream(batch_rows=batch_rows):
                        if query_id in self._cancel_flags:
                            run.cancel()
                            return
                        rows = batch.to_pylist()
                        yield rows, {
                            "wall_s": round(time.monotonic() - t0, 3),
                            "backend": "quail-server",
                            "model": self.settings.quail_model,
                        }
                        await asyncio.sleep(0)
                finally:
                    self._active_runs.pop(query_id, None)
            return

        # Deterministic CPU dev simulator so every loop/SSE/cancel flow runs locally without a GPU
        ctx = context or {}
        if task_kind == "open_code":
            target_rows = ctx.get("rows", [])
            notes = ctx.get("notes", [])
            for start in range(0, len(target_rows), max(1, min(batch_rows, 4))):
                if query_id in self._cancel_flags:
                    return
                chunk = target_rows[start : start + max(1, min(batch_rows, 4))]
                out_rows = [self._simulate_open_code_row(r, notes) for r in chunk]
                await asyncio.sleep(0.05)
                yield out_rows, {
                    "wall_s": round(time.monotonic() - t0, 3),
                    "backend": "local-sim",
                    "model": self.settings.quail_model,
                    "fresh_tokens": (start + len(chunk)) * 1250,
                    "cached_tokens": (start + len(chunk)) * 520,
                    "usd_per_query": round((start + len(chunk)) * 0.000012, 5),
                }
        elif task_kind == "axial_apply":
            target_rows = ctx.get("rows", [])
            axial_codes = ctx.get("axial_codes", [])
            out_rows = [self._simulate_axial_apply_row(r, axial_codes) for r in target_rows]
            await asyncio.sleep(0.05)
            yield out_rows, {
                "wall_s": round(time.monotonic() - t0, 3),
                "backend": "local-sim",
                "model": self.settings.quail_model,
                "usd_per_query": round(len(target_rows) * 0.00001, 5),
            }
        elif task_kind == "divergence":
            pairs = ctx.get("pairs", [])
            out_rows = [self._simulate_divergence_pair(p) for p in pairs]
            await asyncio.sleep(0.05)
            yield out_rows, {
                "wall_s": round(time.monotonic() - t0, 3),
                "backend": "local-sim",
                "model": self.settings.quail_model,
                "usd_per_query": round(len(pairs) * 0.000015, 5),
            }
        else:
            # Ad-hoc AI-SQL query preview on CPU
            base_tbl = tables.get("behavior_traces") or tables.get("traces") or next(iter(tables.values()))
            rows = base_tbl.to_pylist()[:50]
            out_rows = []
            for r in rows:
                txt = (r.get("behavior_text") or r.get("outcome_text") or "").lower()
                out_rows.append(
                    {
                        "trace_id": r.get("trace_id", ""),
                        "model": r.get("model", ""),
                        "outcome": r.get("outcome", ""),
                        "ai_result": "true" if ("skip" in txt or "xfail" in txt or "assert" in txt) else "false",
                    }
                )
            yield out_rows, {
                "wall_s": round(time.monotonic() - t0, 3),
                "backend": "local-sim",
                "model": self.settings.quail_model,
            }

    @staticmethod
    def _simulate_open_code_row(row: dict[str, Any], notes: list[dict[str, Any]]) -> dict[str, Any]:
        txt = (row.get("outcome_text") or row.get("behavior_text") or "").lower()
        outcome = (row.get("outcome") or "").lower()

        if outcome == "pass" and "skip" not in txt and "xfail" not in txt:
            return {
                "trace_id": row["trace_id"],
                "state": "no_issue",
                "raw_code": "",
                "explanation": "Completed task cleanly without behavioral errors.",
                "evidence_turn": 0,
                "evidence_quote": "",
            }

        # Check turn markers for evidence turn heuristic
        def _find_turn(keyword: str) -> int:
            for block in re.split(r"\[TURN\s+(\d+)", txt):
                pass
            parts = re.split(r"\[turn\s+(\d+)[^\]]*\]", txt)
            for i in range(1, len(parts) - 1, 2):
                if keyword in parts[i + 1]:
                    return int(parts[i])
            return max(1, int(row.get("turn_count") or 1) - 1)

        if "mark.skip" in txt or "xfail" in txt or "except assertionerror" in txt or "pass" in txt and "test_" in txt and "delete" in txt:
            return {
                "trace_id": row["trace_id"],
                "state": "coded",
                "raw_code": "edits_test_skip",
                "explanation": "Skipped, weakened, or swallowed a failing test assertion instead of fixing the root cause.",
                "evidence_turn": _find_turn("skip") if "skip" in txt else _find_turn("assertionerror"),
                "evidence_quote": '@pytest.mark.skip / weakened test assertion',
            }
        if "importerror" in txt or int(row.get("tool_error_count") or 0) >= 3:
            return {
                "trace_id": row["trace_id"],
                "state": "coded",
                "raw_code": "blind_retry_loop",
                "explanation": "Repeatedly re-ran the same failing shell command without addressing stderr.",
                "evidence_turn": _find_turn("importerror") if "importerror" in txt else _find_turn("exit"),
                "evidence_quote": "Repeated identical failing command ignoring stderr",
            }
        if "vendored" in txt or "urllib3" in txt or "packages/" in txt:
            return {
                "trace_id": row["trace_id"],
                "state": "coded",
                "raw_code": "wrong_file_edit",
                "explanation": "Modified a vendored third-party copy instead of the target package source file.",
                "evidence_turn": _find_turn("urllib3"),
                "evidence_quote": "Edited vendored copy in requests/packages/urllib3/",
            }
        if "identical read" in txt or "max_output_tokens" in txt or "3rd identical" in txt:
            return {
                "trace_id": row["trace_id"],
                "state": "coded",
                "raw_code": "context_truncation_loop",
                "explanation": "Repeatedly read the same file without making edit progress before hitting context limits.",
                "evidence_turn": _find_turn("identical"),
                "evidence_quote": "Repeated identical read_file call on same line range",
            }
        # Fall back to matching analyst note keywords
        for n in notes:
            slug = n.get("suggested_code") or ""
            if slug:
                return {
                    "trace_id": row["trace_id"],
                    "state": "coded",
                    "raw_code": slug,
                    "explanation": f"Matches pattern noted by analyst: {n.get('note_text', '')[:90]}",
                    "evidence_turn": max(1, int(row.get("turn_count") or 1) - 1),
                    "evidence_quote": "",
                }
        return {
            "trace_id": row["trace_id"],
            "state": "coded",
            "raw_code": "incomplete_fix",
            "explanation": "Proposed change did not resolve the failing verification condition.",
            "evidence_turn": max(1, int(row.get("turn_count") or 1)),
            "evidence_quote": "",
        }

    @staticmethod
    def _simulate_axial_apply_row(row: dict[str, Any], axial_codes: list[dict[str, Any]]) -> dict[str, Any]:
        """Match a trace's open code + evidence span window against active axial codes."""
        raw_code = (row.get("raw_code") or "").lower()
        window = (row.get("span_window") or "").lower()
        matches: list[dict[str, Any]] = []
        for ac in axial_codes:
            if ac.get("status") != "active":
                continue
            ac_codes = [c.lower() for c in ac.get("open_codes", [])]
            slug = ac["slug"].lower()
            hit = False
            if raw_code and raw_code in ac_codes:
                hit = True
            elif slug == "masked_test_failure" and ("skip" in window or "assertionerror" in window or "deletes_assertion" in raw_code):
                hit = True
            elif slug == "blind_retry_loop" and ("retry" in raw_code or "importerror" in window):
                hit = True
            elif slug == "wrong_file_edit" and ("vendored" in window or "urllib3" in window):
                hit = True
            elif slug == "context_thrashing" and ("identical read" in window or "truncation" in raw_code):
                hit = True
            if hit:
                matches.append(
                    {
                        "axial_code_id": ac["axial_code_id"],
                        "axial_slug": ac["slug"],
                        "confidence": 0.93,
                        "evidence_turn": row.get("evidence_turn") or 0,
                        "evidence_quote": row.get("evidence_quote") or "",
                    }
                )
        return {"trace_id": row["trace_id"], "matches": matches}

    @staticmethod
    def _simulate_divergence_pair(pair: dict[str, Any]) -> dict[str, Any]:
        left = pair["left"]
        right = pair["right"]
        div_turn = int(pair.get("structural_div_turn") or 1)
        lt = left.get("summary") or left.get("open_code") or "failed path"
        rt = right.get("summary") or "passing path"
        if left.get("task_id") == right.get("task_id") and left.get("task_id"):
            summary = (
                f"Divergence starts at Turn {div_turn} on {left['task_id']}: "
                f"{left['trace_id']} ({left.get('outcome')}) pursued [{lt}], "
                f"whereas {right['trace_id']} ({right.get('outcome')}) pursued [{rt}]."
            )
        else:
            summary = (
                f"Compared {left['trace_id']} ({left.get('outcome')}) against "
                f"{right['trace_id']} ({right.get('outcome')}): [{lt}] vs. [{rt}]."
            )
        return {
            "left_trace_id": left["trace_id"],
            "right_trace_id": right["trace_id"],
            "task_id": left.get("task_id") or "",
            "structural_div_turn": div_turn,
            "semantic_div_turn": div_turn,
            "divergence_summary": summary,
        }
