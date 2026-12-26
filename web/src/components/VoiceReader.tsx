import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { TraceDetail } from "../types";
import { useVoiceAudio, type Speaker } from "./useVoiceAudio";
import {
  clusters,
  eventsFor,
  groupText,
  isDelta,
  labels,
  lanes,
  px,
  related,
  seconds,
  waveform,
  y,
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

function Wave({
  buffer,
  events,
  speaker,
  onListen,
}: {
  buffer: AudioBuffer;
  events: VoiceEvent[];
  speaker: Speaker;
  onListen: (ms: number) => void;
}) {
  const [normal, uncovered] = useMemo(() => waveform(buffer, events), [buffer, events]);
  return (
    <button
      className="vr-wave"
      style={{ height: buffer.duration * px }}
      aria-label={"Listen to " + labels[speaker]}
      title="Click anywhere to listen to this track"
      onClick={(e) =>
        onListen(e.detail ? ((e.clientY - e.currentTarget.getBoundingClientRect().top) * 1000) / px : 0)
      }
    >
      <svg width="100%" height="100%" viewBox={"0 0 46 " + buffer.duration * px} preserveAspectRatio="none" aria-hidden>
        <path d={normal} stroke="currentColor" />
        <path d={uncovered} stroke="var(--warn)" />
      </svg>
    </button>
  );
}

function GroupLabel({ group }: { group: VoiceEvent[] }) {
  const first = group[0];
  const types = [...new Set(group.map((e) => e.type))];

  return (
    <>
      <span className="vr-type">
        <span className="vr-type-time">{seconds(first.start_ms)}</span>
        <span className="vr-type-name">{types.join(", ")}</span>
        {group.length > 1 && <span className="vr-count">×{group.length}</span>}
      </span>
      <span className="vr-text">{groupText(group)}</span>
    </>
  );
}

const EventLane = memo(function EventLane({
  lane,
  events,
  buffer,
  selected,
  onSelect,
  onListen,
}: {
  lane: Lane;
  events: VoiceEvent[];
  buffer?: AudioBuffer;
  selected?: VoiceEvent;
  onSelect: (e: VoiceEvent) => void;
  onListen: (ms: number, lane: Speaker) => void;
}) {
  return (
    <div className={"vr-lane " + lane}>
      {lane !== "background" && buffer && (
        <Wave speaker={lane} buffer={buffer} events={events} onListen={(ms) => onListen(ms, lane)} />
      )}
      <div className="vr-labels">
        {events.map((e) => (
          <i
            key={e.id}
            className="vr-tick"
            style={{ top: y(e.start_ms), height: Math.max(2, y(e.end_ms - e.start_ms)) }}
          />
        ))}
        {clusters(events).map((group) => (
          <button
            className="vr-event"
            key={group[0].id}
            style={{ top: y(group[0].start_ms) }}
            title={groupText(group) || group[0].type}
            aria-pressed={!!selected && group.includes(selected)}
            onClick={() => onSelect(group[0])}
          >
            <GroupLabel group={group} />
          </button>
        ))}
      </div>
    </div>
  );
});

export function VoiceReader({ detail, dataset, initialTurn, onSave, onDelete }: Props) {
  const tracks = (detail.metadata?.voice_tracks ?? []) as Speaker[];
  const events = useMemo(() => eventsFor(detail), [detail]);
  const columns = useMemo(() => lanes.map((lane) => events.filter((e) => e.lane === lane)), [events]);
  const [turn, setTurn] = useState(initialTurn ?? events[0]?.turn);
  const [follow, setFollow] = useState(true);
  const [draft, setDraft] = useState("");
  const [anchor, setAnchor] = useState<{ ms: number; turn: number } | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const timeline = useRef<HTMLDivElement>(null);
  const inspector = useRef<HTMLDivElement>(null);
  const audio = useVoiceAudio(
    "/api/v1/datasets/" + encodeURIComponent(dataset) + "/traces/" + detail.trace_id + "/audio",
    tracks,
    detail.duration_ms,
  );
  const { duration, position, playing, seek, mode, available } = audio;
  const selected = events.find((e) => e.turn === turn);
  const group = useMemo(
    () => (selected ? clusters(columns[lanes.indexOf(selected.lane)]).find((g) => g.includes(selected)) ?? [] : []),
    [selected, columns],
  );
  const links = useMemo(() => (selected ? events.filter((e) => related(selected, e)) : []), [events, selected]);

  const fragments = useMemo(() => group.filter(isDelta), [group]);
  const lists: [string, VoiceEvent[]][] = [
    ["Events at this point", group.length > 1 ? group : []],
    ["Linked events", links],
  ];

  function reveal(ms: number) {
    const el = timeline.current;
    if (el) el.scrollTop = y(ms) - el.clientHeight * 0.3;
  }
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
    const top = y(position) - el.scrollTop;
    if (top < 0 || top > el.clientHeight * 0.8) reveal(position);
  }, [position, playing, follow]);

  const select = useCallback(
    (event: VoiceEvent, scroll = false) => {
      setTurn(event.turn);
      seek(event.start_ms, false);
      if (scroll) reveal(event.start_ms);
      if (inspector.current && !scroll) inspector.current.scrollTop = 0;
    },
    [seek],
  );

  const listen = useCallback(
    (ms: number, lane: Speaker) => {
      seek(ms, true, duration, lane);
    },
    [seek, duration],
  );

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

  const height = y(duration) + 65;
  const tickStep = Math.max(1, Math.ceil(duration / 500000));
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
        <input
          aria-label="Playback position"
          type="range"
          min={0}
          max={duration}
          value={position}
          onChange={(e) => {
            const ms = e.target.valueAsNumber;
            seek(ms, playing);
            reveal(ms);
          }}
        />
        <span className="mono muted">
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
        <label className="vr-follow">
          <input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} />
          <span>Follow playback</span>
        </label>
      </div>
      <div
        className="vr-key muted"
        title="Click any waveform to listen to that track. Click any event card to inspect its payload."
      >
        {audio.loading ? (
          <span>Loading recordings…</span>
        ) : available.length > 0 ? (
          <span className="vr-legend-warn">
            <span className="vr-swatch" aria-hidden="true" />
            Audio outside transcript intervals
          </span>
        ) : (
          <span>No playable recordings</span>
        )}
        {audio.errors.map((l) => (
          <span role="alert" key={l} style={{ color: "var(--crimson)" }}>
            Could not decode {labels[l]} audio.
          </span>
        ))}
      </div>
      <div className="vr-body">
        <div className="vr-scroll">
          <div className="vr-head vr-grid">
            <div className="vr-head-time">Time</div>
            {lanes.map((l) => (
              <div key={l} className={l}>
                <span>{labels[l]}</span>
                {l !== "background" && !tracks.includes(l) && <small className="vr-no-rec">No recording</small>}
              </div>
            ))}
          </div>
          <div ref={timeline} className="vr-timeline" tabIndex={0} aria-label="Voice timeline">
            <div className="vr-grid" style={{ height, backgroundSize: "100% " + px + "px" }}>
              <div className="vr-ruler">
                {Array.from({ length: Math.floor(duration / 1000 / tickStep) + 1 }, (_, i) => (
                  <button key={i} style={{ top: i * tickStep * px }} onClick={() => seek(i * tickStep * 1000, playing)}>
                    {i * tickStep}s
                  </button>
                ))}
              </div>
              {lanes.map((lane, i) => (
                <EventLane
                  key={lane}
                  lane={lane}
                  events={columns[i]}
                  buffer={lane !== "background" ? audio.buffers[lane] : undefined}
                  selected={selected}
                  onSelect={select}
                  onListen={listen}
                />
              ))}
              <div className="vr-cursor" style={{ top: y(position) }} />
            </div>
          </div>
        </div>
        <aside>
          <div className="vr-inspector" ref={inspector}>
            {selected ? (
              <>
                <div className={"vr-heading meta-inline " + selected.lane}>
                  <span>{labels[selected.lane]}</span>
                  <span className="mono" style={{ fontWeight: 400 }}>
                    {seconds(selected.start_ms)}
                    {selected.end_ms > selected.start_ms && `–${seconds(selected.end_ms)}`}
                  </span>
                </div>
                <strong className="mono">{selected.type}</strong>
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
                            <span className="vr-link-type">{e.type}</span>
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
              Note at <span className="mono">{seconds(anchor?.ms ?? position)}</span>
            </h4>
            <textarea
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
