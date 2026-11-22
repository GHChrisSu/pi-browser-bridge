import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createSessionRecorder } from "../server/session-recorder.js";

test("session recorder stores only the safe allowlisted request shape and replays it", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "pi-browser-bridge-session-record-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(home, { recursive: true, force: true });
  });

  const calls = [];
  const broker = {
    getStatus: async () => ({ connected: true }),
    listProfiles: async () => [],
    resetPairing: async () => ({ reset: true }),
    request: async (command, params, options) => { calls.push({ command, params, options }); return { ok: true }; },
  };
  const recorder = createSessionRecorder(broker);
  await recorder.control("start", { name: "smoke" });
  await recorder.broker.request("navigate", { url: "https://example.com/account?token=private#fragment", tab_id: 77 }, { profileId: "profile-a" });
  await recorder.broker.request("type_text", { selector: "#password", text: "never-record-this" }, { profileId: "profile-a" });
  const stopped = await recorder.control("stop");
  assert.equal(stopped.steps, 1);
  assert.equal((await stat(stopped.file)).mode & 0o777, 0o600);
  const lines = (await readFile(stopped.file, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(lines.length, 2);
  assert.equal(lines[1].command, "navigate");
  assert.equal(lines[1].params.url, "https://example.com/account");
  assert.equal("tab_id" in lines[1].params, false);
  assert.equal(JSON.stringify(lines).includes("never-record-this"), false);

  const replay = await recorder.control("replay", { name: "smoke", profile_id: "profile-b" });
  assert.equal(replay.steps, 1);
  assert.equal(replay.failures.length, 0);
  assert.equal(calls.at(-1).options.profileId, "profile-b");
  assert.deepEqual(await recorder.control("list"), { recordings: ["smoke"] });
  assert.deepEqual(await recorder.control("delete", { name: "smoke" }), { deleted: "smoke" });
});

test("session recorder journals attention events pushed by the extension", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "pi-browser-bridge-session-events-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(home, { recursive: true, force: true });
  });

  let eventHandler = null;
  const broker = {
    getStatus: async () => ({ connected: true }),
    listProfiles: async () => [],
    resetPairing: async () => ({ reset: true }),
    request: async () => ({ ok: true }),
    onEvent: (handler) => { eventHandler = handler; return () => { eventHandler = null; }; },
  };
  const recorder = createSessionRecorder(broker);
  await recorder.control("start", { name: "events" });
  assert.equal(typeof eventHandler, "function");
  eventHandler({ kind: "attention", event: "tab_marked", tab_id: 5, attention: "human_required", note: "captcha", ts: 123 });
  eventHandler({ kind: "action", event: "queued", tab_id: 6, action: "explain", ts: 124 });
  const stopped = await recorder.control("stop");
  const lines = (await readFile(stopped.file, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(lines.length, 3);
  assert.equal(lines[1].kind, "attention");
  assert.equal(lines[1].version, 1);
  assert.equal(lines[1].attention, "human_required");
  assert.equal(lines[1].tab_id, 5);
  assert.equal(lines[2].kind, "action");
  assert.equal(lines[2].action, "explain");
});

async function withRecorder(t, broker, run) {
  const home = await mkdtemp(join(tmpdir(), "pi-browser-bridge-session-journal-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(home, { recursive: true, force: true });
  });
  const recorder = createSessionRecorder(broker);
  await run(recorder, home);
}

function fakeBroker(overrides = {}) {
  return {
    getStatus: async () => ({ connected: true }),
    listProfiles: async () => [],
    resetPairing: async () => ({ reset: true }),
    request: async () => ({ ok: true }),
    ...overrides,
  };
}

async function readJournal(file) {
  return (await readFile(file, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
}

test("journal entries carry kind, version, and outcome", async (t) => {
  await withRecorder(t, fakeBroker({ request: async () => ({ ok: true, title: "Pi test page", url: "https://example.com/" }) }), async (recorder) => {
    await recorder.control("start", { name: "kinds" });
    await recorder.broker.request("read_page", { tab_id: 4 }, { profileId: "profile-a" });
    const stopped = await recorder.control("stop");
    const lines = await readJournal(stopped.file);
    assert.equal(lines[1].kind, "command");
    assert.equal(lines[1].version, 1);
    assert.equal(lines[1].outcome, "ok");
    assert.equal(lines[1].snippet.title, "Pi test page");
    assert.equal(lines[1].snippet.url, "https://example.com/");
  });
});

test("a failed command is journalled with outcome error", async (t) => {
  const broker = fakeBroker({
    request: async (command) => {
      if (command === "navigate") throw new Error("Navigation failed");
      return { ok: true };
    },
  });
  await withRecorder(t, broker, async (recorder) => {
    await recorder.control("start", { name: "errors" });
    await assert.rejects(() => recorder.broker.request("navigate", { url: "https://example.com/" }, { profileId: "profile-a" }), /Navigation failed/);
    const stopped = await recorder.control("stop");
    const lines = await readJournal(stopped.file);
    assert.equal(lines[1].outcome, "error");
    assert.equal(lines[1].error, "Navigation failed");
  });
});

test("a command refused for a human check is journalled as blocked", async (t) => {
  const broker = fakeBroker({
    request: async (command) => {
      if (command === "click") throw new Error("requires_human: tab 9 needs a human check");
      return { ok: true };
    },
  });
  await withRecorder(t, broker, async (recorder) => {
    await recorder.control("start", { name: "blocked" });
    await assert.rejects(() => recorder.broker.request("click", { selector: "#submit" }, { profileId: "profile-a" }), /requires_human/);
    const stopped = await recorder.control("stop");
    const lines = await readJournal(stopped.file);
    assert.equal(lines[1].outcome, "blocked");
    assert.match(lines[1].error, /requires_human/);
  });
});

test("snippets mode keeps title and url but never page text", async (t) => {
  const broker = fakeBroker({
    request: async () => ({ ok: true, title: "Pi test page", url: "https://example.com/", text: "SECRET PAGE TEXT" }),
  });
  await withRecorder(t, broker, async (recorder) => {
    await recorder.control("start", { name: "snippets" });
    await recorder.broker.request("read_page", { tab_id: 4 }, { profileId: "profile-a" });
    const stopped = await recorder.control("stop");
    const raw = await readFile(stopped.file, "utf8");
    assert.equal(raw.includes("SECRET PAGE TEXT"), false);
    const lines = await readJournal(stopped.file);
    assert.equal(lines[1].snippet.title, "Pi test page");
  });
});

test("detailed mode stores an accessibility snapshot and a screenshot next to the journal", async (t) => {
  const broker = fakeBroker({
    request: async (command) => {
      if (command === "get_accessibility_tree") {
        return { snapshot_id: "snap-1", title: "Pi test page", url: "https://example.com/", nodes: [{ node_id: "1", role: "button", name: "Comment" }] };
      }
      if (command === "screenshot") return { image: Buffer.from("fake-jpeg").toString("base64"), mime_type: "image/jpeg" };
      return { ok: true };
    },
  });
  await withRecorder(t, broker, async (recorder, home) => {
    await recorder.control("start", { name: "detailed" });
    recorder.broker.setJournalDetail("detailed");
    await recorder.broker.request("read_page", { tab_id: 4 }, { profileId: "profile-a" });
    const stopped = await recorder.control("stop");
    const lines = await readJournal(stopped.file);
    assert.equal(lines[1].artifacts.accessibility_tree, "detailed-artifacts/step-1-ax.json");
    assert.equal(lines[1].artifacts.screenshot, "detailed-artifacts/step-1.jpg");
    const tree = JSON.parse(await readFile(join(home, "state", "pi-browser-bridge", "recordings", "detailed-artifacts", "step-1-ax.json"), "utf8"));
    assert.equal(tree.nodes[0].name, "Comment");
    const shot = await readFile(join(home, "state", "pi-browser-bridge", "recordings", "detailed-artifacts", "step-1.jpg"));
    assert.equal(shot.toString("utf8"), "fake-jpeg");
  });
});
