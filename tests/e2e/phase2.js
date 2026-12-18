// Phase 2: uploads, pointer tools, keyboard, dialogs, downloads, new tabs.
import fs from "node:fs";
import path from "node:path";
import { check, finish, startHarness } from "./harness.js";

const h = await startHarness();
const text = async (selector) => (await h.call("browser_evaluate", { expression: `document.querySelector(${JSON.stringify(selector)}).textContent` })).data.value;
try {
  const open = await h.call("browser_open", { url: `${h.baseUrl}/fixtures/playground.html` });
  check("opens the playground", open.ok, open.data);
  const tabId = open.data.tabId;

  // --- Uploads
  const model = path.join(h.root, "character.fbx");
  fs.writeFileSync(model, "fbx-bytes");
  const upload = await h.call("browser_upload", { paths: [model] });
  check("upload finds the page's only (hidden) file input", upload.ok && upload.data.files[0].name === "character.fbx", upload.data);
  check("the page's change handler saw the file", (await text("#upload-log")) === "character.fbx 9", await text("#upload-log"));

  const second = path.join(h.root, "second.glb");
  fs.writeFileSync(second, "glb");
  const viaChooser = await h.call("browser_upload", { paths: [second], clickSelector: "#upload-button" });
  check("upload answers the chooser a button click opens", viaChooser.ok && viaChooser.data.target?.clicked === "#upload-button", viaChooser.data);
  check("the chooser upload reached the page", (await text("#upload-log")) === "second.glb 3", await text("#upload-log"));

  const env = path.join(h.root, ".env");
  fs.writeFileSync(env, "SECRET=1");
  const refused = await h.call("browser_upload", { paths: [env] });
  check("a .env file is refused", !refused.ok && refused.data.code === "SENSITIVE_PATH", refused.data);
  const folder = await h.call("browser_upload", { paths: [h.root] });
  check("a folder is refused", !folder.ok && folder.data.code === "NOT_A_FILE", folder.data);

  // --- Pointer
  const canvasClick = await h.call("browser_click", { selector: "#canvas", offsetX: 50, offsetY: 30 });
  check("click at an offset inside a canvas reports the canvas as hit", canvasClick.ok && canvasClick.data.hit?.tag === "canvas", canvasClick.data);
  check("the canvas saw the click at 50,30", /pointerdown 50,30/.test(await text("#canvas-log")), await text("#canvas-log"));

  const { point } = canvasClick.data;
  const xyClick = await h.call("browser_click", { x: point.x + 100, y: point.y + 20 });
  check("click at viewport x/y lands on the canvas", xyClick.ok && /pointerdown 150,50/.test(await text("#canvas-log")), await text("#canvas-log"));

  const outside = await h.call("browser_click", { x: 99999, y: 5 });
  check("a point outside the viewport is refused", !outside.ok && /outside the viewport/.test(outside.data.error), outside.data);

  const drag = await h.call("browser_drag", {
    from: { selector: "#canvas", offsetX: 10, offsetY: 10 },
    to: { selector: "#canvas", offsetX: 200, offsetY: 100 },
    steps: 15,
  });
  const canvasLog = await text("#canvas-log");
  check("a pointer drag moves through intermediate points", drag.ok && drag.data.mode === "pointer" && /pointermove/.test(canvasLog) && /pointerup 200,100/.test(canvasLog), { drag: drag.data, canvasLog });

  const dnd = await h.call("browser_drag", { from: { selector: "#drag-item" }, to: { selector: "#drop-zone" } });
  check("HTML5 drag and drop is detected and dropped", dnd.ok && dnd.data.mode === "html5" && (await text("#drop-log")) === "dropped drag-item", { dnd: dnd.data, log: await text("#drop-log") });

  const hover = await h.call("browser_hover", { selector: "#hover-menu" });
  const menuShown = (await h.call("browser_evaluate", { expression: "getComputedStyle(document.querySelector('#hover-menu-items')).display" })).data.value;
  check("hover opens a CSS hover menu", hover.ok && menuShown === "block", { hover: hover.data, menuShown });

  // --- Keyboard
  const typed = await h.call("browser_type", { selector: "#name-input", text: "Bob", delayMs: 20 });
  check("typing key by key", typed.ok && typed.data.mode === "keys", typed.data);
  await h.call("browser_press_key", { key: "Ctrl+A" });
  await h.call("browser_press_key", { key: "Z" });
  await h.call("browser_press_key", { key: "Shift+a" });
  const value = (await h.call("browser_evaluate", { expression: "document.querySelector('#name-input').value" })).data.value;
  check("Ctrl+A selects all, so the next keys replace it (Shift+a types A)", value === "ZA", value);
  await h.call("browser_press_key", { key: "Shift+Tab" });
  check("combos reach the page as one keydown with modifiers", (await text("#keys-log")) === "Shift+Tab", await text("#keys-log"));
  const repeat = await h.call("browser_press_key", { key: "ArrowDown", repeat: 3 });
  check("repeat", repeat.ok && repeat.data.repeat === 3, repeat.data);

  // --- Dialogs
  const alertClick = await h.call("browser_click", { selector: "#alert-button" });
  check("a click that opens an alert returns the dialog", alertClick.ok && alertClick.data.dialog?.type === "alert", alertClick.data);
  const blocked = await h.call("browser_snapshot");
  check("snapshot reports the open dialog instead of hanging", blocked.ok && blocked.data.dialog?.message === "Hello from the playground", blocked.data);
  const status = await h.call("browser_status");
  check("status lists the open dialog", Boolean(status.data.dialogs?.[tabId]), status.data.dialogs);
  const evalBlocked = await h.call("browser_evaluate", { expression: "1" });
  check("other commands fail fast with DIALOG_OPEN", !evalBlocked.ok && evalBlocked.data.code === "DIALOG_OPEN", evalBlocked.data);
  const answered = await h.call("browser_dialog", { accept: true });
  check("browser_dialog accepts it", answered.ok && answered.data.handled, answered.data);
  check("the page continued after the alert", (await text("#dialog-log")) === "alert closed", await text("#dialog-log"));

  await h.call("browser_click", { selector: "#prompt-button" });
  await h.call("browser_dialog", { accept: true, promptText: "Ana" });
  check("prompt answered with text", (await text("#dialog-log")) === "prompt: Ana", await text("#dialog-log"));
  await h.call("browser_click", { selector: "#confirm-button" });
  await h.call("browser_dialog", { accept: false });
  check("confirm dismissed", (await text("#dialog-log")) === "confirm: false", await text("#dialog-log"));

  // --- New tabs
  const popup = await h.call("browser_click", { selector: "#popup-link" });
  check("a click that opens a tab reports openedTabId", popup.ok && Number.isInteger(popup.data.openedTabId), popup.data);
  if (popup.data.openedTabId) {
    const snap = await h.call("browser_snapshot", { tabId: popup.data.openedTabId });
    check("the opened tab is in the agent's group and usable", snap.ok && /Inside the iframe/.test(snap.data.text), snap.data);
    await h.call("browser_close_tab", { tabId: popup.data.openedTabId });
  }
  const scripted = await h.call("browser_click", { tabId, selector: "#window-open" });
  check("window.open popups are adopted too", scripted.ok && Number.isInteger(scripted.data.openedTabId), scripted.data);
  if (scripted.data.openedTabId) await h.call("browser_close_tab", { tabId: scripted.data.openedTabId });

  // --- Downloads
  const downloadClick = await h.call("browser_click", { tabId, selector: "#download-link" });
  check("download link clicked", downloadClick.ok, downloadClick.data);
  const done = await h.call("browser_download_wait", { timeoutMs: 15_000 });
  check("download_wait returns the finished file", done.ok && done.data.state === "complete" && /sample/.test(done.data.path ?? ""), done.data);
  const list = await h.call("browser_downloads");
  check("downloads lists it", list.ok && list.data.downloads.length === 1, list.data);

  // --- Screenshot scale
  const shot = await h.call("browser_screenshot", { tabId });
  check("screenshots report devicePixelRatio and scale", shot.ok && shot.data.scale > 0 && shot.data.devicePixelRatio > 0, shot.data);
} finally {
  await h.close();
}
finish();
