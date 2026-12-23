const NATIVE_HOST_NAME = "com.local.latch";
const REF_ATTRIBUTE = "data-latch-ref";
const MAX_ACTIVITY = 80;
const MAX_CONSOLE_MESSAGES = 500;
const MAX_NETWORK_ENTRIES = 500;
const LATCH_CURSOR_ELEMENT_ID = "__latch_cursor__";

// --- Agent identity -------------------------------------------------------
// Every request carries the name of the agent that issued it. That name is the
// title of the Chrome tab group the agent's tabs live in, so any number of
// agents can share one Chrome profile and stay visually separated.
// These helpers mirror server/agent-identity.js, which this file cannot import.
const DEFAULT_AGENT_NAME = "Agent";
const MAX_AGENT_NAME_LENGTH = 24;
const GROUP_COLORS = ["blue", "cyan", "green", "grey", "orange", "pink", "purple", "red", "yellow"];
const KNOWN_AGENT_COLORS = {
  "claude code": "purple",
  codex: "cyan",
  gemini: "blue",
  cursor: "orange",
  deepseek: "green",
  hermes: "yellow",
};

// When two sessions want the same name, the second one takes the base name
// plus a callsign: "Claude Code" becomes "Claude Nova". Mirrors
// server/agent-identity.js.
const AGENT_CALLSIGNS = [
  "Nova", "Orion", "Vega", "Atlas", "Echo", "Zephyr", "Onyx", "Quasar",
  "Lynx", "Kodiak", "Falcon", "Cobalt", "Ember", "Sable", "Vertex", "Halo",
  "Rogue", "Titan", "Drift", "Prism", "Comet", "Saber", "Aurora", "Flint",
];

function hashString(value) {
  const key = String(value ?? "");
  let hash = 0;
  for (let i = 0; i < key.length; i++) hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
  return hash;
}

/** The nth callsign variant of a name, keeping the first word as the brand. */
function callsignName(baseName, index) {
  const root = String(baseName ?? "").trim().split(/\s+/)[0] || DEFAULT_AGENT_NAME;
  const size = AGENT_CALLSIGNS.length;
  const callsign = AGENT_CALLSIGNS[((Math.trunc(index) % size) + size) % size];
  const roomForRoot = MAX_AGENT_NAME_LENGTH - callsign.length - 1;
  return `${root.slice(0, Math.max(1, roomForRoot))} ${callsign}`;
}

/** Session ids are opaque; keep them short and single-line. */
function normalizeSessionId(raw) {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/\s+/g, " ").trim();
  return cleaned ? cleaned.slice(0, 64) : null;
}

function normalizeAgentName(raw) {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/\s+/g, " ").trim();
  if (!cleaned) return null;
  return cleaned.slice(0, MAX_AGENT_NAME_LENGTH);
}

function colorForAgent(name) {
  const key = String(name ?? "").trim().toLowerCase();
  if (KNOWN_AGENT_COLORS[key]) return KNOWN_AGENT_COLORS[key];
  return GROUP_COLORS[hashString(key) % GROUP_COLORS.length];
}

// The on-page overlay is tinted with the same colour as the agent's Chrome tab
// group, so the glow, pointer and footer all agree with the group tab strip.
// Values are the RGB triples of Chrome's own tab-group palette, kept as bare
// components so the injected CSS can build rgba() at any alpha it needs.
const GROUP_COLOR_RGB = {
  blue: "26,115,232",
  cyan: "0,123,131",
  green: "24,128,56",
  grey: "95,99,104",
  orange: "232,113,10",
  pink: "208,24,132",
  purple: "161,66,244",
  red: "217,48,37",
  yellow: "249,171,0",
};

function accentRgbForAgent(name) {
  return GROUP_COLOR_RGB[colorForAgent(name)] ?? GROUP_COLOR_RGB.grey;
}

// What an agent is doing right now, as an emoji plus one word. The pair is shown
// in two places: appended to the agent's Chrome tab group title, so the tab strip
// reports live progress, and on the on-page cursor badge.
const AGENT_STATUSES = {
  idle: { glyph: "\u{1F4A4}", word: "Idle" },
  connected: { glyph: "\u{1F517}", word: "Connected" },
  working: { glyph: "\u23F3", word: "Working" },
  navigating: { glyph: "\u{1F9ED}", word: "Navigating" },
  reading: { glyph: "\u{1F441}\uFE0F", word: "Reading" },
  scrolling: { glyph: "\u{1F4DC}", word: "Scrolling" },
  clicking: { glyph: "\u{1F446}", word: "Clicking" },
  typing: { glyph: "\u2328\uFE0F", word: "Typing" },
  waiting: { glyph: "\u23F1\uFE0F", word: "Waiting" },
  done: { glyph: "\u2705", word: "Done" },
  error: { glyph: "\u26A0\uFE0F", word: "Error" },
};

// Older, verb-shaped names used by the on-page cursor call sites.
const STATUS_ALIASES = {
  click: "clicking",
  type: "typing",
  key: "typing",
  navigate: "navigating",
  read: "reading",
  scroll: "scrolling",
  wait: "waiting",
};

function statusKey(status) {
  const raw = String(status ?? "").toLowerCase();
  const resolved = STATUS_ALIASES[raw] ?? raw;
  return AGENT_STATUSES[resolved] ? resolved : "working";
}

function statusInfo(status) {
  return AGENT_STATUSES[statusKey(status)];
}

// --- Tab group titles -----------------------------------------------------
// A Latch group is titled "<agent> \u00B7 <emoji> <word>". The agent name is
// always the part before the separator, so every place that used to compare a
// group title to an agent name parses it back out instead.
const STATUS_SEPARATOR = " \u00B7 ";

function groupTitleFor(agent, status) {
  const info = statusInfo(status);
  return `${agent}${STATUS_SEPARATOR}${info.glyph} ${info.word}`;
}

/** The agent named by a group title, whether or not it carries a status suffix. */
function agentFromGroupTitle(title) {
  if (typeof title !== "string") return null;
  const index = title.indexOf(STATUS_SEPARATOR);
  const name = (index === -1 ? title : title.slice(0, index)).trim();
  return name || null;
}

/** The agent named by a group title, but only if we have seen it this session. */
function knownAgentFromGroupTitle(title) {
  const agent = agentFromGroupTitle(title);
  return agent && knownAgents.has(agent) ? agent : null;
}

const attachedTabs = new Set();
const attachingTabs = new Map();
// `${windowId}::${agent}` -> groupId for the group that agent owns in that window.
const agentGroupsByKey = new Map();
// Grouping is serialized per window so two agents cannot race on the same window.
const agentGroupQueuesByWindow = new Map();
const tabAgents = new Map();
// Agents seen this session. Only groups titled after one of these are adopted,
// so the user's own tab groups are never hijacked.
const knownAgents = new Set();
// agent -> status key, the second half of that agent's tab group title.
const agentStatuses = new Map();
// Session id -> { name, requested, lastSeen }. Two agents that ask for the same
// name are separated here: the first keeps it, the next gets a callsign.
const agentSessions = new Map();
const cursorPositions = new Map();
const requestedDetachReasons = new Map();
const consoleMessages = new Map();
const networkEntries = new Map();
const activity = [];
let nativePort = null;
let reconnectTimer = null;
function recordActivity(kind, message, details = {}) {
  activity.unshift({
    kind,
    message,
    details,
    timestamp: new Date().toISOString(),
  });
  activity.splice(MAX_ACTIVITY);
  chrome.runtime.sendMessage({ type: "activity_updated" }).catch(() => {});
}

/** Nudge the popup to re-read state; it is closed most of the time, so failures are normal. */
function broadcastStateUpdate() {
  chrome.runtime.sendMessage({ type: "state_updated" }).catch(() => {});
}

function setConnectionBadge(connected) {
  chrome.action.setBadgeText({ text: connected ? "ON" : "" }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ color: "#10a37f" }).catch(() => {});
}

function connectNativeHost() {
  if (nativePort) {
    return;
  }
  clearTimeout(reconnectTimer);

  try {
    nativePort = chrome.runtime.connectNative(NATIVE_HOST_NAME);
    nativePort.onMessage.addListener(handleNativeMessage);
    nativePort.onDisconnect.addListener(() => {
      const message = chrome.runtime.lastError?.message ?? "Native host disconnected";
      nativePort = null;
      setConnectionBadge(false);
      recordActivity("connection", message);
      broadcastStateUpdate();
      reconnectTimer = setTimeout(connectNativeHost, 2_000);
    });
  } catch (error) {
    nativePort = null;
    setConnectionBadge(false);
    recordActivity("error", `Could not connect to native host: ${error.message}`);
    reconnectTimer = setTimeout(connectNativeHost, 2_000);
  }
}

function handleNativeMessage(message) {
  if (message?.type === "host_ready") {
    setConnectionBadge(true);
    recordActivity("connection", "Browser bridge connected");
    broadcastStateUpdate();
    return;
  }

  if (message?.type !== "bridge_request" || typeof message.id !== "string") {
    return;
  }

  dispatchBrowserCommand(message.method, message.params ?? {})
    .then((result) => {
      nativePort?.postMessage({ type: "bridge_response", id: message.id, result });
    })
    .catch((error) => {
      nativePort?.postMessage({
        type: "bridge_response",
        id: message.id,
        error: {
          code: error.code ?? "BROWSER_ERROR",
          message: error.message ?? String(error),
          details: error.details,
        },
      });
    });
}

function browserError(code, message, details) {
  const error = new Error(message);
  error.code = code;
  error.details = details;
  return error;
}

function originForUrl(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.origin;
    }
    if (parsed.protocol === "file:") {
      return "file://";
    }
  } catch {
    return null;
  }
  return null;
}

function isControllableUrl(url) {
  return originForUrl(url) !== null;
}

async function currentTab() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tab ?? null;
}

function groupKey(windowId, agent) {
  return `${windowId}::${agent}`;
}

function rememberAgent(agent) {
  if (agent) knownAgents.add(agent);
}

// --- Session names --------------------------------------------------------
// A session is considered live while it is being used, or for as long as it
// still holds attached tabs. Once it is neither, its name is released so the
// next agent of that type can take the plain name back.
const SESSION_IDLE_MS = 30 * 60 * 1_000;
const SESSION_STORAGE_KEY = "latchAgentSessions";
let sessionsHydrated = null;

/** Reload the session table after a service-worker restart. */
function hydrateAgentSessions() {
  sessionsHydrated ??= chrome.storage.session
    .get(SESSION_STORAGE_KEY)
    .then((stored) => {
      for (const [id, entry] of Object.entries(stored?.[SESSION_STORAGE_KEY] ?? {})) {
        if (!entry?.name || agentSessions.has(id)) continue;
        agentSessions.set(id, entry);
        // Restoring these also lets group adoption work again after a restart.
        knownAgents.add(entry.name);
      }
    })
    .catch(() => {
      // Storage is unavailable; names are still resolved, just not remembered.
    });
  return sessionsHydrated;
}

// lastSeen changes on every command, so the table is flushed on a timer rather
// than on each write. Claiming a name always flushes immediately.
const SESSION_PERSIST_INTERVAL_MS = 30 * 1_000;
let sessionsPersistedAt = 0;

function persistAgentSessions({ force = false } = {}) {
  if (!force && Date.now() - sessionsPersistedAt < SESSION_PERSIST_INTERVAL_MS) return;
  sessionsPersistedAt = Date.now();
  chrome.storage.session
    .set({ [SESSION_STORAGE_KEY]: Object.fromEntries(agentSessions) })
    .catch(() => {});
}

function agentHoldsAttachedTab(name) {
  for (const [tabId, owner] of tabAgents.entries()) {
    if (owner === name && attachedTabs.has(tabId)) return true;
  }
  return false;
}

/**
 * Whether `name` is available to `session`. A name held by a session that has
 * gone quiet and owns no tabs is reclaimed rather than blocking forever.
 */
function nameIsAvailable(name, session) {
  for (const [id, entry] of agentSessions.entries()) {
    if (id === session || entry.name !== name) continue;
    if (Date.now() - (entry.lastSeen ?? 0) < SESSION_IDLE_MS || agentHoldsAttachedTab(name)) {
      return false;
    }
    agentSessions.delete(id);
  }
  return true;
}

/**
 * The first free callsign variant of `requested`, seeded by the session id.
 * Prefers a variant whose tab group colour is not already on screen, so two
 * sessions of one agent are told apart by colour as well as by name. With more
 * live agents than Chrome has colours, some reuse is unavoidable.
 */
function availableVariant(requested, session) {
  const start = hashString(session);
  const takenColors = new Set([colorForAgent(requested)]);
  for (const [id, entry] of agentSessions.entries()) {
    if (id !== session) takenColors.add(colorForAgent(entry.name));
  }

  const fallbacks = [];
  for (let offset = 0; offset < AGENT_CALLSIGNS.length; offset++) {
    const candidate = callsignName(requested, start + offset);
    if (!nameIsAvailable(candidate, session)) continue;
    if (!takenColors.has(colorForAgent(candidate))) return candidate;
    fallbacks.push(candidate);
  }
  if (fallbacks.length) return fallbacks[0];
  // Every callsign is in use, which takes 24 concurrent sessions of one agent.
  for (let n = 2; ; n++) {
    const candidate = normalizeAgentName(`${requested} ${n}`);
    if (nameIsAvailable(candidate, session)) return candidate;
  }
}

/**
 * The name this session actually gets. The first session to ask for a name
 * keeps it; a later session asking for the same one is given a callsign, so two
 * Claude Code windows show up as "Claude Code" and "Claude Nova" rather than
 * sharing a single tab group.
 */
function claimAgentName(requested, session) {
  // Keyed by session *and* requested name, so one session that renames itself
  // and two processes that happen to share a session id never fight over one
  // entry.
  const key = `${session ?? "anonymous"}::${requested}`;
  const existing = agentSessions.get(key);
  // A session that keeps asking for the same name keeps the name it was given.
  if (existing) {
    existing.lastSeen = Date.now();
    rememberAgent(existing.name);
    persistAgentSessions();
    return existing.name;
  }

  const name = nameIsAvailable(requested, key) ? requested : availableVariant(requested, key);
  agentSessions.set(key, { name, requested, lastSeen: Date.now() });
  rememberAgent(name);
  persistAgentSessions({ force: true });
  if (name !== requested) {
    recordActivity(
      "agent",
      `“${requested}” is already in use, so this session is “${name}”`,
      { requested, name },
    );
    broadcastStateUpdate();
  }
  return name;
}

function statusForAgent(agent) {
  return agentStatuses.get(agent) ?? "idle";
}

/** Rewrite the title of every group this agent owns, in every window. */
async function retitleAgentGroups(agent) {
  const title = groupTitleFor(agent, statusForAgent(agent));
  const suffix = `::${agent}`;
  const updates = [];
  for (const [key, groupId] of agentGroupsByKey.entries()) {
    if (!key.endsWith(suffix)) continue;
    updates.push(
      chrome.tabGroups.update(groupId, { title }).catch(() => {
        // The group was closed between the lookup and the update.
        if (agentGroupsByKey.get(key) === groupId) agentGroupsByKey.delete(key);
      }),
    );
  }
  await Promise.allSettled(updates);
}

/** Move an agent to a new status and repaint its tab groups. */
function setAgentStatus(agent, status) {
  if (!agent) return;
  const next = statusKey(status);
  if (agentStatuses.get(agent) === next) return;
  agentStatuses.set(agent, next);
  void retitleAgentGroups(agent);
  broadcastStateUpdate();
}

/** Every agent that owns a group or has a status, with its emoji and word. */
function statusSummary() {
  const summary = {};
  for (const agent of new Set([...agentStatuses.keys(), ...tabAgents.values()])) {
    const status = statusForAgent(agent);
    const info = statusInfo(status);
    summary[agent] = { status, glyph: info.glyph, word: info.word };
  }
  return summary;
}

function agentForGroupId(groupId) {
  if (typeof groupId !== "number" || groupId < 0) return null;
  for (const [key, id] of agentGroupsByKey.entries()) {
    if (id === groupId) return key.slice(key.indexOf("::") + 2);
  }
  return null;
}

/** The agent whose group a tab currently sits in, from the group alone. */
async function agentOwningGroup(tab) {
  if (typeof tab?.groupId !== "number" || tab.groupId < 0) return null;
  const byId = agentForGroupId(tab.groupId);
  if (byId) return byId;
  try {
    return knownAgentFromGroupTitle((await chrome.tabGroups.get(tab.groupId)).title);
  } catch {
    // The group disappeared while it was being inspected.
    return null;
  }
}

/**
 * Which agent owns a tab. The tab's group decides, so a tab dragged from one
 * agent's group to another changes hands instead of keeping a stale claim, and
 * ownership survives a service-worker restart, which empties `tabAgents`.
 * Only an ungrouped tab falls back to the recorded owner, because grouping can
 * legitimately fail for pinned and otherwise special tabs.
 */
async function agentForTab(tab) {
  if (!tab?.id) return null;
  const byGroup = await agentOwningGroup(tab);
  if (byGroup) {
    tabAgents.set(tab.id, byGroup);
    return byGroup;
  }
  // Sitting in a group that belongs to no agent means the tab has left every
  // agent workspace, whoever used to hold it.
  if (typeof tab.groupId === "number" && tab.groupId >= 0) return null;
  return tabAgents.get(tab.id) ?? null;
}

async function getAgentGroup(groupId, windowId, agent) {
  if (typeof groupId !== "number" || groupId < 0) {
    return null;
  }
  try {
    const group = await chrome.tabGroups.get(groupId);
    if (group.windowId === windowId && agentFromGroupTitle(group.title) === agent) {
      return group;
    }
  } catch {
    // The group was removed while it was being inspected.
  }
  return null;
}

async function placeTabInAgentGroup(tabId, agent) {
  const tab = await chrome.tabs.get(tabId);
  // Brave crashes outright when a tab in a window.open() popup is grouped
  // (brave/brave-browser#59347). Popups stay ungrouped; the recorded owner
  // keeps them reachable by the agent whose tab opened them.
  if ((await chrome.windows.get(tab.windowId)).type !== "normal") {
    tabAgents.set(tabId, agent);
    return null;
  }

  const key = groupKey(tab.windowId, agent);
  let group = await getAgentGroup(agentGroupsByKey.get(key), tab.windowId, agent);

  if (!group) {
    group = await getAgentGroup(tab.groupId, tab.windowId, agent);
  }

  if (!group) {
    // Titles carry a status suffix, so an exact title query cannot be used.
    const groups = await chrome.tabGroups.query({ windowId: tab.windowId });
    group = groups.find((candidate) => agentFromGroupTitle(candidate.title) === agent) ?? null;
  }

  const groupId = group
    ? await chrome.tabs.group({ tabIds: [tabId], groupId: group.id })
    : await chrome.tabs.group({ tabIds: [tabId] });

  await chrome.tabGroups.update(groupId, {
    title: groupTitleFor(agent, statusForAgent(agent)),
    color: colorForAgent(agent),
    collapsed: false,
  });
  agentGroupsByKey.set(key, groupId);
  tabAgents.set(tabId, agent);
  return groupId;
}

async function ensureAgentGroup(tabId, agent) {
  const { windowId } = await chrome.tabs.get(tabId);
  const previous = agentGroupQueuesByWindow.get(windowId) ?? Promise.resolve();
  const operation = previous.catch(() => {}).then(() => placeTabInAgentGroup(tabId, agent));
  agentGroupQueuesByWindow.set(windowId, operation);
  try {
    return await operation;
  } finally {
    if (agentGroupQueuesByWindow.get(windowId) === operation) {
      agentGroupQueuesByWindow.delete(windowId);
    }
  }
}

async function removeFromAgentGroup(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (await agentForTab(tab)) {
      await chrome.tabs.ungroup(tabId);
    }
  } catch {
    // Closing, pinned, and concurrently moved tabs need no further cleanup.
  }
}

async function clearTabOwnership(tabId, reason) {
  const wasAttached = attachedTabs.delete(tabId);
  pendingDialogs.delete(tabId);
  cursorPositions.delete(tabId);
  lastScreenshots.delete(tabId);
  consoleMessages.delete(tabId);
  networkEntries.delete(tabId);
  await removeFromAgentGroup(tabId);
  tabAgents.delete(tabId);
  if (wasAttached && reason) {
    recordActivity("detach", reason, { tabId });
  }
}

// --- The group lock -------------------------------------------------------
// Attached tabs are global state, so a name alone does not keep two sessions
// apart: both reach for "the active attached tab" and end up driving — and
// regrouping — each other's tabs, which collapses two agents into one group.
// The tab group is therefore the boundary an agent works inside. A tab is
// workable by an agent only while it sits in that agent's group, and the group
// is the record of ownership rather than a map kept alongside it, so the user
// moving a tab between groups moves it between agents.

/** Whether a session holding `name` has been active recently enough to matter. */
function agentIsLive(name) {
  for (const entry of agentSessions.values()) {
    if (entry.name === name && Date.now() - (entry.lastSeen ?? 0) < SESSION_IDLE_MS) return true;
  }
  return false;
}

/** The agent whose group holds this tab, or null when no agent's does. */
async function ownerOfTab(tabId) {
  try {
    // Deliberately not short-circuited on `tabAgents`: the tab's group is what
    // decides, and the cache is exactly what goes stale when a tab is moved.
    return await agentForTab(await chrome.tabs.get(tabId));
  } catch {
    return tabAgents.get(tabId) ?? null;
  }
}

/**
 * The owner standing between `agent` and a tab, or null when the tab is free to
 * use. A tab whose owner has gone quiet is not defended, so an abandoned
 * session never strands its tabs.
 */
async function blockingOwner(tabId, agent) {
  if (!agent) return null;
  const owner = await ownerOfTab(tabId);
  if (!owner || owner === agent || !agentIsLive(owner)) return null;
  return owner;
}

function foreignTabError(tabId, owner) {
  return browserError(
    "TAB_NOT_IN_YOUR_GROUP",
    owner
      ? `Tab ${tabId} is in the “${owner}” tab group. Work only inside your own group: open your own tab with browser_open.`
      : `Tab ${tabId} is not in your tab group. Work only inside your own group: open your own tab with browser_open.`,
  );
}

/**
 * The tab a command acts on, which is always one inside the caller's own group.
 * Passing no agent skips the check, for the popup and for Latch's own internal
 * cleanup, which act on the user's behalf rather than an agent's.
 */
async function resolveAttachedTabId(requestedTabId, agent = null) {
  if (requestedTabId !== undefined && requestedTabId !== null) {
    if (!attachedTabs.has(requestedTabId)) {
      throw browserError(
        "TAB_NOT_ATTACHED",
        `Tab ${requestedTabId} is not attached. Attach it from the Latch toolbar popup first.`,
      );
    }
    if (agent) {
      const owner = await ownerOfTab(requestedTabId);
      if (owner !== agent) throw foreignTabError(requestedTabId, owner);
    }
    return requestedTabId;
  }

  const usable = [];
  for (const tabId of attachedTabs) {
    if (!agent || (await ownerOfTab(tabId)) === agent) usable.push(tabId);
  }

  const activeTab = await currentTab();
  if (activeTab && usable.includes(activeTab.id)) {
    return activeTab.id;
  }
  if (usable.length === 1) {
    return usable[0];
  }
  throw browserError(
    "NO_ACTIVE_ATTACHED_TAB",
    usable.length
      ? "Several tabs in your group are attached. Pass the tabId of the one to use."
      : "Your tab group has no attached tab. Open one with browser_open and work inside your group.",
  );
}

// While a JavaScript dialog is open these hang until it is answered, so they
// fail fast with DIALOG_OPEN instead.
const BLOCKED_BY_DIALOG = /^(Runtime\.(evaluate|callFunctionOn)|Input\.|DOM\.)/;

async function sendDebuggerCommand(tabId, method, params = {}) {
  if (pendingDialogs.has(tabId) && BLOCKED_BY_DIALOG.test(method)) throw dialogOpenError(tabId);
  return chrome.debugger.sendCommand({ tabId }, method, params);
}

async function attachTabOnce(requestedTabId, agent = DEFAULT_AGENT_NAME, { takeover = false } = {}) {
  const tabId = requestedTabId ?? (await currentTab())?.id;
  if (!tabId) {
    throw browserError("TAB_NOT_FOUND", "No active Chrome tab was found.");
  }

  const tab = await chrome.tabs.get(tabId);
  if (!isControllableUrl(tab.url)) {
    throw browserError("UNSUPPORTED_PAGE", "Chrome internal pages and extension pages cannot be controlled.");
  }
  // Attaching regroups the tab and rewrites its owner, so it is the point where
  // one agent would otherwise pull another agent's tab into its own group.
  if (!takeover) {
    const owner = await blockingOwner(tabId, agent);
    if (owner) throw foreignTabError(tabId, owner);
  }
  if (!attachedTabs.has(tabId)) {
    try {
      await chrome.debugger.attach({ tabId }, "1.3");
    } catch (error) {
      if (!String(error.message).includes("Another debugger")) {
        throw error;
      }
      throw browserError("DEBUGGER_BUSY", "Another extension or DevTools is already debugging this tab.");
    }
    attachedTabs.add(tabId);
    consoleMessages.set(tabId, []);
    networkEntries.set(tabId, new Map());

    await Promise.allSettled([
      sendDebuggerCommand(tabId, "Page.enable"),
      sendDebuggerCommand(tabId, "Runtime.enable"),
      sendDebuggerCommand(tabId, "Log.enable"),
      sendDebuggerCommand(tabId, "Network.enable"),
    ]);
    await installUserActivityWatch(tabId);

    recordActivity("attach", `Attached “${tab.title || tab.url}”`, { tabId, url: tab.url });
  }

  let groupId = null;
  tabAgents.set(tabId, agent);
  try {
    groupId = await ensureAgentGroup(tabId, agent);
  } catch {
    // Pinned and special tabs cannot always be grouped. Control still works,
    // and the recorded owner above keeps the tab reachable by its own agent.
  }

  const current = await chrome.tabs.get(tabId);
  await showLatchCursor(tabId, {
    x: 28,
    y: 28,
    agent,
    label: `${agent} · Connected`,
    status: "connected",
    durationMs: 1_150,
  });
  return { tabId, title: current.title, url: current.url, attached: true, agent, groupId };
}

async function attachTab(requestedTabId, agent = DEFAULT_AGENT_NAME, { takeover = false } = {}) {
  const tabId = requestedTabId ?? (await currentTab())?.id;
  if (!tabId) {
    throw browserError("TAB_NOT_FOUND", "No active Chrome tab was found.");
  }
  const existing = attachingTabs.get(tabId);
  if (existing) {
    // An attach already in flight has no recorded owner yet, so the pending
    // agent is what a second agent has to be checked against.
    if (!takeover && existing.agent !== agent && agentIsLive(existing.agent)) {
      throw foreignTabError(tabId, existing.agent);
    }
    return existing.operation;
  }
  rememberAgent(agent);
  setAgentStatus(agent, "connected");
  const operation = attachTabOnce(tabId, agent, { takeover });
  attachingTabs.set(tabId, { agent, operation });
  try {
    return await operation;
  } finally {
    if (attachingTabs.get(tabId)?.operation === operation) {
      attachingTabs.delete(tabId);
    }
  }
}

async function detachTab(requestedTabId, reason = "Detached by user", agent = null) {
  const tabId = requestedTabId ?? (await resolveAttachedTabId(undefined, agent));
  if (agent) {
    const owner = await ownerOfTab(tabId);
    if (owner !== agent) throw foreignTabError(tabId, owner);
  }
  if (attachedTabs.has(tabId)) {
    requestedDetachReasons.set(tabId, reason);
    await removeLatchCursor(tabId);
    await chrome.debugger.detach({ tabId }).catch(() => {});
  }
  const owner = tabAgents.get(tabId) ?? null;
  await clearTabOwnership(tabId, reason);
  requestedDetachReasons.delete(tabId);
  // Detaching from the popup never reaches dispatchBrowserCommand, so the
  // owning agent is stood down here instead.
  if (owner && ![...tabAgents.entries()].some(([id, name]) => name === owner && attachedTabs.has(id))) {
    setAgentStatus(owner, "idle");
  }
  return { tabId, attached: false };
}

/**
 * One line for a thrown JavaScript value: "TypeError: Failed to fetch", not the
 * ~40-line CDP exception object. The description's first line is the message;
 * the rest is a stack the caller rarely needs.
 */
function summarizeException(details) {
  const exception = details?.exception;
  const description =
    exception?.description ??
    (exception?.value !== undefined ? `Uncaught ${JSON.stringify(exception.value)}` : null) ??
    details?.text ??
    "JavaScript error";
  return String(description).split("\n")[0].trim();
}

async function evaluate(tabId, expression, { awaitPromise = false, verbose = false, pageCode = false } = {}) {
  const response = await raceDialog(
    tabId,
    sendDebuggerCommand(tabId, "Runtime.evaluate", {
      expression,
      awaitPromise,
      returnByValue: true,
      userGesture: true,
    }),
  );
  if (response.dialogOpened) throw dialogOpenError(tabId);
  if (response.exceptionDetails) {
    const details = response.exceptionDetails;
    const message = summarizeException(details);
    const structured = message.indexOf("__LATCH__");
    if (structured !== -1) {
      const parsed = JSON.parse(message.slice(structured + "__LATCH__".length));
      throw browserError(parsed.code, parsed.message, parsed.details ?? undefined);
    }
    // Latch's own page helpers throw plain messages ("Element not found: ...")
    // whose line numbers point into generated code, so only an agent's own
    // expression gets a position. The full CDP object only on request.
    const position = pageCode
      ? { line: (details.lineNumber ?? 0) + 1, column: (details.columnNumber ?? 0) + 1 }
      : {};
    throw browserError(
      "JAVASCRIPT_ERROR",
      pageCode ? message : message.replace(/^(Uncaught )?Error: /, ""),
      verbose ? { ...position, exceptionDetails: details } : pageCode ? position : undefined,
    );
  }
  return response.result?.value;
}

function functionExpression(fn, ...args) {
  // JSON.stringify(undefined) returns undefined (rather than the string
  // "undefined"). Joining it into an argument list creates `(,value)`,
  // which prevents optional parameters from reaching the page helper.
  const serializedArgs = args.map((argument) => {
    const serialized = JSON.stringify(argument);
    return serialized === undefined ? "undefined" : serialized;
  });
  // Page helpers normally stop at a shadow-root boundary. Modern web apps
  // increasingly put their real controls there (LinkedIn's post composer is
  // one example), so every injected page function gets shadow-aware query and
  // text helpers. Closed roots remain intentionally inaccessible. Latch's own
  // cursor root is skipped so it never appears in snapshots or wait results.
  return `(() => {
    // Open shadow roots and same-origin iframe documents, in document order.
    const __latchOpenRoots = () => {
      const roots = [document];
      for (let index = 0; index < roots.length; index += 1) {
        for (const element of roots[index].querySelectorAll("*")) {
          if (element.shadowRoot && element.dataset?.latchCursor !== "true") {
            roots.push(element.shadowRoot);
          }
          if (element.tagName === "IFRAME" || element.tagName === "FRAME") {
            try {
              if (element.contentDocument) roots.push(element.contentDocument);
            } catch {
              // Cross-origin: not reachable from here.
            }
          }
        }
      }
      return roots;
    };
    // Structured errors: evaluate() turns these into { code, message, details }.
    const __latchFail = (code, message, details) => {
      throw new Error("__LATCH__" + JSON.stringify({ code, message, details }));
    };
    // An element's rect in top-level viewport CSS pixels, through iframes.
    const __latchViewportRect = (element) => {
      const rect = element.getBoundingClientRect();
      let left = rect.left;
      let top = rect.top;
      let view = element.ownerDocument?.defaultView;
      while (view && view !== window && view.frameElement) {
        const frame = view.frameElement;
        const frameRect = frame.getBoundingClientRect();
        left += frameRect.left + frame.clientLeft;
        top += frameRect.top + frame.clientTop;
        view = frame.ownerDocument?.defaultView;
      }
      return { left, top, width: rect.width, height: rect.height, right: left + rect.width, bottom: top + rect.height };
    };
    const __latchInFrame = (element) => element.ownerDocument !== document;
    const __latchStyle = (element) => (element.ownerDocument?.defaultView ?? window).getComputedStyle(element);
    const __latchText = (value, limit = 80) => String(value ?? "").replace(/\\s+/g, " ").trim().slice(0, limit);
    const __latchName = (element) => {
      if (element.getAttribute("aria-label")) return __latchText(element.getAttribute("aria-label"));
      if (element.labels?.length) return __latchText([...element.labels].map((label) => label.innerText).join(" "));
      return __latchText(
        element.alt || element.title || element.placeholder || element.innerText ||
          (element.type === "password" ? "" : element.value) || "",
      );
    };
    const __latchRole = (element) => element.getAttribute("role") || element.tagName.toLowerCase();
    // Refs stay with their element for the life of the document: a new
    // snapshot never hands an old ref to a different element. Each ref's
    // fingerprint (tag, role, name) is checked whenever it is used.
    const __latchRefs = () => (window[Symbol.for("latch.refs")] ??= { next: 0, nextScroller: 0, prints: new Map() });
    const __latchPrint = (element) => ({ tag: element.tagName.toLowerCase(), role: __latchRole(element), name: __latchName(element) });
    const __latchWords = (name) => new Set(String(name).toLowerCase().split(/[^\\p{L}\\p{N}]+/u).filter((word) => word.length >= 3));
    const __latchSamePrint = (a, b) => {
      if (a.tag !== b.tag || a.role !== b.role) return false;
      if (!a.name || !b.name || a.name === b.name) return true;
      const words = __latchWords(a.name);
      return [...__latchWords(b.name)].some((word) => words.has(word));
    };
    const __latchDescribe = (print) => print ? \`\${print.role} "\${print.name}"\` : "an element";
    const __latchFind = (target, refAttribute) => {
      if (target?.ref) {
        const element = querySelectorDeep(\`[\${refAttribute}="\${CSS.escape(target.ref)}"]\`);
        const registry = __latchRefs();
        const known = registry.prints.get(target.ref);
        if (element && (!known || __latchSamePrint(known, __latchPrint(element)))) return element;
        // Stale: say so, and offer the closest element that is still there.
        let suggestion = null;
        if (known) {
          let bestScore = 0;
          for (const candidate of querySelectorAllDeep(known.tag)) {
            const print = __latchPrint(candidate);
            if (print.role !== known.role) continue;
            const score = print.name === known.name ? 3 : __latchSamePrint(known, print) ? 2 : 0;
            if (score > bestScore) {
              bestScore = score;
              suggestion = candidate;
            }
          }
        }
        let suggested;
        if (suggestion) {
          let ref = suggestion.getAttribute(refAttribute);
          if (!ref || !registry.prints.has(ref)) {
            ref = "e" + ++registry.next;
            suggestion.setAttribute(refAttribute, ref);
          }
          registry.prints.set(ref, __latchPrint(suggestion));
          suggested = { ref, ...__latchPrint(suggestion) };
        }
        __latchFail(
          "STALE_REF",
          (element
            ? \`Ref \${target.ref} now names a different element (\${__latchDescribe(__latchPrint(element))}, was \${__latchDescribe(known)}).\`
            : known
              ? \`Ref \${target.ref} is stale: \${__latchDescribe(known)} is no longer on the page.\`
              : \`Ref \${target.ref} is not on this page; it may be from before a navigation.\`) +
            (suggested ? \` Best current match: \${suggested.ref} \${__latchDescribe(suggested)}.\` : "") +
            " Take a new snapshot.",
          { ref: target.ref, was: known, suggestion: suggested },
        );
      }
      if (!target?.selector) __latchFail("INVALID_TARGET", "Provide an element ref from browser_snapshot or a CSS selector.");
      const element = querySelectorDeep(target.selector);
      if (!element) __latchFail("ELEMENT_NOT_FOUND", \`Element not found: \${target.selector}\`);
      return element;
    };
    const querySelectorAllDeep = (selector) => {
      const matches = [];
      for (const root of __latchOpenRoots()) matches.push(...root.querySelectorAll(selector));
      return matches;
    };
    const querySelectorDeep = (selector) => querySelectorAllDeep(selector)[0] ?? null;
    const innerTextDeep = () => __latchOpenRoots().map((root) => {
      if (root === document) return document.body?.innerText ?? "";
      return [...(root.children ?? [])]
        .filter((element) => !["STYLE", "SCRIPT", "TEMPLATE"].includes(element.tagName))
        .map((element) => element.innerText ?? element.textContent ?? "")
        .join("\\n");
    }).filter(Boolean).join("\\n");
    return (${fn.toString()})(${serializedArgs.join(",")});
  })()`;
}

function renderLatchCursor(elementId, state) {
  const accent = String(state.accent || "16,163,127");
  let host = document.getElementById(elementId);
  let created = false;
  if (!host || host.dataset.latchCursor !== "true") {
    host = document.createElement("div");
    host.id = elementId;
    host.dataset.latchCursor = "true";
    host.setAttribute("aria-hidden", "true");
    // Set through the CSSOM, with !important: a strict style-src CSP does not
    // block it, and page rules such as `div { transform: ... }` cannot reach it.
    const hostStyle = {
      all: "initial",
      position: "fixed",
      inset: "0",
      margin: "0",
      padding: "0",
      border: "0",
      width: "100vw",
      height: "100vh",
      "max-width": "none",
      "max-height": "none",
      background: "transparent",
      "z-index": "2147483647",
      "pointer-events": "none",
      overflow: "hidden",
      contain: "layout style",
      display: "block",
      visibility: "visible",
    };
    for (const [name, value] of Object.entries(hostStyle)) host.style.setProperty(name, value, "important");
    // A manual popover lives in the top layer: above modal <dialog>s and
    // fullscreen elements, and positioned against the viewport even when the
    // page puts a transform or filter on <html>.
    if (typeof host.showPopover === "function") host.setAttribute("popover", "manual");
    const root = host.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    // Every colour derives from --latch-accent, which the host sets per agent,
    // so two agents on two tabs never look alike.
    style.textContent = `
        * { box-sizing: border-box; }
        #edge-glow {
          position: fixed;
          inset: 0;
          pointer-events: none;
          opacity: 0;
          background:
            linear-gradient(90deg, rgba(var(--latch-accent),.18), transparent 13%),
            linear-gradient(270deg, rgba(var(--latch-accent),.18), transparent 13%),
            linear-gradient(180deg, rgba(var(--latch-accent),.16), transparent 16%),
            linear-gradient(0deg, rgba(var(--latch-accent),.16), transparent 16%);
          box-shadow: inset 0 0 0 1px rgba(var(--latch-accent),.26), inset 0 0 42px rgba(var(--latch-accent),.16);
          transition: opacity 220ms ease;
        }
        #edge-glow.active { opacity: 1; }
        #cursor {
          position: fixed;
          left: 0;
          top: 0;
          width: 0;
          height: 0;
          opacity: 0;
          transform: translate3d(var(--latch-cursor-x, -2px), var(--latch-cursor-y, -2px), 0) scale(.94);
          transform-origin: 0 0;
          transition: opacity 120ms ease, transform var(--latch-move-ms, 320ms) cubic-bezier(.22,1,.36,1);
          filter: drop-shadow(0 5px 10px rgba(0,0,0,.18));
        }
        #cursor.visible {
          opacity: 1;
          transform: translate3d(var(--latch-cursor-x, 0), var(--latch-cursor-y, 0), 0) scale(1);
        }
        /* The arrow tip inside the viewBox sits at (2.2, 1.5). Offsetting by
           exactly that puts the tip on the coordinate the click is dispatched
           to, instead of ~2px down-right of it. */
        #pointer {
          position: absolute;
          left: -2.2px;
          top: -1.5px;
          width: 24px;
          height: 28px;
          overflow: visible;
        }
        #badge {
          position: absolute;
          left: 15px;
          top: 17px;
          display: inline-flex;
          align-items: center;
          gap: 6px;
          min-width: max-content;
          height: 27px;
          padding: 0 9px 0 7px;
          border: 1px solid rgba(var(--latch-accent),.55);
          border-radius: 999px;
          background: linear-gradient(145deg, rgba(31,34,32,.88), rgba(12,14,13,.94));
          box-shadow: inset 0 1px 0 rgba(255,255,255,.16), 0 7px 22px rgba(0,0,0,.2);
          color: rgba(255,255,255,.96);
          font: 600 12px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
          letter-spacing: -.01em;
          white-space: nowrap;
          backdrop-filter: blur(16px) saturate(150%);
          -webkit-backdrop-filter: blur(16px) saturate(150%);
          transition: left 160ms ease, right 160ms ease;
        }
        #cursor.flip #badge { left: auto; right: 5px; }
        #cursor.above #badge { top: -34px; }
        #mark {
          display: grid;
          place-items: center;
          width: 15px;
          height: 15px;
          font-size: 12px;
          line-height: 1;
          font-family: "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif;
        }
        #pulse {
          position: absolute;
          left: -7px;
          top: -7px;
          width: 18px;
          height: 18px;
          border: 2px solid rgba(var(--latch-accent),.7);
          border-radius: 50%;
          opacity: 0;
          transform: scale(.35);
        }
        #pulse.active { animation: latch-click 430ms cubic-bezier(.22,1,.36,1); }
        @keyframes latch-click {
          0% { opacity: .9; transform: scale(.35); }
          100% { opacity: 0; transform: scale(1.75); }
        }
        /* Who is driving this tab, stated plainly and out of the way. Lives as
           long as the glow does, not just for the flash of a single action. */
        #footer {
          position: fixed;
          left: 50%;
          bottom: 14px;
          display: inline-flex;
          align-items: center;
          gap: 7px;
          padding: 6px 13px;
          border: 1px solid rgba(var(--latch-accent),.5);
          border-radius: 999px;
          background: linear-gradient(145deg, rgba(24,26,25,.86), rgba(10,12,11,.93));
          box-shadow: inset 0 1px 0 rgba(255,255,255,.12), 0 7px 22px rgba(0,0,0,.24);
          color: rgba(255,255,255,.94);
          font: 500 11.5px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
          white-space: nowrap;
          backdrop-filter: blur(14px) saturate(150%);
          -webkit-backdrop-filter: blur(14px) saturate(150%);
          opacity: 0;
          transform: translateX(-50%) translateY(6px);
          transition: opacity 220ms ease, transform 220ms ease;
        }
        #footer.active { opacity: 1; transform: translateX(-50%) translateY(0); }
        #footer-dot {
          width: 7px;
          height: 7px;
          border-radius: 50%;
          background: rgb(var(--latch-accent));
          box-shadow: 0 0 0 3px rgba(var(--latch-accent),.22);
        }
        #footer-status {
          font-family: "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif;
          font-size: 11px;
        }
        #footer-name { font-weight: 700; }
        @media (prefers-reduced-motion: reduce) {
          #cursor { transition-duration: 1ms; }
          #pulse.active { animation-duration: 1ms; }
          #footer { transition-duration: 1ms; }
        }`;

    const edgeGlow = document.createElement("div");
    edgeGlow.id = "edge-glow";
    const cursor = document.createElement("div");
    cursor.id = "cursor";
    const svgNamespace = "http://www.w3.org/2000/svg";
    const pointer = document.createElementNS(svgNamespace, "svg");
    pointer.id = "pointer";
    pointer.setAttribute("viewBox", "0 0 24 28");
    // Intrinsic size as attributes too: without them an SVG whose stylesheet
    // failed to apply renders at 300x150 or wider, the "giant cursor".
    pointer.setAttribute("width", "24");
    pointer.setAttribute("height", "28");
    pointer.setAttribute("aria-hidden", "true");
    const pointerPath = document.createElementNS(svgNamespace, "path");
    pointerPath.setAttribute("d", "M2.2 1.5 2.1 21l5.25-5.05 3.85 8.35 4.05-1.9-3.88-8.14 7.35-.35L2.2 1.5Z");
    pointerPath.id = "pointer-path";
    pointerPath.setAttribute("stroke", "rgba(255,255,255,.94)");
    pointerPath.setAttribute("stroke-width", "1.45");
    pointerPath.setAttribute("stroke-linejoin", "round");
    pointer.append(pointerPath);

    const pulse = document.createElement("span");
    pulse.id = "pulse";
    const badge = document.createElement("span");
    badge.id = "badge";
    const mark = document.createElement("span");
    mark.id = "mark";
    const label = document.createElement("span");
    label.id = "label";
    label.textContent = "Agent";
    badge.append(mark, label);
    cursor.append(pointer, pulse, badge);

    const footer = document.createElement("div");
    footer.id = "footer";
    const footerDot = document.createElement("span");
    footerDot.id = "footer-dot";
    const footerStatus = document.createElement("span");
    footerStatus.id = "footer-status";
    const footerText = document.createElement("span");
    footerText.id = "footer-text";
    const footerName = document.createElement("span");
    footerName.id = "footer-name";
    const footerTail = document.createElement("span");
    footerTail.textContent = " is using this tab";
    footerText.append(footerName, footerTail);
    footer.append(footerDot, footerStatus, footerText);

    // A constructed stylesheet is CSSOM, which a strict style-src CSP does not
    // block; a <style> element it would. Fall back only where unsupported.
    let adopted = false;
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(style.textContent);
      root.adoptedStyleSheets = [sheet];
      adopted = true;
    } catch {
      // Older engine: use the <style> element below.
    }
    root.append(...(adopted ? [] : [style]), edgeGlow, cursor, footer);
    document.documentElement.append(host);
    created = true;
  }

  // Keep the overlay at 1:1 CSS pixels when the page zooms <html> (CSS zoom),
  // or the arrow grows and lands zoom-times too far from the click point.
  host.style.setProperty("zoom", "1", "important");
  const pageZoom = Number(host.currentCSSZoom) || 1;
  if (Math.abs(pageZoom - 1) > 0.001) host.style.setProperty("zoom", String(1 / pageZoom), "important");

  // Re-enter the top layer when a modal dialog or fullscreen element opened
  // after us, so the pointer is never drawn underneath it.
  if (host.getAttribute("popover") === "manual") {
    try {
      const modal = document.querySelector(":modal") ?? document.fullscreenElement ?? null;
      if (!host.matches(":popover-open")) {
        host.showPopover();
      } else if (modal && host.__latchRaisedFor !== modal) {
        host.hidePopover();
        host.showPopover();
      }
      host.__latchRaisedFor = modal;
    } catch {
      // Not connected yet, or popovers unsupported: z-index still applies.
    }
  }

  const root = host.shadowRoot;
  const cursor = root.getElementById("cursor");
  const edgeGlow = root.getElementById("edge-glow");
  const label = root.getElementById("label");
  const mark = root.getElementById("mark");
  const pulse = root.getElementById("pulse");
  const footer = root.getElementById("footer");

  // Re-applied every render: one tab can change hands between agents.
  host.style.setProperty("--latch-accent", accent);
  const pointerPath = root.getElementById("pointer-path");
  if (pointerPath) pointerPath.setAttribute("fill", `rgb(${accent})`);

  const glyph = String(state.glyph || "");
  const word = String(state.word || "");
  mark.textContent = glyph;
  // The footer mirrors the agent's tab group title: emoji then word.
  root.getElementById("footer-status").textContent = word ? `${glyph} ${word}` : glyph;
  root.getElementById("footer-name").textContent = String(state.agent || "Agent").slice(0, 36);
  footer.classList.add("active");

  // The arrow tip goes exactly where the input is dispatched. It is only kept
  // inside the viewport; the badge flips instead of the tip moving off target.
  const clampTo = (value, max, fallback) => {
    const number = Number.isFinite(Number(value)) && value !== null ? Number(value) : fallback;
    return Math.min(Math.max(number, 0), Math.max(0, max - 1));
  };
  const target = { x: clampTo(state.to?.x, innerWidth, 0), y: clampTo(state.to?.y, innerHeight, 0) };
  const shown = cursor.classList.contains("visible");
  const current = {
    x: parseFloat(host.style.getPropertyValue("--latch-cursor-x")),
    y: parseFloat(host.style.getPropertyValue("--latch-cursor-y")),
  };
  const from = created || !Number.isFinite(current.x) || !Number.isFinite(current.y)
    ? { x: clampTo(state.from?.x, innerWidth, target.x), y: clampTo(state.from?.y, innerHeight, target.y) }
    : current;

  // Travel time grows with distance, so short hops are quick and long ones readable.
  const distance = Math.hypot(target.x - from.x, target.y - from.y);
  const moveMs = document.hidden ? 0 : Math.round(Math.min(520, Math.max(140, 130 + distance * 0.45)));
  host.style.setProperty("--latch-move-ms", `${moveMs}ms`);

  label.textContent = String(state.label || "Agent").slice(0, 36);
  cursor.classList.toggle("flip", target.x > innerWidth - 155);
  cursor.classList.toggle("above", target.y > innerHeight - 52);
  edgeGlow.classList.add("active");

  if (created || !shown) {
    // Start from the remembered spot without animating there first.
    host.style.setProperty("--latch-cursor-x", `${from.x}px`);
    host.style.setProperty("--latch-cursor-y", `${from.y}px`);
  }
  cursor.classList.add("visible");
  // Flush styles, then set the target in the same task. No requestAnimationFrame:
  // it never fires in a background tab, which left the pointer at its old spot.
  cursor.getBoundingClientRect();
  host.style.setProperty("--latch-cursor-x", `${target.x}px`);
  host.style.setProperty("--latch-cursor-y", `${target.y}px`);

  if (state.pulse) {
    pulse.classList.remove("active");
    void pulse.offsetWidth;
    pulse.classList.add("active");
  }

  clearTimeout(host.__latchCursorHideTimer);
  host.__latchCursorHideTimer = setTimeout(() => {
    cursor.classList.remove("visible");
    // The pointer retreats between actions; the footer does not, because the
    // agent still holds the tab.
    if (mark.textContent !== "✅") mark.textContent = "⏳";
  }, Math.max(350, Number(state.durationMs) || 1_000));

  // With arrive: true, resolve once the pointer has reached the target, so the
  // input is dispatched under the tip rather than ahead of it.
  const waitMs = Math.max(Number(state.waitMs) || 0, state.arrive ? moveMs + 20 : 0);
  return new Promise((resolve) => {
    setTimeout(() => resolve({ x: target.x, y: target.y, moveMs }), waitMs);
  });
}

function removeLatchCursorFromPage(elementId) {
  const host = document.getElementById(elementId);
  if (host?.dataset.latchCursor === "true") {
    host.remove();
    return true;
  }
  return false;
}

async function showLatchCursor(
  tabId,
  {
    x,
    y,
    agent = DEFAULT_AGENT_NAME,
    label,
    status = "working",
    pulse = false,
    waitMs = 0,
    arrive = false,
    durationMs = 1_000,
  } = {},
) {
  const previous = cursorPositions.get(tabId) ?? { x: 28, y: 28 };
  const target = {
    x: Number.isFinite(x) ? x : previous.x,
    y: Number.isFinite(y) ? y : previous.y,
  };
  cursorPositions.set(tabId, target);
  try {
    return await evaluate(
      tabId,
      functionExpression(renderLatchCursor, LATCH_CURSOR_ELEMENT_ID, {
        from: previous,
        to: target,
        agent,
        label: label ?? agent,
        glyph: statusInfo(status).glyph,
        word: statusInfo(status).word,
        accent: accentRgbForAgent(agent),
        pulse,
        waitMs,
        arrive,
        durationMs,
      }),
      { awaitPromise: true },
    );
  } catch {
    return null;
  }
}

async function removeLatchCursor(tabId) {
  cursorPositions.delete(tabId);
  try {
    await evaluate(tabId, functionExpression(removeLatchCursorFromPage, LATCH_CURSOR_ELEMENT_ID));
  } catch {
    // The tab may already be navigating or closed.
  }
}

/**
 * Reads the page for an agent. Runs in the page.
 *
 * Compact by default: one line per element ("e14 button \"UPLOAD CHARACTER\""),
 * no positions unless asked, no empty fields. When a modal is open the snapshot
 * scopes to it automatically, because that is what the user is looking at.
 * Canvases and iframes are listed with their bounds, since those need
 * coordinate clicks. Same-origin iframes are read like the rest of the page.
 */
function snapshotPage(options, refAttribute) {
  const normalize = (value, limit = 240) => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, limit);
  const registry = __latchRefs();
  const isVisible = (element) => {
    const style = __latchStyle(element);
    const rect = __latchViewportRect(element);
    return (
      style.visibility !== "hidden" &&
      style.display !== "none" &&
      Number(style.opacity) !== 0 &&
      rect.width > 0 &&
      rect.height > 0 &&
      rect.bottom >= 0 &&
      rect.right >= 0 &&
      rect.top <= innerHeight &&
      rect.left <= innerWidth
    );
  };
  // Whether `element` sits inside `root`, across shadow and frame boundaries.
  const within = (root, element) => {
    for (let node = element; node; ) {
      if (node === root) return true;
      node = node.parentNode ?? node.host ?? node.defaultView?.frameElement ?? null;
      if (node?.nodeType === 9) node = node.defaultView?.frameElement ?? null;
    }
    return false;
  };
  const assignRef = (element, seen, prefix = "e") => {
    let ref = element.getAttribute(refAttribute);
    // A cloned node carries its original's ref; a duplicate gets a new one.
    if (!ref || !registry.prints.has(ref) || seen.has(ref) || !ref.startsWith(prefix)) {
      ref = prefix === "s" ? `s${++registry.nextScroller}` : `e${++registry.next}`;
      element.setAttribute(refAttribute, ref);
    }
    seen.add(ref);
    registry.prints.set(ref, __latchPrint(element));
    return ref;
  };
  const boundsOf = (element) => {
    const rect = __latchViewportRect(element);
    return { x: Math.round(rect.left), y: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height) };
  };

  // --- Scope: an explicit ref/selector, else the top open modal.
  let root = null;
  let scopedTo = null;
  if (options.scope) {
    root = __latchFind(options.scope, refAttribute);
    scopedTo = { reason: "requested", ...__latchPrint(root) };
  } else if (options.autoScope !== false) {
    const modals = querySelectorAllDeep('dialog[open], [aria-modal="true"], [role="dialog"], [role="alertdialog"]')
      .filter((element) => element.dataset?.latchCursor !== "true" && isVisible(element));
    if (modals.length) {
      root = modals[modals.length - 1];
      scopedTo = { reason: "modal", ...__latchPrint(root) };
    }
  }

  const query = options.query ? new RegExp(options.query, "i") : null;
  const seen = new Set();
  const selector = [
    "a[href]", "button", "input", "textarea", "select", "summary", "[role]",
    "[contenteditable='true']", "[tabindex]:not([tabindex='-1'])",
  ].join(",");
  const interactive = querySelectorAllDeep(selector)
    .filter((element) => element.dataset?.latchCursor !== "true")
    .filter((element) => !root || (element !== root && within(root, element)))
    .filter(isVisible);
  const matched = query
    ? interactive.filter((element) => query.test(`${__latchName(element)} ${element.innerText ?? ""} ${element.value ?? ""}`))
    : interactive;
  const truncatedElements = matched.length > options.maxElements;
  const elements = matched.slice(0, options.maxElements).map((element) => {
    const ref = assignRef(element, seen);
    const tag = element.tagName.toLowerCase();
    const isPassword = tag === "input" && element.type === "password";
    const entry = {
      ref,
      role: __latchRole(element),
      name: normalize(__latchName(element), 120),
      tag: tag !== __latchRole(element) ? tag : undefined,
      type: element.getAttribute("type") || undefined,
      value: isPassword ? (element.value ? "[password]" : undefined) : normalize(element.value, 120) || undefined,
      placeholder: normalize(element.getAttribute("placeholder"), 80) || undefined,
      checked: element.checked === true ? true : undefined,
      disabled: element.disabled || element.getAttribute("aria-disabled") === "true" ? true : undefined,
      expanded: element.getAttribute("aria-expanded") ?? undefined,
      frame: __latchInFrame(element) ? true : undefined,
      bounds: options.positions ? boundsOf(element) : undefined,
    };
    if (entry.placeholder === entry.name) entry.placeholder = undefined;
    return entry;
  });

  // --- Surfaces that need coordinate clicks, always with their bounds.
  const surfaces = querySelectorAllDeep("canvas, iframe, frame, embed, object")
    .filter((element) => (!root || within(root, element)) && isVisible(element))
    .slice(0, 20)
    .map((element) => {
      const tag = element.tagName.toLowerCase();
      let crossOrigin;
      if (tag === "iframe" || tag === "frame") {
        try {
          crossOrigin = !element.contentDocument;
        } catch {
          crossOrigin = true;
        }
      }
      return {
        ref: assignRef(element, seen),
        tag,
        name: normalize(element.getAttribute("aria-label") || element.title || element.id || element.getAttribute("src") || "", 80) || undefined,
        crossOrigin: crossOrigin || undefined,
        bounds: boundsOf(element),
      };
    });

  // --- Scroll state of the page and of inner containers.
  const overflows = (value) => value === "auto" || value === "scroll" || value === "overlay";
  const scrollStateOf = (element, isPage) => {
    const scrollableY = Math.max(0, element.scrollHeight - element.clientHeight);
    return {
      isPage: isPage || undefined,
      y: Math.round(element.scrollTop),
      scrollHeight: Math.round(element.scrollHeight),
      clientHeight: Math.round(element.clientHeight),
      atTop: element.scrollTop <= 1,
      atBottom: scrollableY - element.scrollTop <= 1,
      percent: scrollableY > 0 ? Math.round((element.scrollTop / scrollableY) * 100) : 100,
    };
  };
  const page = document.scrollingElement || document.documentElement;
  const scrollers = [];
  for (const element of querySelectorAllDeep("*")) {
    if (root && !within(root, element)) continue;
    const style = __latchStyle(element);
    const scrollsDown = overflows(style.overflowY) && element.scrollHeight > element.clientHeight + 1;
    const scrollsAcross = overflows(style.overflowX) && element.scrollWidth > element.clientWidth + 1;
    if (!scrollsDown && !scrollsAcross) continue;
    const rect = __latchViewportRect(element);
    if (rect.width < 40 || rect.height < 40) continue;
    const area =
      Math.max(0, Math.min(rect.right, innerWidth) - Math.max(rect.left, 0)) *
      Math.max(0, Math.min(rect.bottom, innerHeight) - Math.max(rect.top, 0));
    if (area <= 0) continue;
    scrollers.push({
      element,
      area,
      tag: element.tagName.toLowerCase(),
      name: normalize(element.getAttribute("aria-label") || element.id || element.classList[0], 60) || undefined,
      ...scrollStateOf(element, false),
    });
  }
  scrollers.sort((a, b) => b.area - a.area);
  const topScrollers = scrollers.slice(0, 5).map(({ element, area: _area, ...rest }) => ({
    ref: element.getAttribute(refAttribute)?.startsWith("e") && seen.has(element.getAttribute(refAttribute))
      ? element.getAttribute(refAttribute)
      : assignRef(element, seen, "s"),
    ...rest,
  }));

  // --- Visible text, capped; with a query, only the matching lines.
  const fullText = root
    ? String(root.innerText ?? root.textContent ?? "")
    : String(innerTextDeep());
  const lines = fullText.split("\n").map((line) => normalize(line, 400)).filter(Boolean);
  const textLines = query ? lines.filter((line) => query.test(line)) : lines;
  const joined = textLines.join("\n");
  const text = joined.slice(0, options.maxText);

  return {
    url: location.href,
    title: document.title,
    viewport: { width: innerWidth, height: innerHeight, devicePixelRatio },
    scopedTo: scopedTo ?? undefined,
    scroll: scrollStateOf(page, true),
    scrollers: topScrollers.length ? topScrollers : undefined,
    surfaces: surfaces.length ? surfaces : undefined,
    text,
    textLength: joined.length,
    textTruncated: joined.length > text.length || undefined,
    elementCount: matched.length,
    elementsTruncated: truncatedElements || undefined,
    elements,
    textLines,
  };
}

/** One line per element: `e14 button "UPLOAD CHARACTER" value="x" [disabled] @12,40 120x32`. */
function compactElementLine(entry) {
  const parts = [entry.ref, entry.tag ? `${entry.role}(${entry.tag})` : entry.role];
  if (entry.name) parts.push(JSON.stringify(entry.name));
  if (entry.type && !["submit", "button"].includes(entry.type)) parts.push(`type=${entry.type}`);
  if (entry.value !== undefined) parts.push(`value=${JSON.stringify(entry.value)}`);
  if (entry.placeholder) parts.push(`placeholder=${JSON.stringify(entry.placeholder)}`);
  if (entry.checked) parts.push("[checked]");
  if (entry.disabled) parts.push("[disabled]");
  if (entry.expanded !== undefined) parts.push(`[expanded=${entry.expanded}]`);
  if (entry.frame) parts.push("[in iframe]");
  if (entry.bounds) parts.push(`@${entry.bounds.x},${entry.bounds.y} ${entry.bounds.width}x${entry.bounds.height}`);
  return parts.join(" ");
}

// Per tab and agent: the last snapshot's element lines and text lines, so a
// `diff: true` snapshot can return only what changed.
const lastSnapshots = new Map();

function diffSnapshot(previous, elementLines, textLines) {
  const before = new Map(previous.elementLines.map((line) => [line.split(" ")[0], line]));
  const after = new Map(elementLines.map((line) => [line.split(" ")[0], line]));
  const added = [];
  const changed = [];
  for (const [ref, line] of after) {
    if (!before.has(ref)) added.push(line);
    else if (before.get(ref) !== line) changed.push(line);
  }
  const removed = [...before.keys()].filter((ref) => !after.has(ref));
  const oldText = new Set(previous.textLines);
  const newText = new Set(textLines);
  return {
    added,
    changed,
    removed,
    textAdded: textLines.filter((line) => !oldText.has(line)).slice(0, 40),
    textRemoved: previous.textLines.filter((line) => !newText.has(line)).slice(0, 40),
    unchanged: [...after.keys()].filter((ref) => before.get(ref) === after.get(ref)).length,
  };
}

async function browserSnapshot(params, agent = DEFAULT_AGENT_NAME) {
  const tabId = await resolveAttachedTabId(params.tabId, agent);
  if (pendingDialogs.has(tabId)) {
    // The page is frozen behind the dialog; say so instead of hanging.
    return {
      tabId,
      dialog: pendingDialogs.get(tabId),
      note: "A JavaScript dialog is open and blocks the page. Answer it with browser_dialog.",
    };
  }
  const format = params.format ?? "compact";
  const scope = typeof params.scope === "string"
    ? /^[es]\d+$/.test(params.scope) ? { ref: params.scope } : { selector: params.scope }
    : params.scope ?? null;
  if (params.query) {
    try {
      new RegExp(params.query, "i");
    } catch (error) {
      throw browserError("INVALID_TARGET", `query is not a valid regular expression: ${error.message}`);
    }
  }
  const options = {
    maxElements: clamp(params.maxElements, 1, 500, 200),
    maxText: clamp(params.maxText, 0, 100_000, format === "compact" ? 2_000 : 20_000),
    positions: params.positions === true || format === "full",
    query: params.query || null,
    scope,
    autoScope: params.autoScope !== false,
  };
  const snapshot = await evaluate(tabId, functionExpression(snapshotPage, options, REF_ATTRIBUTE));
  const { textLines, elements, ...rest } = snapshot;
  const elementLines = elements.map(compactElementLine);

  const key = `${tabId}::${agent}`;
  const previous = lastSnapshots.get(key);
  lastSnapshots.set(key, { url: snapshot.url, elementLines, textLines });
  recordActivity(
    "read",
    `Read page state (${elements.length} elements${snapshot.scopedTo ? `, scoped to ${snapshot.scopedTo.reason}` : ""})`,
    { tabId },
  );

  if (params.diff && previous && previous.url === snapshot.url) {
    const { text: _text, ...head } = rest;
    return { tabId, ...head, diff: diffSnapshot(previous, elementLines, textLines) };
  }
  return {
    tabId,
    ...rest,
    ...(params.diff ? { note: previous ? "The URL changed, so this is a full snapshot." : "No earlier snapshot to compare with; this is a full one." } : {}),
    elements: format === "compact" ? elementLines : elements,
  };
}

/**
 * Finds the element that actually scrolls, and moves it. Runs in the page.
 *
 * Most agent scrolling fails because the window does not scroll at all: the
 * content lives in an inner container (mail, chat, dashboards, modals). When
 * the document cannot scroll, the largest scrollable container on screen is
 * used instead, so "scroll down" means the same thing everywhere.
 */
function scrollPage(request, refAttribute) {
  const doc = document.scrollingElement || document.documentElement;
  const canScrollY = (el) => Boolean(el) && el.scrollHeight > el.clientHeight + 1;
  const canScrollX = (el) => Boolean(el) && el.scrollWidth > el.clientWidth + 1;
  const scrollable = (el) => canScrollY(el) || canScrollX(el);

  const findScroller = () => {
    if (scrollable(doc)) return doc;
    let best = null;
    let bestArea = 0;
    const overflows = (value) => value === "auto" || value === "scroll" || value === "overlay";
    for (const element of querySelectorAllDeep("*")) {
      const style = getComputedStyle(element);
      const scrollsDown = overflows(style.overflowY) && canScrollY(element);
      const scrollsAcross = overflows(style.overflowX) && canScrollX(element);
      if (!scrollsDown && !scrollsAcross) continue;
      const rect = element.getBoundingClientRect();
      if (rect.width < 40 || rect.height < 40) continue;
      // Rank by how much of the viewport the container occupies, so the main
      // content region wins over a small sidebar or dropdown.
      const area =
        Math.max(0, Math.min(rect.right, innerWidth) - Math.max(rect.left, 0)) *
        Math.max(0, Math.min(rect.bottom, innerHeight) - Math.max(rect.top, 0));
      if (area > bestArea) {
        bestArea = area;
        best = element;
      }
    }
    return best ?? doc;
  };

  let scroller = null;
  let target = null;
  if (request.ref || request.selector) {
    target = __latchFind(request, refAttribute);
    // A scrollable element the caller names is scrolled itself. Anything else
    // is brought into view inside whichever container holds it.
    if (scrollable(target)) scroller = target;
  }
  scroller = scroller ?? findScroller();

  const describe = (element) => {
    if (element === doc) return "page";
    const id = element.id ? `#${element.id}` : "";
    const cls = element.classList[0] ? `.${element.classList[0]}` : "";
    return `${element.tagName.toLowerCase()}${id}${cls}`;
  };
  const measure = () => ({
    x: Math.round(scroller.scrollLeft),
    y: Math.round(scroller.scrollTop),
    scrollWidth: Math.round(scroller.scrollWidth),
    scrollHeight: Math.round(scroller.scrollHeight),
    clientWidth: Math.round(scroller.clientWidth),
    clientHeight: Math.round(scroller.clientHeight),
  });

  const before = measure();
  const to = String(request.to || "down").toLowerCase();
  const broughtIntoView = Boolean(target) && scroller !== target;

  if (broughtIntoView) {
    target.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  } else if (to !== "none") {
    // A page-sized step keeps a strip of overlap, so nothing is skipped between
    // one screenful and the next.
    const step = Math.max(1, scroller.clientHeight - 80);
    const amount = Number.isFinite(request.amount) ? Math.abs(request.amount) : step;
    if (to === "top") scroller.scrollTo({ top: 0, behavior: "instant" });
    else if (to === "bottom") scroller.scrollTo({ top: scroller.scrollHeight, behavior: "instant" });
    else if (to === "up") scroller.scrollBy({ top: -amount, behavior: "instant" });
    else if (to === "left") scroller.scrollBy({ left: -amount, behavior: "instant" });
    else if (to === "right") scroller.scrollBy({ left: amount, behavior: "instant" });
    else scroller.scrollBy({ top: amount, behavior: "instant" });
  }

  const after = measure();
  const rect = scroller === doc ? null : scroller.getBoundingClientRect();
  const scrollableY = Math.max(0, after.scrollHeight - after.clientHeight);
  return {
    scroller: describe(scroller),
    isPage: scroller === doc,
    // Where to aim a real wheel event if the JavaScript scroll did not take.
    point: rect
      ? {
          x: Math.round(Math.min(Math.max(rect.left + rect.width / 2, 1), innerWidth - 1)),
          y: Math.round(Math.min(Math.max(rect.top + rect.height / 2, 1), innerHeight - 1)),
        }
      : { x: Math.round(innerWidth / 2), y: Math.round(innerHeight / 2) },
    broughtIntoView,
    before,
    after,
    movedX: after.x - before.x,
    movedY: after.y - before.y,
    atTop: after.y <= 1,
    atBottom: scrollableY - after.y <= 1,
    remaining: Math.max(0, scrollableY - after.y),
    percent: scrollableY > 0 ? Math.round((after.y / scrollableY) * 100) : 100,
  };
}

/**
 * Scrolls the page, a named container, or an element into view.
 *
 * The page is measured before and after, so the caller is told how far it
 * actually moved and how much is left. When a page hijacks the wheel instead of
 * using a real scroll container, the JavaScript scroll moves nothing; a genuine
 * wheel event is sent as a second attempt rather than silently doing nothing.
 */
async function browserScroll(params, agent = DEFAULT_AGENT_NAME) {
  const tabId = await resolveAttachedTabId(params.tabId, agent);
  const to = String(params.to ?? params.direction ?? "down").toLowerCase();
  const request = { ref: params.ref, selector: params.selector, to, amount: params.amount };
  let result = await evaluate(tabId, functionExpression(scrollPage, request, REF_ATTRIBUTE));
  let method = "script";

  const stuck =
    !result.broughtIntoView &&
    result.movedX === 0 &&
    result.movedY === 0 &&
    !(to === "top" ? result.atTop : to === "bottom" ? result.atBottom : false);

  if (stuck && to !== "none") {
    const step = Math.max(1, result.after.clientHeight - 80);
    const amount = Number.isFinite(params.amount) ? Math.abs(params.amount) : step;
    const deltas = {
      up: { deltaX: 0, deltaY: -amount },
      down: { deltaX: 0, deltaY: amount },
      left: { deltaX: -amount, deltaY: 0 },
      right: { deltaX: amount, deltaY: 0 },
      top: { deltaX: 0, deltaY: -result.after.scrollHeight },
      bottom: { deltaX: 0, deltaY: result.after.scrollHeight },
    };
    await sendDebuggerCommand(tabId, "Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x: result.point.x,
      y: result.point.y,
      ...(deltas[to] ?? deltas.down),
    });
    result = await evaluate(
      tabId,
      functionExpression(scrollPage, { ...request, to: "none" }, REF_ATTRIBUTE),
    );
    method = "wheel";
  }

  await showLatchCursor(tabId, {
    x: result.point.x,
    y: result.point.y,
    agent,
    label: `${agent} \u00B7 Scroll`,
    status: "scrolling",
    durationMs: 900,
  });

  const moved = result.movedX !== 0 || result.movedY !== 0 || result.broughtIntoView;
  recordActivity(
    "action",
    result.broughtIntoView
      ? `Scrolled ${params.ref ?? params.selector} into view`
      : `Scrolled ${to} in ${result.scroller} (${result.percent}%)`,
    { tabId },
  );
  return {
    tabId,
    ...result,
    method,
    moved,
    // Nothing moved and nothing is in the way: say so, rather than returning a
    // success the caller cannot distinguish from a real scroll.
    note: moved
      ? undefined
      : result.atBottom && (to === "down" || to === "bottom")
        ? "Already at the bottom of this scroller."
        : result.atTop && (to === "up" || to === "top")
          ? "Already at the top of this scroller."
          : `Nothing scrolled. Pass a selector for the container that holds the content, or use browser_press_key with PageDown.`,
  };
}

function focusElement(target, refAttribute, clear) {
  const element = __latchFind(target, refAttribute);
  const selector = target.ref ?? target.selector;
  element.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  element.focus();

  if (clear) {
    if (element.isContentEditable) {
      // Use the browser selection instead of directly mutating the DOM. A
      // controlled input (for example React) can otherwise restore its old
      // value between this call and CDP's Input.insertText, causing an append.
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(element);
      selection?.removeAllRanges();
      selection?.addRange(range);
    } else if ("value" in element) {
      if (typeof element.select === "function") {
        element.select();
      } else if (typeof element.setSelectionRange === "function") {
        element.setSelectionRange(0, String(element.value ?? "").length);
      }
    }
  } else if (typeof element.setSelectionRange === "function") {
    element.setSelectionRange(element.value.length, element.value.length);
  }
  const rect = __latchViewportRect(element);
  return {
    tag: element.tagName.toLowerCase(),
    selector,
    x: rect.left + rect.width / 2,
    y: rect.top + rect.height / 2,
  };
}

const KEY_CODES = {
  Enter: { code: "Enter", keyCode: 13 },
  Escape: { code: "Escape", keyCode: 27 },
  Tab: { code: "Tab", keyCode: 9 },
  Backspace: { code: "Backspace", keyCode: 8 },
  Delete: { code: "Delete", keyCode: 46 },
  ArrowUp: { code: "ArrowUp", keyCode: 38 },
  ArrowDown: { code: "ArrowDown", keyCode: 40 },
  ArrowLeft: { code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { code: "ArrowRight", keyCode: 39 },
  Home: { code: "Home", keyCode: 36 },
  End: { code: "End", keyCode: 35 },
  PageUp: { code: "PageUp", keyCode: 33 },
  PageDown: { code: "PageDown", keyCode: 34 },
  " ": { code: "Space", keyCode: 32 },
};

async function waitForTabComplete(tabId, timeoutMs) {
  const existing = await chrome.tabs.get(tabId);
  if (existing.status === "complete") {
    return existing;
  }
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      reject(browserError("NAVIGATION_TIMEOUT", `Navigation did not finish within ${timeoutMs}ms`));
    }, timeoutMs);
    const listener = (updatedTabId, changeInfo, tab) => {
      if (updatedTabId === tabId && changeInfo.status === "complete") {
        clearTimeout(timeout);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve(tab);
      }
    };
    chrome.tabs.onUpdated.addListener(listener);
  });
}

async function waitForControllableTab(tabId, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timeout);
      chrome.tabs.onUpdated.removeListener(updatedListener);
      chrome.tabs.onRemoved.removeListener(removedListener);
    };
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      callback(value);
    };
    const finishIfReady = (tab) => {
      if (tab?.status === "complete" && isControllableUrl(tab.url)) {
        finish(resolve, tab);
      }
    };
    const updatedListener = (updatedTabId, _changeInfo, tab) => {
      if (updatedTabId === tabId) {
        finishIfReady(tab);
      }
    };
    const removedListener = (removedTabId) => {
      if (removedTabId === tabId) {
        finish(reject, browserError("TAB_CLOSED", "The new tab was closed before it finished loading."));
      }
    };
    const timeout = setTimeout(() => {
      finish(
        reject,
        browserError("NAVIGATION_TIMEOUT", `The new tab did not load a controllable page within ${timeoutMs}ms`),
      );
    }, timeoutMs);

    chrome.tabs.onUpdated.addListener(updatedListener);
    chrome.tabs.onRemoved.addListener(removedListener);
    chrome.tabs.get(tabId).then(finishIfReady).catch((error) => finish(reject, error));
  });
}

async function browserNavigate(params, agent = DEFAULT_AGENT_NAME) {
  const tabId = await resolveAttachedTabId(params.tabId, agent);
  if (!isControllableUrl(params.url)) {
    throw browserError("UNSUPPORTED_PAGE", "Chrome internal pages and extension pages cannot be controlled.");
  }
  await showLatchCursor(tabId, { agent, label: `${agent} · Navigating`, status: "navigate", waitMs: 140, durationMs: 900 });
  await chrome.tabs.update(tabId, { url: params.url });
  const loaded = await raceDialog(tabId, waitForTabComplete(tabId, params.timeoutMs ?? 20_000));
  if (loaded?.dialogOpened) {
    return {
      tabId,
      dialog: loaded.dialogOpened,
      note: "The page opened a dialog (often “Leave site?”) before navigating. Answer it with browser_dialog.",
    };
  }
  const tab = loaded;
  await showLatchCursor(tabId, { x: 28, y: 28, agent, label: `${agent} · Loaded`, status: "done", durationMs: 1_000 });
  recordActivity("navigate", `Navigated to ${tab.url}`, { tabId });
  return { tabId, url: tab.url, title: tab.title };
}

function pageContains(selector, text) {
  if (selector) {
    const element = querySelectorDeep(selector);
    if (!element) return false;
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
  }
  if (text && !innerTextDeep().includes(text)) return false;
  return Boolean(selector || text);
}

/** What is on screen, in a few lines: for timeouts and handoffs. Runs in the page. */
function screenSummary() {
  const clip = (value, limit) => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, limit);
  const modals = querySelectorAllDeep('dialog[open], [aria-modal="true"], [role="dialog"], [role="alertdialog"]').filter((element) => {
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && element.dataset?.latchCursor !== "true";
  });
  const modal = modals[modals.length - 1];
  return {
    url: location.href,
    title: document.title,
    modal: modal ? { name: __latchName(modal) || undefined, text: clip(modal.innerText, 300) } : undefined,
    text: clip(innerTextDeep(), 300),
  };
}

// --- Network idle ---------------------------------------------------------------
// Requests in flight per tab, from the Network events Latch already receives.
// A request open for more than 30 s (long polling, streaming) stops counting.
const inflightRequests = new Map();
const lastNetworkActivity = new Map();
const LONG_REQUEST_MS = 30_000;

function networkStarted(tabId, params) {
  if (params.type === "WebSocket" || params.type === "EventSource") return;
  const inflight = inflightRequests.get(tabId) ?? new Map();
  inflight.set(params.requestId, Date.now());
  inflightRequests.set(tabId, inflight);
  lastNetworkActivity.set(tabId, Date.now());
}

function networkFinished(tabId, requestId) {
  if (inflightRequests.get(tabId)?.delete(requestId)) lastNetworkActivity.set(tabId, Date.now());
}

function networkIsIdle(tabId, idleMs) {
  const now = Date.now();
  const busy = [...(inflightRequests.get(tabId)?.values() ?? [])].some((startedAt) => now - startedAt < LONG_REQUEST_MS);
  return !busy && now - (lastNetworkActivity.get(tabId) ?? 0) >= idleMs;
}

function pageConditions(selector, text) {
  const result = {};
  if (selector) {
    const element = querySelectorDeep(selector);
    const rect = element?.getBoundingClientRect();
    result.selector = Boolean(rect && rect.width > 0 && rect.height > 0);
  }
  if (text) result.text = innerTextDeep().includes(text);
  return result;
}

/**
 * Waits until every given condition holds: a selector visible (or gone), text
 * present (or gone), the URL matching, the network idle. On timeout the error
 * says which conditions failed and what is on screen, so the agent can react
 * without another call.
 */
async function browserWaitFor(params, agent = DEFAULT_AGENT_NAME) {
  const idleMs = params.networkIdle ? clamp(params.networkIdle.idleMs ?? params.networkIdle, 0, 60_000, 500) : null;
  if (!params.selector && !params.text && !params.urlMatches && idleMs === null) {
    throw browserError("INVALID_TARGET", "Provide selector, text, urlMatches, or networkIdle to wait for.");
  }
  const tabId = await resolveAttachedTabId(params.tabId, agent);
  const gone = params.gone === true;
  let urlTest = null;
  if (params.urlMatches) {
    try {
      const pattern = new RegExp(params.urlMatches);
      urlTest = (url) => pattern.test(url);
    } catch {
      urlTest = (url) => url.includes(params.urlMatches);
    }
  }
  const timeoutMs = clamp(params.timeoutMs, 100, 180_000, 10_000);
  const started = Date.now();
  const deadline = started + timeoutMs;
  let unmet = [];
  while (Date.now() <= deadline) {
    unmet = [];
    if (params.selector || params.text) {
      const present = await evaluate(tabId, functionExpression(pageConditions, params.selector, params.text));
      for (const [name, value] of Object.entries(present)) {
        if (value === gone) unmet.push(`${name}${gone ? " still present" : " not found"}`);
      }
    }
    let url = null;
    if (urlTest) {
      url = (await chrome.tabs.get(tabId)).url;
      if (!urlTest(url)) unmet.push("urlMatches");
    }
    if (idleMs !== null && !networkIsIdle(tabId, idleMs)) unmet.push("networkIdle");
    if (!unmet.length) {
      return {
        tabId,
        found: true,
        waitedMs: Date.now() - started,
        ...(url ? { url } : {}),
      };
    }
    await sleep(200);
  }
  const screen = await evaluate(tabId, functionExpression(screenSummary)).catch(() => null);
  throw browserError(
    "WAIT_TIMEOUT",
    `Not met within ${timeoutMs}ms: ${unmet.join(", ")}.` +
      (screen?.modal ? ` A dialog is open: “${screen.modal.text}”.` : ""),
    { unmet, screen },
  );
}

/** The viewport rect of a target, scrolled on screen if needed. Runs in the page. */
function regionOfTarget(target, refAttribute) {
  const element = __latchFind(target, refAttribute);
  let rect = __latchViewportRect(element);
  if (rect.top < 0 || rect.left < 0 || rect.bottom > innerHeight || rect.right > innerWidth) {
    element.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    rect = __latchViewportRect(element);
  }
  if (rect.width <= 0 || rect.height <= 0) __latchFail("NOT_VISIBLE", "That element is not visible.");
  // Clip to the viewport: an element larger than the screen is captured as far as it is visible.
  const left = Math.max(0, rect.left);
  const top = Math.max(0, rect.top);
  return {
    x: left,
    y: top,
    width: Math.min(innerWidth, rect.right) - left,
    height: Math.min(innerHeight, rect.bottom) - top,
  };
}

// tabId -> how the agent's last screenshot of that tab maps onto the document.
const lastScreenshots = new Map();

function setLatchOverlayVisibility(elementId, hidden) {
  const host = document.getElementById(elementId);
  if (host?.dataset.latchCursor !== "true") return false;
  host.style.setProperty("visibility", hidden ? "hidden" : "visible", "important");
  return true;
}

async function setLatchOverlayHidden(tabId, hidden) {
  try {
    return Boolean(await evaluate(tabId, functionExpression(setLatchOverlayVisibility, LATCH_CURSOR_ELEMENT_ID, hidden)));
  } catch {
    return false;
  }
}

/**
 * Turns a point read off the agent's last screenshot of this tab (image pixels)
 * into viewport CSS pixels, accounting for downscaling, the image's origin and
 * any scrolling since it was taken.
 */
async function screenshotPointToViewport(tabId, target) {
  const shot = lastScreenshots.get(tabId);
  if (!shot) {
    throw browserError("NO_SCREENSHOT", "fromScreenshot needs a browser_screenshot of this tab first.");
  }
  const tab = await chrome.tabs.get(tabId);
  if (tab.url !== shot.url) {
    throw browserError("STALE_SCREENSHOT", "The tab has navigated since your last screenshot. Take a new browser_screenshot.");
  }
  if (target.x < 0 || target.y < 0 || target.x > shot.width || target.y > shot.height) {
    throw browserError(
      "OUT_OF_VIEWPORT",
      `(${target.x}, ${target.y}) is outside your last screenshot (${shot.width}x${shot.height} image pixels).`,
    );
  }
  const metrics = await sendDebuggerCommand(tabId, "Page.getLayoutMetrics");
  const view = metrics.cssLayoutViewport ?? metrics.layoutViewport ?? { pageX: 0, pageY: 0 };
  return {
    x: shot.docX + target.x / shot.scale - (view.pageX ?? 0),
    y: shot.docY + target.y / shot.scale - (view.pageY ?? 0),
  };
}

/**
 * Captures the viewport, the full page, one element, or a clip, downscaled to
 * maxWidth and encoded as JPEG by default: a 2560 px PNG costs several times
 * the context an agent usually needs. `scale` is image pixels per CSS pixel and
 * `origin` is where the image's top-left sits in viewport CSS pixels, so
 * { x: origin.x + px / scale, y: origin.y + py / scale } is what pointer tools take.
 */
async function browserScreenshot(params, agent = DEFAULT_AGENT_NAME) {
  const tabId = await resolveAttachedTabId(params.tabId, agent);
  const format = params.format ?? "jpeg";
  if (!["jpeg", "png", "webp"].includes(format)) throw browserError("INVALID_TARGET", `Unknown format: ${format}`);
  const maxWidth = clamp(params.maxWidth, 100, 8_000, 1_280);
  const view = await evaluate(tabId, "({ width: innerWidth, height: innerHeight, devicePixelRatio })");
  const dpr = view.devicePixelRatio || 1;
  const metrics = await sendDebuggerCommand(tabId, "Page.getLayoutMetrics");
  const layout = metrics.cssLayoutViewport ?? metrics.layoutViewport ?? { pageX: 0, pageY: 0 };

  let region;
  let origin = null;
  if (params.ref || params.selector) {
    region = await evaluate(tabId, functionExpression(regionOfTarget, { ref: params.ref, selector: params.selector }, REF_ATTRIBUTE));
    origin = { x: region.x, y: region.y };
  } else if (params.clip) {
    const { x = 0, y = 0, width, height } = params.clip;
    if (!(width > 0 && height > 0) || x < 0 || y < 0 || x + width > view.width + 1 || y + height > view.height + 1) {
      throw browserError("OUT_OF_VIEWPORT", `clip must lie inside the ${view.width}x${view.height} viewport (CSS pixels).`);
    }
    region = { x, y, width, height };
    origin = { x, y };
  } else if (params.fullPage) {
    const size = metrics.cssContentSize ?? metrics.contentSize;
    region = { x: 0, y: 0, width: Math.ceil(size.width), height: Math.ceil(size.height) };
  } else {
    region = { x: 0, y: 0, width: view.width, height: view.height };
    origin = { x: 0, y: 0 };
  }
  // Re-read the scroll offset: capturing an element may have scrolled it into view.
  const scrollNow = params.ref || params.selector
    ? (await sendDebuggerCommand(tabId, "Page.getLayoutMetrics")).cssLayoutViewport ?? layout
    : layout;

  const clipScale = Math.min(1, maxWidth / (region.width * dpr));
  const captureParams = {
    format,
    ...(format === "png" ? {} : { quality: clamp(params.quality, 1, 100, 80) }),
    captureBeyondViewport: Boolean(params.fullPage),
    clip: {
      // CDP clips are in document coordinates.
      x: params.fullPage ? 0 : region.x + (scrollNow.pageX ?? 0),
      y: params.fullPage ? 0 : region.y + (scrollNow.pageY ?? 0),
      width: region.width,
      height: region.height,
      scale: clipScale,
    },
  };
  // The agent should see the page, not Latch's own pointer, badge and glow on top of it.
  const overlayHidden = await setLatchOverlayHidden(tabId, true);
  let result;
  try {
    result = await sendDebuggerCommand(tabId, "Page.captureScreenshot", captureParams);
  } finally {
    if (overlayHidden) await setLatchOverlayHidden(tabId, false);
  }
  const tab = await chrome.tabs.get(tabId);
  const scale = Math.round(dpr * clipScale * 1000) / 1000;
  // Remembered in document coordinates, so { x, y, fromScreenshot: true } still
  // lands on the same spot after the page scrolls.
  lastScreenshots.set(tabId, {
    url: tab.url,
    scale: dpr * clipScale,
    docX: params.fullPage ? 0 : captureParams.clip.x,
    docY: params.fullPage ? 0 : captureParams.clip.y,
    width: Math.round(region.width * dpr * clipScale),
    height: Math.round(region.height * dpr * clipScale),
  });
  recordActivity(
    "read",
    `Captured ${params.ref || params.selector ? "element" : params.clip ? "clip" : params.fullPage ? "full-page" : "viewport"} screenshot`,
    { tabId },
  );
  return {
    tabId,
    url: tab.url,
    fullPage: Boolean(params.fullPage),
    mimeType: `image/${format}`,
    data: result.data,
    width: Math.round(region.width * dpr * clipScale),
    height: Math.round(region.height * dpr * clipScale),
    viewport: { width: view.width, height: view.height },
    devicePixelRatio: dpr,
    scale,
    // Viewport CSS pixels of the image's top-left; null for a full-page image,
    // whose pixels map to document coordinates instead.
    origin,
  };
}

async function browserConsole(params, agent = DEFAULT_AGENT_NAME) {
  const tabId = await resolveAttachedTabId(params.tabId, agent);
  const messages = [...(consoleMessages.get(tabId) ?? [])];
  if (params.clear) {
    consoleMessages.set(tabId, []);
  }
  return { tabId, messages };
}

async function browserNetwork(params, agent = DEFAULT_AGENT_NAME) {
  const tabId = await resolveAttachedTabId(params.tabId, agent);
  const entries = [...(networkEntries.get(tabId)?.values() ?? [])];
  if (params.clear) {
    networkEntries.set(tabId, new Map());
  }
  return { tabId, entries };
}

async function browserEvaluate(params, agent = DEFAULT_AGENT_NAME) {
  const tabId = await resolveAttachedTabId(params.tabId, agent);
  await showLatchCursor(tabId, { agent, label: `${agent} · Running`, status: "working", durationMs: 1_000 });
  const value = await evaluate(tabId, params.expression, {
    awaitPromise: true,
    pageCode: true,
    verbose: params.verbose === true,
  });
  recordActivity("evaluate", "Evaluated JavaScript", { tabId });
  return { tabId, value };
}

async function browserTabs() {
  const tabs = await chrome.tabs.query({});
  return {
    tabs: tabs.map((tab) => ({
      id: tab.id,
      windowId: tab.windowId,
      title: tab.title,
      url: tab.url,
      active: tab.active,
      attached: attachedTabs.has(tab.id),
      agent: tabAgents.get(tab.id) ?? null,
      groupId: tab.groupId,
    })),
  };
}

/** Attached tabs grouped by the agent that owns them. */
function agentSummary() {
  const summary = {};
  for (const [tabId, agent] of tabAgents.entries()) {
    if (!attachedTabs.has(tabId)) continue;
    (summary[agent] ??= []).push(tabId);
  }
  return summary;
}

// The version and a hash of this very file. The server hashes the background.js
// on disk the same way, so a mismatch means Chrome is still running code from
// before the last edit and the extension needs a reload.
let extensionInfoPromise = null;

function extensionInfo() {
  extensionInfoPromise ??= (async () => {
    const version = chrome.runtime.getManifest?.().version ?? null;
    let build = null;
    try {
      const bytes = await (await fetch(chrome.runtime.getURL("background.js"))).arrayBuffer();
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
      build = [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("").slice(0, 12);
    } catch {
      // Unavailable in tests and some embedders; the version still reports.
    }
    return { version, build, id: chrome.runtime.id };
  })();
  return extensionInfoPromise;
}

async function browserStatus(_params, agent = null) {
  const tabs = await browserTabs();
  return {
    connected: Boolean(nativePort),
    extension: await extensionInfo(),
    dialogs: await dialogsForAgent(agent),
    politeMode: politeSettings.politeMode,
    userActivity: Object.fromEntries(
      [...attachedTabs].filter((tabId) => !agent || tabAgents.get(tabId) === agent).map((tabId) => [tabId, userActivityFor(tabId)]),
    ),
    handoffs: Object.fromEntries(
      [...handoffs].filter(([, entry]) => !agent || entry.agent === agent).map(([tabId, entry]) => [tabId, entry.message]),
    ),
    // The name this caller is actually using, which may be a callsign variant
    // of the one it asked for.
    agent,
    attachedTabIds: [...attachedTabs],
    agents: agentSummary(),
    statuses: statusSummary(),
    ...tabs,
  };
}

function comparableUrl(url) {
  try {
    const parsed = new URL(url);
    parsed.hash = "";
    if (parsed.pathname.length > 1) {
      parsed.pathname = parsed.pathname.replace(/\/+$/, "");
    }
    return parsed.href;
  } catch {
    return String(url || "");
  }
}

/** Only reuse a tab sitting in this agent's own group, never anyone else's. */
async function tabBelongsToAgent(tab, agent) {
  return (await agentForTab(tab)) === agent;
}

async function activateTab(tabId) {
  const tab = await chrome.tabs.get(tabId);
  await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
  return chrome.tabs.update(tabId, { active: true });
}

async function browserOpen(params, agent = DEFAULT_AGENT_NAME) {
  const url = params.url;
  if (!isControllableUrl(url)) {
    throw browserError("UNSUPPORTED_PAGE", "Chrome internal pages and extension pages cannot be controlled.");
  }

  if (params.reuseExisting !== false) {
    const tabs = (await chrome.tabs.query({})).filter((tab) => isControllableUrl(tab.url));
    const exactUrl = comparableUrl(url);
    // Only tabs already in this agent's group are reuse candidates. A matching
    // URL is not a claim on someone else's tab, or on one of the user's.
    const exactMatches = tabs
      .filter((tab) => comparableUrl(tab.url) === exactUrl)
      .sort((left, right) => Number(attachedTabs.has(right.id)) - Number(attachedTabs.has(left.id)));
    let selected = null;
    for (const candidate of exactMatches) {
      if (await tabBelongsToAgent(candidate, agent)) {
        selected = candidate;
        break;
      }
    }

    if (!selected && params.reuseSiteTab !== false) {
      const requestedOrigin = originForUrl(url);
      const sameSiteTabs = tabs.filter((tab) => originForUrl(tab.url) === requestedOrigin);
      for (const candidate of sameSiteTabs) {
        if (await tabBelongsToAgent(candidate, agent)) {
          selected = candidate;
          break;
        }
      }
    }

    if (selected) {
      if (params.active === true) {
        await activateTab(selected.id);
      }
      const attached = await attachTab(selected.id, agent);
      if (comparableUrl(selected.url) !== exactUrl) {
        const navigated = await browserNavigate({
          tabId: selected.id,
          url,
          timeoutMs: params.timeoutMs ?? 20_000,
        }, agent);
        return { opened: false, reused: true, ...attached, ...navigated };
      }
      recordActivity("tab", `Reused ${selected.url}`, { tabId: selected.id });
      return { opened: false, reused: true, ...attached };
    }
  }

  return browserNewTab(
    {
      url,
      attach: params.attach !== false,
      active: params.active === true,
      timeoutMs: params.timeoutMs ?? 20_000,
    },
    agent,
  );
}

async function browserNewTab(params, agent = DEFAULT_AGENT_NAME) {
  const url = params.url ?? "https://example.com";
  if (!isControllableUrl(url)) {
    throw browserError("UNSUPPORTED_PAGE", "Chrome internal pages and extension pages cannot be controlled.");
  }

  const createdTab = await chrome.tabs.create({ url, active: params.active === true });
  try {
    const loadedTab = await waitForControllableTab(createdTab.id, params.timeoutMs ?? 20_000);
    recordActivity("tab", `Opened ${loadedTab.url}`, { tabId: loadedTab.id });
    if (params.attach === false) {
      return {
        tabId: loadedTab.id,
        title: loadedTab.title,
        url: loadedTab.url,
        attached: false,
        active: loadedTab.active,
        groupId: loadedTab.groupId,
      };
    }
    return { opened: true, active: loadedTab.active, ...(await attachTab(loadedTab.id, agent)) };
  } catch (error) {
    await chrome.tabs.remove(createdTab.id).catch(() => {});
    throw error;
  }
}

async function browserCloseTab(params, agent = DEFAULT_AGENT_NAME) {
  const tabId = await resolveAttachedTabId(params.tabId, agent);
  await chrome.tabs.remove(tabId);
  attachedTabs.delete(tabId);
  consoleMessages.delete(tabId);
  networkEntries.delete(tabId);
  recordActivity("tab", `Closed tab ${tabId}`, { tabId });
  return { tabId, closed: true };
}

// --- Agent input ----------------------------------------------------------
// Every synthetic input event goes through sendInput, which marks a short
// "the agent is acting" window on the tab. Page-side listeners see CDP input
// as trusted events, so this window is what tells the agent's input apart
// from the user's own (see the user-activity section).
const agentInputUntil = new Map();
// Input.dispatch* resolves only after the page handled the event, so the
// binding call for an agent event lands well inside this window.
const AGENT_INPUT_WINDOW_MS = 150;

function markAgentInput(tabId) {
  agentInputUntil.set(tabId, Date.now() + AGENT_INPUT_WINDOW_MS);
}

function agentIsActing(tabId, at = Date.now()) {
  return (agentInputUntil.get(tabId) ?? 0) >= at;
}

async function sendInput(tabId, method, params) {
  markAgentInput(tabId);
  try {
    return await raceDialog(tabId, sendDebuggerCommand(tabId, method, params));
  } finally {
    markAgentInput(tabId);
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const clamp = (value, min, max, fallback) =>
  Number.isFinite(value) ? Math.min(Math.max(value, min), max) : fallback;

// --- Waiting for debugger events --------------------------------------------
// `${tabId}:${method}` -> Set of resolvers, settled by the onEvent listener.
const debuggerEventWaiters = new Map();

function waitForDebuggerEvent(tabId, method, timeoutMs) {
  const key = `${tabId}:${method}`;
  let resolver;
  const promise = new Promise((resolve) => {
    resolver = resolve;
    const timer = setTimeout(() => {
      debuggerEventWaiters.get(key)?.delete(resolver);
      resolve(null);
    }, timeoutMs);
    resolver = (value) => {
      clearTimeout(timer);
      resolve(value);
    };
    const set = debuggerEventWaiters.get(key) ?? new Set();
    set.add(resolver);
    debuggerEventWaiters.set(key, set);
  });
  promise.cancel = () => {
    debuggerEventWaiters.get(key)?.delete(resolver);
    resolver(null);
  };
  return promise;
}

function settleDebuggerEventWaiters(tabId, method, params) {
  const key = `${tabId}:${method}`;
  const set = debuggerEventWaiters.get(key);
  if (!set?.size) return;
  debuggerEventWaiters.delete(key);
  for (const resolve of set) resolve(params);
}

// --- JavaScript dialogs -----------------------------------------------------
// An open alert/confirm/prompt/beforeunload freezes the page: Runtime.evaluate
// and input events simply hang. Dialogs are tracked per tab so every command
// fails fast with DIALOG_OPEN instead, and browser_dialog answers them.
const pendingDialogs = new Map();
const dialogWaiters = new Map();

function dialogOpenError(tabId) {
  const dialog = pendingDialogs.get(tabId);
  return browserError(
    "DIALOG_OPEN",
    `A JavaScript ${dialog?.type ?? "dialog"} is open in tab ${tabId}: “${dialog?.message ?? ""}”. ` +
      "Answer it with browser_dialog (accept: true or false) before anything else.",
    { dialog },
  );
}

/** Settles with `promise`, or with { dialogOpened } if a dialog opens first. */
async function raceDialog(tabId, promise) {
  promise.catch(() => {});
  let resolveDialog;
  const opened = new Promise((resolve) => {
    resolveDialog = resolve;
  });
  const set = dialogWaiters.get(tabId) ?? new Set();
  set.add(resolveDialog);
  dialogWaiters.set(tabId, set);
  try {
    return await Promise.race([promise, opened.then((dialog) => ({ dialogOpened: dialog }))]);
  } finally {
    set.delete(resolveDialog);
  }
}

function dialogOpenedOn(tabId, params) {
  const dialog = {
    type: params.type,
    message: String(params.message ?? "").slice(0, 500),
    defaultPrompt: params.defaultPrompt || undefined,
    url: params.url,
    openedAt: new Date().toISOString(),
  };
  pendingDialogs.set(tabId, dialog);
  recordActivity("dialog", `A ${dialog.type} dialog opened: ${dialog.message}`, { tabId });
  for (const resolve of dialogWaiters.get(tabId) ?? []) resolve(dialog);
  broadcastStateUpdate();
}

async function browserDialog(params, agent = DEFAULT_AGENT_NAME) {
  const tabId = await resolveAttachedTabId(params.tabId, agent);
  const dialog = pendingDialogs.get(tabId);
  if (!dialog) throw browserError("NO_DIALOG", `No JavaScript dialog is open in tab ${tabId}.`);
  if (params.accept === undefined) return { tabId, dialog, handled: false };
  await sendDebuggerCommand(tabId, "Page.handleJavaScriptDialog", {
    accept: Boolean(params.accept),
    ...(typeof params.promptText === "string" ? { promptText: params.promptText } : {}),
  });
  pendingDialogs.delete(tabId);
  recordActivity("dialog", `${params.accept ? "Accepted" : "Dismissed"} the ${dialog.type} dialog`, { tabId });
  return { tabId, dialog, handled: true, accepted: Boolean(params.accept) };
}

/** The open dialogs in this agent's tabs, for browser_status. */
async function dialogsForAgent(agent) {
  const dialogs = {};
  for (const [tabId, dialog] of pendingDialogs) {
    if (!agent || (await ownerOfTab(tabId)) === agent) dialogs[tabId] = dialog;
  }
  return dialogs;
}

// --- Points, hit tests, and the mouse --------------------------------------
const MODIFIER_BITS = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };
const MODIFIER_ALIASES = {
  alt: "Alt", option: "Alt", opt: "Alt",
  ctrl: "Control", control: "Control",
  meta: "Meta", cmd: "Meta", command: "Meta", super: "Meta", win: "Meta",
  shift: "Shift",
};
const BUTTON_BITS = { left: 1, right: 2, middle: 4 };

function modifierName(raw) {
  const name = MODIFIER_ALIASES[String(raw).toLowerCase()];
  if (!name) throw browserError("INVALID_KEY", `Unknown modifier: ${raw}. Use Ctrl, Shift, Alt, or Meta.`);
  return name;
}

function modifierMask(modifiers = []) {
  return (modifiers ?? []).reduce((mask, raw) => mask | MODIFIER_BITS[modifierName(raw)], 0);
}

/**
 * Resolves where a pointer action lands, in CSS pixels of the viewport. Runs in
 * the page. A target is either { x, y } or an element ({ ref | selector }) with
 * an optional { offsetX, offsetY } from its top-left corner. Elements are only
 * scrolled when they are not already fully on screen, so resolving a drag's
 * second end does not move its first.
 */
function resolvePointTarget(target, refAttribute) {
  let x;
  let y;
  if (target.ref || target.selector) {
    const element = __latchFind(target, refAttribute);
    const selector = target.ref ?? target.selector;
    let rect = __latchViewportRect(element);
    if (rect.top < 0 || rect.left < 0 || rect.bottom > innerHeight || rect.right > innerWidth) {
      element.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      rect = __latchViewportRect(element);
    }
    if (rect.width <= 0 || rect.height <= 0) __latchFail("NOT_VISIBLE", `Element is not visible: ${selector}`);
    x = rect.left + (Number.isFinite(target.offsetX) ? target.offsetX : rect.width / 2);
    y = rect.top + (Number.isFinite(target.offsetY) ? target.offsetY : rect.height / 2);
  } else if (Number.isFinite(target.x) && Number.isFinite(target.y)) {
    x = target.x;
    y = target.y;
  } else {
    throw new Error("Provide a ref, a selector, or x and y.");
  }
  if (!(x >= 0 && y >= 0 && x < innerWidth && y < innerHeight)) {
    __latchFail(
      "OUT_OF_VIEWPORT",
      `Point (${Math.round(x)}, ${Math.round(y)}) is outside the viewport (${innerWidth}x${innerHeight} CSS px). ` +
        "Coordinates are CSS pixels of the visible viewport; scroll the target into view first.",
    );
  }
  return { x, y };
}

/** The element actually under a point, piercing open shadow roots. Runs in the page. */
function describeElementAt(x, y, refAttribute) {
  let element = document.elementFromPoint(x, y);
  let frameDepth = 0;
  for (;;) {
    if (element?.shadowRoot) {
      const inner = element.shadowRoot.elementFromPoint(x, y);
      if (inner && inner !== element) {
        element = inner;
        continue;
      }
    }
    if (element && (element.tagName === "IFRAME" || element.tagName === "FRAME")) {
      let inner = null;
      try {
        const frameRect = __latchViewportRect(element);
        inner = element.contentDocument?.elementFromPoint(x - frameRect.left - element.clientLeft, y - frameRect.top - element.clientTop);
      } catch {
        // Cross-origin: report the iframe itself.
      }
      if (inner) {
        element = inner;
        frameDepth += 1;
        continue;
      }
    }
    break;
  }
  if (!element) return null;
  const text = String(element.innerText ?? element.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
  const refHolder = element.closest?.(`[${refAttribute}]`);
  return {
    tag: element.tagName.toLowerCase(),
    id: element.id || undefined,
    ref: refHolder?.getAttribute(refAttribute) || undefined,
    role: element.getAttribute("role") || undefined,
    name: element.getAttribute("aria-label") || undefined,
    text: text || undefined,
    draggable: element.closest?.('[draggable="true"]') ? true : undefined,
    inFrame: frameDepth > 0 ? true : undefined,
  };
}

async function locatePoint(tabId, target) {
  if (target?.fromScreenshot && !target.ref && !target.selector) {
    if (!Number.isFinite(target.x) || !Number.isFinite(target.y)) {
      throw browserError("INVALID_TARGET", "fromScreenshot needs x and y in screenshot image pixels.");
    }
    target = { ...target, ...(await screenshotPointToViewport(tabId, target)) };
  }
  const point = await evaluate(
    tabId,
    functionExpression(
      resolvePointTarget,
      { ref: target?.ref, selector: target?.selector, x: target?.x, y: target?.y, offsetX: target?.offsetX, offsetY: target?.offsetY },
      REF_ATTRIBUTE,
    ),
  );
  const hit = await evaluate(tabId, functionExpression(describeElementAt, point.x, point.y, REF_ATTRIBUTE));
  return { point: { x: Math.round(point.x * 10) / 10, y: Math.round(point.y * 10) / 10 }, hit };
}

function describeTarget(target) {
  if (!target) return "the page";
  if (target.ref || target.selector) return target.ref ?? target.selector;
  return `(${Math.round(target.x)}, ${Math.round(target.y)})`;
}

async function mouseEvent(tabId, type, point, extra = {}) {
  return sendInput(tabId, "Input.dispatchMouseEvent", { type, x: point.x, y: point.y, ...extra });
}

// --- Tabs opened by an action -------------------------------------------------
const openedTabWatchers = new Map();

/** Collects tabs opened by `tabId` while an action runs. */
function watchOpenedTabs(tabId) {
  const opened = [];
  const set = openedTabWatchers.get(tabId) ?? new Set();
  set.add(opened);
  openedTabWatchers.set(tabId, set);
  return {
    async collect(settleMs = 250) {
      await sleep(settleMs);
      set.delete(opened);
      // Adoption into the agent's group runs on its own; give it a moment so
      // the caller can use the tab id straight away.
      const deadline = Date.now() + 3_000;
      while (opened.some((id) => !attachedTabs.has(id)) && Date.now() < deadline) await sleep(100);
      return opened;
    },
  };
}

function noteOpenedTab(tab) {
  for (const list of openedTabWatchers.get(tab.openerTabId) ?? []) list.push(tab.id);
}

// --- Click, hover, drag ---------------------------------------------------------
async function browserClick(params, agent = DEFAULT_AGENT_NAME) {
  const tabId = await resolveAttachedTabId(params.tabId, agent);
  const button = params.button ?? "left";
  if (!BUTTON_BITS[button]) throw browserError("INVALID_TARGET", `Unknown button: ${button}`);
  const clickCount = clamp(params.clickCount, 1, 3, 1);
  const modifiers = modifierMask(params.modifiers);
  const { point, hit } = await locatePoint(tabId, params);

  await showLatchCursor(tabId, { x: point.x, y: point.y, agent, status: "working", arrive: true, durationMs: 1_150 });
  await showLatchCursor(tabId, {
    x: point.x,
    y: point.y,
    agent,
    label: `${agent} · Click`,
    status: "click",
    pulse: true,
    durationMs: 1_150,
  });

  const opened = watchOpenedTabs(tabId);
  let dialog = null;
  await mouseEvent(tabId, "mouseMoved", point, { modifiers });
  for (let count = 1; count <= clickCount && !dialog; count++) {
    for (const type of ["mousePressed", "mouseReleased"]) {
      const result = await mouseEvent(tabId, type, point, {
        button,
        buttons: type === "mousePressed" ? BUTTON_BITS[button] : 0,
        clickCount: count,
        modifiers,
      });
      if (result?.dialogOpened) {
        dialog = result.dialogOpened;
        break;
      }
    }
  }
  const openedTabIds = await opened.collect();
  const label = describeTarget(params);
  recordActivity("action", `Clicked ${label}`, { tabId });
  return {
    tabId,
    clicked: label,
    point,
    hit,
    ...(button !== "left" ? { button } : {}),
    ...(clickCount > 1 ? { clickCount } : {}),
    ...(dialog ? { dialog } : {}),
    ...(openedTabIds.length ? { openedTabId: openedTabIds[0], openedTabIds } : {}),
  };
}

async function browserHover(params, agent = DEFAULT_AGENT_NAME) {
  const tabId = await resolveAttachedTabId(params.tabId, agent);
  const { point, hit } = await locatePoint(tabId, params);
  await showLatchCursor(tabId, { x: point.x, y: point.y, agent, label: `${agent} · Hover`, status: "working", arrive: true, durationMs: 800 });
  await mouseEvent(tabId, "mouseMoved", point, { modifiers: modifierMask(params.modifiers) });
  await sleep(clamp(params.holdMs, 0, 5_000, 150));
  recordActivity("action", `Hovered ${describeTarget(params)}`, { tabId });
  return { tabId, hovered: describeTarget(params), point, hit };
}

/**
 * Press at `from`, move along an interpolated path, release at `to`.
 *
 * Drags are always intercepted. If the page starts an HTML5 drag (a draggable
 * element, a sortable list), Chrome hands over the drag data instead of
 * starting a native drag, and it is dropped on the target with real
 * dragEnter/dragOver/drop events. Without interception a native drag would
 * start and never end in an automated tab, swallowing every later input.
 */
async function performDrag(tabId, from, to, { steps, holdMs, modifiers }) {
  await sendDebuggerCommand(tabId, "Input.setInterceptDrags", { enabled: true });
  const intercepted = waitForDebuggerEvent(tabId, "Input.dragIntercepted", 600_000);
  let dragData = null;
  intercepted.then((event) => {
    dragData = event;
  });
  try {
    await mouseEvent(tabId, "mouseMoved", from, { modifiers });
    await mouseEvent(tabId, "mousePressed", from, { button: "left", buttons: 1, clickCount: 1, modifiers });
    await sleep(holdMs);
    for (let step = 1; step <= steps && !dragData; step++) {
      const t = step / steps;
      await mouseEvent(
        tabId,
        "mouseMoved",
        { x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t },
        { button: "left", buttons: 1, modifiers },
      );
    }
    // The intercept event trails the move that triggered it.
    await sleep(60);
    if (dragData) {
      for (const type of ["dragEnter", "dragOver", "drop"]) {
        await sendInput(tabId, "Input.dispatchDragEvent", { type, x: to.x, y: to.y, data: dragData.data, modifiers });
      }
    }
    await mouseEvent(tabId, "mouseReleased", to, { button: "left", buttons: 0, clickCount: 1, modifiers });
    return dragData ? "html5" : "pointer";
  } finally {
    intercepted.cancel();
    await sendDebuggerCommand(tabId, "Input.setInterceptDrags", { enabled: false }).catch(() => {});
  }
}

async function browserDrag(params, agent = DEFAULT_AGENT_NAME) {
  const tabId = await resolveAttachedTabId(params.tabId, agent);
  if (!params.from || !params.to) throw browserError("INVALID_TARGET", "Pass both `from` and `to`.");
  // Resolving one end can scroll the page and move the other, so resolve until
  // both are stable (elements already on screen are never scrolled).
  let from = await locatePoint(tabId, params.from);
  let to = await locatePoint(tabId, params.to);
  for (let attempt = 0; attempt < 2; attempt++) {
    const again = await locatePoint(tabId, params.from);
    const stable = again.point.x === from.point.x && again.point.y === from.point.y;
    from = again;
    if (stable) break;
    to = await locatePoint(tabId, params.to);
  }
  const steps = clamp(params.steps, 1, 100, 12);
  const holdMs = clamp(params.holdMs, 0, 5_000, 80);
  const modifiers = modifierMask(params.modifiers);

  await showLatchCursor(tabId, { x: from.point.x, y: from.point.y, agent, label: `${agent} · Drag`, status: "working", arrive: true, durationMs: 900 });
  const mode = await performDrag(tabId, from.point, to.point, { steps, holdMs, modifiers });
  await showLatchCursor(tabId, { x: to.point.x, y: to.point.y, agent, label: `${agent} · Drop`, status: "click", pulse: true, durationMs: 900 });
  recordActivity("action", `Dragged ${describeTarget(params.from)} to ${describeTarget(params.to)}`, { tabId });
  return { tabId, mode, steps, from, to };
}

// --- Keyboard -----------------------------------------------------------------
const KEY_DEFINITIONS = {
  ...KEY_CODES,
  Insert: { code: "Insert", keyCode: 45 },
  Shift: { code: "ShiftLeft", keyCode: 16 },
  Control: { code: "ControlLeft", keyCode: 17 },
  Alt: { code: "AltLeft", keyCode: 18 },
  Meta: { code: "MetaLeft", keyCode: 91 },
  ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`F${i + 1}`, { code: `F${i + 1}`, keyCode: 112 + i }])),
};
const KEY_ALIASES = {
  esc: "Escape", escape: "Escape", enter: "Enter", return: "Enter", tab: "Tab", space: " ",
  backspace: "Backspace", delete: "Delete", del: "Delete", up: "ArrowUp", down: "ArrowDown",
  left: "ArrowLeft", right: "ArrowRight", home: "Home", end: "End", pageup: "PageUp",
  pagedown: "PageDown", insert: "Insert",
};
const PUNCTUATION_CODES = {
  "-": ["Minus", 189], "=": ["Equal", 187], "[": ["BracketLeft", 219], "]": ["BracketRight", 221],
  ";": ["Semicolon", 186], "'": ["Quote", 222], ",": ["Comma", 188], ".": ["Period", 190],
  "/": ["Slash", 191], "\\": ["Backslash", 220], "`": ["Backquote", 192],
};
// Editing shortcuts do nothing from a synthetic key event unless Chrome is told
// which editing command they stand for.
const EDITING_COMMANDS = { a: "selectAll", c: "copy", x: "cut", v: "paste", z: "undo", y: "redo" };

function normalizeKeyName(raw) {
  if (raw.length === 1) return raw;
  const alias = KEY_ALIASES[raw.toLowerCase()];
  if (alias) return alias;
  const known = Object.keys(KEY_DEFINITIONS).find((name) => name.toLowerCase() === raw.toLowerCase());
  if (known) return known;
  throw browserError("INVALID_KEY", `Unknown key: ${raw}`);
}

/** "Ctrl+Shift+A" -> { modifiers: ["Control", "Shift"], key: "A" }. */
function parseKeyCombo(combo) {
  const raw = String(combo ?? "");
  if (!raw) throw browserError("INVALID_KEY", "Pass a key, such as Enter or Ctrl+A.");
  if (raw.length === 1) return { modifiers: [], key: raw };
  const parts = raw.endsWith("++") ? [...raw.slice(0, -2).split("+"), "+"] : raw.split("+");
  const key = normalizeKeyName(parts.pop().trim());
  return { modifiers: parts.map((part) => modifierName(part.trim())), key };
}

function keyDefinition(key) {
  if (KEY_DEFINITIONS[key]) return KEY_DEFINITIONS[key];
  if (/^[a-z]$/i.test(key)) return { code: `Key${key.toUpperCase()}`, keyCode: key.toUpperCase().charCodeAt(0) };
  if (/^[0-9]$/.test(key)) return { code: `Digit${key}`, keyCode: 48 + Number(key) };
  const punctuation = PUNCTUATION_CODES[key];
  if (punctuation) return { code: punctuation[0], keyCode: punctuation[1] };
  return { code: "", keyCode: 0 };
}

async function pressKeyCombo(tabId, combo) {
  const { modifiers, key } = typeof combo === "string" ? parseKeyCombo(combo) : combo;
  let mask = 0;
  for (const modifier of modifiers) {
    mask |= MODIFIER_BITS[modifier];
    const definition = KEY_DEFINITIONS[modifier];
    await sendInput(tabId, "Input.dispatchKeyEvent", {
      type: "rawKeyDown", key: modifier, code: definition.code,
      windowsVirtualKeyCode: definition.keyCode, nativeVirtualKeyCode: definition.keyCode, modifiers: mask,
    });
  }
  const definition = keyDefinition(key);
  const shortcut = modifiers.some((modifier) => modifier !== "Shift");
  const shifted = modifiers.includes("Shift");
  const keyValue = key.length === 1 && shifted && /[a-z]/.test(key) ? key.toUpperCase() : key;
  const text = shortcut ? "" : key === "Enter" ? "\r" : key.length === 1 ? keyValue : "";
  const command = shortcut && key.length === 1 ? EDITING_COMMANDS[key.toLowerCase()] : null;
  const common = {
    key: keyValue,
    code: definition.code,
    windowsVirtualKeyCode: definition.keyCode,
    nativeVirtualKeyCode: definition.keyCode,
    modifiers: mask,
  };
  const down = await sendInput(tabId, "Input.dispatchKeyEvent", {
    type: text ? "keyDown" : "rawKeyDown",
    ...common,
    ...(text ? { text, unmodifiedText: text } : {}),
    ...(command ? { commands: [command === "undo" && shifted ? "redo" : command] } : {}),
  });
  if (down?.dialogOpened) return down.dialogOpened;
  const up = await sendInput(tabId, "Input.dispatchKeyEvent", { type: "keyUp", ...common });
  if (up?.dialogOpened) return up.dialogOpened;
  for (const modifier of [...modifiers].reverse()) {
    mask &= ~MODIFIER_BITS[modifier];
    const modifierDefinition = KEY_DEFINITIONS[modifier];
    await sendInput(tabId, "Input.dispatchKeyEvent", {
      type: "keyUp", key: modifier, code: modifierDefinition.code,
      windowsVirtualKeyCode: modifierDefinition.keyCode, nativeVirtualKeyCode: modifierDefinition.keyCode, modifiers: mask,
    });
  }
  return null;
}

async function browserPressKey(params, agent = DEFAULT_AGENT_NAME) {
  const tabId = await resolveAttachedTabId(params.tabId, agent);
  const combo = parseKeyCombo(params.key);
  const repeat = clamp(params.repeat, 1, 100, 1);
  await showLatchCursor(tabId, { agent, label: `${agent} · ${params.key}`, status: "key", durationMs: 1_000 });
  let dialog = null;
  for (let index = 0; index < repeat && !dialog; index++) {
    dialog = await pressKeyCombo(tabId, combo);
    if (params.delayMs && index < repeat - 1) await sleep(clamp(params.delayMs, 0, 2_000, 0));
  }
  recordActivity("action", `Pressed ${params.key}${repeat > 1 ? ` ×${repeat}` : ""}`, { tabId });
  return { tabId, key: params.key, ...(repeat > 1 ? { repeat } : {}), ...(dialog ? { dialog } : {}) };
}

async function typeCharacters(tabId, text, delayMs) {
  for (const character of text) {
    if (character === "\n") {
      await pressKeyCombo(tabId, { modifiers: [], key: "Enter" });
    } else {
      const definition = keyDefinition(character);
      if (!definition.code) {
        // No physical key for this character (emoji, accents): insert it.
        await sendInput(tabId, "Input.insertText", { text: character });
      } else {
        const common = { key: character, code: definition.code, windowsVirtualKeyCode: definition.keyCode, nativeVirtualKeyCode: definition.keyCode };
        await sendInput(tabId, "Input.dispatchKeyEvent", { type: "keyDown", ...common, text: character, unmodifiedText: character });
        await sendInput(tabId, "Input.dispatchKeyEvent", { type: "keyUp", ...common });
      }
    }
    if (delayMs) await sleep(delayMs);
  }
}

async function browserType(params, agent = DEFAULT_AGENT_NAME) {
  const tabId = await resolveAttachedTabId(params.tabId, agent);
  const text = params.text ?? "";
  const target = await evaluate(
    tabId,
    functionExpression(focusElement, { ref: params.ref, selector: params.selector }, REF_ATTRIBUTE, params.clear !== false),
  );
  await showLatchCursor(tabId, {
    x: target.x,
    y: target.y,
    agent,
    label: `${agent} · Typing`,
    status: "type",
    waitMs: 240,
    durationMs: 1_200,
  });
  const delayMs = clamp(params.delayMs, 0, 1_000, 0);
  const mode = params.mode ?? (delayMs > 0 ? "keys" : "insert");
  if (mode === "keys") {
    await typeCharacters(tabId, text, delayMs);
  } else {
    // One insertText: fast for long text, and right for rich editors and IME.
    await sendInput(tabId, "Input.insertText", { text });
  }
  let dialog = null;
  if (params.submit) dialog = await pressKeyCombo(tabId, { modifiers: [], key: "Enter" });
  recordActivity("action", `Typed into ${params.ref ?? params.selector}`, { tabId, characterCount: text.length });
  return {
    tabId,
    target,
    characterCount: text.length,
    mode,
    ...(params.submit ? { submitted: true } : {}),
    ...(dialog ? { dialog } : {}),
  };
}

// --- File uploads ---------------------------------------------------------------
// Paths arrive already validated by the server (absolute, existing, regular
// files, not secrets). Files are set with DOM.setFileInputFiles, so nothing is
// read by page JavaScript and no site Content Security Policy is involved.

/** File inputs on the page, or the one a target names. Runs in the page. */
function findFileInputs(target, refAttribute) {
  const inputs = querySelectorAllDeep('input[type="file"]');
  const describe = (input) => ({
    index: inputs.indexOf(input),
    id: input.id || undefined,
    name: input.name || undefined,
    accept: input.accept || undefined,
    multiple: input.multiple,
    label: String(input.labels?.[0]?.innerText || input.getAttribute("aria-label") || "").trim().slice(0, 60) || undefined,
  });
  if (target.ref || target.selector) {
    const element = __latchFind(target, refAttribute);
    const selector = target.ref ?? target.selector;
    // Real file inputs are usually hidden behind a styled button or label, so
    // visibility is not required, and a label or wrapper resolves to its input.
    let input = element.matches('input[type="file"]') ? element : null;
    input ??= element.control?.type === "file" ? element.control : null;
    input ??= element.closest?.("label")?.control?.type === "file" ? element.closest("label").control : null;
    input ??= element.querySelector?.('input[type="file"]') ?? null;
    if (!input) {
      __latchFail(
        "NOT_A_FILE_INPUT",
        `${selector} is not a file input and does not contain one. Pass the input (it may be hidden), ` +
          "or pass clickRef/clickSelector to click the button that opens the file chooser.",
      );
    }
    return { chosen: describe(input) };
  }
  return { inputs: inputs.map(describe) };
}

function uploadedFilesOf(index) {
  const input = querySelectorAllDeep('input[type="file"]')[index];
  return [...(input?.files ?? [])].map((file) => ({ name: file.name, size: file.size }));
}

async function setFilesOnInput(tabId, index, paths, dispatchEvents) {
  const response = await sendDebuggerCommand(tabId, "Runtime.evaluate", {
    expression: functionExpression((i) => querySelectorAllDeep('input[type="file"]')[i], index),
    returnByValue: false,
  });
  const objectId = response.result?.objectId;
  if (!objectId) throw browserError("INVALID_TARGET", "The file input disappeared before files could be set.");
  try {
    await sendInput(tabId, "DOM.setFileInputFiles", { files: paths, objectId });
    if (dispatchEvents) {
      await sendDebuggerCommand(tabId, "Runtime.callFunctionOn", {
        objectId,
        functionDeclaration:
          "function () { this.dispatchEvent(new Event('input', { bubbles: true })); this.dispatchEvent(new Event('change', { bubbles: true })); }",
      });
    }
  } finally {
    await sendDebuggerCommand(tabId, "Runtime.releaseObject", { objectId }).catch(() => {});
  }
}

async function browserUpload(params, agent = DEFAULT_AGENT_NAME) {
  const tabId = await resolveAttachedTabId(params.tabId, agent);
  const files = Array.isArray(params.files) ? params.files : [];
  const paths = files.map((file) => file.path).filter((path) => typeof path === "string");
  if (!paths.length || paths.length !== files.length) {
    throw browserError("INVALID_PATHS", "No validated files were passed. Call browser_upload through the Latch MCP server or CLI.");
  }
  const result = { tabId, files: files.map(({ name, size }) => ({ name, size })) };

  if (params.clickRef || params.clickSelector) {
    // Click something that opens a chooser, and answer the chooser it opens.
    await sendDebuggerCommand(tabId, "Page.setInterceptFileChooserDialog", { enabled: true });
    try {
      const chooser = waitForDebuggerEvent(tabId, "Page.fileChooserOpened", clamp(params.timeoutMs, 500, 30_000, 5_000));
      const click = await browserClick({ tabId, ref: params.clickRef, selector: params.clickSelector }, agent);
      const event = await chooser;
      if (!event) {
        throw browserError("NO_FILE_CHOOSER", `Clicking ${click.clicked} did not open a file chooser.`, { hit: click.hit });
      }
      if (event.mode === "selectSingle" && paths.length > 1) {
        throw browserError("INVALID_PATHS", "That file chooser accepts a single file.");
      }
      await sendInput(tabId, "DOM.setFileInputFiles", { files: paths, backendNodeId: event.backendNodeId });
      result.target = { clicked: click.clicked, hit: click.hit, mode: event.mode };
    } finally {
      await sendDebuggerCommand(tabId, "Page.setInterceptFileChooserDialog", { enabled: false }).catch(() => {});
    }
  } else {
    const found = await evaluate(
      tabId,
      functionExpression(findFileInputs, { ref: params.ref, selector: params.selector }, REF_ATTRIBUTE),
    );
    let chosen = found.chosen;
    if (!chosen) {
      if (found.inputs.length === 0) {
        throw browserError(
          "NO_FILE_INPUT",
          "This page has no file input. If a button opens the file chooser, pass it as clickRef or clickSelector.",
        );
      }
      if (found.inputs.length > 1) {
        throw browserError(
          "AMBIGUOUS_TARGET",
          `This page has ${found.inputs.length} file inputs. Pass a selector for the one to use.`,
          { inputs: found.inputs },
        );
      }
      chosen = found.inputs[0];
    }
    if (!chosen.multiple && paths.length > 1) {
      throw browserError("INVALID_PATHS", "That file input accepts a single file.", { target: chosen });
    }
    await setFilesOnInput(tabId, chosen.index, paths, params.dispatchEvents === true);
    result.target = chosen;
    result.accepted = await evaluate(tabId, functionExpression(uploadedFilesOf, chosen.index));
  }
  recordActivity("upload", `Uploaded ${result.files.map((file) => file.name).join(", ")}`, {
    tabId,
    files: result.files,
  });
  return result;
}

// --- Downloads ------------------------------------------------------------------
// chrome.downloads items do not say which tab started them, so downloads are
// attributed through the debugger's Page.downloadWillBegin on attached tabs. An
// agent only ever sees downloads its own tabs started, never the user's.
const downloadRecords = new Map();
const pendingDownloadStarts = [];
const downloadFolders = new Map();
const downloadWaiters = new Set();
const downloadCursors = new Map();
let downloadSequence = 0;

function downloadStartedIn(tabId, params) {
  const now = Date.now();
  while (pendingDownloadStarts.length && now - pendingDownloadStarts[0].at > 60_000) pendingDownloadStarts.shift();
  pendingDownloadStarts.push({
    tabId,
    agent: tabAgents.get(tabId) ?? null,
    url: params.url,
    suggestedFilename: params.suggestedFilename,
    at: now,
  });
}

function notifyDownloadWaiters(record) {
  for (const waiter of [...downloadWaiters]) waiter(record);
}

function attributeDownload(item) {
  if (downloadRecords.has(item.id)) return downloadRecords.get(item.id);
  const index = pendingDownloadStarts.findIndex((start) => start.url === item.url || start.url === item.finalUrl);
  if (index === -1) return null;
  const [start] = pendingDownloadStarts.splice(index, 1);
  const record = {
    seq: ++downloadSequence,
    id: item.id,
    tabId: start.tabId,
    agent: start.agent,
    url: item.finalUrl || item.url,
    filename: item.filename || start.suggestedFilename || null,
    state: item.state ?? "in_progress",
    totalBytes: item.totalBytes,
    bytesReceived: item.bytesReceived,
    startedAt: new Date().toISOString(),
  };
  downloadRecords.set(item.id, record);
  recordActivity("download", `Download started: ${start.suggestedFilename ?? item.url}`, { tabId: start.tabId, agent: start.agent });
  notifyDownloadWaiters(record);
  return record;
}

function publicDownload(record) {
  const { seq: _seq, agent: _agent, ...rest } = record;
  return rest;
}

async function refreshDownload(record) {
  try {
    const [item] = await chrome.downloads.search({ id: record.id });
    if (item) {
      Object.assign(record, {
        filename: item.filename || record.filename,
        state: item.state,
        totalBytes: item.totalBytes,
        bytesReceived: item.bytesReceived,
        error: item.error || undefined,
      });
    }
  } catch {
    // The download was erased from history.
  }
  return record;
}

if (chrome.downloads) {
  chrome.downloads.onCreated.addListener((item) => {
    attributeDownload(item);
  });
  chrome.downloads.onChanged.addListener((delta) => {
    const record = downloadRecords.get(delta.id);
    if (!record) return;
    if (delta.filename) record.filename = delta.filename.current;
    if (delta.state) record.state = delta.state.current;
    if (delta.error) record.error = delta.error.current;
    if (delta.totalBytes) record.totalBytes = delta.totalBytes.current;
    if (delta.state?.current === "complete" || delta.state?.current === "interrupted") {
      record.endedAt = new Date().toISOString();
      recordActivity("download", `Download ${delta.state.current}: ${record.filename ?? record.url}`, {
        tabId: record.tabId,
        agent: record.agent,
      });
    }
    notifyDownloadWaiters(record);
  });
  // Optional per-agent folder, relative to the Downloads directory (Chrome does
  // not allow anywhere else). Every other download is left exactly as it was.
  chrome.downloads.onDeterminingFilename?.addListener((item, suggest) => {
    try {
      const record = attributeDownload(item);
      const folder = record?.agent ? downloadFolders.get(record.agent) : null;
      if (folder) {
        suggest({ filename: `${folder}/${item.filename}`, conflictAction: "uniquify" });
        return;
      }
    } catch {
      // Fall through to Chrome's own choice.
    }
    suggest();
  });
}

function sanitizeDownloadFolder(raw) {
  const parts = String(raw)
    .split(/[\\/]+/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.some((part) => part === ".." || part === ".")) {
    throw browserError("INVALID_PATHS", "The download folder must stay inside the Downloads directory.");
  }
  return parts.map((part) => part.replace(/[<>:"|?*]/g, "_")).join("/");
}

function downloadsOf(agent, tabId) {
  return [...downloadRecords.values()]
    .filter((record) => record.agent === agent && (tabId === undefined || record.tabId === tabId))
    .sort((a, b) => b.seq - a.seq);
}

async function browserDownloads(params, agent = DEFAULT_AGENT_NAME) {
  if (!chrome.downloads) throw browserError("UNSUPPORTED", "Reload the Latch extension to grant the downloads permission.");
  const tabId = params.tabId === undefined ? undefined : await resolveAttachedTabId(params.tabId, agent);
  if (params.folder !== undefined) {
    const folder = params.folder ? sanitizeDownloadFolder(params.folder) : "";
    if (folder) downloadFolders.set(agent, folder);
    else downloadFolders.delete(agent);
  }
  const records = downloadsOf(agent, tabId).slice(0, clamp(params.limit, 1, 50, 20));
  await Promise.all(records.map(refreshDownload));
  return { downloads: records.map(publicDownload), folder: downloadFolders.get(agent) ?? null };
}

/**
 * Waits for this agent's next download to finish and returns its final path.
 * "Next" means the oldest download this agent has not yet been handed by this
 * tool, so a download that finished before the call is not missed.
 */
async function browserDownloadWait(params, agent = DEFAULT_AGENT_NAME) {
  if (!chrome.downloads) throw browserError("UNSUPPORTED", "Reload the Latch extension to grant the downloads permission.");
  const tabId = params.tabId === undefined ? undefined : await resolveAttachedTabId(params.tabId, agent);
  const timeoutMs = clamp(params.timeoutMs, 100, 600_000, 60_000);
  const cursor = downloadCursors.get(agent) ?? 0;
  const candidate = () =>
    downloadsOf(agent, tabId)
      .filter((record) => record.seq > cursor)
      .sort((a, b) => a.seq - b.seq)[0] ?? null;

  const record = await new Promise((resolve, reject) => {
    const check = () => {
      const next = candidate();
      if (next && (next.state === "complete" || next.state === "interrupted")) finish(resolve, next);
    };
    const timer = setTimeout(() => {
      const next = candidate();
      finish(
        reject,
        browserError(
          "WAIT_TIMEOUT",
          next
            ? `The download of ${next.filename ?? next.url} did not finish within ${timeoutMs}ms.`
            : `No download started in your tabs within ${timeoutMs}ms.`,
          next ? { download: publicDownload(next) } : undefined,
        ),
      );
    }, timeoutMs);
    const finish = (callback, value) => {
      clearTimeout(timer);
      downloadWaiters.delete(check);
      callback(value);
    };
    downloadWaiters.add(check);
    check();
  });
  await refreshDownload(record);
  downloadCursors.set(agent, Math.max(downloadCursors.get(agent) ?? 0, record.seq));
  if (record.state === "interrupted") {
    throw browserError("DOWNLOAD_FAILED", `The download of ${record.url} failed: ${record.error ?? "interrupted"}.`, {
      download: publicDownload(record),
    });
  }
  return { ...publicDownload(record), path: record.filename };
}

// --- Sharing a tab with the human --------------------------------------------
// A small listener in each agent-owned tab reports the user's own trusted
// pointerdown, keydown and wheel events through a CDP binding. Input the agent
// sends through CDP is trusted too, so events that land inside the agent's own
// input window (see sendInput) are not counted as the user's.
//
// Binding names are random per service-worker start so a page cannot guess and
// fake them; a page that found one could only make Latch more cautious.
const BINDING_SUFFIX = crypto.getRandomValues(new Uint32Array(2)).join("");
const USER_INPUT_BINDING = `__latchUserInput_${BINDING_SUFFIX}`;
const HANDOFF_BINDING = `__latchHandoffDone_${BINDING_SUFFIX}`;
const HANDOFF_ELEMENT_ID = "__latch_handoff__";
const USER_RECENT_MS = 10_000;
const lastUserInputAt = new Map();

function userActivityListenerSource(binding) {
  return `(() => {
    const flag = Symbol.for(${JSON.stringify(binding)});
    if (window[flag]) return;
    window[flag] = true;
    const report = (event) => {
      if (!event.isTrusted) return;
      try { window[${JSON.stringify(binding)}](event.type); } catch {}
    };
    for (const type of ["pointerdown", "keydown", "wheel"]) {
      window.addEventListener(type, report, { capture: true, passive: true });
    }
  })();`;
}

async function installUserActivityWatch(tabId) {
  const source = userActivityListenerSource(USER_INPUT_BINDING);
  await Promise.allSettled([
    sendDebuggerCommand(tabId, "Runtime.addBinding", { name: USER_INPUT_BINDING }),
    sendDebuggerCommand(tabId, "Runtime.addBinding", { name: HANDOFF_BINDING }),
    sendDebuggerCommand(tabId, "Page.addScriptToEvaluateOnNewDocument", { source }),
  ]);
  // The document already loaded never runs the new-document script.
  await sendDebuggerCommand(tabId, "Runtime.evaluate", { expression: source }).catch(() => {});
}

function userInputSeen(tabId, at = Date.now()) {
  // CDP input arrives as trusted events; ignore those inside the agent window.
  if (agentIsActing(tabId, at)) return;
  lastUserInputAt.set(tabId, at);
}

/** What every tab-scoped result says about the human sharing the tab. */
function userActivityFor(tabId) {
  const at = lastUserInputAt.get(tabId);
  if (!at) return { userActiveRecently: false };
  const elapsed = Date.now() - at;
  return {
    userActiveRecently: elapsed < USER_RECENT_MS,
    secondsSinceUserInput: Math.round(elapsed / 100) / 10,
  };
}

// --- Polite mode ---------------------------------------------------------------
// On by default: an action in a tab the user touched in the last two seconds
// waits for them to stop, and gives up with USER_ACTIVE rather than fighting
// them for the mouse.
const POLITE_DEFAULTS = { politeMode: true, politeQuietMs: 2_000, politeMaxWaitMs: 10_000 };
let politeSettings = { ...POLITE_DEFAULTS };
chrome.storage?.local
  ?.get(Object.keys(POLITE_DEFAULTS))
  .then((stored) => {
    politeSettings = { ...POLITE_DEFAULTS, ...stored };
  })
  .catch(() => {});
chrome.storage?.onChanged?.addListener((changes, area) => {
  if (area !== "local") return;
  for (const key of Object.keys(POLITE_DEFAULTS)) {
    if (changes[key]) politeSettings[key] = changes[key].newValue ?? POLITE_DEFAULTS[key];
  }
});

// Commands that act on the page. Reads (snapshot, screenshot, console) never wait.
const POLITE_COMMANDS = new Set([
  "browser_click", "browser_hover", "browser_drag", "browser_type", "browser_press_key",
  "browser_upload", "browser_scroll", "browser_navigate", "browser_evaluate", "browser_close_tab",
]);

async function waitForUserQuiet(tabId) {
  if (!politeSettings.politeMode) return;
  const quietMs = politeSettings.politeQuietMs;
  const deadline = Date.now() + politeSettings.politeMaxWaitMs;
  for (;;) {
    const last = lastUserInputAt.get(tabId) ?? 0;
    const quietFor = Date.now() - last;
    if (quietFor >= quietMs) return;
    if (Date.now() + (quietMs - quietFor) > deadline) {
      throw browserError(
        "USER_ACTIVE",
        `The user has been using tab ${tabId} in the last ${quietMs / 1000} s, so Latch did not act ` +
          `(waited ${politeSettings.politeMaxWaitMs / 1000} s). Wait and retry, or ask the user — ` +
          "browser_handoff hands them the step.",
        { secondsSinceUserInput: Math.round(quietFor / 100) / 10 },
      );
    }
    await sleep(Math.min(quietMs - quietFor + 50, 500));
  }
}

// --- Handoff ---------------------------------------------------------------------
// "Please do this step for me" as one round trip: a banner in the tab, the tab
// brought to the front, and a wait until a condition holds or the user clicks
// Done. While it runs, this agent's own actions on the tab are refused.
const handoffs = new Map();

function renderHandoffBanner(elementId, state) {
  let host = document.getElementById(elementId);
  if (!host) {
    host = document.createElement("div");
    host.id = elementId;
    host.dataset.latchCursor = "true";
    for (const [name, value] of Object.entries({ position: "fixed", top: "0", left: "0", right: "0", "z-index": "2147483647", margin: "0" })) {
      host.style.setProperty(name, value, "important");
    }
    const root = host.attachShadow({ mode: "open" });
    // Built with DOM calls and a constructed stylesheet, never innerHTML or a
    // <style> element: Trusted Types and strict CSP pages refuse those.
    const css = `
        .bar { display:flex; align-items:center; gap:12px; padding:10px 16px;
          font:14px/1.4 system-ui,-apple-system,sans-serif; color:#fff;
          background:rgb(${state.accent}); box-shadow:0 2px 12px rgba(0,0,0,.25); }
        .msg { flex:1; }
        .who { font-weight:600; }
        button { font:inherit; font-weight:600; border:0; border-radius:6px; padding:6px 14px;
          background:#fff; color:rgb(${state.accent}); cursor:pointer; }`;
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(css);
      root.adoptedStyleSheets = [sheet];
    } catch {
      const style = document.createElement("style");
      style.textContent = css;
      root.append(style);
    }
    const bar = document.createElement("div");
    bar.className = "bar";
    const msg = document.createElement("span");
    msg.className = "msg";
    const who = document.createElement("span");
    who.className = "who";
    const text = document.createElement("span");
    text.className = "text";
    msg.append(who, " ", text);
    const done = document.createElement("button");
    done.type = "button";
    done.textContent = "Done";
    // Inline fallback so the banner stays usable even if no stylesheet applied.
    bar.style.setProperty("background", `rgb(${state.accent})`);
    bar.style.setProperty("color", "#fff");
    bar.style.setProperty("padding", "10px 16px");
    bar.append(msg, done);
    root.append(bar);
    root.querySelector("button").addEventListener("click", () => {
      try {
        window[state.binding](state.id);
      } catch {}
      root.querySelector("button").textContent = "Thanks!";
    });
    document.documentElement.append(host);
  }
  host.shadowRoot.querySelector(".who").textContent = `${state.agent} needs you:`;
  host.shadowRoot.querySelector(".text").textContent = state.message;
  return true;
}

function removeHandoffBanner(elementId) {
  document.getElementById(elementId)?.remove();
  return true;
}

async function browserHandoff(params, agent = DEFAULT_AGENT_NAME) {
  const tabId = await resolveAttachedTabId(params.tabId, agent);
  const message = String(params.message ?? "").trim().slice(0, 300);
  if (!message) throw browserError("INVALID_TARGET", "Pass a message telling the user what to do.");
  const until = params.until ?? (params.selector ? "selector" : params.text ? "text" : "manual");
  if (until === "text" && !params.text) throw browserError("INVALID_TARGET", "until: text needs `text`.");
  if (until === "selector" && !params.selector) throw browserError("INVALID_TARGET", "until: selector needs `selector`.");
  if (handoffs.has(tabId)) throw browserError("HANDOFF_IN_PROGRESS", `Tab ${tabId} is already waiting on the user.`);
  const timeoutMs = clamp(params.timeoutMs, 1_000, 1_800_000, 300_000);
  const id = `${tabId}:${Date.now()}`;
  const handoff = { id, agent, message, until, done: false, startedAt: Date.now() };
  handoffs.set(tabId, handoff);
  const banner = {
    id,
    agent,
    message,
    binding: HANDOFF_BINDING,
    accent: accentRgbForAgent(agent),
  };
  recordActivity("handoff", `${agent} handed the tab to you: ${message}`, { tabId });
  try {
    if (params.activate !== false) await activateTab(tabId).catch(() => {});
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (handoff.done) break;
      if (!pendingDialogs.has(tabId)) {
        // Re-rendered on every pass, so the banner survives navigations.
        await evaluate(tabId, functionExpression(renderHandoffBanner, HANDOFF_ELEMENT_ID, banner)).catch(() => {});
        if (until === "text" || until === "selector") {
          const met = await evaluate(
            tabId,
            functionExpression(pageContains, until === "selector" ? params.selector : null, until === "text" ? params.text : null),
          ).catch(() => false);
          if (met) {
            handoff.by = "condition";
            break;
          }
        }
      }
      await sleep(500);
    }
    if (!handoff.done && !handoff.by) {
      throw browserError("HANDOFF_TIMEOUT", `The user did not finish “${message}” within ${Math.round(timeoutMs / 1000)} s.`);
    }
    const tab = await chrome.tabs.get(tabId);
    recordActivity("handoff", `The user finished: ${message}`, { tabId });
    return {
      tabId,
      completed: true,
      by: handoff.by ?? "user",
      waitedMs: Date.now() - handoff.startedAt,
      url: tab.url,
      title: tab.title,
    };
  } finally {
    handoffs.delete(tabId);
    await evaluate(tabId, functionExpression(removeHandoffBanner, HANDOFF_ELEMENT_ID)).catch(() => {});
  }
}

function handoffDoneClicked(tabId, payload) {
  const handoff = handoffs.get(tabId);
  if (handoff && payload === handoff.id) {
    handoff.done = true;
    handoff.by = "user";
  }
}

// --- What an action changed ------------------------------------------------------
// Click, type, upload, drag and key results carry `effect`: a URL change, a
// modal that opened or closed, a new tab, and a one-line text diff of the
// region the action touched. An agent rarely needs a second snapshot just to
// learn whether its click worked.
const REGION_ATTRIBUTE = "data-latch-region";

/** Marks (on `before`) and reads the region an action touches. Runs in the page. */
function actionRegionState(target, refAttribute, regionAttribute, phase) {
  const modals = querySelectorAllDeep('dialog[open], [aria-modal="true"], [role="dialog"], [role="alertdialog"]').filter((element) => {
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && element.dataset?.latchCursor !== "true";
  });
  const modal = modals[modals.length - 1] ?? null;
  let region = null;
  if (phase === "before") {
    for (const old of querySelectorAllDeep(`[${regionAttribute}]`)) old.removeAttribute(regionAttribute);
    let element = null;
    try {
      if (target && (target.ref || target.selector)) element = __latchFind(target, refAttribute);
      else if (target && Number.isFinite(target.x)) element = document.elementFromPoint(target.x, target.y);
    } catch {
      element = null;
    }
    element ??= document.activeElement && document.activeElement !== document.body ? document.activeElement : null;
    region =
      element?.closest?.('dialog, [role="dialog"], [aria-modal="true"], form, section, article, main, [role="main"]') ??
      modal ??
      document.body;
    region?.setAttribute(regionAttribute, "1");
  } else {
    region = querySelectorDeep(`[${regionAttribute}]`);
    region?.removeAttribute(regionAttribute);
  }
  return {
    url: location.href,
    title: document.title,
    modal: modal ? __latchName(modal) || __latchText(modal.innerText, 60) || "dialog" : null,
    regionFound: Boolean(region),
    text: String(region?.innerText ?? document.body?.innerText ?? "").slice(0, 6_000),
  };
}

function textChangeLine(before, after) {
  const lines = (text) => text.split("\n").map((line) => line.replace(/\s+/g, " ").trim()).filter(Boolean);
  const old = lines(before);
  const now = lines(after);
  const oldSet = new Set(old);
  const nowSet = new Set(now);
  const added = now.filter((line) => !oldSet.has(line)).slice(0, 2);
  const removed = old.filter((line) => !nowSet.has(line)).slice(0, 2);
  const parts = [
    ...added.map((line) => `+ “${line.slice(0, 80)}”`),
    ...removed.map((line) => `− “${line.slice(0, 80)}”`),
  ];
  return parts.length ? parts.join("  ").slice(0, 240) : null;
}

const EFFECT_COMMANDS = {
  browser_click: (params) => params,
  browser_type: (params) => params,
  browser_press_key: () => null,
  browser_drag: (params) => params.to,
  browser_upload: (params) => (params.clickRef || params.clickSelector ? { ref: params.clickRef, selector: params.clickSelector } : params),
};

async function regionState(tabId, target, phase) {
  return evaluate(tabId, functionExpression(actionRegionState, target ?? null, REF_ATTRIBUTE, REGION_ATTRIBUTE, phase));
}

async function describeEffect(tabId, before, result) {
  if (result?.dialog) return { dialogOpened: result.dialog.type };
  const read = async () => {
    try {
      return await regionState(tabId, null, "after");
    } catch {
      // Mid-navigation: the tab's URL is still known.
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      return tab ? { url: tab.url, title: tab.title, loading: true } : null;
    }
  };
  const changedFrom = (after) =>
    after && (after.url !== before.url || after.modal !== before.modal || after.loading || (after.text !== undefined && after.text !== before.text));
  await sleep(200);
  let after = await read();
  if (!changedFrom(after) && !result?.openedTabId) {
    // Give a slower page one more beat before calling it a no-op.
    await sleep(300);
    after = await read();
  }
  if (!after) return undefined;
  const effect = {};
  if (after.url !== before.url) effect.navigated = after.url;
  if (after.loading) effect.loading = true;
  if (before.modal !== after.modal && !after.loading) {
    if (after.modal) effect.modalOpened = after.modal;
    if (before.modal) effect.modalClosed = before.modal;
  }
  if (result?.openedTabId) effect.newTab = result.openedTabId;
  if (!after.loading && after.text !== undefined && after.url === before.url) {
    const line = textChangeLine(before.text, after.text);
    if (line) effect.text = line;
  }
  if (!Object.keys(effect).length) effect.changed = false;
  return effect;
}

// The status an agent shows while a command runs, and the one it settles on
// when the command succeeds. Attaching rests on "connected" and detaching on
// "idle"; everything else rests on "done".
const COMMAND_STATUSES = {
  browser_attach: { busy: "connected", rest: "connected" },
  browser_detach: { busy: "idle", rest: "idle" },
  browser_snapshot: { busy: "reading", rest: "done" },
  browser_scroll: { busy: "scrolling", rest: "done" },
  browser_navigate: { busy: "navigating", rest: "done" },
  browser_open: { busy: "navigating", rest: "done" },
  browser_new_tab: { busy: "navigating", rest: "done" },
  browser_click: { busy: "clicking", rest: "done" },
  browser_type: { busy: "typing", rest: "done" },
  browser_press_key: { busy: "typing", rest: "done" },
  browser_wait_for: { busy: "waiting", rest: "done" },
  browser_screenshot: { busy: "reading", rest: "done" },
  browser_console: { busy: "reading", rest: "done" },
  browser_network: { busy: "reading", rest: "done" },
  browser_evaluate: { busy: "working", rest: "done" },
  browser_close_tab: { busy: "working", rest: "done" },
  browser_hover: { busy: "clicking", rest: "done" },
  browser_drag: { busy: "clicking", rest: "done" },
  browser_upload: { busy: "working", rest: "done" },
  browser_dialog: { busy: "working", rest: "done" },
  browser_downloads: { busy: "reading", rest: "done" },
  browser_download_wait: { busy: "waiting", rest: "done" },
  browser_handoff: { busy: "waiting", rest: "done" },
};

// browser_batch runs several commands in one round trip. Each step goes back
// through dispatchBrowserCommand as the same agent and session, so ownership,
// polite mode, handoffs and dialogs are enforced per step exactly as they are
// for single calls. Screenshots return image data, which belongs in its own
// call; a nested batch would only hide the per-step results.
const BATCH_MAX_STEPS = 50;
const BATCH_EXCLUDED = new Set(["browser_batch", "browser_screenshot", "browser_handoff"]);

async function browserBatch(request) {
  const steps = Array.isArray(request.steps) ? request.steps : [];
  if (!steps.length) throw browserError("INVALID_BATCH", "Provide steps: [{ tool, params }].");
  if (steps.length > BATCH_MAX_STEPS) {
    throw browserError("INVALID_BATCH", `A batch holds at most ${BATCH_MAX_STEPS} steps; this one has ${steps.length}.`);
  }
  for (const [index, step] of steps.entries()) {
    const tool = String(step?.tool ?? "");
    if (BATCH_EXCLUDED.has(tool)) {
      throw browserError("INVALID_BATCH", `Step ${index + 1}: ${tool} cannot run inside a batch; call it on its own.`);
    }
  }
  const stopOnError = request.stopOnError !== false;
  const deadline = Number.isFinite(request.timeoutMs) ? Date.now() + request.timeoutMs : Infinity;
  const results = [];
  let tabId = Number.isInteger(request.tabId) ? request.tabId : undefined;
  for (const [index, step] of steps.entries()) {
    if (Date.now() > deadline) {
      results.push({ step: index + 1, tool: step.tool, ok: false, code: "BATCH_TIMEOUT", error: "Batch timeoutMs reached before this step." });
      break;
    }
    const stepParams = { ...(step.params ?? {}) };
    delete stepParams.agent;
    delete stepParams.session;
    if (stepParams.tabId === undefined && tabId !== undefined) stepParams.tabId = tabId;
    const startedAt = Date.now();
    try {
      const result = await dispatchBrowserCommand(step.tool, {
        ...stepParams,
        agent: request.agent,
        session: request.session,
      });
      // Later steps follow the tab the batch is working in.
      if (tabId === undefined && Number.isInteger(result?.tabId)) tabId = result.tabId;
      results.push({ step: index + 1, tool: step.tool, ok: true, ms: Date.now() - startedAt, result });
    } catch (error) {
      results.push({
        step: index + 1,
        tool: step.tool,
        ok: false,
        ms: Date.now() - startedAt,
        code: error?.code ?? "COMMAND_FAILED",
        error: error?.message ?? String(error),
        ...(error?.details ? { details: error.details } : {}),
      });
      if (stopOnError) break;
    }
  }
  const failed = results.filter((entry) => !entry.ok).length;
  return {
    ...(tabId !== undefined ? { tabId } : {}),
    ok: failed === 0 && results.length === steps.length,
    completed: results.filter((entry) => entry.ok).length,
    failed,
    skipped: steps.length - results.length,
    steps: results,
  };
}

async function dispatchBrowserCommand(method, params) {
  const request = params ?? {};
  // The caller names itself, but two sessions of the same agent ask for the
  // same name. The registry hands the second one a callsign instead.
  const requested = normalizeAgentName(request.agent) ?? DEFAULT_AGENT_NAME;
  await hydrateAgentSessions();
  const agent = claimAgentName(requested, normalizeSessionId(request.session));
  const commands = {
    browser_status: browserStatus,
    browser_tabs: browserTabs,
    browser_attach: ({ tabId }) => attachTab(tabId, agent),
    browser_detach: ({ tabId }) => detachTab(tabId, "Detached by agent", agent),
    browser_snapshot: browserSnapshot,
    browser_scroll: browserScroll,
    browser_navigate: browserNavigate,
    browser_click: browserClick,
    browser_type: browserType,
    browser_press_key: browserPressKey,
    browser_wait_for: browserWaitFor,
    browser_screenshot: browserScreenshot,
    browser_console: browserConsole,
    browser_network: browserNetwork,
    browser_evaluate: browserEvaluate,
    browser_open: browserOpen,
    browser_new_tab: browserNewTab,
    browser_close_tab: browserCloseTab,
    browser_hover: browserHover,
    browser_drag: browserDrag,
    browser_upload: browserUpload,
    browser_dialog: browserDialog,
    browser_downloads: browserDownloads,
    browser_download_wait: browserDownloadWait,
    browser_handoff: browserHandoff,
    browser_batch: browserBatch,
  };
  const command = commands[method];
  if (!command) {
    throw browserError("UNKNOWN_COMMAND", `Unknown browser command: ${method}`);
  }

  const run = async () => {
    let tabId = null;
    if (POLITE_COMMANDS.has(method) || method === "browser_handoff" || EFFECT_COMMANDS[method]) {
      try {
        tabId = await resolveAttachedTabId(request.tabId, agent);
      } catch {
        // The command itself reports why the tab cannot be used.
      }
      if (tabId !== null) {
        if (handoffs.has(tabId) && method !== "browser_handoff") {
          throw browserError(
            "HANDOFF_IN_PROGRESS",
            `Tab ${tabId} is handed to the user (“${handoffs.get(tabId).message}”). Wait for browser_handoff to return.`,
          );
        }
        if (POLITE_COMMANDS.has(method)) await waitForUserQuiet(tabId);
      }
    }
    let before = null;
    if (tabId !== null && EFFECT_COMMANDS[method] && request.effect !== false && !pendingDialogs.has(tabId)) {
      before = await regionState(tabId, EFFECT_COMMANDS[method](request), "before").catch(() => null);
    }
    let result = await command(request, agent);
    if (before && result && Number.isInteger(result.tabId)) {
      const effect = await describeEffect(result.tabId, before, result).catch(() => undefined);
      if (effect) result = { ...result, effect };
    }
    // Every tab-scoped result says whether the human is sharing the tab.
    return result && Number.isInteger(result.tabId) ? { ...result, ...userActivityFor(result.tabId) } : result;
  };

  // browser_status and browser_tabs only read extension state, so they are not
  // in the table and leave the tab group title alone.
  const transition = COMMAND_STATUSES[method];
  if (!transition) {
    return run();
  }

  setAgentStatus(agent, transition.busy);
  try {
    const result = await run();
    setAgentStatus(agent, transition.rest);
    return result;
  } catch (error) {
    setAgentStatus(agent, "error");
    throw error;
  }
}

function addConsoleMessage(tabId, message) {
  const messages = consoleMessages.get(tabId) ?? [];
  messages.push(message);
  if (messages.length > MAX_CONSOLE_MESSAGES) {
    messages.splice(0, messages.length - MAX_CONSOLE_MESSAGES);
  }
  consoleMessages.set(tabId, messages);
}

function valueFromRuntimeObject(runtimeObject) {
  if (runtimeObject.value !== undefined) return runtimeObject.value;
  return runtimeObject.description ?? runtimeObject.type;
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = source.tabId;
  if (!tabId || !attachedTabs.has(tabId)) {
    return;
  }
  settleDebuggerEventWaiters(tabId, method, params);

  if (method === "Runtime.bindingCalled") {
    if (params.name === USER_INPUT_BINDING) userInputSeen(tabId);
    else if (params.name === HANDOFF_BINDING) handoffDoneClicked(tabId, params.payload);
  } else if (method === "Page.javascriptDialogOpening") {
    dialogOpenedOn(tabId, params);
  } else if (method === "Page.javascriptDialogClosed") {
    pendingDialogs.delete(tabId);
    broadcastStateUpdate();
  } else if (method === "Page.windowOpen") {
    windowOpenedFrom(tabId, params);
  } else if (method === "Page.downloadWillBegin") {
    downloadStartedIn(tabId, params);
  } else if (method === "Runtime.consoleAPICalled") {
    addConsoleMessage(tabId, {
      level: params.type,
      text: params.args.map(valueFromRuntimeObject).join(" "),
      timestamp: new Date(params.timestamp).toISOString(),
      stack: params.stackTrace,
    });
  } else if (method === "Runtime.exceptionThrown") {
    addConsoleMessage(tabId, {
      level: "error",
      text: params.exceptionDetails.exception?.description ?? params.exceptionDetails.text,
      timestamp: new Date(params.timestamp).toISOString(),
      stack: params.exceptionDetails.stackTrace,
    });
  } else if (method === "Log.entryAdded") {
    addConsoleMessage(tabId, {
      level: params.entry.level,
      text: params.entry.text,
      timestamp: new Date(params.entry.timestamp).toISOString(),
      url: params.entry.url,
      lineNumber: params.entry.lineNumber,
    });
  } else if (method === "Network.loadingFinished") {
    networkFinished(tabId, params.requestId);
  } else if (method === "Network.requestWillBeSent") {
    networkStarted(tabId, params);
    const entries = networkEntries.get(tabId) ?? new Map();
    entries.set(params.requestId, {
      requestId: params.requestId,
      method: params.request.method,
      url: params.request.url,
      resourceType: params.type,
      timestamp: params.wallTime ? new Date(params.wallTime * 1000).toISOString() : new Date().toISOString(),
    });
    while (entries.size > MAX_NETWORK_ENTRIES) {
      entries.delete(entries.keys().next().value);
    }
    networkEntries.set(tabId, entries);
  } else if (method === "Network.responseReceived") {
    const entries = networkEntries.get(tabId) ?? new Map();
    const entry = entries.get(params.requestId) ?? { requestId: params.requestId, url: params.response.url };
    Object.assign(entry, {
      status: params.response.status,
      statusText: params.response.statusText,
      mimeType: params.response.mimeType,
      fromDiskCache: params.response.fromDiskCache,
    });
    entries.set(params.requestId, entry);
    networkEntries.set(tabId, entries);
  } else if (method === "Network.loadingFailed") {
    networkFinished(tabId, params.requestId);
    const entries = networkEntries.get(tabId) ?? new Map();
    const entry = entries.get(params.requestId) ?? { requestId: params.requestId };
    Object.assign(entry, { failed: true, errorText: params.errorText, canceled: params.canceled });
    entries.set(params.requestId, entry);
    networkEntries.set(tabId, entries);
  }
});

chrome.debugger.onDetach.addListener((source, reason) => {
  if (source.tabId) {
    const activityReason = requestedDetachReasons.get(source.tabId) ?? `Chrome detached the tab: ${reason}`;
    void clearTabOwnership(source.tabId, activityReason);
  }
});

async function adoptAgentOwnedTab(tab, agent, reason, { expectedUrl } = {}) {
  if (!tab?.id || attachedTabs.has(tab.id) || attachingTabs.has(tab.id)) {
    return;
  }
  try {
    const readyTab = isControllableUrl(tab.url)
      ? tab
      : await waitForControllableTab(tab.id, 20_000);
    // A popup matched by timing must also have loaded the site its opener
    // asked for, so a tab the user opened at the same moment is never taken.
    if (expectedUrl && originForUrl(readyTab.url) !== originForUrl(expectedUrl)) return;
    await attachTab(readyTab.id, agent);
    recordActivity("tab", reason, { tabId: readyTab.id, url: readyTab.url, agent });
  } catch (error) {
    if (!String(error.message).includes("closed") && !String(error.message).includes("timed out")) {
      recordActivity("error", `Could not adopt tab: ${error.message}`, { tabId: tab.id });
    }
  }
}

// --- Popups -----------------------------------------------------------------
// For noopener links (every target=_blank today) Chrome reports the window's
// *active* tab as openerTabId, which is not the tab that opened it and may
// belong to the user or another agent. The opener's own Page.windowOpen event
// is reliable, so new tabs are matched to it first, by timing, and adopted only
// if they load the URL that was asked for.
const POPUP_MATCH_MS = 2_000;
const recentWindowOpens = [];
const recentUnmatchedTabs = [];

function pruneRecent(list) {
  const now = Date.now();
  while (list.length && now - list[0].at > POPUP_MATCH_MS) list.shift();
}

function claimPopup(tab, open) {
  noteOpenedTab({ id: tab.id, openerTabId: open.openerTabId });
  const agent = tabAgents.get(open.openerTabId);
  if (agent && attachedTabs.has(open.openerTabId)) {
    void adoptAgentOwnedTab(tab, agent, `Adopted a tab opened by ${agent}`, { expectedUrl: open.url });
  }
}

function windowOpenedFrom(tabId, params) {
  pruneRecent(recentUnmatchedTabs);
  const open = { openerTabId: tabId, url: params.url, at: Date.now() };
  const index = recentUnmatchedTabs.findIndex((entry) => entry.tab.id !== tabId);
  if (index !== -1) {
    const [entry] = recentUnmatchedTabs.splice(index, 1);
    claimPopup(entry.tab, open);
    return;
  }
  pruneRecent(recentWindowOpens);
  recentWindowOpens.push(open);
}

async function adoptTabsInAgentGroup(groupId) {
  let group;
  try {
    group = await chrome.tabGroups.get(groupId);
  } catch {
    return;
  }
  // Only groups named after an agent we have actually seen are adopted, so a
  // user's own tab groups are left alone.
  const agent = knownAgentFromGroupTitle(group.title);
  if (!agent) {
    return;
  }
  agentGroupsByKey.set(groupKey(group.windowId, agent), group.id);
  const tabs = await chrome.tabs.query({ groupId: group.id });
  await Promise.allSettled(
    tabs.map((tab) => adoptAgentOwnedTab(tab, agent, `Adopted tab from the ${agent} group`)),
  );
}

chrome.tabs.onCreated.addListener((tab) => {
  pruneRecent(recentWindowOpens);
  const open = recentWindowOpens.shift();
  if (open) {
    claimPopup(tab, open);
    return;
  }
  // A tab created inside an agent's group belongs to that agent. Otherwise it
  // may be a popup whose windowOpen event has not arrived yet.
  const groupAgent = agentForGroupId(tab.groupId);
  if (groupAgent) {
    void adoptAgentOwnedTab(tab, groupAgent, `Adopted a tab opened in the ${groupAgent} group`);
    return;
  }
  const entry = { tab, at: Date.now() };
  recentUnmatchedTabs.push(entry);
  // No windowOpen claimed it (a Ctrl+click or middle-click, for example): fall
  // back to Chrome's opener, which is accurate for those.
  setTimeout(() => {
    const index = recentUnmatchedTabs.indexOf(entry);
    if (index === -1) return;
    recentUnmatchedTabs.splice(index, 1);
    if (tab.openerTabId && attachedTabs.has(tab.openerTabId)) {
      claimPopup(tab, { openerTabId: tab.openerTabId, url: null });
    }
  }, POPUP_MATCH_MS);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  inflightRequests.delete(tabId);
  lastNetworkActivity.delete(tabId);
  for (const key of lastSnapshots.keys()) if (key.startsWith(`${tabId}::`)) lastSnapshots.delete(key);
  pendingDialogs.delete(tabId);
  lastUserInputAt.delete(tabId);
  handoffs.delete(tabId);
  agentInputUntil.delete(tabId);
  attachedTabs.delete(tabId);
  attachingTabs.delete(tabId);
  cursorPositions.delete(tabId);
  lastScreenshots.delete(tabId);
  consoleMessages.delete(tabId);
  networkEntries.delete(tabId);
  tabAgents.delete(tabId);
});

/**
 * Reconcile an attached tab with the group it now sits in. Dragging a tab from
 * one agent's group to another hands it over; dragging it out of every agent
 * group detaches it, so no agent keeps driving a tab outside its workspace.
 */
async function reconcileTabGroup(tabId) {
  // An attach in flight is mid-way through creating and titling its group, so
  // the group legitimately looks nameless for a moment.
  if (attachingTabs.has(tabId)) return;
  let owner;
  try {
    owner = await agentOwningGroup(await chrome.tabs.get(tabId));
  } catch {
    return;
  }
  const recorded = tabAgents.get(tabId) ?? null;
  if (owner === recorded) return;
  if (owner) {
    tabAgents.set(tabId, owner);
    rememberAgent(owner);
    setAgentStatus(owner, "connected");
    recordActivity("tab", `Moved into the ${owner} group`, { tabId, agent: owner });
    return;
  }
  await detachTab(tabId, "Detached after being moved out of its agent group");
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (attachedTabs.has(tabId) && changeInfo.url && !isControllableUrl(changeInfo.url)) {
    void detachTab(tabId, "Detached because Chrome does not allow control of this page");
    return;
  }
  if (attachedTabs.has(tabId) && changeInfo.groupId !== undefined) {
    void reconcileTabGroup(tabId);
    return;
  }
  if (!attachedTabs.has(tabId) && changeInfo.groupId !== undefined) {
    void agentForTab(tab).then((agent) => {
      if (agent) {
        void adoptAgentOwnedTab(tab, agent, `Adopted a tab moved into the ${agent} group`);
      }
    });
  }
});

chrome.tabGroups.onCreated.addListener((group) => {
  if (knownAgentFromGroupTitle(group.title)) {
    void adoptTabsInAgentGroup(group.id);
  }
});

chrome.tabGroups.onUpdated.addListener((group) => {
  const agent = knownAgentFromGroupTitle(group.title);
  if (!agent) {
    return;
  }
  // Latch rewrites the title on every status change, which fires this listener.
  // Skip our own writes; re-running adoption twice per command would retry
  // attaching any tab in the group that cannot be attached.
  const owned = agentGroupsByKey.get(groupKey(group.windowId, agent)) === group.id;
  if (owned && group.title === groupTitleFor(agent, statusForAgent(agent))) {
    return;
  }
  void adoptTabsInAgentGroup(group.id);
});

chrome.tabGroups.onRemoved.addListener((group) => {
  const orphaned = new Set();
  for (const [key, id] of agentGroupsByKey.entries()) {
    if (id !== group.id) continue;
    orphaned.add(key.slice(key.indexOf("::") + 2));
    agentGroupsByKey.delete(key);
  }
  // Drop the status once an agent holds no groups at all, so a stale "Done"
  // does not reappear on its next group.
  for (const agent of orphaned) {
    const stillOwns = [...agentGroupsByKey.keys()].some((key) => key.endsWith(`::${agent}`));
    if (!stillOwns) agentStatuses.delete(agent);
  }
});

async function uiState() {
  const tab = await currentTab();
  return {
    connected: Boolean(nativePort),
    currentTab: tab
      ? {
          id: tab.id,
          title: tab.title,
          url: tab.url,
          origin: originForUrl(tab.url),
          controllable: isControllableUrl(tab.url),
          attached: attachedTabs.has(tab.id),
        }
      : null,
    attachedTabIds: [...attachedTabs],
    agents: agentSummary(),
    statuses: statusSummary(),
    activity: activity.slice(0, 10),
  };
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  const handlers = {
    ui_get_state: () => uiState(),
    // The popup is a person acting directly, so it gets its own group label.
    ui_attach: async ({ tabId, agent }) => {
      await hydrateAgentSessions();
      const name = claimAgentName(normalizeAgentName(agent) ?? "Me", "ui:popup");
      return attachTab(tabId, name, { takeover: true });
    },
    ui_detach: ({ tabId }) => detachTab(tabId),
    ui_retry_connection: async () => {
      if (nativePort) {
        nativePort.disconnect();
        nativePort = null;
      }
      connectNativeHost();
      return { retrying: true };
    },
  };
  const handler = handlers[message?.type];
  if (!handler) {
    return false;
  }
  Promise.resolve(handler(message))
    .then((result) => sendResponse({ ok: true, result }))
    .catch((error) => sendResponse({ ok: false, error: error.message ?? String(error) }));
  return true;
});

chrome.runtime.onInstalled.addListener(() => {
  recordActivity("setup", "Extension installed. Install the native host to connect your agents.");
  connectNativeHost();
});
chrome.runtime.onStartup.addListener(connectNativeHost);
connectNativeHost();
