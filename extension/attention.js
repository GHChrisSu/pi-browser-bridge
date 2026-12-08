// Attention state of a Chrome tab: challenge / anti-bot detection and tab marking.
// Pure functions only — no Chrome APIs at import time, so the module is testable with `node --test`.

export const ATTENTION_NONE = "none";
export const ATTENTION_HUMAN_REQUIRED = "human_required";
export const ATTENTION_SUSPECTED_ANTIBOT = "suspected_antibot";

export const ATTENTION_STORAGE_KEY = "piBrowserBridgeAttention";

// Commands that change the page. Mirrors PROFILE_WRITE_COMMANDS in server/broker.js.
export const MUTATING_COMMANDS = new Set([
  "navigate", "click", "fill_form", "type_text", "press_key",
  "click_by_role", "fill_by_role", "fill_accessibility_node", "click_dom_node",
  "click_accessibility_node", "upload_file", "download_media", "create_workspace", "create_tab",
  "execute_js", "inject_css", "modify_dom", "handoff",
]);

const CHALLENGE_RULES = [
  { kind: "recaptcha", label: "reCAPTCHA", markers: ["g-recaptcha", "recaptcha", "grecaptcha"] },
  { kind: "turnstile", label: "Cloudflare Turnstile", markers: ["cf-turnstile", "challenges.cloudflare.com", "turnstile"] },
  { kind: "cloudflare_challenge", label: "Cloudflare challenge", markers: ["challenge-platform", "just a moment", "cf-chl-"] },
];

function collectText(page) {
  if (!page) return "";
  if (typeof page === "string") return page;
  const parts = [];
  for (const key of ["html", "body", "text", "title", "url", "content"]) {
    const value = page[key];
    if (typeof value === "string") parts.push(value);
  }
  return parts.join("\n");
}

export function isMutatingCommand(command) {
  return MUTATING_COMMANDS.has(String(command || ""));
}

export function detectChallenge(page) {
  const haystack = collectText(page).toLowerCase();
  if (!haystack) return null;
  for (const rule of CHALLENGE_RULES) {
    const marker = rule.markers.find((candidate) => haystack.includes(candidate));
    if (marker) return { status: ATTENTION_HUMAN_REQUIRED, kind: rule.kind, label: rule.label, marker };
  }
  return null;
}

export function detectAntibot({ status, url, title } = {}) {
  const httpStatus = Number(status);
  if (httpStatus === 403 || httpStatus === 429) {
    return { status: ATTENTION_SUSPECTED_ANTIBOT, kind: `http_${httpStatus}`, label: `HTTP ${httpStatus}`, marker: String(httpStatus) };
  }
  const target = `${String(url || "")}\n${String(title || "")}`.toLowerCase();
  if (!target.trim()) return null;
  const markers = [
    { marker: "/cdn-cgi/challenge-platform", kind: "challenge_redirect", label: "challenge redirect" },
    { marker: "challenge", kind: "challenge_redirect", label: "challenge redirect" },
    { marker: "rate-limit", kind: "rate_limit", label: "rate limit page" },
    { marker: "too many requests", kind: "rate_limit", label: "rate limit page" },
  ];
  const found = markers.find((candidate) => target.includes(candidate.marker));
  if (!found) return null;
  return { status: ATTENTION_SUSPECTED_ANTIBOT, kind: found.kind, label: found.label, marker: found.marker };
}

export function statusFor(detected) {
  if (!detected) return ATTENTION_NONE;
  if (typeof detected === "string") return detected;
  if (detected.status === ATTENTION_HUMAN_REQUIRED) return ATTENTION_HUMAN_REQUIRED;
  if (detected.status === ATTENTION_SUSPECTED_ANTIBOT) return ATTENTION_SUSPECTED_ANTIBOT;
  return ATTENTION_NONE;
}

export function reasonText(status, details) {
  const kind = details && typeof details === "object" ? details.kind : null;
  const label = details && typeof details === "object" && details.label ? details.label : null;
  if (status === ATTENTION_HUMAN_REQUIRED) {
    return `This page asks a human to verify it (${label || kind || "explicit check"}). The agent must not change this page until a person resolves the check.`;
  }
  if (status === ATTENTION_SUSPECTED_ANTIBOT) {
    return `This page looks like it is blocking automated access (${label || kind || "anti-bot response"}).`;
  }
  return "No attention state for this tab.";
}

// Combined detection: an explicit challenge always wins over a suspected anti-bot response.
export function detectAttention({ page, http } = {}) {
  const challenge = detectChallenge(page);
  if (challenge) return challenge;
  return detectAntibot(http || {});
}

// --- Tab attention storage (chrome.storage.local) -----------------------------

function storageArea() {
  return globalThis.chrome?.storage?.local || null;
}

export async function readAttentionMap() {
  const storage = storageArea();
  if (!storage) return {};
  try {
    const stored = (await storage.get(ATTENTION_STORAGE_KEY))?.[ATTENTION_STORAGE_KEY];
    return stored && typeof stored === "object" && !Array.isArray(stored) ? stored : {};
  } catch {
    return {};
  }
}

export async function getAttentionForTab(tabId) {
  if (!Number.isInteger(tabId)) return null;
  const map = await readAttentionMap();
  const entry = map[String(tabId)];
  return entry && typeof entry === "object" ? entry : null;
}

export async function setAttentionForTab(tabId, entry) {
  if (!Number.isInteger(tabId)) return null;
  const storage = storageArea();
  const map = await readAttentionMap();
  if (!entry) delete map[String(tabId)];
  else map[String(tabId)] = entry;
  if (storage) {
    try { await storage.set({ [ATTENTION_STORAGE_KEY]: map }); } catch { /* storage may be unavailable */ }
  }
  return map[String(tabId)] || null;
}

export async function clearAttentionForTab(tabId) {
  return await setAttentionForTab(tabId, null);
}
