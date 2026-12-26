import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { api, costPreview } from "./api";
import { ReviewBar } from "./components/ReviewBar";
import type { ReviewQueue, StartQueue } from "./types";
const AxialCodesView = lazy(() => import("./components/AxialCodesView").then(m => ({ default: m.AxialCodesView })));
const DashboardView = lazy(() => import("./components/DashboardView").then(m => ({ default: m.DashboardView })));
const CompareView = lazy(() => import("./components/CompareView").then(m=>({default:m.CompareView})));
import type { DraftChart, SqlProgressEvent } from "./components/DashboardView";
import { QuailServerModal } from "./components/QuailServerModal";
const TraceReaderView = lazy(() => import("./components/TraceReaderView").then(m=>({default:m.TraceReaderView})));
import { TracesView } from "./components/TracesView";
import { UploadModal } from "./components/UploadModal";
import type { OpenCodeHit, OpenCodeSummary, TraceListResponse } from "./types";

type Tab = "traces" | "axial-codes" | "dashboard";

/** The open-coding gate puts {0} first. Keep the question on that same line so the SQL block stays readable. */
function tidyPromptSql(sql: string): string {
  return sql.replace(/\{0\}[ \t]*\n+[ \t]*/g, "{0} ");
}

function codeHits(oc: OpenCodeSummary): OpenCodeHit[] {
  if (oc.hits && oc.hits.length > 0) return oc.hits;
  if (oc.trace_ids && oc.trace_ids.length > 0) {
    return oc.trace_ids.map((trace_id) => ({
      trace_id,
      turn: trace_id === oc.sample_trace_id ? oc.sample_turn : null,
    }));
  }
  return [{ trace_id: oc.sample_trace_id, turn: oc.sample_turn }];
}

const initial = new URLSearchParams(location.search);
const initialDataset = initial.get("dataset") || "tau2bench";
const savedQueue = (dataset: string) => `autopsy:queue:${dataset}`;

export default function App() {
  const [datasets, setDatasets] = useState<Array<{ slug: string; trace_count: number }>>([]);
  const [dataset, setDataset] = useState(initialDataset);
  const [tab, setTab] = useState<Tab>((initial.get("tab") as Tab) || "traces");
  const [openTraceId, setOpenTraceId] = useState<string | null>(initial.get("trace"));
  const [focusTurn, setFocusTurn] = useState<number | null>(Number(initial.get("turn")) || null);
  const [codeWalk, setCodeWalk] = useState<{ code: string; index: number; hits: OpenCodeHit[] } | null>(null);
  const [comparePair, setComparePair] = useState<[string, string] | null>(initial.has("compare") ? initial.get("compare")!.split(",") as [string, string] : null);

  // Filters
  const [outcome, setOutcome] = useState(initial.get("outcome") || "all");
  const [axialCode, setAxialCode] = useState(initial.get("axialCode") || "all");
  const [reviewStatus, setReviewStatus] = useState(initial.get("reviewStatus") || "all");
  const [model, setModel] = useState(initial.get("model") || "all");
  const [search, setSearch] = useState(initial.get("search") || "");
  const [selectedRows, setSelectedRows] = useState<string[]>([]);

  // Data
  const [traceData, setTraceData] = useState<TraceListResponse | null>(null);
  const [openCodes, setOpenCodes] = useState<OpenCodeSummary[]>([]);
  const [liveDrawerOpen, setLiveDrawerOpen] = useState(false);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [gpuModalOpen, setGpuModalOpen] = useState(false);
  const [liveStatus, setLiveStatus] = useState<string>("idle");
  const [codingBusy, setCodingBusy] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);
  const [reviewTick, setReviewTick] = useState(0);
  const [activeRun, setActiveRun] = useState<{
    run_id: string;
    run_type: string;
    status: "running" | "succeeded" | "cancelled" | "failed";
    completed_rows: number;
    total_rows: number;
    phase?: string;
    sql_text?: string;
    error?: string;
    metrics?: {
      wall_s?: number;
      fresh_tokens?: number;
      cached_tokens?: number;
      usd_per_query?: number;
      backend?: string;
      model?: string;
    };
  } | null>(null);
  const [showRunSql, setShowRunSql] = useState(false);
  const [stoppingRun, setStoppingRun] = useState(false);
  const [health, setHealth] = useState<{
    backend: "quail-local" | "quail-flight" | "quail-modal-http" | "unconfigured";
    quail_endpoint: string;
    quail_model: string;
    quail_device: string;
  } | null>(null);
  const [draftCharts, setDraftCharts] = useState<DraftChart[]>([]);
  const [sqlProgress, setSqlProgress] = useState<SqlProgressEvent | null>(null);

  const loadDatasets = async () => {
    const res = await api.listDatasets();
    setDatasets(res.datasets);
    if (res.datasets.length > 0 && !res.datasets.some((d) => d.slug === dataset)) {
      setDataset(res.datasets[0].slug);
    }
  };

  const [grouping, setGrouping] = useState<{filter: string; sample?: ReviewQueue}>();
  const [offset, setOffset] = useState(Number(initial.get("offset")) || 0);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const [blind, setBlind] = useState(initial.has("blind"));
  const [queue, setQueue] = useState<ReviewQueue | null>(() =>
    initial.has("queue") ? JSON.parse(sessionStorage.getItem(savedQueue(initialDataset)) || "null") : null);
  const [ready, setReady] = useState(false);
  const tableY = useRef(0);
  const navigation = useRef(0);
  const filters = {outcome, model, axial_code: axialCode, review_status: reviewStatus, q: search};
  const queueIndex = queue?.hits.findIndex(h => h.trace_id === openTraceId) ?? -1;

  useEffect(() => {
    void loadDatasets().catch(e => setError(String(e))).finally(() => setReady(true));
    void api.getHealth().then(setHealth).catch(() => {});
    const pop = () => location.reload();
    window.addEventListener("popstate", pop);
    return () => window.removeEventListener("popstate", pop);
  }, []);

  useEffect(() => {
    if (!ready) return;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const tr = await api.listTraces(dataset, {...filters, offset}, controller.signal);
        if (!controller.signal.aborted) {
          if (!tr.rows.length && offset) setOffset(0);
          setTraceData(tr);
          if (!openTraceId) void import("./components/TraceReaderView");
        }
      } catch (e) {
        if (!controller.signal.aborted) setError(String(e));
      }
    }, search ? 180 : 0);
    return () => {clearTimeout(timer); controller.abort();};
  }, [ready, dataset, outcome, model, axialCode, reviewStatus, search, offset, refreshTick]);

  useEffect(() => {
    if (!ready) return;
    let active = true;
    api.listOpenCodes(dataset).then(res => {if (active) setOpenCodes(res.open_codes);})
      .catch(e => {if (active) setError(String(e));});
    return () => {active = false;};
  }, [ready, dataset, refreshTick]);

  useEffect(() => {
    if (!ready) return;
    const params = new URLSearchParams({dataset, tab});
    for (const [k,v] of Object.entries({outcome, model, axialCode, reviewStatus, search}))
      if (v && v !== "all") params.set(k, v);
    if (offset) params.set("offset", String(offset));
    if (openTraceId) {
      params.set("trace", openTraceId);
      if (focusTurn) params.set("turn", String(focusTurn));
      if (queueIndex >= 0) params.set("queue", "1");
    }
    if (comparePair) params.set("compare", comparePair.join(","));
    if (blind) params.set("blind", "1");
    const previous = new URLSearchParams(location.search);
    const enter = (openTraceId && !previous.has("trace")) || (comparePair && !previous.has("compare"));
    history[enter ? "pushState" : "replaceState"](null, "", `?${params}`);
  }, [ready, dataset, tab, offset, outcome, model, axialCode, reviewStatus, search, openTraceId, focusTurn, queueIndex, comparePair, blind]);

  useEffect(() => {
    if (queue && queueIndex >= 0) sessionStorage.setItem(savedQueue(dataset), JSON.stringify(queue));
  }, [queue, queueIndex, dataset]);

  function open(id: string, turn?: number | null) {
    if (!openTraceId) tableY.current = window.scrollY;
    setOpenTraceId(id);
    setFocusTurn(turn ?? null);
    setComparePair(null);
  }

  const startQueue: StartQueue = async (mode, source = "", seed = 42, size = 10) => {
    const ticket = ++navigation.current;
    setPending(true);
    setError("");
    try {
      const sampling = ["random","sample","unannotated","outliers"].includes(mode);
      const result = await api.queue(dataset, {mode, source, seed, size, ...(sampling ? filters : {})});
      if (ticket !== navigation.current) return;
      if (!result.hits.length) {
        setError(mode === "similar" ? "No related turns found. Add a specific tool or phrase to the note." :
          "No eligible traces. Try another sample or broaden your filters.");
        return;
      }
      setQueue(result);
      setCodeWalk(null);
      setBlind(sampling || ["audit", "estimate"].includes(mode));
      open(result.hits[0].trace_id, result.hits[0].turn);
    } catch (e) {
      setError(String(e));
    } finally {setPending(false);}
  };

  function reviewRound(batch: ReviewQueue) {
    const next = batch.hits.find(h => !h.verdict);
    if (!next) return;
    setLiveDrawerOpen(false);
    setActiveRun(null);
    setQueue(batch);
    setCodeWalk(null);
    setBlind(true);
    setTab("axial-codes");
    open(next.trace_id);
  }

  function groupNotes(filter: string, sample?: ReviewQueue) {
    back();
    setTab("axial-codes");
    setGrouping({filter, sample});
    requestAnimationFrame(() => window.scrollTo(0, 0));
  }

  function back() {
    navigation.current++;
    if (queue) setBlind(false);
    setOpenTraceId(null);
    setQueue(null);
    setCodeWalk(null);
    setRefreshTick(t => t + 1);
    requestAnimationFrame(() => window.scrollTo(0, tableY.current));
  }

  const listIndex = traceData?.rows.findIndex(r => r.trace_id === openTraceId) ?? -1;
  const cursor = queue && queueIndex >= 0 ? {label: "Review", index: queueIndex, total: queue.hits.length}
    : codeWalk ? {label: codeWalk.code, index: codeWalk.index, total: codeWalk.hits.length}
    : traceData && listIndex >= 0 ? {label: "Trace", index: offset + listIndex, total: traceData.total_count} : null;
  async function unreviewed(direction:number){
    if (!openTraceId) return;
    if (queue && queueIndex>=0) {
      for(let d=1;d<queue.hits.length;d++){
        const h=queue.hits[(queueIndex+direction*d+queue.hits.length)%queue.hits.length];
        if(!h.verdict){open(h.trace_id,h.turn);return;}
      }
      setError("All other traces in the queue have decisions.");return;
    }
    const ticket=++navigation.current;
    try{
      const result=await api.queue(dataset,{mode:direction>0?"next":"previous",source:openTraceId,...filters});
      if(ticket!==navigation.current)return;
      const hit=result.hits[0];
      if(!hit){setError("No unreviewed traces remain in the current filters.");return;}
      setCodeWalk(null);setOffset(Math.floor((hit.position||0)/100)*100);open(hit.trace_id);
    } catch(e){setError(String(e));}
  }
  async function step(delta: number) {
    if (!cursor || pending) return;
    const index = cursor.index + delta;
    if (index < 0 || index >= cursor.total) return;
    if (queue && queueIndex >= 0) {
      const h = queue.hits[index];
      open(h.trace_id, h.turn);
    } else if (codeWalk) {
      const h = codeWalk.hits[index];
      setCodeWalk({...codeWalk, index});
      open(h.trace_id, h.turn);
    } else if (traceData) {
      const target = Math.floor(index / traceData.limit) * traceData.limit;
      const ticket = ++navigation.current;
      try {
        const page = target === offset ? traceData : await api.listTraces(dataset, {...filters, offset: target});
        if (ticket!==navigation.current) return;
        setOffset(target);
        open(page.rows[index - target].trace_id);
      } catch (e) {setError(String(e));}
    }
  }

  function changeFilter(setter: (v:string) => void) {
    return (value:string) => {setSelectedRows([]); setOffset(0); setter(value);};
  }

  function switchDataset(slug: string) {
    navigation.current++;
    setDataset(slug); setGrouping(undefined);
    setBlind(false); setError(""); setPending(false);
    setTraceData(null);
    setOpenCodes([]);
    setSelectedRows([]);
    setQueue(null);
    setCodeWalk(null);
    setOffset(0);
    setModel("all"); setOutcome("all"); setReviewStatus("all"); setAxialCode("all"); setSearch("");
    setActiveRun(null); setCodingBusy(false); setDraftCharts([]); setSqlProgress(null);
    setComparePair(null); setOpenTraceId(null); setFocusTurn(null);
    setTab("traces");
    setRefreshTick(t => t + 1);
  }

  // Live SSE stream subscription + restore any in-flight Quail query on page load
  useEffect(() => {
    if (!ready) return;
    void api
      .getActiveRun(dataset)
      .then((res) => {
        if (res.active_run) {
          setActiveRun({
            ...res.active_run,
            status: "running",
          });
          setCodingBusy(true);
        }
      })
      .catch(() => {});

    const es = new EventSource(`/api/v1/datasets/${dataset}/events`);
    es.addEventListener("run_started", (ev) => {
      try {
        const d = JSON.parse((ev as MessageEvent).data) as {
          run_id?: string;
          run_type?: string;
          total_rows?: number;
          sql_text?: string;
        };
        setCodingBusy(true);
        setStoppingRun(false);
        setActiveRun({
          run_id: d.run_id ?? "",
          run_type: d.run_type ?? "open_code",
          status: "running",
          completed_rows: 0,
          total_rows: d.total_rows ?? 0,
          sql_text: d.sql_text,
        });
        setLiveStatus(`coding 0 / ${d.total_rows ?? "?"} traces…`);
      } catch {
        setLiveStatus("coding…");
      }
    });
    let refreshTimer = 0;
    const onProgress = (ev: Event) => {
      try {
        const d = JSON.parse((ev as MessageEvent).data) as {
          run_id?: string;
          run_type?: string;
          completed_rows?: number;
          total_rows?: number;
          phase?: string;
          metrics?: {
            wall_s?: number;
            fresh_tokens?: number;
            cached_tokens?: number;
            usd_per_query?: number;
            backend?: string;
            model?: string;
          };
        };
        setCodingBusy(true);
        setActiveRun((prev) => ({
          run_id: d.run_id ?? prev?.run_id ?? "",
          run_type: d.run_type ?? prev?.run_type ?? "open_code",
          status: "running",
          completed_rows: d.completed_rows ?? prev?.completed_rows ?? 0,
          total_rows: d.total_rows ?? prev?.total_rows ?? 0,
          phase: d.phase ?? prev?.phase,
          sql_text: prev?.sql_text,
          metrics: d.metrics ?? prev?.metrics,
        }));
        setLiveStatus(`streaming ${d.completed_rows ?? 0} / ${d.total_rows ?? "?"} traces…`);
      } catch {
        setLiveStatus("streaming codes…");
      }
      if (ev.type === "code_batch" && !refreshTimer) {
        refreshTimer = window.setTimeout(() => {refreshTimer = 0; setRefreshTick(t => t+1);}, 1200);
      }
    };
    es.addEventListener("code_batch", onProgress);
    es.addEventListener("run_progress", onProgress);
    es.addEventListener("run_completed", (ev) => {
      try {
        const d = JSON.parse((ev as MessageEvent).data) as {
          run_id?: string;
          run_type?: string;
          completed_rows?: number;
          total_rows?: number;
          metrics?: {
            wall_s?: number;
            fresh_tokens?: number;
            cached_tokens?: number;
            usd_per_query?: number;
            backend?: string;
            model?: string;
          };
        };
        setActiveRun((prev) => ({
          run_id: d.run_id ?? prev?.run_id ?? "",
          run_type: d.run_type ?? prev?.run_type ?? "open_code",
          status: "succeeded",
          completed_rows: d.completed_rows ?? prev?.completed_rows ?? 0,
          total_rows: d.total_rows ?? prev?.total_rows ?? d.completed_rows ?? 0,
          sql_text: prev?.sql_text,
          metrics: d.metrics ?? prev?.metrics,
        }));
        setLiveStatus(`coded ${d.completed_rows ?? 0} traces, up to date`);
      } catch {
        setLiveStatus("up to date");
      }
      setCodingBusy(false);
      setStoppingRun(false);
      setRefreshTick((t) => t + 1);
    });
    es.addEventListener("run_cancelled", (ev) => {
      try {
        const d = JSON.parse((ev as MessageEvent).data) as {
          run_id?: string;
          run_type?: string;
          completed_rows?: number;
          total_rows?: number;
        };
        setActiveRun((prev) => ({
          run_id: d.run_id ?? prev?.run_id ?? "",
          run_type: d.run_type ?? prev?.run_type ?? "open_code",
          status: "cancelled",
          completed_rows: d.completed_rows ?? prev?.completed_rows ?? 0,
          total_rows: d.total_rows ?? prev?.total_rows ?? 0,
          sql_text: prev?.sql_text,
          metrics: prev?.metrics,
        }));
        setLiveStatus(`stopped at ${d.completed_rows ?? 0} / ${d.total_rows ?? "?"} traces`);
      } catch {
        setLiveStatus("stopped");
      }
      setCodingBusy(false);
      setStoppingRun(false);
      setRefreshTick((t) => t + 1);
    });
    es.addEventListener("run_failed", (ev) => {
      try {
        const d = JSON.parse((ev as MessageEvent).data) as { error?: string; run_id?: string; run_type?: string };
        setActiveRun((prev) => ({
          run_id: d.run_id ?? prev?.run_id ?? "",
          run_type: d.run_type ?? prev?.run_type ?? "open_code",
          status: "failed",
          completed_rows: prev?.completed_rows ?? 0,
          total_rows: prev?.total_rows ?? 0,
          sql_text: prev?.sql_text,
          error: d.error ?? "Quail query failed",
        }));
        setLiveStatus(`failed: ${d.error ?? "unknown error"}`);
      } catch {
        setLiveStatus("failed");
      }
      setCodingBusy(false);
      setStoppingRun(false);
      setRefreshTick((t) => t + 1);
    });
    es.addEventListener("axial_applied", () => setRefreshTick((t) => t + 1));
    es.addEventListener("codes_reviewed", () => {
      setRefreshTick((t) => t + 1);
      setReviewTick((t) => t + 1);
    });
    es.addEventListener("traces_imported", () => setRefreshTick((t) => t + 1));
    es.addEventListener("chart_pinned", () => setRefreshTick((t) => t + 1));
    es.addEventListener("chart_unpinned", () => setRefreshTick((t) => t + 1));
    es.addEventListener("sql_progress", (ev) => {
      try {
        const d = JSON.parse((ev as MessageEvent).data) as SqlProgressEvent;
        setSqlProgress(d);
      } catch {
        // ignore malformed sql_progress event
      }
    });
    es.addEventListener("ui_focus", (ev) => {
      try {
        const focus = JSON.parse((ev as MessageEvent).data) as {
          tab?: Tab | "agent";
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
          const ch = focus.preview_chart;
          setDraftCharts((prev) => {
            const spec = JSON.stringify(ch.mosaic_spec);
            if (prev.some((p) => p.title === ch.title && JSON.stringify(p.mosaic_spec) === spec)) return prev;
            return [{ id: `draft_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`, ...ch }, ...prev];
          });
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
          setTab(focus.tab === "agent" ? "dashboard" : focus.tab);
          setOpenTraceId(null);
          setComparePair(null);
        }
      } catch {
        // ignore malformed focus event
      }
    });
    return () => {es.close(); clearTimeout(refreshTimer);};
  }, [dataset, ready]);

  // Poll fallback while an open-coding run is active so progress never stalls on tab switches/reconnects
  useEffect(() => {
    if (activeRun?.status !== "running") return;
    const poll = window.setInterval(() => {
      void api
        .getActiveRun(dataset)
        .then((res) => {
          if (res.active_run) {
            setActiveRun((prev) => ({
              ...res.active_run!,
              status: "running",
              sql_text: res.active_run!.sql_text ?? prev?.sql_text,
            }));
          } else {
            setActiveRun(prev=>prev?.status==="running" ? null : prev);
            setCodingBusy(false);
            setRefreshTick((t) => t + 1);
          }
        })
        .catch(() => {});
    }, 2000);
    return () => window.clearInterval(poll);
  }, [dataset, activeRun?.status]);

  const handleLoadWildClaw = async () => {
    setLiveStatus("downloading WildClawBench from Hugging Face…");
    await api.importWildClaw(dataset);
    await loadDatasets();
    setLiveStatus("loaded WildClawBench");
    setRefreshTick((t) => t + 1);
  };

  const handleStartCoding = async () => {
    if (health?.backend === "unconfigured") {
      setGpuModalOpen(true);
      return;
    }
    setCodingBusy(true);
    setStoppingRun(false);
    setLiveStatus("starting Quail open coding…");
    setLiveDrawerOpen(true);
    try {
      const preview = await api.startOpenCoding(dataset, "open_code_uncoded", true);
      if (!preview.total_rows || !confirm(`Send ${preview.windows} windows from ${preview.total_rows} traces to ${health?.backend} for Quail coding? ${costPreview(preview)}`)) {
        setLiveStatus(preview.total_rows ? "Cancelled before execution" : "No uncoded traces remain.");
        setCodingBusy(false);
        return;
      }
      const run = await api.startOpenCoding(dataset);
      if (run.status === "empty") setCodingBusy(false);
    } catch (err) {
      setLiveStatus(`error: ${err instanceof Error ? err.message : String(err)}`);
      setCodingBusy(false);
    }
  };

  const handleStopRun = async () => {
    setStoppingRun(true);
    setLiveStatus("cancelling Quail query…");
    try {
      await api.cancelRun(dataset);
      setActiveRun((prev) => (prev && prev.status === "running" ? { ...prev, status: "cancelled" } : prev));
      setCodingBusy(false);
    } catch (err) {
      setLiveStatus(`cancel error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setStoppingRun(false);
    }
  };

  const handleBulkAccept = async (traceIds: string[]) => {
    await api.reviewOpenCodes(dataset, { trace_ids: traceIds, status: "accepted" });
    setSelectedRows([]);
    setRefreshTick((t) => t + 1);
  };

  const handleBulkDismiss = async (traceIds: string[]) => {
    await api.reviewOpenCodes(dataset, { trace_ids: traceIds, status: "dismissed" });
    setSelectedRows([]);
    setRefreshTick((t) => t + 1);
  };

  const handleAcceptOpenCodeGroup = async (rawCode: string) => {
    await api.reviewOpenCodes(dataset, { raw_code: rawCode, status: "accepted" });
    setRefreshTick((t) => t + 1);
  };

  const handleDismissOpenCodeGroup = async (rawCode: string) => {
    await api.reviewOpenCodes(dataset, { raw_code: rawCode, status: "dismissed" });
    setRefreshTick((t) => t + 1);
  };

  const handleClearOpenCodes = async (onlyAiDrafts: boolean) => {
    const label = onlyAiDrafts
      ? `Reject all unaccepted AI-generated open codes in "${dataset}"? (Accepted codes and human notes are kept.)`
      : `Clear ALL open codes in "${dataset}"? (Your human notes are kept.)`;
    if (!window.confirm(label)) return;
    const res = await api.clearOpenCodes(dataset, onlyAiDrafts);
    setLiveStatus(
      onlyAiDrafts
        ? `rejected ${res.cleared} AI draft codes`
        : `cleared ${res.cleared} open codes`,
    );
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
          : `/d/${dataset}/traces`;

  return (
    <div className="app-shell">
      <header className="app-header">
        <span className="brand-mark">autopsy</span>
        <span className="soft">/</span>
        <select
          className="dataset-select"
          value={dataset}
          onChange={(e) => {
            switchDataset(e.target.value);
          }}
        >
          {datasets.length === 0 && <option value="tau2bench">tau2bench</option>}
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
          <button
            className="btn btn-sm"
            onClick={() => setGpuModalOpen(true)}
            title={
              health.backend === "unconfigured"
                ? "Click to start a Modal H100 GPU or connect a remote Quail server."
                : `Connected to Quail GPU (${health.backend}): ${health.quail_endpoint || health.quail_device}. Click to manage.`
            }
            style={{
              background: health.backend === "unconfigured" ? "#fef3c7" : "#dcfce7",
              color: health.backend === "unconfigured" ? "#92400e" : "#166534",
              borderColor: health.backend === "unconfigured" ? "#fde68a" : "#bbf7d0",
              fontSize: 11.5,
            }}
          >
            {health.backend === "unconfigured"
              ? "Start / connect Quail GPU"
              : `Quail GPU (${health.quail_model})`}
          </button>
        )}
        {codingBusy ? (
          <button
            className="btn btn-sm"
            disabled={stoppingRun}
            onClick={() => void handleStopRun()}
            style={{
              background: "#c41230",
              color: "#fff",
              borderColor: "#c41230",
            }}
          >
            {stoppingRun ? "Stopping…" : "Stop Quail query"}
          </button>
        ) : (
          <button className="btn btn-sm" onClick={() => {
            back(); setComparePair(null); setTab("axial-codes"); setLiveDrawerOpen(false);
            requestAnimationFrame(()=>window.scrollTo(0,0));
          }}>
            Assisted open coding
          </button>
        )}
        <button
          className={`btn btn-sm ${liveDrawerOpen ? "btn-primary" : "btn-ghost"}`}
          onClick={() => setLiveDrawerOpen(!liveDrawerOpen)}
        >
          AI drafts ({openCodes.length})
        </button>
      </header>

      <nav className="tab-bar">
        <button
          className={`tab-btn ${tab === "traces" && !openTraceId && !comparePair ? "active" : ""}`}
          onClick={() => { navigation.current++; if (queue) setBlind(false); setQueue(null); setCodeWalk(null); setTab("traces"); setOpenTraceId(null); setComparePair(null); }}
        >
          Traces ({traceData?.total_dataset_traces ?? 0})
        </button>
        <button
          className={`tab-btn ${tab === "axial-codes" && !openTraceId && !comparePair ? "active" : ""}`}
          onClick={() => { navigation.current++; if (queue) setBlind(false); setQueue(null); setCodeWalk(null); setTab("axial-codes"); setOpenTraceId(null); setComparePair(null); }}
        >
          Axial Codes ({traceData?.filters.axial_codes.length ?? 0})
        </button>
        <button
          className={`tab-btn ${tab === "dashboard" && !openTraceId && !comparePair ? "active" : ""}`}
          onClick={() => { navigation.current++; if (queue) setBlind(false); setQueue(null); setCodeWalk(null); setTab("dashboard"); setOpenTraceId(null); setComparePair(null); }}
        >
          Dashboard &amp; Agent{draftCharts.length > 0 ? ` (${draftCharts.length})` : ""}
        </button>
        <span className="url-pill">{activeUrl}</span>
      </nav>

      {activeRun && (
        <div
          style={{
            marginBottom: 12,
            padding: "9px 14px",
            borderRadius: 6,
            border: "1px solid var(--border)",
            background:
              activeRun.status === "failed"
                ? "#fef2f2"
                : activeRun.status === "cancelled"
                  ? "#fffbeb"
                  : "var(--surface-muted)",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
            <strong className="mono" style={{ fontSize: 12, color: "var(--ink-em)" }}>
              {activeRun.status === "running"
                ? `Quail ${activeRun.run_type.replaceAll("_", " ")} running`
                : activeRun.status === "succeeded"
                  ? `Quail ${activeRun.run_type.replaceAll("_", " ")} finished`
                  : activeRun.status === "cancelled"
                    ? `Quail ${activeRun.run_type.replaceAll("_", " ")} stopped`
                    : `Quail ${activeRun.run_type.replaceAll("_", " ")} failed`}
            </strong>
            <span className="mono muted meta-inline" style={{ fontSize: 12 }}>
              <span>
                {activeRun.completed_rows} / {activeRun.total_rows} traces (
                {activeRun.total_rows > 0
                  ? Math.min(100, Math.round((activeRun.completed_rows / activeRun.total_rows) * 100))
                  : 0}
                %)
              </span>
              {activeRun.status === "running" && activeRun.phase && <span>{activeRun.phase}</span>}
            </span>
            {activeRun.metrics?.wall_s !== undefined && (
              <span className="mono muted" style={{ fontSize: 11.5 }}>
                {activeRun.metrics.wall_s.toFixed(1)}s
              </span>
            )}
            {activeRun.metrics?.fresh_tokens !== undefined && (
              <span className="mono muted meta-inline" style={{ fontSize: 11.5 }}>
                <span>{activeRun.metrics.fresh_tokens.toLocaleString()} fresh tok</span>
                {activeRun.metrics.cached_tokens ? (
                  <span>{activeRun.metrics.cached_tokens.toLocaleString()} KV cached</span>
                ) : null}
              </span>
            )}
            {activeRun.metrics?.usd_per_query !== undefined && (
              <span className="mono muted" style={{ fontSize: 11.5 }}>
                ${activeRun.metrics.usd_per_query.toFixed(4)}
              </span>
            )}
            {activeRun.error && (
              <span className="mono" style={{ fontSize: 11.5, color: "#b91c1c" }}>
                {activeRun.error}
              </span>
            )}
            <div style={{ flex: 1 }} />
            {activeRun.sql_text && (
              <button
                className="btn btn-sm btn-ghost"
                onClick={() => setShowRunSql((s) => !s)}
                style={{ fontSize: 11 }}
              >
                {showRunSql ? "Hide SQL" : "Inspect SQL"}
              </button>
            )}
            {activeRun.status === "running" ? (
              <button
                className="btn btn-sm"
                disabled={stoppingRun}
                onClick={() => void handleStopRun()}
                style={{
                  background: "#c41230",
                  color: "#fff",
                  borderColor: "#c41230",
                  fontSize: 11.5,
                }}
              >
                {stoppingRun ? "Stopping…" : "Stop"}
              </button>
            ) : (
              <button
                className="btn btn-sm btn-ghost"
                onClick={() => {
                  setActiveRun(null);
                  setShowRunSql(false);
                }}
                style={{ fontSize: 11 }}
              >
                Dismiss
              </button>
            )}
          </div>
          <div
            style={{
              marginTop: 7,
              height: 5,
              width: "100%",
              background: "rgba(0,0,0,0.08)",
              borderRadius: 99,
              overflow: "hidden",
            }}
          >
            <div
              className={
                activeRun.status === "running" && activeRun.completed_rows === 0 ? "run-bar-wait" : undefined
              }
              style={{
                height: "100%",
                width:
                  activeRun.status === "running" && activeRun.completed_rows === 0
                    ? undefined
                    : `${
                        activeRun.total_rows > 0
                          ? Math.min(100, Math.round((activeRun.completed_rows / activeRun.total_rows) * 100))
                          : activeRun.status === "succeeded"
                            ? 100
                            : 15
                      }%`,
                background:
                  activeRun.status === "failed"
                    ? "#b91c1c"
                    : activeRun.status === "cancelled"
                      ? "#d97706"
                      : activeRun.status === "succeeded"
                        ? "#137a45"
                        : "#c41230",
                transition: "width 180ms ease",
              }}
            />
          </div>
          {showRunSql && activeRun.sql_text && (
            <pre
              className="mono"
              style={{
                marginTop: 8,
                marginBottom: 0,
                padding: 8,
                fontSize: 11,
                background: "var(--surface)",
                border: "1px solid var(--border)",
                borderRadius: 4,
                overflowX: "auto",
                whiteSpace: "pre-wrap",
              }}
            >
              {tidyPromptSql(activeRun.sql_text)}
            </pre>
          )}
        </div>
      )}

      <div className={liveDrawerOpen && tab !== "dashboard" ? "two-col-main" : ""}>
        <div style={{ minWidth: 0 }}>
          {pending && <p role="status">Finding traces…</p>}
          {error && <div role="alert" className="callout">{error} <button className="btn btn-sm" onClick={() => setError("")}>Dismiss</button></div>}
          <Suspense fallback={<p>Loading view…</p>}>
          {comparePair ? (
            <CompareView
              dataset={dataset}
              leftId={comparePair[0]}
              rightId={comparePair[1]}
              onBack={() => setComparePair(null)}
            />
          ) : openTraceId ? (
            <TraceReaderView
              rows={traceData?.dataset === dataset ? traceData.rows : undefined}
              onGroup={groupNotes}
              review={queue && queueIndex >= 0 && !comparePair &&
            <ReviewBar key={openTraceId} dataset={dataset} queue={queue} index={queueIndex} blind={blind}
              update={setQueue} next={() => void step(1)} finish={back} group={() => queue.mode === "round" ? back() : groupNotes("", queue)} />}
              dataset={dataset}
              traceId={openTraceId}
              reloadKey={reviewTick}
              initialFocusTurn={focusTurn}
              key={dataset + openTraceId}
              codeCursor={cursor}
              onUnreviewed={unreviewed}
              onCodeStep={step}
              independent={queue?.mode === "round"} blind={blind} setBlind={setBlind}
              startQueue={startQueue}
              onBack={back}
              onOpenTrace={(id,t) => {setQueue(null); setCodeWalk(null); open(id,t);}}
              onStartCompare={(l,r) => setComparePair([l,r])}
            />
          ) : tab === "traces" ? (
            <TracesView
              dataset={dataset}
              data={traceData}
              startQueue={startQueue}
              onPage={value => { setSelectedRows([]); setOffset(value); window.scrollTo(0,0); }}
              outcome={outcome}
              setOutcome={changeFilter(setOutcome)}
              axialCode={axialCode}
              setAxialCode={changeFilter(setAxialCode)}
              reviewStatus={reviewStatus}
              setReviewStatus={changeFilter(setReviewStatus)}
              model={model}
              setModel={changeFilter(setModel)}
              search={search}
              setSearch={changeFilter(setSearch)}
              selectedRows={selectedRows}
              onToggleRow={(id, checked) =>
                setSelectedRows((prev) =>
                  checked ? [...prev.filter((x) => x !== id), id] : prev.filter((x) => x !== id),
                )
              }
              onClearSelection={() => setSelectedRows([])}
              onBulkAccept={(ids) => void handleBulkAccept(ids)}
              onBulkDismiss={(ids) => void handleBulkDismiss(ids)}
              onOpenTrace={(id,t) => {setQueue(null); setCodeWalk(null); open(id,t);}}
              onStartCompare={(l, r) => setComparePair([l, r])}
            />
          ) : tab === "axial-codes" ? (
            <AxialCodesView key={dataset + (activeRun?.status === "succeeded" ? activeRun.run_id : "")}
              review={reviewRound} regroup={q=>setGrouping({filter:"",sample:q})}
              running={codingBusy} legacy={handleStartCoding}
              groupFilter={grouping?.filter} sample={grouping?.sample} onCloseGroup={()=>setGrouping(undefined)}
              dataset={dataset}
              startQueue={startQueue}
              totalTraces={traceData?.total_dataset_traces ?? 0}
              onJumpToAxialFilter={(slug) => {
                setOffset(0); setAxialCode(slug);
                setTab("traces");
              }}
            />
          ) : (
            <DashboardView
              dataset={dataset}
              key={dataset}
              currentUrl={activeUrl}
              draftCharts={draftCharts}
              onDismissDraft={(id) => setDraftCharts((prev) => prev.filter((c) => c.id !== id))}
              onPreviewChart={(chart) =>
                setDraftCharts((prev) => {
                  const spec = JSON.stringify(chart.mosaic_spec);
                  if (prev.some((p) => p.title === chart.title && JSON.stringify(p.mosaic_spec) === spec)) return prev;
                  return [{ id: `draft_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`, ...chart }, ...prev];
                })
              }
              sqlProgress={sqlProgress}
              onDismissSqlProgress={() => setSqlProgress(null)}
            />
          )}
          </Suspense>
        </div>

        {liveDrawerOpen && tab !== "dashboard" && (
          <aside className="side-pane">
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 8 }}>
              <h3 className="serif" style={{ margin: 0, fontSize: 16 }}>
                AI drafts
              </h3>
              <button className="btn btn-sm btn-ghost" onClick={() => setLiveDrawerOpen(false)}>
                Close
              </button>
            </div>
            <div className="mono muted" style={{ fontSize: 11.5, marginBottom: 10 }}>
              status: {liveStatus}
            </div>
            {openCodes.length > 0 && (
              <div style={{ display: "flex", gap: 6, marginBottom: 12 }}>
                <button
                  className="btn btn-sm"
                  style={{ flex: 1, justifyContent: "center", fontSize: 11 }}
                  title="Dismiss all unaccepted AI drafts (keeps accepted codes and notes)"
                  onClick={() => void handleClearOpenCodes(true)}
                >
                  Reject AI drafts
                </button>
                <button
                  className="btn btn-sm btn-ghost"
                  style={{ fontSize: 11, color: "var(--crimson)" }}
                  title="Clear all AI drafts and accepted codes (keeps notes)"
                  onClick={() => void handleClearOpenCodes(false)}
                >
                  Clear all
                </button>
              </div>
            )}
            {openCodes.length === 0 ? (
              <p className="muted" style={{ fontSize: 12.5 }}>
                No AI drafts yet. Run Quail open coding or group your notes in Axial Codes.
              </p>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                {openCodes.map((oc) => (
                    <div
                      key={oc.raw_code}
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "center",
                        gap: 6,
                        padding: "7px 9px",
                        border: `1px solid ${codeWalk?.code === oc.raw_code ? "var(--crimson)" : "var(--border)"}`,
                        borderRadius: 5,
                        background: "var(--surface)",
                        minWidth: 0,
                      }}
                    >
                    <button
                      className="btn-ghost mono"
                      style={{
                        flex: 1,
                        minWidth: 0,
                        padding: 0,
                        border: 0,
                        fontSize: 12,
                        lineHeight: 1.35,
                        textAlign: "left",
                        cursor: "pointer",
                        color: "var(--ink-em)",
                        overflowWrap: "anywhere",
                        wordBreak: "break-word",
                      }}
                      onClick={() => {
                        const hits = codeHits(oc);
                        const hit = hits[0];
                        setQueue(null);
                        setCodeWalk({ code: oc.raw_code, index: 0, hits });
                        setOpenTraceId(hit.trace_id);
                        setFocusTurn(hit.turn ?? null);
                        setComparePair(null);
                        setTab("traces");
                      }}
                    >
                      {oc.raw_code}{" "}
                      <span className="muted" style={{ whiteSpace: "nowrap" }}>
                        ({oc.count})
                      </span>
                    </button>
                    {(oc.accepted_count ?? 0) >= oc.count && oc.count > 0 ? (
                      <span
                        className="mono"
                        style={{ flexShrink: 0, fontSize: 11, color: "var(--pass)", fontWeight: 600 }}
                      >
                        Accepted
                      </span>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-sm"
                        style={{
                          flexShrink: 0,
                          whiteSpace: "nowrap",
                          height: 24,
                          padding: "0 7px",
                          fontSize: 11,
                        }}
                        onClick={() => void handleAcceptOpenCodeGroup(oc.raw_code)}
                      >
                        Accept
                        {(oc.accepted_count ?? 0) > 0 ? ` ${oc.count - (oc.accepted_count ?? 0)}` : ""}
                      </button>
                    )}
                    <button
                      className="btn btn-sm btn-ghost"
                      title={`Reject "${oc.raw_code}" across all ${oc.count} traces`}
                      style={{
                        flexShrink: 0,
                        height: 24,
                        padding: "0 5px",
                        fontSize: 12,
                        color: "var(--ink-soft)",
                      }}
                      onClick={() => void handleDismissOpenCodeGroup(oc.raw_code)}
                    >
                      &times;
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
            switchDataset(slug);
            void api.listDatasets().then(res => setDatasets(res.datasets));
          }}
        />
      )}

      <QuailServerModal
        open={gpuModalOpen}
        onClose={() => setGpuModalOpen(false)}
        onUpdated={() => {
          void api.getHealth().then(setHealth).catch(() => {});
        }}
      />
    </div>
  );
}
