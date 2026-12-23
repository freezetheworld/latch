import process from "node:process";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { resolveAgentName, resolveSessionId } from "./agent-identity.js";
import { bridgeTimeoutFor, callBridge as callBridgeSocket, isBridgeUnavailable, listBridges, resolveBridge } from "./bridge-client.js";
import { normalizeBrowserName } from "./bridge-path.js";
import { diagnose, packageVersion, repoExtensionInfo, summarizeProblems } from "./doctor.js";
import { logToolCall, sessionLoggingEnabled } from "./session-log.js";
import { validateUploadPaths } from "./upload-paths.js";

const VERSION = packageVersion() ?? "0.0.0";

// Shown to the agent once, up front (Claude Code puts it in the system
// prompt), so the working loop is known before the first call.
const INSTRUCTIONS = [
  "Latch drives the user's real, signed-in Chrome. You work only in your own tab group.",
  "Loop: browser_open the URL -> browser_snapshot -> act on snapshot refs (browser_click/type/press_key) -> " +
    "read the action's `effect`, or browser_snapshot with diff: true. Use browser_wait_for instead of polling.",
  "Target elements by ref (e12) from the latest snapshot; use selectors second and x/y only for canvases, maps and other surfaces with no element.",
  "When you pick a point from a screenshot, pass the image pixel as { x, y, fromScreenshot: true }: Latch converts it, including downscaling and scrolling since.",
  "Check `hit` on click results. Prefer browser_snapshot over browser_screenshot when text is enough.",
  "Logins, CAPTCHAs, payments and 2FA go to the user with browser_handoff; never type passwords yourself.",
  "Several browsers can be connected (e.g. brave and chrome). browser_status lists them; browser_switch picks the one " +
    "your later calls use, or pass `browser` on a single call. Tab ids belong to one browser.",
  "On any connection error call browser_status and relay its `problems` fix to the user.",
].join("\n");

const server = new McpServer(
  {
    name: "latch",
    version: VERSION,
  },
  { instructions: INSTRUCTIONS },
);

const PROGRESS_INTERVAL_MS = 10_000;

/**
 * Sends one command over the bridge. Long commands (a 3-minute wait_for) send
 * MCP progress notifications when the client asked for them, so a client that
 * resets its request timeout on progress does not give up first.
 */
// The browser this session works in: set by browser_switch, else $LATCH_BROWSER,
// else whichever connected browser started first.
let selectedBrowser = normalizeBrowserName(process.env.LATCH_BROWSER) || null;

async function callBridge(method, params = {}, extra, browser = selectedBrowser) {
  const progressToken = extra?._meta?.progressToken;
  let ticker = null;
  if (progressToken !== undefined && extra?.sendNotification) {
    let progress = 0;
    ticker = setInterval(() => {
      progress += 1;
      extra
        .sendNotification({
          method: "notifications/progress",
          params: { progressToken, progress, message: `${method} still running` },
        })
        .catch(() => {});
    }, PROGRESS_INTERVAL_MS);
  }
  const startedAt = Date.now();
  const log = sessionLoggingEnabled() && method !== "browser_status";
  try {
    const result = await callBridgeSocket(method, params, { timeoutMs: bridgeTimeoutFor(method, params), browser });
    if (log) logToolCall({ agent: params.agent, session: params.session, tool: method, params, startedAt, result });
    return result;
  } catch (error) {
    if (log) logToolCall({ agent: params.agent, session: params.session, tool: method, params, startedAt, error });
    if (isBridgeUnavailable(error)) {
      // Say *why* the bridge is down, not just that it is.
      const report = await diagnose({ probeBridge: false }).catch(() => null);
      const unavailable = new Error(
        "The Chrome bridge is not connected." + (report ? ` ${summarizeProblems(report)}` : ""),
      );
      unavailable.code = report?.problems?.[0]?.code ?? "BRIDGE_UNAVAILABLE";
      throw unavailable;
    }
    throw error;
  } finally {
    if (ticker) clearInterval(ticker);
  }
}

function jsonToolResult(result) {
  return {
    // Compact JSON: indentation costs the agent tokens and tells it nothing.
    content: [{ type: "text", text: JSON.stringify(result) }],
  };
}

function errorToolResult(error) {
  // Compact by design: one message, a code to branch on, and only the details
  // the extension chose to send (a full CDP exception only with verbose: true).
  const body = { error: error?.message ?? String(error) };
  if (error?.code) body.code = error.code;
  if (error?.details && typeof error.details === "object") Object.assign(body, error.details);
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(body) }],
  };
}

// Identifies this MCP server process to the extension. Two agents that ask for
// the same name are told apart by this, and the second one is given a variant.
const SESSION_ID = resolveSessionId();

const optionalAgent = z
  .string()
  .optional()
  .describe(
    "Name of the agent making this call. It becomes the title of the Chrome tab group " +
      "holding this agent's tabs, so several agents can share one Chrome profile. " +
      "Defaults to $LATCH_AGENT, then to an auto-detected name. If another live " +
      "session already holds that name, this one is given a callsign variant of " +
      "it instead; browser_status reports the name actually in use. You work only " +
      "inside your own tab group: tabs in another group are not yours to use.",
  );

/**
 * Every tool takes an optional `agent`. It is resolved here rather than in each
 * tool so a caller that omits it still gets a sensible, stable group name.
 */
// Upload paths are checked here, on this machine, before anything reaches
// Chrome. Any `files` list the caller supplied is discarded: the extension
// trusts `files`, so it must only ever come from validateUploadPaths.
function prepareUpload({ paths, allowSensitive, files: _ignored, ...rest }) {
  return { ...rest, files: validateUploadPaths(paths, { allowSensitive: allowSensitive === true }) };
}

// Hints for the client: read-only tools can be approved or run in parallel
// more freely; destructive ones deserve a second look.
const READ_ONLY_TOOLS = new Set([
  "browser_status", "browser_tabs", "browser_snapshot", "browser_screenshot", "browser_console",
  "browser_network", "browser_wait_for", "browser_download_wait",
]);
const DESTRUCTIVE_TOOLS = new Set(["browser_close_tab", "browser_evaluate", "browser_upload", "browser_batch"]);

function annotationsFor(name, title) {
  return {
    title,
    readOnlyHint: READ_ONLY_TOOLS.has(name),
    destructiveHint: DESTRUCTIVE_TOOLS.has(name),
    openWorldHint: true,
  };
}

const optionalBrowser = z
  .string()
  .optional()
  .describe(
    "Which connected browser to use for this call only, e.g. brave or chrome. Omit to use the session's " +
      "browser (see browser_switch).",
  );

function registerBrowserTool(name, definition, method = name) {
  const { prepare, ...toolDefinition } = definition;
  const definitionWithAgent = {
    ...toolDefinition,
    annotations: annotationsFor(name, definition.title),
    inputSchema: { ...(definition.inputSchema ?? {}), agent: optionalAgent, browser: optionalBrowser },
  };
  server.registerTool(name, definitionWithAgent, async (params, extra) => {
    try {
      const { agent, browser, ...rest } = params ?? {};
      // `prepare` runs on this machine before anything reaches Chrome, e.g. to
      // validate upload paths.
      const prepared = prepare ? await prepare(rest) : rest;
      return jsonToolResult(
        await callBridge(
          method,
          { ...prepared, agent: resolveAgentName(agent), session: SESSION_ID },
          extra,
          browser ?? selectedBrowser,
        ),
      );
    } catch (error) {
      return errorToolResult(error);
    }
  });
}

const optionalTabId = z
  .number()
  .int()
  .positive()
  .optional()
  .describe(
    "Chrome tab ID, which must be a tab in your own tab group. Omit to use the active " +
      "attached tab in your group. A tab in another agent's group, or in none, fails with " +
      "TAB_NOT_IN_YOUR_GROUP; open your own tab with browser_open instead of retrying.",
  );
const optionalEffect = z
  .boolean()
  .default(true)
  .describe(
    "Report what the action changed (`effect`: text that appeared or disappeared, URL change, new " +
      "dialog or tab). Set false to skip the extra page reads on rapid repeated actions.",
  );
const optionalTarget = {
  ref: z.string().optional().describe("Element reference from browser_snapshot, such as e12."),
  selector: z.string().optional().describe("CSS selector, including inside open shadow roots. Prefer a snapshot ref when available."),
};

/** One browser_status per connected browser, in parallel. */
async function statusOfBrowsers(agent) {
  const bridges = await listBridges();
  return Promise.all(
    bridges.map(async (bridge) => {
      try {
        const status = await callBridgeSocket("browser_status", { agent, session: SESSION_ID }, { timeoutMs: 10_000, socketPath: bridge.socketPath });
        return { name: bridge.name, status };
      } catch (error) {
        return { name: bridge.name, error: error?.message ?? String(error) };
      }
    }),
  );
}

function browserSummaries(entries, current) {
  return entries.map(({ name, status, error }) => ({
    name,
    selected: name === current,
    connected: Boolean(status?.connected),
    ...(status?.extension?.version ? { extensionVersion: status.extension.version } : {}),
    ...(status ? { tabs: status.tabs?.length ?? 0, attachedTabs: status.attachedTabIds?.length ?? 0 } : {}),
    ...(error ? { error } : {}),
  }));
}

server.registerTool(
  "browser_status",
  {
    title: "Browser connection status",
    description:
      "Check that Latch works before browser work, or after any connection error. Reports whether " +
      "the extension is connected, the name you actually hold, your attached tabs, every connected " +
      "browser (`browsers`, with the one you are using marked `selected`), and — when something is " +
      "wrong — a `problems` list that tells apart the browser being closed, the extension being " +
      "disabled or outdated (needs a reload), and the native host not being registered, each with a " +
      "fix to relay to the user. Never fails just because the browser is unreachable.",
    inputSchema: { agent: optionalAgent, browser: optionalBrowser },
    annotations: annotationsFor("browser_status", "Browser connection status"),
  },
  async (params) => {
    const agent = resolveAgentName(params?.agent);
    const entries = await statusOfBrowsers(agent);
    let current = null;
    let socketPath = null;
    try {
      ({ name: current, socketPath } = await resolveBridge(params?.browser ?? selectedBrowser));
    } catch (error) {
      if (!isBridgeUnavailable(error) && error?.code !== "BROWSER_NOT_CONNECTED") return errorToolResult(error);
    }
    const status = entries.find((entry) => entry.name === current)?.status ?? null;
    const report = await diagnose({ probeBridge: false, status: status ?? undefined });
    const repo = repoExtensionInfo();
    const wanted = normalizeBrowserName(params?.browser ?? selectedBrowser);
    const problems = [...report.problems];
    if (wanted && !current) {
      problems.unshift({
        code: "BROWSER_NOT_CONNECTED",
        message: `${wanted} is not connected to Latch.`,
        fix: `Open ${wanted} with the Latch extension enabled, or browser_switch to a connected browser.`,
      });
    }
    return jsonToolResult({
      ...(status ?? { connected: false, agent }),
      browser: current,
      browsers: browserSummaries(entries, current),
      server: { version: VERSION, extensionBuild: repo.build },
      socketPath: socketPath ?? report.socketPath,
      nativeHostManifests: report.nativeHost.manifests.map((entry) => entry.path),
      profiles: report.profiles.map(({ browser, name, path: dir, enabled }) => ({ browser, name, path: dir, enabled })),
      ok: Boolean(status) && problems.length === 0,
      problems,
    });
  },
);

server.registerTool(
  "browser_switch",
  {
    title: "Switch browser",
    description:
      "Choose which connected browser (for example brave or chrome) this session's later calls use. " +
      "Each browser has its own tabs, tab ids, and tab group for you; tab ids from one browser mean " +
      "nothing in another. Returns the connected browsers. To use another browser for a single call, " +
      "pass `browser` on that call instead.",
    inputSchema: {
      browser: z.string().min(1).describe("Browser name from browser_status `browsers`, e.g. brave or chrome."),
      agent: optionalAgent,
    },
    annotations: { title: "Switch browser", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  async (params) => {
    try {
      const bridge = await resolveBridge(params.browser);
      selectedBrowser = bridge.name;
      const entries = await statusOfBrowsers(resolveAgentName(params.agent));
      return jsonToolResult({ browser: bridge.name, browsers: browserSummaries(entries, bridge.name) });
    } catch (error) {
      return errorToolResult(error);
    }
  },
);

registerBrowserTool("browser_tabs", {
  title: "List Chrome tabs",
  description:
    "List open Chrome tabs and which agent owns each attached one. Use it to find a tab the user " +
    "mentioned or to see your own tabs; you can act only in tabs in your own group, so to work on a " +
    "page, use browser_open rather than attaching to a tab listed here.",
  inputSchema: {},
});

registerBrowserTool("browser_attach", {
  title: "Attach a Chrome tab",
  description:
    "Attach this agent to a normal web tab, moving it into this agent's tab group so it can be " +
    "inspected and controlled. Attaching a tab another live agent is driving is refused; prefer " +
    "browser_open, which opens inside your group without touching anyone else's tabs.",
  inputSchema: { tabId: optionalTabId },
});

registerBrowserTool("browser_detach", {
  title: "Detach a Chrome tab",
  description:
    "Stop controlling a tab and release it, leaving it open for the user. Use it when " +
    "you are done with a tab the user wants to keep. Only tabs in your own group can be detached.",
  inputSchema: { tabId: optionalTabId },
});

registerBrowserTool("browser_snapshot", {
  title: "Read page state",
  description:
    "Read the page: URL, title, visible text, and the visible interactive elements with refs to pass " +
    "to click, type, upload and other tools. Compact by default — one line per element, such as " +
    "`e14 button \"UPLOAD CHARACTER\"`. When a modal is open the snapshot scopes to it automatically " +
    "(`scopedTo`). After an action, prefer diff: true, which returns only what changed since your last " +
    "snapshot of this tab. Use query to find specific elements and text, scope to read one region, and " +
    "positions: true only when you need coordinates. `surfaces` lists canvases and iframes with their " +
    "bounds: those need { x, y } clicks. Refs survive re-renders; a ref whose element is gone fails with " +
    "STALE_REF and names the best current match. Reaches into open shadow roots and same-origin iframes.",
  inputSchema: {
    tabId: optionalTabId,
    format: z.enum(["compact", "full"]).default("compact").describe("full: one object per element, with positions."),
    diff: z.boolean().default(false).describe("Only what changed since your last snapshot of this tab."),
    scope: z.string().optional().describe("A ref or CSS selector: read only that region."),
    autoScope: z.boolean().default(true).describe("Scope to an open modal automatically."),
    query: z.string().optional().describe("Case-insensitive regular expression: only elements and text lines that match, e.g. download|export."),
    positions: z.boolean().default(false).describe("Include each element's viewport bounds."),
    maxText: z.number().int().min(0).max(100_000).optional().describe("Cap on visible text (default 2000 compact, 20000 full)."),
    maxElements: z.number().int().min(1).max(500).default(200),
  },
});

registerBrowserTool("browser_scroll", {
  title: "Scroll",
  description:
    "Scroll the page, a scrollable container, or an element into view. If the window itself " +
    "does not scroll, the largest scrollable container on screen is used, so this works on " +
    "apps whose content lives in an inner pane. Returns how far it moved, how much is left, " +
    "and whether the end has been reached, so a feed can be walked until `atBottom` is true. " +
    "Pass a `ref` from browser_snapshot's `scrollers` to scroll one specific container.",
  inputSchema: {
    to: z
      .enum(["down", "up", "top", "bottom", "left", "right"])
      .optional()
      .describe("Where to scroll. Defaults to down by one screenful."),
    amount: z
      .number()
      .optional()
      .describe("Pixels to scroll for down/up/left/right. Defaults to one screenful with overlap."),
    ref: z.string().optional().describe("Element ref from browser_snapshot. A scrollable container is scrolled itself; anything else is brought into view."),
    selector: z.string().optional().describe("CSS selector, used the same way as ref."),
    tabId: optionalTabId,
  },
}, "browser_scroll");

registerBrowserTool("browser_navigate", {
  title: "Navigate an attached tab",
  description:
    "Load a URL in one of your tabs, replacing the current page, and wait for it to load. Use it to " +
    "move on within a task; to start working on a site, browser_open is usually better because it " +
    "reuses or creates a tab in your group. HTTP, HTTPS and file URLs only.",
  inputSchema: {
    url: z.string().url(),
    tabId: optionalTabId,
    timeoutMs: z.number().int().min(500).max(60_000).default(20_000),
  },
});

const pointerFields = {
  x: z.number().optional().describe("Viewport X in CSS pixels. Use x/y only for canvases, WebGL, maps, and other surfaces with no element to target; prefer ref or selector everywhere else."),
  y: z.number().optional().describe("Viewport Y in CSS pixels."),
  offsetX: z.number().optional().describe("With ref or selector: X offset from the element's top-left corner, to hit a point inside it (for example on a canvas)."),
  offsetY: z.number().optional().describe("With ref or selector: Y offset from the element's top-left corner."),
  fromScreenshot: z
    .boolean()
    .optional()
    .describe(
      "x/y are pixels in your last browser_screenshot image of this tab, exactly as you read them off the image. " +
        "Latch maps them to the page, accounting for downscaling, the image's origin, and scrolling since. " +
        "Use this whenever you pick a point from a screenshot.",
    ),
};
const modifiersField = z
  .array(z.enum(["Ctrl", "Control", "Shift", "Alt", "Meta", "Cmd"]))
  .optional()
  .describe("Modifier keys held during the action.");
const pointTarget = z
  .object({ ...optionalTarget, ...pointerFields })
  .describe("A point: { ref } or { selector } (optionally with offsetX/offsetY), { x, y } in viewport CSS pixels, or { x, y, fromScreenshot: true } in screenshot pixels.");

registerBrowserTool("browser_click", {
  title: "Click a page element or point",
  description:
    "Click with a trusted Chrome input event. Target an element by snapshot ref or CSS selector; " +
    "use { x, y } (viewport CSS pixels) only for canvases, WebGL, maps and other surfaces with no " +
    "element to target, or { ref, offsetX, offsetY } for a point inside an element. Supports right " +
    "and middle buttons, double-click (clickCount: 2), and modifiers. The result's `hit` is the element " +
    "actually under the point, so check it hit what you meant. A tab the click opens is adopted into " +
    "your group and returned as `openedTabId` (pass tabId explicitly afterwards, since a foreground popup " +
    "becomes your active tab); a JavaScript dialog it opens is returned as `dialog`.",
  inputSchema: {
    ...optionalTarget,
    ...pointerFields,
    button: z.enum(["left", "right", "middle"]).default("left"),
    clickCount: z.number().int().min(1).max(3).default(1).describe("2 for a double-click."),
    modifiers: modifiersField,
    tabId: optionalTabId,
    effect: optionalEffect,
  },
});

registerBrowserTool("browser_hover", {
  title: "Hover over an element or point",
  description:
    "Move the mouse over an element or point without clicking, for menus and tooltips that open on " +
    "hover. Same targets as browser_click. Returns the element under the point.",
  inputSchema: {
    ...optionalTarget,
    ...pointerFields,
    holdMs: z.number().int().min(0).max(5_000).default(150).describe("How long to rest there before returning."),
    modifiers: modifiersField,
    tabId: optionalTabId,
  },
});

registerBrowserTool("browser_drag", {
  title: "Drag from one point to another",
  description:
    "Press, move, and release the mouse along an interpolated path, so apps that track movement see a " +
    "real drag: sliders, canvas editors, marker placement, maps, sortable lists. `from` and `to` are " +
    "each { ref }, { selector }, or { x, y }. When the page starts an HTML5 drag-and-drop, it is " +
    "dropped on `to` with real drag events; the result's `mode` says which happened.",
  inputSchema: {
    from: pointTarget,
    to: pointTarget,
    steps: z.number().int().min(1).max(100).default(12).describe("Intermediate mouse moves."),
    holdMs: z.number().int().min(0).max(5_000).default(80).describe("Pause after pressing, before moving."),
    modifiers: modifiersField,
    tabId: optionalTabId,
    effect: optionalEffect,
  },
});

registerBrowserTool("browser_type", {
  title: "Type into a page element",
  description:
    "Focus an input by snapshot ref or selector, optionally clear it, and type text. The default " +
    "inserts the text in one step (fast; right for long text, rich editors, and IME). Pass delayMs to " +
    "type key by key for sites that react to each keystroke (search-as-you-type, OTP fields), and " +
    "submit: true to press Enter afterwards.",
  inputSchema: {
    ...optionalTarget,
    text: z.string(),
    clear: z.boolean().default(true),
    delayMs: z.number().int().min(0).max(1_000).optional().describe("Delay between keystrokes; implies mode: keys."),
    mode: z.enum(["insert", "keys"]).optional().describe("insert: one Input.insertText. keys: real key events per character."),
    submit: z.boolean().default(false).describe("Press Enter after typing."),
    tabId: optionalTabId,
    effect: optionalEffect,
  },
});

registerBrowserTool("browser_press_key", {
  title: "Press a key or key combination",
  description:
    "Press a key or combination: Enter, Escape, Tab, ArrowDown, PageDown, F5, a single character, or " +
    "combos such as Ctrl+A, Shift+Tab, Meta+Enter, Ctrl+Shift+K. Editing shortcuts (select all, copy, " +
    "paste, undo) work. Use repeat to press it several times.",
  inputSchema: {
    key: z.string().min(1).max(64),
    repeat: z.number().int().min(1).max(100).default(1),
    delayMs: z.number().int().min(0).max(2_000).optional().describe("Pause between repeats."),
    tabId: optionalTabId,
    effect: optionalEffect,
  },
});

registerBrowserTool("browser_upload", {
  title: "Upload files to a file input",
  description:
    "Put local files into an <input type=file>. Use this for every upload; never fetch local files " +
    "from page JavaScript (Content Security Policy blocks it) and never try to drive the native file " +
    "picker. The input may be hidden behind a styled button: target the input, its label, or a wrapper " +
    "by ref/selector, or pass nothing when the page has a single file input. If the input is created " +
    "only when a button is clicked, pass that button as clickRef/clickSelector instead: Latch clicks " +
    "it and answers the file chooser it opens. Paths must be absolute files (never folders); files " +
    "holding secrets (~/.ssh, .env, keychains, browser profiles) are refused unless the user asked for " +
    "that exact file. Upload only when the user asked for it.",
  inputSchema: {
    paths: z.array(z.string()).min(1).max(20).describe("Absolute paths of the files to upload."),
    ...optionalTarget,
    clickRef: z.string().optional().describe("Ref of a button that opens a file chooser when clicked."),
    clickSelector: z.string().optional().describe("Selector of a button that opens a file chooser when clicked."),
    allowSensitive: z.boolean().default(false).describe("Allow a file in a secrets location. Only when the user asked for that exact file."),
    dispatchEvents: z.boolean().default(false).describe("Also fire input and change events, for pages that did not notice the files."),
    tabId: optionalTabId,
    effect: optionalEffect,
  },
  prepare: prepareUpload,
});

const BATCH_TOOLS = [
  "browser_snapshot", "browser_scroll", "browser_navigate", "browser_click", "browser_hover",
  "browser_drag", "browser_type", "browser_press_key", "browser_upload", "browser_dialog",
  "browser_wait_for", "browser_console", "browser_network", "browser_evaluate",
  "browser_downloads", "browser_download_wait", "browser_open", "browser_new_tab",
  "browser_close_tab", "browser_attach", "browser_detach", "browser_tabs",
];

registerBrowserTool("browser_batch", {
  title: "Run several browser steps at once",
  description:
    "Run a known sequence of steps in one call — for example fill three fields, press Enter, and " +
    "wait for the result — instead of one round trip per step. Each step is { tool, params } with " +
    "the same params as that tool; steps without tabId use the batch's tab. Every step is checked " +
    "exactly like a single call (your tab group only, dialogs, the user's activity). Stops at the " +
    "first failure unless stopOnError is false, and returns each step's result. Use it only when you " +
    "already know the steps: when a step depends on what the page shows, call tools one by one. " +
    "Screenshots and handoffs cannot be batched.",
  inputSchema: {
    steps: z
      .array(
        z.object({
          tool: z.enum(BATCH_TOOLS),
          params: z.record(z.string(), z.any()).default({}),
        }),
      )
      .min(1)
      .max(50),
    stopOnError: z.boolean().default(true),
    timeoutMs: z.number().int().min(1_000).max(600_000).optional().describe("Bound on the whole batch; by default each step gets its usual time."),
    tabId: optionalTabId,
  },
  prepare: ({ steps, ...rest }) => ({
    ...rest,
    steps: steps.map((step) => ({
      tool: step.tool,
      params: step.tool === "browser_upload" ? prepareUpload(step.params ?? {}) : { ...(step.params ?? {}) },
    })),
  }),
});

registerBrowserTool("browser_dialog", {
  title: "Answer a JavaScript dialog",
  description:
    "Accept or dismiss an alert, confirm, prompt, or “Leave site?” dialog. While one is open the page " +
    "is frozen and other tools fail with DIALOG_OPEN. Omit accept to only read the open dialog. Pass " +
    "promptText to answer a prompt.",
  inputSchema: {
    accept: z.boolean().optional().describe("true to accept (OK), false to dismiss (Cancel). Omit to read the dialog."),
    promptText: z.string().optional(),
    tabId: optionalTabId,
  },
});

registerBrowserTool("browser_downloads", {
  title: "List downloads",
  description:
    "List recent downloads started in your own tabs (never the user's other downloads), with filename, " +
    "state, and size. Pass folder to save your future downloads in a subfolder of Downloads. To wait " +
    "for a download to finish, use browser_download_wait.",
  inputSchema: {
    folder: z.string().optional().describe("Subfolder of the Downloads directory for this agent's downloads; empty string resets."),
    limit: z.number().int().min(1).max(50).default(20),
    tabId: optionalTabId,
  },
});

registerBrowserTool("browser_download_wait", {
  title: "Wait for a download to finish",
  description:
    "Wait for your next download to complete and return its final path. Call it after the click that " +
    "starts a download; a download that already finished is not missed.",
  inputSchema: {
    timeoutMs: z.number().int().min(100).max(600_000).default(60_000),
    tabId: optionalTabId,
  },
});

registerBrowserTool("browser_handoff", {
  title: "Hand a step to the user",
  description:
    "Use when a step needs the human: logging in, a CAPTCHA, a payment, a judgement call, or a fiddly " +
    "manual action you cannot do reliably. Shows a banner in your tab (“<agent> needs you: <message>”) " +
    "with a Done button, brings the tab to the front, and waits until the condition holds or the user " +
    "clicks Done. until: text or selector waits for that to appear; manual waits for Done. Never try " +
    "to solve CAPTCHAs or enter passwords yourself; hand them off.",
  inputSchema: {
    message: z.string().min(1).max(300).describe("What the user should do, e.g. “Sign in, then click Done”."),
    until: z.enum(["manual", "text", "selector"]).optional().describe("Default: selector or text if given, else manual."),
    text: z.string().optional().describe("With until: text — finish when this text appears."),
    selector: z.string().optional().describe("With until: selector — finish when this element is visible."),
    timeoutMs: z.number().int().min(1_000).max(1_800_000).default(300_000).describe("How long to wait for the user (default 5 minutes)."),
    activate: z.boolean().default(true).describe("Bring the tab to the front."),
    tabId: optionalTabId,
  },
});

registerBrowserTool("browser_wait_for", {
  title: "Wait for the page",
  description:
    "Wait until every given condition holds: a selector visible, text present, the URL matching, the " +
    "network idle — or, with gone: true, the selector or text gone (e.g. a “PLEASE WAIT...” spinner). " +
    "Use after actions that load or update the page instead of polling with snapshots. For slow server " +
    "jobs (rendering, rigging, uploads) pass a long timeoutMs. On timeout the error says which " +
    "conditions failed and what is on screen (top dialog text, visible text), so you can react directly.",
  inputSchema: {
    selector: z.string().optional(),
    text: z.string().optional(),
    gone: z.boolean().default(false).describe("Wait for the selector and/or text to disappear instead."),
    urlMatches: z.string().optional().describe("Regular expression (or plain substring) the tab URL must match."),
    networkIdle: z
      .object({ idleMs: z.number().int().min(0).max(60_000).default(500) })
      .optional()
      .describe("No requests in flight for idleMs."),
    timeoutMs: z
      .number()
      .int()
      .min(100)
      .max(180_000)
      .default(10_000)
      .describe("How long to wait. Up to 180000 (3 minutes) for slow server jobs such as rendering, rigging, or uploads."),
    tabId: optionalTabId,
  },
});

server.registerTool(
  "browser_screenshot",
  {
    title: "Capture a page screenshot",
    description:
      "Capture the viewport, the full page, one element (ref or selector), or a clip. Defaults to a " +
      "JPEG at most 1280 px wide, which is plenty for reading a page; raise maxWidth or use png only " +
      "when fine detail matters, and prefer browser_snapshot when text is enough. The result gives " +
      "scale (image pixels per CSS pixel) and origin (viewport CSS pixels of the image's top-left): " +
      "to click something you see in the image, pass its image pixel as { x, y, fromScreenshot: true } to " +
      "browser_click, browser_hover, or browser_drag. Latch's own cursor overlay is hidden in the capture.",
    inputSchema: {
      tabId: optionalTabId,
      fullPage: z.boolean().default(false),
      ...optionalTarget,
      clip: z
        .object({ x: z.number().min(0), y: z.number().min(0), width: z.number().positive(), height: z.number().positive() })
        .optional()
        .describe("A region of the viewport in CSS pixels."),
      maxWidth: z.number().int().min(100).max(8_000).default(1_280).describe("Downscale to at most this many image pixels wide."),
      format: z.enum(["jpeg", "png", "webp"]).default("jpeg"),
      quality: z.number().int().min(1).max(100).default(80).describe("JPEG/WebP quality."),
      agent: optionalAgent,
      browser: optionalBrowser,
    },
    annotations: annotationsFor("browser_screenshot", "Capture a page screenshot"),
  },
  async (params, extra) => {
    try {
      // Registered directly rather than through registerBrowserTool because it
      // returns image content, so the agent is resolved here too.
      const { agent, browser, ...rest } = params ?? {};
      const result = await callBridge(
        "browser_screenshot",
        { ...rest, agent: resolveAgentName(agent), session: SESSION_ID },
        extra,
        browser ?? selectedBrowser,
      );
      return {
        content: [
          { type: "image", data: result.data, mimeType: result.mimeType ?? "image/png" },
          {
            type: "text",
            text: JSON.stringify(
              {
                tabId: result.tabId,
                url: result.url,
                fullPage: result.fullPage,
                width: result.width,
                height: result.height,
                viewport: result.viewport,
                devicePixelRatio: result.devicePixelRatio,
                scale: result.scale,
                origin: result.origin,
              },
              null,
              2,
            ),
          },
        ],
      };
    } catch (error) {
      return errorToolResult(error);
    }
  },
);

registerBrowserTool("browser_console", {
  title: "Read browser console",
  description:
    "Read the page's console messages and uncaught JavaScript errors since you attached. Use it when " +
    "something on the page silently does nothing or breaks, to see whether the site threw an error.",
  inputSchema: {
    tabId: optionalTabId,
    clear: z.boolean().default(false),
  },
});

registerBrowserTool("browser_network", {
  title: "Read browser network activity",
  description:
    "Read the page's recent requests: URL, method, status, type, and failures. Use it to tell whether " +
    "a form submit or upload reached the server and what it answered (e.g. 413, 500) when the page " +
    "itself shows nothing useful.",
  inputSchema: {
    tabId: optionalTabId,
    clear: z.boolean().default(false),
  },
});

registerBrowserTool("browser_evaluate", {
  title: "Evaluate JavaScript",
  description:
    "Run a JavaScript expression in one of your tabs and return its value. Use it only to read state " +
      "that snapshots do not show; to click, type, scroll or upload, use those tools, which send real " +
      "input. Errors come back short ({ error, line, column }); pass verbose: true for the full exception.",
  inputSchema: {
    expression: z.string().min(1),
    verbose: z
      .boolean()
      .default(false)
      .describe("On a JavaScript error, include the full CDP exception details. Off by default: errors come back as { error, line, column }."),
    tabId: optionalTabId,
  },
});

registerBrowserTool("browser_open", {
  title: "Open or reuse a Chrome tab",
  description:
    "Open a URL inside this agent's own tab group, reusing a tab this agent already owns on that " +
    "URL or that site before creating one. Tabs belonging to the user or to another agent are " +
    "never reused, so this is always safe to call. " +
    "Use this instead of browser_new_tab unless the user explicitly asks for a separate tab.",
  inputSchema: {
    url: z.string().url(),
    reuseExisting: z.boolean().default(true),
    reuseSiteTab: z.boolean().default(true),
    attach: z.boolean().default(true),
    active: z
      .boolean()
      .default(false)
      .describe("Bring the tab to the foreground. Keep false unless the user explicitly asks to see it."),
    timeoutMs: z.number().int().min(500).max(60_000).default(20_000),
  },
});

registerBrowserTool("browser_new_tab", {
  title: "Open a Chrome tab",
  description:
    "Always open a separate tab and attach it to this agent's own tab group by default. " +
    "Prefer browser_open unless the user explicitly needs another tab.",
  inputSchema: {
    url: z.string().url().default("https://example.com"),
    attach: z.boolean().default(true),
    active: z
      .boolean()
      .default(false)
      .describe("Bring the new tab to the foreground. Keep false for normal background work."),
    timeoutMs: z.number().int().min(500).max(60_000).default(20_000),
  },
});

registerBrowserTool("browser_close_tab", {
  title: "Close an attached tab",
  description: "Close one of your tabs when you are finished with it. Tabs outside your group cannot be closed.",
  inputSchema: { tabId: optionalTabId },
});

const transport = new StdioServerTransport();
await server.connect(transport);
