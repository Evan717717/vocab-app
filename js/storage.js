/**
 * 本機儲存層（localStorage）
 * 所有權杖、快取單字與待同步修改僅存在使用者瀏覽器本機。
 */

import { DEFAULT_INTERVALS, normalizeIntervals } from './scheduler.js';

const KEYS = {
  TOKEN: 'vocab_app_v1_token',
  WORDS: 'vocab_app_v1_words',
  PENDING: 'vocab_app_v1_pending',
  UNDO_GUARDS: 'vocab_app_v1_undo_guards',
  ADD_DRAFT: 'vocab_app_v1_add_draft',
  DEMO_WORDS: 'vocab_app_v1_demo_words',
  DEMO_PENDING: 'vocab_app_v1_demo_pending',
  DEMO_ADD_DRAFT: 'vocab_app_v1_demo_add_draft',
  SETTINGS: 'vocab_app_v1_settings',
  META: 'vocab_app_v1_meta',
};

function getWordsKey(mode = 'github') {
  return mode === 'demo' ? KEYS.DEMO_WORDS : KEYS.WORDS;
}

function getPendingKey(mode = 'github') {
  return mode === 'demo' ? KEYS.DEMO_PENDING : KEYS.PENDING;
}

function getAddDraftKey(mode = 'github') {
  return mode === 'demo' ? KEYS.DEMO_ADD_DRAFT : KEYS.ADD_DRAFT;
}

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

export function loadCachedWords(mode = 'github') {
  const words = safeGetJson(getWordsKey(mode), null);
  return Array.isArray(words) ? words : null;
}

export function saveCachedWords(words, mode = 'github') {
  if (!Array.isArray(words)) return false;
  return safeSetJson(getWordsKey(mode), words);
}

export function clearCachedWords(mode = 'github') {
  try {
    localStorage.removeItem(getWordsKey(mode));
  } catch {
    // ignore
  }
}

export function loadPendingChanges(mode = 'github') {
  const obj = safeGetJson(getPendingKey(mode), {});
  return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
}

export function savePendingChanges(pendingObj, mode = 'github') {
  return safeSetJson(getPendingKey(mode), pendingObj || {});
}

export function clearPendingChanges(mode = 'github') {
  try {
    localStorage.removeItem(getPendingKey(mode));
  } catch {
    // ignore
  }
}

export function loadUndoGuards() {
  const obj = safeGetJson(KEYS.UNDO_GUARDS, {});
  return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
}

export function saveUndoGuards(guardsObj) {
  return safeSetJson(KEYS.UNDO_GUARDS, guardsObj || {});
}

export function clearUndoGuards() {
  try {
    localStorage.removeItem(KEYS.UNDO_GUARDS);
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

export function loadAddDraft(mode = 'github') {
  const saved = safeGetJson(getAddDraftKey(mode), null);
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) {
    return null;
  }
  return {
    word: typeof saved.word === 'string' ? saved.word : '',
    pos: Array.isArray(saved.pos) ? saved.pos.filter((p) => typeof p === 'string') : [],
    meaning: typeof saved.meaning === 'string' ? saved.meaning : '',
    example: typeof saved.example === 'string' ? saved.example : '',
    similar: typeof saved.similar === 'string' ? saved.similar : '',
    note: typeof saved.note === 'string' ? saved.note : '',
    moreExpanded: Boolean(saved.moreExpanded),
  };
}

export function saveAddDraft(draft, mode = 'github') {
  if (!draft || typeof draft !== 'object') return false;
  return safeSetJson(getAddDraftKey(mode), draft);
}

export function clearAddDraft(mode = 'github') {
  try {
    localStorage.removeItem(getAddDraftKey(mode));
  } catch {
    // ignore
  }
}
