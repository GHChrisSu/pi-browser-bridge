// Quick actions: the text the user selected in Chrome and the queue of pending requests.
// Pure functions only — no Chrome APIs, so the module is testable with `node --test`.

export const MAX_SELECTION_CHARS = 10_000;
export const SELECTION_TTL_MS = 5 * 60 * 1000;
export const QUICK_ACTIONS = ["explain", "translate"];

export function normalizeSelection(value) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  const truncated = text.length > MAX_SELECTION_CHARS;
  return {
    text: truncated ? text.slice(0, MAX_SELECTION_CHARS) : text,
    truncated,
    length: text.length,
  };
}

export function createQueueState() {
  return { action: null, count: 0, waiting: false, updated_at: null };
}

export function pushAction(state, action) {
  const current = state && typeof state === "object" ? state : createQueueState();
  const kind = String(action?.action || "");
  if (!QUICK_ACTIONS.includes(kind)) throw new Error(`Unknown quick action: ${kind || "(empty)"}`);
  const record = {
    action: kind,
    text: String(action?.text ?? "").slice(0, MAX_SELECTION_CHARS),
    tab_id: Number.isInteger(action?.tab_id) ? action.tab_id : null,
    url: String(action?.url || "").slice(0, 2_048),
    created_at: Number.isFinite(action?.created_at) ? action.created_at : Date.now(),
    state: "pending",
  };
  return {
    action: record,
    count: (Number(current.count) || 0) + 1,
    waiting: true,
    updated_at: record.created_at,
  };
}

export function takeAction(state) {
  const current = state && typeof state === "object" ? state : createQueueState();
  if (!current.action) return { state: { ...createQueueState(), count: Number(current.count) || 0 }, action: null };
  const record = { ...current.action, state: "taken" };
  return {
    state: { ...current, action: null, waiting: false, updated_at: Date.now() },
    action: record,
  };
}

export function clearWaiting(state) {
  const current = state && typeof state === "object" ? state : createQueueState();
  return { ...current, waiting: false };
}

export function isStale(selection, tab, now = Date.now()) {
  if (!selection || typeof selection !== "object") return true;
  if (!String(selection.text || "").trim()) return true;
  if (Number.isInteger(tab?.id) && Number.isInteger(selection.tab_id) && selection.tab_id !== tab.id) return true;
  if (typeof tab?.url === "string" && typeof selection.url === "string" && tab.url && selection.url && tab.url !== selection.url) return true;
  const capturedAt = Number(selection.captured_at);
  if (!Number.isFinite(capturedAt)) return true;
  return now - capturedAt > SELECTION_TTL_MS;
}
