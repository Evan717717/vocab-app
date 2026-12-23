/**
 * 新增與編輯單字純函式模組（T-003）
 * 依據 docs/SPEC.md「資料格式」與 .ai/tasks/T-003.md 實作。
 */

import { MIN_ACTIVE_LEVEL, addDays } from './scheduler.js';

export const POS_OPTIONS = Object.freeze([
  'n.',
  'v.',
  'adj.',
  'adv.',
  '片語',
  'pp.',
  'con.',
  'pre.',
  'prefix',
]);

export const EDITABLE_FIELDS = Object.freeze([
  'word',
  'pos',
  'meaning',
  'example',
  'similar',
  'note',
  'detail',
]);

/**
 * 清理儲存用的單字文字：去頭尾空白並將連續空白合併為單一空白，保留大小寫。
 * @param {string} raw
 * @returns {string}
 */
export function cleanWordText(raw) {
  return String(raw ?? '').trim().replace(/\s+/g, ' ');
}

/**
 * 重複比對前正規化：Unicode NFC、彎引號 ’ 轉 '、去頭尾空白、連續空白合併、不分大小寫。
 * @param {string} raw
 * @returns {string}
 */
export function normalizeWordForCompare(raw) {
  return String(raw ?? '')
    .normalize('NFC')
    .replace(/\u2019/g, "'")
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

/**
 * 在目前模式全部單字中檢查是否有重複（包含等級 1、due 為 null、待同步單字）。
 * @param {Array<object>} words
 * @param {string} rawWord
 * @param {object} [options]
 * @param {string|null} [options.excludeId] - 編輯時排除自己
 * @returns {object|null} 找到的第一筆既有單字，或 null
 */
export function findDuplicateWord(words, rawWord, options = {}) {
  const targetKey = normalizeWordForCompare(rawWord);
  if (!targetKey || !Array.isArray(words)) {
    return null;
  }
  const excludeId = options && options.excludeId ? String(options.excludeId) : null;
  for (const item of words) {
    if (!item || typeof item !== 'object') continue;
    if (excludeId && item.id === excludeId) continue;
    if (normalizeWordForCompare(item.word) === targetKey) {
      return item;
    }
  }
  return null;
}

/**
 * 清理詞性陣列（去空字串與重複，保留順序）。
 * @param {Array<string>} posList
 * @returns {Array<string>}
 */
export function normalizePosList(posList) {
  if (!Array.isArray(posList)) return [];
  const seen = new Set();
  const out = [];
  for (const item of posList) {
    const cleaned = String(item ?? '').trim();
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
    }
  }
  return out;
}

/**
 * 使用 crypto.getRandomValues 產生 12 個小寫十六進位字元 ID，且不與現有 ID 重複。
 * @param {Set<string>|Array<string|object>} [existing]
 * @param {object} [options]
 * @param {(buf: Uint8Array) => Uint8Array} [options.getRandomValues]
 * @returns {string}
 */
export function generateWordId(existing = [], options = {}) {
  const existingSet = new Set();
  if (existing instanceof Set) {
    for (const id of existing) existingSet.add(String(id));
  } else if (Array.isArray(existing)) {
    for (const item of existing) {
      if (typeof item === 'string') existingSet.add(item);
      else if (item && typeof item === 'object' && item.id) existingSet.add(String(item.id));
    }
  }

  const fillRandom = options.getRandomValues
    || ((buf) => globalThis.crypto.getRandomValues(buf));

  for (let attempt = 0; attempt < 1000; attempt += 1) {
    const bytes = new Uint8Array(6);
    fillRandom(bytes);
    let hex = '';
    for (let i = 0; i < bytes.length; i += 1) {
      hex += bytes[i].toString(16).padStart(2, '0');
    }
    if (!existingSet.has(hex)) {
      return hex;
    }
  }
  throw new Error('無法產生不重複的單字 ID');
}

/**
 * 建立新單字物件（純函式）。
 * 欄位順序完全對齊 docs/SPEC.md「資料格式」。
 * - level 固定 2
 * - due 固定 todayStr + 1 天（不看自訂間隔表）
 * - createdAt 與 updatedAt 為同一個 ISO 時間
 *
 * @param {object} input
 * @param {string} todayStr - YYYY-MM-DD
 * @param {object} [options]
 * @param {Array<object>|Set<string>} [options.existingWords]
 * @param {string} [options.id]
 * @param {string} [options.nowIso]
 * @param {(buf: Uint8Array) => Uint8Array} [options.getRandomValues]
 * @returns {object}
 */
export function createNewWord(input, todayStr, options = {}) {
  const cleanedWord = cleanWordText(input?.word);
  if (!cleanedWord) {
    throw new Error('單字不可為空白');
  }

  const id = options.id || generateWordId(options.existingWords || [], {
    getRandomValues: options.getRandomValues,
  });
  const nowIso = options.nowIso || new Date().toISOString();
  const due = addDays(todayStr, 1);

  return {
    id,
    word: cleanedWord,
    pos: normalizePosList(input?.pos),
    meaning: String(input?.meaning ?? ''),
    example: String(input?.example ?? ''),
    similar: String(input?.similar ?? ''),
    note: String(input?.note ?? ''),
    detail: '',
    images: [],
    level: MIN_ACTIVE_LEVEL,
    due,
    lastReviewed: null,
    legacyErrorDate: null,
    createdAt: nowIso,
    updatedAt: nowIso,
    notionId: null,
  };
}

/**
 * 比較兩個詞性陣列是否完全相同（包含順序）。
 * @param {Array<string>} a
 * @param {Array<string>} b
 * @returns {boolean}
 */
function arePosEqual(a, b) {
  const listA = normalizePosList(a);
  const listB = normalizePosList(b);
  if (listA.length !== listB.length) return false;
  for (let i = 0; i < listA.length; i += 1) {
    if (listA[i] !== listB[i]) return false;
  }
  return true;
}

/**
 * 從單字物件擷取編輯表單快照。
 * @param {object} word
 * @returns {object}
 */
export function extractEditableSnapshot(word) {
  return {
    word: String(word?.word ?? ''),
    pos: normalizePosList(word?.pos),
    meaning: String(word?.meaning ?? ''),
    example: String(word?.example ?? ''),
    similar: String(word?.similar ?? ''),
    note: String(word?.note ?? ''),
    detail: String(word?.detail ?? ''),
  };
}

/**
 * 統一換行符為 \n，避免瀏覽器 textarea 自動轉換 \r\n 導致未修改卻誤判有變動。
 * @param {string} raw
 * @returns {string}
 */
function normalizeLineEndings(raw) {
  return String(raw ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/**
 * 檢查表單內容相較於開啟編輯時的快照是否有任何修改。
 * @param {object} originalSnapshot
 * @param {object} formValues
 * @returns {boolean}
 */
export function hasEditableChanges(originalSnapshot, formValues) {
  const origWord = cleanWordText(originalSnapshot?.word);
  const nextWord = cleanWordText(formValues?.word);
  if (origWord !== nextWord) return true;
  if (!arePosEqual(originalSnapshot?.pos, formValues?.pos)) return true;
  for (const field of ['meaning', 'example', 'similar', 'note', 'detail']) {
    if (normalizeLineEndings(originalSnapshot?.[field]) !== normalizeLineEndings(formValues?.[field])) {
      return true;
    }
  }
  return false;
}

/**
 * 以記憶體中最新版本為底，僅覆蓋使用者修改過的可編輯欄位，保留等級、日期、圖片與其他欄位。
 * 若沒有任何修改，回傳 { changed: false, word: latestWord }。
 *
 * @param {object} latestWord - 記憶體中該單字的最新版本
 * @param {object} originalSnapshot - 開啟編輯畫面當下的欄位快照
 * @param {object} formValues - 使用者在表單送出的值
 * @param {string} updatedAtIso - 較新的 ISO 時間字串
 * @returns {{ changed: boolean, word: object }}
 */
export function applyWordEdit(latestWord, originalSnapshot, formValues, updatedAtIso) {
  const nextWordText = cleanWordText(formValues?.word);
  if (!nextWordText) {
    throw new Error('單字不可為空白');
  }

  const origWordText = cleanWordText(originalSnapshot?.word);
  const patch = {};
  let changed = false;

  if (nextWordText !== origWordText) {
    patch.word = nextWordText;
    changed = true;
  }

  const nextPos = normalizePosList(formValues?.pos);
  if (!arePosEqual(originalSnapshot?.pos, nextPos)) {
    patch.pos = nextPos;
    changed = true;
  }

  for (const field of ['meaning', 'example', 'similar', 'note', 'detail']) {
    const origVal = normalizeLineEndings(originalSnapshot?.[field]);
    const nextVal = normalizeLineEndings(formValues?.[field]);
    if (nextVal !== origVal) {
      patch[field] = nextVal;
      changed = true;
    }
  }

  if (!changed) {
    return { changed: false, word: latestWord };
  }

  return {
    changed: true,
    word: {
      ...latestWord,
      ...patch,
      updatedAt: updatedAtIso,
    },
  };
}

/**
 * 讓單字重新開始背（T-008）：
 * - level 設為 2
 * - due 設為明天（todayStr + 1 天）
 * - updatedAt 更新
 * - lastReviewed、內容與其他欄位全部保持不變
 *
 * @param {object} word
 * @param {string} todayStr - YYYY-MM-DD
 * @param {object} [options]
 * @param {string} [options.nowIso]
 * @returns {object}
 */
export function resetWordForReview(word, todayStr, options = {}) {
  if (!word || typeof word !== 'object') {
    throw new Error('word must be an object');
  }
  const nowIso = options.nowIso || new Date().toISOString();
  return {
    ...word,
    level: MIN_ACTIVE_LEVEL,
    due: addDays(todayStr, 1),
    updatedAt: nowIso,
  };
}
