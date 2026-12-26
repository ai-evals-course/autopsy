import { useCallback, useEffect, useRef, useState } from "react";

export type Speaker = "caller" | "model";
type Mode = Speaker | "both";
type Recordings = Partial<Record<Speaker, AudioBuffer>>;

// Both sources start on the same Web Audio clock, even when one recording is shorter.
export function useVoiceAudio(base: string, tracks: Speaker[], durationMs: number) {
  const [buffers, setBuffers] = useState<Recordings>({});
  const [loading, setLoading] = useState(!!tracks.length);
  const [errors, setErrors] = useState<Speaker[]>([]);
  const [mode, setMode] = useState<Mode>("both");
  const [position, setPosition] = useState(0);
  const [playing, setPlaying] = useState(false);
  const context = useRef<AudioContext | null>(null);
  const sources = useRef<AudioBufferSourceNode[]>([]);
  const frame = useRef(0);
  const lanes = tracks.join(",");
  const duration = Math.max(durationMs, ...Object.values(buffers).map(b => b.duration * 1000), 1);
  const available = tracks.filter(lane => buffers[lane]);

  function stop() {
    cancelAnimationFrame(frame.current);
    sources.current.forEach(s => s.stop());
    sources.current = [];
  }

  useEffect(() => {
    const abort = new AbortController();
    async function load() {
      const decoded: Recordings = {};
      const failed: Speaker[] = [];
      await Promise.all(tracks.map(async lane => {
        try {
          const response = await fetch(base + "/" + lane, { signal: abort.signal });
          if (!response.ok) throw new Error();
          const decoder = new OfflineAudioContext(1, 1, 24000);
          const buffer = await decoder.decodeAudioData(await response.arrayBuffer());
          if (buffer.numberOfChannels !== 1) throw new Error("Expected a mono track");
          decoded[lane] = buffer;
        } catch {
          failed.push(lane);
        }
      }));
      if (!abort.signal.aborted) {
        setBuffers(decoded);
        setErrors(failed);
        setLoading(false);
      }
    }
    void load();
    return () => {
      abort.abort();
      stop();
      void context.current?.close();
      context.current = null;
    };
  }, [base, lanes]);

  const seek = useCallback((ms: number, play = false, until = duration, listen = mode) => {
    const available = Object.keys(buffers) as Speaker[];
    stop();
    const from = Math.max(0, Math.min(ms, duration));
    const end = Math.min(duration, until);
    setPosition(from);
    setPlaying(false);
    setMode(listen);
    if (!play || !available.length || from >= end) return;
    const ctx = context.current ??= new AudioContext();
    void ctx.resume();
    const start = ctx.currentTime;
    for (const lane of available) {
      const buffer = buffers[lane]!;
      if ((listen !== "both" && lane !== listen) || buffer.duration * 1000 <= from) continue;
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(ctx.destination);
      source.start(start, from / 1000, (end - from) / 1000);
      sources.current.push(source);
    }
    setPlaying(true);
    function tick() {
      const now = from + (ctx.currentTime - start) * 1000;
      setPosition(Math.min(end, now));
      if (now < end) frame.current = requestAnimationFrame(tick);
      else setPlaying(false);
    }
    tick();
  }, [buffers, duration, mode]);

  return { buffers, loading, errors, mode, position, playing, duration, available, seek };
}
