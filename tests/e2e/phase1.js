// Phase 1: timeouts, start-up diagnosis, status/doctor, compact errors.
import { check, finish, startHarness } from "./harness.js";

const h = await startHarness();
try {
  const status = await h.call("browser_status");
  check("status reports matching extension version and build", status.data.ok === true && status.data.extension?.build === status.data.server?.extensionBuild, status.data);
  check("status reports the socket path", typeof status.data.socketPath === "string", status.data.socketPath);

  const open = await h.call("browser_open", { url: `${h.baseUrl}/fixtures/playground.html?job=35` });
  check("opens the playground", open.ok, open.data);

  // A wait longer than the old fixed 30 s bridge limit.
  await h.call("browser_click", { selector: "#start-job" });
  const started = Date.now();
  const waited = await h.call("browser_wait_for", { text: "Job done", timeoutMs: 60_000 }, { timeout: 120_000 });
  check(`a 35 s wait_for succeeds (took ${Math.round((Date.now() - started) / 1000)} s)`, waited.ok && waited.data.found, waited.data);

  const evalError = await h.call("browser_evaluate", { expression: "null.x" });
  check("evaluate errors are one line with a position", !evalError.ok && /^TypeError/.test(evalError.data.error) && evalError.data.line === 1 && !evalError.data.exceptionDetails, evalError.data);
  const verbose = await h.call("browser_evaluate", { expression: "null.x", verbose: true });
  check("verbose: true includes the CDP details", !verbose.ok && verbose.data.exceptionDetails, verbose.data);

  const missing = await h.call("browser_click", { selector: "#does-not-exist" });
  check("helper errors stay short", !missing.ok && missing.data.error === "Element not found: #does-not-exist", missing.data);
} finally {
  await h.close();
}

// With Chrome gone, status still answers and says why.
const down = await (async () => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const transport = new StdioClientTransport({ command: process.execPath, args: ["server/mcp-server.js"], env: { ...process.env } });
  const client = new Client({ name: "e2e-down", version: "1" });
  await client.connect(transport);
  try {
    const result = await client.callTool({ name: "browser_status", arguments: {} });
    return { isError: result.isError, data: JSON.parse(result.content[0].text) };
  } finally {
    await client.close();
  }
})();
check("status without a bridge is not an error and lists problems", !down.isError && down.data.connected === false && down.data.problems.length > 0, down.data);
finish();
