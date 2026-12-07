import { useEffect, useState } from "react";
import { api } from "../api";
import type { ChartSpec, PinnedChart } from "../types";
import { MosaicChart } from "./MosaicChart";

export function DashboardView({
  dataset,
  previewChart,
  onClearPreview,
}: {
  dataset: string;
  previewChart: {
    title: string;
    description?: string;
    sql?: string;
    mosaic_spec: Record<string, unknown>;
  } | null;
  onClearPreview: () => void;
}) {
  const [pinned, setPinned] = useState<PinnedChart[]>([]);
  const [starterCharts, setStarterCharts] = useState<Record<string, ChartSpec>>({});

  const load = async () => {
    const [p, c] = await Promise.all([api.listPinnedCharts(dataset), api.getCharts(dataset)]);
    setPinned(p.pinned_charts);
    setStarterCharts(c.charts);
  };

  useEffect(() => {
    void load();
  }, [dataset]);

  const handlePinPreview = async () => {
    if (!previewChart) return;
    await api.pinChart(dataset, previewChart);
    onClearPreview();
    await load();
  };

  const handlePinStarter = async (key: string) => {
    const ch = starterCharts[key];
    if (!ch?.mosaic_spec) return;
    await api.pinChart(dataset, {
      slug: key,
      title: ch.title,
      sql: ch.sql,
      mosaic_spec: ch.mosaic_spec,
    });
    await load();
  };

  const handleUnpin = async (slug: string) => {
    await api.unpinChart(dataset, slug);
    await load();
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
        <span className="muted" style={{ fontSize: 13 }}>
          Charts pinned from Claude Code or starter breakdowns.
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

      {/* Live preview chart pushed by Claude Code (not yet pinned) */}
      {previewChart && (
        <div className="filter-box" style={{ borderColor: "var(--crimson)" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 10, flexWrap: "wrap" }}>
            <span className="chip active chip-static">Live preview from Claude</span>
            <h3 className="serif" style={{ margin: 0, fontSize: 17 }}>
              {previewChart.title}
            </h3>
            <div style={{ flex: 1 }} />
            <button className="btn btn-sm btn-primary" onClick={() => void handlePinPreview()}>
              Pin to Dashboard
            </button>
            <button className="btn btn-sm btn-ghost" onClick={onClearPreview}>
              Dismiss
            </button>
          </div>
          {previewChart.description && (
            <p className="muted" style={{ margin: "0 0 10px", fontSize: 13 }}>
              {previewChart.description}
            </p>
          )}
          <MosaicChart dataset={dataset} spec={previewChart.mosaic_spec} />
          {previewChart.sql && (
            <details style={{ marginTop: 10 }}>
              <summary>Inspect SQL</summary>
              <pre className="code-block" style={{ marginTop: 8 }}>
                {previewChart.sql}
              </pre>
            </details>
          )}
        </div>
      )}

      {pinned.length === 0 ? (
        <div className="filter-box" style={{ padding: "24px 20px" }}>
          <h3 className="serif" style={{ margin: "0 0 6px", fontSize: 17 }}>
            No pinned charts yet
          </h3>
          <p className="muted" style={{ margin: "0 0 14px", fontSize: 13 }}>
            Ask Claude Code to create a chart (it will preview here and offer to pin it), or pin one
            of the starter charts below.
          </p>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button className="btn btn-sm" onClick={() => void handlePinStarter("model-breakdown")}>
              + Pin Axial Code × Model × Turns
            </button>
            <button className="btn btn-sm" onClick={() => void handlePinStarter("saturation")}>
              + Pin Open-Coding Saturation Curve
            </button>
          </div>
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
          {pinned.map((ch) => (
            <div className="filter-box" key={ch.slug}>
              <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 10 }}>
                <h3 className="serif" style={{ margin: 0, fontSize: 17 }}>
                  {ch.title}
                </h3>
                <div style={{ flex: 1 }} />
                <button className="btn btn-sm btn-ghost" onClick={() => void handleUnpin(ch.slug)}>
                  Unpin
                </button>
              </div>
              {ch.description && (
                <p className="muted" style={{ margin: "0 0 10px", fontSize: 13 }}>
                  {ch.description}
                </p>
              )}
              <MosaicChart dataset={dataset} spec={ch.mosaic_spec} />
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
  );
}
