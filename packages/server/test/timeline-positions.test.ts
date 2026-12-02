import assert from "node:assert/strict";
import { test } from "node:test";

import { timeTicks, timelinePositions, timeWindow } from "../dashboard/timeline.js";

const box = { width: 820, height: 480, inset: 48 };

test("the window covers the earliest and latest node, and is null without timestamps", () => {
  assert.deepEqual(timeWindow([{ at: "2026-11-01T00:00:00Z" }, { at: "2026-11-03T00:00:00Z" }]),
    { min: Date.parse("2026-11-01T00:00:00Z"), max: Date.parse("2026-11-03T00:00:00Z") });
  assert.equal(timeWindow([{ at: null }, {}]), null, "no timestamps cannot form an axis");
});

test("a corpus captured within one moment still gets a non-zero span", () => {
  const once = "2026-11-01T12:00:00Z";
  assert.equal(timeWindow([{ at: once }, { at: once }]).max - timeWindow([{ at: once }, { at: once }]).min, 1);
});

test("an earlier node is drawn to the left of a later one", () => {
  const positions = timelinePositions([
    { id: "late", at: "2026-11-05T00:00:00Z", project: "default" },
    { id: "early", at: "2026-11-01T00:00:00Z", project: "default" },
  ], box);
  assert.ok(positions.get("early").x < positions.get("late").x, "time runs left to right");
});

test("the first and last moments sit at the plot edges, not beyond them", () => {
  const positions = timelinePositions([
    { id: "early", at: "2026-11-01T00:00:00Z", project: "default" },
    { id: "late", at: "2026-11-05T00:00:00Z", project: "default" },
  ], box);
  assert.equal(positions.get("early").x, box.inset);
  assert.equal(positions.get("late").x, box.width - box.inset);
});

test("each project gets its own lane, so nodes sharing a moment stay apart", () => {
  const positions = timelinePositions([
    { id: "a", at: "2026-11-02T00:00:00Z", project: "retaindb" },
    { id: "b", at: "2026-11-02T00:00:00Z", project: "iac" },
    { id: "c", at: "2026-11-02T00:00:00Z", project: "retaindb" },
  ], box);
  assert.notEqual(positions.get("a").y, positions.get("b").y, "different projects never share a row");
  assert.notEqual(positions.get("a").y, positions.get("c").y, "same-moment nodes of one project are stacked, not merged");
  assert.equal(positions.get("a").x, positions.get("c").x, "stacking must not move a node off its moment");
  assert.ok(positions.get("a").y >= box.inset && positions.get("a").y <= box.height - box.inset);
});

test("nodes far apart in time keep their lane's base row", () => {
  const positions = timelinePositions([
    { id: "early", at: "2026-11-01T00:00:00Z", project: "retaindb" },
    { id: "late", at: "2026-11-09T00:00:00Z", project: "retaindb" },
  ], box);
  assert.equal(positions.get("early").y, positions.get("late").y, "no stacking where nothing collides");
});

test("a node without a timestamp is parked at the right edge instead of faking an early date", () => {
  const positions = timelinePositions([
    { id: "dated", at: "2026-11-01T00:00:00Z", project: "default" },
    { id: "undated", project: "default" },
  ], box);
  assert.equal(positions.get("undated").x, box.width - box.inset);
  assert.ok(positions.get("dated").x < positions.get("undated").x);
});

test("ticks mark the start, middle and end with readable labels", () => {
  const window = timeWindow([{ at: "2026-11-01T00:00:00Z" }, { at: "2026-11-05T00:00:00Z" }]);
  const ticks = timeTicks(window, { width: box.width, inset: box.inset });
  assert.equal(ticks.length, 3);
  assert.equal(ticks[0].x, box.inset);
  assert.equal(ticks[2].x, box.width - box.inset);
  assert.match(ticks[1].label, /^2026-11-03 00:00$/, "the middle tick shows the middle moment");
  assert.deepEqual(ticks.map((tick) => tick.anchor), ["start", "middle", "end"], "edge labels point inwards");
});
