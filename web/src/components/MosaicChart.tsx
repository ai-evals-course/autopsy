import { useEffect, useRef, useState } from "react";
import { Coordinator, RestConnector } from "@uwdata/mosaic-core";
import { astToDOM, parseSpec, type Spec } from "@uwdata/mosaic-spec";
import { createAPIContext } from "@uwdata/vgplot";

/** Renders a live interactive UW IDL Mosaic specification backed by our LanceDB/DuckDB Arrow IPC endpoint. */
export function MosaicChart({
  dataset,
  spec,
  onSelectAxialCode,
}: {
  dataset: string;
  spec: Record<string, unknown>;
  onSelectAxialCode?: (axialName: string) => void;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    const el = hostRef.current;
    if (!el) return;

    setLoading(true);
    setError(null);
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

        if (onSelectAxialCode) {
          for (const param of params.values()) {
            if (param && typeof (param as { addEventListener?: unknown }).addEventListener === "function") {
              (param as { addEventListener: (e: string, cb: () => void) => void }).addEventListener(
                "value",
                () => {
                  const clauses = (param as { clauses?: Array<{ value?: unknown }> }).clauses ?? [];
                  for (const cl of clauses) {
                    if (typeof cl.value === "string") {
                      onSelectAxialCode(cl.value);
                    }
                  }
                },
              );
            }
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
  }, [dataset, JSON.stringify(spec)]);

  return (
    <div>
      {loading && (
        <div className="mono muted" style={{ fontSize: 11.5, padding: "8px 0" }}>
          Rendering interactive Mosaic plot…
        </div>
      )}
      {error && (
        <div className="callout" style={{ fontSize: 12 }}>
          Mosaic chart error: {error}
        </div>
      )}
      <div ref={hostRef} style={{ overflowX: "auto" }} />
    </div>
  );
}
