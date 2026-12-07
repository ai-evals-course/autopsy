import type { TraceListResponse } from "../types";
import { TurnSparkline } from "./TurnSparkline";

export function TracesView({
  dataset,
  data,
  outcome,
  setOutcome,
  axialCode,
  setAxialCode,
  openCodeState,
  setOpenCodeState,
  model,
  setModel,
  search,
  setSearch,
  selectedCompare,
  onToggleCompare,
  onOpenTrace,
  onStartCompare,
}: {
  dataset: string;
  data: TraceListResponse | null;
  outcome: string;
  setOutcome: (v: string) => void;
  axialCode: string;
  setAxialCode: (v: string) => void;
  openCodeState: string;
  setOpenCodeState: (v: string) => void;
  model: string;
  setModel: (v: string) => void;
  search: string;
  setSearch: (v: string) => void;
  selectedCompare: string[];
  onToggleCompare: (id: string, checked: boolean) => void;
  onOpenTrace: (id: string, focusTurn?: number) => void;
  onStartCompare: (left: string, right: string) => void;
}) {
  if (!data) return <p className="muted">Loading traces…</p>;

  const qs = new URLSearchParams();
  if (outcome !== "all") qs.set("outcome", outcome);
  if (axialCode !== "all") qs.set("axial_code", axialCode);
  if (openCodeState !== "all") qs.set("open_code_state", openCodeState);
  if (model !== "all") qs.set("model", model);
  if (search.trim()) qs.set("q", search.trim());
  const suffixQs = qs.toString() ? `?${qs.toString()}` : "";

  return (
    <div>
      <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", marginBottom: 14 }}>
        <input
          type="text"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search traces (Lance Tantivy FTS)…"
          style={{ width: 260 }}
        />
        <span className="muted mono" style={{ fontSize: 12 }}>
          {data.total_count} of {data.total_dataset_traces} traces
        </span>
        <div style={{ flex: 1 }} />
        <a className="btn btn-sm mono" href={`/d/${dataset}/traces.json${suffixQs}`} target="_blank" rel="noreferrer">
          .json
        </a>
        <a className="btn btn-sm mono" href={`/d/${dataset}/traces.csv${suffixQs}`} target="_blank" rel="noreferrer">
          .csv
        </a>
        <a className="btn btn-sm mono" href={`/d/${dataset}/traces.parquet${suffixQs}`} target="_blank" rel="noreferrer">
          .parquet
        </a>
        <button
          className="btn btn-sm btn-primary"
          disabled={selectedCompare.length !== 2}
          onClick={() => onStartCompare(selectedCompare[0], selectedCompare[1])}
        >
          Compare ({selectedCompare.length}/2)
        </button>
      </div>

      {/* Filters: Outcome · Axial Codes · Open Code · Model */}
      <div className="filter-grid">
        <div className="filter-box">
          <div className="filter-label">Outcome</div>
          <div className="chip-row">
            <button className={`chip ${outcome === "all" ? "active" : ""}`} onClick={() => setOutcome("all")}>
              all ({data.total_dataset_traces})
            </button>
            {data.filters.outcome.map((item) => (
              <button
                key={item.value}
                className={`chip ${outcome === item.value ? "active" : ""}`}
                onClick={() => setOutcome(outcome === item.value ? "all" : item.value)}
              >
                {item.value} ({item.count})
              </button>
            ))}
          </div>
        </div>

        <div className="filter-box">
          <div className="filter-label">Axial Codes</div>
          <div className="chip-row">
            <button className={`chip ${axialCode === "all" ? "active" : ""}`} onClick={() => setAxialCode("all")}>
              all
            </button>
            {data.filters.axial_codes.map((ac) => (
              <button
                key={ac.slug}
                className={`chip ${axialCode === ac.slug ? "active" : ""}`}
                onClick={() => setAxialCode(axialCode === ac.slug ? "all" : ac.slug)}
              >
                {ac.name} ({ac.count})
              </button>
            ))}
            <button
              className={`chip ${axialCode === "none" ? "active" : ""}`}
              onClick={() => setAxialCode(axialCode === "none" ? "all" : "none")}
            >
              none ({data.filters.axial_none_count})
            </button>
          </div>
        </div>

        <div className="filter-box">
          <div className="filter-label">Open Code</div>
          <div className="chip-row">
            <button
              className={`chip ${openCodeState === "all" ? "active" : ""}`}
              onClick={() => setOpenCodeState("all")}
            >
              all
            </button>
            {data.filters.open_code_state.map((st) => (
              <button
                key={st.value}
                className={`chip ${openCodeState === st.value ? "active" : ""}`}
                onClick={() => setOpenCodeState(openCodeState === st.value ? "all" : st.value)}
              >
                {st.value === "coded" ? "has code" : st.value === "no_issue" ? "no issue" : "uncoded"} ({st.count})
              </button>
            ))}
          </div>
        </div>

        <div className="filter-box">
          <div className="filter-label">Model</div>
          <div className="chip-row">
            <button className={`chip ${model === "all" ? "active" : ""}`} onClick={() => setModel("all")}>
              all
            </button>
            {data.filters.model.map((m) => (
              <button
                key={m.value}
                className={`chip ${model === m.value ? "active" : ""}`}
                onClick={() => setModel(model === m.value ? "all" : m.value)}
              >
                {m.value} ({m.count})
              </button>
            ))}
          </div>
        </div>
      </div>

      <table className="data">
        <thead>
          <tr>
            <th style={{ width: 32 }}></th>
            <th>Trace &amp; Turns (click any bar · red = non-zero exit · purple = code anchor)</th>
            <th>Open Code</th>
            <th>Axial Codes</th>
            <th style={{ textAlign: "right" }}></th>
          </tr>
        </thead>
        <tbody>
          {data.rows.length === 0 && (
            <tr>
              <td colSpan={5} className="muted" style={{ textAlign: "center", padding: 24 }}>
                No traces match the active filters.
              </td>
            </tr>
          )}
          {data.rows.map((row) => {
            const checked = selectedCompare.includes(row.trace_id);
            const dotColor =
              row.outcome === "fail" ? "#c41230" : row.outcome === "pass" ? "#137a45" : "#8a8787";
            return (
              <tr key={row.trace_id}>
                <td>
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={(e) => onToggleCompare(row.trace_id, e.target.checked)}
                  />
                </td>
                <td>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                    <span className="status-dot" style={{ background: dotColor }} />
                    <button
                      className="btn-ghost mono"
                      style={{ padding: 0, fontWeight: 600, color: "var(--ink-em)", border: 0, cursor: "pointer" }}
                      onClick={() => onOpenTrace(row.trace_id)}
                    >
                      {row.trace_id}
                    </button>
                    {row.task_id && <span className="mono muted">{row.task_id}</span>}
                    <span className="mono soft">· {row.model}</span>
                    {row.evidence_turn ? (
                      <span className="mono" style={{ fontSize: 11.5, color: "var(--plum)" }}>
                        · evidence at T{row.evidence_turn}
                      </span>
                    ) : null}
                    {row.note_count > 0 && (
                      <span className="mono soft" style={{ fontSize: 11.5 }}>
                        · {row.note_count} note{row.note_count > 1 ? "s" : ""}
                      </span>
                    )}
                  </div>
                  <div style={{ marginTop: 2, fontSize: 13 }}>{row.summary}</div>
                  <TurnSparkline
                    segments={row.span_timeline}
                    onSelectTurn={(t) => onOpenTrace(row.trace_id, t)}
                  />
                </td>
                <td>
                  {row.open_code_state === "uncoded" ? (
                    <span className="chip chip-warn chip-static">uncoded (queued)</span>
                  ) : row.open_code_state === "no_issue" ? (
                    <span className="muted mono" style={{ fontSize: 12 }}>
                      no issue
                    </span>
                  ) : (
                    <div>
                      <span className="mono" style={{ fontSize: 12, fontWeight: 500 }}>
                        {row.open_code}
                      </span>
                      {row.open_code_pass === "older" && (
                        <div className="soft mono" style={{ fontSize: 11 }}>
                          older pass (queued refresh)
                        </div>
                      )}
                    </div>
                  )}
                </td>
                <td>
                  <div className="chip-row">
                    {row.axial_codes.length > 0 ? (
                      row.axial_codes.map((ac) => (
                        <button
                          key={ac.slug}
                          className="chip"
                          onClick={() => setAxialCode(ac.slug)}
                        >
                          {ac.name}
                        </button>
                      ))
                    ) : (
                      <span className="soft">—</span>
                    )}
                  </div>
                </td>
                <td style={{ textAlign: "right" }}>
                  <button className="btn btn-sm btn-ghost" onClick={() => onOpenTrace(row.trace_id)}>
                    Open &rarr;
                  </button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
