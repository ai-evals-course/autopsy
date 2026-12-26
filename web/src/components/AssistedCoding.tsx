import { useEffect, useState } from "react";
import { api, costPreview } from "../api";
import type { CodingRound, ReviewQueue } from "../types";

export function AssistedCoding({
  dataset,
  review,
  regroup,
  running,
  legacy,
  onPrimaryActiveChange,
}: {
  dataset: string;
  review: (queue: ReviewQueue) => void;
  regroup: (queue: ReviewQueue) => void;
  running: boolean;
  legacy: () => void;
  onPrimaryActiveChange?: (active: boolean) => void;
}) {
  const [round, setRound] = useState<CodingRound>();
  const [selected, select] = useState<string[]>([]);
  const [preview, setPreview] = useState<Awaited<ReturnType<typeof api.assisted>>>();
  const [showPrompt, setShowPrompt] = useState(false);
  const [showAllExamples, setShowAllExamples] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [expanded, expand] = useState(false);
  const [notes, setNotes] = useState<Record<string, string[]>>({});
  function show(result: CodingRound) {
    setRound(result);
    if (result.stage === "prepare") select(result.selected);
    setPreview(undefined);
    setShowPrompt(false);
  }
  useEffect(() => {
    let active = true;
    if (!running)
      void api
        .codingRound(dataset)
        .then(async (result) => {
          if (!active) return;
          show(result);
          if (result.stage === "regroup") {
            const { annotations } = await api.listAnnotations(dataset);
            const byTrace: Record<string, string[]> = {};
            for (const n of annotations) if (n.author !== "agent") (byTrace[n.trace_id] ??= []).push(n.note_text);
            if (active) setNotes(byTrace);
          }
        })
        .catch((e) => {
          if (active) setError(String(e));
        });
    return () => {
      active = false;
    };
  }, [dataset, running]);

  const ready = round?.stage === "prepare" && round.annotated >= 30 && round.categories > 0;
  const hasPrimaryAction =
    round?.stage === "review" ||
    round?.stage === "regroup" ||
    Boolean(expanded && ready && (!preview || preview.backend !== "unconfigured"));

  useEffect(() => {
    onPrimaryActiveChange?.(hasPrimaryAction);
  }, [hasPrimaryAction, onPrimaryActiveChange]);

  async function act(fn: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await fn();
    } catch (e) {
      setError(String(e));
      setPreview(undefined);
    } finally {
      setBusy(false);
    }
  }
  if (running) return <p role="status">Coding in progress. Review the next sample when the run finishes.</p>;
  if (!round) return <div role="status">{error || "Checking review progress…"}</div>;
  const disabled = busy || selected.length > 12 || !selected.length;
  return (
    <section className="filter-box category-editor assisted">
      {round.stage === "prepare" ? (
        <>
          <div className="actions">
            <strong>Assisted open coding</strong>
            <span className="muted meta-inline">
              <span>{round.annotated} traces with notes</span>
              <span>{round.remaining} remaining</span>
            </span>
            {!!round.remaining && (
              <>
                {ready ? (
                  <button className="btn btn-sm" onClick={() => expand(!expanded)}>
                    {expanded ? "Hide examples" : "Choose examples"}
                  </button>
                ) : (
                  <span
                    className="soft"
                    style={{ fontSize: 12 }}
                    title="Write notes on at least 30 traces and approve one axial code to teach Quail by example."
                  >
                    {Math.max(0, 30 - round.annotated)} more noted trace{30 - round.annotated === 1 ? "" : "s"} to unlock AI.MAP
                  </span>
                )}
                <button
                  disabled={busy}
                  className="btn btn-sm"
                  onClick={() =>
                    act(async () => {
                      const result = await api.codingRound(dataset, "/manual");
                      show(result);
                      if (result.stage !== "prepare") review(result.queue);
                    })
                  }
                >
                  Review {Math.min(30, round.remaining)} without AI
                </button>
              </>
            )}
            <button className="text-action" style={{ marginLeft: "auto" }} onClick={legacy}>
              Standard Quail run
            </button>
          </div>
          {expanded && ready && (
            <>
              <div
                className="muted"
                style={{ fontSize: 12.5 }}
                title={`Include a near miss marked Looks OK when available. Quail can propose new behaviors. The next ${Math.min(round.remaining, 30)} traces require your own notes before you see their AI drafts.`}
              >
                Select up to 12 examples ({selected.length} selected)
              </div>
              <div className="examples">
                {(showAllExamples ? round.options : round.options.slice(0, 8)).map((e) => (
                  <label key={e.id} className="meta-inline" style={{ padding: "6px 0" }}>
                    <input
                      type="checkbox"
                      disabled={busy || (!selected.includes(e.id) && selected.length >= 12)}
                      checked={selected.includes(e.id)}
                      onChange={(event) => {
                        select(event.target.checked ? [...selected, e.id] : selected.filter((id) => id !== e.id));
                        setPreview(undefined);
                        setShowPrompt(false);
                      }}
                    />
                    <b>{e.name}</b>
                    <a
                      className="mono"
                      style={{ fontSize: 12 }}
                      href={`?dataset=${dataset}&trace=${encodeURIComponent(e.trace_id)}&turn=${e.turn}`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {e.trace_id} T{e.turn} ↗
                    </a>
                    <span>{e.note}</span>
                  </label>
                ))}
              </div>
              {!showAllExamples && round.options.length > 8 && (
                <div>
                  <button
                    type="button"
                    className="text-action"
                    onClick={() => setShowAllExamples(true)}
                  >
                    Show more ({round.options.length - 8} more)
                  </button>
                </div>
              )}
              {!round.options.some((e) => e.label !== "no_issue" && selected.includes(e.id)) ? (
                <span className="muted">Include at least one note linked to an active axial code.</span>
              ) : (
                !preview && (
                  <div>
                    <button
                      className="btn btn-primary btn-sm"
                      disabled={disabled}
                      onClick={() =>
                        act(async () => {
                          setShowPrompt(false);
                          setPreview(await api.assisted(dataset, selected));
                        })
                      }
                    >
                      Preview AI.MAP ({selected.length} examples)
                    </button>
                  </div>
                )
              )}
              {preview && (
                <div className="assisted-estimate">
                  <div className="actions">
                    <span className="meta-row tabular">
                      <strong>
                        {preview.total_rows} traces, {preview.windows} windows
                      </strong>
                      <span className="mono muted" style={{ fontSize: 12 }}>
                        {preview.model}
                      </span>
                      <span className="mono soft" style={{ fontSize: 12 }}>
                        {preview.backend}
                      </span>
                    </span>
                  </div>
                  <div
                    className="tabular"
                    style={{ fontSize: 13, color: "var(--ink-strong)" }}
                    title={`${costPreview(preview)} Includes the prompt per window.`}
                  >
                    Rough input estimate: {preview.estimated_tokens.toLocaleString()} tokens (~$
                    {preview.estimated_usd.toFixed(5)} compute)
                  </div>
                  <div className="actions" style={{ marginTop: 2 }}>
                    {preview.backend === "unconfigured" ? (
                      <span className="muted" style={{ fontSize: 12.5 }}>
                        Connect Quail GPU to run, or review without AI.
                      </span>
                    ) : (
                      <button
                        className="btn btn-primary btn-sm"
                        disabled={disabled}
                        onClick={() =>
                          act(async () => {
                            if (
                              !confirm(
                                `Send the selected examples and ${preview.windows} windows to ${preview.backend}? Existing unreviewed AI drafts can change. ${costPreview(preview)}`,
                              )
                            )
                              return;
                            await api.assisted(dataset, selected, preview.preview_id);
                            show(await api.codingRound(dataset));
                          })
                        }
                      >
                        Run AI.MAP on {preview.total_rows} traces
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => setShowPrompt((v) => !v)}
                    >
                      {showPrompt ? "Hide prompt" : "Show prompt"}
                    </button>
                  </div>
                  {showPrompt && <pre>{preview.instruction}</pre>}
                </div>
              )}
            </>
          )}
        </>
      ) : round.stage === "review" ? (
        <div className="actions">
          <strong className="meta-inline">
            <span>Blind review</span>
            <span className="mono">
              {round.queue.hits.filter((h) => h.verdict).length}/{round.queue.hits.length}
            </span>
          </strong>
          <button
            className="btn btn-primary btn-sm"
            title="Write a note and record a decision for each trace before regrouping."
            onClick={() => review(round.queue)}
          >
            Resume review
          </button>
        </div>
      ) : (
        <>
          <div className="actions">
            <strong className="meta-inline">
              <span>{round.queue.hits.length} reviewed</span>
              <span>Revisit taxonomy</span>
            </strong>
            <button
              className="btn btn-primary btn-sm"
              onClick={() =>
                regroup({
                  ...round.queue,
                  hits: Object.entries(round.verdicts || {}).map(([trace_id, verdict]) => ({
                    trace_id,
                    verdict,
                    reason: "Reviewed",
                  })),
                })
              }
            >
              Regroup all notes
            </button>
            <button
              disabled={busy}
              className="btn btn-sm"
              onClick={() =>
                act(async () => {
                  if (confirm("Keep the current approved categories for the next round?"))
                    show(await api.codingRound(dataset, `/${round.run_id}/finish`));
                })
              }
            >
              Confirm taxonomy
            </button>
          </div>
          {Object.keys(round.predictions || {}).length > 0 && (
            <details>
              <summary>Compare your notes with the original AI drafts</summary>
              <div className="meta-row muted" style={{ margin: "6px 0", fontSize: 12.5 }}>
                <span>
                  {
                    round.queue.hits.filter(
                      (h) => h.verdict === "issue" && round.predictions?.[h.trace_id]?.state === "no_issue",
                    ).length
                  }{" "}
                  issues with no AI draft
                </span>
                <span>
                  {
                    round.queue.hits.filter(
                      (h) =>
                        h.verdict === "ok" &&
                        round.predictions?.[h.trace_id]?.state === "coded" &&
                        round.predictions[h.trace_id].raw_code !== "needs_review",
                    ).length
                  }{" "}
                  AI drafts on Looks OK traces
                </span>
              </div>
              <div className="examples">
                <table className="data">
                  <thead>
                    <tr>
                      <th>Trace</th>
                      <th>Your review</th>
                      <th>AI draft</th>
                    </tr>
                  </thead>
                  <tbody>
                    {round.queue.hits.map((h) => {
                      const prediction = round.predictions?.[h.trace_id];
                      return (
                        <tr key={h.trace_id}>
                          <td>
                            <a
                              className="mono"
                              href={`?dataset=${dataset}&trace=${encodeURIComponent(h.trace_id)}&turn=${prediction?.evidence_turn || 0}`}
                              target="_blank"
                              rel="noreferrer"
                            >
                              {h.trace_id} ↗
                            </a>
                          </td>
                          <td>
                            <div className="meta-inline">
                              <strong>{h.verdict}</strong>
                              <span>{notes[h.trace_id]?.join("; ")}</span>
                            </div>
                          </td>
                          <td>
                            <div className="meta-inline">
                              <strong className="mono">{prediction?.raw_code || "No AI issue"}</strong>
                              <span>{prediction?.explanation}</span>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </details>
          )}
        </>
      )}
      {error && <span role="alert">{error}</span>}
    </section>
  );
}
