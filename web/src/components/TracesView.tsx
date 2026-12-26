import { useState, useRef, useEffect } from "react";
import type { TimelineSegment, StartQueue, TraceListResponse } from "../types";
import { TaskId } from "./TaskId";
import { TurnSparkline } from "./TurnSparkline";

const REVIEW_LABELS: Record<string, string> = {
  accepted: "accepted",
  ai_draft: "AI draft",
  stale: "stale",
  uncoded: "uncoded",
  no_issue: "no AI issue",
};

function RowTimeline({
  segments,
  onSelectTurn,
}: {
  segments: TimelineSegment[];
  onSelectTurn: (turn: number) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: "450px" },
    );
    if (box.current) observer.observe(box.current);
    return () => observer.disconnect();
  }, []);
  return (
    <div ref={box} style={{ minHeight: segments.length ? 28 : 0 }}>
      {visible && <TurnSparkline segments={segments} onSelectTurn={onSelectTurn} />}
    </div>
  );
}

export function TracesView({
  dataset,
  onPage,
  startQueue,
  data,
  outcome,
  setOutcome,
  axialCode,
  setAxialCode,
  reviewStatus,
  setReviewStatus,
  model,
  setModel,
  search,
  setSearch,
  selectedRows,
  onToggleRow,
  onClearSelection,
  onBulkAccept,
  onBulkDismiss,
  onOpenTrace,
  onStartCompare,
}: {
  dataset: string;
  onPage: (offset: number) => void;
  startQueue: StartQueue;
  data: TraceListResponse | null;
  outcome: string;
  setOutcome: (v: string) => void;
  axialCode: string;
  setAxialCode: (v: string) => void;
  reviewStatus: string;
  setReviewStatus: (v: string) => void;
  model: string;
  setModel: (v: string) => void;
  search: string;
  setSearch: (v: string) => void;
  selectedRows: string[];
  onToggleRow: (id: string, checked: boolean) => void;
  onClearSelection: () => void;
  onBulkAccept: (traceIds: string[]) => void;
  onBulkDismiss: (traceIds: string[]) => void;
  onOpenTrace: (id: string, focusTurn?: number) => void;
  onStartCompare: (left: string, right: string) => void;
}) {
  const [size, setSize] = useState(30);
  const [seed, setSeed] = useState(42);
  const [random, setRandom] = useState(true);
  if (!data) return <p className="muted">Loading traces…</p>;

  const qs = new URLSearchParams();
  if (outcome !== "all") qs.set("outcome", outcome);
  if (axialCode !== "all") qs.set("axial_code", axialCode);
  if (reviewStatus !== "all") qs.set("review_status", reviewStatus);
  if (model !== "all") qs.set("model", model);
  if (search.trim()) qs.set("q", search.trim());
  qs.set("export", "true");
  const suffixQs = qs.toString() ? `?${qs.toString()}` : "";

  const rCounts = Object.fromEntries((data.filters.review_status || []).map((x) => [x.value, x.count]));
  const hasActiveFilters =
    outcome !== "all" || axialCode !== "all" || reviewStatus !== "all" || model !== "all";
  const hasProgress =
    rCounts.uncoded !== data.total_dataset_traces || data.filters.axial_codes.length > 0;

  const pages = (
    <div className="actions">
      <button
        className="btn btn-sm"
        aria-label="Previous page"
        disabled={!data.offset}
        onClick={() => onPage(Math.max(0, data.offset - data.limit))}
      >
        ←
      </button>
      <span className="mono muted">
        {data.total_count ? `${data.offset + 1}–${data.offset + data.rows.length} of ${data.total_count}` : "0 matches"}
      </span>
      <button
        className="btn btn-sm"
        aria-label="Next page"
        disabled={data.offset + data.limit >= data.total_count}
        onClick={() => onPage(data.offset + data.limit)}
      >
        →
      </button>
    </div>
  );

  return (
    <div>
      {hasProgress && (
        <div
          className="mono muted meta-row"
          style={{
            fontSize: 12,
            marginBottom: 12,
            padding: "7px 12px",
            background: "var(--subtle)",
            border: "1px solid var(--border)",
            borderRadius: 5,
            width: "100%",
          }}
        >
          <strong style={{ color: "var(--ink-em)" }}>{data.total_dataset_traces} traces</strong>
          <span style={{ color: "var(--pass)" }}>{rCounts.accepted ?? 0} accepted</span>
          <span style={{ color: "var(--plum)" }}>{rCounts.ai_draft ?? 0} AI draft</span>
          <span style={{ color: "var(--warn)" }}>{rCounts.stale ?? 0} stale</span>
          <span>{rCounts.uncoded ?? 0} uncoded</span>
          <span className="soft">{rCounts.no_issue ?? 0} no AI issue</span>
        </div>
      )}

      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 14 }}>
        <input
          type="text"
          aria-label="Search traces"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search traces…"
          style={{ width: 240, maxWidth: "100%" }}
        />
        {pages}
        <button
          className={`btn btn-sm ${selectedRows.length === 0 ? "btn-primary" : ""}`}
          disabled={!data.total_count || size < 1 || size > 500}
          onClick={() => startQueue(random ? "random" : "sample", "", seed, size)}
        >
          Review {Math.min(size, data.total_count)} {random ? "random" : "varied"} traces
        </button>
        <details className="sample-options">
          <summary>Sample settings ▾</summary>
          <div className="filter-box">
            <label>
              Selection{" "}
              <select value={random ? "random" : "varied"} onChange={(e) => setRandom(e.target.value === "random")}>
                <option value="varied">Varied, unreviewed</option>
                <option value="random">Random</option>
              </select>
            </label>
            <label>
              Size{" "}
              <input type="number" value={size} min={1} max={500} onChange={(e) => setSize(Number(e.target.value))} />
            </label>
            <label>
              Seed <input type="number" value={seed} onChange={(e) => setSeed(Number(e.target.value))} />
            </label>
            <p className="muted" style={{ margin: "6px 0", fontSize: 11.5 }}>
              {random
                ? "Draw uniformly from all matching traces, including prior reviews."
                : "Cycle through domains, models, and outcomes across matching pages."}
            </p>
            <div className="actions">
              <button className="btn btn-sm" onClick={() => startQueue("unannotated", "", seed, size)}>
                Review unnoted
              </button>
              <button className="btn btn-sm" onClick={() => startQueue("outliers", "", seed, size)}>
                Find outliers
              </button>
            </div>
          </div>
        </details>
        {selectedRows.length > 0 && (
          <>
            <button className="btn btn-sm btn-primary" onClick={() => onBulkAccept(selectedRows)}>
              Accept ({selectedRows.length})
            </button>
            <button
              className="btn btn-sm"
              style={{ color: "var(--crimson)" }}
              onClick={() => onBulkDismiss(selectedRows)}
            >
              Reject ({selectedRows.length})
            </button>
            {selectedRows.length === 2 && (
              <button className="btn btn-sm" onClick={() => onStartCompare(selectedRows[0], selectedRows[1])}>
                Compare (2)
              </button>
            )}
            <button className="btn btn-sm btn-ghost" onClick={onClearSelection}>
              Clear
            </button>
          </>
        )}
        <div style={{ flex: 1 }} />
        <a
          className="btn btn-sm btn-ghost mono"
          href={`/d/${dataset}/traces.json${suffixQs}`}
          target="_blank"
          rel="noreferrer"
        >
          .json
        </a>
        <a
          className="btn btn-sm btn-ghost mono"
          href={`/d/${dataset}/traces.csv${suffixQs}`}
          target="_blank"
          rel="noreferrer"
        >
          .csv
        </a>
        <a
          className="btn btn-sm btn-ghost mono"
          href={`/d/${dataset}/traces.parquet${suffixQs}`}
          target="_blank"
          rel="noreferrer"
        >
          .parquet
        </a>
      </div>

      {/* Filters: Outcome, Axial codes, Coding status, Model */}
      <div className="filter-grid">
        <div className="filter-group">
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

        <div className="filter-group">
          <div className="filter-label">Axial codes</div>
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
              untagged ({data.filters.axial_none_count})
            </button>
          </div>
        </div>

        <div className="filter-group">
          <div className="filter-label">Coding status</div>
          <div className="chip-row">
            <button className={`chip ${reviewStatus === "all" ? "active" : ""}`} onClick={() => setReviewStatus("all")}>
              all
            </button>
            {(data.filters.review_status || []).map((st) => (
              <button
                key={st.value}
                className={`chip ${reviewStatus === st.value ? "active" : ""}`}
                onClick={() => setReviewStatus(reviewStatus === st.value ? "all" : st.value)}
              >
                {REVIEW_LABELS[st.value] || st.value} ({st.count})
              </button>
            ))}
          </div>
        </div>

        <div className="filter-group">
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

      <div className="table-wrap traces-table-wrap">
        <table className="data traces-table">
          <colgroup>
            <col className="col-select" style={{ width: 34 }} />
            <col className="col-main" />
            <col className="col-status" style={{ width: 175 }} />
            <col className="col-axial" style={{ width: 190 }} />
            <col className="col-open" style={{ width: 46 }} />
          </colgroup>
          <thead>
            <tr>
              <th></th>
              <th title="Timeline colors: red = non-zero exit, purple = code anchor">
                <span className="meta-row" style={{ gap: "4px 12px" }}>
                  <span>Trace &amp; turns</span>
                  <span className="soft" style={{ fontWeight: 400, fontSize: 11.5 }}>
                    <span className="status-dot" style={{ background: "#c41230", marginRight: 4 }} />
                    non-zero exit
                  </span>
                  <span className="soft" style={{ fontWeight: 400, fontSize: 11.5 }}>
                    <span className="status-dot" style={{ background: "#8a3d7c", marginRight: 4 }} />
                    code anchor
                  </span>
                </span>
              </th>
              <th>Code &amp; status</th>
              <th>Axial codes</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {data.rows.length === 0 && (
              <tr>
                <td colSpan={5} className="muted cell-empty" style={{ textAlign: "center", padding: 28 }}>
                  <div style={{ marginBottom: search.trim() || hasActiveFilters ? 12 : 0 }}>
                    {search.trim()
                      ? `No traces match “${search.trim()}”.`
                      : "No traces match the active filters."}
                  </div>
                  {(search.trim() || hasActiveFilters) && (
                    <div className="actions" style={{ justifyContent: "center" }}>
                      {search.trim() && (
                        <button className="btn btn-sm" onClick={() => setSearch("")}>
                          Clear search
                        </button>
                      )}
                      {hasActiveFilters && (
                        <button
                          className="btn btn-sm btn-ghost"
                          onClick={() => {
                            setOutcome("all");
                            setAxialCode("all");
                            setReviewStatus("all");
                            setModel("all");
                          }}
                        >
                          Reset filters
                        </button>
                      )}
                    </div>
                  )}
                </td>
              </tr>
            )}
            {data.rows.map((row) => {
              const checked = selectedRows.includes(row.trace_id);
              const dotColor = row.outcome === "fail" ? "#c41230" : row.outcome === "pass" ? "#137a45" : "#8a8787";
              const hasVerdict = Boolean(row.verdict && row.verdict !== "clear");
              const hasNoticeableStatus = row.review_status !== "uncoded" || hasVerdict;
              return (
                <tr
                  key={row.trace_id}
                  className="trace-row"
                  onClick={(e) => {
                    if ((e.target as HTMLElement).closest("input, button, a, [role='button']")) return;
                    onOpenTrace(row.trace_id);
                  }}
                >
                  <td className="cell-select">
                    <input
                      type="checkbox"
                      aria-label={`Select ${row.trace_id}`}
                      checked={checked}
                      onChange={(e) => onToggleRow(row.trace_id, e.target.checked)}
                    />
                  </td>
                  <td className="cell-main">
                    <div className="meta-row" style={{ gap: "3px 10px" }}>
                      <span style={{ display: "inline-flex", alignItems: "center" }}>
                        <span className="status-dot" style={{ background: dotColor }} title={row.outcome || "unknown"} />
                        <button
                          className="btn-ghost mono"
                          style={{ padding: 0, fontWeight: 600, color: "var(--ink-em)", border: 0, cursor: "pointer" }}
                          onClick={() => onOpenTrace(row.trace_id)}
                        >
                          {row.trace_id}
                        </button>
                      </span>
                      <span className="mono soft" style={{ fontSize: 12 }}>
                        {row.model}
                      </span>
                      {row.source_format === "voice" && <span className="chip chip-static">Voice</span>}
                      {row.duration_ms > 0 && (
                        <span className="mono soft" style={{ fontSize: 11.5 }}>
                          {(row.duration_ms / 1000).toFixed(1)}s
                        </span>
                      )}
                      {row.note_count > 0 && (
                        <span className="mono soft" style={{ fontSize: 11.5 }}>
                          {row.note_count} note{row.note_count > 1 ? "s" : ""}
                        </span>
                      )}
                    </div>
                    {row.task_id && (
                      <div style={{ marginTop: 2, minWidth: 0, fontSize: 12.5 }}>
                        <TaskId taskId={row.task_id} variant="text" />
                      </div>
                    )}
                    {row.summary && (
                      <div
                        className="muted"
                        style={{
                          marginTop: 3,
                          fontSize: 12.5,
                          whiteSpace: "nowrap",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                        }}
                        title={row.summary}
                      >
                        {row.summary}
                      </div>
                    )}
                    <RowTimeline segments={row.span_timeline} onSelectTurn={(t) => onOpenTrace(row.trace_id, t)} />
                  </td>
                  <td className={`cell-status ${!hasNoticeableStatus ? "cell-empty-status" : ""}`}>
                    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                      {row.review_status === "uncoded" ? (
                        !hasVerdict && <span className="soft">—</span>
                      ) : row.review_status === "no_issue" ? (
                        <span className="muted mono" style={{ fontSize: 12 }}>
                          no AI issue
                        </span>
                      ) : row.review_status === "accepted" ? (
                        <>
                          <span className="mono" style={{ fontSize: 12, fontWeight: 500, color: "var(--pass)" }}>
                            ✓ {row.open_code || "noted"}
                          </span>
                          <span className="soft mono" style={{ fontSize: 10.5 }}>
                            accepted
                          </span>
                        </>
                      ) : row.review_status === "stale" ? (
                        <>
                          <span className="mono" style={{ fontSize: 12, fontWeight: 500 }}>
                            {row.open_code}
                          </span>
                          <span className="chip chip-warn chip-static" style={{ width: "fit-content", fontSize: 10.5 }}>
                            AI draft (stale)
                          </span>
                        </>
                      ) : (
                        <>
                          <span className="mono" style={{ fontSize: 12, fontWeight: 500 }}>
                            {row.open_code}
                          </span>
                          <span className="chip chip-plum chip-static" style={{ width: "fit-content", fontSize: 10.5 }}>
                            AI draft
                          </span>
                        </>
                      )}
                      {hasVerdict && (
                        <span className="mono muted" style={{ fontSize: 11 }}>
                          Review: {row.verdict === "ok" ? "Looks OK" : row.verdict}
                        </span>
                      )}
                    </div>
                  </td>
                  <td className={`cell-axial ${row.axial_codes.length === 0 ? "cell-empty-status" : ""}`}>
                    <div className="chip-row">
                      {row.axial_codes.length > 0 ? (
                        row.axial_codes.map((ac) => (
                          <button
                            key={ac.slug}
                            className="chip"
                            onClick={() => setAxialCode(ac.slug)}
                            title={ac.source === "human" ? "Human example" : "AI draft tag"}
                          >
                            <span>{ac.name}</span>
                            <span className="soft">{ac.source === "human" ? "human" : "AI"}</span>
                          </button>
                        ))
                      ) : (
                        <span className="soft">—</span>
                      )}
                    </div>
                  </td>
                  <td className="cell-open" style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                    <span className="row-open-cue" aria-hidden="true">
                      &rarr;
                    </span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {data.total_count > data.limit && <div style={{ marginTop: 12 }}>{pages}</div>}
    </div>
  );
}
