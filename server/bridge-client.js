import crypto from "node:crypto";
import net from "node:net";
import { bridgeSocketPath } from "./bridge-path.js";
import { encodeJsonLine, JsonLineDecoder } from "./native-protocol.js";

// Shared by the MCP server and the CLI, and deliberately dependency-free so the
// CLI (and `latch doctor`) still work when node_modules is missing.

export const DEFAULT_BRIDGE_TIMEOUT_MS = 30_000;
// Headroom over a command's own timeoutMs, so the extension reports its own,
// more useful timeout (for example WAIT_TIMEOUT) before the bridge gives up.
export const BRIDGE_TIMEOUT_HEADROOM_MS = 5_000;

const METHOD_TIMEOUTS_MS = {
  browser_screenshot: 45_000,
};

/**
 * How long the bridge waits for one command. A command that carries its own
 * timeoutMs (wait_for, navigate, open, new_tab, ...) gets that plus headroom,
 * so a 60 s or 180 s wait is never cut off by a fixed 30 s bridge limit.
 */
export const BATCH_BRIDGE_TIMEOUT_CAP_MS = 600_000;

export function bridgeTimeoutFor(method, params = {}) {
  if (method === "browser_batch") {
    // An explicit timeoutMs bounds the whole batch. Otherwise each step gets
    // what it would get on its own, so a batch never times out sooner than
    // the same calls made one by one.
    const explicit = Number(params?.timeoutMs);
    if (Number.isFinite(explicit) && explicit > 0) return explicit + BRIDGE_TIMEOUT_HEADROOM_MS;
    const steps = Array.isArray(params?.steps) ? params.steps : [];
    const total = steps.reduce((sum, step) => sum + bridgeTimeoutFor(step?.tool, step?.params ?? {}), 0);
    return Math.min(BATCH_BRIDGE_TIMEOUT_CAP_MS, Math.max(DEFAULT_BRIDGE_TIMEOUT_MS, total));
  }
  const base = METHOD_TIMEOUTS_MS[method] ?? DEFAULT_BRIDGE_TIMEOUT_MS;
  const requested = Number(params?.timeoutMs);
  if (Number.isFinite(requested) && requested > 0) {
    return Math.max(base, requested + BRIDGE_TIMEOUT_HEADROOM_MS);
  }
  return base;
}

export function isBridgeUnavailable(error) {
  return error?.code === "ENOENT" || error?.code === "ECONNREFUSED";
}

export function callBridge(method, params = {}, { timeoutMs = bridgeTimeoutFor(method, params), socketPath = bridgeSocketPath() } = {}) {
  return new Promise((resolve, reject) => {
    const id = crypto.randomUUID();
    const socket = net.createConnection(socketPath);
    const decoder = new JsonLineDecoder();
    let settled = false;

    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      callback(value);
    };

    const timer = setTimeout(() => {
      const error = new Error(`Browser command timed out after ${timeoutMs}ms`);
      error.code = "BRIDGE_TIMEOUT";
      finish(reject, error);
    }, timeoutMs);

    socket.once("connect", () => socket.write(encodeJsonLine({ id, method, params })));
    socket.on("data", (chunk) => {
      try {
        for (const response of decoder.push(chunk)) {
          if (response.id !== id) continue;
          if (response.error) {
            const error = new Error(response.error.message ?? "Browser command failed");
            error.code = response.error.code;
            error.details = response.error.details;
            finish(reject, error);
          } else {
            finish(resolve, response.result);
          }
        }
      } catch (error) {
        finish(reject, error);
      }
    });
    socket.once("error", (error) => finish(reject, error));
    socket.once("end", () => {
      if (!settled) finish(reject, new Error("Browser bridge closed without a response"));
    });
  });
}
