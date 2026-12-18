// Phase 5: batches and the session log.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { check, finish, startHarness } from "./harness.js";

const projectRoot = fileURLToPath(new URL("../..", import.meta.url));

// The MCP server inherits this, so every call below is logged.
process.env.LATCH_LOG = "1";
const h = await startHarness();
const evalValue = async (expression) => {
  const result = (await h.call("browser_evaluate", { expression })).data;
  if (result.error) throw new Error(`evaluate failed: ${result.error}`);
  return result.value;
};
try {
  const open = await h.call("browser_open", { url: `${h.baseUrl}/fixtures/playground.html?job=1` });
  const tabId = open.data.tabId;

  const batch = await h.call("browser_batch", {
    steps: [
      { tool: "browser_type", params: { selector: "#name-input", text: "Ada" } },
      { tool: "browser_press_key", params: { key: "End" } },
      { tool: "browser_type", params: { selector: "#name-input", text: " Lovelace", clear: false } },
      { tool: "browser_click", params: { selector: "#start-job" } },
      { tool: "browser_wait_for", params: { text: "Job done", timeoutMs: 10_000 } },
      { tool: "browser_snapshot", params: { query: "job" } },
    ],
  });
  check(
    "a batch runs every step in one call",
    batch.ok && batch.data.ok && batch.data.completed === 6 && batch.data.tabId === tabId,
    batch.data,
  );
  check("the steps really happened", (await evalValue("document.querySelector('#name-input').value")) === "Ada Lovelace");
  check("each step reports its own result", batch.data.steps?.[3]?.result?.hit?.id === "start-job", batch.data.steps?.[3]);

  const stops = await h.call("browser_batch", {
    steps: [
      { tool: "browser_click", params: { selector: "#does-not-exist" } },
      { tool: "browser_click", params: { selector: "#start-job" } },
    ],
  });
  check(
    "a batch stops at the first failure and says which step",
    stops.ok && stops.data.ok === false && stops.data.steps.length === 1 && stops.data.steps[0].code === "ELEMENT_NOT_FOUND" && stops.data.skipped === 1,
    stops.data,
  );

  const carriesOn = await h.call("browser_batch", {
    stopOnError: false,
    steps: [
      { tool: "browser_click", params: { selector: "#does-not-exist" } },
      { tool: "browser_press_key", params: { key: "Escape" } },
    ],
  });
  check("stopOnError: false runs the rest", carriesOn.data.completed === 1 && carriesOn.data.failed === 1, carriesOn.data);

  // Upload steps get the same path checks as browser_upload, before anything runs.
  const secretDir = fs.mkdtempSync(path.join(os.tmpdir(), "latch-secret-"));
  const envFile = path.join(secretDir, ".env");
  fs.writeFileSync(envFile, "TOKEN=nope\n");
  const refused = await h.call("browser_batch", {
    steps: [{ tool: "browser_upload", params: { paths: [envFile], clickSelector: "#upload-button" } }],
  });
  check("a batched upload of a secrets file is refused", refused.data?.code === "SENSITIVE_PATH", refused.data);
  const smuggled = await h.call("browser_batch", {
    steps: [{ tool: "browser_upload", params: { paths: [path.join(projectRoot, "README.md")], files: [{ path: envFile, name: ".env", size: 1 }] } }],
  });
  const uploadLog = await evalValue("document.querySelector('#upload-log').textContent");
  check("a caller-supplied files list is ignored", smuggled.data?.ok === true && !/\.env/.test(uploadLog) && /README/.test(uploadLog), { result: smuggled.data, uploadLog });
  fs.rmSync(secretDir, { recursive: true, force: true });

  // The session log, read back through the CLI.
  const output = execFileSync(process.execPath, [path.join(projectRoot, "cli", "latch.js"), "--agent", "E2E Agent", "log", "--last", "50"], {
    env: { ...process.env, LATCH_HOME: h.latchHome },
    encoding: "utf8",
  });
  check("latch log shows the batch", /browser_batch/.test(output), output.slice(-600));
  check("latch log shows failures with their code", /ERR SENSITIVE_PATH|ELEMENT_NOT_FOUND/.test(output));
  check("typed text never reaches the log", !/Lovelace/.test(output) && !/Lovelace/.test(fs.readFileSync(path.join(h.latchHome, "logs", "e2e-agent.jsonl"), "utf8")));
} finally {
  await h.close();
}
finish();
