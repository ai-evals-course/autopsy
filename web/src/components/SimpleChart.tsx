import type { ChartSpec } from "../types";

const SERIES_COLORS = ["#1f6f8b", "#c41230", "#8a3d7c", "#137a45"];

export function SimpleChart({
  chart,
  showAnnotations = true,
  compact = false,
}: {
  chart: ChartSpec;
  showAnnotations?: boolean;
  compact?: boolean;
}) {
  const suffix = chart.value_suffix || "";
  const height = compact ? 150 : 210;

  if (chart.type === "horizontal_bar") {
    const vals = chart.series[0]?.data || [];
    const maxVal = Math.max(1, ...vals);
    const rowH = 30;
    const svgH = Math.max(70, chart.categories.length * rowH + 14);
    return (
      <div>
        <svg viewBox={`0 0 460 ${svgH}`} style={{ width: "100%", height: "auto", display: "block" }}>
          <line x1={150} y1={4} x2={150} y2={svgH - 8} stroke="#cfcbcb" strokeWidth={1} />
          {chart.categories.map((cat, idx) => {
            const v = vals[idx] ?? 0;
            const barW = Math.max(2, (v / maxVal) * 250);
            const y = 10 + idx * rowH;
            return (
              <g key={cat} fontFamily="IBM Plex Mono, monospace" fontSize={11}>
                <text x={0} y={y + 13} fill="#3a3838">
                  {cat.length > 20 ? cat.slice(0, 19) + "…" : cat}
                </text>
                <rect x={152} y={y + 1} width={barW} height={15} rx={2} fill="#c41230" />
                <text x={158 + barW} y={y + 13} fill="#141414" fontWeight={600}>
                  {v}
                  {suffix}
                </text>
              </g>
            );
          })}
        </svg>
        <div className="muted" style={{ fontSize: 11.5, marginTop: 4 }}>
          {chart.y_label} vs. {chart.x_label}
        </div>
      </div>
    );
  }

  if (chart.type === "line") {
    const vals = chart.series[0]?.data || [0];
    const maxVal = Math.max(1, ...vals);
    const padL = 36;
    const padR = 20;
    const padT = 20;
    const padB = 28;
    const w = 460;
    const h = height;
    const plotW = w - padL - padR;
    const plotH = h - padT - padB;
    const pts = vals.map((v, i) => {
      const px = padL + (vals.length > 1 ? (i / (vals.length - 1)) * plotW : 0);
      const py = padT + plotH - (v / maxVal) * plotH;
      return { px, py, v, label: chart.categories[i] ?? String(i) };
    });
    const ann = showAnnotations ? chart.annotations[0] : null;
    const annY = ann ? padT + plotH - (ann.value / maxVal) * plotH : null;

    return (
      <div>
        <svg viewBox={`0 0 ${w} ${h}`} style={{ width: "100%", height: "auto", display: "block" }}>
          <line x1={padL} y1={padT + plotH} x2={w - padR} y2={padT + plotH} stroke="#8a8787" />
          <line x1={padL} y1={padT} x2={padL} y2={padT + plotH} stroke="#e4e2e2" />
          {ann && annY !== null && (
            <g>
              <line
                x1={padL}
                y1={annY}
                x2={w - padR}
                y2={annY}
                stroke="#137a45"
                strokeDasharray="4 3"
                strokeWidth={1.2}
              />
              <text x={w - padR - 4} y={annY - 5} textAnchor="end" fontSize={10.5} fontFamily="IBM Plex Mono, monospace" fill="#137a45">
                {ann.label}
              </text>
            </g>
          )}
          <polyline
            fill="none"
            stroke="#c41230"
            strokeWidth={2.2}
            points={pts.map((p) => `${p.px},${p.py}`).join(" ")}
          />
          {pts.map((p, i) => (
            <g key={i}>
              <circle cx={p.px} cy={p.py} r={3.5} fill="#c41230" stroke="#fff" strokeWidth={1.5} />
              <text x={p.px} y={h - 8} textAnchor="middle" fontSize={10} fontFamily="IBM Plex Mono, monospace" fill="#626060">
                {p.label}
              </text>
            </g>
          ))}
        </svg>
        <div className="muted" style={{ fontSize: 11.5, marginTop: 4 }}>
          {chart.x_label} vs. {chart.y_label}
        </div>
      </div>
    );
  }

  // grouped_bar
  const allVals = chart.series.flatMap((s) => s.data);
  const maxVal = Math.max(10, ...allVals);
  const w = 460;
  const h = height;
  const padL = 36;
  const padR = 14;
  const padT = 22;
  const padB = 34;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;
  const nCats = Math.max(1, chart.categories.length);
  const groupW = plotW / nCats;
  const nSer = Math.max(1, chart.series.length);
  const barW = Math.min(28, (groupW - 14) / nSer);
  const ann = showAnnotations ? chart.annotations[0] : null;
  const annY = ann ? padT + plotH - (ann.value / maxVal) * plotH : null;

  return (
    <div>
      {chart.series.length > 1 && (
        <div style={{ display: "flex", gap: 14, marginBottom: 6, fontSize: 11.5 }}>
          {chart.series.map((s, si) => (
            <span key={s.name} style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
              <span
                style={{
                  width: 10,
                  height: 10,
                  borderRadius: 2,
                  background: SERIES_COLORS[si % SERIES_COLORS.length],
                  display: "inline-block",
                }}
              />
              <span className="mono">{s.name}</span>
            </span>
          ))}
        </div>
      )}
      <svg viewBox={`0 0 ${w} ${h}`} style={{ width: "100%", height: "auto", display: "block" }}>
        <line x1={padL} y1={padT + plotH} x2={w - padR} y2={padT + plotH} stroke="#8a8787" />
        {ann && annY !== null && (
          <g>
            <line
              x1={padL}
              y1={annY}
              x2={w - padR}
              y2={annY}
              stroke="#c41230"
              strokeDasharray="4 3"
              strokeWidth={1.2}
            />
            <text x={w - padR - 4} y={Math.max(12, annY - 4)} textAnchor="end" fontSize={10.5} fontFamily="IBM Plex Mono, monospace" fill="#c41230">
              {ann.label}
            </text>
          </g>
        )}
        {chart.categories.map((cat, ci) => {
          const gx = padL + ci * groupW + (groupW - nSer * barW - (nSer - 1) * 4) / 2;
          return (
            <g key={cat}>
              {chart.series.map((s, si) => {
                const v = s.data[ci] ?? 0;
                const bh = (v / maxVal) * plotH;
                const bx = gx + si * (barW + 4);
                const by = padT + plotH - bh;
                return (
                  <g key={s.name}>
                    <rect
                      x={bx}
                      y={by}
                      width={barW}
                      height={Math.max(2, bh)}
                      rx={2}
                      fill={SERIES_COLORS[si % SERIES_COLORS.length]}
                    />
                    <text
                      x={bx + barW / 2}
                      y={Math.max(11, by - 3)}
                      textAnchor="middle"
                      fontSize={9.5}
                      fontFamily="IBM Plex Mono, monospace"
                      fill="#3a3838"
                    >
                      {v}
                      {suffix}
                    </text>
                  </g>
                );
              })}
              <text
                x={padL + ci * groupW + groupW / 2}
                y={h - 10}
                textAnchor="middle"
                fontSize={10.5}
                fontFamily="IBM Plex Mono, monospace"
                fill="#626060"
              >
                {cat.length > 16 ? cat.slice(0, 15) + "…" : cat}
              </text>
            </g>
          );
        })}
      </svg>
      <div className="muted" style={{ fontSize: 11.5, marginTop: 4 }}>
        {chart.x_label} vs. {chart.y_label}
      </div>
    </div>
  );
}
