# SynthID Check

Install from [Firefox Add-ons](https://addons.mozilla.org/en-US/firefox/addon/synthid-check/) or the [Chrome Web Store](https://chrome.google.com/webstore/detail/mjicegnbongnocknmmmgfkcogeaakgdf).

Drag an image onto the drop box, right-click an image/video/audio element, or pick media on the page to check it for a SynthID watermark on Google's official detector at `synthid.com` in a new tab.

## How to use

- **Drag and drop:** Drag any draggable image on a page; drop it onto the box in the top-right corner (configurable or toggleable in Settings; flips vertically if you start dragging from that corner).
- **Context menu:** Right-click media and choose **Check with SynthID**, or use **Find media under the cursor and check with SynthID** on pages with overlays.
- **Toolbar menu & shortcut:** Click the toolbar icon to pick media or open Settings, or press `Alt+Shift+S` to start pick mode directly (`Esc` cancels).

## Limitations

- Only detects SynthID watermarks (Google and partner systems); not a general AI detector, and no watermark does not prove human authorship.
- Text and streaming videos (e.g., YouTube) are not supported; download and upload streaming files manually.
- Drag and drop applies only to page-draggable images in frames at least 240×160 (not desktop drags).
- Requires Firefox 140+ or Chrome/Chromium 148+ and a Google, Apple, or ChatGPT account on `synthid.com` (subject to daily limits).

## Permissions & Privacy

- `menus` (`contextMenus` in Chrome), `activeTab`, `scripting`, `storage`, `clipboardWrite`, and `<all_urls>` host access (used only when you start a check to fetch the original media file and attach it to `synthid.com`).
- Content scripts run on `synthid.com` to attach the file (never auto-accepting Terms or signing in), on all sites while the drop zone is enabled (sending nothing until a trusted drop), and in Chrome to remember the right-clicked element.
- Declares `websiteContent`: only the selected file is transferred to `synthid.com`. No other data is collected. See [PRIVACY.md](PRIVACY.md).

## Development & Build

```bash
npm install          # Install dependencies
npm test             # Unit tests (Node 22/24)
npm run lint         # web-ext lint
npm run test:chrome  # Build Chrome zip and run Playwright E2E against a local stand-in
npm run build        # Firefox zip -> web-ext-artifacts/
npm run build:chrome # Chrome unpacked (dist/chrome) + zip -> web-ext-artifacts/
npm start            # Run in Firefox (web-ext run)
npm run test:live    # E2E check against live synthid.com
```

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for architecture and flows.

## Credits & License

Inspired by [rslosh/synthid-chrome_extension](https://github.com/rslosh/synthid-chrome_extension). Not affiliated with Google, OpenAI, Nvidia, Kakao, or synthid.com. MIT License — see [LICENSE](LICENSE).
