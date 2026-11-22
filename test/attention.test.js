import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ATTENTION_HUMAN_REQUIRED,
  ATTENTION_NONE,
  ATTENTION_SUSPECTED_ANTIBOT,
  detectAntibot,
  detectAttention,
  detectChallenge,
  isMutatingCommand,
  reasonText,
  statusFor,
} from "../extension/attention.js";

test("an empty page has no challenge and no attention status", () => {
  assert.equal(detectChallenge({}), null);
  assert.equal(detectChallenge({ html: "", text: "", title: "" }), null);
  assert.equal(statusFor(null), ATTENTION_NONE);
  assert.equal(statusFor(undefined), ATTENTION_NONE);
});

test("reCAPTCHA markers are detected as a human check", () => {
  const detected = detectChallenge({ html: '<div class="g-recaptcha" data-sitekey="x">' });
  assert.equal(detected.status, ATTENTION_HUMAN_REQUIRED);
  assert.equal(detected.kind, "recaptcha");
  assert.equal(statusFor(detected), ATTENTION_HUMAN_REQUIRED);
});

test("Turnstile markers are detected as a human check", () => {
  const detected = detectChallenge({ html: '<div id="cf-turnstile"></div>' });
  assert.equal(detected.kind, "turnstile");
  assert.equal(statusFor(detected), ATTENTION_HUMAN_REQUIRED);
});

test("a Cloudflare challenge page is detected as a human check", () => {
  const detected = detectChallenge({ title: "Just a moment...", url: "https://example.com/cdn-cgi/challenge-platform/h/b" });
  assert.equal(detected.kind, "cloudflare_challenge");
  assert.equal(statusFor(detected), ATTENTION_HUMAN_REQUIRED);
});

test("HTTP 403 and challenge redirects are detected as suspected anti-bot", () => {
  const forbidden = detectAntibot({ status: 403, url: "https://example.com/" });
  assert.equal(forbidden.status, ATTENTION_SUSPECTED_ANTIBOT);
  assert.equal(statusFor(forbidden), ATTENTION_SUSPECTED_ANTIBOT);

  const redirected = detectAntibot({ status: 200, url: "https://example.com/challenge/now" });
  assert.equal(redirected.kind, "challenge_redirect");

  const limited = detectAntibot({ status: 429, url: "https://example.com/rate-limit" });
  assert.equal(limited.kind, "http_429");
});

test("an explicit challenge wins over a suspected anti-bot response", () => {
  const detected = detectAttention({
    page: { html: '<div class="g-recaptcha"></div>' },
    http: { status: 403, url: "https://example.com/" },
  });
  assert.equal(statusFor(detected), ATTENTION_HUMAN_REQUIRED);
});

test("reason text explains the attention status", () => {
  assert.match(reasonText(ATTENTION_HUMAN_REQUIRED, { kind: "recaptcha" }), /human/i);
  assert.match(reasonText(ATTENTION_SUSPECTED_ANTIBOT, { kind: "http_403" }), /blocking automated access/i);
  assert.match(reasonText(ATTENTION_NONE, {}), /no attention state/i);
});

test("mutating commands are recognised and read-only commands are not", () => {
  for (const command of ["navigate", "click", "fill_form", "type_text", "press_key", "execute_js", "handoff"]) {
    assert.equal(isMutatingCommand(command), true, command);
  }
  for (const command of ["read_page", "list_tabs", "get_active_tab", "screenshot", "wait_for"]) {
    assert.equal(isMutatingCommand(command), false, command);
  }
  assert.equal(isMutatingCommand(""), false);
  assert.equal(isMutatingCommand(undefined), false);
});
