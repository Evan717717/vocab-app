/**
 * 全庫搜尋與排序純函式模組（T-008）
 * 依據 .ai/tasks/T-008.md 第 3～7 點與 docs/SPEC.md R-05 / A4 實作。
 */

export const SEARCH_BATCH_SIZE = 30;

/**
 * 搜尋比對用文字正規化：
 * - Unicode NFC
 * - 彎引號轉直引號（單引號、雙引號）
 * - 全形英數與符號（U+FF01～U+FF5E）轉半形，全形空白轉半形空白
 * - 去頭尾空白並合併連續空白為單一空白
 * - 不分大小寫（轉小寫）
 *
 * @param {string} raw
 * @returns {string}
 */
export function normalizeSearchText(raw) {
  return String(raw ?? '')
    .normalize('NFC')
    .replace(/[\u2018\u2019\u201A\u201B\u2032\uFF07]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F\u2033\uFF02]/g, '"')
    .replace(/\u3000/g, ' ')
    .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

/**
 * 判斷指定位置是否為片語中某個字的開頭（前一個字元為空白或常見分隔符）。
 * @param {string} text
 * @param {number} pos
 * @returns {boolean}
 */
function isPhraseWordStart(text, pos) {
  if (pos <= 0) return false;
  const prev = text.charCodeAt(pos - 1);
  // space (32), hyphen (45), slash (47), open paren (40), underscore (95), comma (44), dot (46)
  return (
    prev === 32
    || prev === 45
    || prev === 47
    || prev === 40
    || prev === 95
    || prev === 44
    || prev === 46
  );
}

/**
 * 為目前模式的單字陣列建立輕量正規化索引，加速 3,000 筆即時搜尋。
 * @param {Array<object>} words
 * @returns {Array<{ word: object, normWord: string, normMeaning: string }>}
 */
export function buildSearchIndex(words) {
  if (!Array.isArray(words) || words.length === 0) {
    return [];
  }
  const index = new Array(words.length);
  let count = 0;
  for (let i = 0; i < words.length; i += 1) {
    const w = words[i];
    if (!w || typeof w !== 'object') continue;
    index[count] = {
      word: w,
      normWord: normalizeSearchText(w.word),
      normMeaning: normalizeSearchText(w.meaning),
    };
    count += 1;
  }
  index.length = count;
  return index;
}

/**
 * 計算單一索引項目對正規化查詢字串的符合層級：
 * - 0：單字完全相同
 * - 1：單字開頭相同
 * - 2：片語裡某個字的開頭相同
 * - 3：單字其他位置包含
 * - 4：只有解釋包含
 * - -1：不符合
 *
 * @param {{ normWord: string, normMeaning: string }} entry
 * @param {string} normQuery
 * @returns {number}
 */
export function scoreSearchEntry(entry, normQuery) {
  if (!normQuery) return -1;
  const w = entry.normWord;
  if (w) {
    const firstIdx = w.indexOf(normQuery);
    if (firstIdx !== -1) {
      if (w.length === normQuery.length) return 0;
      if (firstIdx === 0) return 1;
      let pos = firstIdx;
      while (pos !== -1) {
        if (isPhraseWordStart(w, pos)) {
          return 2;
        }
        pos = w.indexOf(normQuery, pos + 1);
      }
      return 3;
    }
  }
  if (entry.normMeaning && entry.normMeaning.indexOf(normQuery) !== -1) {
    return 4;
  }
  return -1;
}

/**
 * 搜尋並依規格排序：
 * 1. 單字完全相同（0）→ 單字開頭相同（1）→ 片語裡某個字的開頭相同（2）→ 單字其他位置包含（3）→ 只有解釋包含（4）
 * 2. 同一組內短的在前（normWord.length）
 * 3. 再依字母順序（normWord），最後以 id 保持穩定
 *
 * @param {Array<object>} wordsOrIndex - 單字陣列或 buildSearchIndex() 的結果
 * @param {string} rawQuery
 * @param {{ indexed?: boolean }} [options]
 * @returns {Array<object>} 排序後的單字物件陣列
 */
export function searchWords(wordsOrIndex, rawQuery, options = {}) {
  const normQuery = normalizeSearchText(rawQuery);
  if (!normQuery || !Array.isArray(wordsOrIndex) || wordsOrIndex.length === 0) {
    return [];
  }

  const index = options.indexed ? wordsOrIndex : buildSearchIndex(wordsOrIndex);
  const scored = [];

  for (let i = 0; i < index.length; i += 1) {
    const entry = index[i];
    const rank = scoreSearchEntry(entry, normQuery);
    if (rank !== -1) {
      scored.push({
        rank,
        len: entry.normWord.length,
        normWord: entry.normWord,
        id: String(entry.word.id ?? ''),
        word: entry.word,
      });
    }
  }

  scored.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    if (a.len !== b.len) return a.len - b.len;
    if (a.normWord < b.normWord) return -1;
    if (a.normWord > b.normWord) return 1;
    if (a.id < b.id) return -1;
    if (a.id > b.id) return 1;
    return 0;
  });

  const result = new Array(scored.length);
  for (let i = 0; i < scored.length; i += 1) {
    result[i] = scored[i].word;
  }
  return result;
}

/**
 * 將單字解釋整理為單行純文字預覽（用於搜尋結果列表）。
 * @param {string} meaning
 * @returns {string}
 */
export function formatMeaningPreview(meaning) {
  const cleaned = String(meaning ?? '').replace(/\s+/g, ' ').trim();
  return cleaned || '（尚未填寫解釋）';
}
