"""Rogan-Gladen calibrated axial prevalence with deterministic joint bootstrap CIs.

Joins human-reviewed traces against automated Quail axial predictions to estimate
true failure prevalence (`theta_hat`) and a 95% confidence interval that accounts
for sampling uncertainty in both the reviewed calibration set and the unlabeled
prediction set. Uses Python's standard library only (zero extra dependencies).
"""

from __future__ import annotations

import random
from collections.abc import Sequence
from typing import Any

DEFAULT_MIN_REVIEWED = 20
DEFAULT_N_BOOTSTRAP = 1000
DEFAULT_CI_LEVEL = 0.95
DEFAULT_SEED = 42


def _quantile(sorted_vals: Sequence[float], q: float) -> float:
    n = len(sorted_vals)
    if n == 0:
        return 0.0
    if n == 1:
        return float(sorted_vals[0])
    pos = q * (n - 1)
    lo = int(pos)
    hi = min(lo + 1, n - 1)
    frac = pos - lo
    return float(sorted_vals[lo] + frac * (sorted_vals[hi] - sorted_vals[lo]))


def _clamp01(value: float) -> float:
    return min(1.0, max(0.0, value))


def calibrate_axial_prevalence(
    reviewed_pairs: Sequence[tuple[bool, bool]],
    unlabeled_preds: Sequence[bool],
    *,
    min_reviewed: int = DEFAULT_MIN_REVIEWED,
    n_bootstrap: int = DEFAULT_N_BOOTSTRAP,
    ci_level: float = DEFAULT_CI_LEVEL,
    seed: int = DEFAULT_SEED,
) -> dict[str, Any]:
    """Compute Rogan-Gladen bias-corrected prevalence and joint bootstrap CI.

    Args:
        reviewed_pairs: Sequence of `(y_true, y_pred)` booleans for human-reviewed traces.
        unlabeled_preds: Sequence of `y_pred` booleans for unreviewed traces.
        min_reviewed: Minimum human-reviewed traces required to calibrate (default: 20).
        n_bootstrap: Number of joint bootstrap replicates (default: 1000).
        ci_level: Confidence interval level in (0, 1) (default: 0.95).
        seed: Deterministic RNG seed for reproducible intervals.

    Returns:
        Dict with keys: `raw_rate`, `tpr`, `tnr`, `theta_hat`, `ci_low`, `ci_high`,
        `n_reviewed`, `n_total`, `calibratable`, `calibration_note`.
    """
    n_reviewed = len(reviewed_pairs)
    n_unlabeled = len(unlabeled_preds)
    n_total = n_reviewed + n_unlabeled

    tp = fn = tn = fp = 0
    for y_true, y_pred in reviewed_pairs:
        if y_true:
            if y_pred:
                tp += 1
            else:
                fn += 1
        else:
            if y_pred:
                fp += 1
            else:
                tn += 1

    k_unlabeled = sum(1 for p in unlabeled_preds if p)
    raw_rate = (tp + fp + k_unlabeled) / n_total if n_total > 0 else 0.0

    n_pos = tp + fn
    n_neg = tn + fp
    tpr = tp / n_pos if n_pos > 0 else None
    tnr = tn / n_neg if n_neg > 0 else None

    def _uncalibratable(note: str) -> dict[str, Any]:
        return {
            "raw_rate": round(raw_rate, 4),
            "tpr": round(tpr, 4) if tpr is not None else None,
            "tnr": round(tnr, 4) if tnr is not None else None,
            "theta_hat": None,
            "ci_low": None,
            "ci_high": None,
            "n_reviewed": n_reviewed,
            "n_total": n_total,
            "calibratable": False,
            "calibration_note": note,
        }

    if n_reviewed < min_reviewed:
        return _uncalibratable(
            f"Need at least {min_reviewed} human-reviewed traces to calibrate (have {n_reviewed})."
        )

    if n_pos == 0:
        return _uncalibratable(
            f"Reviewed traces contain no positive examples for this axial code (0/{n_reviewed}); cannot estimate TPR."
        )

    if n_neg == 0:
        return _uncalibratable(
            f"Reviewed traces contain no negative examples for this axial code ({n_reviewed}/{n_reviewed} positive); cannot estimate TNR."
        )

    assert tpr is not None and tnr is not None

    # Exact integer check for TPR + TNR <= 1 avoids float rounding ambiguity at the boundary.
    if tp * n_neg + tn * n_pos <= n_pos * n_neg:
        return _uncalibratable(
            f"Judge accuracy is no better than chance (TPR {tpr:.2f} + TNR {tnr:.2f} = {tpr + tnr:.2f} <= 1.00); cannot calibrate."
        )

    denom = tpr + tnr - 1.0
    theta_unclamped = (raw_rate + tnr - 1.0) / denom
    theta_hat = _clamp01(theta_unclamped)

    # Joint nonparametric bootstrap: resample BOTH the reviewed calibration set R
    # (exact Multinomial over the 4 confusion cells) AND the unlabeled prediction
    # set U (exact Binomial over predicted positives).
    rng = random.Random(seed)
    p_tp = tp / n_reviewed
    rem_after_tp = n_reviewed - tp
    p_fn_given_not_tp = fn / rem_after_tp if rem_after_tp > 0 else 0.0
    rem_after_pos = tn + fp
    p_tn_given_neg = tn / rem_after_pos if rem_after_pos > 0 else 0.0
    p_unlabeled = k_unlabeled / n_unlabeled if n_unlabeled > 0 else 0.0

    boot_samples: list[float] = []
    for _ in range(n_bootstrap):
        tp_s = rng.binomialvariate(n_reviewed, p_tp)
        rem_s = n_reviewed - tp_s
        fn_s = rng.binomialvariate(rem_s, p_fn_given_not_tp) if rem_s > 0 and rem_after_tp > 0 else 0
        rem2_s = rem_s - fn_s
        tn_s = rng.binomialvariate(rem2_s, p_tn_given_neg) if rem2_s > 0 and rem_after_pos > 0 else 0
        fp_s = rem2_s - tn_s

        n_pos_s = tp_s + fn_s
        n_neg_s = tn_s + fp_s
        if n_pos_s == 0 or n_neg_s == 0 or tp_s * n_neg_s + tn_s * n_pos_s <= n_pos_s * n_neg_s:
            continue

        k_u_s = rng.binomialvariate(n_unlabeled, p_unlabeled) if n_unlabeled > 0 else 0
        p_s = (tp_s + fp_s + k_u_s) / n_total
        tpr_s = tp_s / n_pos_s
        tnr_s = tn_s / n_neg_s
        theta_s = _clamp01((p_s + tnr_s - 1.0) / (tpr_s + tnr_s - 1.0))
        boot_samples.append(theta_s)

    if boot_samples:
        boot_samples.sort()
        alpha = (1.0 - ci_level) / 2.0
        ci_low = _clamp01(_quantile(boot_samples, alpha))
        ci_high = _clamp01(_quantile(boot_samples, 1.0 - alpha))
    else:
        ci_low = 0.0
        ci_high = 1.0

    note = ""
    if theta_unclamped < 0.0 or theta_unclamped > 1.0:
        note = "Point estimate clamped to [0, 1] boundary."

    return {
        "raw_rate": round(raw_rate, 4),
        "tpr": round(tpr, 4),
        "tnr": round(tnr, 4),
        "theta_hat": round(theta_hat, 4),
        "ci_low": round(ci_low, 4),
        "ci_high": round(ci_high, 4),
        "n_reviewed": n_reviewed,
        "n_total": n_total,
        "calibratable": True,
        "calibration_note": note,
    }


def calibrate_dataset_axial_codes(
    axial_codes: Sequence[dict[str, Any]],
    traces: Sequence[dict[str, Any]],
    trace_axial_codes: Sequence[dict[str, Any]],
    codes: Sequence[dict[str, Any]],
    trace_reviews: Sequence[dict[str, Any]],
    annotations: Sequence[dict[str, Any]],
    *,
    min_reviewed: int = DEFAULT_MIN_REVIEWED,
    n_bootstrap: int = DEFAULT_N_BOOTSTRAP,
    ci_level: float = DEFAULT_CI_LEVEL,
    seed: int = DEFAULT_SEED,
) -> dict[str, dict[str, Any]]:
    """Compute Rogan-Gladen calibration dicts keyed by `axial_code_id` for a dataset.

    Human ground truth for an axial code `A` (matching `A["open_codes"]` and `A["slug"]`)
    comes from explicit human review signals:
      1. `trace_axial_codes` rows with `source == "human"` or `verified == True` (`y = True`).
      2. `annotations` rows carrying a non-empty `suggested_code` (`y = True` if any
         suggested code belongs to `A`, combined with any accepted open code on the trace).
      3. `trace_reviews` rows with `code_review_status == "accepted"` joined to the trace's
         active `codes` row (`y = True` when `state == "coded"` and `raw_code` belongs to `A`,
         `y = False` when accepted as another code or `no_issue`).
      4. `trace_reviews` rows with `code_review_status == "dismissed"` (`y = False`, unless a
         newer unreviewed active AI open code replaced the dismissed code).
    """
    trace_ids = sorted({t["trace_id"] for t in traces if t.get("trace_id")})

    active_code_by_trace: dict[str, dict[str, Any]] = {}
    for row in codes:
        if not row.get("is_active", True):
            continue
        tid = row["trace_id"]
        prev = active_code_by_trace.get(tid)
        if prev is None or row.get("seq_id", 0) > prev.get("seq_id", 0):
            active_code_by_trace[tid] = row

    review_by_trace: dict[str, dict[str, Any]] = {
        r["trace_id"]: r for r in trace_reviews if r.get("trace_id")
    }

    ann_codes_by_trace: dict[str, set[str]] = {}
    for ann in annotations:
        tid = ann.get("trace_id")
        code_hint = (ann.get("suggested_code") or "").strip().lower()
        if tid and code_hint:
            ann_codes_by_trace.setdefault(tid, set()).add(code_hint)

    pred_traces_by_axial: dict[str, set[str]] = {}
    human_pos_by_axial: dict[str, set[str]] = {}
    for lnk in trace_axial_codes:
        aid = lnk.get("axial_code_id")
        tid = lnk.get("trace_id")
        if not aid or not tid:
            continue
        source = (lnk.get("source") or "").strip().lower()
        if source != "human":
            pred_traces_by_axial.setdefault(aid, set()).add(tid)
        if source == "human" or bool(lnk.get("verified")):
            human_pos_by_axial.setdefault(aid, set()).add(tid)

    results: dict[str, dict[str, Any]] = {}
    for ac in axial_codes:
        aid = ac["axial_code_id"]
        match_codes = {
            str(c).strip().lower()
            for c in (ac.get("open_codes") or [])
            if str(c).strip()
        }
        slug = (ac.get("slug") or "").strip().lower()
        if slug:
            match_codes.add(slug)

        pred_traces = pred_traces_by_axial.get(aid, set())
        human_pos = human_pos_by_axial.get(aid, set())

        reviewed_pairs: list[tuple[bool, bool]] = []
        unlabeled_preds: list[bool] = []

        for tid in trace_ids:
            y_pred = tid in pred_traces
            if tid in human_pos:
                reviewed_pairs.append((True, y_pred))
                continue

            rev = review_by_trace.get(tid) or {}
            rev_status = (rev.get("code_review_status") or "").strip().lower()
            code_row = active_code_by_trace.get(tid)
            ann_codes = ann_codes_by_trace.get(tid)

            if ann_codes:
                human_codes = set(ann_codes)
                if (
                    rev_status == "accepted"
                    and code_row is not None
                    and code_row.get("state") == "coded"
                    and (code_row.get("raw_code") or "").strip()
                ):
                    human_codes.add(code_row["raw_code"].strip().lower())
                reviewed_pairs.append((bool(human_codes & match_codes), y_pred))
            elif rev_status == "accepted" and code_row is not None:
                if code_row.get("state") == "coded":
                    raw = (code_row.get("raw_code") or "").strip().lower()
                    reviewed_pairs.append((raw in match_codes, y_pred))
                else:
                    reviewed_pairs.append((False, y_pred))
            elif rev_status == "dismissed":
                code_ts = (code_row or {}).get("created_at") or ""
                rev_ts = rev.get("updated_at") or ""
                if code_row is not None and code_ts and rev_ts and code_ts > rev_ts:
                    unlabeled_preds.append(y_pred)
                else:
                    reviewed_pairs.append((False, y_pred))
            else:
                unlabeled_preds.append(y_pred)

        results[aid] = calibrate_axial_prevalence(
            reviewed_pairs,
            unlabeled_preds,
            min_reviewed=min_reviewed,
            n_bootstrap=n_bootstrap,
            ci_level=ci_level,
            seed=seed,
        )

    return results
