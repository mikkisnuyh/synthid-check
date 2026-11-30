"use strict";

const $ = (id) => document.getElementById(id);
const mk = (tag, props) => Object.assign(document.createElement(tag), props);
const on = (id, ev, fn) => $(id).addEventListener(ev, fn);
const ALL = { origins: ["<all_urls>"] }, SYNTHID = { origins: ["https://synthid.com/*"] };
const DEFAULTS = { openInForeground: true, dropZone: true, dropZoneCorner: "top-right" };
const CORNERS = ["top-right", "bottom-right", "top-left", "bottom-left"];
const COMMANDS = { "start-picker": "Pick media", _execute_action: "Open menu" };
const COMMAND_RANK = new Map(Object.keys(COMMANDS).map((n, i) => [n, i]));
const CAN_EDIT = typeof browser.commands.update === "function", MOD_RE = /^(Shift|Control|Alt|Meta|OS)(Left|Right)$/;

let hasSiteAccess = false, isMac = false, platformPromise = null, settingsCache = null;
let commands = [], cmdsLoaded = false, accessLoaded = false, recording = null, saving = false;
let recordGen = 0, renderToken = 0, settingsToken = 0, accessToken = 0, accessCheck = 0, clearDeferredPatch = null;
const shortcutRows = new Map();

const errMsg = (e) => (e && e.message ? e.message : String(e));
const normCorner = (v) => (CORNERS.includes(v) ? v : DEFAULTS.dropZoneCorner);
const cmdLabel = (c) => COMMANDS[c.name] || c.description || c.name;
const showError = (e) => setStatus("error", e ? errMsg(e) : "");
function setStatus(id, text, isErr) {
  const el = $(id);
  el.textContent = text || ""; el.hidden = !text;
  if (isErr !== undefined) el.classList.toggle("error", !!isErr);
}

function applySettings(s) {
  const onZone = s.dropZone !== false, c = normCorner(s.dropZoneCorner);
  $("way-drag").hidden = $("corner-row").hidden = !onZone;
  $("way-drag-off").hidden = onZone;
  $("corner").textContent = $("dropZoneCorner").value = c;
  $("openInForeground").checked = s.openInForeground !== false;
  $("dropZone").checked = onZone;
}

async function loadSettings() {
  if (settingsCache) return applySettings(settingsCache);
  const token = ++settingsToken;
  const s = await browser.storage.sync.get(DEFAULTS);
  if (token !== settingsToken) return;
  settingsCache = { openInForeground: s.openInForeground !== false, dropZone: s.dropZone !== false, dropZoneCorner: normCorner(s.dropZoneCorner) };
  applySettings(settingsCache);
}

function refreshSiteAccess() {
  const token = ++accessCheck;
  browser.permissions.contains(ALL).then(
    (g) => { if (token === accessCheck) hasSiteAccess = Boolean(g); },
    (e) => console.warn("SynthID Check: couldn't check site access", e),
  );
}

async function renderAccess() {
  const token = ++accessToken;
  const [all, site] = await Promise.all([browser.permissions.contains(ALL), browser.permissions.contains(SYNTHID)]);
  if (token !== accessToken) return;
  accessLoaded = true; hasSiteAccess = Boolean(all);
  $("access-block").hidden = all && site;
  $("access-status").textContent = !all ? "Website access is off, so files can't be downloaded."
    : "Access to synthid.com is off, so files can't be attached.";
}

const ensurePlatform = () =>
  (platformPromise ||= browser.runtime.getPlatformInfo().then((i) => { isMac = i.os === "mac"; }, () => {}));

function makeBtn(text, title, className, onClick, disabled) {
  const b = mk("button", { type: "button", className, textContent: text, title, disabled: !!disabled });
  b.setAttribute("aria-label", title); b.addEventListener("click", onClick);
  return b;
}

function setKeysContent(el, shortcut) {
  if (!shortcut) el.textContent = "Not set";
  else el.replaceChildren(...shortcut.split("+").map((p) => mk("kbd", { textContent: p })));
}

function patchShortcutRow(name) {
  const entry = shortcutRows.get(name);
  if (!entry) return;
  const { row, keys, cmd } = entry, isRec = recording === cmd.name;
  row.classList.toggle("recording", isRec);
  if (!CAN_EDIT) return;
  const title = isRec ? "Cancel" : "Change " + cmdLabel(cmd);
  keys.title = title; keys.setAttribute("aria-label", title);
  if (isRec) keys.textContent = "Press keys…"; else setKeysContent(keys, cmd.shortcut);
}

function scheduleDeferredPatch(name) {
  clearDeferredPatch?.();
  let fallback = null, zero = null;
  const unbind = () => {
    window.removeEventListener("pointerup", onEnd, true);
    window.removeEventListener("pointercancel", onEnd, true);
    window.removeEventListener("blur", onEnd);
  };
  const cleanup = () => {
    if (clearDeferredPatch === cleanup) clearDeferredPatch = null;
    unbind(); clearTimeout(fallback); clearTimeout(zero); fallback = zero = null;
  };
  const finish = () => { cleanup(); patchShortcutRow(name); };
  const onEnd = (e) => {
    if (e.type === "blur" && e.target !== window) return;
    unbind(); clearTimeout(fallback); fallback = null;
    if (zero === null) zero = setTimeout(finish, 0);
  };
  clearDeferredPatch = Object.assign(cleanup, { row: name });
  window.addEventListener("pointerup", onEnd, true);
  window.addEventListener("pointercancel", onEnd, true);
  window.addEventListener("blur", onEnd);
  fallback = setTimeout(finish, 300);
}

function renderShortcuts() {
  clearDeferredPatch?.();
  shortcutRows.clear();
  $("shortcuts").replaceChildren(...commands.map((cmd) => {
    const isRec = recording === cmd.name, label = cmdLabel(cmd);
    const row = mk("li", { className: isRec ? "shortcut-row recording" : "shortcut-row" });
    const name = mk("span", { className: "shortcut-name", textContent: label });
    const onKeys = CAN_EDIT
      ? () => (recording === cmd.name ? stopRecording() : startRecording(cmd.name))
      : () => browser.tabs.create({ url: "chrome://extensions/shortcuts" }).then(() => window.close(), showError);
    const keys = makeBtn("", CAN_EDIT && isRec ? "Cancel" : "Change " + label, "keys", onKeys);
    if (CAN_EDIT && isRec) keys.textContent = "Press keys…"; else setKeysContent(keys, cmd.shortcut);
    row.append(name, keys);
    if (CAN_EDIT) row.append(
      makeBtn("\u21BA", "Reset to default", "icon", () => runCmd(() => browser.commands.reset(cmd.name))),
      makeBtn("\u00D7", "Remove shortcut", "icon", () =>
        runCmd(() => browser.commands.update({ name: cmd.name, shortcut: "" })), !cmd.shortcut),
    );
    shortcutRows.set(cmd.name, { row, keys, cmd });
    return row;
  }));
}

async function refreshCommands() {
  const token = ++renderToken, list = await browser.commands.getAll();
  if (token !== renderToken) return;
  cmdsLoaded = true;
  commands = list.slice().sort((a, b) => (COMMAND_RANK.get(a.name) ?? 99) - (COMMAND_RANK.get(b.name) ?? 99));
  renderShortcuts();
}
const refreshCmds = () => refreshCommands().catch(showError);

async function runCmd(action) {
  stopRecording(true);
  try { await action(); setStatus("shortcut-status", "", false); } catch (e) { setStatus("shortcut-status", errMsg(e), true); }
  refreshCmds();
}

function setRecordListeners(add) {
  const m = add ? "addEventListener" : "removeEventListener";
  document[m]("keydown", onRecordKey, true); document[m]("pointerdown", onRecordPointer, true);
}
function startRecording(name) {
  // A click on another row's button arrives before the deferred un-mark of the row just stopped: apply it now.
  const stale = clearDeferredPatch?.row; recordGen++; clearDeferredPatch?.();
  const prev = recording ?? stale; recording = name;
  setStatus("shortcut-status", "", false); setRecordListeners(true);
  if (prev && prev !== name) patchShortcutRow(prev);
  patchShortcutRow(name);
}
function stopRecording(keepStatus, deferRender) {
  if (recording === null) return;
  recordGen++; clearDeferredPatch?.();
  const prev = recording; recording = null; saving = false; setRecordListeners(false);
  if (!keepStatus) setStatus("shortcut-status", "", false);
  if (deferRender) scheduleDeferredPatch(prev); else patchShortcutRow(prev);
}
const onRecordPointer = (e) => { if (!(e.target instanceof Element && e.target.closest(".shortcut-row.recording"))) stopRecording(false, true); };

function keyName(e) {
  if (/^[A-Za-z0-9]$/.test(e.key || "")) return e.key.toUpperCase();
  if (/^(Key[A-Z]|Digit[0-9]|Arrow(Up|Down|Left|Right))$/.test(e.code)) return e.code.replace(/^(Key|Digit|Arrow)/, "");
  if (/^(F([1-9]|1[0-2])|Comma|Period|Home|End|PageUp|PageDown|Space|Insert|Delete)$/.test(e.code)) return e.code;
}
function buildShortcut(e) {
  const key = keyName(e);
  if (!key) return { problem: "That key can't be used." };
  if (e.metaKey && !isMac) return { problem: "Use Ctrl, Alt or Shift." };
  const mods = [isMac && e.metaKey && "Command", e.ctrlKey && (isMac ? "MacCtrl" : "Ctrl"), e.altKey && "Alt"].filter(Boolean);
  const hasPrimary = mods.length > 0;
  if (e.shiftKey) mods.push("Shift");
  if (mods.length > 2) return { problem: "Use at most two modifier keys." };
  if (!hasPrimary && !/^F\d+$/.test(key)) return { problem: `Add ${isMac ? "Command, Control or Option" : "Ctrl or Alt"}.` };
  return { shortcut: [...mods, key].join("+") };
}
function onRecordKey(e) {
  if (recording === null || MOD_RE.test(e.code) || e.key === "AltGraph") return;
  e.preventDefault(); e.stopPropagation();
  if (e.repeat || saving) return;
  if (e.code === "Escape" && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey) return stopRecording();
  const result = buildShortcut(e);
  if (result.problem) return setStatus("shortcut-status", result.problem + " Esc cancels.", true);
  const name = recording, gen = recordGen; saving = true;
  Promise.resolve().then(() => browser.commands.update({ name, shortcut: result.shortcut })).then(
    () => { if (gen === recordGen) stopRecording(); refreshCmds(); },
    (err) => { if (gen === recordGen) { saving = false; setStatus("shortcut-status", errMsg(err) + " Esc cancels.", true); } },
  );
}

function showView(settings) {
  if (!settings) stopRecording();
  $("main-view").hidden = settings; $("settings-view").hidden = !settings;
  loadSettings().catch(showError);
  if (settings) {
    ensurePlatform();
    if (!cmdsLoaded || !browser.commands.onChanged) refreshCmds();
    if (!accessLoaded) renderAccess().catch(showError);
    document.documentElement.scrollTop = 0;
  }
  $(settings ? "back" : "settings").focus();
}

on("pick", "click", async () => {
  const access = hasSiteAccess ? null : browser.permissions.request(ALL).catch((e) => (console.warn("SynthID Check: permissions.request failed", e), false));
  $("pick").disabled = $("note").hidden = true;
  let ok = false;
  try {
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
    ok = Boolean((await browser.runtime.sendMessage({ type: "synthid:startPicker", tabId: tab?.id }))?.ok);
  } catch (e) { console.warn("SynthID Check: couldn't start the picker", e); }
  if (ok) { if (access) await access; window.close(); return; }
  $("note").hidden = $("pick").disabled = false;
});
on("open-site", "click", () => browser.tabs.create({ url: "https://synthid.com/" }).then(() => window.close(), (e) => {
  console.warn("SynthID Check: couldn't open synthid.com", e); showError(e);
}));
on("settings", "click", () => showView(true));
on("back", "click", () => showView(false));
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !e.defaultPrevented && !$("settings-view").hidden && recording === null) { e.preventDefault(); showView(false); }
});

on("openInForeground", "change", (e) => browser.storage.sync.set({ openInForeground: e.target.checked }).catch(showError));
on("dropZone", "change", (e) => {
  $("corner-row").hidden = !e.target.checked;
  browser.storage.sync.set({ dropZone: e.target.checked })
    .then(() => browser.runtime.sendMessage({ type: "synthid:syncDropZone" }))
    .then((r) => { if (!r?.ok) showError("Couldn't update the drop zone. Try again."); })
    .catch(showError);
});
on("dropZoneCorner", "change", (e) => browser.storage.sync.set({ dropZoneCorner: normCorner(e.target.value) }).catch(showError));
on("restore", "click", () => { showError(null); browser.permissions.request(ALL).then(() => renderAccess(), showError).catch(showError); });

browser.storage.onChanged.addListener((c, area) => {
  if (area !== "sync") return;
  if (!settingsCache) { if (settingsToken > 0 && Object.keys(DEFAULTS).some((k) => k in c)) loadSettings().catch(showError); return; }
  let changed = false;
  for (const k of ["openInForeground", "dropZone"]) if (k in c) {
    const v = c[k].newValue; settingsCache[k] = v === undefined ? DEFAULTS[k] : v !== false; changed = true;
  }
  if ("dropZoneCorner" in c) { settingsCache.dropZoneCorner = normCorner(c.dropZoneCorner.newValue); changed = true; }
  if (changed) applySettings(settingsCache);
});
browser.commands.onChanged?.addListener(() => { if (cmdsLoaded) refreshCmds(); });
window.addEventListener("focus", () => { if (recording === null && !$("settings-view").hidden) refreshCmds(); });
const onPermsChange = () => { refreshSiteAccess(); if (accessLoaded) renderAccess().catch(showError); };
browser.permissions.onAdded.addListener(onPermsChange);
browser.permissions.onRemoved.addListener(onPermsChange);

loadSettings().catch((e) => console.warn("SynthID Check: couldn't read the settings", e));
refreshSiteAccess();
