import type { TraceDetail } from "../types";
import type { Speaker } from "./useVoiceAudio";

export type Lane = Speaker | "background";
export const labels = { caller: "Caller", model: "Voice model", background: "Background agent" };
export const lanes = ["caller", "model", "background"] as const;
export const px = 68; // pixels per second
export const y = (ms: number) => ms * px / 1000;
export const seconds = (ms: number) => (ms / 1000).toFixed(2) + " s";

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

export function eventsFor(detail: TraceDetail): VoiceEvent[] {
  return detail.turns.flatMap(t => t.spans.map(span => {
    const { lane, start_ms, end_ms, event } = JSON.parse(span.metadata_json!);
    const raw: Payload = event;
    return {
      lane, start_ms, end_ms, event, turn: t.turn,
      type: typeof raw.event?.type === "string" ? raw.event.type : raw.type,
      id: span.span_id,
      parent: span.parent_span_id,
      delegation: raw.delegation_id || raw.delegation?.id,
      call: raw.call_id || raw.item?.call_id || raw.event?.item?.call_id,
      text: span.content === raw.type ? "" : span.content,
    };
  }));
}

export function related(a: VoiceEvent, b: VoiceEvent) {
  return a !== b && (a.id === b.parent || b.id === a.parent ||
    (a.delegation && a.delegation === b.delegation) || (a.call && a.call === b.call));
}

export function isDelta(e: VoiceEvent) {
  return typeof e.event.delta === "string";
}

// Stitch adjacent fragments for reading. Keep all ticks, including non-speech events
// interleaved with deltas. Other labels only share a card if they would collide.
export function clusters(events: VoiceEvent[]) {
  const groups: VoiceEvent[][] = [];
  let previous: VoiceEvent | undefined;
  for (const event of events) {
    const last = groups.at(-1);
    const continues = isDelta(event) && previous && previous.type === event.type &&
      previous.event.item_id === event.event.item_id && event.start_ms - previous.end_ms <= 400;
    if (last && (continues || y(event.start_ms - last[0].start_ms) < 64)) last.push(event);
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
  return deltas.length ? deltas.map(e => e.text).join("") : group.map(e => e.text).filter(Boolean).join(" · ");
}

// Each vertical pixel represents an interval in this speaker's recording, independent of events.
export function waveform(buffer: AudioBuffer, events: VoiceEvent[]) {
  const data = buffer.getChannelData(0);
  const rows = Math.ceil(buffer.duration * px);
  const covered = new Uint8Array(rows);
  for (const event of events) {
    const transcript = event.event.is_transcript ?? (isDelta(event) || event.event.transcript ||
      /transcript|^(user|assistant)$/i.test(event.type));
    if (transcript && event.text && event.end_ms > event.start_ms) {
      covered.fill(1, Math.floor(y(event.start_ms)), Math.ceil(y(event.end_ms)));
    }
  }
  const paths = ["", ""];
  const step = buffer.sampleRate / px;
  for (let row = 0; row < rows; row++) {
    let peak = 0;
    const end = Math.min(data.length, Math.floor((row + 1) * step));
    for (let i = Math.floor(row * step); i < end; i++) peak = Math.max(peak, Math.abs(data[i]));
    if (peak < 0.005) continue;
    const width = Math.min(22, Math.ceil(25 * Math.sqrt(peak)));
    paths[!covered[row] && peak >= 0.04 ? 1 : 0] += "M" + (23 - width) + " " + row + "h" + 2 * width;
  }
  return paths;
}
