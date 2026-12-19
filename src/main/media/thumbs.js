// The timeline thumbnails of a video.

import { execFile, spawn } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { num } from "./commands.js";
import { DEFAULT_FPS } from "./probe.js";
import { fitResolution } from "./presets.js";

const exec = promisify(execFile);

// thumbInterval is the time between timeline thumbnails, giving about 30 of them.
export function thumbInterval(length) {
  return Math.max(length / 30, 0.5);
}

// thumbCount is how many thumbnails thumbnails writes.
export function thumbCount(length) {
  return Math.ceil(length / thumbInterval(length));
}

// thumbPath is where thumbnail n (starting at 1) ends up.
export function thumbPath(dir, n) {
  return path.join(dir, `thumb_${n}.jpg`);
}

// thumbnails writes preview frames into dir and resolves once ffmpeg exits. They appear
// one by one, so a frame is complete once the next one exists or the promise has settled.
export async function thumbnails(source, input, dir, signal) {
  const interval = thumbInterval(source.container.duration);
  const res = fitResolution(source.video, 640, 360, DEFAULT_FPS);

  // Decoding only keyframes is many times faster, since every other frame is skipped. It
  // is close enough when keyframes come at least once per thumbnail, which phones do. Long
  // videos use keyframes regardless: decoding all of them would take minutes.
  const keyframes = interval >= 2 || (await keyframeGap(input, signal)) <= interval + 0.001;

  const args = [];
  if (keyframes) args.push("-skip_frame", "nokey");
  // prettier-ignore
  args.push(
    "-hide_banner", "-nostdin", "-loglevel", "error",
    "-flags2", "fast",
    "-i", input,
    "-an", "-sn", "-dn",
    // eof_action=pass keeps the last thumbnail, which rounding drops with sparse frames
    "-vf", `fps=1/${num(interval)}:eof_action=pass,scale=${res.width}:${res.height}:flags=bilinear`,
    "-q:v", "5",
    "-f", "image2",
    path.join(dir, "thumb_%d.jpg"),
  );

  return new Promise((resolve, reject) => {
    const ffmpeg = spawn("ffmpeg", args, { stdio: "ignore", windowsHide: true, signal });
    ffmpeg.on("error", (error) => error.name !== "AbortError" && reject(error));
    ffmpeg.on("close", (code) =>
      code === 0 || signal?.aborted ? resolve() : reject(new Error(`ffmpeg exit code ${code}`)),
    );
  });
}

// keyframeGap finds the longest time in seconds between keyframes in the first minute of
// the video, which covers every video short enough to need it. It only reads packet
// flags, so nothing is decoded. Failures give Infinity, which decodes every frame.
async function keyframeGap(input, signal) {
  try {
    const { stdout } = await exec(
      "ffprobe",
      // prettier-ignore
      ["-v", "error", "-select_streams", "v:0", "-read_intervals", "%+60",
       "-show_entries", "packet=pts_time,flags", "-print_format", "json", input],
      { maxBuffer: 64 << 20, windowsHide: true, signal },
    );
    return largestKeyframeGap(JSON.parse(stdout).packets ?? []);
  } catch {
    return Infinity;
  }
}

// largestKeyframeGap takes ffprobe's packets { pts_time, flags } and returns the longest
// time between keyframes, counting the stretch after the last one to the last packet.
// A video with a single keyframe gives its whole length.
export function largestKeyframeGap(packets) {
  const times = packets.map((p) => Number(p.pts_time)).filter(Number.isFinite);
  if (times.length === 0) return Infinity;
  const end = Math.max(...times);
  const keys = packets
    .filter((p) => p.flags?.startsWith("K"))
    .map((p) => Number(p.pts_time))
    .filter(Number.isFinite)
    .sort((a, b) => a - b);
  if (keys.length === 0) return Infinity;
  let gap = end - keys.at(-1);
  for (let i = 1; i < keys.length; i++) gap = Math.max(gap, keys[i] - keys[i - 1]);
  return gap;
}
