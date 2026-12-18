// Phase 3: sharing a tab with the human. Playwright plays the user, clicking the
// same tab through its own DevTools session.
import { check, finish, startHarness } from "./harness.js";

const h = await startHarness();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
try {
  const open = await h.call("browser_open", { url: `${h.baseUrl}/fixtures/playground.html?job=2` });
  const tabId = open.data.tabId;
  const page = h.context.pages().find((candidate) => candidate.url().includes("playground"));

  const quiet = await h.call("browser_click", { selector: "#name-input" });
  check("the agent's own clicks do not count as user activity", quiet.ok && quiet.data.userActiveRecently === false, quiet.data);

  await page.mouse.click(5, 5);
  await sleep(200);
  const status = await h.call("browser_status");
  check("status reports the user's click", status.data.userActivity?.[tabId]?.userActiveRecently === true, status.data.userActivity);

  const started = Date.now();
  const deferred = await h.call("browser_click", { selector: "#name-input" });
  const waited = Date.now() - started;
  check(`polite mode waits for the user to pause (${waited} ms)`, deferred.ok && waited >= 1_500 && deferred.data.userActiveRecently === true, deferred.data);

  // A user who keeps working: the agent gives up with USER_ACTIVE.
  let typing = true;
  const user = (async () => {
    while (typing) {
      await page.mouse.click(5, 5);
      await sleep(300);
    }
  })();
  const refused = await h.call("browser_click", { selector: "#name-input" });
  typing = false;
  await user;
  check("a continuously active user gets USER_ACTIVE", !refused.ok && refused.data.code === "USER_ACTIVE", refused.data);
  const read = await h.call("browser_snapshot", { maxElements: 5 });
  check("reads are never deferred", read.ok, read.data);
  await sleep(2_100);

  // Handoff, finished by the Done button.
  const manual = h.call("browser_handoff", { message: "Drag the markers onto the elbows, then click Done", timeoutMs: 30_000 });
  await sleep(1_500);
  const bannerText = await page.locator("#__latch_handoff__ .text").textContent().catch(() => null);
  check("the handoff banner shows the message", bannerText === "Drag the markers onto the elbows, then click Done", bannerText);
  const blocked = await h.call("browser_click", { selector: "#name-input" });
  check("the agent cannot act in a tab it handed off", !blocked.ok && blocked.data.code === "HANDOFF_IN_PROGRESS", blocked.data);
  await page.locator("#__latch_handoff__ button").click();
  const manualResult = await manual;
  check("Done returns control to the agent", manualResult.ok && manualResult.data.by === "user", manualResult.data);
  const gone = await page.locator("#__latch_handoff__").count();
  check("the banner is removed afterwards", gone === 0, gone);

  // Handoff, finished by a condition.
  const conditional = h.call("browser_handoff", { message: "Start the job", until: "text", text: "Job done", timeoutMs: 30_000 });
  await sleep(1_000);
  await page.locator("#start-job").click();
  const conditionalResult = await conditional;
  check("a handoff ends when its condition holds", conditionalResult.ok && conditionalResult.data.by === "condition", conditionalResult.data);
} finally {
  await h.close();
}
finish();
