import type { TimelineSegment } from "../types";

export function TurnSparkline({
  segments,
  highlightedTurn,
  divergenceTurn,
  onSelectTurn,
  showTurnNumbers = true,
  maxWidth = 340,
}: {
  segments: TimelineSegment[];
  highlightedTurn?: number | null;
  divergenceTurn?: number | null;
  onSelectTurn?: (turn: number) => void;
  showTurnNumbers?: boolean;
  maxWidth?: number;
}) {
  if (!segments.length) return null;

  const gap = segments.length > 24 ? 2 : 4;
  const rawTotal = segments.reduce((acc, s) => acc + (s.width || 16) + gap, 0);
  const scale = rawTotal > maxWidth ? maxWidth / rawTotal : 1;
  const svgW = Math.min(maxWidth, Math.max(120, Math.round(rawTotal * scale)));
  const svgH = showTurnNumbers ? 28 : 14;

  let x = 0;
  let lastLabelX = -100;
  const lastTurn = segments[segments.length - 1]?.turn;

  return (
    <svg
      width={svgW}
      height={svgH}
      viewBox={`0 0 ${svgW} ${svgH}`}
      style={{ display: "block", marginTop: 4, maxWidth: "100%" }}
    >
      {segments.map((seg, idx) => {
        const curX = x;
        const w = Math.max(.25, (seg.width || 16) * scale);
        x += w + gap * scale;
        const isDiv = divergenceTurn === seg.turn;
        const fill = isDiv
          ? "#1f6f8b"
          : seg.kind === "error"
            ? "#c41230"
            : seg.kind === "evidence"
              ? "#8a3d7c"
              : seg.event ? "#1f6f8b" : seg.kind === "tool"
                ? "#9c9797"
                : "#d5d1d1";
        const h = isDiv || seg.kind === "error" || seg.kind === "evidence" ? 11 : 6;
        const y = showTurnNumbers ? 12 - h : (14 - h) / 2;
        const isHi = highlightedTurn === seg.turn;
        const isKey = isDiv || !!seg.event || seg.kind === "evidence" || seg.kind === "error" || isHi;

        const centerX = curX + w / 2;
        const isEndpoint = idx === 0 || seg.turn === lastTurn;
        const canDrawLabel =
          showTurnNumbers &&
          (segments.length <= 14 || isKey || isEndpoint) &&
          centerX - lastLabelX >= 22;
        if (canDrawLabel) {
          lastLabelX = centerX;
        }

        return (
          <g
            key={seg.turn}
            role={onSelectTurn ? "button" : undefined}
            aria-label={`Turn ${seg.turn} ${seg.label}`}
            tabIndex={onSelectTurn && (isKey || idx===0) ? 0 : undefined}
            onKeyDown={e=>{if (e.key==="Enter") onSelectTurn?.(seg.turn);}}
            onClick={onSelectTurn ? () => onSelectTurn(seg.turn) : undefined}
            style={{ cursor: onSelectTurn ? "pointer" : "default" }}
          >
            <title>{`Turn ${seg.turn}: ${seg.label}${isDiv ? " (divergence starts)" : ""}`}</title>
            <rect
              x={curX}
              y={y}
              width={w}
              height={h}
              rx={1.5}
              fill={fill}
              stroke={isHi || isDiv ? "#141414" : "none"}
              strokeWidth={isHi || isDiv ? 1.5 : 0}
            />
            {canDrawLabel && (
              <text
                x={Math.min(svgW - 10, Math.max(8, centerX))}
                y={24}
                textAnchor="middle"
                fontSize={9}
                fontFamily="IBM Plex Mono, ui-monospace, monospace"
                fontWeight={isKey ? 600 : 400}
                fill={
                  isDiv
                    ? "#1f6f8b"
                    : seg.kind === "evidence"
                      ? "#8a3d7c"
                      : seg.kind === "error"
                        ? "#c41230"
                        : "#8a8787"
                }
              >
                T{seg.turn}
              </text>
            )}
          </g>
        );
      })}
    </svg>
  );
}
