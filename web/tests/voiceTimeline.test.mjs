// Run with Node 22.6+ via node --experimental-strip-types --test tests/voiceTimeline.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import {
  clusters,
  compactRows,
  eventsFor,
  groupText,
  horizontalWaveform,
  related,
  uncoveredRegions,
  waveform,
  waveformSlice,
} from "../src/components/voiceTimeline.ts";

const delta = (start_ms, text) => ({
  type: "session.input_transcript.delta", event: { delta: text },
  start_ms, end_ms: start_ms + 200, text,
});

test("preserve fragments and interleaved events when reading one phrase", () => {
  const events = [
    delta(0, "Some"), { type: "frame_drop", event: {}, start_ms: 20, end_ms: 30, text: "" },
    delta(200, "thing"), delta(400, " went"), delta(600, " wrong"), delta(800, "."),
    delta(1000, " "), delta(1200, "Again."), delta(2500, "Next"),
  ];
  const groups = clusters(events);
  assert.equal(groups.length, 2);
  assert.equal(groupText(groups[0]), "Something went wrong. Again.");
  assert.deepEqual(groups.flat(), events);
});

test("the waveform comes from the recording even without logged speech", () => {
  const samples = new Float32Array(68);
  samples[5] = 0.6;
  samples[48] = -0.8;
  const buffer = { sampleRate: 68, duration: 1, getChannelData: () => samples };
  const [covered, outside] = waveform(buffer, [delta(0, "Hello")]);
  assert.match(covered, / 5h/);
  assert.match(outside, / 48h/);
  assert.equal(waveform(buffer, [])[1], covered + outside);
  samples.fill(0);
  assert.deepEqual(waveform(buffer, []), ["", ""]);
});

test("horizontal overview waveform and uncovered audio gap detection flag unlogged speech", () => {
  const rate = 1000;
  const samples = new Float32Array(2000); // 2 seconds
  // 0..400ms covered by transcript
  for (let i = 50; i < 350; i++) samples[i] = 0.5;
  // 1000..1500ms audible with NO transcript -> should be detected as an uncovered gap
  for (let i = 1000; i < 1500; i++) samples[i] = 0.7;
  const buffer = { sampleRate: rate, duration: 2, getChannelData: () => samples };
  const events = [{ type: "session.input_transcript.delta", event: { delta: "Hi" }, start_ms: 0, end_ms: 400, text: "Hi" }];

  const [normal, unlogged] = horizontalWaveform(buffer, events, 2000, 20);
  assert.ok(normal.length > 0);
  assert.ok(unlogged.length > 0);

  const gaps = uncoveredRegions("caller", buffer, events);
  assert.equal(gaps.length, 1);
  assert.equal(gaps[0].lane, "caller");
  assert.ok(gaps[0].start_ms <= 1050 && gaps[0].end_ms >= 1450);

  // Separate uncovered spans with a covered transcript between them must NOT merge
  const samples2 = new Float32Array(3000);
  for (let i = 100; i < 700; i++) samples2[i] = 0.6;
  for (let i = 900; i < 1200; i++) samples2[i] = 0.6;
  for (let i = 1350; i < 2000; i++) samples2[i] = 0.6;
  const buf2 = { sampleRate: rate, duration: 3, getChannelData: () => samples2 };
  const ev2 = [{ type: "session.input_transcript.delta", event: { delta: "ok" }, start_ms: 850, end_ms: 1250, text: "ok" }];
  const splitGaps = uncoveredRegions("caller", buf2, ev2);
  assert.equal(splitGaps.length, 2);
});

test("link nested backend calls to delegations and results by ID, never proximity", () => {
  const events = [
    { type: "session.delegation.created", delegation: { id: "d" } },
    { type: "response.event", delegation_id: "d", event: {
      type: "response.output_item.done", item: { call_id: "c" },
    } },
    { type: "function_call_output", call_id: "c" },
    { type: "session.delegation.created", delegation: { id: "other" } },
  ];
  const turns = events.map((event, i) => ({
    turn: i + 1, spans: [{ span_id: String(i), metadata_json: JSON.stringify({ event, start_ms: 500 }) }],
  }));
  const [request, call, result, other] = eventsFor({ turns });
  assert.equal(call.type, "response.output_item.done");
  assert.ok(related(request, call));
  assert.ok(related(call, result));
  assert.ok(!related(other, call));
});

test("compactRows pairs simultaneous speech, folds background into model, and marks long pauses", () => {
  const caller = [
    { id: "c1", lane: "caller", turn: 2, type: "session.input_transcript.delta", event: { delta: "Hi there" }, start_ms: 5200, end_ms: 7000, text: "Hi there" },
  ];
  const model = [
    { id: "m1", lane: "model", turn: 1, type: "session.output_transcript.delta", event: { delta: "Hello!" }, start_ms: 0, end_ms: 600, text: "Hello!" },
    { id: "m2", lane: "model", turn: 3, type: "session.output_transcript.delta", event: { delta: "Sure" }, start_ms: 5400, end_ms: 6100, text: "Sure" },
  ];
  const bg = [
    { id: "b1", lane: "background", turn: 4, type: "response.output_item.done", event: {}, start_ms: 10000, end_ms: 10500, text: "lookup_order" },
  ];
  const gaps = { caller: [], model: [{ lane: "model", start_ms: 6200, end_ms: 8000, peak: 0.6 }] };
  const rows = compactRows([caller, model, bg], gaps, 24);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].model.length, 1);
  assert.equal(rows[0].caller.length, 0);
  // Row 1 pairs caller 5.2s with overlapping model 5.4s and model gap 6.2s
  assert.ok(rows[1].silenceBeforeMs >= 4000);
  assert.equal(rows[1].caller.length, 1);
  assert.equal(rows[1].model.length, 2);
  // Row 2 folds background tool call into model side
  assert.equal(rows[2].model.length, 1);
  assert.equal(rows[2].model[0].lane, "background");

  // waveformSlice draws SVG path for the requested slice
  const samples = new Float32Array(2000);
  for (let i = 500; i < 1500; i++) samples[i] = 0.5;
  const buf = { sampleRate: 1000, duration: 2, getChannelData: () => samples };
  assert.ok(waveformSlice(buf, 500, 1500, 12).length > 0);
  assert.equal(waveformSlice(buf, 0, 200, 12), "");
});
