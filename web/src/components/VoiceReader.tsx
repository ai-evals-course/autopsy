import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { TraceDetail } from "../types";
import { useVoiceAudio, type Speaker } from "./useVoiceAudio";
import {
  clusters,
  eventsFor,
  groupText,
  horizontalWaveform,
  isDelta,
  labels,
  lanes,
  related,
  seconds,
  shortEventType,
  shortSeconds,
  uncoveredRegions,
  waveform,
  y,
  type AudioGap,
  type Lane,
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

const ZOOM_LEVELS = [
  { id: "dense", label: "Dense", scale: 16 },
  { id: "compact", label: "Compact", scale: 28 },
  { id: "detailed", label: "Detailed", scale: 56 },
] as const;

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
        {bgEvents.length > 0 && <span className="background">Background</span>}
      </div>
      <div
        className="vr-ov-tracks"
        role="slider"
        tabIndex={0}
        aria-label="Scrub call timeline"
        aria-valuemin={0}
        aria-valuemax={Math.round(duration)}
        aria-valuenow={Math.round(position)}
        title="Click or drag anywhere to jump across the full call"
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
        <div className="vr-ov-axis mono">
          {ticks.map((t) => (
            <span key={t}>{shortSeconds(t * duration)}</span>
          ))}
        </div>
      </div>
    </div>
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
  const types = [...new Set(group.map((e) => shortEventType(e.type)))];
  const text = groupText(group);

  return (
    <>
      <span className="vr-type">
        <span className="vr-type-time">{seconds(first.start_ms)}</span>
        <span className="vr-type-name">{types.join(", ")}</span>
        {group.length > 1 && <span className="vr-count">×{group.length}</span>}
      </span>
      {text && <span className="vr-text">{text}</span>}
    </>
  );
}

type LaneItem =
  | { kind: "group"; key: string; rawTop: number; top: number; group: VoiceEvent[] }
  | { kind: "gap"; key: string; rawTop: number; top: number; gap: AudioGap };

const EventLane = memo(function EventLane({
  lane,
  events,
  gaps,
  buffer,
  scale,
  selected,
  onSelect,
  onListen,
  onPlayGap,
}: {
  lane: Lane;
  events: VoiceEvent[];
  gaps: AudioGap[];
  buffer?: AudioBuffer;
  scale: number;
  selected?: VoiceEvent;
  onSelect: (e: VoiceEvent) => void;
  onListen: (ms: number, lane: Speaker) => void;
  onPlayGap: (gap: AudioGap) => void;
}) {
  // Combine clustered event cards and untranscribed-audio callouts with gentle anti-overlap placement
  const placed = useMemo(() => {
    const groups = clusters(events, scale);
    const charsPerLine = lane === "background" ? 18 : 32;
    const items: Array<
      | { kind: "group"; key: string; rawTop: number; estH: number; group: VoiceEvent[] }
      | { kind: "gap"; key: string; rawTop: number; estH: number; gap: AudioGap }
    > = groups.map((g) => {
      const text = groupText(g);
      const lines = text ? Math.min(3, Math.ceil(text.length / charsPerLine)) : 0;
      const estH = 28 + lines * 20;
      return { kind: "group", key: g[0].id, rawTop: y(g[0].start_ms, scale), estH, group: g };
    });

    for (const gap of gaps) {
      items.push({
        kind: "gap",
        key: `gap-${gap.lane}-${gap.start_ms}`,
        rawTop: y(gap.start_ms, scale),
        estH: 30,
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
    <div className={"vr-lane " + lane}>
      {lane !== "background" && buffer && (
        <Wave
          speaker={lane}
          buffer={buffer}
          events={events}
          gaps={gaps}
          scale={scale}
          onListen={(ms) => onListen(ms, lane)}
        />
      )}
      <div className="vr-labels">
        {events.map((e) => (
          <i
            key={e.id}
            className="vr-tick"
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
              className="vr-event"
              key={item.key}
              style={{ top: item.top }}
              title={`${item.group[0].type}${groupText(item.group) ? ": " + groupText(item.group) : ""}`}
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
              title={`Audible ${labels[item.gap.lane].toLowerCase()} waveform with no transcript (${seconds(item.gap.start_ms)}–${seconds(item.gap.end_ms)}). Click to listen and note.`}
              onClick={() => onPlayGap(item.gap)}
            >
              <PlayIcon />
              <span className="vr-gap-label">No transcript</span>
              <span className="mono vr-gap-time">
                {((item.gap.end_ms - item.gap.start_ms) / 1000).toFixed(1)}s
              </span>
            </button>
          ),
        )}
      </div>
    </div>
  );
});

export function VoiceReader({ detail, dataset, initialTurn, onSave, onDelete }: Props) {
  const tracks = (detail.metadata?.voice_tracks ?? []) as Speaker[];
  const events = useMemo(() => eventsFor(detail), [detail]);
  const columns = useMemo(() => lanes.map((lane) => events.filter((e) => e.lane === lane)), [events]);
  const [scale, setScale] = useState<number>(28);
  const [turn, setTurn] = useState(initialTurn ?? events[0]?.turn);
  const [follow, setFollow] = useState(true);
  const [draft, setDraft] = useState("");
  const [anchor, setAnchor] = useState<{ ms: number; turn: number } | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [viewRange, setViewRange] = useState<[number, number]>([0, 20000]);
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

  const selected = events.find((e) => e.turn === turn);
  const group = useMemo(
    () =>
      selected ? clusters(columns[lanes.indexOf(selected.lane)], scale).find((g) => g.includes(selected)) ?? [] : [],
    [selected, columns, scale],
  );
  const links = useMemo(() => (selected ? events.filter((e) => related(selected, e)) : []), [events, selected]);

  const fragments = useMemo(() => group.filter(isDelta), [group]);
  const lists: [string, VoiceEvent[]][] = [
    ["Events at this point", group.length > 1 ? group : []],
    ["Linked events", links],
  ];

  const updateViewRange = useCallback(() => {
    const el = timeline.current;
    if (!el) return;
    const startMs = (el.scrollTop / scale) * 1000;
    const endMs = ((el.scrollTop + el.clientHeight) / scale) * 1000;
    setViewRange([startMs, Math.min(duration, endMs)]);
  }, [scale, duration]);

  const reveal = useCallback(
    (ms: number) => {
      const el = timeline.current;
      if (!el) return;
      el.scrollTop = Math.max(0, y(ms, scale) - el.clientHeight * 0.28);
      updateViewRange();
    },
    [scale, updateViewRange],
  );

  useEffect(() => {
    updateViewRange();
  }, [updateViewRange]);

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
    const top = y(position, scale) - el.scrollTop;
    if (top < 0 || top > el.clientHeight * 0.82) reveal(position);
  }, [position, playing, follow, scale, reveal]);

  const select = useCallback(
    (event: VoiceEvent, scroll = false) => {
      setTurn(event.turn);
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

  const playGap = useCallback(
    (gap: AudioGap) => {
      seek(gap.start_ms, true, Math.min(duration, gap.end_ms + 300), gap.lane);
      reveal(gap.start_ms);
      setAnchor({ ms: gap.start_ms, turn: 0 });
    },
    [seek, duration, reveal],
  );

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
    if (saving || !draft.trim() || !anchor) return;
    setSaving(true);
    try {
      await onSave("[" + (anchor.ms / 1000).toFixed(3) + " s] " + draft.trim(), anchor.turn);
      setDraft("");
      setAnchor(null);
      setError("");
    } catch {
      setError("Could not save the note. Your draft is still here.");
    } finally {
      setSaving(false);
    }
  }

  const height = Math.max(240, y(duration, scale) + 96);
  const tickStep = scale <= 18 ? 5 : scale <= 32 ? 2 : 1;
  const hasBg = columns[2].length > 0;
  const visibleLanes = hasBg ? lanes : (["caller", "model"] as const);

  return (
    <section className="voice-reader" aria-label="Voice trace">
      <div className="vr-controls">
        <button
          className="btn btn-primary"
          disabled={!available.length}
          onClick={() => seek(position >= duration ? 0 : position, !playing)}
        >
          {playing ? <PauseIcon /> : <PlayIcon />}
          <span>{playing ? "Pause" : "Play"}</span>
        </button>
        <span className="tabular muted" style={{ fontSize: 12.5 }}>
          {seconds(position)} / {seconds(duration)}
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
        <div className="vr-zoom" role="group" aria-label="Timeline density">
          {ZOOM_LEVELS.map((z) => (
            <button
              key={z.id}
              type="button"
              className={`chip ${scale === z.scale ? "active" : ""}`}
              onClick={() => {
                setScale(z.scale);
                requestAnimationFrame(() => reveal(position));
              }}
            >
              {z.label}
            </button>
          ))}
        </div>
        <label className="vr-follow">
          <input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} />
          <span>Follow</span>
        </label>
        <div style={{ flex: 1 }} />
        {audio.loading && <span className="muted">Loading recordings…</span>}
        {allGaps.length > 0 && (
          <button
            type="button"
            className="btn btn-sm vr-gap-jump"
            title="Audio peaks with no transcript — jump to the next untranscribed segment"
            onClick={jumpNextGap}
          >
            <span className="vr-swatch" aria-hidden="true" />
            <span>
              {allGaps.length} untranscribed ↓
            </span>
          </button>
        )}
        {audio.errors.map((l) => (
          <span role="alert" key={l} style={{ color: "var(--crimson)" }}>
            Could not decode {labels[l]} audio.
          </span>
        ))}
      </div>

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
          <div className={`vr-head vr-grid ${hasBg ? "" : "vr-grid-no-bg"}`}>
            <div className="vr-head-time">Time</div>
            {visibleLanes.map((l) => (
              <div key={l} className={l}>
                <span>{labels[l]}</span>
                {l !== "background" && !tracks.includes(l) && <small className="vr-no-rec">No recording</small>}
              </div>
            ))}
          </div>
          <div
            ref={timeline}
            className="vr-timeline"
            tabIndex={0}
            aria-label="Voice timeline"
            onScroll={updateViewRange}
          >
            <div
              className={`vr-grid ${hasBg ? "" : "vr-grid-no-bg"}`}
              style={{ height, backgroundSize: `100% ${tickStep * scale}px` }}
            >
              <div className="vr-ruler">
                {Array.from({ length: Math.floor(duration / 1000 / tickStep) + 1 }, (_, i) => (
                  <button
                    key={i}
                    style={{ top: i * tickStep * scale }}
                    onClick={() => seek(i * tickStep * 1000, playing)}
                  >
                    {i * tickStep}s
                  </button>
                ))}
              </div>
              {visibleLanes.map((lane, i) => (
                <EventLane
                  key={lane}
                  lane={lane}
                  events={columns[i]}
                  gaps={lane !== "background" ? gapsBySpeaker[lane] : []}
                  buffer={lane !== "background" ? audio.buffers[lane] : undefined}
                  scale={scale}
                  selected={selected}
                  onSelect={select}
                  onListen={listen}
                  onPlayGap={playGap}
                />
              ))}
              <div className="vr-cursor" style={{ top: y(position, scale) }} />
            </div>
          </div>
        </div>
        <aside>
          <div className="vr-inspector" ref={inspector}>
            {selected ? (
              <>
                <div className={"vr-heading " + selected.lane}>
                  <span>{labels[selected.lane]}</span>
                  <span className="tabular" style={{ fontWeight: 400 }}>
                    {seconds(selected.start_ms)}
                    {selected.end_ms > selected.start_ms && `–${seconds(selected.end_ms)}`}
                  </span>
                </div>
                <strong className="mono" style={{ fontSize: 12 }}>
                  {selected.type}
                </strong>
                {selected.text && <p>{selected.text}</p>}
                {available.length > 0 && (
                  <button className="btn btn-sm" onClick={() => playEvent(selected)}>
                    <PlayIcon />
                    <span>{selected.end_ms > selected.start_ms ? "Play clip" : "Play from event"}</span>
                  </button>
                )}
                {fragments.length > 1 && (
                  <>
                    <h4>Transcript</h4>
                    <p>{groupText(fragments)}</p>
                    {available.length > 0 && (
                      <button className="btn btn-sm" onClick={() => playEvent(fragments[0], fragments.at(-1)!.end_ms)}>
                        <PlayIcon />
                        <span>Play phrase</span>
                      </button>
                    )}
                  </>
                )}
                <details key={selected.id}>
                  <summary>Source event</summary>
                  <pre>{JSON.stringify(selected.event, null, 2)}</pre>
                </details>
                {lists.map(
                  ([title, list]) =>
                    list.length > 0 && (
                      <div key={title}>
                        <h4>{title}</h4>
                        {list.map((e) => (
                          <button
                            className={"vr-link " + e.lane}
                            key={e.id}
                            aria-pressed={e === selected}
                            onClick={() => select(e, true)}
                          >
                            <span className="vr-link-time">{seconds(e.start_ms)}</span>
                            <span className="vr-link-type">{shortEventType(e.type)}</span>
                            {e.text && <span className="vr-link-text">{e.text}</span>}
                          </button>
                        ))}
                      </div>
                    ),
                )}
              </>
            ) : (
              <span className="muted">No event selected.</span>
            )}
          </div>
          <div className="vr-notes">
            <h4>
              Note at <span className="tabular">{seconds(anchor?.ms ?? position)}</span>
            </h4>
            <textarea
              ref={noteBox}
              rows={2}
              aria-label="Voice note"
              placeholder="What did you hear?"
              value={draft}
              disabled={saving}
              onChange={(e) => {
                const value = e.target.value;
                setDraft(value);
                const active = (ev: VoiceEvent) => position >= ev.start_ms && position <= ev.end_ms;
                const event = selected && active(selected) ? selected : events.find(active);
                setAnchor(value ? anchor ?? { ms: position, turn: event?.turn ?? 0 } : null);
              }}
            />
            <button className="btn btn-sm" disabled={saving || !draft.trim()} onClick={save}>
              Save note
            </button>
            {error && (
              <div role="alert" style={{ color: "var(--crimson)", marginTop: 6 }}>
                {error}
              </div>
            )}
            {detail.annotations.map((a) => {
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
          </div>
        </aside>
      </div>
    </section>
  );
}
