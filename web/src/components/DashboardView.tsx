import { useEffect, useState } from "react";
import { api } from "../api";
import type { ChartSpec, PinnedChart } from "../types";
import { MarkdownView } from "./MarkdownView";
import { MosaicChart } from "./MosaicChart";

export interface DraftChart {
  id: string;
  slug?: string;
  title: string;
  description?: string;
  sql?: string;
  mosaic_spec: Record<string, unknown>;
}

interface ChatMsg {
  id: string;
  role: "user" | "assistant";
  text: string;
}

const MIME_DRAFT_CHART = "application/x-autopsy-draft-chart";
const MIME_PINNED_SLUG = "application/x-autopsy-pinned-slug";

export function DashboardView({
  dataset,
  currentUrl,
  draftCharts,
  onDismissDraft,
}: {
  dataset: string;
  currentUrl: string;
  draftCharts: DraftChart[];
  onDismissDraft: (id: string) => void;
}) {
  const [pinned, setPinned] = useState<PinnedChart[]>([]);
  const [starterCharts, setStarterCharts] = useState<Record<string, ChartSpec>>({});
  const [dropActive, setDropActive] = useState(false);

  // Local Claude Code agent state
  const [claudeAvailable, setClaudeAvailable] = useState<boolean | null>(null);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMsg[]>([]);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);

  const load = async () => {
    const [p, c] = await Promise.all([api.listPinnedCharts(dataset), api.getCharts(dataset)]);
    setPinned(p.pinned_charts);
    setStarterCharts(c.charts);
  };

  useEffect(() => {
    void load();
  }, [dataset]);

  useEffect(() => {
    void api.agentStatus().then((st) => setClaudeAvailable(st.claude_cli_available)).catch(() => {});
  }, []);

  const sendMessage = async (overrideText?: string) => {
    const text = (overrideText ?? input).trim();
    if (!text || sending) return;
    setInput("");
    setSending(true);
    setMessages((prev) => [...prev, { id: `u_${Date.now()}`, role: "user", text }]);
    try {
      const res = await api.agentChat(dataset, text, sessionId, currentUrl);
      if (res.session_id) setSessionId(res.session_id);
      setMessages((prev) => [...prev, { id: `a_${Date.now()}`, role: "assistant", text: res.reply }]);
    } catch (err) {
      setMessages((prev) => [
        ...prev,
        {
          id: `e_${Date.now()}`,
          role: "assistant",
          text: `Error: ${err instanceof Error ? err.message : String(err)}`,
        },
      ]);
    } finally {
      setSending(false);
    }
  };

  const pinDraft = async (draft: DraftChart) => {
    await api.pinChart(dataset, {
      slug: draft.slug,
      title: draft.title,
      description: draft.description,
      sql: draft.sql,
      mosaic_spec: draft.mosaic_spec,
    });
    onDismissDraft(draft.id);
    await load();
  };

  const pinStarter = async (key: string) => {
    const ch = starterCharts[key];
    if (!ch?.mosaic_spec) return;
    await api.pinChart(dataset, {
      slug: key,
      title: ch.title,
      sql: ch.sql,
      mosaic_spec: ch.mosaic_spec,
    });
    await load();
  };

  const handleUnpin = async (slug: string) => {
    await api.unpinChart(dataset, slug);
    await load();
  };

  const handleDashboardDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    setDropActive(false);

    const draftRaw = e.dataTransfer.getData(MIME_DRAFT_CHART);
    if (draftRaw) {
      try {
        const parsed = JSON.parse(draftRaw) as { kind: "draft" | "starter"; id: string };
        if (parsed.kind === "starter") {
          await pinStarter(parsed.id);
          return;
        }
        const draft = draftCharts.find((d) => d.id === parsed.id);
        if (draft) {
          await pinDraft(draft);
        }
      } catch {
        // ignore malformed drag payload
      }
    }
  };

  const handleCardReorderDrop = (e: React.DragEvent, targetSlug: string) => {
    const draggedSlug = e.dataTransfer.getData(MIME_PINNED_SLUG);
    if (!draggedSlug || draggedSlug === targetSlug) return;
    e.preventDefault();
    e.stopPropagation();
    setPinned((prev) => {
      const fromIdx = prev.findIndex((c) => c.slug === draggedSlug);
      const toIdx = prev.findIndex((c) => c.slug === targetSlug);
      if (fromIdx < 0 || toIdx < 0) return prev;
      const next = [...prev];
      const [moved] = next.splice(fromIdx, 1);
      next.splice(toIdx, 0, moved);
      return next;
    });
  };

  const starterItems = [
    { key: "model-breakdown", label: "Axial Code × Model × Turns" },
    { key: "saturation", label: "Open-Coding Saturation Curve" },
  ].filter((item) => Boolean(starterCharts[item.key]?.mosaic_spec));

  return (
    <div className="dashboard-split">
      {/* Left column: Claude Code Agent + draggable generated visualizations */}
      <section style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <div className="filter-box" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <h3 className="serif" style={{ margin: 0, fontSize: 16 }}>
              Agent
            </h3>
            <span className="soft mono" style={{ fontSize: 11 }}>
              Claude Code + MCP
            </span>
            <div style={{ flex: 1 }} />
            {sessionId && (
              <button
                className="btn btn-sm btn-ghost"
                onClick={() => {
                  setSessionId(null);
                  setMessages([]);
                }}
              >
                New chat
              </button>
            )}
          </div>

          {claudeAvailable === false ? (
            <div style={{ fontSize: 12.5 }}>
              <p className="muted" style={{ margin: "0 0 8px" }}>
                Run Claude Code in a terminal with the plugin directory to generate Mosaic charts
                and drag them onto the dashboard:
              </p>
              <pre className="code-block" style={{ fontSize: 11 }}>
                {`AUTOPSY_URL="${window.location.origin}" claude --plugin-dir /path/to/autopsy`}
              </pre>
            </div>
          ) : (
            <>
              {messages.length === 0 && (
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  <span className="muted" style={{ fontSize: 12 }}>
                    Ask Claude to query traces or build a Mosaic visualization, then drag the chart
                    card onto the dashboard.
                  </span>
                  <div className="chip-row">
                    {[
                      "Chart failure counts by model",
                      "Plot turn count distribution for failed traces",
                      "Show top axial codes by model",
                    ].map((prompt) => (
                      <button
                        key={prompt}
                        className="chip"
                        onClick={() => void sendMessage(prompt)}
                      >
                        {prompt}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {messages.length > 0 && (
                <div
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: 8,
                    maxHeight: 320,
                    overflowY: "auto",
                  }}
                >
                  {messages.map((m) => (
                    <div
                      key={m.id}
                      style={{
                        padding: "8px 10px",
                        borderRadius: 5,
                        background: m.role === "user" ? "var(--subtle)" : "var(--surface)",
                        border: "1px solid var(--border)",
                        borderLeft:
                          m.role === "assistant" ? "3px solid var(--crimson)" : "1px solid var(--border)",
                      }}
                    >
                      <div className="mono soft" style={{ fontSize: 10, marginBottom: 3 }}>
                        {m.role === "user" ? "YOU" : "CLAUDE CODE"}
                      </div>
                      {m.role === "assistant" ? (
                        <MarkdownView text={m.text} />
                      ) : (
                        <div style={{ fontSize: 12.5, lineHeight: 1.5, whiteSpace: "pre-wrap" }}>{m.text}</div>
                      )}
                    </div>
                  ))}
                </div>
              )}

              <div style={{ display: "flex", gap: 6 }}>
                <input
                  type="text"
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void sendMessage();
                  }}
                  placeholder={`Ask about ${dataset} or request a chart…`}
                  style={{ flex: 1, minWidth: 0 }}
                />
                <button
                  className="btn btn-sm btn-primary"
                  disabled={sending || !input.trim()}
                  onClick={() => void sendMessage()}
                >
                  {sending ? "…" : "Send"}
                </button>
              </div>
            </>
          )}
        </div>

        {/* Draggable generated Mosaic charts tray */}
        {draftCharts.length > 0 && (
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <div className="mono muted" style={{ fontSize: 11, textTransform: "uppercase", letterSpacing: "0.05em" }}>
              Generated by Agent — drag onto Dashboard
            </div>
            {draftCharts.map((draft) => (
              <div
                key={draft.id}
                draggable
                onDragStart={(e) => {
                  e.dataTransfer.setData(
                    MIME_DRAFT_CHART,
                    JSON.stringify({ kind: "draft", id: draft.id }),
                  );
                  e.dataTransfer.effectAllowed = "copy";
                }}
                className="filter-box drag-card"
                style={{ borderColor: "var(--crimson)" }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8 }}>
                  <span className="drag-handle" title="Drag onto Dashboard">
                    ⋮⋮ drag
                  </span>
                  <strong className="serif" style={{ fontSize: 14, flex: 1, minWidth: 0 }}>
                    {draft.title}
                  </strong>
                  <button className="btn btn-sm btn-primary" onClick={() => void pinDraft(draft)}>
                    Pin &rarr;
                  </button>
                  <button className="btn btn-sm btn-ghost" onClick={() => onDismissDraft(draft.id)}>
                    &times;
                  </button>
                </div>
                {draft.description && (
                  <p className="muted" style={{ margin: "0 0 8px", fontSize: 12 }}>
                    {draft.description}
                  </p>
                )}
                <div style={{ overflowX: "auto" }}>
                  <MosaicChart dataset={dataset} spec={draft.mosaic_spec} />
                </div>
              </div>
            ))}
          </div>
        )}

        {/* Draggable starter Mosaic templates */}
        {starterItems.length > 0 && (
          <div className="filter-box">
            <div className="filter-label" style={{ marginBottom: 8 }}>
              Starter Mosaic Charts (drag or click to pin)
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              {starterItems.map((item) => (
                <div
                  key={item.key}
                  draggable
                  onDragStart={(e) => {
                    e.dataTransfer.setData(
                      MIME_DRAFT_CHART,
                      JSON.stringify({ kind: "starter", id: item.key }),
                    );
                    e.dataTransfer.effectAllowed = "copy";
                  }}
                  className="drag-card"
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 8,
                    padding: "7px 9px",
                    border: "1px solid var(--border)",
                    borderRadius: 5,
                    background: "var(--subtle)",
                  }}
                >
                  <span className="drag-handle">⋮⋮</span>
                  <span style={{ fontSize: 12.5, flex: 1 }}>{item.label}</span>
                  <button
                    className="btn btn-sm btn-ghost"
                    style={{ height: 22, padding: "0 7px", fontSize: 11 }}
                    onClick={() => void pinStarter(item.key)}
                  >
                    Pin &rarr;
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}
      </section>

      {/* Right column: Pinned Dashboard dropzone */}
      <section style={{ display: "flex", flexDirection: "column", gap: 12, minWidth: 0 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <h3 className="serif" style={{ margin: 0, fontSize: 18 }}>
            Dashboard
          </h3>
          <span className="muted mono" style={{ fontSize: 11.5 }}>
            {pinned.length} pinned chart{pinned.length === 1 ? "" : "s"}
          </span>
          <div style={{ flex: 1 }} />
          <div style={{ display: "flex", gap: 14, fontSize: 12 }} className="mono">
            <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
              <span style={{ width: 10, height: 10, borderRadius: 2, background: "#c41230", display: "inline-block" }} />
              fail
            </span>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
              <span style={{ width: 10, height: 10, borderRadius: 2, background: "#137a45", display: "inline-block" }} />
              pass
            </span>
          </div>
        </div>

        <div
          className={`dashboard-dropzone ${dropActive ? "is-over" : ""}`}
          onDragOver={(e) => {
            e.preventDefault();
            if (!dropActive) setDropActive(true);
          }}
          onDragLeave={(e) => {
            if (e.currentTarget === e.target) setDropActive(false);
          }}
          onDrop={(e) => void handleDashboardDrop(e)}
        >
          {pinned.length === 0 ? (
            <div style={{ padding: "48px 20px", textAlign: "center" }}>
              <h4 className="serif" style={{ margin: "0 0 6px", fontSize: 16 }}>
                {dropActive ? "Drop chart to pin it here" : "Drag charts here to build your dashboard"}
              </h4>
              <p className="muted" style={{ margin: 0, fontSize: 13 }}>
                Ask the Agent on the left to generate a Mosaic chart, or drag a starter chart card
                into this area.
              </p>
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
              {dropActive && (
                <div className="callout" style={{ textAlign: "center", fontWeight: 500 }}>
                  Drop chart to pin to Dashboard
                </div>
              )}
              {pinned.map((ch) => (
                <div
                  key={ch.slug}
                  draggable
                  onDragStart={(e) => {
                    e.dataTransfer.setData(MIME_PINNED_SLUG, ch.slug);
                    e.dataTransfer.effectAllowed = "move";
                  }}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => handleCardReorderDrop(e, ch.slug)}
                  className="filter-box"
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 10 }}>
                    <span className="drag-handle" title="Drag to reorder">
                      ⋮⋮
                    </span>
                    <h4 className="serif" style={{ margin: 0, fontSize: 16 }}>
                      {ch.title}
                    </h4>
                    <div style={{ flex: 1 }} />
                    <button className="btn btn-sm btn-ghost" onClick={() => void handleUnpin(ch.slug)}>
                      Unpin
                    </button>
                  </div>
                  {ch.description && (
                    <p className="muted" style={{ margin: "0 0 10px", fontSize: 13 }}>
                      {ch.description}
                    </p>
                  )}
                  <div style={{ overflowX: "auto" }}>
                    <MosaicChart dataset={dataset} spec={ch.mosaic_spec} />
                  </div>
                  {ch.sql && (
                    <details style={{ marginTop: 10 }}>
                      <summary>Inspect SQL</summary>
                      <pre className="code-block" style={{ marginTop: 8 }}>
                        {ch.sql}
                      </pre>
                    </details>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
