---
name: latch
description: "Control the user's real signed-in Chrome with the Latch extension. Use for opening, reusing, grouping, inspecting, clicking, typing, navigating, or screenshotting Chrome tabs when the user asks for browser interaction."
---

# Latch

Latch drives the user's real signed-in Chrome. Use it for any browser task here.

**Access.** Prefer the `latch` MCP tools (`browser_open`, `browser_snapshot`, ...). If they are not
registered in this session, use the CLI instead — same commands, same behavior:

```bash
latch --agent "<your name>" status
latch --agent "<your name>" open <url>
latch --agent "<your name>" snapshot
```

**Name yourself.** Pass your own name as the `agent` parameter (or set `LATCH_AGENT`) so your tabs
land in a tab group titled after you. Several agents share this Chrome profile at once; that group
name is how the user tells your tabs apart from each other's and from their own.

If another live session already holds the name you ask for, you are given a callsign variant of it
instead — ask for `Claude Code` while another Claude Code is running and you become `Claude Nova`.
Call `browser_status` to see the name you actually hold, and use that name when you tell the user
which tab group is yours. Do not try to take the plain name back.

## Several browsers

More than one browser can be connected at once — for example Brave and Chrome, each with Latch
installed. `browser_status` lists them under `browsers`, marking the one you are using `selected`.
Call `browser_switch` with a name (`brave`, `chrome`) to move your session to another browser; pass
`browser` on a single call to use one just for that call. Each browser has its own tabs, its own tab
group for you, and its own tab ids — never pass a tab id from one browser to the other. When the user
names a browser ("in Chrome"), switch to it first. `BROWSER_NOT_CONNECTED` means that browser is not
open or its Latch extension is off; tell the user rather than retrying.

## Work inside your own tab group

Your tab group is your workspace, and it is the only place you can work. Everything you open goes
into it, every command you run acts on a tab inside it, and tabs outside it are not available to you
— not the user's tabs, and not another agent's. Latch enforces this rather than trusting you to
remember it, so you cannot collide with another session even when you both call yourself the same
thing.

Use `browser_open` for URLs. It works entirely inside your group:

1. Reuse a tab you already own on that exact URL.
2. Otherwise reuse a tab you already own on the same site, and navigate it.
3. Otherwise open a new tab, inside your group.

Because it never reaches outside your group, `browser_open` is always safe to call. Do not call
`browser_tabs` first to hunt for a tab to take over — a tab of the user's on the URL you want is
still not yours, and `browser_open` will correctly open your own instead of stealing it. Use
`browser_tabs` to report on what is open, not to pick a tab to seize.

Do not use `browser_new_tab` unless the user explicitly asks for another or separate tab.

Keep `active=false` for normal work so Chrome stays in the background. Set `active=true` only when the user explicitly asks to see, open in front, or switch to the page. Browser work must not use macOS screen capture, Accessibility, AppleScript, or desktop input automation.

The group title also carries your live status, as an emoji and a word — `Codex · ⏳ Working`,
then `Codex · ✅ Done`. Latch sets that from the command you are running; you do not manage it.

Tabs opened by a page you control are adopted into your group automatically, so a link that opens in
a new tab stays inside your workspace.

What the lock means in practice:

- A command with no `tabId` resolves only to an attached tab in your group. It will never fall
  through to whichever tab happens to be in the foreground.
- Naming a `tabId` outside your group fails with `TAB_NOT_IN_YOUR_GROUP`, and the message names the
  owning agent when there is one. Do not retry it and do not try to attach it: open your own tab
  with `browser_open` instead.
- The group is the record of ownership, so if the user drags one of your tabs into another agent's
  group, that tab becomes theirs; drag it out of every agent group and it is detached. Either way
  you will start getting `TAB_NOT_IN_YOUR_GROUP` on it. That is the user reassigning the tab, not an
  error to work around.
- `browser_attach` is for bringing a tab of the user's into your group. It is refused for a tab
  another live agent is driving.

## When Latch itself fails

If a browser tool fails with a connection error, call `browser_status`. It answers even when Chrome
is unreachable and returns `problems`, each with a `code` and a `fix` to relay to the user:
`CHROME_NOT_RUNNING`, `EXTENSION_DISABLED`, `EXTENSION_OUTDATED` (the user must reload Latch in
`chrome://extensions`), `NATIVE_HOST_NOT_REGISTERED`, `DEPENDENCIES_MISSING`. Do not retry the same
call in a loop; tell the user the fix.

Errors come back as JSON: `{ "error": "...", "code": "..." }`. A failed `browser_evaluate` gives
`{ error, line, column }`; pass `verbose: true` only if you need the full exception.

## Page actions

- Use `browser_snapshot` before interacting and prefer its element refs for clicks and typing.
- Keep snapshots small. The default compact form is usually enough. After an action, read the
  action's `effect` first; if you need more, take `diff: true` rather than a full snapshot. Use
  `query` (a regular expression such as `download|export`) to find specific controls, and `scope` to
  read one region. When a modal is open the snapshot scopes to it (`scopedTo`) automatically.
- Refs stay with their element. If a ref fails with `STALE_REF`, the element was replaced or removed;
  the error's `suggestion.ref` is the closest current match — check it fits, or take a new snapshot.
  Never retry the stale ref.
- `surfaces` lists canvases and iframes: those need `{ x, y }` clicks, guided by a screenshot.
- Snapshots and element refs cross open shadow roots, so keep using them when an app opens a modal
  or editor inside Shadow DOM; no site-specific JavaScript workaround should be needed.
- Use `browser_wait_for` after actions that load or update UI. For slow server jobs (rendering,
  rigging, uploads) pass a long `timeoutMs`, up to 180000, instead of polling in a loop. To wait out
  a spinner or "PLEASE WAIT..." text, use `gone: true` with that text. Conditions combine: `text`,
  `selector`, `urlMatches`, `networkIdle`. On timeout, read the screen summary in the error before
  doing anything else — it often shows an error message or dialog.
- Screenshots default to a small JPEG. Prefer snapshots for text; screenshot one element with `ref`
  when you need to see it, and raise `maxWidth` or use `png` only for fine detail. Latch's own cursor
  is left out of the image, so what you see is the page itself.
- `elements` only ever describes what is on screen. Check `scroll` in the snapshot before concluding
  a page has no more content, and `textTruncated` before concluding you have read all of it.
- Use `browser_evaluate` only when snapshot-based actions are insufficient.
- The on-page cursor, labelled with your agent name, is the visible indication that you are acting. Do not hide or remove it during work.
- Do not inspect cookies, passwords, local storage, or session stores.

## Pointer, keyboard, files, dialogs, downloads

- **Uploads:** use `browser_upload` with absolute `paths` for every `<input type=file>`. Never fetch
  local files from page JavaScript and never try to open the native file picker. With no target it
  uses the page's only file input (it may be hidden). If the input only appears after clicking an
  “Upload” button, pass that button as `clickRef`. Upload only files the user asked you to upload.
- **Coordinates:** use `{ x, y }` only for canvases, WebGL, maps and similar surfaces with no
  element to target. When you pick the point from a screenshot, pass the image pixel exactly as you
  see it with `fromScreenshot: true` — `{ x: 412, y: 230, fromScreenshot: true }` — and Latch maps it
  onto the page, including downscaling and any scrolling since the capture. Plain `{ x, y }` is
  viewport CSS pixels. Check the returned `hit` to confirm you hit what you meant.
- **Drags:** `browser_drag` with `from`/`to` for sliders, markers, sortable lists, and drag-and-drop.
- **Keys:** `browser_press_key` takes combos (`Ctrl+A`, `Shift+Tab`, `Meta+Enter`) and `repeat`.
  `browser_type` inserts text in one step; pass `delayMs` for fields that react per keystroke and
  `submit: true` to press Enter.
- **Dialogs:** a click or key press that opens an alert/confirm/prompt returns `dialog`. Until it is
  answered every other command fails with `DIALOG_OPEN`. Answer with `browser_dialog`.
- **New tabs:** a click that opens a tab returns `openedTabId`; it is already in your group. Pass
  `tabId` explicitly from then on.
- **Downloads:** after the click that starts one, call `browser_download_wait`; it returns the final
  `path`.

## Batches

When you already know a sequence of steps — fill several fields, submit, wait for the result — run
them with `browser_batch` instead of one call each. Check the returned `steps`: the batch stops at
the first failure and says which step and why. Do not batch steps that depend on what the page
shows after an earlier step; call those one by one.

## The user shares your tabs

- Results carry `userActiveRecently`. When it is true, the user touched the page; re-read it before
  assuming your last action caused what you see.
- `USER_ACTIVE` means the user is working in that tab right now. Wait a few seconds and retry, or
  ask them. Do not loop on it.
- Use `browser_handoff` whenever a step needs the human: logins, CAPTCHAs, payments, two-factor
  codes, or a fiddly manual step you cannot do reliably. Tell them exactly what to do in `message`;
  pass `until: "text"` or `until: "selector"` when you can detect completion, otherwise they click
  Done. Never attempt CAPTCHAs or type passwords yourself.

## Scrolling

Use `browser_scroll`, not `browser_evaluate` with `window.scrollBy` — the window is often not what
scrolls, and evaluate will silently do nothing on an app whose content lives in an inner pane.

- `browser_scroll` with no arguments moves one screenful down, keeping a strip of overlap.
- `to: "bottom"` or `to: "top"` jumps to either end.
- Pass a `ref` from the snapshot's `scrollers` to move one specific container, or any other `ref` or
  `selector` to bring that element into view.
- Walk a feed by scrolling and re-snapshotting until `atBottom` is true or `movedY` is 0. Do not loop
  past that point; the result tells you when there is nothing left.

## Consequential actions

Opening, reading, navigating, and filling reversible fields are normal browser actions. Require an explicit user request before purchasing, trading, publishing, uploading, sending messages, deleting data, or changing account and security settings. If the exact consequential action is ambiguous, stop before the final click and ask.

When authentication is required, preserve the current Chrome tab and ask the user to sign in there. Do not switch to a different browsing surface to bypass sign-in.
