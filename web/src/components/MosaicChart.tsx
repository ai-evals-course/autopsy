import { useEffect, useRef, useState } from "react";
import { Coordinator, RestConnector } from "@uwdata/mosaic-core";
import { astToDOM, parseSpec, type Spec } from "@uwdata/mosaic-spec";
import { createAPIContext } from "@uwdata/vgplot";

/** Renders a live interactive cross-filtered Mosaic specification backed by our LanceDB/DuckDB Arrow IPC endpoint. */
export function MosaicChart({
  dataset,
  spec,
  onFilterChange,
}: {
  dataset: string;
  spec: Record<string, unknown>;
  onFilterChange?: (activeSummary: string | null) => void;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [resetKey, setResetKey] = useState(0);
  const [filterText, setFilterText] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const el = hostRef.current;
    if (!el) return;

    setLoading(true);
    setError(null);
    setFilterText(null);
    onFilterChange?.(null);
    el.innerHTML = "";

    const run = async () => {
      try {
        const coordinator = new Coordinator(
          new RestConnector({
            uri: `/api/v1/datasets/${dataset}/mosaic`,
            method: "POST",
          }),
          { preagg: { enabled: false } },
        );
        const api = createAPIContext({ coordinator });
        const ast = parseSpec(spec as unknown as Spec);
        const { element, params } = await astToDOM(ast, { api });
        if (cancelled) {
          coordinator.clear();
          return;
        }
        el.innerHTML = "";
        el.appendChild(element);

        for (const param of params.values()) {
          if (param && typeof (param as { addEventListener?: unknown }).addEventListener === "function") {
            (param as { addEventListener: (e: string, cb: () => void) => void }).addEventListener(
              "value",
              () => {
                const clauses = (param as { clauses?: Array<{ predicate?: unknown; value?: unknown }> }).clauses ?? [];
                const active = clauses
                  .map((c) => {
                    if (c.predicate) return String(c.predicate);
                    if (c.value !== undefined && c.value !== null) return String(c.value);
                    return "";
                  })
                  .filter(Boolean);
                const summary = active.length > 0 ? active.join(" AND ") : null;
                setFilterText(summary);
                onFilterChange?.(summary);
              },
            );
          }
        }
        setLoading(false);
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
          setLoading(false);
        }
      }
    };

    void run();
    return () => {
      cancelled = true;
    };
  }, [dataset, JSON.stringify(spec), resetKey]);

  return (
    <div>
      {filterText && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 10,
            marginBottom: 10,
            padding: "5px 10px",
            background: "var(--crimson-soft)",
            border: "1px solid var(--crimson-tint)",
            borderRadius: 4,
            fontSize: 12,
          }}
        >
          <span className="mono" style={{ color: "var(--crimson)" }}>
            Cross-filter: {filterText}
          </span>
          <button
            className="btn btn-sm btn-ghost"
            style={{ marginLeft: "auto", height: 22 }}
            onClick={() => setResetKey((k) => k + 1)}
          >
            Reset filter
          </button>
        </div>
      )}
      {loading && (
        <div className="mono muted" style={{ fontSize: 11.5, padding: "8px 0" }}>
          Loading chart…
        </div>
      )}
      {error && (
        <div className="callout" style={{ fontSize: 12 }}>
          Chart error: {error}
        </div>
      )}
      <div ref={hostRef} style={{ overflowX: "auto" }} />
    </div>
  );
}
