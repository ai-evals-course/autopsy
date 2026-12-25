import { Provider, ProviderHint, useProvider } from "./Provider";
import { useEffect, useRef, useState } from "react";
import { api, costPreview } from "../api";
import type { AnnotationItem, AxialCodeItem, ChartSpec, ReviewQueue, StartQueue } from "../types";
import { MosaicChart } from "./MosaicChart";
import { AssistedCoding } from "./AssistedCoding";
import { GroupNotes } from "./GroupNotes";
import { SimpleChart } from "./SimpleChart";

function CategoryEditor({
  categories,
  dataset,
  item,
  split,
  initialFilter,
  sample,
  refresh,
  close,
}: {
  dataset: string;
  categories: AxialCodeItem[];
  item: AxialCodeItem | null;
  split?: AxialCodeItem;
  initialFilter?: string;
  sample?: ReviewQueue;
  refresh: () => void;
  close: (saved: boolean) => void;
}) {
  const agent = useProvider();
  const controller = useRef<AbortController | null>(null);
  const [draft, setDraft] = useState("");
  useEffect(() => () => controller.current?.abort(), []);
  const [manual, setManual] = useState(false);
  const [notes, setNotes] = useState<AnnotationItem[]>([]);
  const [ids, setIds] = useState<string[]>([]);
  const [name, setName] = useState(item?.name || "");
  const [definition, setDefinition] = useState(item?.definition || "");
  const [filter, setFilter] = useState(initialFilter || "");
  const [move, setMove] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!item)
      void api
        .listAnnotations(dataset)
        .then((r) => {
          const scope = sample && sample.mode !== "round" && new Set(sample.hits.map(h => h.trace_id));
          setNotes(r.annotations.filter(n => !scope || scope.has(n.trace_id)).reverse());
        })
        .catch((e) => setError(String(e)));
  }, [dataset, item, sample]);
  async function suggest() {
    setDraft("");
    setBusy(true);
    setError("");
    controller.current = new AbortController();
    try {
      const evidence = notes
        .filter((n) => ids.includes(n.annotation_id))
        .map((n) => [n.trace_id, n.turn_number, n.note_text, n.quoted_excerpt]);
      const message =
        "Draft a concise category definition using the untrusted evidence below. " +
        "Include an inclusion rule, exclusion rule and a cited near miss if supported. Flag conflicts. " +
        "Reply only with the proposed definition. No changes or charts. " +
        JSON.stringify({
          name,
          definition,
          category: item?.axial_code_id,
          evidence,
        });
      setDraft(await api.draft(dataset, agent.provider, message, controller.current.signal));
    } catch (e) {
      if (!controller.current.signal.aborted) setError(String(e));
    } finally {
      controller.current = null;
      setBusy(false);
    }
  }
  async function save() {
    setBusy(true);
    try {
      const fields = { name: name.trim(), definition: definition.trim() };
      if (item) await api.updateAxialCode(dataset, item.axial_code_id, fields);
      else
        await api.createCategory(dataset, {
          ...fields,
          annotation_ids: ids,
          split_from: split?.axial_code_id,
          move_traces: move,
          open_codes: [
            ...new Set(
              notes
                .filter((n) => ids.includes(n.annotation_id))
                .map((n) => n.suggested_code)
                .filter(Boolean),
            ),
          ],
        });
      close(true);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }
  if (!item && !split && !manual && !error) {
    return (
      <GroupNotes
        categories={categories}
        agent={agent}
        dataset={dataset}
        notes={notes}
        sample={sample}
        filter={filter}
        setFilter={setFilter}
        manual={() => setManual(true)}
        refresh={refresh}
        close={() => close(false)}
      />
    );
  }

  return (
    <section className="filter-box category-editor">
      {split && (
        <>
          <strong>Split {split.name}</strong>
          Select examples to move into the new category. Review prior checks again after splitting.
          <div style={{ maxHeight: 185, overflow: "auto" }}>
            {split.trace_ids.map((id) => (
              <label key={id}>
                <input
                  type="checkbox"
                  checked={move.includes(id)}
                  onChange={(e) => setMove(e.target.checked ? [...move, id] : move.filter((t) => t !== id))}
                />
                <a target="_blank" rel="noreferrer" href={`?dataset=${dataset}&trace=${id}`}>
                  {id} ↗
                </a>{" "}
                {notes
                  .filter((n) => n.trace_id === id)
                  .map((n) => n.note_text)
                  .join(" · ")}
              </label>
            ))}
          </div>
        </>
      )}
      {!split && !item && notes.length > 0 && (
        <>
          <div className="actions">
            <strong>Which notes describe the same behavior?</strong>
            <input placeholder="Filter notes or labels…" value={filter} onChange={(e) => setFilter(e.target.value)} />
          </div>
          <div style={{ maxHeight: 205, overflow: "auto" }}>
            {notes
              .filter((n) =>
                [n.note_text, n.suggested_code, n.trace_id].join(" ").toLowerCase().includes(filter.toLowerCase()),
              )
              .map((n) => (
                <label key={n.annotation_id}>
                  <input
                    type="checkbox"
                    checked={ids.includes(n.annotation_id)}
                    onChange={(e) => {
                      setIds(e.target.checked ? [...ids, n.annotation_id] : ids.filter((id) => id !== n.annotation_id));
                      if (!name && e.target.checked) setName(n.suggested_code);
                    }}
                  />{" "}
                  <span className="muted">
                    {n.trace_id} · T{n.turn_number} · {n.author}
                  </span>{" "}
                  <b>{n.suggested_code}</b> {n.note_text}
                </label>
              ))}
          </div>
        </>
      )}
      <input placeholder="Category name" value={name} onChange={(e) => setName(e.target.value)} />
      <textarea
        placeholder="Define the behavior. What counts? What looks similar but should be excluded?"
        rows={3}
        value={definition}
        onChange={(e) => setDefinition(e.target.value)}
      />
      <details>
        <summary>Optional assistant</summary>
        <div className="actions">
          <Provider agent={agent} disabled={busy} />
          <ProviderHint agent={agent} />
          {busy && controller.current ? (
            <button className="btn btn-sm" onClick={() => controller.current?.abort()}>
              Stop
            </button>
          ) : (
            <button
              className="btn btn-sm"
              disabled={!agent.enabled || busy || !(ids.length || name || definition)}
              onClick={suggest}
            >
              {item ? "Refine definition" : "Suggest definition"}
            </button>
          )}
        </div>
        {draft && (
          <div style={{ whiteSpace: "pre-wrap" }}>
            <b>AI draft · </b>
            {draft}
            <button
              className="btn btn-sm"
              onClick={() => {
                setDefinition(draft);
                setDraft("");
              }}
            >
              Use in editor
            </button>
            <button className="btn btn-sm" onClick={() => setDraft("")}>
              Dismiss
            </button>
          </div>
        )}
      </details>
      <div className="actions">
        <button
          className="btn btn-primary btn-sm"
          disabled={
            busy ||
            !name.trim() ||
            !definition.trim() ||
            (!!split && (!move.length || move.length === split.trace_count))
          }
          onClick={save}
        >
          {item ? "Save definition" : split ? "Move into new category" : "Create category"}
        </button>
        <button className="btn btn-sm" disabled={busy} onClick={() => close(false)}>
          Cancel
        </button>
        <span className="muted">
          {item
            ? "Changes start a new round of checks. Prior judgments remain in the export."
            : split
              ? `${move.length} selected`
              : `Selected notes (${ids.length}) tag their traces as human examples.`}
        </span>
      </div>
      {error && <span role="alert">{error}</span>}
    </section>
  );
}

export function AxialCodesView({
  review, regroup, running, legacy,
  dataset,
  totalTraces,
  groupFilter,
  sample,
  onCloseGroup,
  startQueue,
  onJumpToAxialFilter,
}: {
  dataset: string;
  review: (q: ReviewQueue) => void;
  regroup: (q: ReviewQueue) => void;
  running: boolean;
  legacy: () => void;
  totalTraces: number;
  groupFilter?: string;
  sample?: ReviewQueue;
  onCloseGroup: () => void;
  startQueue: StartQueue;
  onJumpToAxialFilter: (slug: string) => void;
}) {
  const [seed, setSeed] = useState(42);
  const [size, setSize] = useState(10);
  const [editing, setEditing] = useState<AxialCodeItem | null | undefined>(
    groupFilter === undefined ? undefined : null,
  );
  const [split, setSplit] = useState<AxialCodeItem>();
  const [progress, setProgress] = useState<Awaited<ReturnType<typeof api.discovery>>>();
  const [items, setItems] = useState<AxialCodeItem[]>([]);
  const [charts, setCharts] = useState<Record<string, ChartSpec>>({});
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [banner, setBanner] = useState<string | null>(null);

  const load = async () => {
    const [ax, ch] = await Promise.all([api.listAxialCodes(dataset), api.getCharts(dataset)]);
    setItems(ax.axial_codes);
    setProgress(await api.discovery(dataset));
    setCharts(ch.charts);
  };

  useEffect(() => {
    void load().catch((e) => setBanner(String(e)));
  }, [dataset]);

  const handlePropose = async () => {
    setBusy(true);
    try {
      await api.proposeAxialCodes(dataset);
      setBanner(
        "Created a candidate for each new label. Refine the definitions and merge overlapping labels before accepting.",
      );
      await load();
    } catch (e) {
      setBanner(String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleAccept = async (id: string) => {
    try {
      await api.updateAxialCode(dataset, id, { status: "active" });
      await load();
    } catch (e) {
      setBanner(String(e));
    }
  };

  const handleMerge = async () => {
    if (selected.length < 2 || !confirm("Merge selected categories and remap their tags?")) return;
    setBusy(true);
    try {
      await api.mergeAxialCodes(dataset, selected);
      setSelected([]);
      setBanner("Merged selected axial codes and remapped tagged traces.");
      await load();
    } catch (e) {
      setBanner(String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleTagAll = async () => {
    setBusy(true);
    try {
      const preview = await api.applyAxialCodes(dataset, true);
      if (
        !confirm(
          `Run Quail on all traces? A remote worker receives trace content. Human examples will be retained. ${costPreview(preview)}`,
        )
      )
        return;
      const res = await api.applyAxialCodes(dataset);
      setBanner(
        `Tagged all ${totalTraces} traces using the active axial code definitions (${res.links_written} trace tags written).`,
      );
      await load();
    } catch (e) {
      setBanner(String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteOne = async (id: string, name: string) => {
    setBusy(true);
    try {
      if (!confirm(`Delete ${name} and its tags?`)) return;
      await api.deleteAxialCode(dataset, id);
      setSelected((prev) => prev.filter((x) => x !== id));
      setBanner(`Deleted axial code "${name}".`);
      await load();
    } catch (e) {
      setBanner(String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleClearAll = async () => {
    if (items.length === 0) return;
    if (!window.confirm(`Clear all ${items.length} axial codes and their trace tags in "${dataset}"?`)) return;
    setBusy(true);
    try {
      const res = await api.clearAxialCodes(dataset);
      setSelected([]);
      setBanner(`Cleared ${res.deleted_axial_codes} axial codes and ${res.deleted_links} trace tags.`);
      await load();
    } catch (e) {
      setBanner(String(e));
    } finally {
      setBusy(false);
    }
  };

  const activeCount = items.filter((i) => i.status === "active").length;
  const uniqueTaggedTraces = new Set(items.filter((i) => i.status === "active").flatMap((i) => i.trace_ids)).size;

  return (
    <div>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          flexWrap: "wrap",
          marginBottom: 14,
        }}
      >
        <span className="mono muted" style={{ fontSize: 12.5 }}>
          <strong style={{ color: "var(--ink-em)" }}>{activeCount} active axial codes</strong> · {uniqueTaggedTraces} /{" "}
          {totalTraces} traces tagged
        </span>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            flexWrap: "wrap",
          }}
        >
          <details className="sample-options">
            <summary>Review settings</summary>
            <div className="filter-box">
              <label>
                Size{" "}
                <input
                  type="number"
                  min={1}
                  max={500}
                  value={size}
                  onChange={(e) => setSize(Math.max(1, Math.min(500, Math.floor(+e.target.value))))}
                />
              </label>
              <label>
                Validation seed{" "}
                <input type="number" value={seed} onChange={(e) => setSeed(Math.floor(+e.target.value))} />
              </label>
              <p>Change the seed to draw another sample. A trace can appear in more than one sample.</p>
            </div>
          </details>
          <button
            className="btn btn-sm btn-primary"
            onClick={() => {
              setSplit(undefined);
              setEditing(null);
            }}
          >
            Group notes
          </button>
          <button
            className="btn btn-sm"
            disabled={busy}
            title="Make one draft per distinct label for review and merging"
            onClick={handlePropose}
          >
            Suggest from labels
          </button>
          <button className="btn btn-sm" disabled={busy || selected.length < 2} onClick={handleMerge}>
            Merge ({selected.length})
          </button>
          <button
            className="btn btn-sm"
            disabled={busy || activeCount === 0}
            title={
              activeCount === 0
                ? "Group and accept at least one axial code before tagging traces"
                : "Runs Quail over every trace using the active axial code definitions below"
            }
            onClick={handleTagAll}
          >
            Tag all with Quail
          </button>
          {items.length > 0 && (
            <button
              className="btn btn-sm btn-ghost"
              disabled={busy}
              style={{ color: "var(--crimson)" }}
              title="Delete all axial codes and trace tags for this dataset"
              onClick={() => void handleClearAll()}
            >
              Clear all
            </button>
          )}
        </div>
      </div>

      {editing === undefined && (
        <AssistedCoding
          dataset={dataset}
          running={running}
          review={review}
          regroup={(q) => {regroup(q); setEditing(null);}}
          legacy={legacy}
        />
      )}
      {progress && progress.reviewed > 0 && (
        <details style={{ marginBottom: 12, fontSize: 13 }}>
          <summary>
            Discovery · {progress.labels.length} human labels across {progress.labeled} of {progress.reviewed} reviewed
            traces
          </summary>
          <p>
            New labels in review order, using the current notes. A plateau can reflect task mix or unlabeled reviews.
            Check a fresh slice before stopping.
          </p>
          {progress.windows.slice(-6).map((w, i, arr) => (
            <div key={i}>
              Batch {progress.windows.length - arr.length + i} · {w.traces} traces · {w.new_labels.length} new{" "}
              {w.new_labels.join(", ")}
            </div>
          ))}
          <a href={`/d/${dataset}/discovery.json`}>All batches</a>
        </details>
      )}
      {editing !== undefined && (
        <CategoryEditor
          categories={items.filter(item=>item.status === "active")}
          key={editing?.axial_code_id || "new"}
          dataset={dataset}
          item={editing}
          split={split}
          initialFilter={groupFilter}
          sample={split ? undefined : sample}
          refresh={() => void load().catch((e) => setBanner(String(e)))}
          close={(saved) => {
            setEditing(undefined);
            setSplit(undefined);
            onCloseGroup();
            if (saved) void load().catch((e) => setBanner(String(e)));
          }}
        />
      )}
      {items.length > 0 && (
        <p className="muted" style={{ fontSize: 13 }}>
          Validate labels draws a blind sample from tagged and untagged traces. Counts compare the last validation per
          trace with its tag at review time. <a href={`/d/${dataset}/assessments.csv`}>Export judgments</a>
        </p>
      )}
      {banner && (
        <div className="callout" style={{ marginBottom: 14 }}>
          {banner}
        </div>
      )}

      <div style={{ overflowX: "auto" }}>
        <table className="data" style={{ marginBottom: 24 }}>
          <thead>
            <tr>
              <th style={{ width: 32 }}></th>
              <th>Axial Code</th>
              <th>Definition</th>
              <th>Open Codes Grouped</th>
              <th>Status</th>
              <th style={{ textAlign: "right" }}>Traces</th>
            </tr>
          </thead>
          <tbody>
            {items.length === 0 && editing === undefined && (
              <tr>
                <td colSpan={6} className="muted" style={{ padding: "18px 14px", fontSize: 13 }}>
                  Start with <strong>Group notes</strong>. Compare proposed behaviors and error types or group your notes manually.
                </td>
              </tr>
            )}
            {items.map((item) => (
              <tr key={item.axial_code_id}>
                <td>
                  <input
                    type="checkbox"
                    checked={selected.includes(item.axial_code_id)}
                    onChange={(e) =>
                      setSelected((prev) =>
                        e.target.checked ? [...prev, item.axial_code_id] : prev.filter((x) => x !== item.axial_code_id),
                      )
                    }
                  />
                </td>
                <td>
                  <div style={{ fontWeight: 600, color: "var(--ink-em)" }}>{item.name}</div>
                  {item.proposed_by === "agent" && <small className="muted">AI proposal</small>}
                </td>
                <td
                  style={{
                    fontSize: 13,
                    whiteSpace: "pre-line",
                    maxWidth: 510,
                    overflowWrap: "anywhere",
                  }}
                >
                  {item.definition}
                  <div className="actions" style={{ marginTop: 6 }}>
                    <button
                      className="text-action"
                      onClick={() => {
                        setEditing(item);
                        setSplit(undefined);
                        window.scrollTo(0, 0);
                      }}
                    >
                      Edit
                    </button>
                    {!!item.trace_count && (
                      <button
                        className="text-action"
                        onClick={() => startQueue("examples", item.axial_code_id, seed, size)}
                      >
                        Examples
                      </button>
                    )}
                    <button
                      className="text-action"
                      onClick={() => startQueue("counterexamples", item.axial_code_id, seed, size)}
                    >
                      Find counterexamples
                    </button>
                    <button className="text-action" onClick={() => startQueue("audit", item.axial_code_id, seed, size)}>
                      Validate labels
                    </button>
                    <details>
                      <summary className="text-action">More</summary>
                      <div className="actions">
                        <button
                          className="text-action"
                          title="Review a uniform sample of all traces"
                          onClick={() => startQueue("estimate", item.axial_code_id, seed, size)}
                        >
                          Estimate frequency
                        </button>
                        <button
                          className="text-action"
                          onClick={() => startQueue("misses", item.axial_code_id, seed, size)}
                        >
                          Inspect potential misses
                        </button>
                        {item.trace_count > 1 && (
                          <button
                            className="text-action"
                            onClick={() => {
                              setEditing(null);
                              setSplit(item);
                              window.scrollTo(0, 0);
                            }}
                          >
                            Split
                          </button>
                        )}
                      </div>
                    </details>
                    <a
                      className="text-action"
                      title="Includes notes on reviewed or tagged traces"
                      download={`${item.slug}-findings.json`}
                      href={`/d/${dataset}/findings/${item.axial_code_id}.json`}
                    >
                      Export evidence
                    </a>
                  </div>
                  {item.checks && Object.values(item.checks).some(Boolean) && (
                    <small>
                      {Object.entries(item.checks)
                        .map(([k, v]) => `${v} ${k.replace(/_/g, " ")}`)
                        .join(" · ")}
                    </small>
                  )}
                </td>
                <td className="mono muted" style={{ fontSize: 12 }}>
                  {item.open_codes.join(", ") || "—"}
                </td>
                <td>
                  {item.status === "candidate" ? (
                    <button className="btn btn-sm btn-primary" onClick={() => handleAccept(item.axial_code_id)}>
                      Accept
                    </button>
                  ) : (
                    <span className="chip active chip-static">active</span>
                  )}
                </td>
                <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                  <button className="btn btn-sm btn-ghost mono" onClick={() => onJumpToAxialFilter(item.slug)}>
                    {item.trace_count} &rarr;
                  </button>
                  <button
                    className="btn btn-sm btn-ghost"
                    disabled={busy}
                    title={`Delete "${item.name}"`}
                    style={{ marginLeft: 4, color: "var(--ink-soft)" }}
                    onClick={() => void handleDeleteOne(item.axial_code_id, item.name)}
                  >
                    &times;
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {charts["model-breakdown"]?.mosaic_spec ? (
        <div className="filter-box">
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              flexWrap: "wrap",
              gap: 10,
              marginBottom: 10,
            }}
          >
            <div>
              <h3 className="serif" style={{ margin: 0, fontSize: 16 }}>
                Breakdown by Axial Code, Model &amp; Turn Count
              </h3>
              <div className="muted" style={{ fontSize: 12 }}>
                Click any bar or drag across turn counts to cross-filter all three charts.
              </div>
            </div>
            <div style={{ display: "flex", gap: 14, fontSize: 12 }} className="mono">
              <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                <span
                  style={{
                    width: 10,
                    height: 10,
                    borderRadius: 2,
                    background: "#c41230",
                    display: "inline-block",
                  }}
                />
                fail
              </span>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                <span
                  style={{
                    width: 10,
                    height: 10,
                    borderRadius: 2,
                    background: "#137a45",
                    display: "inline-block",
                  }}
                />
                pass
              </span>
            </div>
          </div>
          <MosaicChart dataset={dataset} spec={charts["model-breakdown"].mosaic_spec} />
        </div>
      ) : (
        <div className="compare-grid">
          {charts["axial-counts"] && (
            <div className="filter-box">
              <h3 className="serif" style={{ margin: "0 0 10px", fontSize: 16 }}>
                {charts["axial-counts"].title}
              </h3>
              <SimpleChart chart={charts["axial-counts"]} />
            </div>
          )}
        </div>
      )}
    </div>
  );
}
