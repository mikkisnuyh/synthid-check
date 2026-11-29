/* Shadow-DOM banner shared by the synthid.com content script and on-demand notices. */
(function () {
  "use strict";
  // Only our own plain object counts: a page element named "SynthIDBanner" (window named
  // property; <embed>/<object> can even be callable) is not a banner, and instanceof fails across realms.
  const existing = globalThis.SynthIDBanner;
  if (
    Object.prototype.toString.call(existing) === "[object Object]" &&
    typeof existing.show === "function" &&
    typeof existing.hide === "function" &&
    typeof existing.onAction === "function"
  ) {
    return;
  }

  // Namespaced, so the elements are HTML (with .style, .hidden) in XML and SVG documents too.
  const HTML_NS = "http://www.w3.org/1999/xhtml";

  const STATES = ["info", "working", "warn", "error", "success"];
  const CSS = `
    :host { all: initial !important; display: block !important; }
    .box {
      --bg: #ffffff; --fg: #1b1b1f; --muted: #55565c; --border: #d5d7de;
      --btn-bg: #eef0f4; --btn-fg: #1b1b1f; --accent: #1a73e8; --accent-fg: #ffffff;
      position: fixed; right: 16px; bottom: 16px; z-index: 2147483647;
      box-sizing: border-box; width: calc(100vw - 32px); max-width: 360px;
      padding: 12px 14px 12px 16px; border-radius: 10px;
      background: var(--bg); color: var(--fg);
      border: 1px solid var(--border); border-left: 5px solid var(--accent);
      box-shadow: 0 6px 24px rgba(0,0,0,.28);
      font: 14px/1.4 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
      text-align: left; letter-spacing: normal;
    }
    .box[hidden] { display: none; }
    .box[data-state="info"] { --accent: #1a73e8; }
    .box[data-state="working"] { --accent: #6b5bd2; }
    .box[data-state="warn"] { --accent: #d98200; }
    .box[data-state="error"] { --accent: #d93025; }
    .box[data-state="success"] { --accent: #1e8e3e; }
    @media (prefers-color-scheme: dark) {
      .box {
        --bg: #26272b; --fg: #f1f2f5; --muted: #b4b6bd; --border: #44464d;
        --btn-bg: #3a3c43; --btn-fg: #f1f2f5;
        box-shadow: 0 6px 24px rgba(0,0,0,.6);
      }
      .box[data-state="info"] { --accent: #8ab4f8; }
      .box[data-state="working"] { --accent: #b3a8ff; }
      .box[data-state="warn"] { --accent: #fdb44b; }
      .box[data-state="error"] { --accent: #f28b82; }
      .box[data-state="success"] { --accent: #81c995; }
      .primary { --accent-fg: #14151a; }
    }
    .title { margin: 0 24px 4px 0; font-weight: 600; font-size: 14px; color: var(--accent); }
    .title:empty { display: none; }
    .msg { margin: 0; color: var(--fg); overflow-wrap: anywhere; }
    .msg:empty { display: none; }
    .actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 10px; }
    .actions:empty { display: none; }
    button {
      font: inherit; font-size: 13px; cursor: pointer; border-radius: 6px;
      padding: 5px 12px; border: 1px solid var(--border);
      background: var(--btn-bg); color: var(--btn-fg);
    }
    button:hover { filter: brightness(0.95); }
    button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
    button.primary { background: var(--accent); color: var(--accent-fg); border-color: transparent; }
    .close {
      position: absolute; top: 4px; right: 6px; width: 26px; height: 26px; padding: 0;
      border: 0; background: transparent; color: var(--muted); font-size: 18px; line-height: 1;
    }
    .close:hover { color: var(--fg); filter: none; }
    .spin {
      display: inline-block; width: 10px; height: 10px; margin-right: 6px; vertical-align: -1px;
      border: 2px solid var(--accent); border-top-color: transparent; border-radius: 50%;
      animation: spin .8s linear infinite;
    }
    .box:not([data-state="working"]) .spin { display: none; }
    @keyframes spin { to { transform: rotate(360deg); } }
    @media (prefers-reduced-motion: reduce) { .spin { animation: none; } }
  `;

  let host = null;
  let els = null;
  // Who showed the current content: null for the synthid.com script, "notice" for the background's
  // notices. Each owner has its own handler, so one never hides or acts for the other.
  let owner = null;
  const handlers = new Map();
  // What the visible banner shows (owner included), so showing the same banner again doesn't
  // rebuild it.
  let shownSig = null;

  const ownerKey = (o) => (typeof o === "string" ? o : null);
  const el = (tag) => document.createElementNS(HTML_NS, tag);

  function fire(o, id) {
    const handler = handlers.get(o);
    if (typeof handler !== "function") return;
    try {
      handler(id);
    } catch (e) {
      console.warn("SynthIDBanner handler failed", e);
    }
  }

  function ensure() {
    if (host && host.isConnected && els) return els;
    const parent = document.documentElement || document.body;
    if (!parent) return null;
    shownSig = null;
    host = el("synthid-check-banner");
    const root = host.attachShadow({ mode: "closed" });

    const style = el("style");
    style.textContent = CSS;

    const box = el("div");
    box.className = "box";
    box.setAttribute("role", "status");
    box.setAttribute("aria-live", "polite");
    box.setAttribute("data-state", "info");

    const close = el("button");
    close.type = "button";
    close.className = "close";
    close.setAttribute("aria-label", "Dismiss");
    close.title = "Dismiss";
    close.textContent = "×";
    close.addEventListener("click", () => {
      const o = owner;
      hide();
      fire(o, "dismiss");
    });

    const title = el("p");
    title.className = "title";
    const spin = el("span");
    spin.className = "spin";
    spin.setAttribute("aria-hidden", "true");
    const titleText = el("span");
    title.append(spin, titleText);

    const msg = el("p");
    msg.className = "msg";
    const actions = el("div");
    actions.className = "actions";

    box.append(close, title, msg, actions);
    root.append(style, box);
    // An <svg> root (an image opened on its own) takes the host as is: the custom element name is
    // in the HTML namespace, so attachShadow works there.
    parent.appendChild(host);
    els = { box, title, titleText, msg, actions };
    return els;
  }

  function show(opts) {
    const o = opts || {};
    const e = ensure();
    if (!e) return;
    const shownOwner = ownerKey(o.owner);
    const state = STATES.includes(o.state) ? o.state : "info";
    const title = o.title ? String(o.title) : "";
    const message = o.message ? String(o.message) : "";
    const actions = (Array.isArray(o.actions) ? o.actions : [])
      .filter((a) => a && a.id)
      .map((a) => ({ id: String(a.id), label: String(a.label || a.id), primary: !!a.primary }));
    // An identical banner from the same owner is already visible: no DOM changes.
    const sig = JSON.stringify([shownOwner, state, title, message, actions]);
    if (!e.box.hidden && sig === shownSig) return;
    shownSig = sig;
    owner = shownOwner;
    e.box.setAttribute("data-state", state);
    e.titleText.textContent = title;
    e.title.style.display = title ? "" : "none";
    e.msg.textContent = message;
    e.actions.textContent = "";
    for (const a of actions) {
      const b = el("button");
      b.type = "button";
      b.textContent = a.label;
      if (a.primary) b.className = "primary";
      b.addEventListener("click", () => fire(shownOwner, a.id));
      e.actions.appendChild(b);
    }
    e.box.hidden = false;
  }

  // hide() hides whatever shows; hide(owner) only that owner's content.
  function hide(o) {
    if (o !== undefined && ownerKey(o) !== owner) return;
    if (els) els.box.hidden = true;
    shownSig = null;
  }

  function onAction(fn, o = null) {
    if (typeof fn === "function") handlers.set(ownerKey(o), fn);
    else handlers.delete(ownerKey(o));
  }

  globalThis.SynthIDBanner = { show, hide, onAction };
})();
