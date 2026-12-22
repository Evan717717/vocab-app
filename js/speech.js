/**
 * Web Speech API 發音模組
 * 預設美式英文（en-US），支援切換英式英文（en-GB）與語速。
 */

let cachedVoices = [];

function refreshVoices() {
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) return;
  cachedVoices = window.speechSynthesis.getVoices() || [];
}

if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
  refreshVoices();
  window.speechSynthesis.addEventListener?.('voiceschanged', refreshVoices);
}

export function isSpeechSupported() {
  return typeof window !== 'undefined' && 'speechSynthesis' in window && typeof SpeechSynthesisUtterance !== 'undefined';
}

function pickVoice(lang) {
  if (!cachedVoices.length) refreshVoices();
  const normalized = (lang || 'en-US').toLowerCase();

  // 優先完全符合語系且為本機語音
  const exactLocal = cachedVoices.find(
    (v) => v.lang && v.lang.toLowerCase() === normalized && v.localService,
  );
  if (exactLocal) return exactLocal;

  const exact = cachedVoices.find((v) => v.lang && v.lang.toLowerCase() === normalized);
  if (exact) return exact;

  const prefix = normalized.split('-')[0];
  return cachedVoices.find((v) => v.lang && v.lang.toLowerCase().startsWith(prefix)) || null;
}

export function stopSpeaking() {
  if (!isSpeechSupported()) return;
  window.speechSynthesis.cancel();
}

/**
 * 朗讀指定英文文字。
 * @param {string} text
 * @param {{ lang?: string, rate?: number, onStart?: () => void, onEnd?: () => void }} [options]
 * @returns {boolean} 是否成功觸發
 */
export function speakText(text, options = {}) {
  const cleaned = String(text || '').trim();
  if (!cleaned || !isSpeechSupported()) {
    return false;
  }

  const lang = options.lang || 'en-US';
  const rate = Number.isFinite(Number(options.rate)) ? Number(options.rate) : 1.0;

  window.speechSynthesis.cancel();

  const utterance = new SpeechSynthesisUtterance(cleaned);
  utterance.lang = lang;
  utterance.rate = Math.min(Math.max(rate, 0.5), 1.5);

  const voice = pickVoice(lang);
  if (voice) {
    utterance.voice = voice;
  }

  if (typeof options.onStart === 'function') {
    utterance.onstart = options.onStart;
  }
  if (typeof options.onEnd === 'function') {
    utterance.onend = options.onEnd;
    utterance.onerror = options.onEnd;
  }

  window.speechSynthesis.speak(utterance);
  return true;
}
