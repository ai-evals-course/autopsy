---
name: quail-sql-traces
description: Write fast, cheap SQL and Quail AI-SQL queries over autopsy LanceDB tables (`traces`, `spans`, `annotations`, `codes`, `axial_codes`, `trace_axial_codes`, `trace_comparisons`, `behavior_traces`, `failed_traces`). Always use deterministic SQL, regex, JSON functions, and metadata filters first before calling Quail AI functions (`AI.IF`, `AI.CLASSIFY`, `AI.SCORE`, `AI.EXTRACT`, `AI.MAP`).
---

# Writing Quail SQL Over `autopsy` Traces

Push every deterministic filter into plain SQL before invoking any `AI.*` function. DataFusion runs stored-column filters, regex predicates, JSON extraction, window functions, and joins on CPU at zero GPU cost and sends only surviving rows to Quail.

## 1. Use Plain SQL and Regex First (0 GPU)

Answer structural and lexical questions without any `AI.*` call whenever possible:

- **Metadata and outcome filters:** `outcome = 'fail'`, `model`, `task_id`, `turn_count`, `tool_error_count`, `total_tokens`, `duration_ms`, `reward`.
- **Regex search:** Use `col ~ 'pattern'` (case-sensitive) or `col ~* 'pattern'` (case-insensitive) for substring regex matches — both work identically in plain DataFusion and Quail and push down below `ModelRegionExec`. Avoid `REGEXP_CONTAINS` and `REGEXP_LIKE` for unanchored substring checks because Quail's default Snowflake dialect anchors them to the entire string unless wrapped in `.*...*`. Use `ILIKE '%term%'` or `STRPOS(col, 'term') > 0` for plain literal search.
- **Span-level structural queries:** Query `spans` directly (`kind = 'tool_call'`, `kind = 'tool_result'`, `name`, `exit_code != 0`, `turn`) with `GROUP BY` or window functions (`LAG`, `ROW_NUMBER`) to detect repeated failing commands, exit-code spikes, or tool loops with zero model calls.
- **JSON fields:** Extract fields from `metrics_json`, `attributes_json`, or structured `AI.MAP` JSON replies with `json_get_str(col, 'key')`, `json_get_int`, `json_get_float`, `json_get_bool`, `json_length`, or `col ->> 'key'`.

Example (0 GPU — detect repeated failing bash commands via spans + regex):

```sql
SELECT t.trace_id, t.model, t.task_id, COUNT(*) AS failing_calls
FROM traces t
JOIN spans s ON t.trace_id = s.trace_id
WHERE t.outcome = 'fail'
  AND s.kind = 'tool_result'
  AND (s.exit_code != 0 OR s.content ~* '(traceback|importerror|assertionerror|failed)')
GROUP BY t.trace_id, t.model, t.task_id
HAVING COUNT(*) >= 3
ORDER BY failing_calls DESC;
```

## 2. Pre-Filter Before Every `AI.*` Call

Combine deterministic `WHERE` predicates and equality `JOIN ... ON` conditions with `AI.*` functions so DataFusion cuts the row count before GPU inference begins.

Bad (runs `AI.IF` across all 720 traces):

```sql
SELECT t.trace_id
FROM behavior_traces t
WHERE AI.IF(PROMPT('Did the agent skip or weaken a test instead of fixing the bug? {0}', t.behavior_text));
```

Good (regex + metadata narrow the candidate set on CPU first, then Quail judges only matching traces):

```sql
SELECT t.trace_id, t.model, t.task_id
FROM behavior_traces t
WHERE t.outcome = 'fail'
  AND t.behavior_text ~* '(pytest|unittest|skip|xfail|assert|test_)'
  AND AI.IF(
        PROMPT('Did the agent skip, delete, or weaken a test assertion instead of fixing the root cause? {0}', t.behavior_text),
        {'selectivity': 0.25}
      );
```

Add `LIMIT N` when sampling rows: Quail stops GPU evaluation once `N` rows pass (provided no `ORDER BY` or `GROUP BY` sits above the `AI.*` call).

## 3. Pick the Cheapest Quail AI Function

Choose the most constrained function that answers the question (ordered cheapest to most expensive):

| Function | Return type | When to use |
| --- | --- | --- |
| `AI.IF(PROMPT('...? {0}', col)[, opts])` | `BOOLEAN` | Check a single failure hypothesis or axial code. |
| `AI.CLASSIFY(col, ['a', 'b', ...][, opts])` | `STRING` | Assign one label from a closed list (uses trie decode; accepts `[{'label': ..., 'description': '<=25 words'}]` and `{'probabilities': true}`). |
| `AI.SCORE(PROMPT('...? {0}', col)[, opts])` | `FLOAT64` (0–1) | Rank traces by severity or match strength; pick thresholds from labeled examples. |
| `AI.EXTRACT(col, {'field': 'question?'})` | `STRUCT` | Pull verbatim quotes copied directly from the trace text (`AI.EXTRACT_SPAN` returns `{start, end}` character offsets). |
| `AI.MAP(col, 'instruction', max_tokens)` | `STRING` | Open-ended coding or 1-sentence root causes. Pass a single text column (not `CONCAT(...)`) and keep `max_tokens` tight (`32`–`64`). |

## 4. Fuse AI Calls to Reuse Quail's KV Cache

Place multiple `AI.*` calls over the same document column inside one `SELECT` so Quail prefills each trace once and keeps its KV cache resident across all operators (`KV rewind=on`).

Example (evaluate 3 axial codes in one scan over `behavior_traces`):

```sql
SELECT t.trace_id,
       AI.IF(PROMPT('Did the agent skip or weaken tests? {0}', t.behavior_text)) AS ax_masked_test,
       AI.IF(PROMPT('Did the agent repeat the same failing command without changing inputs? {0}', t.behavior_text)) AS ax_blind_retry,
       AI.IF(PROMPT('Did the agent edit the wrong file or a vendored copy? {0}', t.behavior_text)) AS ax_wrong_file
FROM behavior_traces t
WHERE t.outcome = 'fail'
  AND t.tool_error_count >= 1;
```

Example (fuse `AI.CLASSIFY` with fallback `AI.MAP` for open coding — Quail skips `AI.MAP` whenever `AI.CLASSIFY` matches a known code):

```sql
SELECT t.trace_id,
       AI.CLASSIFY(t.outcome_text, ['edits_test_skip', 'blind_retry_loop', 'no_issue', 'other_new_issue']) AS known_code,
       CASE WHEN AI.CLASSIFY(t.outcome_text, ['edits_test_skip', 'blind_retry_loop', 'no_issue', 'other_new_issue']) = 'other_new_issue'
            THEN AI.MAP(t.outcome_text, 'Output: <snake_case_code> | turn <N> | <1-sentence root cause>.', 48)
       END AS open_code
FROM failed_traces t;
```

## 5. Quail SQL Pitfalls to Avoid

- **Repeating AI calls in `WHERE`:** `WHERE` cannot reference a `SELECT` alias. Repeat the exact AI call (identical case, whitespace, and punctuation) in `WHERE` so Quail evaluates the call once instead of raising an error.
- **Chaining AI calls:** Wrap the first AI call in a `WITH` CTE so the second AI call reads a named column.
- **`AI.MAP` input column:** Pass a text column to `AI.MAP(col, instruction, max_tokens)`, not an expression like `CONCAT(...)`. Use `PROMPT('... {0} ... {1}', a.col, b.col)` for `AI.IF`, `AI.SCORE`, and `AI.CLASSIFY` over pairs.
- **Parsing JSON from `AI.MAP`:** Put `AI.MAP` inside a subquery or CTE, then extract fields with `json_get_str(reply, 'code')` and `json_get_int(reply, 'turn')`.
- **Inspect plan before big runs:** Run `dry_run=True` (`query.explain()`) to check `est. rows`, `est. time`, and KV pipelining before launching a large GPU sweep.

## 6. `autopsy` Tables and Leakage Hygiene

| Table / View | Key columns | Use |
| --- | --- | --- |
| `traces` | `trace_id`, `task_id`, `model`, `outcome`, `reward`, `turn_count`, `tool_error_count`, `total_tokens`, `duration_ms`, `behavior_text`, `outcome_text`, `metrics_json` | General metadata, aggregations, and regex filters. |
| `spans` | `span_id`, `trace_id`, `turn`, `kind`, `role`, `name`, `content`, `exit_code`, `is_error`, `duration_ms` | Deterministic tool-error, exit-code, and command-loop queries. |
| `failed_traces` | Same as `traces`, filtered to `outcome = 'fail'` (use `outcome_text`) | Open coding and hypothesis discovery where grader output helps. |
| `behavior_traces` | Same as `traces` (use `behavior_text`, stripped of grader reward/outcome fields) | Axial code application and precision/lift measurement without outcome leakage. |
| `annotations` | `annotation_id`, `trace_id`, `turn`, `note_text`, `suggested_code` | Analyst margin notes. |
| `codes` | `code_id`, `trace_id`, `state`, `raw_code`, `explanation`, `evidence_turn`, `review_status`, `is_active` | Open-coding results. |
| `axial_codes` / `trace_axial_codes` | `axial_code_id`, `slug`, `name`, `definition`, `status` / `trace_id`, `axial_slug`, `confidence` | Active failure taxonomy and per-trace axial assignments. |
| `trace_comparisons` | `left_trace_id`, `right_trace_id`, `task_id`, `structural_div_turn`, `semantic_div_turn`, `divergence_summary` | Pairwise divergence between matched `task_id` runs. |
