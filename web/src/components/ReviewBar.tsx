import { useState } from "react";
import { api } from "../api";
import type { ReviewQueue } from "../types";

export function ReviewBar({
  dataset,
  queue,
  index,
  blind,
  update,
  next,
  finish,
  group,
}: {
  dataset: string;
  queue: ReviewQueue;
  index: number;
  blind: boolean;
  update: (queue: ReviewQueue) => void;
  next: () => void;
  finish: () => void;
  group: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const independent = queue.mode === "round";
  const hit = queue.hits[index];
  const choices =
    queue.scope === "review"
      ? [
          ["issue", "Issue"],
          ["ok", "Looks OK"],
        ]
      : [
          ["match", "Match"],
          ["miss", "Doesn’t match"],
        ];
  choices.push(["unsure", "Unsure"]);
  const reviewed = queue.hits.filter((h) => h.verdict).length;
  async function decide(verdict: string) {
    setBusy(true);
    setError("");
    try {
      await api.assess(dataset, {
        mode: queue.mode,
        seed: queue.seed,
        population: queue.population,
        filters: queue.filters,
        scope: queue.scope,
        revision: queue.revision,
        trace_id: hit.trace_id,
        turn: hit.turn || 0,
        verdict,
      });
      update({
        ...queue,
        hits: queue.hits.map((h) =>
          h === hit ? { ...h, verdict: verdict === "clear" ? undefined : verdict } : h,
        ),
      });
      if (
        verdict !== "clear" &&
        index + 1 < queue.hits.length &&
        (!independent || reviewed + Number(!hit.verdict) < queue.hits.length)
      )
        next();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  const n = queue.hits.length;
  const yes = queue.hits.filter((h) => h.verdict === "match").length;
  const unsure = queue.hits.filter((h) => h.verdict === "unsure").length;
  const proportion = yes / n;
  const z = 1.96;
  const center = (proportion + (z * z) / (2 * n)) / (1 + (z * z) / n);
  const half = (z * Math.sqrt((proportion * (1 - proportion)) / n + (z * z) / (4 * n * n))) / (1 + (z * z) / n);
  const percent = (x: number) => `${(x * 100).toFixed(1)}%`;
  return (
    <div className="filter-box review-bar">
      <strong>
        {independent
          ? "Save a note first, then decide." +
            (queue.assisted ? " AI drafts stay hidden until the whole sample is reviewed." : "")
          : queue.scope === "review"
            ? "What did the user want? Note the first place the conversation went off track, if any."
            : queue.label}
      </strong>
      <div className="actions">
        <span className="muted meta-row">
          <span>{blind ? "Blind review" : hit.reason}</span>
          <span className="mono">{reviewed}/{queue.hits.length} checked</span>
          {["sample", "audit", "estimate", "random", "unannotated"].includes(queue.mode) && (
            <span className="mono">seed {queue.seed}</span>
          )}
        </span>
        {choices.map(([value, name]) => (
          <button
            key={value}
            className={`btn btn-sm ${hit.verdict === value ? "btn-primary" : ""}`}
            aria-pressed={hit.verdict === value}
            disabled={busy}
            onClick={() => void decide(value)}
          >
            {name}
          </button>
        ))}
        {hit.verdict && (
          <button className="btn btn-sm btn-ghost" disabled={busy} onClick={() => void decide("clear")}>
            Undo
          </button>
        )}
        {queue.scope === "review" && reviewed === n && (
          <button className="btn btn-sm btn-primary" disabled={busy} onClick={group}>
            {independent ? "Revisit taxonomy" : "Group notes"}
          </button>
        )}
        {independent && reviewed === n ? null : index + 1 < queue.hits.length ? (
          <button className="btn btn-sm btn-ghost" disabled={busy} onClick={next}>
            Skip →
          </button>
        ) : (
          <button className="btn btn-sm" disabled={busy} onClick={finish}>
            {independent ? "Pause review" : "Finish review"}
          </button>
        )}
      </div>
      {error && <span role="alert">{error}</span>}
      {reviewed === queue.hits.length && (
        <div role="status" className="muted" style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <span className="meta-inline">
            {choices.map(([v, label]) => (
              <span key={v}>
                {label} {queue.hits.filter((h) => h.verdict === v).length}
              </span>
            ))}
            {!independent && queue.mode !== "random" && queue.mode !== "estimate" && (
              <span>Targeted sample (use counts for discovery only)</span>
            )}
          </span>
          {queue.mode === "estimate" && (
            <div className="meta-inline">
              <span>Uniform draw</span>
              <span className="mono">
                {n} of {queue.population} traces
              </span>
              <span>
                {unsure
                  ? `Unresolved cases put the sample between ${percent(yes / n)} and ${percent((yes + unsure) / n)}. Resolve them before estimating frequency.`
                  : `${yes}/${n} match (${percent(proportion)})${n === queue.population ? " (full review)" : ` — approximate 95% Wilson interval ${percent(center - half)}–${percent(center + half)} assuming independent traces`}`}
              </span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
