// The update banner above every screen. Nothing downloads or installs until the user
// clicks. The main process only ever reports "idle" where snip can't update itself.

import * as api from "./api.js";

const $ = (id) => document.getElementById(id);

let update = { state: "idle" }; // see Updater in src/main/updater.js
let dismissed = null; // dismissed for this launch, until the update moves on (say, to ready)

api.onUpdate((state) => {
  update = state;
  draw();
});
api
  .updateState()
  .then((state) => {
    // an event may have come first; it's the newer one
    if (update.state !== "idle") return;
    update = state;
    draw();
  })
  .catch(() => {});

function draw() {
  $("update").hidden = update.state === "idle" || dismissed === update.state;
  if ($("update").hidden) return;
  const { version } = update;
  const [title, detail, action] = {
    available: [`snip ${version} is available.`, "", "Update"],
    downloading: [`Downloading snip ${version}…`, `${update.percent} %`, ""],
    ready: [`snip ${version} is ready.`, "It's installed when you quit.", "Restart now"],
    failed: [`Couldn't update to snip ${version}.`, `${String(update.message).replace(/\.$/, "")}.`, "Try again"],
  }[update.state];
  const strong = document.createElement("strong");
  strong.textContent = title;
  $("update-text").replaceChildren(strong, detail ? ` ${detail}` : "");
  $("update-button").textContent = action;
  $("update-button").hidden = !action;
}

$("update-button").onclick = () => {
  if (update.state === "ready") restart();
  // its failures come back as a "failed" state, with Try again
  else api.downloadUpdate().catch((error) => console.error(error));
};

$("update-dismiss").onclick = () => {
  dismissed = update.state;
  draw();
};

// restart quits snip, which stops ffmpeg as it always does, so a running conversion is asked about
function restart() {
  if (
    document.body.dataset.screen === "converting" &&
    !confirm("A video is still converting. Restart snip and stop it?")
  ) {
    return;
  }
  api.installUpdate().catch((error) => console.error(error));
}
