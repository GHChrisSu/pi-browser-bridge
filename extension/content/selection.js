// Reports the text the user selects in the page to the Pi Bridge service worker.
// The service worker keeps the last selection per tab; the page itself never talks to Pi.

const MAX_SELECTION_CHARS = 10_000;
const REPORT_DELAY_MS = 200;

let reportTimer = null;

function currentSelectionText() {
  try {
    const selection = window.getSelection?.();
    const text = selection ? String(selection) : "";
    return text.replace(/\s+/g, " ").trim();
  } catch {
    return "";
  }
}

function reportSelection() {
  reportTimer = null;
  const text = currentSelectionText();
  if (!text) return;
  try {
    chrome.runtime.sendMessage({
      type: "pi-browser-bridge:selection",
      text: text.slice(0, MAX_SELECTION_CHARS),
      url: location.href,
      captured_at: Date.now(),
    }, () => void chrome.runtime.lastError);
  } catch {
    // The extension may be reloading; the selection is reported again on the next change.
  }
}

function scheduleReport(delay = REPORT_DELAY_MS) {
  clearTimeout(reportTimer);
  reportTimer = setTimeout(reportSelection, delay);
}

document.addEventListener("selectionchange", () => scheduleReport());
document.addEventListener("mouseup", () => scheduleReport(100));
document.addEventListener("keyup", () => scheduleReport());
