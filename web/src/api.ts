import type {
  AnnotationItem,
  ReviewQueue,
  CodingRound,
  AxialCodeItem,
  ChartSpec,
  ComparePayload,
  OpenCodeSummary,
  PinnedChart,
  TraceDetail,
  TraceListResponse,
} from "./types";

async function req<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  if (!res.ok) {
    const txt = await res.text();
    if (res.headers.get("content-type")?.includes("application/json")) {
      const reason = JSON.parse(txt).detail;
      if (typeof reason === "string") throw new Error(reason);
    }
    throw new Error(`${res.status}: ${txt}`);
  }
  return res.json() as Promise<T>;
}

type Estimate = {estimated_tokens:number; estimated_usd:number};

export function costPreview(estimate: Estimate) {
  return `Rough input estimate: ${estimate.estimated_tokens.toLocaleString()} tokens. Compute ~$${estimate.estimated_usd.toFixed(5)} assuming 125k tokens/s at $3.10/h. Excludes startup, output and repeated calls. Actual charges vary.`;
}

export const api = {
  draft: async(dataset:string,provider:string,message:string,signal:AbortSignal):Promise<string>=>{
      const response = await fetch(
        `/api/v1/datasets/${dataset}/agent/chat/stream`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: signal,
          body: JSON.stringify({ provider, message }),
        },
      );
      if (!response.ok) throw new Error(await response.text());
      const events = (await response.text())
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      const failure = events.find((e) => e.type === "error");
      if (failure || !events.some((e) => e.type === "done"))
        throw new Error(failure?.error || "Interrupted draft");
      return (
        events
          .filter((e) => e.type === "delta")
          .map((e) => e.text)
          .join("")
          .trim()
      );
  },
  getHealth: () =>
    req<{
      status: string;
      storage_uri: string;
      backend: "quail-local" | "quail-flight" | "quail-modal-http" | "unconfigured";
      quail_endpoint: string;
      quail_model: string;
      quail_device: string;
    }>("/api/health"),

  getQuailStatus: () =>
    req<{
      backend: "quail-local" | "quail-flight" | "quail-modal-http" | "unconfigured";
      endpoint: string;
      model: string;
      device: string;
      has_token: boolean;
      modal_cli_available: boolean;
      modal_worker_present: boolean;
      deploy: {
        status: "idle" | "deploying" | "warming" | "ready" | "failed" | "stopping";
        url: string;
        error: string;
        logs: string[];
      };
    }>("/api/v1/quail/status"),

  connectQuail: (body: { endpoint: string; token?: string; model?: string; device?: string; warm?: boolean }) =>
    req<{
      backend: string;
      endpoint: string;
      model: string;
      device: string;
      probe?: { ok: boolean; error?: string; health?: Record<string, unknown> };
    }>("/api/v1/quail/connect", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),

  disconnectQuail: () =>
    req<{ backend: string; endpoint: string }>("/api/v1/quail/disconnect", { method: "POST" }),

  deployModalGpu: (body?: { token?: string; model?: string }) =>
    req<{ status: string; logs: string[] }>("/api/v1/quail/deploy-modal", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body ?? {}),
    }),

  stopModalGpu: () =>
    req<{ stopped: boolean; output: string; backend: string }>("/api/v1/quail/stop-modal", {
      method: "POST",
    }),

  listDatasets: () => req<{ datasets: Array<{ slug: string; trace_count: number; note_count: number; axial_code_count: number }> }>("/d.json"),

  seedDemo: (dataset: string) =>
    req<{ dataset: string; imported_traces: number }>(`/api/v1/datasets/${dataset}/seed-demo`, { method: "POST" }),

  importWildClaw: (dataset: string, runs?: string[], maxTasksPerRun = 20) =>
    req<{ dataset: string; imported_traces: number; imported_spans: number; runs: string[] }>(
      `/api/v1/datasets/${dataset}/import-wildclaw`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          runs: runs ?? ["openclaw-qwen3.8-27b", "openclaw-claude-fable-5", "openclaw-gpt-5.6-sol"],
          max_tasks_per_run: maxTasksPerRun,
        }),
      },
    ),

  importFiles: async (dataset: string, files: File[], scrubSecrets = true) => {
    const fd = new FormData();
    for (const f of files) {
      fd.append("files", f);
    }
    return req<{
      files_processed: number;
      formats: string[];
      imported_traces: number;
      skipped_duplicates: number;
      imported_spans: number;
    }>(`/api/v1/datasets/${dataset}/import?scrub_secrets=${scrubSecrets}`, { method: "POST", body: fd });
  },

  listTraces: (
    dataset: string,
    params: {
      outcome?: string;
      model?: string;
      axial_code?: string;
      open_code_state?: string;
      review_status?: string;
      q?: string;
      offset?: number;
    },
    signal?: AbortSignal,
  ) => {
    const sp = new URLSearchParams();
    if (params.outcome && params.outcome !== "all") sp.set("outcome", params.outcome);
    if (params.model && params.model !== "all") sp.set("model", params.model);
    if (params.axial_code && params.axial_code !== "all") sp.set("axial_code", params.axial_code);
    if (params.open_code_state && params.open_code_state !== "all") sp.set("open_code_state", params.open_code_state);
    if (params.review_status && params.review_status !== "all") sp.set("review_status", params.review_status);
    if (params.q?.trim()) sp.set("q", params.q.trim());
    if (params.offset) sp.set("offset", String(params.offset));
    const qs = sp.toString();
    return req<TraceListResponse>(`/d/${dataset}/traces.json${qs ? `?${qs}` : ""}`, { signal });
  },

  recordTraceView: (dataset: string, traceId: string) =>
    req<{ trace_id: string; human_views: number }>(`/api/v1/datasets/${dataset}/traces/${traceId}/view`, {
      method: "POST",
    }),

  reviewOpenCodes: (
    dataset: string,
    body: { trace_ids?: string[]; raw_code?: string; status: "accepted" | "dismissed" | "ai_draft" },
  ) =>
    req<{ updated: number; status: string }>(`/api/v1/datasets/${dataset}/codes/review`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ trace_ids: body.trace_ids ?? [], raw_code: body.raw_code ?? null, status: body.status }),
    }),

  getTrace: (dataset: string, traceId: string) => req<TraceDetail>(`/d/${dataset}/traces/${traceId}.json`),

  compareTraces: (dataset: string, leftId: string, rightId: string) =>
    req<ComparePayload>(`/d/${dataset}/compare/${leftId}/${rightId}.json`),

  runSemanticDivergence: (dataset: string, leftId?: string, rightId?: string,dry=false) => {
    const sp = new URLSearchParams();
    if(dry)sp.set("dry_run","true");
    if (leftId) sp.set("left_id", leftId);
    if (rightId) sp.set("right_id", rightId);
    return req<Estimate & { comparisons: Array<{ divergence_summary: string }> }>(
      `/api/v1/datasets/${dataset}/compare/divergence?${sp.toString()}`,
      { method: "POST" },
    );
  },

  listAnnotations: (dataset: string) =>
    req<{ annotations: AnnotationItem[] }>(`/d/${dataset}/annotations.json`),

  addAnnotation: (
    dataset: string,
    traceId: string,
    noteText: string,
    turnNumber = 0,
    quoted_excerpt = "",
    suggested_code = "",
    is_exemplar = false,
    related_turns: number[] = [],
    related_notes: string[] = [],
    trigger_rerun?: boolean,
  ) =>
    req<AnnotationItem>(`/api/v1/datasets/${dataset}/annotations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        trace_id: traceId,
        note_text: noteText,
        turn_number: turnNumber,
        quoted_excerpt,
        suggested_code,
        is_exemplar,
        related_turns,
        related_notes,
        trigger_rerun,
      }),
    }),

  editAnnotation: (dataset: string, id: string, patch: Partial<AnnotationItem>) =>
    req<AnnotationItem>(`/api/v1/datasets/${dataset}/annotations/${id}`, {
      method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(patch),
    }),

  discovery: (dataset:string) =>
    req<{reviewed:number;labeled:number;labels:[string,number][];windows:Array<{traces:number;new_labels:string[]}>}>(`/d/${dataset}/discovery.json`),

  queue: (dataset: string, body: object) =>
    req<ReviewQueue>(`/api/v1/datasets/${dataset}/queue`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    }),

  assess: (dataset: string, body: object) =>
    req(`/api/v1/datasets/${dataset}/assessments`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    }),

  createCategory: (dataset: string, body: object) =>
    req<AxialCodeItem>(`/api/v1/datasets/${dataset}/axial-codes`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    }),

  deleteAnnotation: (dataset: string, annotationId: string, triggerRerun = true) =>
    req<{ deleted: boolean }>(`/api/v1/datasets/${dataset}/annotations/${annotationId}?trigger_rerun=${triggerRerun}`, { method: "DELETE" }),

  promptPreview: (dataset: string) =>
    req<{ instruction_text: string; compiled_sql: string; explain: { estimated_wall_s: number; estimated_usd: number; model: string } }>(
      `/api/v1/datasets/${dataset}/prompt-preview`,
    ),

  codingRound: (dataset:string, action = "") =>
    req<CodingRound>(`/api/v1/datasets/${dataset}/round${action}`, {method:action ? "POST" : "GET"}),

  assisted: (dataset:string, examples:string[], previewId = "") =>
    req<Estimate & {preview_id:string;instruction:string;backend:string;model:string;windows:number;total_rows:number}>(
      `/api/v1/datasets/${dataset}/runs`, {
        method:"POST", headers:{"Content-Type":"application/json"},
        body: JSON.stringify({run_type:"assisted", dry_run:!previewId, example_ids:examples, preview_id:previewId}),
      }),

  startOpenCoding: (dataset: string, runType: "open_code_uncoded" | "open_code_refresh" = "open_code_uncoded", dry_run = false) =>
    req<Estimate & { run_id: string; total_rows: number; estimated_tokens: number; windows: number; status: string }>(`/api/v1/datasets/${dataset}/runs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ run_type: runType, dry_run }),
    }),

  getActiveRun: (dataset: string) =>
    req<{
      active_run: {
        run_id: string;
        run_type: string;
        status: string;
        completed_rows: number;
        total_rows: number;
        phase?: string;
        sql_text?: string;
        metrics?: {
          wall_s?: number;
          fresh_tokens?: number;
          cached_tokens?: number;
          usd_per_query?: number;
          backend?: string;
          model?: string;
        };
      } | null;
    }>(`/api/v1/datasets/${dataset}/runs/active`),

  cancelRun: (dataset: string) =>
    req<{ cancelled_query_id: string | null }>(`/api/v1/datasets/${dataset}/runs/cancel`, {
      method: "POST",
    }),

  listOpenCodes: (dataset: string) =>
    req<{ open_codes: OpenCodeSummary[] }>(`/d/${dataset}/open-codes.json`),

  clearOpenCodes: (dataset: string, onlyAiDrafts = false) =>
    req<{ cleared: number; only_ai_drafts: boolean }>(
      `/api/v1/datasets/${dataset}/open-codes?only_ai_drafts=${onlyAiDrafts}`,
      { method: "DELETE" },
    ),

  listAxialCodes: (dataset: string) =>
    req<{ axial_codes: AxialCodeItem[] }>(`/d/${dataset}/axial-codes.json`),

  proposeAxialCodes: (dataset: string) =>
    req<{ axial_codes: AxialCodeItem[] }>(`/api/v1/datasets/${dataset}/axial-codes/propose`, { method: "POST" }),

  updateAxialCode: (dataset: string, id: string, patch: { name?: string; definition?: string; status?: string }) =>
    req<AxialCodeItem>(`/api/v1/datasets/${dataset}/axial-codes/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    }),

  mergeAxialCodes: (dataset: string, sourceIds: string[]) =>
    req<AxialCodeItem>(`/api/v1/datasets/${dataset}/axial-codes/merge`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source_ids: sourceIds }),
    }),

  applyAxialCodes: (dataset: string,dry=false) =>
    req<Estimate & { links_written: number }>(`/api/v1/datasets/${dataset}/axial-codes/apply?dry_run=${dry}`, { method: "POST" }),

  deleteAxialCode: (dataset: string, id: string) =>
    req<{ deleted: boolean; axial_code_id: string }>(`/api/v1/datasets/${dataset}/axial-codes/${id}`, {
      method: "DELETE",
    }),

  clearAxialCodes: (dataset: string) =>
    req<{ deleted_axial_codes: number; deleted_links: number }>(`/api/v1/datasets/${dataset}/axial-codes`, {
      method: "DELETE",
    }),

  getCharts: (dataset: string) =>
    req<{ dataset: string; charts: Record<string, ChartSpec> }>(`/d/${dataset}/charts.json`),

  listPinnedCharts: (dataset: string) =>
    req<{ dataset: string; pinned_charts: PinnedChart[] }>(`/d/${dataset}/dashboard.json`),

  pinChart: (
    dataset: string,
    body: { title: string; description?: string; sql?: string; mosaic_spec: Record<string, unknown>; slug?: string },
  ) =>
    req<PinnedChart>(`/api/v1/datasets/${dataset}/charts/pin`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),

  unpinChart: (dataset: string, slug: string) =>
    req<{ deleted: boolean }>(`/api/v1/datasets/${dataset}/charts/${slug}`, { method: "DELETE" }),

  agentStatus: () => req<{ codex_cli_available:boolean; claude_cli_available: boolean; claude_path: string | null; mcp_available: boolean }>("/api/v1/agent/status"),
};
