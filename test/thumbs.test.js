import assert from "node:assert/strict";
import { test } from "node:test";
import { largestKeyframeGap } from "../src/main/media/thumbs.js";

const packet = (t, key) => ({ pts_time: t.toFixed(6), flags: key ? "K__" : "___" });

test("largestKeyframeGap measures the longest stretch between keyframes", () => {
  // keyframes at 0, 1 and 3, frames up to 3.5
  const packets = [0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5].map((t) => packet(t, t === 0 || t === 1 || t === 3));
  assert.equal(largestKeyframeGap(packets), 2);
});

test("largestKeyframeGap counts the stretch after the last keyframe", () => {
  // one keyframe, as in many screen recordings
  assert.equal(largestKeyframeGap([0, 1, 2, 3].map((t) => packet(t, t === 0))), 3);
});

test("largestKeyframeGap handles packets out of order and without times", () => {
  // b-frames arrive out of presentation order
  const packets = [
    packet(0, true),
    packet(0.2, false),
    packet(0.1, false),
    { pts_time: "N/A", flags: "K__" },
    packet(1, true),
  ];
  assert.equal(largestKeyframeGap(packets), 1);
});

test("largestKeyframeGap without keyframes or packets is Infinity", () => {
  assert.equal(largestKeyframeGap([]), Infinity);
  assert.equal(largestKeyframeGap([packet(0, false), packet(1, false)]), Infinity);
});
