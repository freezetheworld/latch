import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { bridgeTimeoutFor, callBridge } from "../server/bridge-client.js";
import { encodeJsonLine, JsonLineDecoder } from "../server/native-protocol.js";

// A 60 s browser_wait_for used to fail with "timed out after 30000ms": the
// bridge used a fixed 30 s limit whatever the command asked for.
test("the bridge waits as long as the command's own timeoutMs, plus headroom", () => {
  assert.equal(bridgeTimeoutFor("browser_wait_for", { timeoutMs: 60_000 }), 65_000);
  assert.equal(bridgeTimeoutFor("browser_wait_for", { timeoutMs: 180_000 }), 185_000);
  assert.equal(bridgeTimeoutFor("browser_navigate", { timeoutMs: 45_000 }), 50_000);
  // Short timeouts never drop below the method's normal limit.
  assert.equal(bridgeTimeoutFor("browser_wait_for", { timeoutMs: 1_000 }), 30_000);
  assert.equal(bridgeTimeoutFor("browser_screenshot", {}), 45_000);
  assert.equal(bridgeTimeoutFor("browser_click", {}), 30_000);
});

test("a batch waits as long as its steps would one by one", () => {
  const steps = [
    { tool: "browser_click", params: { ref: "e1" } },
    { tool: "browser_wait_for", params: { text: "Done", timeoutMs: 120_000 } },
  ];
  assert.equal(bridgeTimeoutFor("browser_batch", { steps }), 30_000 + 125_000);
  assert.equal(bridgeTimeoutFor("browser_batch", { steps, timeoutMs: 20_000 }), 25_000);
  const many = Array.from({ length: 50 }, () => ({ tool: "browser_wait_for", params: { timeoutMs: 180_000 } }));
  assert.equal(bridgeTimeoutFor("browser_batch", { steps: many }), 600_000);
});

test("a command outliving the old 30 s limit still gets its answer", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "latch-bridge-"));
  const socketPath = path.join(dir, "bridge.sock");
  // Answers each request after `delay` ms, like a long wait_for would.
  const server = net.createServer((socket) => {
    const decoder = new JsonLineDecoder();
    socket.on("data", (chunk) => {
      for (const request of decoder.push(chunk)) {
        setTimeout(() => socket.write(encodeJsonLine({ id: request.id, result: { found: true } })), 300);
      }
    });
  });
  await new Promise((resolve) => server.listen(socketPath, resolve));
  t.after(() => {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // The timeout is what bridgeTimeoutFor computes, scaled down for the test:
  // shorter than the reply fails, longer succeeds.
  await assert.rejects(
    callBridge("browser_wait_for", { timeoutMs: 60_000 }, { socketPath, timeoutMs: 100 }),
    (error) => error.code === "BRIDGE_TIMEOUT",
  );
  assert.deepEqual(
    await callBridge("browser_wait_for", { timeoutMs: 60_000 }, { socketPath }),
    { found: true },
  );
});
