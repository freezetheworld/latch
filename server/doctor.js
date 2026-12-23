import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { bridgeDirectory, bridgeSocketPath, NATIVE_HOST_NAME } from "./bridge-path.js";
import { callBridge, isBridgeUnavailable, listBridges } from "./bridge-client.js";
import {
  extensionIdFromManifest,
  installedNativeHostPath,
  nativeHostLauncherPath,
  nativeHostLogPath,
  nativeHostRuntimeDirectory,
  nativeMessagingDirectory,
  nativeRuntimeFiles,
} from "../scripts/install-native-host.js";

// Everything here is best-effort and dependency-free: it runs from the CLI, from
// `npm run check`, and from the MCP server when the bridge is unreachable, so an
// agent can tell "Chrome is closed" from "extension disabled" from "version
// mismatch" from "native host not registered" without a human digging.

export const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const REQUIRED_PACKAGES = ["@modelcontextprotocol/sdk", "zod"];
const BROWSERS = ["chrome", "chrome-beta", "chromium", "brave"];

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function sha256(file) {
  try {
    return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  } catch {
    return null;
  }
}

export function packageVersion(root = projectRoot) {
  return readJson(path.join(root, "package.json"))?.version ?? null;
}

/** The extension version and build the checkout on disk would load. */
export function repoExtensionInfo(root = projectRoot) {
  return {
    version: readJson(path.join(root, "extension", "manifest.json"))?.version ?? null,
    // The extension hashes its own background.js the same way, so a mismatch
    // means Chrome is still running code from before the last edit.
    build: sha256(path.join(root, "extension", "background.js"))?.slice(0, 12) ?? null,
  };
}

/** Packages the MCP server imports that are not installed. */
export function missingDependencies(root = projectRoot) {
  return REQUIRED_PACKAGES.filter(
    (name) => !fs.existsSync(path.join(root, "node_modules", ...name.split("/"), "package.json")),
  );
}

export function dependencyHint(root = projectRoot) {
  return `Latch: dependencies missing — run "npm ci" in ${root}`;
}

/** Native-messaging manifests for every supported browser, installed or not. */
export function nativeHostManifests({ extensionId, platform = process.platform } = {}) {
  const results = [];
  for (const browser of BROWSERS) {
    let directory;
    try {
      directory = nativeMessagingDirectory({ browser, platform });
    } catch {
      continue;
    }
    const file = path.join(directory, `${NATIVE_HOST_NAME}.json`);
    const manifest = readJson(file);
    const launcher = manifest?.path ?? null;
    results.push({
      browser,
      path: file,
      userDataDir: path.dirname(directory),
      installed: Boolean(manifest),
      allowsExtension: Boolean(manifest?.allowed_origins?.includes(`chrome-extension://${extensionId}/`)),
      launcherExists: Boolean(launcher && fs.existsSync(launcher)),
    });
  }
  return results;
}

/** Whether ~/.latch/runtime holds the same native-host code as this checkout. */
export function nativeRuntimeIsCurrent(root = projectRoot) {
  if (!fs.existsSync(installedNativeHostPath())) return false;
  return nativeRuntimeFiles.every(
    (file) => sha256(path.join(root, "server", file)) === sha256(path.join(nativeHostRuntimeDirectory(), file)),
  );
}

/** Profiles in a browser's user-data dir that have Latch installed. */
export function profilesWithExtension(userDataDir, extensionId) {
  const localState = readJson(path.join(userDataDir, "Local State"));
  const names = localState?.profile?.info_cache ?? {};
  const found = [];
  let entries = [];
  try {
    entries = fs.readdirSync(userDataDir, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !(entry.name === "Default" || entry.name.startsWith("Profile "))) continue;
    for (const prefsFile of ["Secure Preferences", "Preferences"]) {
      const settings = readJson(path.join(userDataDir, entry.name, prefsFile))?.extensions?.settings?.[extensionId];
      if (!settings) continue;
      const disableReasons = Array.isArray(settings.disable_reasons)
        ? settings.disable_reasons.length > 0
        : Boolean(settings.disable_reasons);
      found.push({
        directory: entry.name,
        name: names[entry.name]?.name ?? entry.name,
        path: path.join(userDataDir, entry.name),
        enabled: settings.state === 0 ? false : !disableReasons,
      });
      break;
    }
  }
  return found;
}

/** Whether a Chrome-family browser process is running, or null when unknown. */
export function browserIsRunning(platform = process.platform) {
  if (platform === "win32") return null;
  const result = spawnSync("ps", ["-A", "-o", "comm="], { encoding: "utf8" });
  if (result.status !== 0) return null;
  return result.stdout
    .split("\n")
    .some((line) => /(^|\/)(chrome|chromium|chromium-browser|google-chrome|Google Chrome|brave|brave-browser|Brave Browser)( Beta)?$/i.test(line.trim()));
}

function lastHostLaunch() {
  try {
    const lines = fs.readFileSync(nativeHostLogPath(), "utf8").trim().split("\n");
    const launch = [...lines].reverse().find((line) => line.includes("native host invoked"));
    const errors = lines.filter((line) => line.startsWith("[latch-host]")).slice(-3);
    return { lastLaunchAt: launch?.split(" ")[0] ?? null, recentErrors: errors };
  } catch {
    return { lastLaunchAt: null, recentErrors: [] };
  }
}

/**
 * The full local diagnosis. `status` is what browser_status returned when the
 * bridge answered; pass `probeBridge: false` to skip contacting it.
 */
export async function diagnose({ root = projectRoot, probeBridge = true, status } = {}) {
  let extensionId = null;
  try {
    extensionId = extensionIdFromManifest(path.join(root, "extension", "manifest.json"));
  } catch {
    // A repackaged extension without a key; the manifest checks below degrade.
  }
  const socketPath = bridgeSocketPath();
  const manifests = nativeHostManifests({ extensionId });
  const registered = manifests.filter((entry) => entry.installed && entry.allowsExtension && entry.launcherExists);
  const profiles = manifests.flatMap((entry) =>
    profilesWithExtension(entry.userDataDir, extensionId).map((profile) => ({ browser: entry.browser, ...profile })),
  );
  const repo = repoExtensionInfo(root);

  let bridge = { reachable: false };
  if (status) {
    bridge = { reachable: true, status };
  } else if (probeBridge) {
    try {
      bridge = { reachable: true, status: await callBridge("browser_status", { agent: "Latch Doctor" }, { timeoutMs: 3_000 }) };
    } catch (error) {
      bridge = { reachable: false, error: isBridgeUnavailable(error) ? "no bridge socket" : error.message };
    }
  }
  const loaded = bridge.status?.extension ?? null;

  const report = {
    version: packageVersion(root),
    extensionId,
    socketPath,
    socketExists: process.platform === "win32" ? null : fs.existsSync(socketPath),
    bridgeDirectory: bridgeDirectory(),
    // Every browser with a live bridge, the default (first started) first.
    browsers: (await listBridges().catch(() => [])).map((bridge) => bridge.name),
    nativeHost: {
      manifests: manifests.filter((entry) => entry.installed).map(({ browser, path: file, allowsExtension, launcherExists }) => ({
        browser,
        path: file,
        allowsExtension,
        launcherExists,
      })),
      launcher: nativeHostLauncherPath(),
      runtimeCurrent: nativeRuntimeIsCurrent(root),
      ...lastHostLaunch(),
    },
    chromeRunning: browserIsRunning(),
    profiles,
    extension: {
      expectedVersion: repo.version,
      expectedBuild: repo.build,
      loadedVersion: loaded?.version ?? null,
      loadedBuild: loaded?.build ?? null,
    },
    dependenciesMissing: missingDependencies(root),
    problems: [],
  };

  const problem = (code, message, fix) => report.problems.push({ code, message, fix });

  if (report.dependenciesMissing.length) {
    problem("DEPENDENCIES_MISSING", `Missing ${report.dependenciesMissing.join(", ")}.`, `Run "npm ci" in ${root}.`);
  }
  // A bridge that answers proves the host is registered, wherever Chrome found
  // its manifest (a custom --user-data-dir keeps it inside the profile).
  if (!registered.length && !bridge.reachable) {
    problem(
      "NATIVE_HOST_NOT_REGISTERED",
      manifests.some((entry) => entry.installed)
        ? "A native-host manifest exists but does not point at this extension or its launcher is missing."
        : "The native-messaging host is not registered with any Chrome-family browser.",
      "Run \"npm run install-host\" (add --browser chromium, chrome-beta or brave if needed), then restart Chrome.",
    );
  } else if (registered.length && !report.nativeHost.runtimeCurrent) {
    problem(
      "NATIVE_HOST_STALE",
      "The staged native host in ~/.latch/runtime is missing or differs from this checkout.",
      "Run \"npm run install-host\", then reload the extension.",
    );
  }

  if (bridge.reachable) {
    if (!loaded?.version) {
      problem("EXTENSION_OUTDATED", "The loaded extension predates version reporting.", "Reload Latch in chrome://extensions.");
    } else if (loaded.version !== repo.version || (repo.build && loaded.build !== repo.build)) {
      problem(
        "EXTENSION_OUTDATED",
        `Chrome is running extension ${loaded.version} (build ${loaded.build}); this checkout is ${repo.version} (build ${repo.build}).`,
        "Reload Latch in chrome://extensions.",
      );
    }
  } else if (report.chromeRunning === false) {
    problem("CHROME_NOT_RUNNING", "Chrome is not running.", "Open Chrome.");
  } else if (extensionId && manifests.some((entry) => fs.existsSync(entry.userDataDir)) && profiles.length === 0) {
    problem(
      "EXTENSION_NOT_INSTALLED",
      "No Chrome profile has the Latch extension installed.",
      `Load ${path.join(root, "extension")} with "Load unpacked" in chrome://extensions.`,
    );
  } else if (profiles.length && profiles.every((profile) => !profile.enabled)) {
    problem("EXTENSION_DISABLED", "The Latch extension is installed but disabled.", "Enable Latch in chrome://extensions.");
  } else if (registered.length) {
    problem(
      "BRIDGE_NOT_RUNNING",
      "Chrome is running but the extension has not started the native host.",
      "Click the Latch toolbar icon and press Retry, or reload Latch in chrome://extensions. If that fails, restart Chrome.",
    );
  }

  report.ok = report.problems.length === 0;
  return report;
}

/** One line per problem, for error messages and the CLI. */
export function summarizeProblems(report) {
  if (report.ok) return "Latch is healthy.";
  return report.problems.map((entry) => `${entry.code}: ${entry.message} Fix: ${entry.fix}`).join("\n");
}
