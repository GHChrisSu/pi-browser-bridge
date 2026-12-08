import { ADVANCED_COMMANDS, executeAdvancedCommand, initAdvancedCapabilities } from "./advanced.js";
import {
  ATTENTION_HUMAN_REQUIRED,
  ATTENTION_NONE,
  clearAttentionForTab,
  detectAttention,
  getAttentionForTab,
  isMutatingCommand,
  readAttentionMap,
  reasonText,
  setAttentionForTab,
  statusFor,
} from "./attention.js";
import {
  MAX_SELECTION_CHARS,
  createQueueState,
  isStale,
  normalizeSelection,
  pushAction,
  takeAction,
} from "./quick-actions.js";

const BRIDGE_URL = "ws://127.0.0.1:43177/bridge";
const RECONNECT_ALARM = "pi-browser-bridge-reconnect";
const MAX_TEXT = 24_000;
const MAX_INTERACTIVES = 100;
const WORKSPACE_PREFIX = "Pi Bridge: ";
const WORKSPACE_COLORS = new Set(["grey", "blue", "red", "yellow", "green", "pink", "purple", "cyan", "orange"]);
const MAX_BACKGROUND_READS = 5;
const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024;
const MAX_DOWNLOAD_TIMEOUT_MS = 120_000;
const MAX_AX_NODES = 10_000;
const DEFAULT_AX_PAGE_SIZE = 200;
const MAX_AX_PAGE_SIZE = 300;
const AX_SNAPSHOT_TTL_MS = 120_000;
const MAX_AX_SNAPSHOTS = 4;
const AX_INTERACTIVE_ROLES = new Set(["button", "link", "checkbox", "radio", "switch", "tab", "menuitem", "menuitemcheckbox", "menuitemradio", "option", "combobox", "listbox", "textbox", "searchbox", "slider", "spinbutton", "treeitem", "gridcell"]);
const AX_SAFE_PROPERTIES = new Set(["busy", "checked", "disabled", "editable", "expanded", "focusable", "focused", "invalid", "level", "multiselectable", "placeholder", "pressed", "readonly", "required", "selected", "settable"]);
const QUICK_ACTION_MENU_ITEMS = [
  { id: "pi-bridge-explain", title: "Explain selection with Pi", action: "explain" },
  { id: "pi-bridge-translate", title: "Translate selection with Pi", action: "translate" },
];
const AGENT_SETTINGS_KEY = "piBrowserBridgeAgentSettings";
const SELECTION_STORAGE_KEY = "piBrowserBridgeSelection";
const QUICK_ACTIONS_STORAGE_KEY = "piBrowserBridgeQuickActions";
const AGENT_SOUND_IDS = ["chime", "ping", "alert"];
const AGENT_ANTIBOT_BEHAVIORS = ["pause_and_ask", "slow_down", "stop"];
const AGENT_JOURNAL_DETAILS = ["snippets", "detailed"];
const DEFAULT_AGENT_SETTINGS = {
  sound_enabled: true,
  sound_id: "chime",
  antibot_behavior: "pause_and_ask",
  journal_detail: "snippets",
  status_colors: true,
};
const PROFILE_STORAGE_KEY = "piBrowserBridgeProfile";
// Mutating commands that act on an existing tab; a marked tab blocks exactly these.
const TAB_SCOPED_MUTATIONS = new Set([
  "navigate", "click", "fill_form", "type_text", "press_key", "click_by_role", "fill_by_role",
  "fill_accessibility_node", "click_dom_node", "click_accessibility_node", "upload_file",
  "download_media", "execute_js", "inject_css", "modify_dom", "handoff",
]);
const PROFILE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SENSITIVE_NAME = /password|passcode|secret|token|csrf|authenticity|one.?time|otp|2fa|verification.?code|recovery.?code|private.?key/i;
const SAFE_KEYS = new Set(["Enter", "Escape", "Tab", "Backspace", "Delete", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown", " "]);

let socket = null;
let connectionState = "disconnected";
let reconnectTimer = null;
let reconnectDelay = 800;
let connectLock = null;
let refused = false;
let connectionNote = "Start or reload a Pi session. The extension reconnects automatically.";
let profileIdentity = null;
const debuggerQueues = new Map();
const debuggerAttachedTabs = new Set();
const accessibilitySnapshots = new Map();
const handoffWaiters = new Map();
const profileIdentityReady = loadProfileIdentity().then((identity) => {
  profileIdentity = identity;
  return identity;
});

function createHandoffWaiter(tabId, handoffId, timeoutMs) {
  let settled = false;
  let timer;
  let resolvePromise;
  const promise = new Promise((resolve) => { resolvePromise = resolve; });
  const finish = (result) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    handoffWaiters.delete(handoffId);
    resolvePromise(result);
  };
  handoffWaiters.set(handoffId, { tabId, finish });
  timer = setTimeout(() => finish({ action: "timeout" }), timeoutMs);
  return { promise, cancel: () => finish({ action: "cancel" }) };
}

async function loadProfileIdentity() {
  const stored = (await chrome.storage.local.get(PROFILE_STORAGE_KEY))[PROFILE_STORAGE_KEY];
  const storedName = normalizeProfileName(stored?.name);
  if (typeof stored?.id === "string" && PROFILE_ID_PATTERN.test(stored.id) && storedName) {
    return { id: stored.id, name: storedName };
  }
  const id = crypto.randomUUID();
  const identity = { id, name: `Chrome profile ${id.slice(0, 4)}` };
  await chrome.storage.local.set({ [PROFILE_STORAGE_KEY]: identity });
  return identity;
}

function normalizeProfileName(value) {
  return String(value || "").normalize("NFC").replace(/\p{Cc}/gu, " ").replace(/\s+/g, " ").trim().slice(0, 40);
}

async function saveProfileName(value) {
  const identity = await profileIdentityReady;
  const name = normalizeProfileName(value) || `Chrome profile ${identity.id.slice(0, 4)}`;
  identity.name = name;
  await chrome.storage.local.set({ [PROFILE_STORAGE_KEY]: identity });
  if (socket && socket.readyState < WebSocket.CLOSING) {
    const previous = socket;
    socket = null;
    previous.close(1000, "Profile name changed");
  }
  refused = false;
  connect();
  return { profile_id: identity.id, profile_name: identity.name };
}

function status() {
  return {
    connected: connectionState === "connected",
    state: connectionState,
    extension_version: chrome.runtime.getManifest().version,
    profile_id: profileIdentity?.id || null,
    profile_name: profileIdentity?.name || "Loading profile…",
    note: connectionNote,
  };
}

function setState(next, note) {
  connectionState = next;
  if (next === "connected") connectionNote = "Local connection to Pi is active.";
  else if (typeof note === "string" && note) connectionNote = note.slice(0, 300);
  else if (next === "connecting") connectionNote = `Connecting to Pi Bridge on ${BRIDGE_URL}.`;
  else if (next === "refused") connectionNote = "This extension was refused by the paired Pi Bridge. Use reset_pairing only when intentionally replacing the extension.";
  else connectionNote = `Cannot reach ${BRIDGE_URL}. The local broker may be stopped after its idle timeout; start or reconnect a Pi session. If Pi is already active, another session may own port 43177.`;
  try {
    chrome.runtime.sendMessage({ type: "pi-browser-bridge:state", status: status() }, () => void chrome.runtime.lastError);
  } catch {
    // The popup is usually closed; service worker state remains authoritative.
  }
}

function scheduleReconnect(delay = reconnectDelay) {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(connect, delay + Math.floor(Math.random() * 250));
  reconnectDelay = Math.min(Math.round(reconnectDelay * 1.7), 15_000);
}

function connect() {
  if (connectLock) return connectLock;
  connectLock = (async () => {
    await profileIdentityReady;
    clearTimeout(reconnectTimer);
    if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) return;

    setState(refused ? "refused" : "connecting");
    let ws;
    try {
      ws = new WebSocket(BRIDGE_URL);
    } catch (error) {
      setState("disconnected", `Could not start the local Pi Bridge connection: ${safeError(error)}`);
      scheduleReconnect();
      return;
    }
    socket = ws;

    ws.onopen = () => {
      if (socket !== ws || ws.readyState !== WebSocket.OPEN) return;
      ws.send(JSON.stringify({
        type: "hello",
        extensionId: chrome.runtime.id,
        version: chrome.runtime.getManifest().version,
        profileId: profileIdentity.id,
        profileName: profileIdentity.name,
      }));
    };

    ws.onmessage = async (event) => {
      let message;
      try { message = JSON.parse(event.data); } catch { return; }
      if (message.type === "hello_ack") {
        refused = false;
        reconnectDelay = 800;
        setState("connected");
        return;
      }
      if (message.type === "hello_refused") {
        refused = true;
        setState("refused", `Pairing refused: ${String(message.reason || "the server requires a different extension ID").slice(0, 240)}`);
        try { ws.close(4409, "Bridge pairing refused"); } catch {}
        return;
      }
      if (message.type === "ping") {
        ws.send(JSON.stringify({ type: "pong", at: Date.now() }));
        return;
      }
      if (message.type !== "command" || typeof message.id !== "string") return;

      try {
        const data = await executeCommand(message.command, message.params || {});
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "result", id: message.id, data }));
      } catch (error) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "error", id: message.id, error: safeError(error) }));
        }
      }
    };

    ws.onclose = (event) => {
      if (socket !== ws) return;
      socket = null;
      const pairingRefused = refused || event.code === 4409;
      setState(pairingRefused ? "refused" : "disconnected", pairingRefused
        ? "A different Chrome extension is paired. Call reset_pairing only when intentionally replacing it."
        : `Pi Bridge disconnected from ${BRIDGE_URL}. The local broker stops after its idle timeout when no Pi MCP client remains. It retries automatically when Pi reconnects; if Pi is already active, another session may own port 43177.`);
      scheduleReconnect(pairingRefused ? 15_000 : reconnectDelay);
    };
    ws.onerror = () => {
      // onclose owns reconnect scheduling.
    };
  })().finally(() => { connectLock = null; });
  return connectLock;
}

function safeError(error) {
  const text = error instanceof Error ? error.message : String(error);
  return text.slice(0, 500);
}

async function getTab(tabId) {
  if (Number.isInteger(tabId)) return chrome.tabs.get(tabId);
  const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tabs[0]?.id) throw new Error("No active Chrome tab is available");
  return tabs[0];
}

async function readAgentSettings() {
  const storage = globalThis.chrome?.storage?.local;
  if (!storage) return { ...DEFAULT_AGENT_SETTINGS };
  try {
    const stored = (await storage.get(AGENT_SETTINGS_KEY))?.[AGENT_SETTINGS_KEY];
    return { ...DEFAULT_AGENT_SETTINGS, ...(stored && typeof stored === "object" && !Array.isArray(stored) ? stored : {}) };
  } catch {
    return { ...DEFAULT_AGENT_SETTINGS };
  }
}

function validateAgentSettings(patch) {
  const errors = [];
  const clean = {};
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    throw new Error("configure_agent expects a settings object");
  }
  if (patch.sound_enabled !== undefined) {
    if (typeof patch.sound_enabled !== "boolean") errors.push("sound_enabled must be true or false");
    else clean.sound_enabled = patch.sound_enabled;
  }
  if (patch.sound_id !== undefined) {
    if (!AGENT_SOUND_IDS.includes(patch.sound_id)) errors.push(`sound_id must be one of: ${AGENT_SOUND_IDS.join(", ")}`);
    else clean.sound_id = patch.sound_id;
  }
  if (patch.antibot_behavior !== undefined) {
    if (!AGENT_ANTIBOT_BEHAVIORS.includes(patch.antibot_behavior)) errors.push(`antibot_behavior must be one of: ${AGENT_ANTIBOT_BEHAVIORS.join(", ")}`);
    else clean.antibot_behavior = patch.antibot_behavior;
  }
  if (patch.journal_detail !== undefined) {
    if (!AGENT_JOURNAL_DETAILS.includes(patch.journal_detail)) errors.push(`journal_detail must be one of: ${AGENT_JOURNAL_DETAILS.join(", ")}`);
    else clean.journal_detail = patch.journal_detail;
  }
  if (patch.status_colors !== undefined) {
    if (typeof patch.status_colors !== "boolean") errors.push("status_colors must be true or false");
    else clean.status_colors = patch.status_colors;
  }
  if (errors.length) throw new Error(`configure_agent: ${errors.join("; ")}`);
  return clean;
}

async function writeAgentSettings(patch) {
  const clean = validateAgentSettings(patch);
  const settings = { ...(await readAgentSettings()), ...clean };
  const storage = globalThis.chrome?.storage?.local;
  if (storage) {
    try { await storage.set({ [AGENT_SETTINGS_KEY]: settings }); } catch { /* storage may be unavailable */ }
  }
  return settings;
}

async function showQuickActionHint(text) {
  try {
    await chrome.action.setBadgeBackgroundColor({ color: "#ef6c00" });
    await chrome.action.setBadgeText({ text: "…" });
    await chrome.action.setTitle({ title: text });
    setTimeout(() => { void updateQuickActionBadge(); }, 3_000);
  } catch {
    // The action API may be unavailable in some Chrome builds.
  }
}

let quickActionMenusInstall = null;

function createQuickActionMenu(item) {
  const definition = { id: item.id, title: item.title, contexts: ["selection"] };
  chrome.contextMenus.create(definition, () => {
    const error = chrome.runtime.lastError;
    // Reading lastError keeps Chrome from logging an unchecked runtime error.
    if (!error) return;
    // A menu item with this id survived the removal (for example a previous
    // worker instance still owns it): drop that id explicitly and retry once.
    if (!/duplicate/i.test(error.message || "")) return;
    chrome.contextMenus.remove(item.id, () => {
      void chrome.runtime.lastError;
      chrome.contextMenus.create(definition, () => { void chrome.runtime.lastError; });
    });
  });
}

function installQuickActionMenus() {
  if (!globalThis.chrome?.contextMenus) return Promise.resolve();
  // The service worker can start while onInstalled/onStartup also ask for the
  // menus; Chrome rejects a second create() with the same id, so share one
  // installation promise instead of racing two removeAll/create cycles.
  if (!quickActionMenusInstall) {
    quickActionMenusInstall = (async () => {
      try {
        await chrome.contextMenus.removeAll();
      } catch {
        // A missing contextMenus API or a failing removal must not block the rest.
      }
      for (const item of QUICK_ACTION_MENU_ITEMS) {
        createQuickActionMenu(item);
      }
    })().finally(() => {
      quickActionMenusInstall = null;
    });
  }
  return quickActionMenusInstall;
}

async function handleQuickActionMenu(info, tab) {
  const item = QUICK_ACTION_MENU_ITEMS.find((candidate) => candidate.id === info?.menuItemId);
  if (!item) return;
  const text = String(info.selectionText || "").trim();
  const tabId = Number.isInteger(tab?.id) ? tab.id : null;
  if (!text || !Number.isInteger(tabId)) {
    await showQuickActionHint("Pi Bridge: select some text first");
    return;
  }
  const state = await readQueueState();
  const next = pushAction(state, {
    action: item.action,
    text,
    tab_id: tabId,
    url: String(tab?.url || info.pageUrl || "").slice(0, 2_048),
  });
  await writeQueueState(next);
  await updateQuickActionBadge();
  emitExtensionEvent({ kind: "action", event: "queued", tab_id: tabId, action: item.action, note: "The user requested a quick action from the Chrome context menu." });
}

async function readStoredMap(key) {
  const storage = globalThis.chrome?.storage?.local;
  if (!storage) return {};
  try {
    const stored = (await storage.get(key))?.[key];
    return stored && typeof stored === "object" && !Array.isArray(stored) ? stored : {};
  } catch {
    return {};
  }
}

async function storeSelection(tabId, selection) {
  if (!Number.isInteger(tabId)) return null;
  const storage = globalThis.chrome?.storage?.local;
  const map = await readStoredMap(SELECTION_STORAGE_KEY);
  const normalized = normalizeSelection(selection?.text);
  if (!normalized.text) {
    delete map[String(tabId)];
  } else {
    map[String(tabId)] = {
      text: normalized.text,
      url: String(selection?.url || "").slice(0, 2_048),
      captured_at: Number.isFinite(selection?.captured_at) ? selection.captured_at : Date.now(),
      truncated: normalized.truncated,
    };
  }
  if (storage) {
    try { await storage.set({ [SELECTION_STORAGE_KEY]: map }); } catch { /* storage may be unavailable */ }
  }
  return map[String(tabId)] || null;
}

async function readQueueState() {
  const storage = globalThis.chrome?.storage?.local;
  if (!storage) return createQueueState();
  try {
    const stored = (await storage.get(QUICK_ACTIONS_STORAGE_KEY))?.[QUICK_ACTIONS_STORAGE_KEY];
    if (!stored || typeof stored !== "object") return createQueueState();
    return { ...createQueueState(), ...stored };
  } catch {
    return createQueueState();
  }
}

async function writeQueueState(state) {
  const storage = globalThis.chrome?.storage?.local;
  if (storage) {
    try { await storage.set({ [QUICK_ACTIONS_STORAGE_KEY]: state }); } catch { /* storage may be unavailable */ }
  }
  return state;
}

async function updateQuickActionBadge() {
  const queue = await readQueueState();
  const attentionMap = await readAttentionMap();
  const entries = Object.values(attentionMap).filter((entry) => entry && entry.status);
  const needsHuman = entries.some((entry) => entry.status === ATTENTION_HUMAN_REQUIRED);
  const text = needsHuman ? "!" : entries.length ? "?" : queue?.waiting ? "•" : "";
  try {
    await chrome.action.setBadgeBackgroundColor({ color: needsHuman ? "#c62828" : queue?.waiting ? "#1565c0" : "#ef6c00" });
    await chrome.action.setBadgeText({ text });
  } catch {
    // The action API may be unavailable in some Chrome builds.
  }
}

function attentionFields(entry) {
  if (!entry || typeof entry !== "object") return { attention: ATTENTION_NONE, attention_reason: null, attention_detected_at: null };
  return {
    attention: entry.status || ATTENTION_NONE,
    attention_reason: entry.reason || null,
    attention_detected_at: entry.detected_at || null,
  };
}

async function updateAttentionBadge() {
  const map = await readAttentionMap();
  const entries = Object.values(map).filter((entry) => entry && entry.status);
  const needsHuman = entries.some((entry) => entry.status === ATTENTION_HUMAN_REQUIRED);
  const text = needsHuman ? "!" : entries.length ? "?" : "";
  try {
    await chrome.action.setBadgeBackgroundColor({ color: needsHuman ? "#c62828" : "#ef6c00" });
    await chrome.action.setBadgeText({ text });
  } catch {
    // The action API may be unavailable in some Chrome builds.
  }
}

async function resolveTargetTabId(params) {
  if (Number.isInteger(params?.tab_id)) return params.tab_id;
  try {
    const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    return Number.isInteger(tabs[0]?.id) ? tabs[0].id : null;
  } catch {
    return null;
  }
}

// A marked tab blocks mutations only; reads stay allowed (unless antibot_behavior is "stop").
const ATTENTION_ALWAYS_ALLOWED = new Set([
  "get_status", "list_tabs", "get_active_tab", "configure_agent", "get_selection", "get_pending_action",
]);

async function assertTabAllowed(command, params) {
  const name = String(command || "");
  if (ATTENTION_ALWAYS_ALLOWED.has(name)) return;
  const mutating = TAB_SCOPED_MUTATIONS.has(name) && isMutatingCommand(name);
  if (!mutating) {
    const settings = await readAgentSettings();
    if ((settings.antibot_behavior || "pause_and_ask") !== "stop") return;
  }
  const tabId = await resolveTargetTabId(params);
  if (!Number.isInteger(tabId)) return;
  const entry = await getAttentionForTab(tabId);
  if (!entry || entry.status !== ATTENTION_HUMAN_REQUIRED) return;
  const settings = await readAgentSettings();
  const behavior = settings.antibot_behavior || "pause_and_ask";
  if (!mutating && behavior !== "stop") return;
  const hint = behavior === "stop"
    ? "The agent is configured to stop working on this tab until a person resolves the check."
    : behavior === "slow_down"
      ? "The agent is configured to slow down: wait for the check to clear and retry later."
      : "Ask the user to solve the check in that tab, then retry.";
  emitExtensionEvent({ kind: "attention", event: "action_blocked", tab_id: tabId, attention: ATTENTION_HUMAN_REQUIRED, note: entry.reason || reasonText(entry.status, entry) });
  throw new Error(`requires_human: tab ${tabId} needs a human check before the agent can work with it — ${entry.reason || reasonText(entry.status, entry)}. ${hint}`);
}

async function inspectTabAttention(tabId) {
  if (!Number.isInteger(tabId)) return null;
  let page;
  try {
    page = await executeInTab(tabId, () => ({
      title: document.title,
      url: location.href,
      html: (document.documentElement?.outerHTML || "").slice(0, 200_000),
      text: (document.body?.innerText || "").slice(0, 4_000),
    }));
  } catch {
    return null;
  }
  if (!page || typeof page !== "object") return null;
  const detected = detectAttention({ page, http: { status: null, url: page.url, title: page.title } });
  return await applyTabAttention(tabId, detected);
}

async function applyTabAttention(tabId, detected) {
  const status = statusFor(detected);
  const map = await readAttentionMap();
  const previous = map[String(tabId)] || null;
  if (status === ATTENTION_NONE) {
    if (!previous) return null;
    await clearAttentionForTab(tabId);
    await updateAttentionBadge();
    return null;
  }
  const entry = {
    status,
    kind: detected?.kind || null,
    reason: reasonText(status, detected),
    detected_at: new Date().toISOString(),
  };
  await setAttentionForTab(tabId, entry);
  await updateAttentionBadge();
  if (previous?.status !== status) {
    emitExtensionEvent({ kind: "attention", event: "tab_marked", tab_id: tabId, attention: status, note: entry.reason });
    await notifyAttention(tabId, entry);
  }
  return entry;
}

// Sound and journal notifications for a newly marked tab.
const ATTENTION_SOUND_THROTTLE_MS = 5_000;
const attentionSoundPlayedAt = new Map();

async function ensureOffscreenDocument() {
  if (!globalThis.chrome?.offscreen?.createDocument) return false;
  try {
    const granted = await chrome.permissions.contains({ permissions: ["offscreen"] });
    if (!granted) return false;
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ["OFFSCREEN_DOCUMENT"],
      documentUrls: [chrome.runtime.getURL("offscreen.html")],
    });
    if (!contexts?.length) {
      await chrome.offscreen.createDocument({
        url: "offscreen.html",
        reasons: ["AUDIO_PLAYBACK"],
        justification: "Play a short alert sound when a tab needs a human check.",
      });
    }
    return true;
  } catch {
    return false;
  }
}

async function playAttentionSound(tabId, soundId) {
  const last = attentionSoundPlayedAt.get(tabId) || 0;
  if (Date.now() - last < ATTENTION_SOUND_THROTTLE_MS) return false;
  if (!await ensureOffscreenDocument()) return false;
  try {
    await chrome.runtime.sendMessage({ type: "pi-browser-bridge:play-sound", sound_id: soundId });
    attentionSoundPlayedAt.set(tabId, Date.now());
    return true;
  } catch {
    return false;
  }
}

function emitExtensionEvent(event) {
  if (!socket || socket.readyState !== WebSocket.OPEN) return false;
  try {
    socket.send(JSON.stringify({ type: "event", event: { ...event, ts: Date.now() } }));
    return true;
  } catch {
    return false;
  }
}

async function notifyAttention(tabId, entry) {
  const settings = await readAgentSettings();
  let sound = false;
  if (settings.sound_enabled !== false) sound = await playAttentionSound(tabId, settings.sound_id || "chime");
  return { tab_id: tabId, status: entry?.status || ATTENTION_NONE, sound };
}

function redactedUrl(value) {
  try {
    const url = new URL(value);
    for (const key of [...url.searchParams.keys()]) {
      if (SENSITIVE_NAME.test(key)) url.searchParams.set(key, "[REDACTED]");
    }
    url.hash = "";
    return url.href;
  } catch { return String(value || "").slice(0, 500); }
}

function isSafeWebUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error("Use an absolute HTTP or HTTPS URL"); }
  if (!new Set(["http:", "https:"]).has(url.protocol)) throw new Error("Only HTTP and HTTPS pages can be opened");
  if (url.username || url.password) throw new Error("URLs with embedded usernames or passwords are refused");
  return url.href;
}

function targetFor(tabId) {
  return { tabId };
}

async function executeInTab(tabId, func, args = []) {
  const results = await chrome.scripting.executeScript({ target: targetFor(tabId), func, args });
  const result = results?.[0]?.result;
  if (result && typeof result === "object" && typeof result.__piBrowserBridgeError === "string") {
    throw new Error(result.__piBrowserBridgeError);
  }
  return result;
}

function textLimit(value, fallback = 12_000, maximum = MAX_TEXT) {
  return Math.max(500, Math.min(Number(value) || fallback, maximum));
}

async function readPage(tabId, limit) {
  return executeInTab(tabId, (max) => {
    const text = document.body?.innerText || "";
    return {
      title: document.title,
      url: `${location.origin}${location.pathname}`,
      text: text.slice(0, max),
      truncated: text.length > max,
    };
  }, [limit]);
}

async function withDebugger(tabId, operation) {
  const previous = debuggerQueues.get(tabId) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => { release = resolve; });
  const tail = previous.then(() => current);
  debuggerQueues.set(tabId, tail);
  await previous.catch(() => {});

  const target = { tabId };
  let attached = false;
  try {
    await chrome.debugger.attach(target, "1.3");
    attached = true;
    debuggerAttachedTabs.add(tabId);
    return await operation(target);
  } catch (error) {
    throw new Error(`Chrome accessibility operation failed: ${safeError(error)}`);
  } finally {
    if (attached) {
      debuggerAttachedTabs.delete(tabId);
      await chrome.debugger.detach(target).catch(() => {});
    }
    release();
    if (debuggerQueues.get(tabId) === tail) debuggerQueues.delete(tabId);
  }
}

async function handleJavaScriptDialog(tabId, action, promptText) {
  const target = { tabId };
  const alreadyAttached = debuggerAttachedTabs.has(tabId);
  let attachedHere = false;
  try {
    if (!alreadyAttached) {
      await chrome.debugger.attach(target, "1.3");
      attachedHere = true;
      debuggerAttachedTabs.add(tabId);
    }
    await chrome.debugger.sendCommand(target, "Page.handleJavaScriptDialog", {
      accept: action === "accept",
      ...(action === "accept" && promptText ? { promptText: String(promptText).slice(0, 2_000) } : {}),
    });
    return { handled: true, action, tab_id: tabId };
  } catch (error) {
    throw new Error(`Chrome dialog operation failed: ${safeError(error)}`);
  } finally {
    if (attachedHere) {
      debuggerAttachedTabs.delete(tabId);
      await chrome.debugger.detach(target).catch(() => {});
    }
  }
}

function axString(field) {
  return typeof field?.value === "string" ? field.value : "";
}

function sanitizeAxNodes(nodes) {
  return nodes.slice(0, MAX_AX_NODES).map((node) => ({
    nodeId: String(node.nodeId),
    parentId: node.parentId == null ? null : String(node.parentId),
    role: { value: axString(node.role) },
    name: { value: axString(node.name).slice(0, 240) },
    ignored: Boolean(node.ignored),
    childIds: Array.isArray(node.childIds) ? node.childIds.map(String) : [],
    backendDOMNodeId: Number.isInteger(node.backendDOMNodeId) ? node.backendDOMNodeId : undefined,
    properties: (node.properties || []).filter((property) => AX_SAFE_PROPERTIES.has(property.name)).map((property) => ({
      name: property.name,
      value: { value: property.value?.value },
    })),
  }));
}

function axSafeNode(node) {
  const properties = {};
  for (const property of node.properties || []) {
    if (!AX_SAFE_PROPERTIES.has(property.name)) continue;
    const value = property.value?.value;
    if (["string", "boolean", "number"].includes(typeof value)) properties[property.name] = value;
  }
  return {
    node_id: String(node.nodeId),
    parent_node_id: node.parentId == null ? null : String(node.parentId),
    role: axString(node.role) || "unknown",
    name: axString(node.name).replace(/\s+/g, " ").slice(0, 240),
    ignored: Boolean(node.ignored),
    interactive: AX_INTERACTIVE_ROLES.has(axString(node.role)),
    child_count: Array.isArray(node.childIds) ? node.childIds.length : 0,
    properties,
  };
}

function pruneAccessibilitySnapshots() {
  const cutoff = Date.now() - AX_SNAPSHOT_TTL_MS;
  for (const [id, snapshot] of accessibilitySnapshots) {
    if (snapshot.createdAt < cutoff) accessibilitySnapshots.delete(id);
  }
  while (accessibilitySnapshots.size >= MAX_AX_SNAPSHOTS) {
    accessibilitySnapshots.delete(accessibilitySnapshots.keys().next().value);
  }
}

async function accessibilityTree(tabId, offsetValue = 0, limitValue = DEFAULT_AX_PAGE_SIZE, snapshotId) {
  const tab = await chrome.tabs.get(tabId);
  const offset = Math.max(0, Number.isInteger(offsetValue) ? offsetValue : 0);
  const limit = Math.max(1, Math.min(Number(limitValue) || DEFAULT_AX_PAGE_SIZE, MAX_AX_PAGE_SIZE));
  let snapshot = typeof snapshotId === "string" ? accessibilitySnapshots.get(snapshotId) : null;
  if (snapshotId && (!snapshot || snapshot.tabId !== tab.id || Date.now() - snapshot.createdAt > AX_SNAPSHOT_TTL_MS)) {
    accessibilitySnapshots.delete(snapshotId);
    throw new Error("Accessibility snapshot expired or belongs to another tab; request a new snapshot");
  }
  if (snapshotId && snapshot && (redactedUrl(tab.url) !== snapshot.url || (tab.title || "") !== snapshot.title)) {
    accessibilitySnapshots.delete(snapshotId);
    throw new Error("The page changed after the accessibility snapshot; request a new snapshot");
  }
  if (!snapshot) {
    const fullTree = await withDebugger(tab.id, async (target) => {
      await chrome.debugger.sendCommand(target, "Accessibility.enable");
      const result = await chrome.debugger.sendCommand(target, "Accessibility.getFullAXTree");
      return Array.isArray(result?.nodes) ? result.nodes : [];
    });
    const boundedNodes = sanitizeAxNodes(fullTree);
    snapshot = {
      tabId: tab.id,
      url: redactedUrl(tab.url),
      title: tab.title || "",
      createdAt: Date.now(),
      totalNodes: fullTree.length,
      truncated: fullTree.length > MAX_AX_NODES,
      nodes: boundedNodes,
      nodesById: new Map(boundedNodes.map((node) => [String(node.nodeId), node])),
    };
    pruneAccessibilitySnapshots();
    snapshotId = crypto.randomUUID();
    accessibilitySnapshots.set(snapshotId, snapshot);
  }
  const page = snapshot.nodes.slice(offset, offset + limit).map(axSafeNode);
  const nextOffset = offset + page.length < snapshot.nodes.length ? offset + page.length : null;
  return {
    snapshot_id: snapshotId,
    tab_id: tab.id,
    title: snapshot.title,
    url: redactedUrl(tab.url),
    total_nodes: snapshot.totalNodes,
    returned_nodes: page.length,
    offset,
    next_offset: nextOffset,
    truncated: snapshot.truncated,
    nodes: page,
    note: "Accessibility node IDs are valid only for this snapshot. Values are omitted; request another page with the same snapshot_id and next_offset.",
  };
}

async function clickAccessibilityNode(tabId, snapshotId, nodeId) {
  const snapshot = accessibilitySnapshots.get(snapshotId);
  if (!snapshot || snapshot.tabId !== tabId || Date.now() - snapshot.createdAt > AX_SNAPSHOT_TTL_MS) {
    throw new Error("Accessibility snapshot expired or belongs to another tab; request a fresh get_accessibility_tree result");
  }
  const cachedNode = snapshot.nodesById.get(String(nodeId));
  if (!cachedNode) throw new Error("Node ID is not part of this accessibility snapshot");
  const safeNode = axSafeNode(cachedNode);
  if (safeNode.ignored || !safeNode.interactive) throw new Error("Only visible interactive accessibility nodes can be clicked");
  if (safeNode.properties.disabled === true) throw new Error("Accessibility node is disabled");

  const tab = await chrome.tabs.get(tabId);
  const currentUrl = redactedUrl(tab.url);
  if (currentUrl !== snapshot.url || (tab.title || "") !== snapshot.title) {
    throw new Error("The page changed after the accessibility snapshot; request a fresh tree before clicking");
  }

  const activeBefore = (await chrome.tabs.query({ active: true, windowId: tab.windowId }))[0]?.id === tab.id;
  const clicked = await withDebugger(tab.id, async (target) => {
    await chrome.debugger.sendCommand(target, "Accessibility.enable");
    const latestResult = await chrome.debugger.sendCommand(target, "Accessibility.getFullAXTree");
    const latestNodes = sanitizeAxNodes(Array.isArray(latestResult?.nodes) ? latestResult.nodes : []);
    const node = latestNodes.find((candidate) => String(candidate.nodeId) === String(nodeId));
    const currentSafeNode = node ? axSafeNode(node) : null;
    if (!node || !currentSafeNode || node.backendDOMNodeId !== cachedNode.backendDOMNodeId || node.ignored || axString(node.role) !== safeNode.role || axString(node.name).replace(/\s+/g, " ").slice(0, 240) !== safeNode.name) {
      throw new Error("Accessibility node is stale; request a fresh tree before clicking");
    }
    if (currentSafeNode.properties.disabled === true) throw new Error("Accessibility node is disabled");
    if (!Number.isInteger(node.backendDOMNodeId)) throw new Error("Accessibility node has no browser target");

    await chrome.debugger.sendCommand(target, "DOM.enable");
    await chrome.debugger.sendCommand(target, "DOM.scrollIntoViewIfNeeded", { backendNodeId: node.backendDOMNodeId });
    const description = await chrome.debugger.sendCommand(target, "DOM.describeNode", { backendNodeId: node.backendDOMNodeId });
    const domNode = description.node;
    const attributes = Object.fromEntries(Array.from({ length: (domNode.attributes || []).length / 2 }, (_, index) => [domNode.attributes[index * 2], domNode.attributes[index * 2 + 1]]));
    const domTag = String(domNode.nodeName).toLowerCase();
    if (domTag === "input" && ["file", "hidden"].includes(String(attributes.type || "").toLowerCase())) {
      throw new Error("File and hidden inputs cannot be clicked through this tool");
    }
    if (attributes.disabled !== undefined || String(attributes["aria-disabled"] || "").toLowerCase() === "true") {
      throw new Error("Accessibility node is disabled");
    }
    if (domTag === "a" && /^(javascript|data):/i.test(String(attributes.href || ""))) {
      throw new Error("Script and data links are refused");
    }

    const { quads } = await chrome.debugger.sendCommand(target, "DOM.getContentQuads", { backendNodeId: node.backendDOMNodeId });
    const quad = (quads || []).find((candidate) => Array.isArray(candidate) && candidate.length >= 8);
    if (!quad) throw new Error("Accessibility node has no visible click target");
    const x = Math.round((quad[0] + quad[2] + quad[4] + quad[6]) / 4);
    const y = Math.round((quad[1] + quad[3] + quad[5] + quad[7]) / 4);
    await chrome.debugger.sendCommand(target, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none", buttons: 0 });
    await chrome.debugger.sendCommand(target, "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
    await chrome.debugger.sendCommand(target, "Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 });
    return { x, y };
  });
  const activeAfter = (await chrome.tabs.query({ active: true, windowId: tab.windowId }))[0]?.id === tab.id;
  return {
    clicked: true,
    tab_id: tab.id,
    node_id: String(nodeId),
    role: safeNode.role,
    name: safeNode.name,
    point: clicked,
    active_tab_unchanged: activeBefore === activeAfter,
  };
}

async function getVisibleDom(tabId, offset, limit, snapshotId) {
  const snapshotPage = await accessibilityTree(tabId, 0, 1, snapshotId);
  const snapshot = accessibilitySnapshots.get(snapshotPage.snapshot_id);
  const matches = snapshot.nodes.map(axSafeNode).filter((node) => node.interactive && !node.ignored);
  const start = Math.max(0, Number.isInteger(offset) ? offset : 0);
  const size = Math.max(1, Math.min(Number(limit) || DEFAULT_AX_PAGE_SIZE, MAX_AX_PAGE_SIZE));
  const nodes = matches.slice(start, start + size);
  const nextOffset = start + nodes.length < matches.length ? start + nodes.length : null;
  return {
    snapshot_id: snapshotPage.snapshot_id,
    tab_id: tabId,
    title: snapshot.title,
    url: snapshotPage.url,
    total_nodes: matches.length,
    returned_nodes: nodes.length,
    offset: start,
    next_offset: nextOffset,
    truncated: snapshot.truncated,
    nodes,
    note: "Lists accessibility-exposed interactive nodes across the document, including below the fold. Use snapshot_id with click_dom_node; clicking scrolls the target into view.",
  };
}

function accessibilityRoleMatches(tabId, role, name, exact, limit, offset, snapshotId) {
  const snapshotPagePromise = accessibilityTree(tabId, 0, 1, snapshotId);
  return snapshotPagePromise.then((snapshotPage) => {
    const snapshot = accessibilitySnapshots.get(snapshotPage.snapshot_id);
    const roleName = String(role || "").trim().toLowerCase();
    const requestedName = String(name || "").normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase();
    const found = snapshot.nodes.map(axSafeNode).filter((node) => {
      if (node.ignored || node.role.toLowerCase() !== roleName) return false;
      if (!requestedName) return true;
      const accessibleName = node.name.normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase();
      return exact ? accessibleName === requestedName : accessibleName.includes(requestedName);
    });
    const start = Math.max(0, Number.isInteger(offset) ? offset : 0);
    const size = Math.max(1, Math.min(Number(limit) || 20, 100));
    const matches = found.slice(start, start + size);
    return {
      snapshot_id: snapshotPage.snapshot_id,
      tab_id: tabId,
      role: roleName,
      name: String(name || ""),
      exact: Boolean(exact),
      total_matches: found.length,
      offset: start,
      next_offset: start + matches.length < found.length ? start + matches.length : null,
      matches,
    };
  });
}

async function fillAccessibilityNode(tabId, snapshotId, nodeId, value) {
  const text = String(value ?? "");
  if (text.length > 10_000) throw new Error("Text must be under 10000 characters");
  const snapshot = accessibilitySnapshots.get(snapshotId);
  if (!snapshot || snapshot.tabId !== tabId || Date.now() - snapshot.createdAt > AX_SNAPSHOT_TTL_MS) {
    throw new Error("Accessibility snapshot expired or belongs to another tab; request a fresh tree before filling");
  }
  const cached = snapshot.nodesById.get(String(nodeId));
  if (!cached) throw new Error("Node ID is not part of this accessibility snapshot");
  const cachedSafe = axSafeNode(cached);
  if (cachedSafe.ignored || !["textbox", "searchbox"].includes(cachedSafe.role)) {
    throw new Error("Only accessibility textboxes and searchboxes can be filled");
  }
  const tab = await chrome.tabs.get(tabId);
  const currentUrl = redactedUrl(tab.url || "about:blank");
  if (currentUrl !== snapshot.url || (tab.title || "") !== snapshot.title) {
    throw new Error("The page changed after the accessibility snapshot; request a fresh tree before filling");
  }

  return await withDebugger(tab.id, async (target) => {
    await chrome.debugger.sendCommand(target, "Accessibility.enable");
    const latest = await chrome.debugger.sendCommand(target, "Accessibility.getFullAXTree");
    const current = sanitizeAxNodes(Array.isArray(latest?.nodes) ? latest.nodes : []).find((node) => String(node.nodeId) === String(nodeId));
    if (!current || current.backendDOMNodeId !== cached.backendDOMNodeId || current.ignored || axString(current.role) !== cachedSafe.role || axString(current.name).replace(/\s+/g, " ").slice(0, 240) !== cachedSafe.name) {
      throw new Error("Accessibility node is stale; request a fresh tree before filling");
    }
    const safeCurrent = axSafeNode(current);
    if (safeCurrent.properties.disabled === true || safeCurrent.properties.readonly === true || safeCurrent.properties.editable === false) {
      throw new Error("Accessibility textbox is disabled, readonly, or not editable");
    }

    await chrome.debugger.sendCommand(target, "DOM.enable");
    await chrome.debugger.sendCommand(target, "DOM.scrollIntoViewIfNeeded", { backendNodeId: current.backendDOMNodeId });
    const description = await chrome.debugger.sendCommand(target, "DOM.describeNode", { backendNodeId: current.backendDOMNodeId });
    const domNode = description.node;
    const attributes = Object.fromEntries(Array.from({ length: (domNode.attributes || []).length / 2 }, (_, index) => [domNode.attributes[index * 2], domNode.attributes[index * 2 + 1]]));
    const tag = String(domNode.nodeName || "").toLowerCase();
    const type = String(attributes.type || "").toLowerCase();
    const details = [attributes.name, attributes.id, attributes.autocomplete, attributes["aria-label"], attributes.placeholder, safeCurrent.name].join(" ").toLowerCase();
    if (["password", "hidden", "file"].includes(type) || SENSITIVE_NAME.test(details)) throw new Error("Refusing to fill a sensitive field");
    if (attributes.disabled !== undefined || attributes.readonly !== undefined || String(attributes["aria-disabled"] || "").toLowerCase() === "true") {
      throw new Error("Accessibility textbox is disabled or readonly");
    }

    const isEditableControl = tag === "textarea"
      || (tag === "input" && ["text", "email", "search", "tel", "url", "number"].includes(type))
      || (attributes.contenteditable !== undefined && String(attributes.contenteditable).toLowerCase() !== "false");
    if (!isEditableControl) throw new Error("Only ordinary text inputs, textareas, and contenteditable textboxes can be filled");

    const { object } = await chrome.debugger.sendCommand(target, "DOM.resolveNode", { backendNodeId: current.backendDOMNodeId });
    if (!object?.objectId) throw new Error("Could not resolve the accessibility textbox in the page");
    const objectId = object.objectId;
    try {
      const selection = await chrome.debugger.sendCommand(target, "Runtime.callFunctionOn", {
        objectId,
        functionDeclaration: `function () {
          this.focus({ preventScroll: true });
          const active = document.activeElement;
          if (active !== this && !(this.isContentEditable && this.contains(active))) return false;
          if (this instanceof HTMLInputElement || this instanceof HTMLTextAreaElement) {
            this.select();
            return true;
          }
          if (this.isContentEditable) {
            const range = document.createRange();
            range.selectNodeContents(this);
            const selection = window.getSelection();
            selection.removeAllRanges();
            selection.addRange(range);
            return true;
          }
          return false;
        }`,
        returnByValue: true,
      });
      if (selection.exceptionDetails || selection.result?.value !== true) throw new Error("Could not focus and select the accessibility textbox");
      const focusedTab = await chrome.tabs.get(tab.id);
      if (redactedUrl(focusedTab.url) !== snapshot.url || (focusedTab.title || "") !== snapshot.title) {
        throw new Error("The page changed while focusing the textbox; no text was inserted");
      }
      if (text) {
        await chrome.debugger.sendCommand(target, "Input.insertText", { text });
      } else {
        await chrome.debugger.sendCommand(target, "Input.dispatchKeyEvent", { type: "keyDown", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 });
        await chrome.debugger.sendCommand(target, "Input.dispatchKeyEvent", { type: "keyUp", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 });
      }
      const verification = await chrome.debugger.sendCommand(target, "Runtime.callFunctionOn", {
        objectId,
        functionDeclaration: `function () { return this instanceof HTMLInputElement || this instanceof HTMLTextAreaElement ? this.value.length : (this.textContent || "").length; }`,
        returnByValue: true,
      });
      if (verification.exceptionDetails || verification.result?.value !== text.length) throw new Error("The accessibility textbox did not accept the requested text");
      return { filled: true, tab_id: tab.id, node_id: String(nodeId), role: cachedSafe.role, name: cachedSafe.name, value_length: text.length };
    } finally {
      await chrome.debugger.sendCommand(target, "Runtime.releaseObject", { objectId }).catch(() => {});
    }
  });
}

async function clickByRole(tabId, role, name, exact, offset) {
  const result = await accessibilityRoleMatches(tabId, role, name, exact, 100, offset, undefined);
  if (result.total_matches !== 1) throw new Error(`Expected one ${role} named "${String(name || "")}", found ${result.total_matches}`);
  const match = result.matches[0];
  return clickAccessibilityNode(tabId, result.snapshot_id, match.node_id);
}

async function fillByRole(tabId, role, name, exact, value, offset) {
  const result = await accessibilityRoleMatches(tabId, role, name, exact, 100, offset, undefined);
  if (result.total_matches !== 1) throw new Error(`Expected one ${role} named "${String(name || "")}", found ${result.total_matches}`);
  const match = result.matches[0];
  return fillAccessibilityNode(tabId, result.snapshot_id, match.node_id, value);
}

async function getPiWorkspace(workspaceId) {
  let group;
  try { group = await chrome.tabGroups.get(workspaceId); } catch { throw new Error("Pi Bridge workspace not found"); }
  if (!group.title?.startsWith(WORKSPACE_PREFIX)) throw new Error("Only Pi Bridge workspaces can be changed by this tool");
  return group;
}

function tabSummary(tab, groupsById, attention) {
  const group = groupsById.get(tab.groupId);
  return {
    id: tab.id,
    title: tab.title || "",
    url: redactedUrl(tab.url),
    active: Boolean(tab.active),
    pinned: Boolean(tab.pinned),
    window_id: tab.windowId,
    index: tab.index,
    ...attentionFields(attention),
    workspace_id: group?.title?.startsWith(WORKSPACE_PREFIX) ? group.id : null,
    group_title: group?.title?.startsWith(WORKSPACE_PREFIX) ? group.title : null,
    group_color: group?.title?.startsWith(WORKSPACE_PREFIX) ? group.color : null,
    group_collapsed: group?.title?.startsWith(WORKSPACE_PREFIX) ? Boolean(group.collapsed) : null,
  };
}

function downloadSummary(item) {
  if (item.state !== "complete") throw new Error(`Chrome download is not complete: ${item.state}`);
  return {
    download_id: item.id,
    file_path: item.filename,
    file_name: item.filename.split(/[\\/]/).at(-1) || item.filename,
    source_url: redactedUrl(item.finalUrl || item.url),
    mime_type: item.mime || null,
    size_bytes: Number(item.totalBytes) >= 0 ? Number(item.totalBytes) : Number(item.bytesReceived) || 0,
    danger: item.danger || "unknown",
    state: item.state,
  };
}

function downloadUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error("Use an absolute HTTP or HTTPS download URL"); }
  if (!["http:", "https:"].includes(url.protocol)) throw new Error("Direct downloads support only HTTP or HTTPS URLs; use download_media for page-created files");
  if (url.username || url.password) throw new Error("URLs with embedded usernames or passwords are refused");
  return url.href;
}

function waitForDownload({ downloadId: requestedId, tabId, startedAt = Date.now(), timeoutMs, maxBytes }) {
  const boundedTimeout = Math.max(1_000, Math.min(Number(timeoutMs) || 60_000, MAX_DOWNLOAD_TIMEOUT_MS));
  const boundedBytes = Math.max(1_024, Math.min(Number(maxBytes) || MAX_DOWNLOAD_BYTES, 100 * 1024 * 1024));
  return new Promise((resolve, reject) => {
    let downloadId = requestedId;
    let settled = false;
    let checking = false;
    let inspectAgain = false;
    const cleanup = () => {
      clearTimeout(timer);
      chrome.downloads.onCreated.removeListener(onCreated);
      chrome.downloads.onChanged.removeListener(onChanged);
    };
    const finish = (error, item) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve(item);
    };
    const inspect = async () => {
      if (settled || !Number.isInteger(downloadId)) return;
      if (checking) { inspectAgain = true; return; }
      checking = true;
      do {
        inspectAgain = false;
        try {
          const [item] = await chrome.downloads.search({ id: downloadId });
          if (!item) throw new Error("Chrome did not report the requested download");
          const received = Number(item.bytesReceived) || 0;
          const total = Number(item.totalBytes);
          if (received > boundedBytes || (Number.isFinite(total) && total > boundedBytes)) {
            await chrome.downloads.cancel(downloadId).catch(() => {});
            throw new Error(`Download exceeded the ${boundedBytes}-byte limit and was cancelled`);
          }
          if (item.state === "interrupted") throw new Error(`Chrome download was interrupted: ${item.error || "unknown reason"}`);
          if (item.state === "complete") finish(null, item);
        } catch (error) {
          finish(error);
        }
      } while (inspectAgain && !settled);
      checking = false;
    };
    const onCreated = (item) => {
      if (downloadId !== undefined || !Number.isInteger(tabId) || item.tabId !== tabId) return;
      const createdAt = Date.parse(item.startTime || "");
      if (Number.isFinite(createdAt) && createdAt + 2_000 < startedAt) return;
      downloadId = item.id;
      void inspect();
    };
    const onChanged = (delta) => {
      if (downloadId !== undefined && delta.id === downloadId) void inspect();
    };
    const timer = setTimeout(() => finish(new Error(`Download did not finish within ${boundedTimeout} ms`)), boundedTimeout);
    chrome.downloads.onCreated.addListener(onCreated);
    chrome.downloads.onChanged.addListener(onChanged);
    void inspect();
  });
}

async function uploadFile(tab, params) {
  const selector = String(params.selector || "").trim();
  let targetOrigin;
  try {
    const url = new URL(params.target_origin);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error("invalid origin");
    targetOrigin = url.origin;
  } catch { throw new Error("Upload target_origin must be an HTTP or HTTPS origin without credentials"); }
  const filePath = String(params.file_path || "");
  if (!selector || selector.length > 2_048) throw new Error("selector must be set and under 2048 characters");
  if (!filePath || filePath.length > 8_192) throw new Error("file_path must be set and under 8192 characters");
  const page = await executeInTab(tab.id, (sel) => {
    const input = document.querySelector(sel);
    if (!input) throw new Error(`File input not found: ${sel}`);
    if (!(input instanceof HTMLInputElement) || input.type !== "file") throw new Error("Upload target must be an input[type=file]");
    if (input.disabled) throw new Error("File input is disabled");
    return { origin: location.origin, accept: input.accept || "", multiple: input.multiple };
  }, [selector]);
  if (page.origin !== targetOrigin) throw new Error(`Upload origin changed: expected ${targetOrigin}, current page is ${page.origin}`);

  const target = { tabId: tab.id };
  let attached = false;
  try {
    await chrome.debugger.attach(target, "1.3");
    attached = true;
    await chrome.debugger.sendCommand(target, "DOM.enable");
    const { root } = await chrome.debugger.sendCommand(target, "DOM.getDocument", { depth: -1, pierce: true });
    const { nodeId } = await chrome.debugger.sendCommand(target, "DOM.querySelector", { nodeId: root.nodeId, selector });
    if (!nodeId) throw new Error("File input is not present in the top-level document");
    const description = await chrome.debugger.sendCommand(target, "DOM.describeNode", { nodeId });
    const node = description.node;
    const attributes = Object.fromEntries(Array.from({ length: (node.attributes || []).length / 2 }, (_, index) => [node.attributes[index * 2], node.attributes[index * 2 + 1]]));
    if (String(node.nodeName).toLowerCase() !== "input" || String(attributes.type || "").toLowerCase() !== "file") {
      throw new Error("Upload target must be an input[type=file]");
    }
    await chrome.debugger.sendCommand(target, "DOM.setFileInputFiles", { files: [filePath], nodeId });
    return {
      uploaded: true,
      tab_id: tab.id,
      origin: page.origin,
      file_name: filePath.split(/[\\/]/).at(-1),
      accept: page.accept,
      multiple: page.multiple,
    };
  } finally {
    if (attached) await chrome.debugger.detach(target).catch(() => {});
  }
}

function safeDownloadFilename(value, mimeType = "") {
  const extension = String(mimeType || "").toLowerCase() === "image/png" ? "png"
    : String(mimeType || "").toLowerCase() === "image/jpeg" ? "jpg"
      : String(mimeType || "").toLowerCase() === "image/webp" ? "webp"
        : String(mimeType || "").toLowerCase() === "image/gif" ? "gif" : "bin";
  let candidate = String(value || "").split(/[\\/]/).at(-1).replace(/[\u0000-\u001f\u007f<>:\"|?*]/g, "_").trim().replace(/^\.+|\.+$/g, "").slice(0, 120);
  if (!candidate || candidate === "..") candidate = "download";
  if (!/\.[A-Za-z0-9]{1,10}$/.test(candidate)) candidate = `${candidate}.${extension}`;
  return candidate;
}

async function executeCommand(command, params) {
  await assertTabAllowed(command, params);
  if (ADVANCED_COMMANDS.has(command)) {
    return executeAdvancedCommand(command, params, { getTab, executeInTab, withDebugger, handleJavaScriptDialog, waitForDownload, downloadSummary, createHandoffWaiter });
  }
  switch (command) {
    case "get_status":
      return status();
    case "configure_agent": {
      const patch = params.settings && typeof params.settings === "object" ? params.settings : params;
      const settings = await writeAgentSettings(patch);
      return { settings, applied: true };
    }
    case "upload_file": {
      const tab = await getTab(params.tab_id);
      return await uploadFile(tab, params);
    }
    case "download_url": {
      const url = downloadUrl(params.url);
      const downloadId = await chrome.downloads.download({ url, conflictAction: "uniquify", saveAs: false });
      const item = await waitForDownload({ downloadId, timeoutMs: params.timeout_ms, maxBytes: params.max_bytes });
      return downloadSummary(item);
    }
    case "download_media": {
      const tab = await getTab(params.tab_id);
      const selector = String(params.selector || "").trim();
      if (!selector || selector.length > 2_048) throw new Error("selector must be a non-empty selector under 2048 characters");
      const timeoutMs = Math.max(1_000, Math.min(Number(params.timeout_ms) || 60_000, MAX_DOWNLOAD_TIMEOUT_MS));
      const maxBytes = Math.max(1_024, Math.min(Number(params.max_bytes) || MAX_DOWNLOAD_BYTES, 100 * 1024 * 1024));
      const target = await executeInTab(tab.id, (sel) => {
        const element = document.querySelector(sel);
        if (!element) throw new Error(`Download control not found: ${sel}`);
        if (element.disabled || element.getAttribute("aria-disabled") === "true") throw new Error("Download control is disabled");
        if (element instanceof HTMLInputElement && String(element.type).toLowerCase() === "file") throw new Error("This is an upload input, not a download control");
        const hrefAttribute = element instanceof HTMLAnchorElement ? element.getAttribute("href") || "" : "";
        if (/^javascript:/i.test(hrefAttribute)) throw new Error("Script links are refused as download targets");
        const url = element instanceof HTMLAnchorElement ? element.href
          : element instanceof HTMLImageElement ? element.currentSrc || element.src
            : element instanceof HTMLVideoElement ? element.currentSrc || element.src || element.poster
              : element instanceof HTMLAudioElement ? element.currentSrc || element.src
                : "";
        return {
          url,
          filename: element.getAttribute("download") || element.getAttribute("alt") || element.getAttribute("title") || "",
        };
      }, [selector]);
      if (!target || typeof target !== "object") throw new Error("Could not inspect the selected page download target");
      if (target.url && /^https?:/i.test(target.url)) {
        const downloadId = await chrome.downloads.download({ url: downloadUrl(target.url), conflictAction: "uniquify", saveAs: false });
        return downloadSummary(await waitForDownload({ downloadId, timeoutMs, maxBytes }));
      }
      if (target.url && /^(?:blob:|data:)/i.test(target.url)) {
        const metadata = await executeInTab(tab.id, async (url, max) => {
          const response = await fetch(url);
          if (!response.ok) throw new Error(`Could not read selected page asset (${response.status})`);
          const blob = await response.blob();
          if (!blob.size) throw new Error("Selected page asset is empty");
          if (blob.size > max) throw new Error(`Selected page asset exceeds the ${max}-byte limit`);
          return { size_bytes: blob.size, mime_type: blob.type || "" };
        }, [target.url, maxBytes]);
        if (!metadata || typeof metadata !== "object") throw new Error("Could not inspect the selected page asset metadata");
        const filename = safeDownloadFilename(target.filename, metadata.mime_type);
        const downloadId = await chrome.downloads.download({
          url: target.url,
          filename,
          conflictAction: "uniquify",
          saveAs: false,
        });
        const item = await waitForDownload({ downloadId, timeoutMs, maxBytes });
        if (metadata.size_bytes !== item.totalBytes) throw new Error("Downloaded page asset size did not match its inspected size");
        return downloadSummary(item);
      }

      const downloadPromise = waitForDownload({ tabId: tab.id, startedAt: Date.now(), timeoutMs, maxBytes });
      try {
        await executeInTab(tab.id, (sel) => {
          const element = document.querySelector(sel);
          if (!element) throw new Error(`Download control not found: ${sel}`);
          element.scrollIntoView({ block: "center", behavior: "instant" });
          element.click();
          return { clicked: true };
        }, [selector]);
      } catch (error) {
        downloadPromise.catch(() => {});
        throw error;
      }
      return downloadSummary(await downloadPromise);
    }
    case "get_selection": {
      const tab = await getTab(params.tab_id);
      const map = await readStoredMap(SELECTION_STORAGE_KEY);
      const selection = map[String(tab.id)] || null;
      const stale = !selection || isStale(selection, { id: tab.id, url: tab.url || "" });
      return {
        text: selection ? String(selection.text || "") : "",
        tab_id: tab.id,
        url: redactedUrl(tab.url),
        captured_at: selection?.captured_at || null,
        stale: Boolean(stale),
      };
    }
    case "get_pending_action": {
      const state = await readQueueState();
      const taken = takeAction(state);
      await writeQueueState(taken.state);
      await updateQuickActionBadge();
      if (!taken.action) return { action: null, state: "empty" };
      return {
        action: taken.action.action,
        text: taken.action.text,
        tab_id: taken.action.tab_id,
        url: taken.action.url,
        created_at: taken.action.created_at,
        state: taken.action.state,
      };
    }
    case "get_active_tab": {
      const tab = await getTab(params.tab_id);
      const attention = await getAttentionForTab(tab.id);
      return { id: tab.id, title: tab.title || "", url: redactedUrl(tab.url), active: Boolean(tab.active), ...attentionFields(attention) };
    }
    case "list_tabs": {
      const current = await getTab();
      const [tabs, groups, attentionMap] = await Promise.all([
        chrome.tabs.query({ windowId: current.windowId }),
        chrome.tabGroups.query({ windowId: current.windowId }),
        readAttentionMap(),
      ]);
      const groupsById = new Map(groups.map((group) => [group.id, group]));
      return { window_id: current.windowId, tabs: tabs.map((tab) => tabSummary(tab, groupsById, attentionMap[String(tab.id)])) };
    }
    case "list_workspaces": {
      const current = await getTab();
      const [tabs, groups] = await Promise.all([
        chrome.tabs.query({ windowId: current.windowId }),
        chrome.tabGroups.query({ windowId: current.windowId }),
      ]);
      return {
        window_id: current.windowId,
        workspaces: groups.filter((group) => group.title?.startsWith(WORKSPACE_PREFIX)).map((group) => ({
          workspace_id: group.id,
          name: group.title.slice(WORKSPACE_PREFIX.length),
          color: group.color,
          collapsed: Boolean(group.collapsed),
          tabs: tabs.filter((tab) => tab.groupId === group.id).map((tab) => ({
            id: tab.id,
            title: tab.title || "",
            url: redactedUrl(tab.url),
            active: Boolean(tab.active),
          })),
        })),
      };
    }
    case "create_workspace": {
      const url = isSafeWebUrl(params.url);
      const name = String(params.name || "").trim().replace(/\s+/g, " ");
      if (!name || name.length > 40) throw new Error("Workspace name must contain 1–40 characters");
      const color = params.color || "blue";
      if (!WORKSPACE_COLORS.has(color)) throw new Error("Unsupported workspace color");
      const current = await getTab();
      const tab = await chrome.tabs.create({ url, active: false, windowId: current.windowId });
      try {
        const workspaceId = await chrome.tabs.group({ tabIds: [tab.id] });
        const group = await chrome.tabGroups.update(workspaceId, { title: `${WORKSPACE_PREFIX}${name}`, color, collapsed: false });
        const created = await chrome.tabs.get(tab.id);
        return {
          workspace_id: group.id,
          name,
          color: group.color,
          tab: tabSummary(created, new Map([[group.id, group]])),
          selected_tab_unchanged: true,
        };
      } catch (error) {
        await chrome.tabs.remove(tab.id).catch(() => {});
        throw error;
      }
    }
    case "create_tab": {
      const url = isSafeWebUrl(params.url);
      const workspaceId = params.workspace_id;
      if (Number.isInteger(workspaceId) && params.active === true) {
        throw new Error("Tabs added to a Pi Bridge workspace are always created in the background");
      }
      const workspace = Number.isInteger(workspaceId) ? await getPiWorkspace(workspaceId) : null;
      const current = await getTab();
      let tab = await chrome.tabs.create({
        url,
        active: params.active === true,
        windowId: workspace?.windowId ?? current.windowId,
      });
      try {
        if (workspace) {
          await chrome.tabs.group({ tabIds: [tab.id], groupId: workspace.id });
          tab = await chrome.tabs.get(tab.id);
        }
        const groups = workspace ? new Map([[workspace.id, workspace]]) : new Map();
        return { ...tabSummary(tab, groups), url: redactedUrl(tab.url || url), selected_tab_unchanged: params.active !== true };
      } catch (error) {
        await chrome.tabs.remove(tab.id).catch(() => {});
        throw error;
      }
    }
    case "read_urls": {
      if (!Array.isArray(params.urls) || params.urls.length < 1 || params.urls.length > MAX_BACKGROUND_READS) {
        throw new Error(`urls must contain 1–${MAX_BACKGROUND_READS} HTTP or HTTPS URLs`);
      }
      const urls = params.urls.map(isSafeWebUrl);
      const current = await getTab();
      const limit = textLimit(params.max_length, 8_000, 12_000);
      const results = await Promise.all(urls.map(async (url) => {
        let tab;
        try {
          tab = await chrome.tabs.create({ url, active: false, windowId: current.windowId });
          await waitForComplete(tab.id, 20_000);
          const loaded = await chrome.tabs.get(tab.id);
          isSafeWebUrl(loaded.url || url);
          return { ok: true, requested_url: redactedUrl(url), ...(await readPage(tab.id, limit)) };
        } catch (error) {
          return { ok: false, requested_url: redactedUrl(url), error: safeError(error) };
        } finally {
          if (Number.isInteger(tab?.id)) await chrome.tabs.remove(tab.id).catch(() => {});
        }
      }));
      return { selected_tab_unchanged: true, results };
    }
    case "navigate": {
      const url = isSafeWebUrl(params.url);
      const tab = await getTab(params.tab_id);
      const updated = await chrome.tabs.update(tab.id, { url });
      await waitForComplete(tab.id, 20_000);
      const current = await chrome.tabs.get(tab.id);
      return { id: current.id, title: current.title || "", url: redactedUrl(current.url || updated.url || url) };
    }
    case "read_page": {
      const tab = await getTab(params.tab_id);
      const page = await readPage(tab.id, textLimit(params.max_length));
      await inspectTabAttention(tab.id);
      return page;
    }
    case "list_page_assets": {
      const tab = await getTab(params.tab_id);
      const limit = Math.max(1, Math.min(Number(params.limit) || 60, 100));
      return await executeInTab(tab.id, (max) => {
        const selectorFor = (el) => {
          if (el.id) return `#${CSS.escape(el.id)}`;
          const testId = el.getAttribute("data-testid");
          if (testId) return `[data-testid="${CSS.escape(testId)}"]`;
          const parts = [];
          let node = el;
          while (node && node.nodeType === Node.ELEMENT_NODE && node !== document.body && parts.length < 6) {
            const parent = node.parentElement;
            if (!parent) break;
            const siblings = [...parent.children].filter((child) => child.tagName === node.tagName);
            const ordinal = siblings.length > 1 ? `:nth-of-type(${siblings.indexOf(node) + 1})` : "";
            parts.unshift(`${node.tagName.toLowerCase()}${ordinal}`);
            node = parent;
          }
          return `body > ${parts.join(" > ")}`;
        };
        const visible = (el) => {
          const style = getComputedStyle(el);
          const rect = el.getBoundingClientRect();
          return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
        };
        const assets = [];
        const add = (element, kind, url, label) => {
          if (!url || assets.length >= max) return;
          assets.push({ selector: selectorFor(element), kind, url, label: String(label || "").trim().replace(/\s+/g, " ").slice(0, 160) });
        };
        for (const element of document.querySelectorAll("img, video, audio, source, a[download]")) {
          if (!visible(element)) continue;
          const tag = element.tagName.toLowerCase();
          const url = element instanceof HTMLAnchorElement ? element.href
            : element instanceof HTMLImageElement ? element.currentSrc || element.src
              : element instanceof HTMLVideoElement ? element.currentSrc || element.src || element.poster
                : element.src;
          const kind = tag === "video" || tag === "audio" ? "media" : tag === "a" ? "download-link" : "image";
          add(element, kind, url, element.getAttribute("alt") || element.getAttribute("title") || element.getAttribute("download") || element.getAttribute("aria-label") || "");
        }
        const safeUrl = (value) => {
          try {
            const url = new URL(value, location.href);
            if (["http:", "https:"].includes(url.protocol)) return `${url.origin}${url.pathname}`;
            if (url.protocol === "blob:") return `blob:${new URL(url.pathname).origin}/[object]`;
            if (url.protocol === "data:") return "data:[content omitted]";
            return `${url.protocol}[content omitted]`;
          } catch { return ""; }
        };
        return {
          title: document.title,
          page_url: `${location.origin}${location.pathname}`,
          assets: assets.map((asset) => ({ ...asset, url: safeUrl(asset.url) })),
          inline_svg_count: Math.min(document.querySelectorAll("svg").length, 500),
        };
      }, [limit]);
    }
    case "get_page_info": {
      const tab = await getTab(params.tab_id);
      const info = await executeInTab(tab.id, () => ({
        title: document.title,
        url: `${location.origin}${location.pathname}`,
        ready_state: document.readyState,
        visibility: document.visibilityState,
        forms: [...document.forms].slice(0, 50).map((form) => ({
          action: form.action ? `${new URL(form.action, location.href).origin}${new URL(form.action, location.href).pathname}` : "",
          method: (form.method || "get").toUpperCase(),
          fields: [...form.elements].filter((el) => el instanceof HTMLElement).slice(0, 100).map((el) => ({
            tag: el.tagName.toLowerCase(),
            type: String(el.type || ""),
            name: String(el.name || ""),
            label: el.labels?.[0]?.innerText?.trim().slice(0, 160) || el.getAttribute("aria-label") || "",
            required: Boolean(el.required),
            disabled: Boolean(el.disabled),
          })),
        })),
      }));
      await inspectTabAttention(tab.id);
      return info;
    }
    case "get_accessibility_tree": {
      const tab = await getTab(params.tab_id);
      return await accessibilityTree(tab.id, params.offset, params.limit, params.snapshot_id);
    }
    case "get_visible_dom": {
      const tab = await getTab(params.tab_id);
      return await getVisibleDom(tab.id, params.offset, params.limit, params.snapshot_id);
    }
    case "get_by_role": {
      const tab = await getTab(params.tab_id);
      return await accessibilityRoleMatches(tab.id, params.role, params.name, params.exact, params.limit, params.offset, params.snapshot_id);
    }
    case "click_by_role": {
      const tab = await getTab(params.tab_id);
      return await clickByRole(tab.id, params.role, params.name, params.exact, params.offset);
    }
    case "fill_by_role": {
      const tab = await getTab(params.tab_id);
      return await fillByRole(tab.id, params.role, params.name, params.exact, params.value, params.offset);
    }
    case "fill_accessibility_node": {
      const tab = await getTab(params.tab_id);
      return await fillAccessibilityNode(tab.id, String(params.snapshot_id || ""), String(params.node_id || ""), params.value);
    }
    case "click_accessibility_node": {
      const tab = await getTab(params.tab_id);
      return await clickAccessibilityNode(tab.id, String(params.snapshot_id || ""), String(params.node_id || ""));
    }
    case "click_dom_node": {
      const tab = await getTab(params.tab_id);
      return await clickAccessibilityNode(tab.id, String(params.snapshot_id || ""), String(params.node_id || ""));
    }
    case "get_interactives": {
      const tab = await getTab(params.tab_id);
      const limit = Math.max(1, Math.min(Number(params.limit) || 60, MAX_INTERACTIVES));
      return await executeInTab(tab.id, (max) => {
        const selectorFor = (el) => {
          if (el.id) return `#${CSS.escape(el.id)}`;
          const testId = el.getAttribute("data-testid");
          if (testId) return `[data-testid="${CSS.escape(testId)}"]`;
          const parts = [];
          let node = el;
          while (node && node.nodeType === Node.ELEMENT_NODE && node !== document.body && parts.length < 5) {
            const parent = node.parentElement;
            if (!parent) break;
            const siblings = [...parent.children].filter((child) => child.tagName === node.tagName);
            const ordinal = siblings.length > 1 ? `:nth-of-type(${siblings.indexOf(node) + 1})` : "";
            parts.unshift(`${node.tagName.toLowerCase()}${ordinal}`);
            node = parent;
          }
          return `body > ${parts.join(" > ")}`;
        };
        const isVisible = (el) => {
          const style = getComputedStyle(el);
          const rect = el.getBoundingClientRect();
          return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
        };
        const labelFor = (el) => (el.getAttribute("aria-label") || el.getAttribute("title") || el.labels?.[0]?.innerText || el.innerText || el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 180);
        const selector = 'a[href],button,input:not([type="hidden"]):not([type="password"]),textarea,select,[role="button"],[role="link"],[tabindex]:not([tabindex="-1"])';
        const elements = [...document.querySelectorAll(selector)].filter(isVisible).slice(0, max).map((el) => ({
          selector: selectorFor(el),
          tag: el.tagName.toLowerCase(),
          type: String(el.type || ""),
          label: labelFor(el),
          disabled: Boolean(el.disabled),
          rect: (() => { const r = el.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) }; })(),
        }));
        return { count: elements.length, elements };
      }, [limit]);
    }
    case "click": {
      const tab = await getTab(params.tab_id);
      const selector = String(params.selector || "").trim();
      if (!selector || selector.length > 2_048) throw new Error("selector must be a non-empty CSS selector under 2048 characters");
      return await executeInTab(tab.id, (sel) => {
        const el = document.querySelector(sel);
        if (!el) throw new Error(`Element not found: ${sel}`);
        if (el.disabled || el.getAttribute("aria-disabled") === "true") throw new Error("Element is disabled");
        if (el instanceof HTMLInputElement && String(el.type).toLowerCase() === "file") throw new Error("File-picker inputs are not supported by this version");
        if (el instanceof HTMLAnchorElement && /^(javascript|data):/i.test(el.getAttribute("href") || "")) throw new Error("Script and data links are refused");
        el.scrollIntoView({ block: "center", behavior: "instant" });
        const label = (el.getAttribute("aria-label") || el.innerText || el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 180);
        el.click();
        return { clicked: true, tag: el.tagName.toLowerCase(), label };
      }, [selector]);
    }
    case "fill_form": {
      const tab = await getTab(params.tab_id);
      if (!Array.isArray(params.fields) || params.fields.length < 1 || params.fields.length > 40) throw new Error("fields must contain 1–40 entries");
      const fields = params.fields.map((field) => {
        const selector = String(field?.selector || "").trim();
        const hasValue = typeof field?.value === "string";
        const hasChecked = typeof field?.checked === "boolean";
        if (!selector || selector.length > 2_048 || hasValue === hasChecked || (hasValue && field.value.length > 10_000)) {
          throw new Error("Each field needs a selector and exactly one of value or checked");
        }
        return { selector, ...(hasValue ? { value: field.value } : { checked: field.checked }) };
      });
      return await executeInTab(tab.id, (items) => {
        const fail = (error) => ({ __piBrowserBridgeError: error instanceof Error ? error.message : String(error) });
        const planned = [];
        try {
          for (const item of items) {
            const el = document.querySelector(item.selector);
            if (!el) return fail(`Element not found: ${item.selector}`);
            const type = String(el.type || "").toLowerCase();
            const details = [el.name, el.id, el.autocomplete, el.getAttribute("aria-label"), el.placeholder].join(" ").toLowerCase();
            if (["password", "hidden", "file"].includes(type) || /password|passcode|secret|token|csrf|authenticity|one.?time|otp|2fa|verification.?code|recovery.?code|private.?key/.test(details)) {
              return fail(`Refusing to fill a sensitive field: ${item.selector}`);
            }
            if (el.disabled || el.readOnly) return fail(`Element is not editable: ${item.selector}`);
            if (el instanceof HTMLInputElement && ["checkbox", "radio"].includes(type)) {
              if (item.checked === undefined) return fail(`Checkbox/radio needs checked=true or false: ${item.selector}`);
              if (type === "radio" && item.checked === false) return fail("A radio choice cannot be unchecked");
              planned.push({ item, el, type });
              continue;
            }
            if (item.checked !== undefined) return fail(`checked can only target a checkbox or radio: ${item.selector}`);
            if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement)) {
              return fail(`Element is not an editable form field: ${item.selector}`);
            }
            if (el instanceof HTMLInputElement && !["text", "email", "search", "tel", "url", "number", "date", "time", "datetime-local", "month", "week", "color"].includes(type)) {
              return fail(`Input type ${type || "unknown"} is not supported by fill_form`);
            }
            let selectValue;
            if (el instanceof HTMLSelectElement) {
              const option = [...el.options].find((candidate) => candidate.value === item.value || candidate.textContent.trim() === item.value);
              if (!option) return fail(`Option not found for ${item.selector}`);
              selectValue = option.value;
            }
            planned.push({ item, el, type, selectValue });
          }

          const done = [];
          for (const { item, el, type, selectValue } of planned) {
            if (el instanceof HTMLInputElement && ["checkbox", "radio"].includes(type)) {
              if (el.checked !== item.checked) el.click();
              done.push({ selector: item.selector, checked: el.checked });
              continue;
            }
            if (el instanceof HTMLSelectElement) {
              el.value = selectValue;
            } else {
              const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
              const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
              setter ? setter.call(el, item.value) : (el.value = item.value);
            }
            el.dispatchEvent(new Event("input", { bubbles: true }));
            el.dispatchEvent(new Event("change", { bubbles: true }));
            done.push({ selector: item.selector, filled: true, value_length: item.value.length });
          }
          return { filled: done.length, fields: done };
        } catch (error) {
          return fail(error);
        }
      }, [fields]);
    }
    case "type_text": {
      const tab = await getTab(params.tab_id);
      const selector = String(params.selector || "").trim();
      const text = String(params.text ?? "");
      if (!selector || selector.length > 2_048 || text.length > 10_000) throw new Error("selector must be set and text must be under 10000 characters");
      return await executeInTab(tab.id, (sel, value) => {
        const fail = (error) => ({ __piBrowserBridgeError: error instanceof Error ? error.message : String(error) });
        try {
          const el = document.querySelector(sel);
          if (!el) return fail(`Element not found: ${sel}`);
          const type = String(el.type || "").toLowerCase();
          const details = [el.name, el.id, el.autocomplete, el.getAttribute("aria-label"), el.placeholder].join(" ").toLowerCase();
          if (["password", "hidden", "file"].includes(type) || /password|passcode|secret|token|csrf|authenticity|one.?time|otp|2fa|verification.?code|recovery.?code|private.?key/.test(details)) {
            return fail("Refusing to type into a sensitive field");
          }
          if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el.isContentEditable) || el.disabled || el.readOnly) return fail("Element is not an editable field");
          el.focus();
          if (el.isContentEditable) el.textContent = value;
          else {
            const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
            const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
            setter ? setter.call(el, value) : (el.value = value);
          }
          el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
          return { typed: true, value_length: value.length };
        } catch (error) {
          return fail(error);
        }
      }, [selector, text]);
    }
    case "press_key": {
      const tab = await getTab(params.tab_id);
      const allowed = new Set(["Enter", "Escape", "Tab", "Backspace", "Delete", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown", " "]);
      if (typeof params.key !== "string" || (!allowed.has(params.key) && params.key.length !== 1)) throw new Error("key must be a named navigation key or a single character");
      return await executeInTab(tab.id, (key) => {
        const target = document.activeElement || document.body;
        for (const type of ["keydown", "keypress", "keyup"]) target.dispatchEvent(new KeyboardEvent(type, { key, bubbles: true, cancelable: true }));
        return { key, target: target.tagName?.toLowerCase() || "body" };
      }, [params.key]);
    }
    case "scroll": {
      const tab = await getTab(params.tab_id);
      const x = Math.max(-2_000, Math.min(Number(params.x) || 0, 2_000));
      const y = Math.max(-2_000, Math.min(Number(params.y) || 0, 2_000));
      return await executeInTab(tab.id, (dx, dy) => {
        window.scrollBy({ left: dx, top: dy, behavior: "instant" });
        return { x: window.scrollX, y: window.scrollY };
      }, [x, y]);
    }
    case "wait_for": {
      const tab = await getTab(params.tab_id);
      const condition = params.condition;
      const value = String(params.value || "");
      if (!new Set(["text", "element"]).has(condition) || !value || value.length > 2_048) throw new Error("Use condition text or element with a non-empty value");
      const timeoutMs = Math.max(100, Math.min(Number(params.timeout_ms) || 10_000, 30_000));
      return await executeInTab(tab.id, async (kind, needle, timeout) => {
        const deadline = Date.now() + timeout;
        while (Date.now() < deadline) {
          const found = kind === "text" ? (document.body?.innerText || "").includes(needle) : Boolean(document.querySelector(needle));
          if (found) return { found: true, condition: kind, value: needle };
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
        return { found: false, condition: kind, value: needle, reason: "timeout" };
      }, [condition, value, timeoutMs]);
    }
    case "screenshot": {
      const tab = await getTab(params.tab_id);
      const [active] = await chrome.tabs.query({ active: true, windowId: tab.windowId });
      if (active?.id !== tab.id) throw new Error("Screenshots are available only for the active visible tab; Pi Bridge will not switch focus to a background tab");
      const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "jpeg", quality: 60 });
      const image = dataUrl.slice(dataUrl.indexOf(",") + 1);
      return { image, mime_type: "image/jpeg", tab_id: tab.id };
    }
    default:
      throw new Error(`Unknown browser command: ${String(command).slice(0, 80)}`);
  }
}

async function waitForComplete(tabId, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const tab = await chrome.tabs.get(tabId);
    if (tab.status === "complete") return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("Navigation did not complete before timeout");
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === "pi-browser-bridge:selection") {
    const tabId = sender.tab?.id;
    if (Number.isInteger(tabId)) {
      void storeSelection(tabId, {
        text: String(message.text || "").slice(0, MAX_SELECTION_CHARS),
        url: message.url,
        captured_at: message.captured_at,
      });
    }
    sendResponse({ ok: true });
    return false;
  }
  if (message?.type === "pi-browser-bridge:handoff-result") {
    const pending = handoffWaiters.get(message.handoff_id);
    if (!pending || message.tab_id !== pending.tabId || (sender.tab?.id !== undefined && sender.tab.id !== pending.tabId)) {
      sendResponse({ ok: false });
      return false;
    }
    const result = message.result;
    if (!result || !["done", "cancel"].includes(result.action)) {
      sendResponse({ ok: false });
      return false;
    }
    emitExtensionEvent({ kind: "attention", event: "human_responded", tab_id: message.tab_id, note: `The user answered the handoff prompt (${result.action}).` });
    pending.finish(result);
    sendResponse({ ok: true });
    return false;
  }
  if (message?.type === "pi-browser-bridge:clear-network-rules") {
    executeAdvancedCommand("network_rules", { action: "clear" }, { getTab, executeInTab, withDebugger })
      .then((result) => sendResponse({ ok: true, ...result }), (error) => sendResponse({ error: safeError(error) }));
    return true;
  }
  if (message?.type === "pi-browser-bridge:get-status") {
    sendResponse(status());
    return false;
  }
  if (message?.type === "pi-browser-bridge:get-profile") {
    profileIdentityReady.then(sendResponse, (error) => sendResponse({ error: safeError(error) }));
    return true;
  }
  if (message?.type === "pi-browser-bridge:set-profile-name") {
    saveProfileName(message.name).then(sendResponse, (error) => sendResponse({ error: safeError(error) }));
    return true;
  }
  if (message?.type === "pi-browser-bridge:reconnect") {
    refused = false;
    if (socket && socket.readyState < WebSocket.CLOSING) socket.close(1000, "Reconnect requested");
    socket = null;
    connect();
    sendResponse({ ok: true });
    return false;
  }
  return false;
});

chrome.alarms.create(RECONNECT_ALARM, { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === RECONNECT_ALARM) connect();
});
if (globalThis.chrome?.contextMenus?.onClicked) {
  chrome.contextMenus.onClicked.addListener((info, tab) => { void handleQuickActionMenu(info, tab); });
}
chrome.runtime.onInstalled.addListener(() => {
  connect();
  void installQuickActionMenus();
});
chrome.runtime.onStartup.addListener(() => {
  connect();
  void installQuickActionMenus();
});
initAdvancedCapabilities();
void installQuickActionMenus();
connect();
