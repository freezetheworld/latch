import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

/**
 * Brave and Chrome each run their own bridge. Calls must reach the browser the
 * agent asked for, fall back to the one that started first, and fail clearly
 * for one that is not running, never silently landing in the other browser.
 */
test("calls are routed to the browser the agent chose", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "latch-bridges-"));
  process.env.LATCH_HOME = home;
  const { browserSocketPath, bridgesDirectory, browserNameFromExecutable } = await import("../server/bridge-path.js");
  const { resolveBridge, listBridges } = await import("../server/bridge-client.js");
  fs.mkdirSync(bridgesDirectory(), { recursive: true });

  const servers = [];
  const listen = (name) =>
    new Promise((resolve) => {
      const server = net.createServer((socket) => socket.end());
      servers.push(server);
      server.listen(browserSocketPath(name), resolve);
    });
  t.after(() => {
    for (const server of servers) server.close();
    fs.rmSync(home, { recursive: true, force: true });
    delete process.env.LATCH_HOME;
  });

  await listen("brave");
  await new Promise((resolve) => setTimeout(resolve, 20));
  await listen("chrome-2");
  // A socket file left by a host that died must not count as connected.
  fs.writeFileSync(browserSocketPath("chromium"), "");

  assert.deepEqual((await listBridges()).map((bridge) => bridge.name), ["brave", "chrome-2"]);
  assert.equal((await resolveBridge()).name, "brave", "the first browser started is the default");
  assert.equal((await resolveBridge("Chrome")).name, "chrome-2", "a second Chrome profile still answers to chrome");
  await assert.rejects(() => resolveBridge("chromium"), (error) => error.code === "BROWSER_NOT_CONNECTED" && /Connected: brave, chrome-2/.test(error.message));

  assert.equal(browserNameFromExecutable("/opt/brave.com/brave/brave"), "brave");
  assert.equal(browserNameFromExecutable("/opt/google/chrome-beta/chrome"), "chrome-beta");
  assert.equal(browserNameFromExecutable("/opt/google/chrome/chrome"), "chrome");
});
