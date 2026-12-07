import { useEffect, useState } from "react";
import { api } from "../api";
import type { AnnotationItem, TraceDetail } from "../types";
import { TurnBlock } from "./TurnBlock";
import { TurnSparkline } from "./TurnSparkline";

export function TraceReaderView({
  dataset,
  traceId,
  initialFocusTurn,
  onBack,
  onOpenTrace,
  onStartCompare,
}: {
  dataset: string;
  traceId: string;
  initialFocusTurn?: number | null;
  onBack: () => void;
  onOpenTrace: (id: string, focusTurn?: number) => void;
  onStartCompare: (left: string, right: string) => void;
}) {
  const [detail, setDetail] = useState<TraceDetail | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [allNotes, setAllNotes] = useState<AnnotationItem[]>([]);
  const [noteText, setNoteText] = useState("");
  const [focusTurn, setFocusTurn] = useState<number | null>(initialFocusTurn ?? null);
  const [promptSql, setPromptSql] = useState<string>("");
  const [saving, setSaving] = useState(false);

  const load = async () => {
    setLoadError(null);
    try {
      const [d, anns, pv] = await Promise.all([
        api.getTrace(dataset, traceId),
        api.listAnnotations(dataset),
        api.promptPreview(dataset),
      ]);
      setDetail(d);
      setAllNotes(anns.annotations);
      setPromptSql(pv.compiled_sql);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    }
  };

  useEffect(() => {
    setFocusTurn(initialFocusTurn ?? null);
    void load();
  }, [dataset, traceId, initialFocusTurn]);

  const handleSaveNote = async () => {
    if (!noteText.trim()) return;
    setSaving(true);
    try {
      await api.addAnnotation(dataset, traceId, noteText.trim(), focusTurn ?? 0);
      setNoteText("");
      await load();
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteNote = async (annId: string) => {
    await api.deleteAnnotation(dataset, annId);
    await load();
  };

  if (loadError) {
    return (
      <div className="callout">
        Failed to load trace {traceId}: {loadError}{" "}
        <button className="btn btn-sm" onClick={() => void load()}>
          Retry
        </button>
      </div>
    );
  }
  if (!detail) return <p className="muted">Loading trace {traceId}…</p>;

  const partner = detail.compare_candidates[0];

  return (
    <div>
      <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", marginBottom: 12 }}>
        <button className="btn btn-sm btn-ghost" onClick={onBack}>
          &larr; All traces
        </button>
        <span className="mono" style={{ fontWeight: 600, color: "var(--ink-em)" }}>
          {detail.trace_id}
        </span>
        <span className="mono muted">
          {detail.task_id} · {detail.model} · {detail.outcome || "unknown"} · {detail.turn_count} turns ·{" "}
          {(detail.duration_ms / 1000).toFixed(1)} s
        </span>
        {detail.open_code_state === "uncoded" ? (
          <span className="chip chip-warn chip-static">uncoded (queued)</span>
        ) : detail.open_code_state === "no_issue" ? (
          <span className="chip chip-pass chip-static">no issue</span>
        ) : (
          <span className="chip chip-static mono">{detail.open_code}</span>
        )}
        <div style={{ flex: 1 }} />
        {partner && (
          <button
            className="btn btn-sm"
            onClick={() => onStartCompare(detail.trace_id, partner.trace_id)}
          >
            Compare w/ {partner.trace_id} ({partner.outcome})
          </button>
        )}
      </div>

      <div style={{ display: "flex", alignItems: "center", gap: 16, flexWrap: "wrap", marginBottom: 16 }}>
        <TurnSparkline
          segments={detail.span_timeline}
          highlightedTurn={focusTurn}
          onSelectTurn={(t) => {
            setFocusTurn(t === focusTurn ? null : t);
            document.getElementById(`turn-${t}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
          }}
        />
        <div style={{ marginLeft: "auto", display: "flex", gap: 12, fontSize: 11.5 }} className="muted">
          <span>
            <span className="status-dot" style={{ background: "#c41230" }} />
            tool error
          </span>
          <span>
            <span className="status-dot" style={{ background: "#8a3d7c" }} />
            Quail evidence turn
          </span>
        </div>
      </div>

      <div className="reader-grid">
        <div>
          {detail.turns.map((turn) => (
            <TurnBlock key={turn.turn} turn={turn} highlighted={focusTurn === turn.turn} />
          ))}
        </div>

        <aside className="side-pane">
          <h3 className="serif" style={{ margin: "0 0 8px", fontSize: 16 }}>
            Notes on {detail.trace_id}
          </h3>
          <textarea
            rows={3}
            style={{ width: "100%" }}
            value={noteText}
            onChange={(e) => setNoteText(e.target.value)}
            placeholder="Write what went wrong in plain English…"
          />
          <div style={{ marginTop: 8, display: "flex", alignItems: "center", gap: 8 }}>
            <button className="btn btn-primary btn-sm" disabled={saving} onClick={handleSaveNote}>
              {saving ? "Saving…" : "Save note"}
            </button>
            {focusTurn && (
              <span className="mono soft" style={{ fontSize: 11.5 }}>
                anchored to T{focusTurn}
              </span>
            )}
          </div>

          <div style={{ marginTop: 14, display: "flex", flexDirection: "column", gap: 8 }}>
            {detail.annotations.length === 0 ? (
              <span className="soft" style={{ fontSize: 12.5 }}>
                No notes on this trace yet.
              </span>
            ) : (
              detail.annotations.map((ann) => (
                <div
                  key={ann.annotation_id}
                  style={{
                    padding: "8px 10px",
                    borderLeft: "2px solid var(--crimson)",
                    background: "var(--subtle)",
                    fontSize: 12.5,
                  }}
                >
                  <div>{ann.note_text}</div>
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      marginTop: 6,
                    }}
                  >
                    <span className="mono soft" style={{ fontSize: 11 }}>
                      {ann.turn_number ? `Turn ${ann.turn_number}` : "Trace note"}
                    </span>
                    <button
                      className="btn btn-sm btn-ghost"
                      onClick={() => handleDeleteNote(ann.annotation_id)}
                    >
                      Delete
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>

          <hr style={{ border: 0, borderTop: "1px solid var(--border)", margin: "16px 0" }} />

          <p className="muted" style={{ fontSize: 12.5, margin: "0 0 8px" }}>
            Quail auto-codes remaining uncoded traces in the background using{" "}
            <strong style={{ color: "var(--ink-em)" }}>{allNotes.length} notes</strong> across this
            dataset.
          </p>

          <details>
            <summary>Manage all {allNotes.length} notes</summary>
            <div style={{ marginTop: 8, display: "flex", flexDirection: "column", gap: 8 }}>
              {allNotes.map((n) => (
                <div
                  key={n.annotation_id}
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    gap: 8,
                    paddingBottom: 6,
                    borderBottom: "1px solid var(--border-subtle)",
                  }}
                >
                  <div>
                    <button
                      className="btn-ghost mono"
                      style={{ padding: 0, border: 0, cursor: "pointer", fontSize: 11.5, color: "var(--crimson)" }}
                      onClick={() => onOpenTrace(n.trace_id, n.turn_number || undefined)}
                    >
                      {n.trace_id}
                      {n.turn_number ? ` · T${n.turn_number}` : ""}
                    </button>
                    <div style={{ fontSize: 12, color: "var(--ink)" }}>{n.note_text}</div>
                  </div>
                  <button
                    className="btn btn-sm btn-ghost"
                    onClick={() => handleDeleteNote(n.annotation_id)}
                  >
                    Delete
                  </button>
                </div>
              ))}
              <details>
                <summary>Advanced: inspect Quail AI.MAP query</summary>
                <pre className="code-block" style={{ marginTop: 8, fontSize: 11 }}>
                  {promptSql}
                </pre>
              </details>
            </div>
          </details>
        </aside>
      </div>
    </div>
  );
}
