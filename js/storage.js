/**
 * 本機儲存層（localStorage）
 * 所有權杖、快取單字與待同步修改僅存在使用者瀏覽器本機。
 */

import { DEFAULT_INTERVALS, normalizeIntervals } from './scheduler.js';

const KEYS = {
  TOKEN: 'vocab_app_v1_token',
  WORDS: 'vocab_app_v1_words',
  PENDING: 'vocab_app_v1_pending',
  SETTINGS: 'vocab_app_v1_settings',
  META: 'vocab_app_v1_meta',
};

export const DEFAULT_SETTINGS = Object.freeze({
  accent: 'en-US',
  rate: 1.0,
  sound: true,
  animations: true,
  intervals: { ...DEFAULT_INTERVALS },
});

function safeGetJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function safeSetJson(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

export function getToken() {
  try {
    return (localStorage.getItem(KEYS.TOKEN) || '').trim();
  } catch {
    return '';
  }
}

export function saveToken(token) {
  const cleaned = String(token || '').trim();
  try {
    if (cleaned) {
      localStorage.setItem(KEYS.TOKEN, cleaned);
    } else {
      localStorage.removeItem(KEYS.TOKEN);
    }
    return true;
  } catch {
    return false;
  }
}

export function clearToken() {
  try {
    localStorage.removeItem(KEYS.TOKEN);
  } catch {
    // ignore
  }
}

export function loadCachedWords() {
  const words = safeGetJson(KEYS.WORDS, null);
  return Array.isArray(words) ? words : null;
}

export function saveCachedWords(words) {
  if (!Array.isArray(words)) return false;
  return safeSetJson(KEYS.WORDS, words);
}

export function clearCachedWords() {
  try {
    localStorage.removeItem(KEYS.WORDS);
  } catch {
    // ignore
  }
}

export function loadPendingChanges() {
  const obj = safeGetJson(KEYS.PENDING, {});
  return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
}

export function savePendingChanges(pendingObj) {
  return safeSetJson(KEYS.PENDING, pendingObj || {});
}

export function clearPendingChanges() {
  try {
    localStorage.removeItem(KEYS.PENDING);
  } catch {
    // ignore
  }
}

export function loadSettings() {
  const saved = safeGetJson(KEYS.SETTINGS, {});
  return {
    accent: saved.accent === 'en-GB' ? 'en-GB' : 'en-US',
    rate: Number.isFinite(Number(saved.rate)) ? Number(saved.rate) : 1.0,
    sound: typeof saved.sound === 'boolean' ? saved.sound : true,
    animations: typeof saved.animations === 'boolean' ? saved.animations : true,
    intervals: normalizeIntervals(saved.intervals),
  };
}

export function saveSettings(settings) {
  const normalized = {
    accent: settings.accent === 'en-GB' ? 'en-GB' : 'en-US',
    rate: Number.isFinite(Number(settings.rate)) ? Number(settings.rate) : 1.0,
    sound: Boolean(settings.sound),
    animations: Boolean(settings.animations),
    intervals: normalizeIntervals(settings.intervals),
  };
  safeSetJson(KEYS.SETTINGS, normalized);
  return normalized;
}

export function loadMeta() {
  const saved = safeGetJson(KEYS.META, {});
  return {
    lastSyncAt: saved.lastSyncAt || null,
    mode: saved.mode === 'demo' ? 'demo' : 'github',
    streakCount: Number.isInteger(saved.streakCount) ? saved.streakCount : 0,
    lastReviewDate: saved.lastReviewDate || null,
  };
}

export function saveMeta(meta) {
  return safeSetJson(KEYS.META, meta || {});
}
