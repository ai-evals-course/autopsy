import { useEffect, useState } from "react";
import { api } from "../api";
import type { AxialCodeItem, ChartSpec } from "../types";
import { MosaicChart } from "./MosaicChart";
import { SimpleChart } from "./SimpleChart";

export function AxialCodesView({
  dataset,
  totalTraces,
  onJumpToAxialFilter,
}: {
  dataset: string;
  totalTraces: number;
  onJumpToAxialFilter: (slug: string) => void;
}) {
  const [items, setItems] = useState<AxialCodeItem[]>([]);
  const [charts, setCharts] = useState<Record<string, ChartSpec>>({});
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [banner, setBanner] = useState<string | null>(null);

  const load = async () => {
    const [ax, ch] = await Promise.all([api.listAxialCodes(dataset), api.getCharts(dataset)]);
    setItems(ax.axial_codes);
    setCharts(ch.charts);
  };

  useEffect(() => {
    void load();
  }, [dataset]);

  const handlePropose = async () => {
    setBusy(true);
    try {
      await api.proposeAxialCodes(dataset);
      setBanner("Grouped your open codes into candidate axial codes below. Accept or merge them, then tag all traces.");
      await load();
    } finally {
      setBusy(false);
    }
  };

  const handleAccept = async (id: string) => {
    await api.updateAxialCode(dataset, id, { status: "active" });
    await load();
  };

  const handleMerge = async () => {
    if (selected.length < 2) return;
    setBusy(true);
    try {
      await api.mergeAxialCodes(dataset, selected);
      setSelected([]);
      setBanner("Merged selected axial codes and remapped tagged traces.");
      await load();
    } finally {
      setBusy(false);
    }
  };

  const handleTagAll = async () => {
    setBusy(true);
    try {
      const res = await api.applyAxialCodes(dataset);
      setBanner(
        `Tagged all ${totalTraces} traces using the active axial code definitions (${res.links_written} trace tags written).`,
      );
      await load();
    } finally {
      setBusy(false);
    }
  };

  const activeCount = items.filter((i) => i.status === "active").length;
  const uniqueTaggedTraces = new Set(items.filter((i) => i.status === "active").flatMap((i) => i.trace_ids)).size;

  return (
    <div>
      <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", marginBottom: 14 }}>
        <span className="mono muted" style={{ fontSize: 12.5 }}>
          <strong style={{ color: "var(--ink-em)" }}>{activeCount} active axial codes</strong> ·{" "}
          {uniqueTaggedTraces} / {totalTraces} traces tagged
        </span>
        <div style={{ flex: 1 }} />
        <button
          className="btn btn-sm"
          disabled={busy}
          title="Reads your current open codes and suggests higher-level axial failure groups"
          onClick={handlePropose}
        >
          Group open codes into axial codes
        </button>
        <button className="btn btn-sm" disabled={busy || selected.length < 2} onClick={handleMerge}>
          Merge selected ({selected.length})
        </button>
        <button
          className="btn btn-sm btn-primary"
          disabled={busy}
          title="Runs Quail over every trace using the active axial code definitions below"
          onClick={handleTagAll}
        >
          Tag all {totalTraces} traces with active axial codes
        </button>
      </div>

      {banner && (
        <div className="callout success" style={{ marginBottom: 14 }}>
          {banner}
        </div>
      )}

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
          {items.map((item) => (
            <tr key={item.axial_code_id}>
              <td>
                <input
                  type="checkbox"
                  checked={selected.includes(item.axial_code_id)}
                  onChange={(e) =>
                    setSelected((prev) =>
                      e.target.checked
                        ? [...prev, item.axial_code_id]
                        : prev.filter((x) => x !== item.axial_code_id),
                    )
                  }
                />
              </td>
              <td>
                <div style={{ fontWeight: 600, color: "var(--ink-em)" }}>{item.name}</div>
              </td>
              <td style={{ fontSize: 13 }}>{item.definition}</td>
              <td className="mono muted" style={{ fontSize: 12 }}>
                {item.open_codes.join(", ") || "—"}
              </td>
              <td>
                {item.status === "candidate" ? (
                  <button
                    className="btn btn-sm btn-primary"
                    onClick={() => handleAccept(item.axial_code_id)}
                  >
                    Accept
                  </button>
                ) : (
                  <span className="chip active chip-static">active</span>
                )}
              </td>
              <td style={{ textAlign: "right" }}>
                <button
                  className="btn btn-sm btn-ghost mono"
                  onClick={() => onJumpToAxialFilter(item.slug)}
                >
                  {item.trace_count} &rarr;
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>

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
                <span style={{ width: 10, height: 10, borderRadius: 2, background: "#c41230", display: "inline-block" }} />
                fail
              </span>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                <span style={{ width: 10, height: 10, borderRadius: 2, background: "#137a45", display: "inline-block" }} />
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
