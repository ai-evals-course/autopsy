import { useState } from "react";
import type { TurnItem } from "../types";
import { MarkdownView } from "./MarkdownView";

interface DiffLine {
  type: "added" | "removed" | "unchanged";
  lineNumber?: number;
  content: string;
}

function tryParseDiff(argsJson: string): { path?: string; diff?: DiffLine[] } {
  try {
    const parsed = JSON.parse(argsJson || "{}");
    if (parsed && Array.isArray(parsed.diff)) {
      return { path: parsed.path, diff: parsed.diff };
    }
  } catch {
    // ignore
  }
  return {};
}

export function TurnBlock({
  turn,
  highlighted,
  compareRole,
  showInlineEvidenceTag = true,
}: {
  turn: TurnItem;
  highlighted?: boolean;
  compareRole?: "shared" | "divergence-start" | "diverged";
  showInlineEvidenceTag?: boolean;
}) {
  const [showRaw, setShowRaw] = useState(false);
  const hasProse = turn.spans.some((sp) => sp.kind !== "thinking" && sp.kind !== "tool_call" && sp.kind !== "tool_result");
  const cls = [
    "turn-block",
    compareRole === "divergence-start"
      ? "divergence-start"
      : showInlineEvidenceTag && turn.is_evidence
        ? "evidence"
        : highlighted
          ? "highlighted"
          : "",
    compareRole === "shared" ? "shared" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <article className={cls} id={`turn-${turn.turn}`}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 6 }}>
        {compareRole === "divergence-start" && (
          <span className="chip active chip-static">DIVERGENCE STARTS HERE</span>
        )}
        {compareRole === "shared" && <span className="chip chip-static">shared turn</span>}
        <span className="mono" style={{ fontSize: 11.5, fontWeight: 600, color: "var(--ink-em)" }}>
          Turn {turn.turn} · {turn.role}
        </span>
        {showInlineEvidenceTag && turn.is_evidence && turn.evidence_label && (
          <span className="chip chip-plum chip-static">{turn.evidence_label}</span>
        )}
        {hasProse && (
          <button
            className="btn-ghost mono"
            style={{ marginLeft: "auto", border: 0, padding: "1px 4px", fontSize: 10.5, color: "var(--ink-soft)", cursor: "pointer" }}
            onClick={() => setShowRaw((r) => !r)}
          >
            {showRaw ? "Rendered" : "Raw"}
          </button>
        )}
      </div>

      {turn.spans.map((sp) => {
        if (sp.kind === "thinking") {
          return (
            <details key={sp.span_id}>
              <summary>Thinking ({sp.content.length} chars)</summary>
              <div style={{ marginTop: 6, whiteSpace: "pre-wrap", color: "var(--ink-muted)" }}>
                {sp.content}
              </div>
            </details>
          );
        }

        if (sp.kind === "tool_call") {
          const { path, diff } = tryParseDiff(sp.args_json);
          return (
            <div className="tool-box" key={sp.span_id}>
              <div className={`tool-head ${sp.is_error ? "err" : ""}`}>
                <span>
                  {sp.name || "tool"} · {path || sp.content}
                </span>
                {diff && (
                  <span>
                    +{diff.filter((d) => d.type === "added").length} / -
                    {diff.filter((d) => d.type === "removed").length}
                  </span>
                )}
              </div>
              {diff ? (
                <pre className="tool-body">
                  {diff.map((line, i) => (
                    <span key={i} className={`diff-line ${line.type}`}>
                      {line.lineNumber !== undefined ? String(line.lineNumber).padStart(4, " ") + " " : ""}
                      {line.type === "added" ? "+" : line.type === "removed" ? "-" : " "}
                      {line.content}
                    </span>
                  ))}
                </pre>
              ) : (
                sp.args_json && sp.args_json !== "{}" && <pre className="tool-body">{sp.args_json}</pre>
              )}
            </div>
          );
        }

        if (sp.kind === "tool_result") {
          return (
            <div className="tool-box" key={sp.span_id}>
              <div className={`tool-head ${sp.is_error ? "err" : ""}`}>
                <span>result · {sp.name || "tool"}</span>
                <span>{sp.is_error ? `exit ${sp.exit_code || 1}` : "ok"}</span>
              </div>
              <pre className="tool-body">{sp.content}</pre>
            </div>
          );
        }

        if (showRaw) {
          return (
            <div key={sp.span_id} style={{ whiteSpace: "pre-wrap", marginTop: 4, lineHeight: 1.65 }}>
              {sp.content}
            </div>
          );
        }

        return (
          <div key={sp.span_id} style={{ marginTop: 4 }}>
            <MarkdownView text={sp.content} />
          </div>
        );
      })}
    </article>
  );
}
