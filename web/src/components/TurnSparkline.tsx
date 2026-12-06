import type { TimelineSegment } from "../types";

export function TurnSparkline({
  segments,
  highlightedTurn,
  divergenceTurn,
  onSelectTurn,
  showTurnNumbers = true,
}: {
  segments: TimelineSegment[];
  highlightedTurn?: number | null;
  divergenceTurn?: number | null;
  onSelectTurn?: (turn: number) => void;
  showTurnNumbers?: boolean;
}) {
  if (!segments.length) return null;
  const totalW = segments.reduce((acc, s) => acc + (s.width || 16) + 4, 0);
  const svgH = showTurnNumbers ? 28 : 14;
  let x = 0;

  return (
    <svg
      width={Math.max(totalW, 120)}
      height={svgH}
      viewBox={`0 0 ${Math.max(totalW, 120)} ${svgH}`}
      style={{ display: "block", marginTop: 4 }}
    >
      {segments.map((seg) => {
        const curX = x;
        const w = seg.width || 16;
        x += w + 4;
        const isDiv = divergenceTurn === seg.turn;
        const fill = isDiv
          ? "#1f6f8b"
          : seg.kind === "error"
            ? "#c41230"
            : seg.kind === "evidence"
              ? "#8a3d7c"
              : seg.kind === "tool"
                ? "#9c9797"
                : "#d5d1d1";
        const h = isDiv || seg.kind === "error" || seg.kind === "evidence" ? 11 : 6;
        const y = showTurnNumbers ? 12 - h : (14 - h) / 2;
        const isHi = highlightedTurn === seg.turn;

        return (
          <g
            key={seg.turn}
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
            {showTurnNumbers && (
              <text
                x={curX + w / 2}
                y={24}
                textAnchor="middle"
                fontSize={9.5}
                fontFamily="IBM Plex Mono, ui-monospace, monospace"
                fontWeight={isDiv || seg.kind === "evidence" || seg.kind === "error" || isHi ? 600 : 400}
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
