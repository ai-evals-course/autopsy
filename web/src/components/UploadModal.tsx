import { useRef, useState } from "react";
import { api } from "../api";

export function UploadModal({
  currentDataset,
  onClose,
  onImported,
}: {
  currentDataset: string;
  onClose: () => void;
  onImported: (datasetSlug: string) => void;
}) {
  const [targetDataset, setTargetDataset] = useState(currentDataset);
  const [scrubSecrets, setScrubSecrets] = useState(true);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const folderRef = useRef<HTMLInputElement>(null);

  const handleFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    const slug = targetDataset.trim().replace(/[^a-zA-Z0-9_-]/g, "-") || "my-traces";
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      const files = Array.from(fileList).filter((f) =>
        /\.(jsonl|json|txt|zip)$/i.test(f.name),
      );
      if (files.length === 0) {
        setError("No .jsonl, .json, .txt, or .zip trace files found in selection.");
        return;
      }
      const res = await api.importFiles(slug, files, scrubSecrets);
      setResult(
        `Imported ${res.imported_traces} traces (${res.imported_spans} spans)` +
          (res.skipped_duplicates ? `, skipped ${res.skipped_duplicates} duplicates` : "") +
          (res.formats?.length ? ` · formats: ${res.formats.join(", ")}` : ""),
      );
      onImported(slug);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      style={{
        position: "fixed",
        inset: 0,
        background: "rgba(20, 20, 20, 0.42)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 20,
        zIndex: 100,
      }}
      onClick={onClose}
    >
      <div
        style={{
          width: "100%",
          maxWidth: 600,
          background: "var(--surface)",
          border: "1px solid var(--border-strong)",
          borderRadius: 8,
          padding: "20px 22px",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 12 }}>
          <h2 className="serif" style={{ margin: 0, fontSize: 20 }}>
            Upload local agent traces
          </h2>
          <button className="btn btn-sm btn-ghost" onClick={onClose}>
            Close
          </button>
        </div>

        <p className="muted" style={{ margin: "0 0 14px", fontSize: 13 }}>
          Auto-detects <strong>Claude Code</strong>, <strong>Codex CLI</strong>, <strong>Cursor</strong>,{" "}
          <strong>Antigravity</strong>, <strong>OpenClaw / WildClawBench</strong>, <strong>OTLP JSON</strong>,{" "}
          <strong>Langfuse</strong>, <strong>Braintrust</strong>, generic JSONL and <strong>voice sessions</strong>. Accepts multiple files,
          whole folders, or <code>.zip</code> archives. For voice, zip the JSON with the separate
          caller and model recordings. Secret scrubbing only applies to text.
        </p>

        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 10,
            padding: "9px 12px",
            marginBottom: 14,
            border: "1px solid var(--border)",
            borderRadius: 6,
            background: "var(--subtle)",
            flexWrap: "wrap",
          }}
        >
          <div style={{ fontSize: 12.5 }}>
            <strong>Public benchmark:</strong>{" "}
            <span className="muted">internlm/WildClawBench-Trajectories (3 models × 20 tasks)</span>
          </div>
          <button
            className="btn btn-sm"
            disabled={busy}
            onClick={async () => {
              const slug = targetDataset.trim().replace(/[^a-zA-Z0-9_-]/g, "-") || "wildclawbench";
              setBusy(true);
              setError(null);
              setResult(null);
              try {
                const res = await api.importWildClaw(slug);
                setResult(
                  `Imported ${res.imported_traces} WildClawBench trajectories (${res.imported_spans} spans) across ${res.runs.length} models.`,
                );
                onImported(slug);
              } catch (err) {
                setError(err instanceof Error ? err.message : String(err));
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy ? "Downloading…" : "Load WildClawBench"}
          </button>
        </div>

        <div style={{ display: "flex", gap: 10, alignItems: "center", marginBottom: 12, flexWrap: "wrap" }}>
          <label className="mono muted" style={{ fontSize: 12 }}>
            Dataset:
          </label>
          <input
            type="text"
            value={targetDataset}
            onChange={(e) => setTargetDataset(e.target.value)}
            placeholder="e.g. my-claude-sessions"
            style={{ flex: 1, minWidth: 180 }}
          />
          <label style={{ fontSize: 12.5, display: "inline-flex", alignItems: "center", gap: 5 }}>
            <input
              type="checkbox"
              checked={scrubSecrets}
              onChange={(e) => setScrubSecrets(e.target.checked)}
            />
            Redact API keys / tokens
          </label>
        </div>

        <div
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            void handleFiles(e.dataTransfer.files);
          }}
          style={{
            border: "1.5px dashed var(--border-strong)",
            borderRadius: 6,
            padding: "22px 16px",
            textAlign: "center",
            background: "var(--muted-surface)",
            marginBottom: 14,
          }}
        >
          <div style={{ marginBottom: 10, fontWeight: 500, color: "var(--ink-em)" }}>
            {busy ? "Importing and indexing in LanceDB…" : "Drop .jsonl / .json / .txt / .zip files here"}
          </div>
          <div style={{ display: "flex", gap: 8, justifyContent: "center", flexWrap: "wrap" }}>
            <input
              ref={fileRef}
              type="file"
              multiple
              accept=".jsonl,.json,.txt,.zip"
              style={{ display: "none" }}
              onChange={(e) => void handleFiles(e.target.files)}
            />
            <input
              ref={folderRef}
              type="file"
              multiple
              webkitdirectory=""
              style={{ display: "none" }}
              onChange={(e) => void handleFiles(e.target.files)}
            />
            <button className="btn btn-primary" disabled={busy} onClick={() => fileRef.current?.click()}>
              Choose files / .zip
            </button>
            <button className="btn" disabled={busy} onClick={() => folderRef.current?.click()}>
              Choose folder
            </button>
          </div>
        </div>

        {result && <div className="callout success" style={{ marginBottom: 12 }}>{result}</div>}
        {error && <div className="callout" style={{ marginBottom: 12 }}>{error}</div>}

        <details>
          <summary>Where local coding agents store traces (or push from terminal)</summary>
          <pre className="code-block" style={{ marginTop: 8, fontSize: 11.5 }}>{`Claude Code : ~/.claude/projects/<project>/*.jsonl
Codex CLI   : ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl
Cursor      : ~/.cursor/projects/<project>/agent-transcripts/
Antigravity : ~/.gemini/antigravity/

# Tip: press Cmd+Shift+. in macOS Finder to show hidden dot-folders, or push from terminal:
curl -F "files=@$HOME/.claude/projects/my-proj/session.jsonl" \\
  "${window.location.origin}/api/v1/datasets/${targetDataset || "my-traces"}/import"`}</pre>
        </details>
      </div>
    </div>
  );
}
