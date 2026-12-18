// Phase 4: compact snapshots, diffs, modal scope, iframes, stale refs, richer
// waits, smaller screenshots, and action effects.
import { check, finish, startHarness } from "./harness.js";

const h = await startHarness();
const evalValue = async (expression) => {
  const result = (await h.call("browser_evaluate", { expression })).data;
  if (result.error) throw new Error(`evaluate failed: ${result.error}`);
  return result.value;
};
const refOf = (snapshot, pattern) => snapshot.elements.find((line) => pattern.test(line))?.split(" ")[0];
try {
  const open = await h.call("browser_open", { url: `${h.baseUrl}/fixtures/playground.html?job=2` });
  const tabId = open.data.tabId;

  const snap = await h.call("browser_snapshot");
  const size = JSON.stringify(snap.data).length;
  check(`compact snapshot is one line per element (${size} bytes)`, snap.ok && typeof snap.data.elements[0] === "string" && snap.data.elements.some((line) => /button "UPLOAD CHARACTER"/.test(line)), snap.data.elements?.slice(0, 5));
  check("no positions unless asked", !snap.data.elements.some((line) => line.includes("@")), snap.data.elements.slice(0, 3));
  check("canvases are listed with bounds", snap.data.surfaces?.some((s) => s.tag === "canvas" && s.bounds.width === 302), snap.data.surfaces);
  const again = await h.call("browser_snapshot");
  check("refs are stable across snapshots", refOf(again.data, /UPLOAD CHARACTER/) === refOf(snap.data, /UPLOAD CHARACTER/), [refOf(again.data, /UPLOAD CHARACTER/), refOf(snap.data, /UPLOAD CHARACTER/)]);
  await h.call("browser_scroll", { selector: "#frame" });
  const lower = await h.call("browser_snapshot");
  check("iframes are listed as surfaces", lower.data.surfaces?.some((s) => s.tag === "iframe" && !s.crossOrigin), lower.data.surfaces);
  check("same-origin iframe elements are marked", lower.data.elements.some((line) => /Frame button.*\[in iframe\]/.test(line)), lower.data.elements.filter((l) => l.includes("iframe")));
  const frameRef = refOf(lower.data, /Frame button/);


  // Modal: effect on open, automatic scope, effect on close.
  const openModal = await h.call("browser_click", { ref: refOf(snap.data, /Open modal/) });
  check("a click reports the modal it opened", openModal.ok && openModal.data.effect?.modalOpened === "Rigging", openModal.data.effect);
  const modalSnap = await h.call("browser_snapshot");
  check("snapshot scopes to the open modal", modalSnap.data.scopedTo?.reason === "modal" && modalSnap.data.elements.length === 1 && /button "Done"/.test(modalSnap.data.elements[0]), { scopedTo: modalSnap.data.scopedTo, elements: modalSnap.data.elements });
  const closeModal = await h.call("browser_click", { selector: "#modal-done" });
  check("a click reports the modal it closed", closeModal.data.effect?.modalClosed === "Rigging", closeModal.data.effect);

  // Diff: the baseline is taken with the field already on screen.
  await h.call("browser_type", { selector: "#name-input", text: "Bo" });
  await h.call("browser_snapshot");
  await h.call("browser_type", { selector: "#name-input", text: "Ana" });
  const diff = await h.call("browser_snapshot", { diff: true });
  check("diff returns only what changed", diff.ok && diff.data.diff?.changed.length === 1 && /value="Ana"/.test(diff.data.diff.changed[0]) && !diff.data.elements, diff.data.diff);

  // Query.
  const query = await h.call("browser_snapshot", { query: "download" });
  check("query filters elements and text", query.data.elements.length === 1 && /Download sample/.test(query.data.elements[0]) && !/Canvas/.test(query.data.text), { elements: query.data.elements, text: query.data.text });

  // Effects and waits on a slow job.
  const start = await h.call("browser_click", { selector: "#start-job" });
  check("a click reports the text it changed", /PLEASE WAIT/.test(start.data.effect?.text ?? ""), start.data.effect);
  const gone = await h.call("browser_wait_for", { text: "PLEASE WAIT...", gone: true, timeoutMs: 10_000 });
  check("wait_for gone: true waits for the spinner text to disappear", gone.ok && gone.data.found, gone.data);
  const timeout = await h.call("browser_wait_for", { text: "never appears", timeoutMs: 600 });
  check("a timed-out wait says what is on screen", !timeout.ok && timeout.data.code === "WAIT_TIMEOUT" && /Latch playground/.test(timeout.data.screen?.title ?? ""), timeout.data);
  await evalValue("location.hash = 'rigged'");
  const url = await h.call("browser_wait_for", { urlMatches: "#rigged$", networkIdle: { idleMs: 300 } });
  check("urlMatches and networkIdle combine", url.ok && url.data.url.endsWith("#rigged"), url.data);

  // Iframe click by ref.
  const frameClick = await h.call("browser_click", { ref: frameRef });
  const frameText = await evalValue("document.querySelector('#frame').contentDocument.querySelector('#frame-button').textContent");
  check("refs inside a same-origin iframe can be clicked", frameClick.ok && frameText === "Frame clicked", { frameClick: frameClick.data, frameText });

  // Refs survive a re-render that keeps the element's identity...
  await h.call("browser_scroll", { selector: "#start-job" });
  const jobRef = refOf((await h.call("browser_snapshot", { query: "start job" })).data, /Start job/);
  await evalValue("{ const b = document.querySelector('#start-job'); b.replaceWith(b.cloneNode(true)); } 1");
  const survived = await h.call("browser_click", { ref: jobRef });
  check("a ref survives a re-render of the same element", survived.ok && survived.data.hit?.id === "start-job", survived.data);
  // ...and go stale when the element is replaced by a fresh one.
  await evalValue("{ const b = document.querySelector('#start-job'); const n = document.createElement('button'); n.type = 'button'; n.id = 'start-job'; n.textContent = 'Start job'; b.replaceWith(n); } 1");
  const stale = await h.call("browser_click", { ref: jobRef });
  check("a replaced element's ref fails with STALE_REF and a suggestion", !stale.ok && stale.data.code === "STALE_REF" && stale.data.suggestion?.name === "Start job", stale.data);
  const retry = await h.call("browser_click", { ref: stale.data.suggestion?.ref });
  check("the suggested ref works", retry.ok && retry.data.hit?.id === "start-job", retry.data);
  // A ref whose element now means something else.
  const uploadRef = refOf(snap.data, /UPLOAD CHARACTER/);
  await evalValue("document.querySelector('#upload-button').textContent = 'Delete everything'; 1");
  const repurposed = await h.call("browser_click", { ref: uploadRef });
  check("a ref whose element changed meaning is refused", !repurposed.ok && repurposed.data.code === "STALE_REF", repurposed.data);

  // Screenshots.
  const shot = await h.call("browser_screenshot");
  check("screenshots default to JPEG within 1280 px", shot.ok && shot.image?.mimeType === "image/jpeg" && shot.data.width <= 1280, { ...shot.data, image: shot.image?.mimeType });
  const element = await h.call("browser_screenshot", { selector: "#canvas", format: "png" });
  check("an element screenshot is just that element", element.ok && element.data.width === Math.round(302 * element.data.scale) && element.data.origin, element.data);
  const big = await h.call("browser_screenshot", { maxWidth: 400 });
  check("maxWidth downscales and reports the scale", big.ok && big.data.width <= 400 && big.data.scale < 1, big.data);
} finally {
  await h.close();
}
finish();
