/* Shadow-DOM banner shared by the synthid.com content script and on-demand notices. */
(function () {
  "use strict";
  const existing = globalThis.SynthIDBanner;
  if (Object.prototype.toString.call(existing) === "[object Object]" &&
      typeof existing.show === "function" && typeof existing.hide === "function" && typeof existing.onAction === "function") return;

  const HTML_NS = "http://www.w3.org/1999/xhtml";
  const ACCENTS = { info: ["#1a73e8", "#8ab4f8"], working: ["#6b5bd2", "#b3a8ff"], warn: ["#d98200", "#fdb44b"],
    error: ["#d93025", "#f28b82"], success: ["#1e8e3e", "#81c995"] };
  const STATES = Object.keys(ACCENTS);
  const stateCss = (dark) => Object.entries(ACCENTS).map(([s, c]) => `.box[data-state="${s}"] { --accent: ${c[dark ? 1 : 0]}; }`).join(" ");
  const CSS = `
    :host { all: initial !important; display: block !important; }
    .box { --bg: #ffffff; --fg: #1b1b1f; --muted: #55565c; --border: #d5d7de; --btn-bg: #eef0f4; --btn-fg: #1b1b1f; --accent: #1a73e8; --accent-fg: #ffffff;
      position: fixed; right: 16px; bottom: 16px; z-index: 2147483647; box-sizing: border-box; width: calc(100vw - 32px); max-width: 360px; padding: 12px 14px 12px 16px;
      border-radius: 10px; background: var(--bg); color: var(--fg); border: 1px solid var(--border); border-left: 5px solid var(--accent);
      box-shadow: 0 6px 24px rgba(0,0,0,.28); font: 14px/1.4 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; text-align: left; letter-spacing: normal; }
    .box[hidden] { display: none; } ${stateCss()}
    @media (prefers-color-scheme: dark) {
      .box { --bg: #26272b; --fg: #f1f2f5; --muted: #b4b6bd; --border: #44464d; --btn-bg: #3a3c43; --btn-fg: #f1f2f5; box-shadow: 0 6px 24px rgba(0,0,0,.6); }
      ${stateCss(true)} .primary { --accent-fg: #14151a; }
    }
    .title { margin: 0 24px 4px 0; font-weight: 600; font-size: 14px; color: var(--accent); } .title:empty { display: none; }
    .msg { margin: 0; color: var(--fg); overflow-wrap: anywhere; } .msg:empty { display: none; }
    .actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 10px; } .actions:empty { display: none; }
    button { font: inherit; font-size: 13px; cursor: pointer; border-radius: 6px; padding: 5px 12px;
      border: 1px solid var(--border); background: var(--btn-bg); color: var(--btn-fg); }
    button:hover { filter: brightness(0.95); } button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
    button.primary { background: var(--accent); color: var(--accent-fg); border-color: transparent; }
    .close { position: absolute; top: 4px; right: 6px; width: 26px; height: 26px; padding: 0; border: 0;
      background: transparent; color: var(--muted); font-size: 18px; line-height: 1; } .close:hover { color: var(--fg); filter: none; }
    .spin { display: inline-block; width: 10px; height: 10px; margin-right: 6px; vertical-align: -1px;
      border: 2px solid var(--accent); border-top-color: transparent; border-radius: 50%; animation: spin .8s linear infinite; }
    .box:not([data-state="working"]) .spin { display: none; } @keyframes spin { to { transform: rotate(360deg); } }
    @media (prefers-reduced-motion: reduce) { .spin { animation: none; } }
  `;

  let host = null, els = null, owner = null, shownSig = null;
  const handlers = new Map();
  const ownerKey = (o) => (typeof o === "string" ? o : null);
  const el = (tag, cls, text, attrs, onClick) => {
    const n = Object.assign(document.createElementNS(HTML_NS, tag), { className: cls || "", textContent: text ?? "" });
    for (const [k, v] of Object.entries(attrs || {})) n.setAttribute(k, v);
    if (onClick) n.addEventListener("click", onClick);
    return n;
  };
  const fire = (o, id) => {
    const fn = handlers.get(o);
    if (typeof fn === "function") try { fn(id); } catch (e) { console.warn("SynthIDBanner handler failed", e); }
  };

  function ensure() {
    if (host && host.isConnected && els) return els;
    const parent = document.documentElement || document.body;
    if (!parent) return null;
    shownSig = null;
    host = document.createElementNS(HTML_NS, "synthid-check-banner");
    const root = host.attachShadow({ mode: "closed" });
    const box = el("div", "box", undefined, { role: "status", "aria-live": "polite", "data-state": "info" });
    const close = el("button", "close", "×", { type: "button", "aria-label": "Dismiss", title: "Dismiss" }, () => {
      const o = owner; hide(); fire(o, "dismiss");
    });
    const title = el("p", "title"), titleText = el("span");
    title.append(el("span", "spin", undefined, { "aria-hidden": "true" }), titleText);
    const msg = el("p", "msg"), actions = el("div", "actions");
    box.append(close, title, msg, actions);
    root.append(el("style", "", CSS), box);
    parent.appendChild(host);
    return (els = { box, title, titleText, msg, actions });
  }

  function show(opts) {
    const o = opts || {}, e = ensure();
    if (!e) return;
    const shownOwner = ownerKey(o.owner), state = STATES.includes(o.state) ? o.state : "info";
    const title = o.title ? String(o.title) : "", message = o.message ? String(o.message) : "";
    const actions = (Array.isArray(o.actions) ? o.actions : [])
      .filter((a) => a && a.id)
      .map((a) => ({ id: String(a.id), label: String(a.label || a.id), primary: !!a.primary }));
    const sig = JSON.stringify([shownOwner, state, title, message, actions]);
    if (!e.box.hidden && sig === shownSig) return;
    shownSig = sig; owner = shownOwner;
    e.box.setAttribute("data-state", state);
    e.titleText.textContent = title; e.title.style.display = title ? "" : "none";
    e.msg.textContent = message;
    e.actions.replaceChildren(...actions.map((a) => el("button", a.primary ? "primary" : "", a.label, { type: "button" }, () => fire(shownOwner, a.id))));
    e.box.hidden = false;
  }

  function hide(o) {
    if (o !== undefined && ownerKey(o) !== owner) return;
    if (els) els.box.hidden = true;
    shownSig = null;
  }
  const onAction = (fn, o = null) => (typeof fn === "function" ? handlers.set(ownerKey(o), fn) : handlers.delete(ownerKey(o)));
  globalThis.SynthIDBanner = { show, hide, onAction };
})();
