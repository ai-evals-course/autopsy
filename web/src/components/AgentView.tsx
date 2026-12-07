import { useEffect, useState } from "react";
import { api } from "../api";
import { MosaicChart } from "./MosaicChart";

interface ChatMsg {
  id: string;
  role: "user" | "assistant";
  text: string;
}

export function AgentView({
  dataset,
  currentUrl,
  previewChart,
  onClearPreview,
  onChartPinned,
}: {
  dataset: string;
  currentUrl: string;
  previewChart: {
    title: string;
    description?: string;
    sql?: string;
    mosaic_spec: Record<string, unknown>;
  } | null;
  onClearPreview: () => void;
  onChartPinned: () => void;
}) {
  const [claudeAvailable, setClaudeAvailable] = useState<boolean | null>(null);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMsg[]>([]);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);

  useEffect(() => {
    void api.agentStatus().then((st) => setClaudeAvailable(st.claude_cli_available));
  }, []);

  const sendMessage = async () => {
    const text = input.trim();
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

  const handlePinPreview = async () => {
    if (!previewChart) return;
    await api.pinChart(dataset, previewChart);
    onClearPreview();
    onChartPinned();
  };

  if (claudeAvailable === false) {
    return (
      <div className="filter-box" style={{ maxWidth: 680, padding: "20px 22px" }}>
        <h3 className="serif" style={{ margin: "0 0 8px", fontSize: 18 }}>
          Connect local Claude Code
        </h3>
        <p className="muted" style={{ margin: "0 0 12px", fontSize: 13 }}>
          The Agent tab runs your local <code>claude</code> CLI with full conversation history (
          <code>--resume</code>) and the <code>quail-ea</code> MCP server. No local{" "}
          <code>claude</code> binary was found on this host.
        </p>
        <pre className="code-block" style={{ fontSize: 12 }}>{`# Run quail-ea locally (uses your existing Claude Code login & history):
uv run quail-ea demo

# Or drive this UI directly from Claude Code in your terminal:
QUAIL_EA_URL="${window.location.origin}" claude --plugin-dir /path/to/quail-ea`}</pre>
      </div>
    );
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14, maxWidth: 880 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
        <span className="muted" style={{ fontSize: 13 }}>
          Backed by your local <code>claude</code> CLI with full multi-turn history and{" "}
          <code>quail-ea</code> MCP tools.
        </span>
        <div style={{ flex: 1 }} />
        {sessionId && (
          <>
            <span className="mono soft" style={{ fontSize: 11.5 }}>
              claude --resume {sessionId.slice(0, 12)}
            </span>
            <button
              className="btn btn-sm btn-ghost"
              onClick={() => {
                setSessionId(null);
                setMessages([]);
              }}
            >
              New chat
            </button>
          </>
        )}
      </div>

      {previewChart && (
        <div className="filter-box" style={{ borderColor: "var(--crimson)" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 10 }}>
            <strong className="serif" style={{ fontSize: 16 }}>
              {previewChart.title}
            </strong>
            <div style={{ flex: 1 }} />
            <button className="btn btn-sm btn-primary" onClick={() => void handlePinPreview()}>
              Pin to Dashboard
            </button>
            <button className="btn btn-sm btn-ghost" onClick={onClearPreview}>
              Dismiss
            </button>
          </div>
          <MosaicChart dataset={dataset} spec={previewChart.mosaic_spec} />
        </div>
      )}

      {messages.length > 0 && (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {messages.map((m) => (
            <div
              key={m.id}
              style={{
                padding: "10px 14px",
                borderRadius: 6,
                background: m.role === "user" ? "var(--subtle)" : "var(--surface)",
                border: "1px solid var(--border)",
                borderLeft: m.role === "assistant" ? "3px solid var(--crimson)" : "1px solid var(--border)",
                whiteSpace: "pre-wrap",
              }}
            >
              <div className="mono soft" style={{ fontSize: 10.5, marginBottom: 4 }}>
                {m.role === "user" ? "YOU" : "CLAUDE CODE"}
              </div>
              <div style={{ fontSize: 13.5, lineHeight: 1.6 }}>{m.text}</div>
            </div>
          ))}
        </div>
      )}

      <div style={{ display: "flex", gap: 8 }}>
        <input
          type="text"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") void sendMessage();
          }}
          placeholder={`Ask Claude Code about ${dataset} (traces, divergence, charts, axial codes)…`}
          style={{ flex: 1 }}
        />
        <button className="btn btn-primary" disabled={sending || !input.trim()} onClick={() => void sendMessage()}>
          {sending ? "Thinking…" : "Send"}
        </button>
      </div>
    </div>
  );
}
