---
name: error-analysis
description: Run a disciplined error-analysis loop over LLM/agent traces using quail-ea (LanceDB + Quail AI-SQL): import dumped traces, read failures, write notes, stream open codes, propose & merge Axial Codes, apply them across all traces with Quail, and compare diverging runs.
---

# Error Analysis Workflow with `quail-ea`

Follow this loop whenever analyzing dumped agent or LLM traces:

1. **Import traces once (`ea_import_traces`):**
   Batch-import JSONL, OTLP JSON, Claude Code session logs (`~/.claude/projects/...`), Langfuse, or Braintrust exports into a named LanceDB dataset. Secrets are redacted by default.
2. **Read real traces first (`ea_list_traces` + `ea_get_trace`):**
   Inspect 5–15 failing traces (`outcome="fail"`). Read all sequential turns (`1..N`) and record plain-English observations with `ea_add_note`.
3. **Open coding on Quail (`ea_start_open_coding`):**
   Preview cost first (`dry_run=True`), then run `mode="uncoded_first"` on Quail (`qwen4-35b-a3b-fp8`). As you add/edit/delete notes, Quail cancels stale passes and continues on uncoded traces first before sweeping older traces.
4. **Axial coding (`ea_propose_axial_codes` -> `ea_merge_axial_codes` -> `ea_apply_axial_codes`):**
   Propose candidate Axial Codes from the deduplicated open codes + analyst notes, merge overlapping ones with the user, and run `ea_apply_axial_codes` so Quail evaluates each active Axial Code across every trace's open code + evidence span/message window.
5. **Diagnose & compare (`ea_compare_traces`, `ea_get_charts`, `ea_run_sql`):**
   Compare failing vs. passing rollouts sharing a `task_id` to see structural + Quail `AI.MAP` semantic divergence, inspect model breakdowns, and always include deep links to the web UI (`/ui/?dataset=...`).
