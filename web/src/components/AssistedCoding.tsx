import { useEffect, useState } from "react";
import { api, costPreview } from "../api";
import type { CodingRound, ReviewQueue } from "../types";

export function AssistedCoding({
  dataset,
  review,
  regroup,
  running,
  legacy,
}: {
  dataset: string;
  review: (queue: ReviewQueue) => void;
  regroup: (queue: ReviewQueue) => void;
  running: boolean;
  legacy: () => void;
}) {
  const [round, setRound] = useState<CodingRound>();
  const [selected, select] = useState<string[]>([]);
  const [preview, setPreview] = useState<Awaited<ReturnType<typeof api.assisted>>>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [expanded, expand] = useState(false);
  const [notes, setNotes] = useState<Record<string, string[]>>({});
  function show(result: CodingRound) {
    setRound(result);
    if (result.stage === "prepare") select(result.selected);
    setPreview(undefined);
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
  const ready = round.stage === "prepare" && round.annotated >= 30 && round.categories > 0;
  const disabled = busy || selected.length > 12 || !selected.length;
  return (
    <section className="filter-box category-editor assisted">
      {round.stage === "prepare" ? (
        <>
          <div className="actions">
            <strong>Assisted open coding</strong>
            <span className="muted">
              {round.annotated} traces with notes · {round.remaining} remaining
            </span>
            {!!round.remaining && (
              <>
                {ready && (
                  <button className="btn btn-sm btn-primary" onClick={() => expand(!expanded)}>
                    {expanded ? "Hide examples" : "Choose examples"}
                  </button>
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
          {!ready && !!round.remaining && (
            <span className="muted">Write notes on 30 traces and approve a group to teach Quail by example.</span>
          )}
          {expanded && ready && (
            <>
              <span>
                Pick up to 12 examples. Include a near miss marked Looks OK. Quail can propose new behaviors. The
                next {Math.min(round.remaining, 30)} traces require your own notes before you see their drafts.
              </span>
              <div className="examples">
                {round.options.map((e) => (
                  <label key={e.id}>
                    <input
                      type="checkbox"
                      disabled={busy || (!selected.includes(e.id) && selected.length >= 12)}
                      checked={selected.includes(e.id)}
                      onChange={(event) => {
                        select(event.target.checked ? [...selected, e.id] : selected.filter((id) => id !== e.id));
                        setPreview(undefined);
                      }}
                    />
                    <b>{e.name}</b> ·{" "}
                    <a
                      href={`?dataset=${dataset}&trace=${encodeURIComponent(e.trace_id)}&turn=${e.turn}`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {e.trace_id} · T{e.turn} ↗
                    </a>{" "}
                    {e.note}
                  </label>
                ))}
              </div>
              {!round.options.some((e) => e.label !== "no_issue" && selected.includes(e.id)) ? (
                <span>Include a human note linked to an approved category.</span>
              ) : (
                !preview && (
                  <div>
                    <button
                      className="btn btn-primary btn-sm"
                      disabled={disabled}
                      onClick={() => act(async () => setPreview(await api.assisted(dataset, selected)))}
                    >
                      Preview AI.MAP · {selected.length} examples
                    </button>
                  </div>
                )
              )}
              {preview && (
                <>
                  <div className="actions">
                    <strong>
                      {preview.total_rows} traces · {preview.windows} windows
                    </strong>{" "}
                    {preview.model} · {preview.backend}
                  </div>
                  <pre>{preview.instruction}</pre>
                  <span className="muted">{costPreview(preview)} Includes the prompt per window.</span>
                  {preview.backend === "unconfigured" ? (
                    <span>Connect Quail to run, or review without AI.</span>
                  ) : (
                    <div>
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
                    </div>
                  )}
                </>
              )}
            </>
          )}
        </>
      ) : round.stage === "review" ? (
        <div className="actions">
          <strong>
            Blind review · {round.queue.hits.filter((h) => h.verdict).length}/{round.queue.hits.length}
          </strong>
          Write a note and record a decision for each trace before regrouping.
          <button className="btn btn-primary btn-sm" onClick={() => review(round.queue)}>
            Resume review
          </button>
        </div>
      ) : (
        <>
          <div className="actions">
            <strong>{round.queue.hits.length} reviewed · Revisit the taxonomy</strong>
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
              Regroup all human notes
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
              <p>
                {
                  round.queue.hits.filter(
                    (h) => h.verdict === "issue" && round.predictions?.[h.trace_id]?.state === "no_issue",
                  ).length
                }{" "}
                issues with no AI flag ·{" "}
                {
                  round.queue.hits.filter(
                    (h) =>
                      h.verdict === "ok" &&
                      round.predictions?.[h.trace_id]?.state === "coded" &&
                      round.predictions[h.trace_id].raw_code !== "needs_review",
                  ).length
                }{" "}
                AI flags on Looks OK traces. Check the evidence. Two reviewers can flag different behaviors in one
                trace.
              </p>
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
                              href={`?dataset=${dataset}&trace=${encodeURIComponent(h.trace_id)}&turn=${prediction?.evidence_turn || 0}`}
                              target="_blank"
                              rel="noreferrer"
                            >
                              {h.trace_id} ↗
                            </a>
                          </td>
                          <td>
                            <strong>{h.verdict}</strong> · {notes[h.trace_id]?.join(" · ")}
                          </td>
                          <td>
                            <strong>{prediction?.raw_code || "No issue flagged"}</strong> ·{" "}
                            {prediction?.explanation}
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
