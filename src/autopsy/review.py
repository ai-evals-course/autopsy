"""Local discovery queues and independent, revision-scoped human assessments."""

from __future__ import annotations

import json
import math
import random
import re
from bisect import bisect_left
from collections import Counter, defaultdict
from typing import Literal

from pydantic import BaseModel, Field

from autopsy.store import DatasetStore, utc_now

QueueMode = Literal[
    "next",
    "previous",
    "sample",
    "random",
    "unannotated",
    "outliers",
    "similar",
    "counterexamples",
    "audit",
    "examples",
    "estimate",
    "misses",
]
GENERAL = {"next", "previous", "sample", "random", "unannotated", "outliers"}


class QueueRequest(BaseModel):
    mode: QueueMode
    source: str = ""
    size: int = Field(default=10, ge=1, le=500)
    seed: int = 42
    outcome: str = "all"
    model: str = "all"
    axial_code: str = "all"
    review_status: str = "all"
    q: str = ""


class Assessment(BaseModel):
    trace_id: str
    scope: str
    revision: str
    verdict: Literal["match", "miss", "unsure", "issue", "ok", "clear"]
    turn: int = 0
    mode: QueueMode | Literal["round"] = "sample"
    seed: int = 42
    population: int = 0
    filters: dict[str, str] = Field(default_factory=dict)


def subject(store, scope):
    if scope == "review":
        return "Review", "1"
    if scope.startswith("ann_"):
        source = next((a for a in store.list_annotations() if a["annotation_id"] == scope), None)
        if source:
            return source["note_text"], source["updated_at"]
    for item in store.list_axial_codes():
        if item["axial_code_id"] == scope:
            return item["name"] + " — " + item["definition"], item["updated_at"]
    raise ValueError("The note or category no longer exists")


def judgments(store, scope, revision, *, audit=False, estimate=False):
    latest = {}
    for row in sorted(store.read_rows("assessments"), key=lambda r: r["created_at"]):
        if (
            row["scope"] == scope
            and row["revision"] == revision
            and (row["mode"] == "audit") == audit
            and (row["mode"] == "estimate") == estimate
        ):
            latest[row["trace_id"]] = row
    return {k: v for k, v in latest.items() if v["verdict"] != "clear"}


def record(store: DatasetStore, assessment: Assessment):
    label, revision = subject(store, assessment.scope)
    if revision != assessment.revision:
        raise ValueError("The definition changed. Reopen the queue to review the latest version.")
    expected = (
        "review"
        if assessment.mode == "round" or assessment.mode in GENERAL
        else "ann_"
        if assessment.mode == "similar"
        else "ax_"
    )
    if not assessment.scope.startswith(expected):
        raise ValueError("Invalid review mode for the selected subject")
    allowed = ("issue", "ok") if assessment.scope == "review" else ("match", "miss")
    if assessment.verdict not in (*allowed, "clear", "unsure"):
        raise ValueError("Invalid decision for the selected review")
    detail = store.get_trace_detail(assessment.trace_id)
    if not detail or (
        assessment.turn and not any(t["turn"] == assessment.turn for t in detail["turns"])
    ):
        raise ValueError("Unknown trace or turn")
    tag = next(
        (
            r["source"]
            for r in store.read_rows("trace_axial_codes")
            if r["axial_code_id"] == assessment.scope and r["trace_id"] == assessment.trace_id
        ),
        "",
    )
    row = {
        **assessment.model_dump(exclude={"filters"}),
        "label": label,
        "created_at": utc_now(),
        "tag_source": tag,
        "sample_filters": json.dumps(assessment.filters),
    }
    store.table("assessments").add([row])
    return row


def tokens(text):
    return set(re.findall(r"[\w]{3,}", text.casefold())) - {
        "the",
        "and",
        "for",
        "are",
        "with",
        "this",
        "you",
        "that",
        "from",
        "was",
        "have",
        "not",
        "user",
        "agent",
        "did",
        "can",
        "but",
        "its",
    }


def similar(store, text, note=None):
    """Rank distinct traces by their best matching turn using rare terms and tool names."""
    spans = (
        store.table("spans")
        .search()
        .select(["trace_id", "turn_number", "name", "kind", "content", "is_error"])
        .where("kind NOT IN ('system', 'thinking')")
        .limit(None)
        .to_batches(batch_size=1024)
    )
    terms = tokens(text)
    weights = {word: 2 for word in terms}
    tools = set()
    failed_tools = set()
    if note:
        weights.update(dict.fromkeys(tokens(note.get("suggested_code") or ""), 3))
        terms.update(weights)
        terms.update(tokens((note["quoted_excerpt"] or "")[:1000]))
        for turn in store.get_trace_detail(note["trace_id"])["turns"]:
            if turn["turn"] == note["turn_number"]:
                for sp in turn["spans"]:
                    if sp["kind"] in ("tool_call", "tool_result") and sp["name"]:
                        if sp["is_error"]:
                            failed_tools.add(sp["name"])
                        tools.update(tokens(sp["name"]))
                        terms.update(tools)
                    if sp["kind"] in ("assistant", "user", "tool_call"):
                        terms.update(tokens((sp["content"] or "")[:250]))
    counts = Counter()
    matches = defaultdict(set)
    same_tool = set()
    failures = set()
    num_spans = 0
    for batch in spans:
        num_spans += batch.num_rows
        for sp in batch.to_pylist():
            key = sp["trace_id"], sp["turn_number"]
            if sp["kind"] == "tool_call" and tools.intersection(tokens(sp["name"] or "")):
                same_tool.add(key)
            if (
                sp["is_error"]
                and sp["name"] in failed_tools
                and sp["kind"] in ("tool_call", "tool_result")
            ):
                failures.add(key)
            common = terms & tokens((sp["name"] or "") + " " + (sp["content"] or ""))
            if common:
                matches[sp["trace_id"], sp["turn_number"]].update(common)
                counts.update(common)
    scores = {w: weights.get(w, 1) * math.log1p(num_spans / n) for w, n in counts.items()}
    # An error from the same tool outranks overlapping task boilerplate.
    tool_bonus = 12
    error_bonus = sum(scores.values()) + tool_bonus + 1
    ranked = {}
    for (tid, turn), words in matches.items():
        score = sum(scores[w] for w in sorted(words))
        failed = (tid, turn) in failures
        if failed:
            score += error_bonus
        elif (tid, turn) in same_tool:
            score += tool_bonus
        if tid not in ranked or score > ranked[tid][0]:
            ranked[tid] = (
                score,
                turn,
                sorted(words, key=lambda w: (w not in tools, -scores[w], w))[:4],
                failed,
            )
    return ranked


def make_queue(store: DatasetStore, request: QueueRequest):
    rng = random.Random(request.seed)
    mode = request.mode
    scope = "review" if mode in GENERAL else request.source
    label, revision = subject(store, scope)
    previous = judgments(store, scope, revision, audit=mode == "audit", estimate=mode == "estimate")
    filters = request.model_dump(include={"outcome", "model", "axial_code", "review_status", "q"})
    rows = store.query_traces(**filters, limit=None, compact=True)["rows"]
    ids = {row["trace_id"] for row in rows}
    hits = []
    population = len(ids)

    def add(tid, reason, turn=None):
        hits.append(
            {
                "trace_id": tid,
                "turn": turn,
                "reason": reason,
                "verdict": previous.get(tid, {}).get("verdict"),
            }
        )

    if mode == "similar" and not scope.startswith("ann_"):
        raise ValueError("Select an annotation for similarity search")
    if mode in (
        "audit",
        "counterexamples",
        "examples",
        "misses",
        "estimate",
    ) and not scope.startswith("ax_"):
        raise ValueError("Select a category to review")
    if mode in GENERAL:
        pool = sorted(rows, key=lambda row: row["trace_id"])
        rng.shuffle(pool)
        if mode in ("next", "previous"):
            ordered = rows if mode == "next" else list(reversed(rows))
            pos = next(
                (i for i, row in enumerate(ordered) if row["trace_id"] == request.source), -1
            )
            pool = [
                r
                for r in ordered[pos + 1 :] + ordered[: max(0, pos)]
                if not r["note_count"]
                and r["trace_id"] not in previous
                and r["review_status"] != "accepted"
            ]
            positions = {row["trace_id"]: i for i, row in enumerate(rows)}
            if pool:
                add(pool[0]["trace_id"], "Unreviewed")
                hits[-1]["position"] = positions[pool[0]["trace_id"]]
            pool = []
        if mode == "unannotated":
            pool = [row for row in pool if not row["note_count"]]
            population = len(pool)
        scores = {}
        if mode == "outliers":
            metrics = {
                "turn_count": "turns",
                "tool_error_count": "tool errors",
                "duration_ms": "ms",
            }
            for field, unit in metrics.items():
                ordered = sorted(row[field] or 0 for row in pool)
                for row in pool:
                    value = row[field] or 0
                    rank = bisect_left(ordered, value)
                    tid = row["trace_id"]
                    if rank and rank > scores.get(tid, (0, ""))[0]:
                        scores[tid] = (rank, f"{value:g} {unit} · above {rank}/{len(pool)} cases")
            pool = [row for row in pool if row["trace_id"] in scores]
            pool.sort(key=lambda r: -scores[r["trace_id"]][0])
        if mode == "sample":
            groups = defaultdict(list)
            for row in pool:
                if row["trace_id"] not in previous:
                    domain = row["metadata"].get("domain") or row["source_format"]
                    groups[domain, row["model"], row["outcome"]].append(row)
            pool = []
            population = sum(len(g) for g in groups.values())
            while groups and len(pool) < request.size:
                keys = list(groups)
                rng.shuffle(keys)
                for key in keys:
                    pool.append(groups[key].pop())
                    if not groups[key]:
                        del groups[key]
        for row in pool[: request.size]:
            reason = {
                "sample": "Varied unreviewed cases",
                "random": "Random sample",
                "unannotated": "No notes",
            }.get(mode)
            add(row["trace_id"], reason or scores[row["trace_id"]][1])
    elif mode == "similar":
        note = next(a for a in store.list_annotations() if a["annotation_id"] == scope)
        ranked = similar(store, label, note)
        found = (ids & ranked.keys()) - {note["trace_id"]}
        population = len(found)
        for tid in sorted(found, key=lambda tid: (-ranked[tid][0], tid))[: request.size]:
            _, turn, words, failed = ranked[tid]
            reason = "Same tool reported an error" if failed else "Shared terms"
            add(tid, reason + " · " + ", ".join(words), turn)
    else:
        tagged = {
            r["trace_id"]: r
            for r in store.read_rows("trace_axial_codes")
            if r["axial_code_id"] == scope and r["trace_id"] in ids
        }
        if mode == "estimate":
            for tid in rng.sample(sorted(ids), min(request.size, len(ids))):
                add(tid, "Uniform sample across all traces")
        elif mode == "misses":
            ranked = similar(store, label)
            missing = sorted(
                (ids & ranked.keys()) - tagged.keys(), key=lambda tid: (-ranked[tid][0], tid)
            )
            population = len(missing)
            for tid in missing[: request.size]:
                add(tid, "Related, untagged · " + ", ".join(ranked[tid][2]), ranked[tid][1])
        elif mode == "audit":
            positives, negatives = sorted(tagged), sorted(ids - tagged.keys())
            rng.shuffle(positives)
            rng.shuffle(negatives)
            chosen = []
            while (positives or negatives) and len(chosen) < request.size:
                for group in (positives, negatives):
                    if group:
                        chosen.append(group.pop())
            rng.shuffle(chosen)
            for tid in chosen[: request.size]:
                add(tid, "Tagged" if tid in tagged else "Untagged")
        elif mode == "counterexamples":
            ranked = similar(store, label)
            passes = [
                r["trace_id"] for r in rows if r["trace_id"] in tagged and r["outcome"] == "pass"
            ]
            others = sorted(
                (ids & ranked.keys()) - tagged.keys(), key=lambda tid: (-ranked[tid][0], tid)
            )
            population = len(passes) + len(others)
            for i in range(min(request.size, max(len(passes), len(others)))):
                if i < len(passes):
                    add(passes[i], "Tagged yet passed", tagged[passes[i]]["evidence_turn"])
                if i < len(others):
                    add(others[i], "Untagged · related terms", ranked[others[i]][1])
        else:
            population = len(tagged)
            for tid in sorted(tagged)[: request.size]:
                add(tid, "Tagged example", tagged[tid]["evidence_turn"])
    return {
        "scope": scope,
        "label": label,
        "revision": revision,
        "population": population,
        "seed": request.seed,
        "mode": mode,
        "filters": filters,
        "hits": hits[: request.size],
    }


def findings(store, scope):
    """Collect trace-level evidence for one definition, preserving the tag seen at review."""
    label, revision = subject(store, scope)
    checks = judgments(store, scope, revision, audit=True)
    discovery = judgments(store, scope, revision)
    estimates = judgments(store, scope, revision, estimate=True)
    links = {
        r["trace_id"]: r
        for r in store.read_rows("trace_axial_codes")
        if r["axial_code_id"] == scope
    }
    traces = store.query_traces(limit=None, compact=True)["rows"]
    evidence = []
    notes = defaultdict(list)
    for note in store.list_annotations():
        notes[note["trace_id"]].append(note)
    for row in traces:
        tid = row["trace_id"]
        if tid not in checks and tid not in discovery and tid not in estimates and tid not in links:
            continue
        link = links.get(tid, {})
        check = checks.get(tid, {})
        review = discovery.get(tid, {})
        evidence.append(
            {
                "trace_id": tid,
                "task": row["task_id"],
                "outcome": row["outcome"] or "unknown",
                "current_tag": link.get("source", ""),
                "turn": link.get("evidence_turn") or review.get("turn") or check.get("turn"),
                "quote": link.get("evidence_quote", ""),
                "discovery": review.get("verdict", ""),
                "frequency_review": estimates.get(tid, {}).get("verdict", ""),
                "frequency_seed": estimates.get(tid, {}).get("seed"),
                "audit": check.get("verdict", ""),
                "tag_at_audit": check.get("tag_source", ""),
                "trace_notes": notes[tid],
                "audit_seed": check.get("seed"),
                "audit_time": check.get("created_at"),
            }
        )
    return {
        "dataset": store.slug,
        "category": label,
        "revision": revision,
        "traces": len(traces),
        "tagged": len(links),
        "checked": len(checks),
        "evidence": evidence,
        "method": "Latest judgment per trace for this definition. Audit draws separately from tagged and untagged cases. Discovery is targeted. Counts do not estimate prevalence or recall.",
    }


def progress(store):
    """Count first appearances of explicit human labels in review order."""
    notes = sorted(store.list_annotations(), key=lambda n: n["created_at"])
    observations = defaultdict(set)
    order = {}
    for n in notes:
        if n["author"] == "agent":
            continue
        tid = n["trace_id"]
        order.setdefault(tid, n["created_at"])
        label = " ".join((n["suggested_code"] or "").casefold().split())
        if label:
            observations[tid].add(label)
    for tid, check in judgments(store, "review", "1").items():
        order[tid] = min(order.get(tid, check["created_at"]), check["created_at"])
    seen = Counter()
    windows = []
    for i, tid in enumerate(sorted(order, key=order.get)):
        if i % 10 == 0:
            windows.append({"traces": 0, "new_labels": []})
        windows[-1]["traces"] += 1
        for label in sorted(observations[tid]):
            if not seen[label]:
                windows[-1]["new_labels"].append(label)
            seen[label] += 1
    return {
        "reviewed": len(order),
        "labeled": sum(bool(v) for v in observations.values()),
        "windows": windows,
        "labels": seen.most_common(),
    }
