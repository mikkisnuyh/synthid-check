# Architecture

MV3 Firefox/Chrome extension (no build step for Firefox; `scripts/build-chrome.js` assembles `dist/chrome` from `src/`).

## Non-Goals (Product Invariants)
- Never call `synthid.com`'s backend directly; always attach the original file to the upload form in a new tab.
- Never auto-accept Terms, never auto-retry without an explicit user click, and no batch mode.

## Non-Obvious Browser & Site Constraints
- **User-gesture permission timing:** `<all_urls>` is cached synchronously so `menus.onClicked`, `commands.onCommand`, and popup Pick can call `permissions.request` before any `await`.
- **Chrome 148+ / MV3 SW:** relies on `browser.*` promise API and `"message_serialization": "structured_clone"` to pass `Blob` directly; `executeScript` returns `ArrayBuffer` (`toBlob` reconstructs). Private-window files (`"incognito": "split"`) stay in memory only and never touch IndexedDB.
- **No `menus.getTargetElement` in Chrome:** `src/content/context-target.js` keeps a one-shot `WeakRef` to the last trusted `contextmenu` target (`runtime.onInstalled` injects into already-open tabs).
- **synthid.com attach quirks:** waits for `input[type=file]`, Terms acceptance (`localStorage.firstTime` + no visible "Agree and continue" button), and Firebase auth restoration (`firebaseLocalStorageDb` + `sid-account-avatar .profile-image`). Attaches via `DataTransfer` + `input`/`change`, falling back to `paste` and Firefox Xray.

> File layout, message schemas, manifest parity, `isTrusted` guards, `textContent`-only rendering, and `MAX_BYTES` limits are enforced directly in `src/` and `test/`.
