import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { bridgeSocketPath, bridgesDirectory, legacyOwnerPath, normalizeBrowserName } from "./bridge-path.js";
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

function socketAnswers(socketPath, timeoutMs = 400) {
  return new Promise((resolve) => {
    const probe = net.createConnection(socketPath);
    const timer = setTimeout(() => {
      probe.destroy();
      resolve(false);
    }, timeoutMs);
    probe.once("connect", () => {
      clearTimeout(timer);
      probe.destroy();
      resolve(true);
    });
    probe.once("error", () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
}

/**
 * Browsers with a live bridge, oldest first: [{ name, socketPath }]. The
 * oldest is the default, which matches the old one-bridge behaviour where the
 * first browser to start won. A bridge from before per-browser sockets shows
 * up as "default".
 */
export async function listBridges() {
  let files = [];
  try {
    files = fs.readdirSync(bridgesDirectory()).filter((file) => file.endsWith(".sock"));
  } catch {
    // No bridges directory yet.
  }
  const candidates = files.map((file) => {
    const socketPath = path.join(bridgesDirectory(), file);
    let since = 0;
    try {
      since = fs.statSync(socketPath).mtimeMs;
    } catch {
      // Removed meanwhile.
    }
    return { name: file.slice(0, -".sock".length), socketPath, since };
  });
  const live = [];
  await Promise.all(
    candidates.map(async (candidate) => {
      if (await socketAnswers(candidate.socketPath)) live.push(candidate);
    }),
  );
  live.sort((a, b) => a.since - b.since || a.name.localeCompare(b.name));
  // The legacy socket is its own browser only when no per-browser bridge
  // claims it: a host from before per-browser sockets, still running.
  let owner = null;
  try {
    owner = fs.readFileSync(legacyOwnerPath(), "utf8").trim();
  } catch {
    // No owner recorded.
  }
  if (!live.some((bridge) => bridge.name === owner) && (await socketAnswers(bridgeSocketPath()))) {
    live.unshift({ name: "default", socketPath: bridgeSocketPath(), since: 0 });
  }
  return live.map(({ name, socketPath }) => ({ name, socketPath }));
}

function bridgeError(code, message, details) {
  const error = new Error(message);
  error.code = code;
  if (details) error.details = details;
  return error;
}

/**
 * Picks the bridge for a call. `browser` is a name such as "brave" or
 * "chrome"; without one, the oldest connected browser is used.
 */
export async function resolveBridge(browser) {
  const bridges = await listBridges();
  const wanted = normalizeBrowserName(browser);
  if (!wanted) {
    if (!bridges.length) throw bridgeError("ENOENT", "No browser bridge is running.");
    return bridges[0];
  }
  const match =
    bridges.find((bridge) => bridge.name === wanted) ??
    // "chrome" also finds "chrome-2" when only a second profile is up.
    bridges.find((bridge) => bridge.name.replace(/-\d+$/, "") === wanted);
  if (match) return match;
  const connected = bridges.map((bridge) => bridge.name);
  throw bridgeError(
    "BROWSER_NOT_CONNECTED",
    `${browser} is not connected to Latch.` +
      (connected.length ? ` Connected: ${connected.join(", ")}.` : " No browser is connected.") +
      ` Open ${browser} with the Latch extension enabled, then retry.`,
    { browser: wanted, connected },
  );
}

export function callBridge(method, params = {}, { timeoutMs = bridgeTimeoutFor(method, params), socketPath, browser } = {}) {
  if (!socketPath) {
    return resolveBridge(browser).then((bridge) =>
      callBridge(method, params, { timeoutMs, socketPath: bridge.socketPath }),
    );
  }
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
