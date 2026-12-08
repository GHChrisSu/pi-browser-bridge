const SOUND_PROFILES = {
  chime: { type: "sine", gain: 0.18, tones: [[880, 0], [1174.7, 0.12]], tail: 0.3 },
  ping: { type: "sine", gain: 0.16, tones: [[1046.5, 0]], tail: 0.18 },
  alert: { type: "square", gain: 0.12, tones: [[660, 0], [660, 0.18], [660, 0.36]], tail: 0.5 },
};

async function playSound(soundId) {
  const profile = SOUND_PROFILES[soundId] || SOUND_PROFILES.chime;
  const context = new AudioContext();
  try {
    if (context.state === "suspended") await context.resume();
    const start = context.currentTime;
    for (const [frequency, offset] of profile.tones) {
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      oscillator.type = profile.type;
      oscillator.frequency.value = frequency;
      const toneStart = start + offset;
      const toneEnd = toneStart + profile.tail;
      gain.gain.setValueAtTime(0.0001, toneStart);
      gain.gain.exponentialRampToValueAtTime(profile.gain, toneStart + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, toneEnd);
      oscillator.connect(gain).connect(context.destination);
      oscillator.start(toneStart);
      oscillator.stop(toneEnd + 0.02);
    }
    const total = (profile.tones.at(-1)?.[0] ?? 0) + profile.tail + 0.1;
    await new Promise((resolve) => setTimeout(resolve, total * 1_000));
    return { sound_id: SOUND_PROFILES[soundId] ? soundId : "chime" };
  } finally {
    await context.close().catch(() => {});
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "pi-browser-bridge:play-sound") {
    playSound(String(message.sound_id || "chime"))
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((error) => sendResponse({ error: String(error?.message || error).slice(0, 300) }));
    return true;
  }
  if (message?.type !== "pi-browser-bridge:clipboard") return false;
  const run = async () => {
    if (message.action === "read") {
      const value = await navigator.clipboard.readText();
      const text = value.slice(0, 10_000);
      sendResponse({ text, characters: value.length, truncated: value.length > text.length });
      return;
    }
    if (message.action === "write") {
      const text = String(message.text || "").slice(0, 10_000);
      await navigator.clipboard.writeText(text);
      sendResponse({ written: true, characters: text.length });
      return;
    }
    sendResponse({ error: "Unsupported clipboard action" });
  };
  run().catch((error) => sendResponse({ error: String(error?.message || error).slice(0, 500) }));
  return true;
});
