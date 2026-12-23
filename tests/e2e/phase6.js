// Phase 6: the on-page cursor survives strict CSP and CSS zoom with its tip on
// the input point, screenshots leave the overlay out, and pointer tools take
// screenshot pixels directly.
import { check, finish, startHarness } from "./harness.js";

const h = await startHarness();
const evalValue = async (expression) => {
  const result = (await h.call("browser_evaluate", { expression })).data;
  if (result.error) throw new Error(`evaluate failed: ${result.error}`);
  return result.value;
};
const cursorBox = () =>
  evalValue(`(() => {
    const host = document.getElementById("__latch_cursor__");
    const box = host?.shadowRoot?.getElementById("pointer")?.getBoundingClientRect();
    return box ? { left: box.left, top: box.top, width: box.width, height: box.height, visibility: host.style.getPropertyValue("visibility") } : null;
  })()`);
const centerOf = (selector) =>
  evalValue(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);

try {
  await h.call("browser_open", { url: `${h.baseUrl}/fixtures/playground.html?csp=strict` });

  // Strict CSP and a zoomed <html>: the arrow keeps its size and its tip sits on the click.
  await evalValue(`document.documentElement.style.zoom = "1.5"; true`);
  const click = await h.call("browser_click", { selector: "#start-job" });
  check("click under CSP and zoom hits its target", click.ok && click.data.hit?.id === "start-job", click.data);
  const box = await cursorBox();
  check("the arrow keeps its 24x28 size", box && Math.round(box.width) === 24 && Math.round(box.height) === 28, box);
  const tip = box && { x: box.left + 2.2, y: box.top + 1.5 };
  check(
    "the arrow tip sits on the dispatched point",
    tip && Math.abs(tip.x - click.data.point.x) < 1 && Math.abs(tip.y - click.data.point.y) < 1,
    { tip, point: click.data.point },
  );
  await evalValue(`document.documentElement.style.zoom = ""; true`);

  // Screenshot pixels: downscaled image, then a scroll between capture and click.
  await h.call("browser_scroll", { selector: "#name-input" });
  const shot = await h.call("browser_screenshot", { maxWidth: 600 });
  check("screenshot restores the overlay afterwards", (await cursorBox())?.visibility === "visible", await cursorBox());
  const target = await centerOf("#name-input");
  const image = { x: Math.round(target.x * shot.data.scale), y: Math.round(target.y * shot.data.scale) };
  const fromShot = await h.call("browser_click", { ...image, fromScreenshot: true });
  check("fromScreenshot maps image pixels onto the element", fromShot.ok && fromShot.data.hit?.id === "name-input", { image, scale: shot.data.scale, result: fromShot.data });

  await evalValue(`scrollBy(0, 40); true`);
  const afterScroll = await h.call("browser_click", { ...image, fromScreenshot: true });
  check("fromScreenshot follows a scroll since the capture", afterScroll.ok && afterScroll.data.hit?.id === "name-input", afterScroll.data);

  await h.call("browser_navigate", { url: `${h.baseUrl}/fixtures/frame.html` });
  const stale = await h.call("browser_click", { ...image, fromScreenshot: true });
  check("fromScreenshot refuses a screenshot from before a navigation", !stale.ok && stale.data.code === "STALE_SCREENSHOT", stale.data);
} catch (error) {
  check(`scenario crashed: ${error.message}`, false);
} finally {
  await h.close();
  finish();
}
