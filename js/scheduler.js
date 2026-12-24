/**
 * 記憶曲線排程與同步合併純函式模組
 * 依據 docs/SPEC.md「排程規則（R-03）」與「資料格式」實作。
 */

export const MIN_ACTIVE_LEVEL = 2;
export const MAX_LEVEL = 10;

export const DEFAULT_INTERVALS = Object.freeze({
  2: 1,
  3: 2,
  4: 5,
  5: 11,
  6: 25,
  7: 56,
  8: 126,
  9: 284,
  10: 639,
});

/**
 * 將使用者自訂間隔表與預設值合併，確保等級 2～10 皆為正整數。
 * @param {Record<number|string, number>} [customIntervals]
 * @returns {Record<number, number>}
 */
export function normalizeIntervals(customIntervals) {
  const result = { ...DEFAULT_INTERVALS };
  if (!customIntervals || typeof customIntervals !== 'object') {
    return result;
  }
  for (let lv = MIN_ACTIVE_LEVEL; lv <= MAX_LEVEL; lv += 1) {
    const raw = Number(customIntervals[lv]);
    if (Number.isInteger(raw) && raw >= 1) {
      result[lv] = raw;
    }
  }
  return result;
}

/**
 * 取得本機日期字串（YYYY-MM-DD）。
 * @param {Date} [date]
 * @returns {string}
 */
export function getTodayDateStr(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * 對 YYYY-MM-DD 日期字串加上指定天數（使用純 UTC 曆法計算，避免日光節約時間誤差）。
 * @param {string} dateStr - YYYY-MM-DD
 * @param {number} days - 要加的天數（整數）
 * @returns {string} YYYY-MM-DD
 */
export function addDays(dateStr, days) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!match) {
    throw new Error(`Invalid date format (expected YYYY-MM-DD): ${dateStr}`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const utc = new Date(Date.UTC(year, month - 1, day + days));
  const outY = utc.getUTCFullYear();
  const outM = String(utc.getUTCMonth() + 1).padStart(2, '0');
  const outD = String(utc.getUTCDate()).padStart(2, '0');
  return `${outY}-${outM}-${outD}`;
}

/**
 * 計算單字複習後的新狀態（純函式，不修改原物件）。
 *
 * - 記得（'remember'）：level + 1（最高 10），due = todayStr + intervals[newLevel]
 * - 忘了（'forgot'）：level = 2，due = todayStr + intervals[2]（預設明天）
 *
 * @param {object} word - 單字物件
 * @param {'remember'|'forgot'} outcome - 複習結果
 * @param {string} todayStr - 實際複習日期 YYYY-MM-DD
 * @param {object} [options]
 * @param {Record<number, number>} [options.intervals] - 自訂間隔表
 * @param {string} [options.nowIso] - 指定 updatedAt ISO 時間字串
 * @returns {object} 更新後的單字物件
 */
export function reviewWord(word, outcome, todayStr, options = {}) {
  if (!word || typeof word !== 'object') {
    throw new Error('word must be an object');
  }
  if (outcome !== 'remember' && outcome !== 'forgot') {
    throw new Error(`Unsupported review outcome: ${outcome}`);
  }

  const intervals = normalizeIntervals(options.intervals);
  const nowIso = options.nowIso || new Date().toISOString();

  let newLevel;
  if (outcome === 'remember') {
    const currentLevel = Number(word.level);
    const baseLevel = Number.isInteger(currentLevel) && currentLevel >= MIN_ACTIVE_LEVEL
      ? currentLevel
      : MIN_ACTIVE_LEVEL;
    newLevel = Math.min(baseLevel + 1, MAX_LEVEL);
  } else {
    newLevel = MIN_ACTIVE_LEVEL;
  }

  const daysToAdd = intervals[newLevel];
  const newDue = addDays(todayStr, daysToAdd);

  return {
    ...word,
    level: newLevel,
    due: newDue,
    lastReviewed: todayStr,
    updatedAt: nowIso,
  };
}

/**
 * 篩選並排序今日待複習清單。
 * 規則：
 * - level 1 或 due 為 null／空值不出現在今日清單
 * - due <= todayStr
 * - 依等級由低到高排序（同等級依到期日由早到晚，再依單字字母排序）
 *
 * @param {Array<object>} words
 * @param {string} todayStr - YYYY-MM-DD
 * @returns {Array<object>}
 */
export function getDueWords(words, todayStr) {
  if (!Array.isArray(words)) {
    return [];
  }
  return words
    .filter((w) => {
      if (!w || typeof w !== 'object') return false;
      const level = Number(w.level);
      if (!Number.isInteger(level) || level < MIN_ACTIVE_LEVEL) return false;
      if (typeof w.due !== 'string' || !w.due) return false;
      return w.due <= todayStr;
    })
    .sort((a, b) => {
      if (a.level !== b.level) return a.level - b.level;
      if (a.due !== b.due) return a.due.localeCompare(b.due);
      return String(a.word || '').localeCompare(String(b.word || ''));
    });
}

/**
 * 比較兩個 ISO 時間字串，回傳是否 a >= b。
 * @param {string|null|undefined} a
 * @param {string|null|undefined} b
 * @returns {boolean}
 */
function isNewerOrEqual(a, b) {
  const ta = a ? Date.parse(a) : NaN;
  const tb = b ? Date.parse(b) : NaN;
  if (Number.isNaN(ta) && Number.isNaN(tb)) return true;
  if (Number.isNaN(ta)) return false;
  if (Number.isNaN(tb)) return true;
  return ta >= tb;
}

const REVIEW_MERGE_FIELDS = Object.freeze(['level', 'due', 'lastReviewed']);
const REVIEW_MERGE_FIELD_SET = new Set(REVIEW_MERGE_FIELDS);

function deepEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
    if (!deepEqual(a[key], b[key])) return false;
  }
  return true;
}

function cloneFieldValue(val) {
  if (val === null || typeof val !== 'object') return val;
  if (Array.isArray(val)) return val.map((item) => cloneFieldValue(item));
  const out = {};
  for (const [k, v] of Object.entries(val)) {
    out[k] = cloneFieldValue(v);
  }
  return out;
}

function createMergedUpdatedAt(localUpdatedAt, remoteUpdatedAt) {
  const localTs = localUpdatedAt ? Date.parse(localUpdatedAt) : NaN;
  const remoteTs = remoteUpdatedAt ? Date.parse(remoteUpdatedAt) : NaN;
  let maxExisting = -Infinity;
  if (!Number.isNaN(localTs)) maxExisting = Math.max(maxExisting, localTs);
  if (!Number.isNaN(remoteTs)) maxExisting = Math.max(maxExisting, remoteTs);
  const now = Date.now();
  const nextTs = Number.isFinite(maxExisting) ? Math.max(now, maxExisting + 1) : now;
  return new Date(nextTs).toISOString();
}

function collectComparableFields(baseWord, remoteWord, localWord) {
  const keys = new Set();
  for (const obj of [baseWord, remoteWord, localWord]) {
    if (!obj || typeof obj !== 'object') continue;
    for (const k of Object.keys(obj)) {
      if (k !== 'id' && k !== 'updatedAt') {
        keys.add(k);
      }
    }
  }
  return keys;
}

function hasAnyRemoteFieldDiff(baseWord, remoteWord, allFields) {
  for (const field of allFields) {
    if (!deepEqual(remoteWord[field], baseWord[field])) {
      return true;
    }
  }
  return false;
}

function assignFieldFromSource(target, source, field) {
  if (Object.prototype.hasOwnProperty.call(source, field)) {
    target[field] = cloneFieldValue(source[field]);
  } else {
    delete target[field];
  }
}

export function isSameReviewState(a, b) {
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  return REVIEW_MERGE_FIELDS.every((f) => deepEqual(a[f], b[f]));
}

/**
 * 合併單筆單字：
 * - 無基準，或遠端所有欄位（不含 updatedAt）與基準完全相同：沿用原本整筆 updatedAt 比較。
 * - 遠端任一欄位與基準不同：以「複習欄位一組（level/due/lastReviewed）、各內容欄位各自一組」逐項合併；
 *   若提供 ownReviewStates（本機剛復原的上一筆複習），遠端複習欄位若等於基準或任一 ownReviewStates，
 *   皆視為遠端未另外修改複習欄位，保留本機復原／重新複習結果同時保留遠端內容修正。
 *   只有兩邊都改過且不同時才比較 updatedAt（相同時用本機）；合併結果 updatedAt 嚴格晚於兩邊。
 */
export function mergeSingleWordWithBase(remoteWord, localWord, baseWord, { ownReviewStates = [] } = {}) {
  if (!baseWord || typeof baseWord !== 'object') {
    return isNewerOrEqual(localWord.updatedAt, remoteWord.updatedAt)
      ? cloneFieldValue(localWord)
      : cloneFieldValue(remoteWord);
  }

  const allFields = collectComparableFields(baseWord, remoteWord, localWord);
  if (!hasAnyRemoteFieldDiff(baseWord, remoteWord, allFields)) {
    return isNewerOrEqual(localWord.updatedAt, remoteWord.updatedAt)
      ? cloneFieldValue(localWord)
      : cloneFieldValue(remoteWord);
  }

  const merged = cloneFieldValue(remoteWord);
  const localWinsConflict = isNewerOrEqual(localWord.updatedAt, remoteWord.updatedAt);

  // 1. 複習欄位組（level、due、lastReviewed）
  const ownList = Array.isArray(ownReviewStates) ? ownReviewStates : [];
  const remoteMatchesBaseReview = isSameReviewState(remoteWord, baseWord);
  const remoteMatchesOwnReview = ownList.some((own) => isSameReviewState(remoteWord, own));
  const remoteChangedReview = !remoteMatchesBaseReview && !remoteMatchesOwnReview;
  const localChangedReview = !isSameReviewState(localWord, baseWord) || ownList.length > 0;
  const reviewSame = isSameReviewState(localWord, remoteWord);

  let reviewSource;
  if (!localChangedReview) {
    reviewSource = remoteWord;
  } else if (!remoteChangedReview) {
    reviewSource = localWord;
  } else if (reviewSame) {
    reviewSource = localWord;
  } else {
    reviewSource = localWinsConflict ? localWord : remoteWord;
  }
  for (const f of REVIEW_MERGE_FIELDS) {
    assignFieldFromSource(merged, reviewSource, f);
  }

  // 2. 其他每個內容欄位各自一組
  for (const field of allFields) {
    if (REVIEW_MERGE_FIELD_SET.has(field)) continue;
    const localChanged = !deepEqual(localWord[field], baseWord[field]);
    const remoteChanged = !deepEqual(remoteWord[field], baseWord[field]);
    let fieldSource;
    if (!localChanged) {
      fieldSource = remoteWord;
    } else if (!remoteChanged) {
      fieldSource = localWord;
    } else if (deepEqual(localWord[field], remoteWord[field])) {
      fieldSource = localWord;
    } else {
      fieldSource = localWinsConflict ? localWord : remoteWord;
    }
    assignFieldFromSource(merged, fieldSource, field);
  }

  merged.id = remoteWord.id;
  merged.updatedAt = createMergedUpdatedAt(localWord.updatedAt, remoteWord.updatedAt);
  return merged;
}

/**
 * 合併遠端 words.json 與本機待同步修改。
 * 若提供 pendingBases 且遠端該字欄位與基準不同，進行逐組欄位合併（T-014 #22）；
 * 否則沿用整筆 updatedAt 較新的為準。
 *
 * @param {Array<object>} remoteWords - 遠端最新清單
 * @param {Record<string, object>|Map<string, object>} pendingChanges - 本機待同步修改
 * @param {Record<string, object>|Map<string, object>|null} [pendingBases] - 本機修改前的基準版本
 * @param {Record<string, Array<object>>|Map<string, Array<object>>|null} [pendingOwnReviews] - 本機復原前的自有複習狀態
 * @returns {Array<object>} 合併後的新陣列
 */
export function mergeWords(remoteWords, pendingChanges, pendingBases = null, pendingOwnReviews = null) {
  const remoteList = Array.isArray(remoteWords) ? remoteWords : [];
  const pendingMap = pendingChanges instanceof Map
    ? pendingChanges
    : new Map(Object.entries(pendingChanges || {}));
  const baseMap = pendingBases instanceof Map
    ? pendingBases
    : new Map(Object.entries(pendingBases || {}));
  const ownReviewsMap = pendingOwnReviews instanceof Map
    ? pendingOwnReviews
    : new Map(Object.entries(pendingOwnReviews || {}));

  const seenIds = new Set();
  const merged = remoteList.map((remoteWord) => {
    const id = remoteWord && remoteWord.id;
    if (id !== undefined && id !== null) {
      seenIds.add(id);
    }
    if (id && pendingMap.has(id)) {
      const localWord = pendingMap.get(id);
      const baseWord = baseMap.has(id) ? baseMap.get(id) : null;
      const ownReviewStates = ownReviewsMap.has(id) ? ownReviewsMap.get(id) : [];
      return mergeSingleWordWithBase(remoteWord, localWord, baseWord, { ownReviewStates });
    }
    return remoteWord;
  });

  for (const [id, localWord] of pendingMap.entries()) {
    if (!seenIds.has(id) && localWord) {
      merged.push(cloneFieldValue(localWord));
    }
  }

  return merged;
}
