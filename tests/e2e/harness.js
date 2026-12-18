// End-to-end harness: a throwaway Chromium profile with the unpacked extension,
// the real native host, the real MCP server, and the fixture page. Nothing is
// written to your own Chrome config: the native-host manifest goes into the
// temporary profile, and LATCH_HOME points at a temporary bridge directory.
//
// Needs Playwright (not a dependency of Latch). Run a scenario with
//   node tests/e2e/phase1.js
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

export const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

export async function startHarness({ headless = true } = {}) {
  const require = createRequire(import.meta.url);
  let chromium;
  try {
    ({ chromium } = require("playwright"));
  } catch {
    throw new Error("The e2e harness needs Playwright: npm i -g playwright (or use your real Chrome with npm run fixtures).");
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "latch-e2e-"));
  const latchHome = path.join(root, "latch-home");
  const profile = path.join(root, "profile");
  process.env.LATCH_HOME = latchHome;

  // Import after LATCH_HOME is set, so every path lands in the temp directory.
  const installer = await import("../../scripts/install-native-host.js");
  fs.mkdirSync(latchHome, { recursive: true, mode: 0o700 });
  const hostPath = installer.installNativeHostRuntime();
  const launcher = installer.nativeHostLauncherPath();
  fs.writeFileSync(launcher, installer.createLauncher(process.execPath, hostPath), { mode: 0o700 });
  fs.mkdirSync(path.join(profile, "NativeMessagingHosts"), { recursive: true });
  fs.writeFileSync(
    path.join(profile, "NativeMessagingHosts", "com.local.latch.json"),
    JSON.stringify(installer.createHostManifest(installer.extensionIdFromManifest(), launcher)),
  );

  const { createFixtureServer } = await import("../../scripts/serve-fixtures.js");
  const fixtureServer = createFixtureServer();
  await new Promise((resolve) => fixtureServer.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${fixtureServer.address().port}`;

  const extensionDir = path.join(projectRoot, "extension");
  const context = await chromium.launchPersistentContext(profile, {
    headless,
    channel: "chromium",
    args: [`--disable-extensions-except=${extensionDir}`, `--load-extension=${extensionDir}`],
  });
  // Playwright auto-dismisses JavaScript dialogs on pages nobody listens to;
  // a no-op listener leaves them open for Latch to see and answer.
  const keepDialogs = (page) => page.on("dialog", () => {});
  context.pages().forEach(keepDialogs);
  context.on("page", keepDialogs);
  // Playwright also routes downloads to itself; hand them back to Chrome's own
  // download manager, which is what chrome.downloads watches.
  const downloadsDir = path.join(root, "downloads");
  fs.mkdirSync(downloadsDir);
  const browserSession = await context.browser()?.newBrowserCDPSession();
  await browserSession?.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: downloadsDir, eventsEnabled: false });

  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(projectRoot, "server", "mcp-server.js")],
    cwd: projectRoot,
    env: { ...process.env, LATCH_HOME: latchHome, LATCH_AGENT: "E2E Agent" },
    stderr: "inherit",
  });
  const client = new Client({ name: "latch-e2e", version: "1.0.0" });
  await client.connect(transport);

  /** Call a tool; returns { ok, data } with the JSON body parsed. */
  async function call(name, args = {}, options) {
    const result = await client.callTool({ name, arguments: args }, undefined, options);
    const text = result.content?.find((item) => item.type === "text")?.text ?? "{}";
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
    const image = result.content?.find((item) => item.type === "image");
    return { ok: !result.isError, data, image };
  }

  // Wait until the extension has started the native host and the socket answers.
  const deadline = Date.now() + 15_000;
  for (;;) {
    const status = await call("browser_status");
    if (status.data?.connected) break;
    if (Date.now() > deadline) throw new Error(`Bridge never connected: ${JSON.stringify(status.data)}`);
    await new Promise((resolve) => setTimeout(resolve, 300));
  }

  async function close() {
    await client.close().catch(() => {});
    await context.close().catch(() => {});
    fixtureServer.close();
    fs.rmSync(root, { recursive: true, force: true });
  }

  return { call, client, context, baseUrl, root, latchHome, close };
}

let failures = 0;
export function check(label, condition, detail) {
  if (condition) {
    process.stdout.write(`  ok   ${label}\n`);
  } else {
    failures += 1;
    process.stdout.write(`  FAIL ${label}${detail === undefined ? "" : `\n       ${JSON.stringify(detail).slice(0, 600)}`}\n`);
  }
}
export function finish() {
  process.stdout.write(failures ? `\n${failures} check(s) failed\n` : "\nAll checks passed\n");
  process.exitCode = failures ? 1 : 0;
}
