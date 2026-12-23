#!/usr/bin/env node

import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import process from "node:process";
import {
  bridgeDirectory,
  bridgeSocketPath,
  bridgesDirectory,
  browserSocketPath,
  detectLaunchingBrowser,
  legacyOwnerPath,
  NATIVE_HOST_NAME,
} from "./bridge-path.js";
import {
  encodeJsonLine,
  encodeNativeMessage,
  JsonLineDecoder,
  NativeMessageDecoder,
} from "./native-protocol.js";

const legacySocketPath = bridgeSocketPath();
const browserName = detectLaunchingBrowser();
// Listening sockets, filled in at startup; shutdown() may run before that.
const servers = [];
const pending = new Map();
const nativeDecoder = new NativeMessageDecoder();
let shuttingDown = false;

function log(message) {
  process.stderr.write(`[latch-host] ${message}\n`);
}

function writeNative(message) {
  process.stdout.write(encodeNativeMessage(message));
}

function replyToClient(client, message) {
  if (!client.destroyed) {
    client.write(encodeJsonLine(message));
  }
}

function queueBrowserRequest(request, respond, source = "local") {
  if (!request || typeof request.id !== "string" || typeof request.method !== "string") {
    respond({
      id: request?.id ?? null,
      error: { code: "INVALID_REQUEST", message: "Expected string id and method" },
    });
    return null;
  }
  const bridgeId = `${source}:${crypto.randomUUID()}:${request.id}`;
  pending.set(bridgeId, { clientRequestId: request.id, respond });
  writeNative({
    type: "bridge_request",
    id: bridgeId,
    method: request.method,
    params: request.params ?? {},
  });
  return bridgeId;
}

function handleNativeMessage(message) {
  if (message?.type !== "bridge_response" || typeof message.id !== "string") {
    return;
  }

  const request = pending.get(message.id);
  if (!request) {
    return;
  }
  pending.delete(message.id);
  request.respond({
    id: request.clientRequestId,
    ...(message.error ? { error: message.error } : { result: message.result }),
  });
}

process.stdin.on("data", (chunk) => {
  try {
    for (const message of nativeDecoder.push(chunk)) {
      handleNativeMessage(message);
    }
  } catch (error) {
    log(`Invalid native message: ${error.message}`);
  }
});

process.stdin.on("end", () => shutdown(0));
process.stdin.on("error", (error) => {
  log(`Native input failed: ${error.message}`);
  shutdown(1);
});

function handleClient(client) {
  const decoder = new JsonLineDecoder();
  const connectionId = crypto.randomUUID();
  const requestIds = new Set();

  client.on("data", (chunk) => {
    try {
      for (const request of decoder.push(chunk)) {
        const bridgeId = queueBrowserRequest(
          request,
          (response) => replyToClient(client, response),
          `local:${connectionId}`,
        );
        if (bridgeId) requestIds.add(bridgeId);
      }
    } catch (error) {
      replyToClient(client, {
        id: null,
        error: { code: "INVALID_JSON", message: error.message },
      });
    }
  });

  const releaseRequests = () => {
    for (const requestId of requestIds) {
      pending.delete(requestId);
    }
  };
  client.on("close", releaseRequests);
  client.on("error", releaseRequests);
}

async function socketIsActive(candidatePath) {
  return new Promise((resolve) => {
    const probe = net.createConnection(candidatePath);
    const timer = setTimeout(() => {
      probe.destroy();
      resolve(false);
    }, 250);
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

/** Removes a socket file left behind by a host that died; false if one is live. */
async function claimable(candidatePath) {
  if (!fs.existsSync(candidatePath)) return true;
  if (await socketIsActive(candidatePath)) return false;
  fs.unlinkSync(candidatePath);
  return true;
}

function listen(server, candidatePath) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(candidatePath, () => {
      server.off("error", reject);
      fs.chmodSync(candidatePath, 0o600);
      resolve();
    });
  });
}

for (const directory of [bridgeDirectory(), bridgesDirectory()]) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  fs.chmodSync(directory, 0o700);
}

// Every browser gets its own socket, named after it, so agents can choose
// between Brave and Chrome. A second profile of the same browser becomes
// "chrome-2", and so on.
let bridgeName = browserName;
let socketPath = browserSocketPath(bridgeName);
for (let index = 2; !(await claimable(socketPath)); index++) {
  if (index > 20) {
    log(`No free bridge socket for ${browserName}`);
    process.exit(1);
  }
  bridgeName = `${browserName}-${index}`;
  socketPath = browserSocketPath(bridgeName);
}

const server = net.createServer(handleClient);
servers.push({ server, path: socketPath });
try {
  await listen(server, socketPath);
} catch (error) {
  log(`Socket server failed: ${error.message}`);
  process.exit(1);
}
server.on("error", (error) => {
  log(`Socket server failed: ${error.message}`);
  shutdown(1);
});

// The first browser up also answers on the legacy socket, for older clients.
if (await claimable(legacySocketPath)) {
  const legacy = net.createServer(handleClient);
  try {
    await listen(legacy, legacySocketPath);
    servers.push({ server: legacy, path: legacySocketPath });
    fs.writeFileSync(legacyOwnerPath(), bridgeName, { mode: 0o600 });
    servers.push({ server: null, path: legacyOwnerPath() });
    legacy.on("error", (error) => log(`Legacy socket failed: ${error.message}`));
  } catch (error) {
    log(`Legacy socket not claimed: ${error.message}`);
  }
}

log(`Bridge for ${bridgeName} listening at ${socketPath}`);
writeNative({
  type: "host_ready",
  host: NATIVE_HOST_NAME,
  protocolVersion: 1,
  browser: bridgeName,
});

function shutdown(exitCode) {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  for (const request of pending.values()) {
    request.respond({
      id: request.clientRequestId,
      error: { code: "HOST_SHUTDOWN", message: "Browser bridge stopped" },
    });
  }
  pending.clear();
  let open = servers.length;
  if (open === 0) process.exit(exitCode);
  for (const entry of servers) {
    const close = entry.server ? (done) => entry.server.close(done) : (done) => done();
    close(() => {
      try {
        if (fs.existsSync(entry.path)) fs.unlinkSync(entry.path);
      } catch {
        // Already gone.
      }
      if (--open === 0) process.exit(exitCode);
    });
  }
  setTimeout(() => process.exit(exitCode), 500).unref();
}

process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));
