import type { TraceDetail } from "../types";
import type { Speaker } from "./useVoiceAudio";

export type Lane = Speaker | "background";
export const labels = { caller: "Caller", model: "Voice model", background: "Background" };
export const lanes = ["caller", "model", "background"] as const;
export const px = 68; // default pixels per second for legacy helpers/tests
export const y = (ms: number, scale = px) => (ms * scale) / 1000;

/** Clock timestamp with tenths of a second: 0:05.2, 4:46.8 */
export const seconds = (ms: number) => {
  const clamped = Math.max(0, ms);
  const totalSec = clamped / 1000;
  const mins = Math.floor(totalSec / 60);
  const rem = totalSec - mins * 60;
  return `${mins}:${rem.toFixed(1).padStart(4, "0")}`;
};

/** Whole-second clock tick for axes and rulers: 0:00, 0:06, 1:12, 4:47 */
export const shortSeconds = (ms: number) => {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
};

/** Compact duration for spans and gaps: 2.2s, 1m 14s */
export const formatSpanDuration = (ms: number) => {
  const s = Math.max(0, ms) / 1000;
  if (s >= 60) {
    const mins = Math.floor(s / 60);
    const rem = Math.round(s % 60);
    return rem ? `${mins}m ${rem}s` : `${mins}m`;
  }
  return `${s.toFixed(1)}s`;
};

interface Payload {
  type: string;
  event?: { type?: string; item?: { call_id?: string } };
  call_id?: string;
  item_id?: string;
  item?: { call_id?: string };
  delegation_id?: string;
  delegation?: { id?: string };
  delta?: unknown;
  transcript?: string;
  is_transcript?: boolean;
}

export interface VoiceEvent {
  lane: Lane;
  start_ms: number;
  end_ms: number;
  event: Payload;
  turn: number;
  text: string;
  type: string;
  id: string;
  parent?: string;
  delegation?: string;
  call?: string;
}

export interface AudioGap {
  lane: Speaker;
  start_ms: number;
  end_ms: number;
  peak: number;
}

export type CompactItem =
  | {
      kind: "group";
      key: string;
      side: Speaker;
      lane: Lane;
      start_ms: number;
      end_ms: number;
      group: VoiceEvent[];
    }
  | {
      kind: "gap";
      key: string;
      side: Speaker;
      lane: Speaker;
      start_ms: number;
      end_ms: number;
      gap: AudioGap;
    };

export interface CompactRow {
  key: string;
  start_ms: number;
  end_ms: number;
  silenceBeforeMs: number;
  caller: CompactItem[];
  model: CompactItem[];
}

export function eventsFor(detail: TraceDetail): VoiceEvent[] {
  return detail.turns.flatMap((t) =>
    t.spans.map((span) => {
      const { lane, start_ms, end_ms, event } = JSON.parse(span.metadata_json!);
      const raw: Payload = event;
      return {
        lane,
        start_ms,
        end_ms,
        event,
        turn: t.turn,
        type: typeof raw.event?.type === "string" ? raw.event.type : raw.type,
        id: span.span_id,
        parent: span.parent_span_id,
        delegation: raw.delegation_id || raw.delegation?.id,
        call: raw.call_id || raw.item?.call_id || raw.event?.item?.call_id,
        text: span.content === raw.type ? "" : span.content,
      };
    }),
  );
}

export function related(a: VoiceEvent, b: VoiceEvent) {
  return (
    a !== b &&
    (a.id === b.parent ||
      b.id === a.parent ||
      (a.delegation && a.delegation === b.delegation) ||
      (a.call && a.call === b.call))
  );
}

export function isDelta(e: VoiceEvent) {
  return typeof e.event.delta === "string";
}

export function isTranscriptEvent(event: VoiceEvent) {
  return Boolean(
    event.event.is_transcript ??
      (isDelta(event) || event.event.transcript || /transcript|^(user|assistant)$/i.test(event.type)),
  );
}

export function shortEventType(type: string) {
  if (/input_transcript/i.test(type)) return "Transcript";
  if (/output_transcript/i.test(type)) return "Transcript";
  if (/transcript/i.test(type)) return "Transcript";
  if (type === "response.output_item.done" || type === "function_call") return "Tool call";
  if (type === "function_call_output") return "Tool result";
  if (type === "session.delegation.created") return "Delegation";
  if (/speech_started/i.test(type)) return "Speech started";
  if (/speech_stopped/i.test(type)) return "Speech stopped";
  if (/interrupt/i.test(type)) return "Interrupted";
  if (/error/i.test(type)) return "Error";
  return type;
}

// Stitch adjacent fragments for reading. Keep all ticks, including non-speech events
// interleaved with deltas. Other labels only share a card if they would collide.
export function clusters(events: VoiceEvent[], scale = px) {
  const groups: VoiceEvent[][] = [];
  let previous: VoiceEvent | undefined;
  const collidePx = Math.min(64, Math.max(20, scale * 0.95));
  for (const event of events) {
    const last = groups.at(-1);
    const midWord = previous ? !/[\s.!?]$/.test(previous.text) : false;
    const sameItem = previous && previous.event.item_id === event.event.item_id;
    const continues =
      isDelta(event) &&
      previous &&
      previous.type === event.type &&
      ((sameItem && event.start_ms - previous.end_ms <= (midWord ? 1200 : 800)) ||
        (midWord && event.start_ms - previous.end_ms <= 500));
    const sameInstant =
      last &&
      last[0].lane === event.lane &&
      y(event.start_ms - last[0].start_ms, scale) < collidePx;
    if (last && (continues || sameInstant)) last.push(event);
    else {
      groups.push([event]);
      previous = undefined;
    }
    if (isDelta(event)) previous = event;
  }
  return groups;
}

export function groupText(group: VoiceEvent[]) {
  const deltas = group.filter(isDelta);
  return deltas.length ? deltas.map((e) => e.text).join("") : group.map((e) => e.text).filter(Boolean).join(" ");
}

/**
 * Build chronological 2-column duplex rows (Caller | Voice model) with zero dead silence whitespace.
 * Background/tool events are folded into the Voice model column.
 * Overlapping items on opposite sides share a row so barge-ins are immediately visible.
 */
export function compactRows(
  columns: VoiceEvent[][],
  gaps: Record<Speaker, AudioGap[]>,
  scale = 28,
): CompactRow[] {
  const items: CompactItem[] = [];

  for (const [colIdx, lane] of lanes.entries()) {
    const side: Speaker = lane === "caller" ? "caller" : "model";
    for (const g of clusters(columns[colIdx], scale)) {
      const start_ms = g[0].start_ms;
      const end_ms = g.reduce((m, e) => Math.max(m, e.end_ms), start_ms);
      items.push({
        kind: "group",
        key: g[0].id,
        side,
        lane,
        start_ms,
        end_ms,
        group: g,
      });
    }
  }

  for (const speaker of ["caller", "model"] as const) {
    for (const gap of gaps[speaker]) {
      items.push({
        kind: "gap",
        key: `gap-${speaker}-${gap.start_ms}`,
        side: speaker,
        lane: speaker,
        start_ms: gap.start_ms,
        end_ms: gap.end_ms,
        gap,
      });
    }
  }

  items.sort((a, b) => a.start_ms - b.start_ms || (a.side === "caller" ? -1 : 1));

  const rows: CompactRow[] = [];
  for (const item of items) {
    const prev = rows.at(-1);
    // Pair onto the previous row when this item overlaps in time with the opposite speaker
    const overlapsOpposite =
      prev &&
      item.start_ms < prev.end_ms + 350 &&
      ((item.side === "caller" && prev.model.length > 0) ||
        (item.side === "model" && prev.caller.length > 0));
    // Also stack closely consecutive items on the same side while the opposite side is still talking
    const fitsActiveOverlap =
      prev &&
      prev.caller.length > 0 &&
      prev.model.length > 0 &&
      item.start_ms < prev.end_ms;

    if (overlapsOpposite || fitsActiveOverlap) {
      prev[item.side].push(item);
      prev.end_ms = Math.max(prev.end_ms, item.end_ms);
    } else {
      const silenceBeforeMs = prev ? Math.max(0, item.start_ms - prev.end_ms) : 0;
      rows.push({
        key: item.key,
        start_ms: item.start_ms,
        end_ms: item.end_ms,
        silenceBeforeMs,
        caller: item.side === "caller" ? [item] : [],
        model: item.side === "model" ? [item] : [],
      });
    }
  }

  return rows;
}

function transcriptCoverage(events: VoiceEvent[], buckets: number, bucketMs: number) {
  const covered = new Uint8Array(buckets);
  for (const event of events) {
    if (isTranscriptEvent(event) && event.text && event.end_ms > event.start_ms) {
      const a = Math.max(0, Math.floor(event.start_ms / bucketMs));
      const b = Math.min(buckets, Math.ceil(event.end_ms / bucketMs));
      covered.fill(1, a, b);
    }
  }
  return covered;
}

// Each vertical pixel represents an interval in this speaker's recording, independent of events.
export function waveform(buffer: AudioBuffer, events: VoiceEvent[], scale = px, halfWidth = 11) {
  const data = buffer.getChannelData(0);
  const rows = Math.ceil(buffer.duration * scale);
  const covered = transcriptCoverage(events, rows, 1000 / scale);
  const paths = ["", ""];
  const step = buffer.sampleRate / scale;
  const center = halfWidth + 1;
  for (let row = 0; row < rows; row++) {
    let peak = 0;
    const end = Math.min(data.length, Math.floor((row + 1) * step));
    for (let i = Math.floor(row * step); i < end; i++) peak = Math.max(peak, Math.abs(data[i]));
    if (peak < 0.008) continue;
    const width = Math.min(halfWidth, Math.max(1, Math.round(halfWidth * Math.pow(peak, 0.78))));
    paths[!covered[row] && peak >= 0.04 ? 1 : 0] += "M" + (center - width) + " " + row + "h" + 2 * width;
  }
  return paths;
}

/** Vertical waveform SVG paths for a specific time slice [startMs, endMs] inside a compact row. */
export function waveformSlice(
  buffer: AudioBuffer,
  startMs: number,
  endMs: number,
  rows = 36,
  halfWidth = 9,
  uncoveredOnly = false,
): string {
  const data = buffer.getChannelData(0);
  const safeStart = Math.max(0, startMs);
  const safeEnd = Math.max(safeStart + 100, endMs);
  const stepMs = (safeEnd - safeStart) / rows;
  const center = halfWidth + 1;
  let path = "";
  for (let row = 0; row < rows; row++) {
    const s0 = Math.floor(((safeStart + row * stepMs) / 1000) * buffer.sampleRate);
    const s1 = Math.min(data.length, Math.ceil(((safeStart + (row + 1) * stepMs) / 1000) * buffer.sampleRate));
    if (s0 >= data.length || s1 <= s0) continue;
    let peak = 0;
    const stride = Math.max(1, Math.floor((s1 - s0) / 48));
    for (let i = s0; i < s1; i += stride) {
      const v = Math.abs(data[i]);
      if (v > peak) peak = v;
    }
    if (peak < (uncoveredOnly ? 0.025 : 0.006)) continue;
    const width = Math.min(halfWidth, Math.max(1, Math.round(halfWidth * Math.pow(peak, 0.65))));
    path += `M${center - width} ${row}h${2 * width}`;
  }
  return path;
}

// Horizontal overview waveform across the full call duration for the top parallel tracks.
export function horizontalWaveform(
  buffer: AudioBuffer,
  events: VoiceEvent[],
  durationMs: number,
  cols = 480,
  halfHeight = 11,
) {
  const data = buffer.getChannelData(0);
  const totalMs = Math.max(durationMs, buffer.duration * 1000, 1);
  const bucketMs = totalMs / cols;
  const covered = transcriptCoverage(events, cols, bucketMs);
  const paths = ["", ""];
  const center = halfHeight + 2;
  for (let col = 0; col < cols; col++) {
    const startSample = Math.floor(((col * bucketMs) / 1000) * buffer.sampleRate);
    if (startSample >= data.length) break;
    const endSample = Math.min(data.length, Math.ceil((((col + 1) * bucketMs) / 1000) * buffer.sampleRate));
    let peak = 0;
    // Stride large buckets so long calls stay instant on the main thread
    const stride = Math.max(1, Math.floor((endSample - startSample) / 128));
    for (let i = startSample; i < endSample; i += stride) {
      const v = Math.abs(data[i]);
      if (v > peak) peak = v;
    }
    if (peak < 0.008) continue;
    const h = Math.min(halfHeight, Math.max(1, Math.round(halfHeight * Math.pow(peak, 0.75))));
    paths[!covered[col] && peak >= 0.04 ? 1 : 0] += `M${col} ${center - h}v${2 * h}`;
  }
  return paths;
}

// Detect sustained audible regions in a speaker's recording that have no transcript event covering them.
// Brief pauses between untranscribed words are merged unless a covered transcript occurs between them.
export function uncoveredRegions(
  lane: Speaker,
  buffer: AudioBuffer,
  events: VoiceEvent[],
  minDurationMs = 450,
  mergeGapMs = 750,
  frameMs = 50,
): AudioGap[] {
  const data = buffer.getChannelData(0);
  const frames = Math.ceil((buffer.duration * 1000) / frameMs);
  if (!frames) return [];
  const covered = transcriptCoverage(events, frames, frameMs);
  const samplesPerFrame = (buffer.sampleRate * frameMs) / 1000;
  const raw: AudioGap[] = [];
  let current: AudioGap | null = null;
  let sawCoveredSinceCurrent = false;

  for (let f = 0; f < frames; f++) {
    if (covered[f]) {
      if (current) sawCoveredSinceCurrent = true;
      continue;
    }
    const start = Math.floor(f * samplesPerFrame);
    const end = Math.min(data.length, Math.floor((f + 1) * samplesPerFrame));
    let peak = 0;
    const stride = Math.max(1, Math.floor((end - start) / 64));
    for (let i = start; i < end; i += stride) {
      const v = Math.abs(data[i]);
      if (v > peak) peak = v;
    }
    if (peak >= 0.045) {
      const fStart = f * frameMs;
      const fEnd = (f + 1) * frameMs;
      if (current && !sawCoveredSinceCurrent && fStart - current.end_ms <= mergeGapMs) {
        current.end_ms = fEnd;
        current.peak = Math.max(current.peak, peak);
      } else {
        if (current) raw.push(current);
        current = { lane, start_ms: fStart, end_ms: fEnd, peak };
        sawCoveredSinceCurrent = false;
      }
    }
  }
  if (current) raw.push(current);
  return raw.filter((g) => g.end_ms - g.start_ms >= minDurationMs);
}
