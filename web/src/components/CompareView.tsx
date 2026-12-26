import { useEffect, useState } from "react";
import { api, costPreview } from "../api";
import type { ComparePayload } from "../types";
import { TaskId } from "./TaskId";
import { TurnBlock } from "./TurnBlock";
import { TurnSparkline } from "./TurnSparkline";

export function CompareView({
  dataset,
  leftId,
  rightId,
  onBack,
}: {
  dataset: string;
  leftId: string;
  rightId: string;
  onBack: () => void;
}) {
  const [data, setData] = useState<ComparePayload | null>(null);
  const [error, setError] = useState("");
  const [runningDiv, setRunningDiv] = useState(false);

  const load = async () => {
    const res = await api.compareTraces(dataset, leftId, rightId);
    setData(res);
  };

  useEffect(() => {
    void load().catch((e) => setError(String(e)));
  }, [dataset, leftId, rightId]);

  const handleRunSemantic = async () => {
    setRunningDiv(true);
    try {
      const preview = await api.runSemanticDivergence(dataset, leftId, rightId, true);
      if (!confirm(`Send selected turns from both traces to Quail? ${costPreview(preview)}`)) return;
      await api.runSemanticDivergence(dataset, leftId, rightId);
      await load();
    } catch (e) {
      setError(String(e));
    } finally {
      setRunningDiv(false);
    }
  };

  if (!data && error)
    return (
      <p role="alert">
        {error}{" "}
        <button className="btn" onClick={onBack}>
          Back
        </button>
      </p>
    );
  if (!data) return <p className="muted">Loading comparison…</p>;

  const paired = data.left.task_id && data.left.task_id === data.right.task_id;
  const divTurn = paired ? data.structural_div_turn : 0;
  const sides = [data.left, data.right];
  const turns = sides.map((tr) => new Map(tr.turns.map((t) => [t.turn, t])));
  const numbers = [...new Set(sides.flatMap((tr) => tr.turns.map((t) => t.turn)))].sort((a, b) => a - b);
  function jump(turn: number) {
    document.getElementById(`pair-${turn}`)?.scrollIntoView({ block: "start" });
  }

  return (
    <div>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 10,
          flexWrap: "wrap",
          marginBottom: 14,
        }}
      >
        <button className="btn btn-sm btn-ghost" onClick={onBack}>
          &larr; Back
        </button>
        <h2 className="serif" style={{ margin: 0, fontSize: 20 }}>
          Compare {data.left.trace_id} vs. {data.right.trace_id}
        </h2>
        <div style={{ flex: 1 }} />
        {!!divTurn && (
          <button className="btn btn-sm" onClick={() => jump(divTurn)}>
            Jump to T{divTurn} ↓
          </button>
        )}
        <button className="btn btn-sm" disabled={runningDiv} onClick={handleRunSemantic}>
          {runningDiv ? "Running Quail AI.MAP…" : "Compare with Quail"}
        </button>
      </div>

      <div
        className="callout info"
        style={{ marginBottom: 16 }}
        title="Alignment compares roles, tool calls, and exit codes. A difference alone does not establish a mistake."
      >
        <div
          className="meta-inline"
          style={{
            fontSize: 12.5,
            fontWeight: 600,
            color: "var(--teal)",
            marginBottom: data.semantic_divergence || error ? 4 : 0,
          }}
        >
          {data.left.task_id !== data.right.task_id || !data.left.task_id ? (
            <>
              <span>No shared task ID</span>
              <span className="muted" style={{ fontWeight: 400 }}>
                Compare manually
              </span>
            </>
          ) : divTurn ? (
            <>
              <span>First structural difference</span>
              <span className="mono">T{divTurn}</span>
            </>
          ) : (
            <span>No structural difference detected</span>
          )}
        </div>
        {data.semantic_divergence && (
          <div className="meta-inline">
            <strong>AI draft</strong>
            <span>{data.semantic_divergence}</span>
          </div>
        )}
        {error && <p role="alert">{error}</p>}
      </div>

      <div className="compare-grid">
        {sides.map((tr, idx) => (
          <div key={tr.trace_id}>
            <div className="filter-box" style={{ marginBottom: 12 }}>
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: 8,
                  flexWrap: "wrap",
                }}
              >
                <span className="meta-inline" style={{ fontWeight: 600, color: "var(--ink-em)" }}>
                  <span className="soft" style={{ fontWeight: 500 }}>
                    {idx === 0 ? "Left" : "Right"}
                  </span>
                  <span className="mono">{tr.trace_id}</span>
                  <span className="muted" style={{ fontWeight: 400 }}>
                    {tr.model}
                  </span>
                </span>
                <span className={`chip chip-static ${tr.outcome === "pass" ? "chip-pass" : "active"}`}>
                  {tr.outcome || "unknown"}
                </span>
              </div>
              <div className="tabular muted meta-row" style={{ fontSize: 12, marginTop: 4, minWidth: 0 }}>
                <TaskId taskId={tr.task_id} variant="text" />
                <span>{(tr.duration_ms / 1000).toFixed(1)} s</span>
                <span>{tr.turn_count} turns</span>
                {!!divTurn && <strong style={{ color: "var(--teal)" }}>differs at T{divTurn}</strong>}
              </div>
              <TurnSparkline segments={tr.span_timeline} divergenceTurn={divTurn} onSelectTurn={jump} />
            </div>
          </div>
        ))}
        {numbers.flatMap((n) =>
          turns.map((byTurn, side) => {
            const turn = byTurn.get(n);
            const role = !paired
              ? undefined
              : !divTurn || n < divTurn
                ? "shared"
                : n === divTurn
                  ? "divergence-start"
                  : "diverged";
            return (
              <div key={`${side}-${n}`} id={side === 0 ? `pair-${n}` : undefined}>
                {turn ? (
                  <TurnBlock turn={turn} compareRole={role} idPrefix={`side-${side}`} />
                ) : (
                  <span className="muted">No turn {n}</span>
                )}
              </div>
            );
          }),
        )}
      </div>
    </div>
  );
}
