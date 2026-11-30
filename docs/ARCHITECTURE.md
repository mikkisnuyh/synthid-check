# Architecture

MV3 Firefox/Chrome extension (no build step for Firefox; `scripts/build-chrome.js` assembles `dist/chrome` around the same `src/` files). The user drags an image onto the drop box, right-clicks media, or picks media in pick mode. The extension downloads the original file and attaches it to synthid.com's upload form in a new tab. It never calls synthid.com's backend directly, never auto-accepts Terms, never retries without a click, and has no batch mode.

## Chrome differences (`npm run build:chrome`)

- **Chrome 148+**: `browser.*` promise API and `"message_serialization": "structured_clone"` pass `Blob` directly across runtime messages.
- **Service worker**: generated `service-worker.js` calls `importScripts(...)` on `manifest.json`'s `background.scripts`. State in memory is re-derived or single-check only (except `"incognito": "split"` private-window files, which never touch IndexedDB).
- **Menus & right-click target**: `browser.menus || browser.contextMenus`. Without Firefox's `menus.getTargetElement`, Chrome declares `src/content/context-target.js` on `<all_urls>` (`all_frames`, `document_start`) to keep a one-shot `WeakRef` to the last trusted `contextmenu` target; `runtime.onInstalled` injects it into already-open tabs. If absent (`noTarget`), `check-media` falls back to `srcUrl` and `find-media` starts pick mode.
- **In-page bytes**: Chrome's `executeScript` returns `ArrayBuffer` instead of `Blob` (`BYTES_FROM_PAGES`); `toBlob` reconstructs the `Blob`.
- **Shortcuts**: without `commands.update`/`reset`, Settings buttons open `chrome://extensions/shortcuts`.
- **Manifest**: PNG icons, ≤132-char description, `menus` → `contextMenus`, no `browser_specific_settings`.

## Files

| File | Runs in | Responsibility |
|---|---|---|
| `src/lib/media.js` | background, Node tests | `SynthIDMedia`: accepted types/MIME maps, file naming, `data:` → `Blob`, `originPattern`, `MAX_BYTES` (200 MB). |
| `src/lib/pending.js` | background | `SynthIDPending`: IndexedDB store (`synthid-check`/`pending`, key `tabId`, 10-min TTL). |
| `src/background.js` | background / SW | Menus, picker/drop-zone registration, permissions, download/validation, tab opening, messaging. |
| `src/content/resolve.js` | on demand / drop zone | `SynthIDResolve`: `fromElement`, `fromPoint`, `readBlobUrl` (with revoked-blob canvas PNG fallback). |
| `src/content/dropzone.js` | registered while `dropZone` is on; also loaded into open tabs on install/update, off→on, and an all-sites grant | `SynthIDDropZone`: closed shadow-DOM popover drop target in source frame, viewport/iframe intersection clamped. |
| `src/content/picker.js` | on demand | `SynthIDPicker`: hover highlight, click to pick (`!isTrusted` ignored), Esc to cancel. |
| `src/content/context-target.js` | Chrome manifest content script | `SynthIDContextTarget`: one-shot `WeakRef` to last trusted `contextmenu` target. |
| `src/content/banner.js` | synthid.com & notices | `SynthIDBanner`: closed shadow-DOM status/action banner (`textContent` only, no `innerHTML`). |
| `src/content/synthid.js` | synthid.com (`document_start`) | Waits for Terms & Firebase session, attaches file (input/paste + Firefox Xray fallbacks), watches outcome. |
| `src/popup/popup.{html,css,js}` | toolbar popup | Main view (ways to check, Pick button, links) and Settings view (drop zone/corner, foreground tab, shortcuts, access restore). |

## Messages (`browser.runtime.sendMessage`)

| Message | Sender | Reply / Effect |
|---|---|---|
| `synthid:getPending` | synthid.com | `{found:false}` or `{found:true, blob, name, type, sourceUrl, autoAttach, signInSeen}` (awaits `openInFlight`). |
| `synthid:attached` | synthid.com | `{ok:true}`; updates `attachedAt`, `signInSeen`, sets `autoAttach = signInRequired`. |
| `synthid:clear` | synthid.com | `{ok:true}`; removes pending record. |
| `synthid:picked` / `synthid:dropped` | content scripts | Runs `acquire(media, ctx)` (or nothing-found notice for empty pick). |
| `synthid:syncDropZone` / `synthid:startPicker` | popup only | Re-syncs drop-zone script registration / injects picker into `tabId`. |

## Key Flows & Hardening

- **Permissions**: `<all_urls>` is cached synchronously so `menus.onClicked`, `commands.onCommand`, and popup Pick can call `permissions.request` before any `await`. If revoked, same-origin media still downloads via `activeTab` in-page fetch; missing `synthid.com` access shows a notice instead of opening a tab.
- **Acquire**: `data:` decodes locally; `blob:` runs `SynthIDResolve.readBlobUrl` in the source frame; `http(s):` streams in background enforcing `MAX_BYTES` with one same-origin in-page fallback on `NetworkError`.
- **synthid.com attach**: waits for `input[type=file]`, Terms acceptance (`localStorage.firstTime` `termsVersion`/`termsAccepted` and no visible "Agree and continue" button), and Firebase auth restoration (read-only `firebaseLocalStorageDb` check + `sid-account-avatar .profile-image`). Attaches via `DataTransfer` + `input`/`change`, falling back to `paste` and Firefox Xray. Watches DOM for detecting/result/error/sign-in; success auto-hides after 4 s and clears pending; error offers click-only **Try again**; sign-in offers **Retry** and **Copy image**.
- **Security**: capture-phase `isTrusted` checks on drop zone, picker, and context target; private-window files stay in memory only (and Firefox private fetches isolate cookies/cache); all pending records cleared on startup; `injectImmediately: true` with per-tab notice queues and per-owner banner isolation; cross-realm plain-object re-injection guards prevent DOM named-property spoofing.
