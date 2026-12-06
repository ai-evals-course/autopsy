---
name: quail-sql-traces
description: Write efficient DataFusion and Quail AI-SQL queries over quail-ea LanceDB tables (`traces`, `spans`, `codes`, `axial_codes`, `trace_axial_codes`, `behavior_traces`, `failed_traces`).
---

# Querying `quail-ea` Traces with Quail SQL

- **Plain SQL (0 GPU):** Queries without `AI.*` execute instantly on CPU via Apache DataFusion directly over LanceDB tables (`traces`, `spans`, `annotations`, `codes`, `axial_codes`, `trace_axial_codes`, `trace_comparisons`).
- **Keep leak-free views separate:**
  - Use `failed_traces` (`outcome = 'fail'`, includes `outcome_text` with grader metadata) for open coding and hypothesis induction.
  - Use `behavior_traces` (`behavior_text` strips reward/grader fields) for Axial Code application and precision/lift checks.
- **Work with Quail's document-first KV layout:**
  - Filter rows in plain SQL (`WHERE tool_error_count >= 1`, `WHERE model = ...`) before any `AI.*` call.
  - Keep `AI.MAP` instructions concise and set tight `max_tokens` (e.g., `48`).
  - Fuse `AI.CLASSIFY` + `CASE WHEN ... THEN AI.MAP` or multiple `AI.IF` checks into **one** `SELECT` over the same column so Quail reuses per-trace KV across operators.
  - Always preview cost with `dry_run=True` (`query.explain()`) before running large GPU sweeps.
