import { useEffect, useState } from "react";
import { api } from "../api";
import type { AxialCodeItem, ChartSpec } from "../types";
import { MosaicChart } from "./MosaicChart";
import { SimpleChart } from "./SimpleChart";

export function AxialCodesView({
  dataset,
  onJumpToAxialFilter,
}: {
  dataset: string;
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
      setBanner("Agent proposed Axial Codes from active open codes and analyst notes.");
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
      setBanner("Merged selected Axial Codes and remapped traces.");
      await load();
    } finally {
      setBusy(false);
    }
  };

  const handleApplyQuail = async () => {
    setBusy(true);
    try {
      const res = await api.applyAxialCodes(dataset);
      setBanner(
        `Quail applied active Axial Codes across open codes + trace span/message windows (${res.links_written} trace assignments updated).`,
      );
      await load();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", marginBottom: 14 }}>
        <span className="muted" style={{ fontSize: 13 }}>
          The <strong>Agent</strong> proposes axial codes from open codes + notes; <strong>Quail</strong>{" "}
          applies accepted axial codes across all open codes + trace span/message windows.
        </span>
        <div style={{ flex: 1 }} />
        <button className="btn btn-sm" disabled={busy} onClick={handlePropose}>
          Propose with Agent
        </button>
        <button className="btn btn-sm" disabled={busy || selected.length < 2} onClick={handleMerge}>
          Merge Selected ({selected.length})
        </button>
        <button className="btn btn-sm btn-primary" disabled={busy} onClick={handleApplyQuail}>
          Apply with Quail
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
                <div className="mono soft" style={{ fontSize: 11 }}>
                  proposed by {item.proposed_by}
                </div>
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
          <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", marginBottom: 8 }}>
            <h3 className="serif" style={{ margin: 0, fontSize: 16 }}>
              Interactive Cross-Filtered Breakdown (UW IDL Mosaic)
            </h3>
            <span className="mono soft" style={{ fontSize: 11 }}>
              click any bar or brush turn counts to cross-filter
            </span>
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
          {charts["model-breakdown"] && (
            <div className="filter-box">
              <h3 className="serif" style={{ margin: "0 0 10px", fontSize: 16 }}>
                {charts["model-breakdown"].title}
              </h3>
              <SimpleChart chart={charts["model-breakdown"]} />
            </div>
          )}
        </div>
      )}
    </div>
  );
}
