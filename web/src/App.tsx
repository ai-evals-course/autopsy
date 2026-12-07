import { useEffect, useState } from "react";
import { api } from "./api";
import { AgentView } from "./components/AgentView";
import { AxialCodesView } from "./components/AxialCodesView";
import { CompareView } from "./components/CompareView";
import { DashboardView } from "./components/DashboardView";
import { TraceReaderView } from "./components/TraceReaderView";
import { TracesView } from "./components/TracesView";
import { UploadModal } from "./components/UploadModal";
import type { OpenCodeSummary, TraceListResponse } from "./types";

type Tab = "traces" | "axial-codes" | "dashboard" | "agent";

export default function App() {
  const [datasets, setDatasets] = useState<Array<{ slug: string; trace_count: number }>>([]);
  const [dataset, setDataset] = useState<string>("wildclawbench");
  const [tab, setTab] = useState<Tab>("traces");
  const [openTraceId, setOpenTraceId] = useState<string | null>(null);
  const [focusTurn, setFocusTurn] = useState<number | null>(null);
  const [comparePair, setComparePair] = useState<[string, string] | null>(null);

  // Filters
  const [outcome, setOutcome] = useState("all");
  const [axialCode, setAxialCode] = useState("all");
  const [reviewStatus, setReviewStatus] = useState("all");
  const [model, setModel] = useState("all");
  const [search, setSearch] = useState("");
  const [selectedRows, setSelectedRows] = useState<string[]>([]);

  // Data
  const [traceData, setTraceData] = useState<TraceListResponse | null>(null);
  const [openCodes, setOpenCodes] = useState<OpenCodeSummary[]>([]);
  const [liveDrawerOpen, setLiveDrawerOpen] = useState(false);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [liveStatus, setLiveStatus] = useState<string>("idle");
  const [codingBusy, setCodingBusy] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);
  const [health, setHealth] = useState<{
    backend: "quail-flight" | "quail-modal-http" | "local-sim";
    quail_endpoint: string;
    quail_model: string;
    quail_device: string;
  } | null>(null);
  const [previewChart, setPreviewChart] = useState<{
    title: string;
    description?: string;
    sql?: string;
    mosaic_spec: Record<string, unknown>;
  } | null>(null);

  const loadDatasets = async () => {
    const res = await api.listDatasets();
    setDatasets(res.datasets);
    if (res.datasets.length > 0 && !res.datasets.some((d) => d.slug === dataset)) {
      setDataset(res.datasets[0].slug);
    }
  };

  const loadTraces = async () => {
    const [tr, oc] = await Promise.all([
      api.listTraces(dataset, { outcome, model, axial_code: axialCode, review_status: reviewStatus, q: search }),
      api.listOpenCodes(dataset),
    ]);
    setTraceData(tr);
    setOpenCodes(oc.open_codes);
  };

  useEffect(() => {
    void loadDatasets();
    void api.getHealth().then(setHealth).catch(() => {});
  }, []);

  useEffect(() => {
    void loadTraces();
  }, [dataset, outcome, model, axialCode, reviewStatus, search, refreshTick]);

  // Live SSE stream subscription
  useEffect(() => {
    const es = new EventSource(`/api/v1/datasets/${dataset}/events`);
    es.addEventListener("run_started", (ev) => {
      try {
        const d = JSON.parse((ev as MessageEvent).data) as { total_rows?: number };
        setLiveStatus(`coding 0 / ${d.total_rows ?? "?"} traces…`);
      } catch {
        setLiveStatus("coding…");
      }
    });
    es.addEventListener("code_batch", (ev) => {
      try {
        const d = JSON.parse((ev as MessageEvent).data) as { completed_rows?: number; total_rows?: number };
        setLiveStatus(`streaming ${d.completed_rows ?? 0} / ${d.total_rows ?? "?"} traces…`);
      } catch {
        setLiveStatus("streaming codes…");
      }
      setRefreshTick((t) => t + 1);
    });
    es.addEventListener("run_completed", (ev) => {
      try {
        const d = JSON.parse((ev as MessageEvent).data) as { completed_rows?: number };
        setLiveStatus(`coded ${d.completed_rows ?? 0} traces · up to date`);
      } catch {
        setLiveStatus("up to date");
      }
      setCodingBusy(false);
      setRefreshTick((t) => t + 1);
    });
    es.addEventListener("axial_applied", () => setRefreshTick((t) => t + 1));
    es.addEventListener("codes_reviewed", () => setRefreshTick((t) => t + 1));
    es.addEventListener("traces_imported", () => setRefreshTick((t) => t + 1));
    es.addEventListener("chart_pinned", () => setRefreshTick((t) => t + 1));
    es.addEventListener("chart_unpinned", () => setRefreshTick((t) => t + 1));
    es.addEventListener("ui_focus", (ev) => {
      try {
        const focus = JSON.parse((ev as MessageEvent).data) as {
          tab?: Tab;
          trace_id?: string;
          turn?: number;
          compare?: string[];
          axial_code?: string;
          preview_chart?: {
            title: string;
            description?: string;
            sql?: string;
            mosaic_spec: Record<string, unknown>;
          };
        };
        if (focus.preview_chart) {
          setPreviewChart(focus.preview_chart);
        }
        if (focus.compare && focus.compare.length === 2) {
          setComparePair([focus.compare[0], focus.compare[1]]);
          setOpenTraceId(null);
        } else if (focus.trace_id) {
          setOpenTraceId(focus.trace_id);
          setFocusTurn(focus.turn ?? null);
          setComparePair(null);
        } else if (focus.axial_code) {
          setAxialCode(focus.axial_code);
          setTab("traces");
          setOpenTraceId(null);
          setComparePair(null);
        } else if (focus.tab) {
          setTab(focus.tab);
          setOpenTraceId(null);
          setComparePair(null);
        }
      } catch {
        // ignore malformed focus event
      }
    });
    return () => es.close();
  }, [dataset]);

  const handleLoadWildClaw = async () => {
    setLiveStatus("downloading WildClawBench from Hugging Face…");
    await api.importWildClaw(dataset);
    await loadDatasets();
    setLiveStatus("loaded WildClawBench");
    setRefreshTick((t) => t + 1);
  };

  const handleStartCoding = async () => {
    setCodingBusy(true);
    setLiveStatus("starting Quail open coding…");
    setLiveDrawerOpen(true);
    try {
      await api.startOpenCoding(dataset, "open_code_uncoded");
      setTimeout(() => {
        setRefreshTick((t) => t + 1);
        setCodingBusy(false);
      }, 600);
    } catch (err) {
      setLiveStatus(`error: ${err instanceof Error ? err.message : String(err)}`);
      setCodingBusy(false);
    }
  };

  const handleBulkAccept = async (traceIds: string[]) => {
    await api.reviewOpenCodes(dataset, { trace_ids: traceIds, status: "accepted" });
    setSelectedRows([]);
    setRefreshTick((t) => t + 1);
  };

  const handleAcceptOpenCodeGroup = async (rawCode: string) => {
    await api.reviewOpenCodes(dataset, { raw_code: rawCode, status: "accepted" });
    setRefreshTick((t) => t + 1);
  };

  const activeUrl = comparePair
    ? `/d/${dataset}/compare/${comparePair[0]}/${comparePair[1]}`
    : openTraceId
      ? `/d/${dataset}/traces/${openTraceId}`
      : tab === "axial-codes"
        ? `/d/${dataset}/axial-codes`
        : tab === "dashboard"
          ? `/d/${dataset}/dashboard`
          : tab === "agent"
            ? `/d/${dataset}/agent`
            : `/d/${dataset}/traces`;

  return (
    <div className="app-shell">
      <header className="app-header">
        <span className="brand-mark">quail-ea</span>
        <span className="soft">/</span>
        <select
          className="dataset-select"
          value={dataset}
          onChange={(e) => {
            setDataset(e.target.value);
            setOpenTraceId(null);
            setComparePair(null);
          }}
        >
          {datasets.length === 0 && <option value="wildclawbench">wildclawbench</option>}
          {datasets.map((d) => (
            <option key={d.slug} value={d.slug}>
              {d.slug} ({d.trace_count})
            </option>
          ))}
        </select>
        <button className="btn btn-ghost btn-sm" onClick={() => setUploadOpen(true)}>
          Upload traces
        </button>
        {traceData && traceData.total_dataset_traces === 0 && (
          <button className="btn btn-sm btn-primary" onClick={() => void handleLoadWildClaw()}>
            Load WildClawBench (60 traces)
          </button>
        )}
        <div style={{ flex: 1 }} />
        {health && (
          <span
            className="pill"
            title={
              health.backend === "local-sim"
                ? "Running deterministic CPU dev simulator. Pass --quail-endpoint grpc://... or https://...modal.run to run real Quail AI-SQL on GPU."
                : `Connected to real Quail GPU (${health.backend}): ${health.quail_endpoint}`
            }
            style={{
              background: health.backend === "local-sim" ? "#fef3c7" : "#dcfce7",
              color: health.backend === "local-sim" ? "#92400e" : "#166534",
              borderColor: health.backend === "local-sim" ? "#fde68a" : "#bbf7d0",
              fontSize: 11,
            }}
          >
            {health.backend === "local-sim"
              ? "CPU sim (no Quail GPU)"
              : `Quail GPU · ${health.quail_model}`}
          </span>
        )}
        <button className="btn btn-sm btn-primary" disabled={codingBusy} onClick={handleStartCoding}>
          {codingBusy ? "Coding…" : "Run open coding"}
        </button>
        <button
          className={`btn btn-sm ${liveDrawerOpen ? "btn-primary" : "btn-ghost"}`}
          onClick={() => setLiveDrawerOpen(!liveDrawerOpen)}
        >
          Open codes ({openCodes.length})
        </button>
      </header>

      <nav className="tab-bar">
        <button
          className={`tab-btn ${tab === "traces" && !openTraceId && !comparePair ? "active" : ""}`}
          onClick={() => { setTab("traces"); setOpenTraceId(null); setComparePair(null); }}
        >
          Traces ({traceData?.total_dataset_traces ?? 0})
        </button>
        <button
          className={`tab-btn ${tab === "axial-codes" && !openTraceId && !comparePair ? "active" : ""}`}
          onClick={() => { setTab("axial-codes"); setOpenTraceId(null); setComparePair(null); }}
        >
          Axial Codes ({traceData?.filters.axial_codes.length ?? 0})
        </button>
        <button
          className={`tab-btn ${tab === "dashboard" && !openTraceId && !comparePair ? "active" : ""}`}
          onClick={() => { setTab("dashboard"); setOpenTraceId(null); setComparePair(null); }}
        >
          Dashboard{previewChart ? " ●" : ""}
        </button>
        <button
          className={`tab-btn ${tab === "agent" && !openTraceId && !comparePair ? "active" : ""}`}
          onClick={() => { setTab("agent"); setOpenTraceId(null); setComparePair(null); }}
        >
          Agent
        </button>
        <span className="url-pill">{activeUrl}</span>
      </nav>

      <div className={liveDrawerOpen && tab !== "agent" ? "two-col-main" : ""}>
        <div>
          {comparePair ? (
            <CompareView
              dataset={dataset}
              leftId={comparePair[0]}
              rightId={comparePair[1]}
              onBack={() => setComparePair(null)}
            />
          ) : openTraceId ? (
            <TraceReaderView
              dataset={dataset}
              traceId={openTraceId}
              initialFocusTurn={focusTurn}
              onBack={() => { setOpenTraceId(null); void loadTraces(); }}
              onOpenTrace={(id, t) => { setOpenTraceId(id); setFocusTurn(t ?? null); }}
              onStartCompare={(l, r) => { setComparePair([l, r]); setOpenTraceId(null); }}
            />
          ) : tab === "traces" ? (
            <TracesView
              dataset={dataset}
              data={traceData}
              outcome={outcome}
              setOutcome={setOutcome}
              axialCode={axialCode}
              setAxialCode={setAxialCode}
              reviewStatus={reviewStatus}
              setReviewStatus={setReviewStatus}
              model={model}
              setModel={setModel}
              search={search}
              setSearch={setSearch}
              selectedRows={selectedRows}
              onToggleRow={(id, checked) =>
                setSelectedRows((prev) =>
                  checked ? [...prev.filter((x) => x !== id), id] : prev.filter((x) => x !== id),
                )
              }
              onClearSelection={() => setSelectedRows([])}
              onBulkAccept={(ids) => void handleBulkAccept(ids)}
              onOpenTrace={(id, t) => { setOpenTraceId(id); setFocusTurn(t ?? null); }}
              onStartCompare={(l, r) => setComparePair([l, r])}
            />
          ) : tab === "axial-codes" ? (
            <AxialCodesView
              dataset={dataset}
              totalTraces={traceData?.total_dataset_traces ?? 0}
              onJumpToAxialFilter={(slug) => {
                setAxialCode(slug);
                setTab("traces");
              }}
            />
          ) : tab === "dashboard" ? (
            <DashboardView
              dataset={dataset}
              previewChart={previewChart}
              onClearPreview={() => setPreviewChart(null)}
            />
          ) : (
            <AgentView
              dataset={dataset}
              currentUrl={activeUrl}
              previewChart={previewChart}
              onClearPreview={() => setPreviewChart(null)}
              onChartPinned={() => setTab("dashboard")}
            />
          )}
        </div>

        {liveDrawerOpen && tab !== "agent" && (
          <aside className="side-pane">
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 8 }}>
              <h3 className="serif" style={{ margin: 0, fontSize: 16 }}>
                Live Open Codes
              </h3>
              <button className="btn btn-sm btn-ghost" onClick={() => setLiveDrawerOpen(false)}>
                Close
              </button>
            </div>
            <div className="mono muted" style={{ fontSize: 11.5, marginBottom: 12 }}>
              status: {liveStatus}
            </div>
            {openCodes.length === 0 ? (
              <p className="muted" style={{ fontSize: 12.5 }}>
                No open codes yet. Click "Run Open Coding" to start Quail.
              </p>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                {openCodes.map((oc) => (
                  <div
                    key={oc.raw_code}
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      gap: 6,
                      padding: "6px 8px",
                      border: "1px solid var(--border)",
                      borderRadius: 4,
                      background: "var(--surface)",
                    }}
                  >
                    <button
                      className="btn-ghost mono"
                      style={{ padding: 0, border: 0, fontSize: 12, cursor: "pointer", color: "var(--ink-em)" }}
                      onClick={() => {
                        setOpenTraceId(oc.sample_trace_id);
                        setFocusTurn(oc.sample_turn ?? null);
                      }}
                    >
                      {oc.raw_code} ({oc.count})
                    </button>
                    <button
                      className="btn btn-sm"
                      style={{ height: 22, padding: "0 7px", fontSize: 11 }}
                      onClick={() => void handleAcceptOpenCodeGroup(oc.raw_code)}
                    >
                      Accept all
                    </button>
                  </div>
                ))}
              </div>
            )}
            <button
              className="btn btn-primary btn-sm"
              style={{ marginTop: 14, width: "100%", justifyContent: "center" }}
              onClick={() => {
                setOpenTraceId(null);
                setComparePair(null);
                setTab("axial-codes");
              }}
            >
              Go to Axial Codes &rarr;
            </button>
          </aside>
        )}
      </div>

      {uploadOpen && (
        <UploadModal
          currentDataset={dataset}
          onClose={() => setUploadOpen(false)}
          onImported={(slug) => {
            setDataset(slug);
            setOpenTraceId(null);
            setComparePair(null);
            setTab("traces");
            void loadDatasets();
            void loadTraces();
          }}
        />
      )}
    </div>
  );
}
