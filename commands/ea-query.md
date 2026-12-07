---
description: Run DataFusion SQL (0 GPU) or Quail AI-SQL over an autopsy dataset (deterministic SQL and regex first, AI functions second)
---

Translate `$ARGUMENTS` into clean DataFusion / Quail SQL over `traces`, `behavior_traces`, `failed_traces`, `codes`, or `trace_axial_codes`, preview cost with `dry_run=True` if `AI.*` is present, execute via `ea_run_sql`, and return a crisp table plus the `.json` / `.csv` URL.
