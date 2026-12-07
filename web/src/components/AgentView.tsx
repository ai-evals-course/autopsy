import { useEffect, useState } from "react";
import { api } from "../api";
import type { AgentChatResponse, ChartSpec, ComparePayload, TraceDetail, TraceListResponse } from "../types";
import { MosaicChart } from "./MosaicChart";
import { SimpleChart } from "./SimpleChart";
import { TurnBlock } from "./TurnBlock";
import { TurnSparkline } from "./TurnSparkline";

type PanelState =
  | { kind: "chart"; chartId: string }
  | { kind: "compare"; leftId: string; rightId: string }
  | { kind: "trace"; traceId: string; focusTurn?: number }
  | { kind: "traces"; axialSlug: string };

interface ChatEntry {
  id: string;
  role: "user" | "agent";
  text: string;
  res?: AgentChatResponse;
}

function panelPath(dataset: string, p: PanelState): string {
  if (p.kind === "chart") return `/d/${dataset}/charts#${p.chartId}`;
  if (p.kind === "compare") return `/d/${dataset}/compare/${p.leftId}/${p.rightId}`;
  if (p.kind === "trace") return `/d/${dataset}/traces/${p.traceId}${p.focusTurn ? `#T${p.focusTurn}` : ""}`;
  return `/d/${dataset}/traces?axial_code=${p.axialSlug}`;
}

export function AgentView({
  dataset,
  onOpenFullTrace,
}: {
  dataset: string;
  onOpenFullTrace: (id: string, focusTurn?: number) => void;
}) {
  const [panel, setPanel] = useState<PanelState>({ kind: "chart", chartId: "model-breakdown" });
  const [charts, setCharts] = useState<Record<string, ChartSpec>>({});
  const [panelCompare, setPanelCompare] = useState<ComparePayload | null>(null);
  const [panelTrace, setPanelTrace] = useState<TraceDetail | null>(null);
  const [panelTraces, setPanelTraces] = useState<TraceListResponse | null>(null);
  const [showAnnotations, setShowAnnotations] = useState(true);

  const [messages, setMessages] = useState<ChatEntry[]>([
    {
      id: "welcome",
      role: "agent",
      text: "Ask me to chart failure modes, compare a failing vs. passing trace, inspect a slice, or propose Axial Codes. I can open any view or chart in the live panel on the right and see where you navigate.",
    },
  ]);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);

  useEffect(() => {
    void api.getCharts(dataset).then((r) => setCharts(r.charts));
  }, [dataset]);

  useEffect(() => {
    if (panel.kind === "compare") {
      void api.compareTraces(dataset, panel.leftId, panel.rightId).then(setPanelCompare);
    } else if (panel.kind === "trace") {
      void api.getTrace(dataset, panel.traceId).then(setPanelTrace);
    } else if (panel.kind === "traces") {
      void api.listTraces(dataset, { axial_code: panel.axialSlug }).then(setPanelTraces);
    }
  }, [dataset, panel]);

  const sendMessage = async (textOverride?: string) => {
    const text = (textOverride ?? input).trim();
    if (!text) return;
    setInput("");
    setSending(true);
    setMessages((prev) => [...prev, { id: `u_${Date.now()}`, role: "user", text }]);
    try {
      const res = await api.agentChat(dataset, text, panelPath(dataset, panel));
      setMessages((prev) => [...prev, { id: `a_${Date.now()}`, role: "agent", text: res.reply, res }]);
      if (res.show_in_panel) {
        const sp = res.show_in_panel as Record<string, string | number>;
        if (sp.kind === "chart" && sp.chart_id) {
          setPanel({ kind: "chart", chartId: String(sp.chart_id) });
        } else if (sp.kind === "compare" && sp.left_id && sp.right_id) {
          setPanel({ kind: "compare", leftId: String(sp.left_id), rightId: String(sp.right_id) });
        } else if (sp.kind === "trace" && sp.trace_id) {
          setPanel({ kind: "trace", traceId: String(sp.trace_id), focusTurn: Number(sp.focus_turn) || undefined });
        } else if (sp.kind === "traces" && sp.axial_slug) {
          setPanel({ kind: "traces", axialSlug: String(sp.axial_slug) });
        }
      }
      // Refresh charts in case agent proposed axial codes
      void api.getCharts(dataset).then((r) => setCharts(r.charts));
    } finally {
      setSending(false);
    }
  };

  const activeChart = panel.kind === "chart" ? charts[panel.chartId] || charts["model-breakdown"] : null;

  return (
    <div className="agent-split">
      {/* LEFT 1/3: SIMON WILLISON DATASETTE-AGENT STYLE CHAT */}
      <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <h3 className="serif" style={{ margin: 0, fontSize: 17 }}>
            Chat
          </h3>
          <span className="mono soft" style={{ fontSize: 11 }}>
            1/3 chat · 2/3 live panel
          </span>
        </div>

        <div className="chip-row">
          <button
            className="chip"
            onClick={() => sendMessage("Chart failure modes by model and annotate the biggest gap")}
          >
            Chart by model
          </button>
          <button
            className="chip"
            onClick={() => sendMessage("Compare fail vs pass on django__14915")}
          >
            Compare django__14915
          </button>
          <button className="chip" onClick={() => sendMessage("Show Wrong File Edit traces")}>
            Wrong File Edit slice
          </button>
          <button className="chip" onClick={() => sendMessage("What does this chart show?")}>
            Explain current panel
          </button>
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {messages.map((m) => (
            <div
              key={m.id}
              style={{
                padding: "10px 12px",
                borderRadius: 6,
                background: m.role === "user" ? "var(--subtle)" : "var(--surface)",
                border: "1px solid var(--border)",
                borderLeft: m.role === "agent" ? "3px solid var(--crimson)" : "1px solid var(--border)",
              }}
            >
              <div className="mono soft" style={{ fontSize: 10.5, marginBottom: 4 }}>
                {m.role === "user" ? "YOU" : "AGENT"}
                {m.res?.tool_calls?.length
                  ? ` · ${m.res.tool_calls.map((t) => `${t.tool}()`).join(", ")}`
                  : ""}
              </div>
              <div style={{ fontSize: 13 }}>{m.text}</div>

              {m.res?.inline_chart && (
                <div style={{ marginTop: 10 }}>
                  <SimpleChart chart={m.res.inline_chart} compact />
                </div>
              )}

              {m.res?.links && m.res.links.length > 0 && (
                <div className="chip-row" style={{ marginTop: 8 }}>
                  {m.res.links.map((lk, i) => (
                    <button
                      key={i}
                      className="btn btn-sm"
                      onClick={() => {
                        const p = lk.panel as Record<string, string>;
                        if (p.kind === "chart") setPanel({ kind: "chart", chartId: p.chart_id });
                        else if (p.kind === "compare") setPanel({ kind: "compare", leftId: p.left_id, rightId: p.right_id });
                        else if (p.kind === "traces") setPanel({ kind: "traces", axialSlug: p.axial_slug });
                      }}
                    >
                      {lk.label} &rarr;
                    </button>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>

        <div style={{ paddingTop: 6, borderTop: "1px solid var(--border)" }}>
          <div className="mono soft" style={{ fontSize: 11, marginBottom: 6 }}>
            Agent sees panel: <span style={{ color: "var(--ink)" }}>{panelPath(dataset, panel)}</span>
          </div>
          <div style={{ display: "flex", gap: 6 }}>
            <input
              type="text"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void sendMessage();
              }}
              placeholder="Ask about this panel, chart, or #trace…"
              style={{ flex: 1 }}
            />
            <button className="btn btn-primary" disabled={sending} onClick={() => sendMessage()}>
              {sending ? "…" : "Send"}
            </button>
          </div>
        </div>
      </div>

      {/* RIGHT 2/3: LIVE INTERACTIVE PANEL (CHART BUILDER / COMPARE / TRACES / TRACE READER) */}
      <div className="side-pane">
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 14 }}>
          <span className="mono muted" style={{ fontSize: 11.5, fontWeight: 600 }}>
            LIVE PANEL
          </span>
          <span className="mono soft" style={{ fontSize: 11.5 }}>
            {panelPath(dataset, panel)}
          </span>
          <div style={{ flex: 1 }} />
          <button
            className={`chip ${panel.kind === "chart" ? "active" : ""}`}
            onClick={() => setPanel({ kind: "chart", chartId: "model-breakdown" })}
          >
            Chart Builder
          </button>
          <button
            className={`chip ${panel.kind === "traces" ? "active" : ""}`}
            onClick={() => setPanel({ kind: "traces", axialSlug: "wrong_file_edit" })}
          >
            Traces
          </button>
        </div>

        {panel.kind === "chart" && activeChart && (
          <div>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 10 }}>
              <h3 className="serif" style={{ margin: 0, fontSize: 17 }}>
                {activeChart.title}
              </h3>
              <div style={{ flex: 1 }} />
              {Object.keys(charts).map((cid) => (
                <button
                  key={cid}
                  className={`chip ${panel.chartId === cid ? "active" : ""}`}
                  onClick={() => setPanel({ kind: "chart", chartId: cid })}
                >
                  {cid}
                </button>
              ))}
              <button className="btn btn-sm" onClick={() => setShowAnnotations(!showAnnotations)}>
                {showAnnotations ? "Hide annotations" : "Show annotations"}
              </button>
            </div>
            <div className="filter-box">
              {activeChart.mosaic_spec ? (
                <MosaicChart dataset={dataset} spec={activeChart.mosaic_spec} />
              ) : (
                <SimpleChart chart={activeChart} showAnnotations={showAnnotations} />
              )}
            </div>
            <details style={{ marginTop: 12 }}>
              <summary>This chart's SQL &amp; Mosaic Spec</summary>
              <pre className="code-block" style={{ marginTop: 8 }}>
                {activeChart.sql}
              </pre>
              {activeChart.mosaic_spec && (
                <pre className="code-block" style={{ marginTop: 8, fontSize: 11 }}>
                  {JSON.stringify(activeChart.mosaic_spec, null, 2)}
                </pre>
              )}
            </details>
          </div>
        )}

        {panel.kind === "compare" && panelCompare && (
          <div>
            <div className="callout info" style={{ marginBottom: 12 }}>
              <strong>Quail Semantic Divergence (Turn {panelCompare.structural_div_turn}):</strong>{" "}
              {panelCompare.semantic_divergence}
            </div>
            <div className="compare-grid">
              {[panelCompare.left, panelCompare.right].map((tr) => (
                <div key={tr.trace_id}>
                  <div className="mono" style={{ fontWeight: 600, marginBottom: 4 }}>
                    {tr.trace_id} · {tr.model} ({tr.outcome})
                  </div>
                  <TurnSparkline
                    segments={tr.span_timeline}
                    divergenceTurn={panelCompare.structural_div_turn}
                    onSelectTurn={(t) => setPanel({ kind: "trace", traceId: tr.trace_id, focusTurn: t })}
                  />
                  {tr.turns.map((turn) => (
                    <TurnBlock
                      key={turn.turn}
                      turn={turn}
                      compareRole={
                        turn.turn < panelCompare.structural_div_turn
                          ? "shared"
                          : turn.turn === panelCompare.structural_div_turn
                            ? "divergence-start"
                            : "diverged"
                      }
                    />
                  ))}
                </div>
              ))}
            </div>
          </div>
        )}

        {panel.kind === "traces" && panelTraces && (
          <div>
            <p className="muted" style={{ marginTop: 0, fontSize: 12.5 }}>
              Click any trace to open it right here — the chat automatically tracks your current panel view.
            </p>
            <table className="data">
              <thead>
                <tr>
                  <th>Trace</th>
                  <th>Open Code</th>
                  <th>Summary</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {panelTraces.rows.map((r) => (
                  <tr key={r.trace_id}>
                    <td className="mono">{r.trace_id}</td>
                    <td className="mono muted">{r.open_code || r.open_code_state}</td>
                    <td>{r.summary}</td>
                    <td>
                      <button
                        className="btn btn-sm btn-ghost"
                        onClick={() =>
                          setPanel({
                            kind: "trace",
                            traceId: r.trace_id,
                            focusTurn: r.evidence_turn ?? undefined,
                          })
                        }
                      >
                        Inspect &rarr;
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {panel.kind === "trace" && panelTrace && (
          <div>
            <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 10 }}>
              <button
                className="btn btn-sm btn-ghost"
                onClick={() => setPanel({ kind: "traces", axialSlug: "wrong_file_edit" })}
              >
                &larr; Slice
              </button>
              <span className="mono" style={{ fontWeight: 600 }}>
                {panelTrace.trace_id}
              </span>
              <span className="mono muted">
                {panelTrace.task_id} · {panelTrace.model} · {panelTrace.outcome}
              </span>
              <div style={{ flex: 1 }} />
              <button
                className="btn btn-sm"
                onClick={() => onOpenFullTrace(panelTrace.trace_id, panel.focusTurn)}
              >
                Open full view &rarr;
              </button>
            </div>
            <TurnSparkline segments={panelTrace.span_timeline} highlightedTurn={panel.focusTurn} />
            {panelTrace.turns.map((turn) => (
              <TurnBlock key={turn.turn} turn={turn} highlighted={panel.focusTurn === turn.turn} />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
