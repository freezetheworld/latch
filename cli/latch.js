#!/usr/bin/env node

import fs from "node:fs";
import process from "node:process";
import { resolveAgentName, resolveSessionId } from "../server/agent-identity.js";
import { callBridge, isBridgeUnavailable, listBridges } from "../server/bridge-client.js";
import { diagnose, summarizeProblems } from "../server/doctor.js";
import { agentLogPath, formatLogEntry, logToolCall, readAgentLog, sessionLoggingEnabled } from "../server/session-log.js";
import { validateUploadPaths } from "../server/upload-paths.js";

const USAGE = `Usage: latch [--agent NAME] <command> [options]

Commands:
  status                              Check bridge connection, versions and attached tabs
  browsers                            List connected browsers (use one with --browser NAME)
  doctor                              Diagnose the install: Chrome, extension, native host, versions
  tabs                                List all Chrome tabs
  attach [--tab-id N]                 Attach to a tab (active tab if no ID)
  detach [--tab-id N]                 Detach from a tab
  snapshot [--diff] [--scope eN|CSS] [--query REGEX] [--positions] [--format compact|full]
           [--max-text N] [--max-elements N]  Read page state with element refs
  scroll [down|up|top|bottom|left|right] [--amount N] [--ref eN | --selector CSS]
  navigate <url> [--timeout-ms N]     Navigate to a URL
  click [--ref eN | --selector CSS | --x X --y Y] [--offset-x N --offset-y N]
        [--button left|right|middle] [--count N] [--modifiers Ctrl,Shift]
  hover [--ref eN | --selector CSS | --x X --y Y] [--hold-ms N]
  drag <from> <to> [--steps N] [--hold-ms N]
                                      from/to: "x,y", a ref (e12), or a CSS selector
  type <text> [--ref eN | --selector CSS] [--no-clear] [--delay-ms N] [--mode insert|keys] [--submit]
  press-key <key> [--repeat N]        A key or combo: Enter, Ctrl+A, Shift+Tab, Meta+Enter
  upload <path...> [--ref eN | --selector CSS | --click-ref eN | --click-selector CSS]
         [--allow-sensitive] [--dispatch-events]
  dialog [accept|dismiss] [--prompt-text TEXT]  Read or answer a JavaScript dialog
  downloads [--folder SUBFOLDER] [--limit N]    List downloads started in your tabs
  handoff <message> [--text T | --selector CSS] [--timeout-ms N]  Hand a step to the user
  download-wait [--timeout-ms N]      Wait for your next download and print its path
  wait-for [--selector CSS] [--text TEXT] [--gone] [--url-matches RE] [--network-idle-ms N] [--timeout-ms N]
  screenshot [--full-page | --ref eN | --selector CSS | --clip x,y,w,h] [--max-width N]
             [--format jpeg|png|webp] [--quality N] [--save PATH]
  console [--clear]                   Read console messages
  network [--clear]                   Read network activity
  evaluate <expression> [--verbose]   Evaluate JavaScript
  open <url> [--active] [--no-reuse] [--timeout-ms N]  Open or reuse a tab
  new-tab <url> [--active] [--no-attach] [--timeout-ms N]  Open a new tab
  close-tab                           Close an attached tab
  batch <steps.json | -> [--continue-on-error] [--timeout-ms N]
                                      Run several steps in one call: [{ "tool": "click", "params": {...} }]
  log [--last N]                      Show this agent's session log (enable logging with --log or LATCH_LOG=1)

Options:
  --agent NAME      Name this agent. Becomes the title of the Chrome tab group
                    holding its tabs, so several agents can share one profile.
                    Defaults to $LATCH_AGENT, then an auto-detected name.
  --browser NAME    Connected browser to use, e.g. brave or chrome. Defaults to
                    $LATCH_BROWSER, then the browser that connected first.
  --tab-id N        Chrome tab ID, in this agent's own tab group (uses the active
                    attached tab in that group if omitted)
  --ref eN          Element reference from snapshot (e.g. e12)
  --selector CSS    CSS selector
  --x/--y N         Viewport point in CSS pixels (canvases and other non-DOM surfaces)
  --timeout-ms N    Timeout in milliseconds (default 20000; wait-for allows up to 180000)
  --verbose         Include full error details (evaluate)
  --log             Record this call in ~/.latch/logs/<agent>.jsonl (as LATCH_LOG=1 does)
  --help            Show this help
`;

// flag -> [parameter, kind]. Kinds: string, int, number, list (comma-separated),
// or a literal value the flag sets.
const OPTIONS = {
  "--agent": ["agent", "string"],
  "--browser": ["browser", "string"],
  "--last": ["last", "int"],
  "--log": ["log", true],
  "--continue-on-error": ["stopOnError", false],
  "--tab-id": ["tabId", "int"],
  "--ref": ["ref", "string"],
  "--selector": ["selector", "string"],
  "--max-elements": ["maxElements", "int"],
  "--timeout-ms": ["timeoutMs", "int"],
  "--amount": ["amount", "int"],
  "--x": ["x", "number"],
  "--y": ["y", "number"],
  "--offset-x": ["offsetX", "number"],
  "--offset-y": ["offsetY", "number"],
  "--button": ["button", "string"],
  "--count": ["clickCount", "int"],
  "--modifiers": ["modifiers", "list"],
  "--repeat": ["repeat", "int"],
  "--delay-ms": ["delayMs", "int"],
  "--hold-ms": ["holdMs", "int"],
  "--steps": ["steps", "int"],
  "--mode": ["mode", "string"],
  "--click-ref": ["clickRef", "string"],
  "--click-selector": ["clickSelector", "string"],
  "--prompt-text": ["promptText", "string"],
  "--folder": ["folder", "string"],
  "--limit": ["limit", "int"],
  "--text": ["text", "string"],
  "--save": ["save", "string"],
  "--format": ["format", "string"],
  "--scope": ["scope", "string"],
  "--query": ["query", "string"],
  "--max-text": ["maxText", "int"],
  "--url-matches": ["urlMatches", "string"],
  "--network-idle-ms": ["networkIdleMs", "int"],
  "--max-width": ["maxWidth", "int"],
  "--quality": ["quality", "int"],
  "--clip": ["clip", "list"],
  "--diff": ["diff", true],
  "--positions": ["positions", true],
  "--gone": ["gone", true],
  "--no-effect": ["effect", false],
  "--full-page": ["fullPage", true],
  "--clear": ["clear", true],
  "--no-clear": ["clear", false],
  "--active": ["active", true],
  "--no-reuse": ["reuseExisting", false],
  "--no-attach": ["attach", false],
  "--verbose": ["verbose", true],
  "--submit": ["submit", true],
  "--allow-sensitive": ["allowSensitive", true],
  "--dispatch-events": ["dispatchEvents", true],
};

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

function convert(kind, raw, flag) {
  if (raw === undefined) fail(`${flag} needs a value`);
  if (kind === "int") {
    const value = Number.parseInt(raw, 10);
    if (!Number.isFinite(value)) fail(`${flag} needs a whole number`);
    return value;
  }
  if (kind === "number") {
    const value = Number(raw);
    if (!Number.isFinite(value)) fail(`${flag} needs a number`);
    return value;
  }
  if (kind === "list") return raw.split(",").map((item) => item.trim()).filter(Boolean);
  return raw;
}

function parseArgs(argv) {
  const args = argv.slice(2);
  if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    process.stdout.write(USAGE);
    process.exit(0);
  }
  // The command may appear before or after global options such as --agent.
  let command;
  const options = {};
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith("--")) {
      const [flag, inline] = arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
      const spec = OPTIONS[flag];
      if (!spec) fail(`Unknown option: ${arg}`);
      const [key, kind] = spec;
      options[key] = typeof kind === "string" ? convert(kind, inline ?? args[++i], flag) : kind;
    } else if (command === undefined) {
      command = arg;
    } else {
      positional.push(arg);
    }
  }
  if (!command) fail(`A command is required\n\n${USAGE}`);
  return { command, options, positional };
}

/** "120,40" -> { x, y }; "e12" -> { ref }; anything else is a CSS selector. */
function parsePointArgument(raw) {
  const point = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/.exec(raw ?? "");
  if (point) return { x: Number(point[1]), y: Number(point[2]) };
  if (/^[es]\d+$/.test(raw ?? "")) return { ref: raw };
  if (!raw) fail("drag needs <from> and <to>");
  return { selector: raw };
}

function buildParams(command, options, positional) {
  // Every request names its agent; the extension groups tabs by that name.
  // The session id lets the extension tell two shells running the same agent
  // apart, so the second one gets a callsign instead of a duplicate name.
  const { agent, browser: _browser, save: _save, allowSensitive, networkIdleMs, clip, log: _log, last: _last, ...rest } = options;
  const p = { ...rest, agent: resolveAgentName(agent), session: resolveSessionId() };
  if (networkIdleMs !== undefined) p.networkIdle = { idleMs: networkIdleMs };
  if (clip) {
    const [x, y, width, height] = clip.map(Number);
    if (![x, y, width, height].every(Number.isFinite)) fail("--clip takes x,y,width,height");
    p.clip = { x, y, width, height };
  }
  const required = (label) => positional[0] ?? fail(`${label} is required`);

  switch (command) {
    case "scroll":
      // `latch scroll` alone means one screenful down.
      if (positional[0]) p.to = positional[0];
      break;
    case "navigate":
    case "open":
    case "new-tab":
      p.url = required("URL");
      break;
    case "type":
      p.text = required("Text");
      break;
    case "press-key":
      p.key = required("Key");
      break;
    case "evaluate":
      p.expression = required("Expression");
      break;
    case "handoff":
      p.message = required("Message");
      break;
    case "drag":
      p.from = parsePointArgument(positional[0]);
      p.to = parsePointArgument(positional[1]);
      break;
    case "dialog":
      if (positional[0] === "accept") p.accept = true;
      else if (positional[0] === "dismiss") p.accept = false;
      else if (positional[0]) fail("dialog takes accept or dismiss");
      break;
    case "batch":
      p.steps = readBatchSteps(required("A steps file (or - for stdin)"));
      break;
    case "upload":
      if (!positional.length) fail("upload needs at least one file path");
      try {
        p.files = validateUploadPaths(positional, { allowSensitive: Boolean(allowSensitive) });
      } catch (error) {
        fail(JSON.stringify({ error: error.message, code: error.code }, null, 2));
      }
      break;
  }
  return p;
}

const COMMAND_MAP = {
  status: "browser_status",
  tabs: "browser_tabs",
  attach: "browser_attach",
  detach: "browser_detach",
  snapshot: "browser_snapshot",
  scroll: "browser_scroll",
  navigate: "browser_navigate",
  click: "browser_click",
  hover: "browser_hover",
  drag: "browser_drag",
  type: "browser_type",
  "press-key": "browser_press_key",
  upload: "browser_upload",
  dialog: "browser_dialog",
  downloads: "browser_downloads",
  "download-wait": "browser_download_wait",
  handoff: "browser_handoff",
  "wait-for": "browser_wait_for",
  screenshot: "browser_screenshot",
  console: "browser_console",
  network: "browser_network",
  evaluate: "browser_evaluate",
  open: "browser_open",
  "new-tab": "browser_new_tab",
  "close-tab": "browser_close_tab",
  batch: "browser_batch",
};

/**
 * Steps from a JSON file (or stdin): an array, or { steps: [...] }. Tool names
 * may be CLI commands ("click") or MCP names ("browser_click"). Upload paths
 * are validated here, exactly as for `latch upload`; any `files` in the input
 * is ignored.
 */
function readBatchSteps(source) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(source === "-" ? 0 : source, "utf8"));
  } catch (error) {
    fail(`Cannot read batch steps from ${source}: ${error.message}`);
  }
  const steps = Array.isArray(parsed) ? parsed : parsed?.steps;
  if (!Array.isArray(steps) || !steps.length) fail("Batch steps must be a non-empty array of { tool, params }");
  return steps.map((step, index) => {
    const tool = COMMAND_MAP[step?.tool] ?? step?.tool;
    if (!Object.values(COMMAND_MAP).includes(tool)) fail(`Step ${index + 1}: unknown tool ${JSON.stringify(step?.tool)}`);
    const { files: _ignored, paths, allowSensitive, ...params } = step.params ?? {};
    if (tool === "browser_upload") {
      try {
        params.files = validateUploadPaths(paths ?? [], { allowSensitive: allowSensitive === true });
      } catch (error) {
        fail(JSON.stringify({ error: `Step ${index + 1}: ${error.message}`, code: error.code }, null, 2));
      }
    } else if (paths !== undefined) {
      params.paths = paths;
    }
    return { tool, params };
  });
}

function runLog(options) {
  const agent = resolveAgentName(options.agent);
  const entries = readAgentLog(agent, { last: options.last ?? 50 });
  if (!entries.length) {
    process.stdout.write(
      `No log for "${agent}" in ${agentLogPath(agent)}.\n` +
        "Logging is off by default: set LATCH_LOG=1 for the MCP server, or pass --log to the CLI.\n",
    );
    return;
  }
  process.stdout.write(entries.map(formatLogEntry).join("\n") + "\n");
}

async function runDoctor() {
  const report = await diagnose();
  process.stdout.write(JSON.stringify(report, null, 2) + "\n\n" + summarizeProblems(report) + "\n");
  if (!report.ok) process.exitCode = 1;
}

async function main() {
  const { command, options, positional } = parseArgs(process.argv);
  if (command === "doctor") return runDoctor();
  if (command === "log") return runLog(options);
  if (command === "browsers") {
    const bridges = await listBridges();
    process.stdout.write(
      bridges.length
        ? bridges.map((bridge, index) => `${bridge.name}${index === 0 ? "  (default)" : ""}`).join("\n") + "\n"
        : "No browser is connected to Latch.\n",
    );
    return;
  }
  const method = COMMAND_MAP[command];
  if (!method) fail(`Unknown command: ${command}\n\n${USAGE}`);
  const params = buildParams(command, options, positional);

  try {
    // The bridge timeout follows the command's own timeoutMs, plus headroom.
    const startedAt = Date.now();
    const log = options.log === true || sessionLoggingEnabled();
    let result;
    try {
      result = await callBridge(method, params, { browser: options.browser ?? process.env.LATCH_BROWSER });
    } catch (error) {
      if (log) logToolCall({ agent: params.agent, session: params.session, tool: method, params, startedAt, error });
      throw error;
    }
    if (log) logToolCall({ agent: params.agent, session: params.session, tool: method, params, startedAt, result });
    if (command === "screenshot" && result?.data && options.save) {
      fs.writeFileSync(options.save, Buffer.from(result.data, "base64"));
      const { data: _data, ...meta } = result;
      process.stdout.write(`Screenshot saved to ${options.save}\n`);
      process.stdout.write(JSON.stringify(meta, null, 2) + "\n");
    } else {
      process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    }
  } catch (error) {
    if (isBridgeUnavailable(error)) {
      const report = await diagnose({ probeBridge: false });
      fail(`The Chrome bridge is not connected.\n${summarizeProblems(report)}`);
    }
    const body = { error: error.message, ...(error.code ? { code: error.code } : {}), ...(error.details ?? {}) };
    fail(JSON.stringify(body, null, 2));
  }
}

main();
