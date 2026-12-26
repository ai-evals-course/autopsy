import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { TraceDetail } from "../types";
import { useVoiceAudio, type Speaker } from "./useVoiceAudio";
import {
  clusters,
  compactRows,
  eventsFor,
  formatSpanDuration,
  groupText,
  horizontalWaveform,
  isDelta,
  isTranscriptEvent,
  labels,
  lanes,
  related,
  seconds,
  shortEventType,
  shortSeconds,
  uncoveredRegions,
  waveform,
  waveformSlice,
  y,
  type AudioGap,
  type CompactItem,
  type CompactRow,
  type VoiceEvent,
} from "./voiceTimeline";
import "./voice.css";

type Props = {
  detail: TraceDetail;
  dataset: string;
  initialTurn?: number | null;
  onSave: (text: string, turn: number) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
};

type ViewMode = "compact" | "timeline";
const TIMELINE_SCALE = 24;

function readInitialView(): ViewMode {
  return new URLSearchParams(window.location.search).get("view") === "timeline" ? "timeline" : "compact";
}

function PlayIcon() {
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
      <path d="M2 1.2L8.8 5 2 8.8z" fill="currentColor" />
    </svg>
  );
}

function PauseIcon() {
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
      <rect x="1.8" y="1.4" width="2.3" height="7.2" rx="0.5" fill="currentColor" />
      <rect x="5.9" y="1.4" width="2.3" height="7.2" rx="0.5" fill="currentColor" />
    </svg>
  );
}

const OverviewTracks = memo(function OverviewTracks({
  buffers,
  columns,
  gaps,
  duration,
  position,
  viewRange,
  onSeek,
}: {
  buffers: Partial<Record<Speaker, AudioBuffer>>;
  columns: VoiceEvent[][];
  gaps: Record<Speaker, AudioGap[]>;
  duration: number;
  position: number;
  viewRange: [number, number];
  onSeek: (ms: number, play?: boolean) => void;
}) {
  const cols = 480;
  const callerWave = useMemo(
    () => (buffers.caller ? horizontalWaveform(buffers.caller, columns[0], duration, cols, 10) : null),
    [buffers.caller, columns, duration],
  );
  const modelWave = useMemo(
    () => (buffers.model ? horizontalWaveform(buffers.model, columns[1], duration, cols, 10) : null),
    [buffers.model, columns, duration],
  );
  const bgEvents = columns[2];

  const pct = (ms: number) => `${Math.max(0, Math.min(100, (ms / Math.max(duration, 1)) * 100))}%`;
  const viewLeft = Math.max(0, Math.min(100, (viewRange[0] / Math.max(duration, 1)) * 100));
  const viewWidth = Math.max(1.5, Math.min(100 - viewLeft, ((viewRange[1] - viewRange[0]) / Math.max(duration, 1)) * 100));

  function handlePointer(e: React.PointerEvent<HTMLDivElement>) {
    const rect = e.currentTarget.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    onSeek(ratio * duration, false);
  }

  const ticks = [0, 0.25, 0.5, 0.75, 1];

  return (
    <div className="vr-overview" aria-label="Full call audio overview">
      <div className="vr-ov-labels">
        <span className="caller">Caller</span>
        <span className="model">Voice model</span>
        {bgEvents.length > 0 && <span className="background">Tools</span>}
      </div>
      <div
        className="vr-ov-tracks"
        role="slider"
        tabIndex={0}
        aria-label="Scrub call timeline"
        aria-valuemin={0}
        aria-valuemax={Math.round(duration)}
        aria-valuenow={Math.round(position)}
        title="Click or drag to jump across the call"
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          handlePointer(e);
        }}
        onPointerMove={(e) => {
          if (e.buttons & 1) handlePointer(e);
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowRight") onSeek(Math.min(duration, position + 2000), false);
          if (e.key === "ArrowLeft") onSeek(Math.max(0, position - 2000), false);
        }}
      >
        <div className="vr-ov-viewport" style={{ left: `${viewLeft}%`, width: `${viewWidth}%` }} />

        {(
          [
            ["caller", callerWave, gaps.caller],
            ["model", modelWave, gaps.model],
          ] as const
        ).map(([speaker, wave, speakerGaps]) => (
          <div key={speaker} className={`vr-ov-row ${speaker}`}>
            {speakerGaps.map((g, i) => (
              <span
                key={i}
                className="vr-ov-gap"
                style={{ left: pct(g.start_ms), width: `max(3px, ${pct(g.end_ms - g.start_ms)})` }}
                title={`Untranscribed ${labels[speaker].toLowerCase()} audio (${seconds(g.start_ms)}–${seconds(g.end_ms)})`}
              />
            ))}
            {wave ? (
              <svg width="100%" height="100%" viewBox={`0 0 ${cols} 24`} preserveAspectRatio="none" aria-hidden="true">
                <line x1="0" y1="12" x2={cols} y2="12" stroke="var(--border)" strokeWidth="0.6" />
                <path d={wave[0]} stroke="currentColor" strokeWidth="1.05" />
                <path d={wave[1]} stroke="var(--warn)" strokeWidth="1.35" />
              </svg>
            ) : (
              <span className="vr-ov-empty">No recording</span>
            )}
          </div>
        ))}

        {bgEvents.length > 0 && (
          <div className="vr-ov-row vr-ov-row-bg background">
            {bgEvents.map((ev) => (
              <span
                key={ev.id}
                className="vr-ov-bg-dot"
                style={{
                  left: pct(ev.start_ms),
                  width: `max(3px, ${pct(Math.max(0, ev.end_ms - ev.start_ms))})`,
                }}
              />
            ))}
          </div>
        )}

        <div className="vr-ov-playhead" style={{ left: pct(position) }} />
        <div className="vr-ov-axis tabular">
          {ticks.map((t) => (
            <span key={t}>{shortSeconds(t * duration)}</span>
          ))}
        </div>
      </div>
    </div>
  );
});

/** Narrow vertical waveform strip for a single utterance or gap in Compact view. */
const MiniWave = memo(function MiniWave({
  buffer,
  startMs,
  endMs,
  isGap,
  onClick,
}: {
  buffer?: AudioBuffer;
  startMs: number;
  endMs: number;
  isGap?: boolean;
  onClick: () => void;
}) {
  const rows = 36;
  const halfWidth = 8;
  const viewW = (halfWidth + 1) * 2;
  const path = useMemo(
    () => (buffer ? waveformSlice(buffer, startMs, endMs, rows, halfWidth, isGap) : ""),
    [buffer, startMs, endMs, isGap],
  );
  if (!buffer) return null;
  return (
    <button
      type="button"
      className={`vr-mini-wave ${isGap ? "is-gap" : ""}`}
      title="Listen to this segment"
      aria-label="Listen to segment"
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
    >
      <svg width="100%" height="100%" viewBox={`0 0 ${viewW} ${rows}`} preserveAspectRatio="none" aria-hidden="true">
        <line x1={halfWidth + 1} y1="0" x2={halfWidth + 1} y2={rows} stroke="var(--border)" strokeWidth="0.6" />
        {path && <path d={path} stroke={isGap ? "var(--warn)" : "currentColor"} strokeWidth="1" />}
      </svg>
    </button>
  );
});

function Wave({
  buffer,
  events,
  gaps,
  speaker,
  scale,
  onListen,
}: {
  buffer: AudioBuffer;
  events: VoiceEvent[];
  gaps: AudioGap[];
  speaker: Speaker;
  scale: number;
  onListen: (ms: number) => void;
}) {
  const halfWidth = 10;
  const viewW = (halfWidth + 1) * 2;
  const height = Math.max(1, Math.ceil(buffer.duration * scale));
  const [normal, uncovered] = useMemo(
    () => waveform(buffer, events, scale, halfWidth),
    [buffer, events, scale],
  );
  return (
    <button
      className="vr-wave"
      style={{ height }}
      aria-label={"Listen to " + labels[speaker]}
      title="Click anywhere to listen to this track"
      onClick={(e) =>
        onListen(e.detail ? ((e.clientY - e.currentTarget.getBoundingClientRect().top) * 1000) / scale : 0)
      }
    >
      <svg width="100%" height="100%" viewBox={`0 0 ${viewW} ${height}`} preserveAspectRatio="none" aria-hidden="true">
        <line x1={halfWidth + 1} y1="0" x2={halfWidth + 1} y2={height} stroke="var(--border)" strokeWidth="0.6" />
        {gaps.map((g, i) => (
          <rect
            key={i}
            x="0"
            y={y(g.start_ms, scale)}
            width={viewW}
            height={Math.max(4, y(g.end_ms - g.start_ms, scale))}
            fill="var(--warn-soft)"
          />
        ))}
        <path d={normal} stroke="currentColor" strokeWidth="0.85" />
        <path d={uncovered} stroke="var(--warn)" strokeWidth="1.05" />
      </svg>
    </button>
  );
}

function GroupLabel({ group }: { group: VoiceEvent[] }) {
  const first = group[0];
  const text = groupText(group);
  const nonTranscriptTypes = [
    ...new Set(group.filter((e) => !isTranscriptEvent(e)).map((e) => shortEventType(e.type))),
  ];
  const distinctNonDelta = group.filter((e) => !isDelta(e)).length;

  return (
    <>
      <span className="vr-type tabular">
        <span className="vr-type-time">{seconds(first.start_ms)}</span>
        {nonTranscriptTypes.length > 0 ? (
          <span className="vr-type-name">{nonTranscriptTypes.join(", ")}</span>
        ) : !text ? (
          <span className="vr-type-name">{shortEventType(first.type)}</span>
        ) : null}
        {distinctNonDelta > 1 && <span className="vr-count">{distinctNonDelta} events</span>}
      </span>
      {text && <span className="vr-text">{text}</span>}
    </>
  );
}

type LaneItem =
  | { kind: "group"; key: string; rawTop: number; top: number; group: VoiceEvent[] }
  | { kind: "gap"; key: string; rawTop: number; top: number; gap: AudioGap };

const EventLane = memo(function EventLane({
  speaker,
  events,
  gaps,
  buffer,
  scale,
  selected,
  onSelect,
  onListen,
  onPlayGap,
}: {
  speaker: Speaker;
  events: VoiceEvent[];
  gaps: AudioGap[];
  buffer?: AudioBuffer;
  scale: number;
  selected?: VoiceEvent;
  onSelect: (e: VoiceEvent) => void;
  onListen: (ms: number, lane: Speaker) => void;
  onPlayGap: (gap: AudioGap) => void;
}) {
  const placed = useMemo(() => {
    const groups = clusters(events, scale);
    const items: Array<
      | { kind: "group"; key: string; rawTop: number; estH: number; group: VoiceEvent[] }
      | { kind: "gap"; key: string; rawTop: number; estH: number; gap: AudioGap }
    > = groups.map((g) => {
      const text = groupText(g);
      const lines = text ? Math.min(3, Math.ceil(text.length / 44)) : 0;
      const estH = 26 + lines * 19;
      return { kind: "group", key: g[0].id, rawTop: y(g[0].start_ms, scale), estH, group: g };
    });

    for (const gap of gaps) {
      items.push({
        kind: "gap",
        key: `gap-${gap.lane}-${gap.start_ms}`,
        rawTop: y(gap.start_ms, scale),
        estH: 28,
        gap,
      });
    }
    items.sort((a, b) => a.rawTop - b.rawTop);

    let cursor = 0;
    const out: LaneItem[] = [];
    for (const item of items) {
      const top = Math.max(item.rawTop, cursor);
      cursor = top + item.estH + 4;
      if (item.kind === "group") {
        out.push({ kind: "group", key: item.key, rawTop: item.rawTop, top, group: item.group });
      } else {
        out.push({ kind: "gap", key: item.key, rawTop: item.rawTop, top, gap: item.gap });
      }
    }
    return out;
  }, [events, gaps, scale]);

  return (
    <div className={"vr-lane " + speaker}>
      {buffer && (
        <Wave
          speaker={speaker}
          buffer={buffer}
          events={events}
          gaps={gaps}
          scale={scale}
          onListen={(ms) => onListen(ms, speaker)}
        />
      )}
      <div className="vr-labels">
        {events.map((e) => (
          <i
            key={e.id}
            className={"vr-tick " + e.lane}
            style={{ top: y(e.start_ms, scale), height: Math.max(2, y(e.end_ms - e.start_ms, scale)) }}
          />
        ))}
        {gaps.map((g, i) => (
          <i
            key={`gtick-${i}`}
            className="vr-tick vr-tick-gap"
            style={{ top: y(g.start_ms, scale), height: Math.max(4, y(g.end_ms - g.start_ms, scale)) }}
          />
        ))}
        {placed.map((item) =>
          item.kind === "group" ? (
            <button
              className={"vr-event " + item.group[0].lane}
              key={item.key}
              style={{ top: item.top }}
              title={`${shortEventType(item.group[0].type)} (${seconds(item.group[0].start_ms)})`}
              aria-pressed={!!selected && item.group.includes(selected)}
              onClick={() => onSelect(item.group[0])}
            >
              <GroupLabel group={item.group} />
            </button>
          ) : (
            <button
              className="vr-gap-card"
              key={item.key}
              style={{ top: item.top }}
              title={`Audible ${labels[item.gap.lane].toLowerCase()} waveform with no transcript (${seconds(item.gap.start_ms)}–${seconds(item.gap.end_ms)}). Click to listen.`}
              onClick={() => onPlayGap(item.gap)}
            >
              <PlayIcon />
              <span>No transcript</span>
              <span className="tabular vr-gap-time">{formatSpanDuration(item.gap.end_ms - item.gap.start_ms)}</span>
            </button>
          ),
        )}
      </div>
    </div>
  );
});

const CompactDuplexList = memo(function CompactDuplexList({
  rows,
  buffers,
  selected,
  position,
  playing,
  onSelect,
  onListenSlice,
  onPlayGap,
}: {
  rows: CompactRow[];
  buffers: Partial<Record<Speaker, AudioBuffer>>;
  selected?: VoiceEvent;
  position: number;
  playing: boolean;
  onSelect: (e: VoiceEvent) => void;
  onListenSlice: (startMs: number, endMs: number, speaker: Speaker) => void;
  onPlayGap: (gap: AudioGap) => void;
}) {
  function renderItem(item: CompactItem) {
    if (item.kind === "gap") {
      return (
        <div key={item.key} className="vr-c-item vr-c-gap-wrap">
          <MiniWave
            buffer={buffers[item.side]}
            startMs={item.start_ms}
            endMs={item.end_ms}
            isGap
            onClick={() => onPlayGap(item.gap)}
          />
          <button
            type="button"
            className="vr-c-gap"
            title={`Audible ${labels[item.gap.lane].toLowerCase()} waveform with no transcript (${seconds(item.gap.start_ms)}–${seconds(item.gap.end_ms)}). Click to listen.`}
            onClick={() => onPlayGap(item.gap)}
          >
            <PlayIcon />
            <span>No transcript</span>
            <span className="tabular vr-gap-time">{formatSpanDuration(item.end_ms - item.start_ms)}</span>
            <span className="tabular vr-c-gap-at">{seconds(item.start_ms)}</span>
          </button>
        </div>
      );
    }

    const isSelected = !!selected && item.group.includes(selected);
    const isActive = playing && position >= item.start_ms && position <= Math.max(item.end_ms, item.start_ms + 300);
    return (
      <div key={item.key} className={`vr-c-item ${item.lane}`}>
        {item.lane !== "background" && (
          <MiniWave
            buffer={buffers[item.side]}
            startMs={item.start_ms}
            endMs={item.end_ms}
            onClick={() => onListenSlice(item.start_ms, item.end_ms, item.side)}
          />
        )}
        <button
          type="button"
          className={`vr-c-card ${item.lane} ${isActive ? "is-playing" : ""}`}
          aria-pressed={isSelected}
          onClick={() => onSelect(item.group[0])}
        >
          <GroupLabel group={item.group} />
        </button>
      </div>
    );
  }

  return (
    <div className="vr-compact-list">
      {rows.map((row) => {
        const isRowActive = playing && position >= row.start_ms && position <= Math.max(row.end_ms, row.start_ms + 300);
        return (
          <div key={row.key} data-start-ms={row.start_ms} data-end-ms={row.end_ms}>
            {row.silenceBeforeMs >= 2000 && (
              <div className="vr-silence tabular">
                <span>{formatSpanDuration(row.silenceBeforeMs)} pause</span>
              </div>
            )}
            <div className={`vr-c-row ${isRowActive ? "is-active" : ""}`}>
              <div className="vr-c-time tabular">{shortSeconds(row.start_ms)}</div>
              <div className="vr-c-cell caller">{row.caller.map(renderItem)}</div>
              <div className="vr-c-cell model">{row.model.map(renderItem)}</div>
            </div>
          </div>
        );
      })}
    </div>
  );
});

export function VoiceReader({ detail, dataset, initialTurn, onSave, onDelete }: Props) {
  const tracks = (detail.metadata?.voice_tracks ?? []) as Speaker[];
  const events = useMemo(() => eventsFor(detail), [detail]);
  const columns = useMemo(() => lanes.map((lane) => events.filter((e) => e.lane === lane)), [events]);
  const modelAndBgEvents = useMemo(
    () => [...columns[1], ...columns[2]].sort((a, b) => a.start_ms - b.start_ms),
    [columns],
  );
  const [viewMode, setViewMode] = useState<ViewMode>(readInitialView);
  const [turn, setTurn] = useState(initialTurn ?? events[0]?.turn);
  const [follow, setFollow] = useState(true);
  const [draft, setDraft] = useState("");
  const [anchor, setAnchor] = useState<{ ms: number; turn: number } | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [viewRange, setViewRange] = useState<[number, number]>([0, 30000]);
  const [expandedLists, setExpandedLists] = useState<Record<string, boolean>>({});
  const [showAllNotes, setShowAllNotes] = useState(false);
  const timeline = useRef<HTMLDivElement>(null);
  const inspector = useRef<HTMLDivElement>(null);
  const noteBox = useRef<HTMLTextAreaElement>(null);

  const audio = useVoiceAudio(
    "/api/v1/datasets/" + encodeURIComponent(dataset) + "/traces/" + detail.trace_id + "/audio",
    tracks,
    detail.duration_ms,
  );
  const { duration, position, playing, seek, mode, available } = audio;

  const gapsBySpeaker = useMemo<Record<Speaker, AudioGap[]>>(
    () => ({
      caller: audio.buffers.caller ? uncoveredRegions("caller", audio.buffers.caller, columns[0]) : [],
      model: audio.buffers.model ? uncoveredRegions("model", audio.buffers.model, columns[1]) : [],
    }),
    [audio.buffers.caller, audio.buffers.model, columns],
  );
  const allGaps = useMemo(
    () => [...gapsBySpeaker.caller, ...gapsBySpeaker.model].sort((a, b) => a.start_ms - b.start_ms),
    [gapsBySpeaker],
  );

  const rows = useMemo(
    () => compactRows(columns, gapsBySpeaker, TIMELINE_SCALE),
    [columns, gapsBySpeaker],
  );

  const selected = events.find((e) => e.turn === turn);
  const group = useMemo(() => {
    if (!selected) return [];
    const laneEvents = columns[lanes.indexOf(selected.lane)];
    return clusters(laneEvents, TIMELINE_SCALE).find((g) => g.includes(selected)) ?? [];
  }, [selected, columns]);
  const links = useMemo(() => (selected ? events.filter((e) => related(selected, e)) : []), [events, selected]);

  const fragments = useMemo(() => group.filter(isDelta), [group]);
  const distinctGroupEvents = useMemo(
    () =>
      group.length > 1 && fragments.length < group.length
        ? group.filter((e) => !isDelta(e) || e === fragments[0])
        : [],
    [group, fragments],
  );
  const lists: [string, VoiceEvent[]][] = [
    ["Events at this point", distinctGroupEvents],
    ["Linked events", links],
  ];

  const updateViewRange = useCallback(() => {
    const el = timeline.current;
    if (!el) return;
    if (viewMode === "timeline") {
      const startMs = (el.scrollTop / TIMELINE_SCALE) * 1000;
      const endMs = ((el.scrollTop + el.clientHeight) / TIMELINE_SCALE) * 1000;
      setViewRange([startMs, Math.min(duration, endMs)]);
      return;
    }
    const children = el.querySelectorAll<HTMLElement>("[data-start-ms]");
    const top = el.scrollTop;
    const bottom = top + el.clientHeight;
    let firstMs: number | null = null;
    let lastMs = 0;
    for (const node of children) {
      const nTop = node.offsetTop;
      const nBottom = nTop + node.offsetHeight;
      if (nBottom >= top && nTop <= bottom) {
        const s = Number(node.dataset.startMs || 0);
        const e = Number(node.dataset.endMs || s);
        if (firstMs === null) firstMs = s;
        lastMs = Math.max(lastMs, e);
      }
    }
    if (firstMs !== null) {
      setViewRange([firstMs, Math.min(duration, Math.max(lastMs, firstMs + 1000))]);
    }
  }, [viewMode, duration]);

  const reveal = useCallback(
    (ms: number) => {
      const el = timeline.current;
      if (!el) return;
      if (viewMode === "timeline") {
        el.scrollTop = Math.max(0, y(ms, TIMELINE_SCALE) - el.clientHeight * 0.28);
        updateViewRange();
        return;
      }
      const nodes = [...el.querySelectorAll<HTMLElement>("[data-start-ms]")];
      const match =
        nodes.find((n) => Number(n.dataset.endMs || 0) >= ms) ?? nodes.at(-1);
      if (match) {
        el.scrollTop = Math.max(0, match.offsetTop - el.clientHeight * 0.25);
        updateViewRange();
      }
    },
    [viewMode, updateViewRange],
  );

  useEffect(() => {
    updateViewRange();
  }, [updateViewRange, rows.length]);

  useEffect(() => {
    const event = events.find((e) => e.turn === initialTurn);
    if (event) {
      setTurn(event.turn);
      seek(event.start_ms, false);
      reveal(event.start_ms);
    }
  }, [initialTurn]);

  useEffect(() => {
    const el = timeline.current;
    if (!playing || !follow || !el) return;
    if (viewMode === "timeline") {
      const top = y(position, TIMELINE_SCALE) - el.scrollTop;
      if (top < 0 || top > el.clientHeight * 0.82) reveal(position);
    } else {
      const nodes = [...el.querySelectorAll<HTMLElement>("[data-start-ms]")];
      const match = nodes.find(
        (n) => position >= Number(n.dataset.startMs || 0) && position <= Number(n.dataset.endMs || 0) + 400,
      );
      if (match) {
        const rel = match.offsetTop - el.scrollTop;
        if (rel < 0 || rel > el.clientHeight * 0.8) reveal(position);
      }
    }
  }, [position, playing, follow, viewMode, reveal]);

  const select = useCallback(
    (event: VoiceEvent, scroll = false) => {
      setTurn(event.turn);
      setExpandedLists({});
      seek(event.start_ms, false);
      if (scroll) reveal(event.start_ms);
      if (inspector.current && !scroll) inspector.current.scrollTop = 0;
    },
    [seek, reveal],
  );

  const listen = useCallback(
    (ms: number, lane: Speaker) => {
      seek(ms, true, duration, lane);
    },
    [seek, duration],
  );

  const listenSlice = useCallback(
    (startMs: number, endMs: number, lane: Speaker) => {
      seek(startMs, true, Math.min(duration, Math.max(endMs + 200, startMs + 1200)), lane);
    },
    [seek, duration],
  );

  const playGap = useCallback(
    (gap: AudioGap) => {
      seek(gap.start_ms, true, Math.min(duration, gap.end_ms + 300), gap.lane);
      reveal(gap.start_ms);
      setAnchor({ ms: gap.start_ms, turn: 0 });
      noteBox.current?.focus();
    },
    [seek, duration, reveal],
  );

  function switchView(next: ViewMode) {
    setViewMode(next);
    const params = new URLSearchParams(window.location.search);
    if (next === "compact") params.delete("view");
    else params.set("view", next);
    params.delete("density");
    const qs = params.toString();
    window.history.replaceState(null, "", qs ? `${window.location.pathname}?${qs}` : window.location.pathname);
    requestAnimationFrame(() => reveal(position));
  }

  function jumpNextGap() {
    if (!allGaps.length) return;
    const next = allGaps.find((g) => g.start_ms > position + 150) ?? allGaps[0];
    seek(next.start_ms, false);
    reveal(next.start_ms);
    setAnchor({ ms: next.start_ms, turn: 0 });
  }

  function playEvent(e: VoiceEvent, end = e.end_ms > e.start_ms ? e.end_ms : e.start_ms + 2000) {
    const speaker = e.lane !== "background" && audio.buffers[e.lane] ? e.lane : "both";
    seek(e.start_ms, true, end, speaker);
  }

  async function save() {
    const targetMs = anchor?.ms ?? position;
    const active = (ev: VoiceEvent) => targetMs >= ev.start_ms && targetMs <= ev.end_ms;
    const targetTurn = anchor?.turn ?? (selected && active(selected) ? selected.turn : events.find(active)?.turn ?? 0);
    if (saving || !draft.trim()) return;
    setSaving(true);
    try {
      await onSave("[" + (targetMs / 1000).toFixed(3) + " s] " + draft.trim(), targetTurn);
      setDraft("");
      setAnchor(null);
      setError("");
    } catch {
      setError("Could not save the note. Your draft is still here.");
    } finally {
      setSaving(false);
    }
  }

  const height = Math.max(240, y(duration, TIMELINE_SCALE) + 96);
  const tickStep = 5;
  const phraseText = fragments.length > 1 ? groupText(fragments) : "";
  const selectedText = phraseText || selected?.text || "";
  const selectedEndMs =
    fragments.length > 1 ? fragments[fragments.length - 1].end_ms : selected ? selected.end_ms : 0;
  const visibleAnnotations = showAllNotes ? detail.annotations : detail.annotations.slice(0, 6);

  return (
    <section className="voice-reader" aria-label="Voice trace">
      <div className="vr-controls">
        <div className="vr-ctrl-group">
          <button
            className="btn btn-primary vr-play-btn"
            disabled={!available.length}
            onClick={() => seek(position >= duration ? 0 : position, !playing)}
          >
            {playing ? <PauseIcon /> : <PlayIcon />}
            <span>{playing ? "Pause" : "Play"}</span>
          </button>
          <span className="tabular muted vr-clock">
            {seconds(position)} / {shortSeconds(duration)}
          </span>
          {available.length > 0 && (
            <select
              aria-label="Listen to"
              value={available.length === 1 ? available[0] : mode}
              onChange={(e) => seek(position, playing, duration, e.target.value as Speaker | "both")}
            >
              {available.length === 2 && <option value="both">Both voices</option>}
              {tracks
                .filter((l) => audio.buffers[l])
                .map((l) => (
                  <option key={l} value={l}>
                    {labels[l]} only
                  </option>
                ))}
            </select>
          )}
        </div>

        <div className="vr-ctrl-group">
          <div className="vr-zoom" role="group" aria-label="Layout mode">
            <button type="button" aria-pressed={viewMode === "compact"} onClick={() => switchView("compact")}>
              Compact
            </button>
            <button type="button" aria-pressed={viewMode === "timeline"} onClick={() => switchView("timeline")}>
              Timeline
            </button>
          </div>
          <label className="vr-follow">
            <input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} />
            <span>Follow</span>
          </label>
        </div>

        <div style={{ flex: 1 }} />
        {audio.loading && <span className="muted">Loading recordings…</span>}
        {allGaps.length > 0 && (
          <button
            type="button"
            className="btn vr-gap-jump tabular"
            title="Audio peaks with no transcript — jump to the next untranscribed segment"
            onClick={jumpNextGap}
          >
            {allGaps.length} untranscribed ↓
          </button>
        )}
        {audio.errors.map((l) => (
          <span role="alert" key={l} style={{ color: "var(--crimson)" }}>
            Could not decode {labels[l]} audio.
          </span>
        ))}
      </div>

      <div className="vr-shell">
        {available.length > 0 && (
          <OverviewTracks
            buffers={audio.buffers}
            columns={columns}
            gaps={gapsBySpeaker}
            duration={duration}
            position={position}
            viewRange={viewRange}
            onSeek={(ms, play) => {
              seek(ms, Boolean(play ?? playing));
              reveal(ms);
            }}
          />
        )}

        <div className="vr-body">
          <div className="vr-scroll">
            <div className="vr-head vr-grid-2">
              <div className="vr-head-time">Time</div>
              <div className="caller">
                <span>Caller</span>
                {!tracks.includes("caller") && <small className="vr-no-rec">No recording</small>}
              </div>
              <div className="model">
                <span>Voice model</span>
                {!tracks.includes("model") && <small className="vr-no-rec">No recording</small>}
              </div>
            </div>
            <div
              ref={timeline}
              className="vr-timeline"
              tabIndex={0}
              aria-label="Voice timeline"
              onScroll={updateViewRange}
            >
              {viewMode === "compact" ? (
                <CompactDuplexList
                  rows={rows}
                  buffers={audio.buffers}
                  selected={selected}
                  position={position}
                  playing={playing}
                  onSelect={select}
                  onListenSlice={listenSlice}
                  onPlayGap={playGap}
                />
              ) : (
                <div
                  className="vr-grid-2 vr-timeline-canvas"
                  style={{ height, backgroundSize: `100% ${tickStep * TIMELINE_SCALE}px` }}
                >
                  <div className="vr-ruler tabular">
                    {Array.from({ length: Math.floor(duration / 1000 / tickStep) + 1 }, (_, i) => (
                      <button
                        key={i}
                        style={{ top: i * tickStep * TIMELINE_SCALE }}
                        onClick={() => seek(i * tickStep * 1000, playing)}
                      >
                        {shortSeconds(i * tickStep * 1000)}
                      </button>
                    ))}
                  </div>
                  <EventLane
                    speaker="caller"
                    events={columns[0]}
                    gaps={gapsBySpeaker.caller}
                    buffer={audio.buffers.caller}
                    scale={TIMELINE_SCALE}
                    selected={selected}
                    onSelect={select}
                    onListen={listen}
                    onPlayGap={playGap}
                  />
                  <EventLane
                    speaker="model"
                    events={modelAndBgEvents}
                    gaps={gapsBySpeaker.model}
                    buffer={audio.buffers.model}
                    scale={TIMELINE_SCALE}
                    selected={selected}
                    onSelect={select}
                    onListen={listen}
                    onPlayGap={playGap}
                  />
                  <div className="vr-cursor" style={{ top: y(position, TIMELINE_SCALE) }} />
                </div>
              )}
            </div>
          </div>

          <aside>
            <div className="vr-notes">
              <div className="vr-notes-head">
                <h4>
                  Note at <span className="tabular">{seconds(anchor?.ms ?? position)}</span>
                </h4>
                <button className="btn btn-sm" disabled={saving || !draft.trim()} onClick={save}>
                  Save note
                </button>
              </div>
              <textarea
                ref={noteBox}
                rows={3}
                aria-label="Voice note"
                placeholder="Write a note on what you hear…"
                value={draft}
                disabled={saving}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === "Enter") void save();
                }}
                onChange={(e) => {
                  const value = e.target.value;
                  setDraft(value);
                  const active = (ev: VoiceEvent) => position >= ev.start_ms && position <= ev.end_ms;
                  const event = selected && active(selected) ? selected : events.find(active);
                  setAnchor(value ? anchor ?? { ms: position, turn: event?.turn ?? 0 } : null);
                }}
              />
              {error && (
                <div role="alert" style={{ color: "var(--crimson)", marginTop: 4 }}>
                  {error}
                </div>
              )}
              {visibleAnnotations.length > 0 && (
                <div className="vr-notes-list">
                  {visibleAnnotations.map((a) => {
                    const match = /^\[(\d+\.\d+) s\]/.exec(a.note_text);
                    const ms = match ? Number(match[1]) * 1000 : events.find((e) => e.turn === a.turn_number)?.start_ms;
                    return (
                      <div className="vr-note" key={a.annotation_id}>
                        <button
                          className="vr-link"
                          disabled={ms == null}
                          onClick={() => {
                            if (ms != null) {
                              seek(ms, false);
                              reveal(ms);
                              setTurn(a.turn_number);
                            }
                          }}
                        >
                          {a.note_text}
                        </button>
                        <button className="nb-note-del vr-note-del" onClick={() => onDelete(a.annotation_id)}>
                          Delete
                        </button>
                      </div>
                    );
                  })}
                  {!showAllNotes && detail.annotations.length > 6 && (
                    <button
                      type="button"
                      className="text-action"
                      style={{ marginTop: 4 }}
                      onClick={() => setShowAllNotes(true)}
                    >
                      Show more ({detail.annotations.length - 6} more)
                    </button>
                  )}
                </div>
              )}
            </div>

            <div className="vr-inspector" ref={inspector}>
              {selected ? (
                <>
                  <div className={"vr-heading " + selected.lane}>
                    <span>{labels[selected.lane]}</span>
                    <span className="tabular" style={{ fontWeight: 400 }}>
                      {seconds(selected.start_ms)}
                      {selectedEndMs > selected.start_ms && `–${seconds(selectedEndMs)}`}
                    </span>
                  </div>
                  <div className="vr-event-title">{shortEventType(selected.type)}</div>
                  {selectedText && <p>{selectedText}</p>}
                  {available.length > 0 && (
                    <button
                      className="btn btn-sm"
                      onClick={() =>
                        fragments.length > 1
                          ? playEvent(fragments[0], fragments[fragments.length - 1].end_ms)
                          : playEvent(selected)
                      }
                    >
                      <PlayIcon />
                      <span>{selectedEndMs > selected.start_ms ? "Play clip" : "Play from event"}</span>
                    </button>
                  )}
                  <details className="vr-raw" key={selected.id}>
                    <summary>Source event</summary>
                    <pre>{JSON.stringify(selected.event, null, 2)}</pre>
                  </details>
                  {lists.map(([title, list]) => {
                    if (!list.length) return null;
                    const expanded = !!expandedLists[title];
                    const shown = expanded ? list : list.slice(0, 6);
                    return (
                      <div key={title}>
                        <h4>{title}</h4>
                        {shown.map((e) => (
                          <button
                            className={"vr-link " + e.lane}
                            key={e.id}
                            aria-pressed={e === selected}
                            onClick={() => select(e, true)}
                          >
                            <span className="vr-link-time tabular">{seconds(e.start_ms)}</span>
                            <span className="vr-link-type">{shortEventType(e.type)}</span>
                            {e.text && <span className="vr-link-text">{e.text}</span>}
                          </button>
                        ))}
                        {!expanded && list.length > 6 && (
                          <button
                            type="button"
                            className="text-action"
                            style={{ marginTop: 4 }}
                            onClick={() => setExpandedLists((m) => ({ ...m, [title]: true }))}
                          >
                            Show more ({list.length - 6} more)
                          </button>
                        )}
                      </div>
                    );
                  })}
                </>
              ) : (
                <span className="muted">Select a turn to inspect it.</span>
              )}
            </div>
          </aside>
        </div>
      </div>
    </section>
  );
}
