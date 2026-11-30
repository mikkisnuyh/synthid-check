"use strict";

(function () {
  const ALL = { origins: ["<all_urls>"] };
  const SYNTHID = { origins: ["https://synthid.com/*"] };
  const DEFAULTS = { openInForeground: true, dropZone: true, dropZoneCorner: "top-right" };
  const CORNERS = ["top-right", "bottom-right", "top-left", "bottom-left"];
  const COMMAND_ORDER = ["start-picker", "_execute_action"];
  const COMMAND_RANK = new Map(COMMAND_ORDER.map((n, i) => [n, i]));
  const COMMAND_LABELS = {
    "start-picker": "Pick media",
    _execute_action: "Open menu",
  };
  // Chrome has no commands.update; shortcuts are changed on its own page instead.
  const CAN_EDIT_SHORTCUTS = typeof browser.commands.update === "function";
  const CHROME_SHORTCUTS_PAGE = "chrome://extensions/shortcuts";
  const MODIFIER_CODES = /^(Shift|Control|Alt|Meta|OS)(Left|Right)$/;
  const KEY_NAMES = {
    Comma: "Comma", Period: "Period", Home: "Home", End: "End", PageUp: "PageUp",
    PageDown: "PageDown", Space: "Space", Insert: "Insert", Delete: "Delete",
    ArrowUp: "Up", ArrowDown: "Down", ArrowLeft: "Left", ArrowRight: "Right",
  };

  const settingsView = document.getElementById("settings-view");
  const foreground = document.getElementById("openInForeground");
  const dropZone = document.getElementById("dropZone");
  const corner = document.getElementById("dropZoneCorner");
  const cornerRow = document.getElementById("corner-row");
  const shortcutList = document.getElementById("shortcuts");
  const shortcutStatus = document.getElementById("shortcut-status");
  const accessBlock = document.getElementById("access-block");
  const accessStatus = document.getElementById("access-status");
  const restore = document.getElementById("restore");
  const error = document.getElementById("error");

  let isMac = false;
  let platformPromise = null;
  let settingsCache = null;
  let commands = [];
  const shortcutRows = new Map();
  let cmdsLoaded = false;
  let accessLoaded = false;
  let recording = null; // name of the command being recorded
  let saving = false; // a recorded shortcut is being saved
  let recordGen = 0; // bumped on every start/stop, so a late save can't act on a newer recording
  let renderToken = 0;
  let settingsToken = 0;
  let accessToken = 0;
  let clearDeferredPatch = null;

  function ensurePlatform() {
    if (!platformPromise) {
      platformPromise = browser.runtime.getPlatformInfo().then(
        (info) => { isMac = info.os === "mac"; },
        () => {},
      );
    }
    return platformPromise;
  }

  function showError(e) {
    error.textContent = e ? String(e && e.message ? e.message : e) : "";
    error.hidden = !e;
  }

  function setShortcutStatus(text, isError) {
    shortcutStatus.textContent = text || "";
    shortcutStatus.hidden = !text;
    shortcutStatus.classList.toggle("error", !!isError);
  }

  function normalizeCorner(value) {
    return CORNERS.includes(value) ? value : DEFAULTS.dropZoneCorner;
  }

  // Applies stored values to the controls.
  function applySettings(s) {
    foreground.checked = s.openInForeground !== false;
    dropZone.checked = s.dropZone !== false;
    corner.value = normalizeCorner(s.dropZoneCorner);
    cornerRow.hidden = !dropZone.checked;
  }

  async function loadSettings() {
    if (settingsCache) {
      applySettings(settingsCache);
      return;
    }
    const token = ++settingsToken;
    const s = await browser.storage.sync.get(DEFAULTS);
    if (token !== settingsToken) return;
    settingsCache = {
      openInForeground: s.openInForeground !== false,
      dropZone: s.dropZone !== false,
      dropZoneCorner: normalizeCorner(s.dropZoneCorner),
    };
    applySettings(settingsCache);
  }

  foreground.addEventListener("change", () => {
    browser.storage.sync.set({ openInForeground: foreground.checked }).catch(showError);
  });

  dropZone.addEventListener("change", () => {
    cornerRow.hidden = !dropZone.checked;
    browser.storage.sync
      .set({ dropZone: dropZone.checked })
      .then(() => browser.runtime.sendMessage({ type: "synthid:syncDropZone" }))
      .then((reply) => {
        if (!reply || !reply.ok) showError("Couldn't update the drop zone. Try again.");
      })
      .catch(showError);
  });

  corner.addEventListener("change", () => {
    const val = normalizeCorner(corner.value);
    browser.storage.sync.set({ dropZoneCorner: val }).catch(showError);
  });

  // The cache changes only here, once a write has landed, so a failed write
  // never leaves it claiming a value that isn't stored.
  browser.storage.onChanged.addListener((changes, area) => {
    if (area !== "sync") return;
    if (!settingsCache) {
      // The first read may predate this change; read again (its token drops the older answer).
      if (settingsToken > 0) loadSettings().catch(showError);
      return;
    }
    let changed = false;
    if ("openInForeground" in changes) {
      const v = changes.openInForeground.newValue;
      settingsCache.openInForeground = v === undefined ? DEFAULTS.openInForeground : v !== false;
      changed = true;
    }
    if ("dropZone" in changes) {
      const v = changes.dropZone.newValue;
      settingsCache.dropZone = v === undefined ? DEFAULTS.dropZone : v !== false;
      changed = true;
    }
    if ("dropZoneCorner" in changes) {
      const v = changes.dropZoneCorner.newValue;
      settingsCache.dropZoneCorner = normalizeCorner(v);
      changed = true;
    }
    if (changed) applySettings(settingsCache);
  });

  // Keyboard shortcuts

  function appendShortcut(container, shortcut) {
    container.textContent = "";
    if (!shortcut) {
      container.textContent = "Not set";
      return;
    }
    shortcut.split("+").forEach((part) => {
      const kbd = document.createElement("kbd");
      kbd.textContent = part;
      container.appendChild(kbd);
    });
  }

  function commandLabel(cmd) {
    return COMMAND_LABELS[cmd.name] || cmd.description || cmd.name;
  }

  function makeButton(text, title, onClick, disabled) {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = text;
    b.title = title;
    b.setAttribute("aria-label", title);
    b.disabled = !!disabled;
    b.addEventListener("click", onClick);
    return b;
  }

  function patchShortcutRow(name) {
    const entry = shortcutRows.get(name);
    if (!entry) return;
    const { row, keys, cmd } = entry;
    const isRecording = recording === cmd.name;
    row.classList.toggle("recording", isRecording);
    if (!CAN_EDIT_SHORTCUTS) return;
    const title = isRecording ? "Cancel" : "Change " + commandLabel(cmd);
    keys.title = title;
    keys.setAttribute("aria-label", title);
    if (isRecording) keys.textContent = "Press keys…";
    else appendShortcut(keys, cmd.shortcut);
  }

  function scheduleDeferredPatch(name) {
    if (clearDeferredPatch) clearDeferredPatch();
    let fallbackTimer = null;
    let zeroTimer = null;
    const cleanup = () => {
      if (clearDeferredPatch === cleanup) clearDeferredPatch = null;
      window.removeEventListener("pointerup", onPointerEnd, true);
      window.removeEventListener("pointercancel", onPointerEnd, true);
      window.removeEventListener("blur", onPointerEnd);
      if (fallbackTimer !== null) {
        clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
      if (zeroTimer !== null) {
        clearTimeout(zeroTimer);
        zeroTimer = null;
      }
    };
    const finish = () => {
      cleanup();
      patchShortcutRow(name);
    };
    // A press can end without pointerup (pointercancel, or focus leaving the popup).
    // Only the window's own blur counts: a button's blur also fires mid-press.
    const onPointerEnd = (e) => {
      if (e.type === "blur" && e.target !== window) return;
      window.removeEventListener("pointerup", onPointerEnd, true);
      window.removeEventListener("pointercancel", onPointerEnd, true);
      window.removeEventListener("blur", onPointerEnd);
      if (fallbackTimer !== null) {
        clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
      if (zeroTimer === null) zeroTimer = setTimeout(finish, 0);
    };
    clearDeferredPatch = cleanup;
    window.addEventListener("pointerup", onPointerEnd, true);
    window.addEventListener("pointercancel", onPointerEnd, true);
    window.addEventListener("blur", onPointerEnd);
    fallbackTimer = setTimeout(finish, 300);
  }

  function renderShortcuts() {
    if (clearDeferredPatch) clearDeferredPatch();
    shortcutList.textContent = "";
    shortcutRows.clear();
    for (const cmd of commands) {
      const row = document.createElement("li");
      row.className = "shortcut-row";
      const isRecording = recording === cmd.name;
      row.classList.toggle("recording", isRecording);

      const name = document.createElement("span");
      name.className = "shortcut-name";
      name.textContent = commandLabel(cmd);

      if (!CAN_EDIT_SHORTCUTS) {
        const keys = makeButton("", "Change " + commandLabel(cmd), openShortcutsPage);
        keys.classList.add("keys");
        appendShortcut(keys, cmd.shortcut);
        row.append(name, keys);
        shortcutRows.set(cmd.name, { row, keys, cmd });
        shortcutList.appendChild(row);
        continue;
      }

      // Clicking the keys changes the shortcut; clicking again while recording cancels.
      const keys = makeButton("", isRecording ? "Cancel" : "Change " + commandLabel(cmd), () => {
        if (recording === cmd.name) stopRecording();
        else startRecording(cmd.name);
      });
      keys.classList.add("keys");
      if (isRecording) keys.textContent = "Press keys…";
      else appendShortcut(keys, cmd.shortcut);

      const reset = makeButton("\u21BA", "Reset to default", () =>
        runCommandAction(cmd.name, () => browser.commands.reset(cmd.name)),
      );
      const remove = makeButton(
        "\u00D7",
        "Remove shortcut",
        () => runCommandAction(cmd.name, () => browser.commands.update({ name: cmd.name, shortcut: "" })),
        !cmd.shortcut,
      );
      reset.classList.add("icon");
      remove.classList.add("icon");

      row.append(name, keys, reset, remove);
      shortcutRows.set(cmd.name, { row, keys, cmd });
      shortcutList.appendChild(row);
    }
  }

  function openShortcutsPage() {
    browser.tabs.create({ url: CHROME_SHORTCUTS_PAGE }).then(() => window.close(), showError);
  }

  async function refreshCommands() {
    const token = ++renderToken;
    const list = await browser.commands.getAll();
    if (token !== renderToken) return;
    cmdsLoaded = true;
    commands = list
      .slice()
      .sort((a, b) => (COMMAND_RANK.get(a.name) ?? 99) - (COMMAND_RANK.get(b.name) ?? 99));
    renderShortcuts();
  }

  async function runCommandAction(name, action) {
    stopRecording(true);
    try {
      await action();
      setShortcutStatus("");
    } catch (e) {
      setShortcutStatus(e && e.message ? e.message : String(e), true);
    }
    refreshCommands().catch(showError);
  }

  function startRecording(name) {
    recordGen++;
    if (clearDeferredPatch) clearDeferredPatch();
    const prev = recording;
    recording = name;
    setShortcutStatus("");
    document.addEventListener("keydown", onRecordKey, true);
    document.addEventListener("pointerdown", onRecordPointer, true);
    if (prev && prev !== name) patchShortcutRow(prev);
    patchShortcutRow(name);
  }

  function stopRecording(keepStatus, deferRender) {
    if (recording === null) return;
    recordGen++;
    if (clearDeferredPatch) clearDeferredPatch();
    const prev = recording;
    recording = null;
    saving = false;
    document.removeEventListener("keydown", onRecordKey, true);
    document.removeEventListener("pointerdown", onRecordPointer, true);
    if (!keepStatus) setShortcutStatus("");
    if (deferRender) {
      // Re-rendering now would remove the button being pressed before its click fires.
      scheduleDeferredPatch(prev);
    } else {
      patchShortcutRow(prev);
    }
  }

  function onRecordPointer(e) {
    // Clicking elsewhere cancels; the recording row's own buttons handle themselves.
    if (e.target instanceof Element && e.target.closest(".shortcut-row.recording")) return;
    stopRecording(false, true);
  }

  // The key as Firefox matches it: by the character it types, so the shortcut works on
  // AZERTY, QWERTZ or Dvorak. The physical key (code) is the fallback, e.g. when Shift or
  // Option changes the character.
  function keyName(e) {
    if (typeof e.key === "string" && /^[A-Za-z0-9]$/.test(e.key)) return e.key.toUpperCase();
    return /^Key[A-Z]$/.test(e.code) ? e.code.slice(3)
      : /^Digit[0-9]$/.test(e.code) ? e.code.slice(5)
      : /^F([1-9]|1[0-2])$/.test(e.code) ? e.code
      : KEY_NAMES[e.code];
  }

  // Returns { shortcut } or { problem } for a keydown event.
  function buildShortcut(e) {
    const key = keyName(e);
    if (!key) {
      return { problem: "That key can't be used." };
    }
    if (e.metaKey && !isMac) {
      return { problem: "Use Ctrl, Alt or Shift." };
    }
    const mods = [];
    if (isMac && e.metaKey) mods.push("Command");
    if (e.ctrlKey) mods.push(isMac ? "MacCtrl" : "Ctrl");
    if (e.altKey) mods.push("Alt");
    const hasPrimary = mods.length > 0;
    if (e.shiftKey) mods.push("Shift");
    if (mods.length > 2) {
      return { problem: "Use at most two modifier keys." };
    }
    const isFunctionKey = /^F\d+$/.test(key);
    if (!hasPrimary && !isFunctionKey) {
      return { problem: "Add " + (isMac ? "Command, Control or Option" : "Ctrl or Alt") + "." };
    }
    return { shortcut: mods.concat(key).join("+") };
  }

  function onRecordKey(e) {
    if (recording === null) return;
    if (MODIFIER_CODES.test(e.code) || e.key === "AltGraph") return;
    e.preventDefault();
    e.stopPropagation();
    // Holding the keys repeats them; a second combination waits for the first to be saved.
    if (e.repeat || saving) return;
    if (e.code === "Escape" && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey) {
      stopRecording();
      return;
    }
    const result = buildShortcut(e);
    if (result.problem) {
      setShortcutStatus(result.problem + " Esc cancels.", true);
      return;
    }
    const name = recording;
    const gen = recordGen;
    saving = true;
    // commands.update throws synchronously for a value its schema rejects.
    Promise.resolve()
      .then(() => browser.commands.update({ name, shortcut: result.shortcut }))
      .then(
        () => {
          // Cancelled (or another recording started) meanwhile: leave that one alone.
          if (gen === recordGen) stopRecording();
          refreshCommands().catch(showError);
        },
        (err) => {
          if (gen !== recordGen) return;
          saving = false;
          setShortcutStatus((err && err.message ? err.message : String(err)) + " Esc cancels.", true);
        },
      );
  }

  if (browser.commands.onChanged) {
    browser.commands.onChanged.addListener(() => {
      if (cmdsLoaded) refreshCommands().catch(showError);
    });
  }
  // Shortcuts may also be edited in Firefox's add-ons manager (or Chrome's shortcuts page)
  // while the popup is open.
  window.addEventListener("focus", () => {
    if (recording === null && !settingsView.hidden) refreshCommands().catch(showError);
  });

  // Website access. Granted at install; Firefox lets users revoke it, so offer a way back.
  // Grants and revocations can fire back to back; only the newest answer is shown.
  async function renderAccess() {
    const token = ++accessToken;
    const [hasAll, hasSynthid] = await Promise.all([
      browser.permissions.contains(ALL),
      browser.permissions.contains(SYNTHID),
    ]);
    if (token !== accessToken) return;
    accessLoaded = true;
    // Shown only when something is missing.
    accessBlock.hidden = hasAll && hasSynthid;
    accessStatus.textContent = !hasAll
      ? "Website access is off, so files can't be downloaded."
      : "Access to synthid.com is off, so files can't be attached.";
  }

  restore.addEventListener("click", () => {
    showError(null);
    // permissions.request() must be called directly from the click.
    browser.permissions.request(ALL).then(() => renderAccess(), showError).catch(showError);
  });

  browser.permissions.onAdded.addListener(() => {
    if (accessLoaded) renderAccess().catch(showError);
  });
  browser.permissions.onRemoved.addListener(() => {
    if (accessLoaded) renderAccess().catch(showError);
  });

  // Used by popup.js, which switches between the main and the settings view.
  window.SettingsView = {
    isRecording: () => recording !== null,
    // Called whenever the view is shown or left.
    cancelRecording: () => stopRecording(),
    refresh() {
      ensurePlatform();
      loadSettings().catch(showError);
      if (!cmdsLoaded || !browser.commands.onChanged) refreshCommands().catch(showError);
      if (!accessLoaded) renderAccess().catch(showError);
    },
  };
})();
