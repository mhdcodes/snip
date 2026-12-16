// Updates for the AppImage and the Windows installer, on the user's say: one check at
// launch, then the download and the install wait for the banner's buttons. The .deb, the
// Mac DMGs (signed ad hoc, which Squirrel.Mac refuses to update) and `pnpm start` never
// get here.
//
// electron-updater checks and downloads. The install waits for snip to quit, after ffmpeg
// has stopped: the AppImage's download is copied next to it as soon as it's done (so a
// folder snip can't write to fails in the banner, not silently at quit), and quitting
// renames it over; on Windows quitting runs the downloaded installer, silently.

import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { constants, renameSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

// updatesEnabled tells whether this copy of snip can update itself: packaged, and the
// Windows installer or the AppImage. The AppImage's runtime sets APPIMAGE; the .deb has none.
export function updatesEnabled({ platform, isPackaged, appImage }) {
  if (!isPackaged) return false;
  return platform === "win32" || (platform === "linux" && Boolean(appImage));
}

// Updater keeps where an update stands, for the banner, and emits "state" on every change:
//   { state: "idle" }                                     also no update, or a failed check
//   { state: "available", version }
//   { state: "downloading", version, percent }            percent in whole numbers, 0–100
//   { state: "ready", version }                           installed when snip quits
//   { state: "failed", version, message }
//
// source finds and downloads releases (githubSource, or a fake in tests):
//   check() resolves to the newer release's version, or null when this one is the latest
//   download(onProgress) resolves to the downloaded file's path
// target puts a download in place (appImageTarget, installerTarget):
//   clear() removes what an earlier launch left behind
//   stage(file) readies the download as soon as it's done
//   install(restart) installs it as snip quits, and starts snip again if restart
export class Updater extends EventEmitter {
  #source;
  #target;
  #state = { state: "idle" };

  constructor(source, target) {
    super();
    this.#source = source;
    this.#target = target;
  }

  get state() {
    return this.#state;
  }

  // check looks for a newer release. Offline or failing, it stays idle: nothing to show.
  async check() {
    if (this.#state.state !== "idle") return;
    await this.#target.clear().catch(() => {});
    try {
      const version = await this.#source.check();
      if (version !== null) this.#set({ state: "available", version });
    } catch (error) {
      console.error("Could not check for updates:", error);
    }
  }

  // download downloads the update and stages it; also the banner's Try again.
  async download() {
    const current = this.#state;
    if (current.state !== "available" && current.state !== "failed") return;
    const { version } = current;
    this.#set({ state: "downloading", version, percent: 0 });
    try {
      const file = await this.#source.download((percent) => {
        const whole = Math.min(100, Math.max(0, Math.floor(percent)));
        if (this.#state.state === "downloading" && this.#state.percent !== whole) {
          this.#set({ state: "downloading", version, percent: whole });
        }
      });
      await this.#target.stage(file);
      this.#set({ state: "ready", version });
    } catch (error) {
      console.error("Could not download the update:", error);
      const message =
        error?.code === "ENOSPC" ? "There isn't enough disk space for it" : (error?.message ?? String(error));
      this.#set({ state: "failed", version, message });
    }
  }

  // install installs a downloaded update, as snip quits. Returns whether it did.
  install(restart = false) {
    if (this.#state.state !== "ready") return false;
    try {
      return this.#target.install(restart);
    } catch (error) {
      console.error("Could not install the update:", error);
      return false;
    }
  }

  #set(state) {
    this.#state = state;
    this.emit("state", state);
  }
}

// appImageTarget replaces the AppImage at appImage. The download waits beside it, under a
// hidden name, until snip quits; the running snip keeps the old file open, so it's
// unaffected. The file keeps its name, so launchers and shortcuts still point at it.
export function appImageTarget(appImage) {
  const dir = path.dirname(appImage);
  const staged = path.join(dir, `.${path.basename(appImage)}.update`);
  return {
    // left over from a launch that downloaded an update but didn't quit cleanly
    clear: () => fs.rm(staged, { force: true }),
    async stage(file) {
      try {
        // removed first and then created exclusively, so whatever was at that name, a
        // symlink included, is never written through
        await fs.rm(staged, { force: true });
        await fs.copyFile(file, staged, constants.COPYFILE_EXCL);
        await fs.chmod(staged, 0o755);
      } catch (error) {
        if (["EACCES", "EPERM", "EROFS"].includes(error.code)) {
          throw new Error(`snip can't write to ${dir}, where its AppImage is`, { cause: error });
        }
        throw error;
      }
    },
    install(restart) {
      let installed = false;
      try {
        renameSync(staged, appImage);
        installed = true;
      } catch (error) {
        console.error("Could not install the update:", error);
      }
      // if the install failed, that's the old version again
      if (restart) startAfterExit(appImage);
      return installed;
    },
  };
}

// installerTarget runs the Windows installer that source downloaded. electron-updater
// keeps it in its own cache, so there's nothing to clear or stage.
export function installerTarget(source) {
  return {
    clear: async () => {},
    stage: async () => {},
    install: (restart) => source.runInstaller(restart),
  };
}

// startAfterExit starts the AppImage again once this process has exited. Not
// app.relaunch(): its helper runs from the AppImage's mount, which goes away as snip
// exits, and with it the helper. This waits in a plain sh instead, outside the mount.
function startAfterExit(appImage) {
  const script = 'while kill -0 "$1" 2>/dev/null; do sleep 0.1; done; exec "$2"';
  spawn("/bin/sh", ["-c", script, "sh", String(process.pid), appImage], {
    detached: true,
    stdio: "ignore",
    env: relaunchEnv(process.env),
  }).unref();
}

// relaunchEnv is env without what the AppImage's runtime added for this launch: the
// variables describing the running image, and every entry inside its mount, like the
// bundled ffmpeg on PATH. The mount goes away as snip exits; the new AppImage adds its own.
export function relaunchEnv(env) {
  const appDir = env.APPDIR && path.isAbsolute(env.APPDIR) ? path.resolve(env.APPDIR) : "";
  const mount = appDir === "/" ? "" : appDir;
  const inside = (entry) => mount && (entry === mount || entry.startsWith(mount + "/"));
  const result = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || ["APPDIR", "APPIMAGE", "ARGV0", "OWD"].includes(name)) continue;
    const entries = value.split(":");
    const kept = entries.filter((entry) => !inside(entry));
    if (kept.length === entries.length) result[name] = value;
    else if (kept.some((entry) => entry !== "")) result[name] = kept.join(":");
  }
  return result;
}

// githubSource is the real source: the latest GitHub release, through electron-updater.
// Loaded only when updates are enabled, so the .deb and the Macs never load it.
export async function githubSource() {
  const { autoUpdater } = (await import("electron-updater")).default;
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false; // installed by Updater.install
  autoUpdater.allowPrerelease = false;
  autoUpdater.disableDifferentialDownload = true; // the whole file, every time
  autoUpdater.logger = { info: () => {}, warn: console.warn, error: console.error };

  return {
    async check() {
      const result = await autoUpdater.checkForUpdates();
      return result?.isUpdateAvailable ? result.updateInfo.version : null;
    },
    async download(onProgress) {
      const listener = (progress) => onProgress(progress.percent);
      autoUpdater.on("download-progress", listener);
      try {
        const [file] = await autoUpdater.downloadUpdate();
        if (!file) throw new Error("The download produced no file");
        return file;
      } finally {
        autoUpdater.off("download-progress", listener);
      }
    },
    // silently, and with --force-run when restart, so the installer starts snip after
    runInstaller: (restart) => autoUpdater.install(true, restart),
  };
}
