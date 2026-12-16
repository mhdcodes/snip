import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, mock, test } from "node:test";
import { appImageTarget, relaunchEnv, Updater, updatesEnabled } from "../src/main/updater.js";

// the AppImage only runs on Linux; Windows has no file modes, and ";" between PATH entries
const windows = process.platform === "win32";

let root;
let apps; // the folder of the running AppImage
let appImage;
let downloaded; // where the fake source "downloads" the new one
let staged;

beforeEach(async (t) => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "snip-updater-"));
  apps = path.join(root, "apps");
  await fs.mkdir(apps);
  appImage = path.join(apps, "snip-linux-x86_64.AppImage");
  downloaded = path.join(root, "cache.AppImage");
  staged = path.join(apps, ".snip-linux-x86_64.AppImage.update");
  await fs.writeFile(appImage, "old");
  await fs.writeFile(downloaded, "new");
  mock.method(console, "error", () => {});
  t.after(async () => {
    mock.restoreAll();
    await fs.chmod(apps, 0o755);
    await fs.rm(root, { recursive: true, force: true });
  });
});

// fakeSource offers version, or nothing when null, and reports the given progress.
function fakeSource(version, progress = []) {
  return {
    check: mock.fn(async () => version),
    download: mock.fn(async (onProgress) => {
      for (const percent of progress) onProgress(percent);
      return downloaded;
    }),
  };
}

function recorded(updater) {
  const states = [];
  updater.on("state", (state) => states.push(state));
  return states;
}

const exists = (file) =>
  fs.lstat(file).then(
    () => true,
    () => false,
  );

test("updatesEnabled", () => {
  const cases = [
    ["linux", true, "/apps/snip.AppImage", true],
    ["linux", false, "/apps/snip.AppImage", false], // pnpm start
    ["linux", true, undefined, false], // the .deb
    ["linux", true, "", false],
    ["win32", true, undefined, true],
    ["win32", false, undefined, false],
    ["darwin", true, undefined, false],
  ];
  for (const [platform, isPackaged, appImage, enabled] of cases) {
    assert.equal(updatesEnabled({ platform, isPackaged, appImage }), enabled, `${platform} ${isPackaged} ${appImage}`);
  }
});

describe("Updater with the AppImage", () => {
  test("offers a newer version and downloads nothing until asked", async () => {
    const source = fakeSource("0.2.0");
    const updater = new Updater(source, appImageTarget(appImage));
    await updater.check();
    assert.deepEqual(updater.state, { state: "available", version: "0.2.0" });
    assert.equal(source.download.mock.callCount(), 0);
    assert.equal(await exists(staged), false);
  });

  test("stays idle when there's nothing newer or the check fails", async () => {
    const latest = new Updater(fakeSource(null), appImageTarget(appImage));
    await latest.check();
    assert.deepEqual(latest.state, { state: "idle" });

    const offline = new Updater(
      { check: async () => Promise.reject(new Error("offline")), download: mock.fn() },
      appImageTarget(appImage),
    );
    await offline.check();
    assert.deepEqual(offline.state, { state: "idle" });
  });

  test("does nothing on download() without an available update", async () => {
    const source = fakeSource(null);
    const updater = new Updater(source, appImageTarget(appImage));
    await updater.download();
    assert.equal(source.download.mock.callCount(), 0);
    assert.deepEqual(updater.state, { state: "idle" });
  });

  test("reports whole-number progress, then stages the download beside the AppImage", async () => {
    const updater = new Updater(fakeSource("0.2.0", [0.4, 12.6, 12.9, 100]), appImageTarget(appImage));
    await updater.check();
    const states = recorded(updater);
    await updater.download();
    assert.deepEqual(states, [
      { state: "downloading", version: "0.2.0", percent: 0 },
      { state: "downloading", version: "0.2.0", percent: 12 },
      { state: "downloading", version: "0.2.0", percent: 100 },
      { state: "ready", version: "0.2.0" },
    ]);
    assert.equal(await fs.readFile(staged, "utf8"), "new");
    if (!windows) assert.equal((await fs.stat(staged)).mode & 0o777, 0o755);
    // not installed yet: that waits for snip to quit
    assert.equal(await fs.readFile(appImage, "utf8"), "old");
  });

  test("replaces the AppImage on install", async () => {
    const updater = new Updater(fakeSource("0.2.0"), appImageTarget(appImage));
    await updater.check();
    await updater.download();
    assert.equal(updater.install(), true);
    assert.equal(await fs.readFile(appImage, "utf8"), "new");
    assert.equal(await exists(staged), false);
  });

  test("installs nothing before the download is done", async () => {
    const updater = new Updater(fakeSource("0.2.0"), appImageTarget(appImage));
    await updater.check();
    assert.equal(updater.install(), false);
    assert.equal(await fs.readFile(appImage, "utf8"), "old");
  });

  test("fails when the download fails, and tries again", async () => {
    const source = fakeSource("0.2.0");
    source.download.mock.mockImplementationOnce(async () => {
      throw new Error("sha512 checksum mismatch");
    });
    const updater = new Updater(source, appImageTarget(appImage));
    await updater.check();
    await updater.download();
    assert.deepEqual(updater.state, { state: "failed", version: "0.2.0", message: "sha512 checksum mismatch" });
    await updater.download();
    assert.deepEqual(updater.state, { state: "ready", version: "0.2.0" });
  });

  test(
    "fails with a readable message when the AppImage's folder isn't writable",
    { skip: windows || process.getuid?.() === 0 },
    async () => {
      await fs.chmod(apps, 0o555);
      const updater = new Updater(fakeSource("0.2.0"), appImageTarget(appImage));
      await updater.check();
      await updater.download();
      assert.deepEqual(updater.state, {
        state: "failed",
        version: "0.2.0",
        message: `snip can't write to ${apps}, where its AppImage is`,
      });
    },
  );

  test("removes a staged file left by an earlier launch", async () => {
    await fs.writeFile(staged, "stale");
    await new Updater(fakeSource(null), appImageTarget(appImage)).check();
    assert.equal(await exists(staged), false);
  });

  test("never writes through a symlink at the staged name", async () => {
    const target = path.join(root, "elsewhere");
    await fs.writeFile(target, "keep");
    const updater = new Updater(fakeSource("0.2.0"), appImageTarget(appImage));
    await updater.check();
    await fs.symlink(target, staged);
    await updater.download();
    assert.equal(await fs.readFile(target, "utf8"), "keep");
    assert.equal(await fs.readFile(staged, "utf8"), "new");
  });
});

test("Updater hands the install to its target, with restart", async () => {
  const target = { clear: async () => {}, stage: mock.fn(async () => {}), install: mock.fn(() => true) };
  const updater = new Updater(fakeSource("0.2.0"), target);
  await updater.check();
  await updater.download();
  assert.deepEqual(target.stage.mock.calls[0].arguments, [downloaded]);
  assert.equal(updater.install(true), true);
  assert.deepEqual(target.install.mock.calls[0].arguments, [true]);
});

test("relaunchEnv drops what the AppImage's runtime added", { skip: windows }, () => {
  const mount = "/tmp/.mount_snipAb12";
  const env = relaunchEnv({
    APPDIR: mount,
    APPIMAGE: "/apps/snip.AppImage",
    ARGV0: "./snip.AppImage",
    OWD: "/home/me",
    PATH: `${mount}/resources/ffmpeg/bin:/usr/bin:${mount}/usr/bin:/bin`,
    LD_LIBRARY_PATH: `${mount}/usr/lib`,
    XDG_DATA_DIRS: `${mount}/usr/share:/usr/share`,
    NEAR: `${mount}-other/bin`,
    HOME: "/home/me",
    EMPTY: "",
  });
  assert.deepEqual(env, {
    PATH: "/usr/bin:/bin",
    XDG_DATA_DIRS: "/usr/share",
    NEAR: `${mount}-other/bin`,
    HOME: "/home/me",
    EMPTY: "",
  });
});

test("relaunchEnv keeps everything without a mount", () => {
  assert.deepEqual(relaunchEnv({ PATH: "/usr/bin", APPDIR: "/" }), { PATH: "/usr/bin" });
  assert.deepEqual(relaunchEnv({ PATH: "/usr/bin" }), { PATH: "/usr/bin" });
});
