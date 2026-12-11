---
name: quail-sql-traces
description: Write fast, cheap SQL and Quail AI-SQL queries over autopsy LanceDB tables (`traces`, `spans`, `annotations`, `codes`, `axial_codes`, `trace_axial_codes`, `trace_comparisons`, `behavior_traces`, `failed_traces`). Always use deterministic SQL, regex, JSON functions, and metadata filters first before calling Quail AI functions (`AI.IF`, `AI.CLASSIFY`, `AI.SCORE`, `AI.EXTRACT`, `AI.MAP`).
---

# Writing Quail SQL Over `autopsy` Traces

Push every deterministic filter into plain SQL before invoking any `AI.*` function. DataFusion runs stored-column filters, regex predicates, JSON extraction, window functions, and joins on CPU at zero GPU cost and sends only surviving rows to Quail.

## Explain every query

The person watching the chat cannot see your thinking. Before each `ea_run_sql`, write one or two sentences naming the question this query answers. After the rows come back, write what they show. Then stop, or run one follow-up when a specific number is still missing.

Send one query per turn. A batch of queries is a silent search. Three queries is a lot for one question. Past that, say what is still unknown.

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

## 6. `autopsy` Tables

Every new agent chat starts with the dataset's exact columns. The main tables are:

| Table | One row per | Key columns | Use |
| --- | --- | --- | --- |
| `spans` | message, tool call, or tool result | `trace_id`, `turn_number`, `seq`, `kind` (`system`, `user`, `assistant`, `thinking`, `tool_call`, `tool_result`), `name` (tool), `content`, `args_json`, `is_error`, `exit_code`, plus the trace's `model`, `task_id`, `domain` | Questions about individual messages or tool calls. Run AI calls here and roll up per trace. |
| `traces` | run | `trace_id`, `task_id`, `model`, `outcome`, `reward`, `turn_count`, `tool_call_count`, `tool_error_count`, `behavior_text`, `outcome_text`, plus promoted metadata (for example `domain`, `persona`) | Plain-SQL filters and aggregations over runs. |
| `behavior_traces` | run | `traces` without grader columns (no `outcome_text`, `reward`, or grader metadata) | AI judgments that need the whole run, including tool calls, without leaking the outcome. |
| `trace_windows` | 4-turn slice of a run | `window_id`, `trace_id`, `model`, `task_id`, `start_turn`, `end_turn`, `window_text` | Finding the turn where a failure starts inside already-filtered traces. |
| `annotations`, `codes`, `axial_codes`, `trace_axial_codes` | note, open code, axial code, trace-to-axial-code link | `trace_id`, `note_text`, `raw_code`, `slug`, `axial_slug` | Analyst notes and coding results. |

Example (fraction of traces with at least one frustrated user message, per model):

```sql
SELECT model, COUNT(*) AS traces, SUM(CASE WHEN frustrated THEN 1 ELSE 0 END) AS frustrated_traces
FROM (
  SELECT trace_id, model,
         BOOL_OR(AI.CLASSIFY(content, [
           {'label': 'frustrated', 'description': 'complains, expresses anger or exasperation, sarcasm, or says the agent is unhelpful or repeating itself'},
           {'label': 'neutral', 'description': 'asks, answers, gives details, follows instructions, states a limit, or thanks the agent'}
         ]) = 'frustrated') AS frustrated
  FROM spans
  WHERE kind = 'user' AND LENGTH(content) > 0 AND content NOT LIKE '###%'
  GROUP BY trace_id, model
) t
GROUP BY model;
```

Quail runs one GPU pass over the user messages (skipping duplicate texts) and rolls up per trace on CPU. Never join `spans` to `traces` under an AI call, because Quail's join filter can drop rows.

Use `AI.CLASSIFY` with contrasting labels, not a bare `AI.IF`, for any per-message judgment that you roll up with `BOOL_OR`. On the 7,653 non-empty τ²-bench user messages, a bare `AI.IF('Is the user frustrated...?')` flagged 3,185 messages (42%), so 97% of traces had at least one flagged message. Adding six few-shot examples made it worse: 6,850 messages (89.5%) flagged, including plain answers like a name and ZIP code, and it ran slower (18.0s vs 10.9s) because Quail puts `{0}` first and re-reads the example text after every row. The two-label `AI.CLASSIFY` above flagged 160 messages (2.1%, 12.9% of traces) in 15.3s, and spot checks showed real complaints. Put short phrases that name what does not count in the label descriptions instead of few-shot examples.
