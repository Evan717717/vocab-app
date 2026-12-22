/**
 * 輕量回饋音效模組（Web Audio API）
 * 不依賴外部音檔，可在設定中關閉。
 */

let audioCtx = null;

function getAudioContext() {
  if (typeof window === 'undefined') return null;
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return null;
  if (!audioCtx) {
    audioCtx = new Ctx();
  }
  if (audioCtx.state === 'suspended') {
    audioCtx.resume().catch(() => {});
  }
  return audioCtx;
}

function playTone(freq, startOffset, duration, type = 'sine', volume = 0.08) {
  const ctx = getAudioContext();
  if (!ctx) return;
  const now = ctx.currentTime + startOffset;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, now);

  gain.gain.setValueAtTime(0.0001, now);
  gain.gain.exponentialRampToValueAtTime(volume, now + 0.015);
  gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);

  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start(now);
  osc.stop(now + duration + 0.02);
}

export function playRememberSound(enabled) {
  if (!enabled) return;
  try {
    playTone(587.33, 0, 0.11, 'triangle', 0.08);      // D5
    playTone(880.0, 0.08, 0.16, 'triangle', 0.09);    // A5
  } catch {
    // ignore audio errors
  }
}

export function playForgotSound(enabled) {
  if (!enabled) return;
  try {
    playTone(329.63, 0, 0.12, 'sine', 0.06);          // E4
    playTone(261.63, 0.07, 0.14, 'sine', 0.05);       // C4
  } catch {
    // ignore audio errors
  }
}

export function playCompleteSound(enabled) {
  if (!enabled) return;
  try {
    playTone(523.25, 0, 0.14, 'triangle', 0.08);      // C5
    playTone(659.25, 0.1, 0.14, 'triangle', 0.08);    // E5
    playTone(783.99, 0.2, 0.24, 'triangle', 0.09);    // G5
    playTone(1046.5, 0.3, 0.35, 'triangle', 0.09);    // C6
  } catch {
    // ignore audio errors
  }
}
