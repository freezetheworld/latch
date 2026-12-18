import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { agentLogPath, formatLogEntry, logToolCall, readAgentLog, sessionLoggingEnabled } from "../server/session-log.js";

function tempDirectory(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "latch-log-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test("session logging is off unless asked for", () => {
  assert.equal(sessionLoggingEnabled({}), false);
  assert.equal(sessionLoggingEnabled({ LATCH_LOG: "0" }), false);
  assert.equal(sessionLoggingEnabled({ LATCH_LOG: "1" }), true);
});

test("the log keeps what happened but not what was typed", (t) => {
  const directory = tempDirectory(t);
  const agent = "Claude Code";
  logToolCall(
    { agent, session: "s1", tool: "browser_type", params: { ref: "e3", text: "hunter2", agent, session: "s1" }, startedAt: Date.now(), result: { tabId: 4, typed: 7 } },
    { directory },
  );
  logToolCall(
    { agent, tool: "browser_click", params: { ref: "e9" }, startedAt: Date.now(), error: Object.assign(new Error("Ref e9 is stale"), { code: "STALE_REF" }) },
    { directory },
  );
  const raw = fs.readFileSync(agentLogPath(agent, directory), "utf8");
  assert.doesNotMatch(raw, /hunter2/);
  assert.equal(path.basename(agentLogPath(agent, directory)), "claude-code.jsonl");

  const [typed, clicked] = readAgentLog(agent, { directory });
  assert.deepEqual(typed.params.text, { redacted: true, length: 7 });
  assert.equal(typed.params.agent, undefined);
  assert.equal(typed.ok, true);
  assert.equal(clicked.ok, false);
  assert.equal(clicked.code, "STALE_REF");
  assert.match(formatLogEntry(clicked), /ERR STALE_REF\s+browser_click/);
  assert.equal(readAgentLog(agent, { directory, last: 1 }).length, 1);
});

test("typed text inside a batch is redacted too, and screenshots are saved by reference", (t) => {
  const directory = tempDirectory(t);
  const agent = "Codex";
  logToolCall(
    { agent, tool: "browser_batch", params: { steps: [{ tool: "browser_type", params: { text: "secret words" } }] }, startedAt: Date.now(), result: { ok: true, steps: [] } },
    { directory },
  );
  const image = Buffer.from("fake image bytes");
  logToolCall(
    { agent, tool: "browser_screenshot", params: {}, startedAt: Date.now(), result: { tabId: 1, data: image.toString("base64"), mimeType: "image/jpeg", width: 10, height: 10 } },
    { directory },
  );
  const raw = fs.readFileSync(agentLogPath(agent, directory), "utf8");
  assert.doesNotMatch(raw, /secret words/);
  assert.doesNotMatch(raw, new RegExp(image.toString("base64")));
  const [, shot] = readAgentLog(agent, { directory });
  assert.match(shot.result.screenshot, /\.jpg$/);
  assert.deepEqual(fs.readFileSync(shot.result.screenshot), image);
});
