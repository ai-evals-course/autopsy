// Run with Node 22.6+ via node --experimental-strip-types --test tests/voiceTimeline.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import { clusters, eventsFor, groupText, related, waveform } from "../src/components/voiceTimeline.ts";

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
