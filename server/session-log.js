import fs from "node:fs";
import path from "node:path";
import { bridgeDirectory } from "./bridge-path.js";

// An optional, per-agent record of what an agent did in the browser: one JSON
// line per tool call, in ~/.latch/logs/<agent>.jsonl. Off unless LATCH_LOG is
// set (or the CLI is given --log). Dependency-free so the CLI can read it
// without node_modules.
//
// The log is for reviewing and debugging an agent's run, so it records what
// was asked and what happened, never secrets: typed text is reduced to its
// length, evaluate expressions are cut short, and screenshots are written as
// files next to the log and referenced by path.

export const MAX_LOG_BYTES = 5 * 1024 * 1024;
const MAX_STRING = 300;

export function sessionLoggingEnabled(env = process.env) {
  const value = String(env.LATCH_LOG ?? "").trim().toLowerCase();
  return value !== "" && !["0", "false", "no", "off"].includes(value);
}

export function logDirectory() {
  return path.join(bridgeDirectory(), "logs");
}

/** A file name for an agent: "Claude Code" -> "claude-code". */
export function agentLogName(agent) {
  const slug = String(agent ?? "agent")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return slug || "agent";
}

export function agentLogPath(agent, directory = logDirectory()) {
  return path.join(directory, `${agentLogName(agent)}.jsonl`);
}

function clip(value, limit = MAX_STRING) {
  const text = String(value);
  return text.length > limit ? `${text.slice(0, limit)}… (${text.length} chars)` : text;
}

/** Params as they go in the log: no typed text, no long code. */
export function redactParams(tool, params = {}) {
  const { agent: _agent, session: _session, ...rest } = params ?? {};
  const out = {};
  for (const [key, value] of Object.entries(rest)) {
    if (key === "text" && (tool === "browser_type" || tool === "type")) {
      out.text = { redacted: true, length: String(value ?? "").length };
    } else if (key === "files" && Array.isArray(value)) {
      out.files = value.map((file) => ({ path: file?.path, size: file?.size }));
    } else if (key === "steps" && Array.isArray(value)) {
      out.steps = value.map((step) => ({ tool: step?.tool, params: redactParams(step?.tool, step?.params) }));
    } else if (typeof value === "string") {
      out[key] = clip(value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

const SUMMARY_KEYS = [
  "tabId", "url", "title", "clicked", "hovered", "typed", "key", "found", "movedY", "atBottom",
  "openedTabId", "scopedTo", "width", "height", "scale", "status", "accepted", "completed", "failed",
];

/** The few facts worth keeping from a result. */
export function summarizeResult(tool, result) {
  if (!result || typeof result !== "object") return result === undefined ? undefined : clip(JSON.stringify(result));
  const summary = {};
  for (const key of SUMMARY_KEYS) {
    if (result[key] !== undefined && typeof result[key] !== "object") summary[key] = result[key];
  }
  if (result.hit) summary.hit = { tag: result.hit.tag, id: result.hit.id, ref: result.hit.ref, text: result.hit.text };
  if (result.effect?.text) summary.effect = clip(result.effect.text);
  if (result.dialog) summary.dialog = { type: result.dialog.type, message: clip(result.dialog.message ?? "") };
  if (Array.isArray(result.elements)) summary.elements = result.elements.length;
  if (result.download) summary.download = { filename: result.download.filename, state: result.download.state };
  if (result.userActiveRecently) summary.userActiveRecently = true;
  if (Array.isArray(result.steps)) {
    summary.steps = result.steps.map((step) => ({
      tool: step.tool,
      ok: step.ok,
      ...(step.code ? { code: step.code } : {}),
      ...(step.ok ? {} : { error: clip(step.error ?? "") }),
    }));
  }
  return summary;
}

function rotateIfLarge(file) {
  try {
    if (fs.statSync(file).size > MAX_LOG_BYTES) fs.renameSync(file, `${file}.1`);
  } catch {
    // No file yet.
  }
}

/**
 * Append one entry. Screenshot data is saved beside the log and replaced by
 * its path. Never throws: a logging failure must not fail the tool call.
 */
export function logToolCall({ agent, session, tool, params, startedAt, result, error }, { directory = logDirectory() } = {}) {
  try {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const file = agentLogPath(agent, directory);
    rotateIfLarge(file);
    const entry = {
      ts: new Date(startedAt ?? Date.now()).toISOString(),
      agent,
      ...(session ? { session } : {}),
      tool,
      params: redactParams(tool, params),
      ms: startedAt ? Date.now() - startedAt : undefined,
      ok: !error,
    };
    if (error) {
      entry.code = error.code ?? "ERROR";
      entry.error = clip(error.message ?? String(error));
    } else if (tool === "browser_screenshot" && typeof result?.data === "string") {
      const extension = String(result.mimeType ?? "image/png").split("/")[1]?.replace("jpeg", "jpg") || "png";
      const shots = path.join(directory, "screenshots");
      fs.mkdirSync(shots, { recursive: true, mode: 0o700 });
      const shot = path.join(shots, `${agentLogName(agent)}-${entry.ts.replace(/[:.]/g, "-")}.${extension}`);
      fs.writeFileSync(shot, Buffer.from(result.data, "base64"), { mode: 0o600 });
      entry.result = { ...summarizeResult(tool, result), screenshot: shot };
    } else {
      entry.result = summarizeResult(tool, result);
    }
    fs.appendFileSync(file, JSON.stringify(entry) + "\n", { mode: 0o600 });
    return entry;
  } catch {
    return null;
  }
}

/** The last `count` entries for an agent, oldest first. */
export function readAgentLog(agent, { last = 50, directory = logDirectory() } = {}) {
  const file = agentLogPath(agent, directory);
  let lines = [];
  for (const candidate of [`${file}.1`, file]) {
    try {
      lines = lines.concat(fs.readFileSync(candidate, "utf8").split("\n").filter(Boolean));
    } catch {
      // Missing file: nothing logged yet.
    }
  }
  return lines.slice(-Math.max(1, last)).map((line) => {
    try {
      return JSON.parse(line);
    } catch {
      return { unreadable: line.slice(0, 200) };
    }
  });
}

/** One readable line per entry, for `latch log`. */
export function formatLogEntry(entry) {
  if (entry.unreadable) return `?? ${entry.unreadable}`;
  const time = String(entry.ts ?? "").replace("T", " ").replace(/\.\d+Z$/, "Z");
  const status = entry.ok ? "ok " : `ERR ${entry.code ?? ""}`.trimEnd();
  const params = entry.params && Object.keys(entry.params).length ? ` ${JSON.stringify(entry.params)}` : "";
  const outcome = entry.ok ? (entry.result ? ` → ${JSON.stringify(entry.result)}` : "") : ` → ${entry.error}`;
  const ms = Number.isFinite(entry.ms) ? ` (${entry.ms} ms)` : "";
  return `${time}  ${status}  ${entry.tool}${params}${ms}${outcome}`;
}
