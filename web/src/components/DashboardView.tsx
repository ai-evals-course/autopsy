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

interface ChatMsg {
  id: string;
  role: "user" | "assistant";
  text: string;
  tools?: string[];
  streaming?: boolean;
}

const MIME_DRAFT_CHART = "application/x-autopsy-draft-chart";
const MIME_SAVED_SLUG = "application/x-autopsy-saved-slug";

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
  const [savedCharts, setSavedCharts] = useState<PinnedChart[]>([]);
  const [defaultCharts, setDefaultCharts] = useState<Record<string, ChartSpec>>({});
  const [dropActive, setDropActive] = useState(false);

  // Local Claude Code streaming chat state
  const [claudeAvailable, setClaudeAvailable] = useState<boolean | null>(null);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMsg[]>([]);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);

  const abortRef = useRef<AbortController | null>(null);
  const feedEndRef = useRef<HTMLDivElement | null>(null);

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
  }, [messages, draftCharts.length]);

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
          let ev: { type?: string; text?: string; name?: string; session_id?: string; error?: string };
          try {
            ev = JSON.parse(trimmed);
          } catch {
            continue;
          }
          if (ev.type === "session" && ev.session_id) {
            setSessionId(ev.session_id);
          } else if (ev.type === "tool" && ev.name) {
            const tname = ev.name;
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantId
                  ? { ...m, tools: m.tools?.includes(tname) ? m.tools : [...(m.tools ?? []), tname] }
                  : m,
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
                  ? { ...m, streaming: false, text: m.text ? `${m.text}\n\nError: ${errMsg}` : `Error: ${errMsg}` }
                  : m,
              ),
            );
          } else if (ev.type === "done") {
            if (ev.session_id) setSessionId(ev.session_id);
            setMessages((prev) =>
              prev.map((m) => (m.id === assistantId ? { ...m, streaming: false } : m)),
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
                    padding: "10px 12px",
                    borderRadius: 6,
                    background: m.role === "user" ? "var(--subtle)" : "var(--surface)",
                    border: "1px solid var(--border)",
                    borderLeft:
                      m.role === "assistant" ? "3px solid var(--crimson)" : "1px solid var(--border)",
                  }}
                >
                  <div
                    className="mono soft"
                    style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 10.5, marginBottom: 4 }}
                  >
                    <span>{m.role === "user" ? "YOU" : "CLAUDE CODE"}</span>
                    {m.streaming && (
                      <span style={{ color: "var(--crimson)" }}>
                        {m.text ? "streaming…" : m.tools?.length ? "running tools…" : "thinking…"}
                      </span>
                    )}
                  </div>
                  {m.tools && m.tools.length > 0 && (
                    <div className="chip-row" style={{ marginBottom: 6 }}>
                      {m.tools.map((t) => (
                        <span key={t} className="chip chip-static mono" style={{ fontSize: 10.5 }}>
                          {t}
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
