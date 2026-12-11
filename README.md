# PageHold Browser Extension

Version 1.4.0. One codebase for:

- Microsoft Edge, Chrome and Brave (desktop)
- Microsoft Edge for Android
- Firefox (desktop) and Firefox for Android

Safari (iPhone, iPad, Mac) needs an Xcode wrapper app built on a Mac and is not included.

## What it does

1. **Hold.** At document start it shows a loading overlay, then fades it out once the page is ready — typically about a 1-second delay, never more than 8 seconds.
2. **Tap guard.** If content moves and a click or tap lands where something just moved (within 650 ms), PageHold blocks that tap and shows a short notice: "PageHold blocked that tap — the page moved. Tap again." Moves the user caused (opening a menu, expanding a section) are ignored for 500 ms after their own input. Scrolling is never blocked.

How the tap guard detects movement:

- Chromium browsers (Chrome, Edge desktop and Android) use the browser's Layout Instability API.
- Firefox and Safari don't have that API, so PageHold samples element positions on a grid across the screen after DOM changes, image loads, font loads and resizes. An element only counts as moved if it moved on screen and on the page, so scrolling and sticky headers don't trigger it.

## Settings

Click the toolbar icon (desktop) or open the extension from the browser menu (Android):

- **Enable PageHold** turns everything on or off on all sites.
- **Tap guard** turns the tap guard on or off on its own.

Settings are stored in extension storage and apply to every site and every open tab immediately.

## Installing for testing

### Edge, Chrome or Brave (desktop)

1. Go to `edge://extensions/` (or `chrome://extensions/`).
2. Turn on **Developer mode**.
3. Click **Load unpacked** and pick the PageHold folder.

### Firefox (desktop)

1. Go to `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on…** and pick `manifest.json`.

### Firefox for Android

Unsigned add-ons can't be installed permanently. Use the signed file from addons.mozilla.org, or Firefox Nightly's **Install extension from file** in the debug menu (Settings → About Firefox Nightly → tap the logo 5 times).

## Files

- `manifest.json` — extension configuration (Manifest V3, with Firefox settings)
- `content/stabilizer.js` — hold overlay and tap guard
- `popup/popup.html`, `popup/popup.js` — settings panel
- `icons/` — extension icons

## Tuning

Edit the `TIMERS` and `GUARD` constants at the top of `content/stabilizer.js`:

- `TIMERS.PRIMARY / SECONDARY / ABSOLUTE` — hold timeouts (3 s / 5 s / 8 s)
- `GUARD.WINDOW_MS` — how long after a move a tap at that spot is blocked (650 ms)
- `GUARD.INPUT_GRACE_MS` — how long after the user's own input a move is ignored (500 ms)
- `GUARD.MIN_MOVE_PX` — smallest move that counts (6 px)
- `GUARD.HIT_PAD_PX` — padding around the moved area for finger size (24 px)
