import { appendFile, chmod, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const SAFE_RECORD_COMMANDS = new Set([
  "navigate", "click", "scroll", "press_key", "wait_for", "read_page", "get_page_info",
  "get_interactives", "get_accessibility_tree", "get_visible_dom", "get_by_role", "get_css_styles",
  "read_console", "monitor_network", "extract_table", "query_dom", "find_text", "read_form", "get_frames",
]);
const FORBIDDEN_RECORD_KEYS = /password|secret|token|cookie|credential|authorization|file|upload|body|headers|text|value|code/i;

function sanitizeParams(command, params) {
  if (!SAFE_RECORD_COMMANDS.has(command)) return null;
  const clean = {};
  for (const [key, value] of Object.entries(params || {})) {
    if (FORBIDDEN_RECORD_KEYS.test(key)) return null;
    if (key === "tab_id" || value == null || typeof value === "boolean" || typeof value === "number") continue;
    if (typeof value === "string") {
      if (key === "url") {
        try {
          const url = new URL(value);
          url.search = "";
          url.hash = "";
          clean[key] = url.href;
        } catch { return null; }
      } else clean[key] = value.slice(0, 2_048);
      continue;
    }
    if (Array.isArray(value) && value.length <= 100) clean[key] = value;
    else if (typeof value === "object") return null;
  }
  return clean;
}

function recorderDirectory() {
  const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  return join(resolve(agentDir), "state", "pi-browser-bridge", "recordings");
}

function safeName(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,60}$/.test(value)) {
    throw new Error("recording name must contain 1–60 letters, numbers, underscores, or dashes");
  }
  return value;
}

function snippetFromResult(result) {
  if (!result || typeof result !== "object") return null;
  const snippet = {};
  if (typeof result.title === "string" && result.title) snippet.title = result.title.slice(0, 200);
  const url = typeof result.url === "string" ? result.url : typeof result.page_url === "string" ? result.page_url : null;
  if (url) snippet.url = url.slice(0, 2_048);
  if (typeof result.snapshot_id === "string") snippet.snapshot_id = result.snapshot_id.slice(0, 100);
  return Object.keys(snippet).length ? snippet : null;
}

export function createSessionRecorder(broker) {
  const directory = recorderDirectory();
  let active = null;
  let writeChain = Promise.resolve();
  let steps = 0;
  let journalDetail = "snippets";
  const originalRequest = broker.request.bind(broker);

  // Detailed mode: store an accessibility snapshot and a screenshot next to the journal.
  // Full page HTML and page text are never written.
  async function writeDetailedArtifacts(recording, step, params, profileId) {
    const tabId = Number.isInteger(params?.tab_id) ? params.tab_id : null;
    if (tabId === null) return null;
    const artifacts = {};
    const artifactDirectory = join(directory, `${recording.name}-artifacts`);
    try {
      await mkdir(artifactDirectory, { recursive: true, mode: 0o700 });
      if (process.platform !== "win32") await chmod(artifactDirectory, 0o700).catch(() => {});
    } catch {
      return null;
    }
    try {
      const tree = await originalRequest("get_accessibility_tree", { tab_id: tabId, offset: 0, limit: 200 }, { profileId, timeoutMs: 20_000 });
      const fileName = `step-${step}-ax.json`;
      await writeFile(join(artifactDirectory, fileName), `${JSON.stringify({
        snapshot_id: typeof tree?.snapshot_id === "string" ? tree.snapshot_id : null,
        title: typeof tree?.title === "string" ? tree.title.slice(0, 200) : null,
        url: typeof tree?.url === "string" ? tree.url.slice(0, 2_048) : null,
        nodes: Array.isArray(tree?.nodes) ? tree.nodes : [],
      })}\n`, { encoding: "utf8", mode: 0o600 });
      artifacts.accessibility_tree = `${recording.name}-artifacts/${fileName}`;
    } catch {
      // A missing accessibility snapshot must not break the journal.
    }
    try {
      const shot = await originalRequest("screenshot", { tab_id: tabId }, { profileId, timeoutMs: 20_000 });
      if (shot?.image) {
        const fileName = `step-${step}.jpg`;
        await writeFile(join(artifactDirectory, fileName), Buffer.from(shot.image, "base64"), { mode: 0o600 });
        artifacts.screenshot = `${recording.name}-artifacts/${fileName}`;
      }
    } catch {
      // Screenshots are refused for background tabs; the step is still recorded.
    }
    return Object.keys(artifacts).length ? artifacts : null;
  }

  const wrappedBroker = {
    getStatus: (...args) => broker.getStatus(...args),
    listProfiles: (...args) => broker.listProfiles(...args),
    resetPairing: (...args) => broker.resetPairing(...args),
    setJournalDetail: (detail) => { journalDetail = detail === "detailed" ? "detailed" : "snippets"; return journalDetail; },
    getJournalDetail: () => journalDetail,
    request: async (command, params = {}, options = {}) => {
      let result = null;
      let failure = null;
      try {
        result = await originalRequest(command, params, options);
        return result;
      } catch (error) {
        failure = error;
        throw error;
      } finally {
        if (active) {
          const safe = sanitizeParams(command, params);
          if (safe) {
            steps++;
            const step = steps;
            const message = failure ? String(failure?.message || failure) : null;
            const outcome = !failure ? "ok" : message?.includes("requires_human") ? "blocked" : "error";
            const entry = {
              kind: "command",
              version: 1,
              ts: Date.now(),
              command,
              params: safe,
              profile_id: options.profileId || null,
              outcome,
            };
            if (message) entry.error = message.slice(0, 500);
            const snippet = outcome === "ok" ? snippetFromResult(result) : null;
            if (snippet) entry.snippet = snippet;
            const recording = active;
            const path = recording.path;
            writeChain = writeChain.then(async () => {
              if (journalDetail === "detailed") {
                const artifacts = await writeDetailedArtifacts(recording, step, params, options.profileId);
                if (artifacts) entry.artifacts = artifacts;
              }
              await appendFile(path, `${JSON.stringify(entry)}\n`, { encoding: "utf8", mode: 0o600 });
            }).catch(() => {});
          }
        }
      }
    },
  };

  // Attention and quick-action events pushed by the Chrome extension.
  const unsubscribe = typeof broker.onEvent === "function"
    ? broker.onEvent((event) => {
      if (!active || !event || typeof event !== "object") return;
      const entry = {
        kind: event.kind === "action" ? "action" : "attention",
        version: 1,
        ts: typeof event.ts === "number" ? event.ts : Date.now(),
        event: typeof event.event === "string" ? event.event.slice(0, 60) : null,
        tab_id: Number.isInteger(event.tab_id) ? event.tab_id : null,
        attention: typeof event.attention === "string" ? event.attention.slice(0, 60) : null,
        note: typeof event.note === "string" ? event.note.slice(0, 500) : null,
        action: typeof event.action === "string" ? event.action.slice(0, 60) : null,
        profile_id: typeof event.profile_id === "string" ? event.profile_id : null,
      };
      const path = active.path;
      writeChain = writeChain.then(() => appendFile(path, `${JSON.stringify(entry)}\n`, { encoding: "utf8", mode: 0o600 })).catch(() => {});
    })
    : null;

  async function control(action, input = {}) {
    if (action === "list") {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      if (process.platform !== "win32") await chmod(directory, 0o700).catch(() => {});
      const files = await readdir(directory).catch(() => []);
      return { recordings: files.filter((file) => file.endsWith(".jsonl")).map((file) => file.slice(0, -6)).sort() };
    }
    if (action === "stop") {
      if (!active) return { stopped: false, reason: "no recording is active" };
      const completed = active;
      await writeChain;
      active = null;
      return { stopped: completed.name, file: completed.path, steps };
    }
    const name = safeName(input.name);
    const path = join(directory, `${name}.jsonl`);
    if (action === "start") {
      if (active) throw new Error(`Recording ${active.name} is already active; stop it first`);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      if (process.platform !== "win32") await chmod(directory, 0o700).catch(() => {});
      const file = await writeFile(path, `${JSON.stringify({ type: "pi-browser-bridge-session", version: 1, started_at: new Date().toISOString(), name })}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" }).then(() => path).catch((error) => {
        if (error.code === "EEXIST") throw new Error(`Recording already exists: ${name}`);
        throw error;
      });
      active = { name, path: file };
      steps = 0;
      return { started: name, file, note: "Only allowlisted non-secret actions are recorded; typed text, credentials, scripts, uploads, cookies, network bodies, and tool results are excluded." };
    }
    if (action === "delete") {
      if (active?.name === name) throw new Error("Stop the active recording before deleting it");
      await rm(path, { force: true });
      return { deleted: name };
    }
    if (action === "replay") {
      if (active) throw new Error("Stop the active recording before replaying a recording");
      const contents = await readFile(path, "utf8");
      const lines = contents.split(/\r?\n/).filter(Boolean).slice(1);
      if (lines.length > 500) throw new Error("Recording exceeds the 500-step replay limit");
      const results = [];
      for (const [index, line] of lines.entries()) {
        let entry;
        try { entry = JSON.parse(line); } catch { throw new Error(`Recording contains invalid JSON on step ${index + 1}`); }
        if (!SAFE_RECORD_COMMANDS.has(entry.command)) continue;
        const profileId = input.profile_id || entry.profile_id;
        if (typeof profileId !== "string" || !profileId) throw new Error("Each replay needs a known profile_id");
        try {
          await originalRequest(entry.command, entry.params || {}, { profileId, timeoutMs: 30_000 });
          results.push({ step: index + 1, ok: true, command: entry.command });
        } catch (error) {
          results.push({ step: index + 1, ok: false, command: entry.command, error: String(error?.message || error).slice(0, 300) });
          break;
        }
      }
      return { replayed: name, steps: results.length, failures: results.filter((result) => !result.ok), results };
    }
    throw new Error("action must be start, stop, list, replay, or delete");
  }

  return { broker: wrappedBroker, control, unsubscribe };
}
