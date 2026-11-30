"use strict";

const pickButton = document.getElementById("pick");

// Describe drag and drop as currently set up. Runs on load and whenever the
// main view is shown again, so changes made in Settings show up.
const CORNERS = ["top-right", "bottom-right", "top-left", "bottom-left"];
const DEFAULTS = { dropZone: true, dropZoneCorner: "top-right" };
const wayDrag = document.getElementById("way-drag");
const wayDragOff = document.getElementById("way-drag-off");
const cornerEl = document.getElementById("corner");
let settingsCache = null;
let dragReadToken = 0;

function applyDragText(s) {
  const on = s.dropZone !== false;
  wayDrag.hidden = !on;
  wayDragOff.hidden = on;
  cornerEl.textContent = CORNERS.includes(s.dropZoneCorner) ? s.dropZoneCorner : "top-right";
}

function refreshDragText() {
  if (settingsCache) {
    applyDragText(settingsCache);
    return Promise.resolve();
  }
  const token = ++dragReadToken;
  return browser.storage.sync.get(DEFAULTS).then(
    (s) => {
      if (token !== dragReadToken) return;
      settingsCache = { dropZone: s.dropZone !== false, dropZoneCorner: s.dropZoneCorner };
      applyDragText(settingsCache);
    },
    (e) => console.warn("SynthID Check: couldn't read the settings", e),
  );
}

browser.storage.onChanged.addListener((changes, area) => {
  if (area !== "sync") return;
  if (!settingsCache) {
    // The first read may predate this change; read again (its token drops the older answer).
    if (dragReadToken > 0 && ("dropZone" in changes || "dropZoneCorner" in changes)) refreshDragText();
    return;
  }
  let changed = false;
  if ("dropZone" in changes) {
    const v = changes.dropZone.newValue;
    settingsCache.dropZone = v === undefined ? DEFAULTS.dropZone : v !== false;
    changed = true;
  }
  if ("dropZoneCorner" in changes) {
    const v = changes.dropZoneCorner.newValue;
    settingsCache.dropZoneCorner = v === undefined ? DEFAULTS.dropZoneCorner : v;
    changed = true;
  }
  if (changed) applyDragText(settingsCache);
});
refreshDragText();
const note = document.getElementById("note");

// Access to all websites is granted at install but the user can revoke it.
// Checked once at load so the click handler can call permissions.request()
// synchronously (a request after an await no longer counts as a user action).
// Until the check finishes this stays false; requesting an already granted
// permission resolves silently.
// Kept in sync when access changes while the popup is open; the token makes
// sure an older, slower answer can't overwrite a newer one.
const ALL_SITES = { origins: ["<all_urls>"] };
let hasSiteAccess = false;
let accessCheck = 0;
function refreshSiteAccess() {
  const token = ++accessCheck;
  browser.permissions.contains(ALL_SITES).then(
    (granted) => {
      if (token === accessCheck) hasSiteAccess = Boolean(granted);
    },
    (e) => console.warn("SynthID Check: couldn't check site access", e),
  );
}
refreshSiteAccess();
browser.permissions.onAdded.addListener(refreshSiteAccess);
browser.permissions.onRemoved.addListener(refreshSiteAccess);

const errorBox = document.getElementById("error");
function showPopupError(e) {
  errorBox.textContent = String(e && e.message ? e.message : e);
  errorBox.hidden = false;
}

pickButton.addEventListener("click", async () => {
  // First, before any await. Pick mode starts whatever the answer.
  const access = hasSiteAccess
    ? null
    : browser.permissions.request(ALL_SITES).catch((e) => {
        console.warn("SynthID Check: permissions.request failed", e);
        return false;
      });
  pickButton.disabled = true;
  note.hidden = true;
  let ok = false;
  try {
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
    const reply = await browser.runtime.sendMessage({ type: "synthid:startPicker", tabId: tab?.id });
    ok = Boolean(reply && reply.ok);
  } catch (e) {
    console.warn("SynthID Check: couldn't start the picker", e);
  }
  if (ok) {
    if (access) await access; // keep the popup open while the prompt is up
    window.close();
    return;
  }
  note.hidden = false;
  pickButton.disabled = false;
});

document.getElementById("open-site").addEventListener("click", () => {
  browser.tabs.create({ url: "https://synthid.com/" }).then(() => window.close(), (e) => {
    console.warn("SynthID Check: couldn't open synthid.com", e);
    showPopupError(e);
  });
});

// View switching. The popup always opens on the main view.
const mainView = document.getElementById("main-view");
const settingsView = document.getElementById("settings-view");
const settingsButton = document.getElementById("settings");
const backButton = document.getElementById("back");

function showSettings() {
  mainView.hidden = true;
  settingsView.hidden = false;
  window.SettingsView.refresh();
  document.documentElement.scrollTop = 0;
  backButton.focus();
}

function showMain() {
  window.SettingsView.cancelRecording();
  settingsView.hidden = true;
  mainView.hidden = false;
  refreshDragText();
  settingsButton.focus();
}

settingsButton.addEventListener("click", showSettings);
backButton.addEventListener("click", showMain);

document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || e.defaultPrevented || settingsView.hidden) return;
  if (window.SettingsView.isRecording()) return;
  e.preventDefault();
  showMain();
});
