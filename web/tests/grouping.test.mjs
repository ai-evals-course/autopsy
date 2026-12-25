import assert from "node:assert/strict";
import test from "node:test";
import { compareGroup, moveNote, parsePlans } from "../src/grouping.ts";

const group = (notes, nearMiss) => ({
  name: "Drops an order prefix",
  definition: "Exclude incomplete IDs.",
  notes,
  nearMiss,
});
const reply = (behavior, errorType = []) => JSON.stringify({ behavior, errorType });

test("Reject unknown evidence, repeated assignments and contradictory near misses", () => {
  for (const groups of [
    [group([0])],
    [group([5])],
    [group([1, 2]), group([2])],
    [group([1], 1)],
    [group([1], 9)],
  ]) {
    assert.throws(() => parsePlans(reply(groups), 4));
  }
  assert.throws(() => parsePlans("no draft", 4));
});

test("Keep successes and uncertain notes out of examples and collapse renamed drafts", () => {
  const plans = parsePlans(
    reply([group([1, 2, 3], 4)], [{ ...group([2, 1]), name: "Renamed" }]),
    4,
    new Set([3, 4]),
  );
  assert.equal(plans.length, 1);
  assert.deepEqual(plans[0].groups[0].notes, [1, 2]);
  assert.equal(plans[0].groups[0].nearMiss, 4);
  assert.deepEqual(parsePlans(reply([]), 4), []);
});

test("Show splits and let reviewers reassign or ungroup without changing the alternative", () => {
  const [a, b] = parsePlans(reply([group([1, 2]), group([3, 4], 1)], [group([1, 2, 3, 4])]), 4);
  assert.match(compareGroup(b.groups[0], a), /Split across 2/);
  const moved = moveNote(a.groups, 1, 1);
  assert.deepEqual(
    moved.map((g) => g.notes),
    [[2], [3, 4, 1]],
  );
  assert.equal(moved[1].nearMiss, undefined);
  assert.deepEqual(
    moveNote(moved, 1, -1).map((g) => g.notes),
    [[2], [3, 4]],
  );
  assert.deepEqual(b.groups[0].notes, [1, 2, 3, 4]);
});
