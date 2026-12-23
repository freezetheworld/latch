import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

export const NATIVE_HOST_NAME = "com.local.latch";
export const BRIDGE_DIRECTORY_NAME = ".latch";

/** Set LATCH_HOME to relocate the socket and launcher (mainly for tests). */
export function bridgeDirectory() {
  const override = process.env.LATCH_HOME;
  return override ? path.resolve(override) : path.join(os.homedir(), BRIDGE_DIRECTORY_NAME);
}

/**
 * The legacy single socket. The first browser to start still claims it, so an
 * older MCP server or CLI keeps working; new clients use bridgesDirectory().
 */
export function bridgeSocketPath() {
  return path.join(bridgeDirectory(), "bridge.sock");
}

/** Names the bridge that also serves the legacy socket (absent: an old host does). */
export function legacyOwnerPath() {
  return path.join(bridgeDirectory(), "bridge.sock.owner");
}

/** One socket per connected browser: bridges/<browser>.sock. */
export function bridgesDirectory() {
  return path.join(bridgeDirectory(), "bridges");
}

export function browserSocketPath(name) {
  return path.join(bridgesDirectory(), `${name}.sock`);
}

/** A browser name as agents type it: "Brave" -> "brave", "chrome beta" -> "chrome-beta". */
export function normalizeBrowserName(name) {
  return String(name ?? "")
    .trim()
    .toLowerCase()
    .replace(/^google[\s-]+/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

// Executable path or name -> browser name. Order matters: "chrome-beta" before "chrome".
const BROWSER_PATTERNS = [
  [/brave/i, "brave"],
  [/msedge|microsoft[\s-]?edge/i, "edge"],
  [/vivaldi/i, "vivaldi"],
  [/opera/i, "opera"],
  [/chromium/i, "chromium"],
  [/chrome[\s-]?beta|google-chrome-beta/i, "chrome-beta"],
  [/chrome[\s-]?canary/i, "chrome-canary"],
  [/chrome[\s-]?dev|google-chrome-unstable/i, "chrome-dev"],
  [/chrome/i, "chrome"],
];

export function browserNameFromExecutable(executable) {
  const text = String(executable ?? "");
  for (const [pattern, name] of BROWSER_PATTERNS) if (pattern.test(text)) return name;
  return null;
}

function processInfo(pid, platform) {
  if (platform === "linux") {
    let executable = null;
    try {
      executable = fs.readlinkSync(`/proc/${pid}/exe`);
    } catch {
      // Not readable: fall back to the command line below.
    }
    let parent = null;
    try {
      parent = Number(/^PPid:\s+(\d+)/m.exec(fs.readFileSync(`/proc/${pid}/status`, "utf8"))?.[1]) || null;
      executable ??= fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0")[0];
    } catch {
      // Process gone.
    }
    return { executable, parent };
  }
  const [ppid, ...command] = execFileSync("ps", ["-o", "ppid=,comm=", "-p", String(pid)], { encoding: "utf8" })
    .trim()
    .split(/\s+/);
  return { executable: command.join(" "), parent: Number(ppid) || null };
}

/**
 * Which browser launched this native host, from its ancestor processes.
 * LATCH_BROWSER_NAME overrides (tests, unusual installs).
 */
export function detectLaunchingBrowser({ pid = process.ppid, platform = process.platform } = {}) {
  const override = normalizeBrowserName(process.env.LATCH_BROWSER_NAME);
  if (override) return override;
  let current = pid;
  for (let depth = 0; depth < 5 && current && current > 1; depth++) {
    let info;
    try {
      info = processInfo(current, platform);
    } catch {
      break;
    }
    const name = browserNameFromExecutable(info.executable);
    if (name) return name;
    current = info.parent;
  }
  return "browser";
}
