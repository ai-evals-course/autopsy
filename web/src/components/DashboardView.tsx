import { useEffect, useRef, useState } from "react";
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

export interface SqlProgressEvent {
  query_id: string;
  status: "running" | "streaming" | "done" | "error";
  sql: string;
  rows_done: number;
  total_rows: number;
  elapsed_s: number;
  model?: string;
  error?: string;
  sample_rows?: Array<Record<string, unknown>>;
}

interface ChatMsg {
  id: string;
  role: "user" | "assistant";
  text: string;
  tools?: string[];
  status?: string;
  streaming?: boolean;
}

const MIME_DRAFT_CHART = "application/x-autopsy-draft-chart";
const MIME_SAVED_SLUG = "application/x-autopsy-saved-slug";

export function DashboardView({
  dataset,
  currentUrl,
  draftCharts,
  onDismissDraft,
  sqlProgress,
  onDismissSqlProgress,
}: {
  dataset: string;
  currentUrl: string;
  draftCharts: DraftChart[];
  onDismissDraft: (id: string) => void;
  sqlProgress?: SqlProgressEvent | null;
  onDismissSqlProgress?: () => void;
}) {
  const [savedCharts, setSavedCharts] = useState<PinnedChart[]>([]);
  const [defaultCharts, setDefaultCharts] = useState<Record<string, ChartSpec>>({});
  const [dropActive, setDropActive] = useState(false);

  // Local Claude Code streaming chat state
  const [claudeAvailable, setClaudeAvailable] = useState<boolean | null>(null);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMsg[]>([]);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [liveElapsed, setLiveElapsed] = useState(0);

  const abortRef = useRef<AbortController | null>(null);
  const feedEndRef = useRef<HTMLDivElement | null>(null);
  const sqlStartRef = useRef<{ qid: string; startedAt: number } | null>(null);

  useEffect(() => {
    if (!sqlProgress || (sqlProgress.status !== "running" && sqlProgress.status !== "streaming")) {
      sqlStartRef.current = null;
      return;
    }
    if (!sqlStartRef.current || sqlStartRef.current.qid !== sqlProgress.query_id) {
      sqlStartRef.current = {
        qid: sqlProgress.query_id,
        startedAt: Date.now() - Math.round((sqlProgress.elapsed_s || 0) * 1000),
      };
    }
    const tick = () => {
      if (!sqlStartRef.current) return;
      setLiveElapsed(Math.max(0, (Date.now() - sqlStartRef.current.startedAt) / 1000));
    };
    tick();
    const id = window.setInterval(tick, 250);
    return () => window.clearInterval(id);
  }, [sqlProgress?.query_id, sqlProgress?.status]);

  const load = async () => {
    const [p, c] = await Promise.all([api.listPinnedCharts(dataset), api.getCharts(dataset)]);
    setSavedCharts(p.pinned_charts);
    setDefaultCharts(c.charts);
  };

  useEffect(() => {
    void load();
  }, [dataset]);

  useEffect(() => {
    void api.agentStatus().then((st) => setClaudeAvailable(st.claude_cli_available)).catch(() => {});
  }, []);

  useEffect(() => {
    feedEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages, draftCharts.length, sqlProgress?.rows_done, sqlProgress?.status]);

  const stopGeneration = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    setSending(false);
    setMessages((prev) =>
      prev.map((m) => (m.streaming ? { ...m, streaming: false, text: m.text || "(stopped)" } : m)),
    );
  };

  const sendMessage = async (overrideText?: string) => {
    const text = (overrideText ?? input).trim();
    if (!text || sending) return;
    setInput("");
    setSending(true);

    const userMsg: ChatMsg = { id: `u_${Date.now()}`, role: "user", text };
    const assistantId = `a_${Date.now() + 1}`;
    setMessages((prev) => [
      ...prev,
      userMsg,
      { id: assistantId, role: "assistant", text: "", tools: [], streaming: true },
    ]);

    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const resp = await fetch(`/api/v1/datasets/${dataset}/agent/chat/stream`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: text, session_id: sessionId, panel_path: currentUrl }),
        signal: controller.signal,
      });
      if (!resp.ok || !resp.body) {
        const errTxt = await resp.text();
        throw new Error(`${resp.status}: ${errTxt}`);
      }

      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";

        for (const raw of lines) {
          const trimmed = raw.trim();
          if (!trimmed) continue;
          let ev: {
            type?: string;
            text?: string;
            name?: string;
            status?: string;
            session_id?: string;
            error?: string;
          };
          try {
            ev = JSON.parse(trimmed);
          } catch {
            continue;
          }
          if (ev.type === "session" && ev.session_id) {
            setSessionId(ev.session_id);
          } else if (ev.type === "status" && ev.status) {
            const st = ev.status;
            setMessages((prev) =>
              prev.map((m) => (m.id === assistantId ? { ...m, status: st } : m)),
            );
          } else if (ev.type === "tool" && ev.name) {
            const tname = ev.name;
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantId ? { ...m, tools: [...(m.tools ?? []), tname] } : m,
              ),
            );
          } else if (ev.type === "delta" && ev.text) {
            const chunk = ev.text;
            setMessages((prev) =>
              prev.map((m) => (m.id === assistantId ? { ...m, text: m.text + chunk } : m)),
            );
          } else if (ev.type === "error") {
            const errMsg = ev.error || "Agent error";
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantId
                  ? {
                      ...m,
                      streaming: false,
                      status: undefined,
                      text: m.text ? `${m.text}\n\nError: ${errMsg}` : `Error: ${errMsg}`,
                    }
                  : m,
              ),
            );
          } else if (ev.type === "done") {
            if (ev.session_id) setSessionId(ev.session_id);
            setMessages((prev) =>
              prev.map((m) => (m.id === assistantId ? { ...m, streaming: false, status: undefined } : m)),
            );
          }
        }
      }
      setMessages((prev) =>
        prev.map((m) => (m.id === assistantId ? { ...m, streaming: false } : m)),
      );
    } catch (err) {
      if ((err as Error).name !== "AbortError") {
        setMessages((prev) =>
          prev.map((m) =>
            m.id === assistantId
              ? {
                  ...m,
                  streaming: false,
                  text: `Error: ${err instanceof Error ? err.message : String(err)}`,
                }
              : m,
          ),
        );
      }
    } finally {
      abortRef.current = null;
      setSending(false);
    }
  };

  const addDraftToDashboard = async (draft: DraftChart) => {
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

  const addDefaultBreakdown = async () => {
    const ch = defaultCharts["model-breakdown"];
    if (!ch?.mosaic_spec) return;
    await api.pinChart(dataset, {
      slug: "model-breakdown",
      title: ch.title,
      sql: ch.sql,
      mosaic_spec: ch.mosaic_spec,
    });
    await load();
  };

  const removeChart = async (slug: string) => {
    await api.unpinChart(dataset, slug);
    await load();
  };

  const handleDashboardDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    setDropActive(false);

    const draftRaw = e.dataTransfer.getData(MIME_DRAFT_CHART);
    if (!draftRaw) return;
    try {
      const parsed = JSON.parse(draftRaw) as { id: string };
      const draft = draftCharts.find((d) => d.id === parsed.id);
      if (draft) {
        await addDraftToDashboard(draft);
      }
    } catch {
      // ignore malformed payload
    }
  };

  const handleCardReorderDrop = (e: React.DragEvent, targetSlug: string) => {
    const draggedSlug = e.dataTransfer.getData(MIME_SAVED_SLUG);
    if (!draggedSlug || draggedSlug === targetSlug) return;
    e.preventDefault();
    e.stopPropagation();
    setSavedCharts((prev) => {
      const fromIdx = prev.findIndex((c) => c.slug === draggedSlug);
      const toIdx = prev.findIndex((c) => c.slug === targetSlug);
      if (fromIdx < 0 || toIdx < 0) return prev;
      const next = [...prev];
      const [moved] = next.splice(fromIdx, 1);
      next.splice(toIdx, 0, moved);
      return next;
    });
  };

  return (
    <div className="dashboard-split">
      {/* Left column: Full-height streaming Claude Code chat */}
      <section className="chat-pane">
        <div className="chat-header">
          <h3 className="serif" style={{ margin: 0, fontSize: 16 }}>
            Agent
          </h3>
          <span className="soft mono" style={{ fontSize: 11 }}>
            Claude Code
          </span>
          <div style={{ flex: 1 }} />
          {sessionId && (
            <button
              className="btn btn-sm btn-ghost"
              onClick={() => {
                stopGeneration();
                setSessionId(null);
                setMessages([]);
              }}
            >
              New chat
            </button>
          )}
        </div>

        {claudeAvailable === false ? (
          <div className="chat-feed">
            <p className="muted" style={{ margin: 0, fontSize: 13 }}>
              No local <code>claude</code> CLI was found on this machine. Run Claude Code in a
              terminal with the plugin directory to generate Mosaic charts into this view:
            </p>
            <pre className="code-block" style={{ fontSize: 11.5 }}>
              {`AUTOPSY_URL="${window.location.origin}" claude --plugin-dir /path/to/autopsy`}
            </pre>
          </div>
        ) : (
          <>
            <div className="chat-feed">
              {messages.length === 0 && draftCharts.length === 0 && (
                <div style={{ display: "flex", flexDirection: "column", gap: 10, padding: "12px 2px" }}>
                  <p className="muted" style={{ margin: 0, fontSize: 13 }}>
                    Ask Claude about <code>{dataset}</code> — inspect traces, run SQL, or generate
                    Mosaic charts and drag them onto the dashboard on the right.
                  </p>
                  <div className="chip-row">
                    {[
                      "Summarize failure rates by model",
                      "Chart turn count distribution for failed runs",
                      "Which tasks fail across all models?",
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

              {messages.map((m) => (
                <div
                  key={m.id}
                  style={{
                    padding: "10px 14px",
                    borderRadius: 6,
                    background: m.role === "user" ? "var(--subtle)" : "var(--surface)",
                    border: "1px solid var(--border)",
                  }}
                >
                  <div
                    className="mono soft"
                    style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 10.5, marginBottom: 4 }}
                  >
                    <span>{m.role === "user" ? "YOU" : "CLAUDE CODE"}</span>
                    {m.streaming && (
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 6, color: "var(--ink-muted)" }}>
                        <span className="pulse-dot" style={{ background: "var(--crimson)" }} />
                        {m.status || (m.text ? "streaming…" : m.tools?.length ? "running tools…" : "thinking…")}
                      </span>
                    )}
                  </div>
                  {m.tools && m.tools.length > 0 && (
                    <div className="chip-row" style={{ marginBottom: 6 }}>
                      {Array.from(
                        m.tools.reduce((acc, name) => acc.set(name, (acc.get(name) ?? 0) + 1), new Map<string, number>()),
                      ).map(([t, count]) => (
                        <span key={t} className="chip chip-static mono" style={{ fontSize: 10.5 }}>
                          {count > 1 ? `${t} ×${count}` : t}
                        </span>
                      ))}
                    </div>
                  )}
                  {m.role === "assistant" ? (
                    m.text ? (
                      <MarkdownView text={m.text} />
                    ) : m.streaming ? (
                      <span className="muted" style={{ fontSize: 12.5 }}>
                        Working…
                      </span>
                    ) : null
                  ) : (
                    <div style={{ fontSize: 13, lineHeight: 1.55, whiteSpace: "pre-wrap" }}>{m.text}</div>
                  )}
                </div>
              ))}

              {/* Live Quail GPU AI-SQL progress + streaming row preview */}
              {sqlProgress && (
                <div
                  className="filter-box"
                  style={{
                    background: "var(--subtle)",
                    borderColor:
                      sqlProgress.status === "error"
                        ? "var(--crimson)"
                        : sqlProgress.status === "done"
                          ? "var(--border)"
                          : "var(--border-strong)",
                    padding: "10px 12px",
                  }}
                >
                  <div
                    className="mono"
                    style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 11, marginBottom: 6 }}
                  >
                    {(sqlProgress.status === "running" || sqlProgress.status === "streaming") && (
                      <span className="pulse-dot" style={{ background: "#137a45" }} />
                    )}
                    <strong style={{ fontSize: 11.5 }}>
                      {sqlProgress.status === "running"
                        ? "Quail GPU · running query…"
                        : sqlProgress.status === "streaming"
                          ? "Quail GPU · streaming rows…"
                          : sqlProgress.status === "error"
                            ? "Quail GPU · query error"
                            : "Quail GPU · completed"}
                    </strong>
                    <span className="soft">
                      {sqlProgress.rows_done} / {sqlProgress.total_rows || "?"} rows ·{" "}
                      {(sqlProgress.status === "running" || sqlProgress.status === "streaming"
                        ? liveElapsed
                        : sqlProgress.elapsed_s
                      ).toFixed(1)}
                      s{sqlProgress.model ? ` · ${sqlProgress.model}` : ""}
                    </span>
                    <div style={{ flex: 1 }} />
                    {sqlProgress.status !== "running" && sqlProgress.status !== "streaming" && onDismissSqlProgress && (
                      <button
                        className="btn btn-sm btn-ghost"
                        style={{ height: 20, padding: "0 6px", fontSize: 10.5 }}
                        onClick={onDismissSqlProgress}
                      >
                        Dismiss
                      </button>
                    )}
                  </div>
                  <div
                    style={{
                      height: 4,
                      borderRadius: 2,
                      background: "var(--border)",
                      overflow: "hidden",
                      marginBottom: sqlProgress.sample_rows && sqlProgress.sample_rows.length > 0 ? 8 : 0,
                    }}
                  >
                    {sqlProgress.status === "running" && sqlProgress.rows_done === 0 ? (
                      <div
                        className="progress-indeterminate"
                        style={{ background: "#137a45" }}
                      />
                    ) : (
                      <div
                        style={{
                          height: "100%",
                          width: `${
                            sqlProgress.status === "done"
                              ? 100
                              : sqlProgress.total_rows > 0
                                ? Math.min(100, Math.round((100 * sqlProgress.rows_done) / sqlProgress.total_rows))
                                : 15
                          }%`,
                          background: sqlProgress.status === "error" ? "var(--crimson)" : "#137a45",
                          transition: "width 180ms ease-out",
                        }}
                      />
                    )}
                  </div>
                  {sqlProgress.error && (
                    <div className="mono" style={{ fontSize: 11, color: "var(--crimson)", marginTop: 6 }}>
                      {sqlProgress.error}
                    </div>
                  )}
                  {sqlProgress.sample_rows && sqlProgress.sample_rows.length > 0 && (
                    <div style={{ overflowX: "auto", maxHeight: 150, overflowY: "auto" }}>
                      <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 11 }}>
                        <thead>
                          <tr>
                            {Object.keys(sqlProgress.sample_rows[0])
                              .slice(0, 6)
                              .map((col) => (
                                <th
                                  key={col}
                                  className="mono soft"
                                  style={{
                                    textAlign: "left",
                                    padding: "3px 6px",
                                    borderBottom: "1px solid var(--border)",
                                    fontWeight: 500,
                                  }}
                                >
                                  {col}
                                </th>
                              ))}
                          </tr>
                        </thead>
                        <tbody>
                          {sqlProgress.sample_rows.map((row, rIdx) => (
                            <tr key={rIdx}>
                              {Object.keys(sqlProgress.sample_rows![0])
                                .slice(0, 6)
                                .map((col) => {
                                  const raw = row[col];
                                  const txt =
                                    typeof raw === "boolean"
                                      ? raw
                                        ? "true"
                                        : "false"
                                      : raw === null || raw === undefined
                                        ? "—"
                                        : String(raw);
                                  return (
                                    <td
                                      key={col}
                                      className="mono"
                                      style={{
                                        padding: "3px 6px",
                                        borderBottom: "1px solid var(--border)",
                                        maxWidth: 160,
                                        overflow: "hidden",
                                        textOverflow: "ellipsis",
                                        whiteSpace: "nowrap",
                                      }}
                                      title={txt}
                                    >
                                      {txt}
                                    </td>
                                  );
                                })}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              )}

              {/* Draggable charts generated by Claude during the chat */}
              {draftCharts.map((draft) => (
                <div
                  key={draft.id}
                  draggable
                  onDragStart={(e) => {
                    e.dataTransfer.setData(MIME_DRAFT_CHART, JSON.stringify({ id: draft.id }));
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
                    <button
                      className="btn btn-sm btn-primary"
                      onClick={() => void addDraftToDashboard(draft)}
                    >
                      Add to dashboard &rarr;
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

              <div ref={feedEndRef} />
            </div>

            <div className="chat-composer">
              <input
                type="text"
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) void sendMessage();
                }}
                placeholder={`Ask Claude about ${dataset}…`}
                style={{ flex: 1, minWidth: 0 }}
              />
              {sending ? (
                <button className="btn btn-sm" onClick={stopGeneration}>
                  Stop
                </button>
              ) : (
                <button
                  className="btn btn-sm btn-primary"
                  disabled={!input.trim()}
                  onClick={() => void sendMessage()}
                >
                  Send
                </button>
              )}
            </div>
          </>
        )}
      </section>

      {/* Right column: Dashboard (saved Mosaic charts, drop target for chat charts) */}
      <section style={{ display: "flex", flexDirection: "column", gap: 12, minWidth: 0 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <h3 className="serif" style={{ margin: 0, fontSize: 18 }}>
            Dashboard
          </h3>
          <span className="muted mono" style={{ fontSize: 11.5 }}>
            {savedCharts.length} chart{savedCharts.length === 1 ? "" : "s"}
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
          {savedCharts.length === 0 ? (
            <div style={{ padding: "56px 24px", textAlign: "center" }}>
              <h4 className="serif" style={{ margin: "0 0 6px", fontSize: 16 }}>
                {dropActive ? "Drop chart to add to Dashboard" : "Your dashboard is empty"}
              </h4>
              <p className="muted" style={{ margin: "0 0 16px", fontSize: 13 }}>
                Ask the Agent on the left to generate a Mosaic chart, then drag it here to keep it.
              </p>
              {defaultCharts["model-breakdown"]?.mosaic_spec && (
                <button className="btn btn-sm" onClick={() => void addDefaultBreakdown()}>
                  + Add default breakdown
                </button>
              )}
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
              {dropActive && (
                <div className="callout" style={{ textAlign: "center", fontWeight: 500 }}>
                  Drop chart to add to Dashboard
                </div>
              )}
              {savedCharts.map((ch) => (
                <div
                  key={ch.slug}
                  draggable
                  onDragStart={(e) => {
                    e.dataTransfer.setData(MIME_SAVED_SLUG, ch.slug);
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
                    <button className="btn btn-sm btn-ghost" onClick={() => void removeChart(ch.slug)}>
                      Remove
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
