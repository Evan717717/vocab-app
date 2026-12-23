/**
 * 單字自動填入模組（T-004，不用 AI）
 *
 * 資料來源：
 * 1. 內建 ECDICT 臺灣繁體分檔字典（./dict/<兩字母>.json 或 ./dict/other.json）：提供詞性與繁體中文解釋，不送出外部請求。
 * 2. FreeDictionaryAPI.com（Wiktionary）：僅於使用者按「自動填入」時送出單字本身，不帶任何權杖、cookie 或識別資料。
 */

import { cleanWordText, normalizePosList } from './word-form.js';

export const FREE_DICT_API_BASE = 'https://freedictionaryapi.com/api/v1/entries/en/';
export const DEFAULT_LOCAL_DICT_TIMEOUT_MS = 4000;
export const DEFAULT_API_TIMEOUT_MS = 8000;
export const MAX_EXAMPLES = 3;
export const MAX_SYNONYMS = 5;
export const SIMILAR_PREFIX = '相似詞：';

const API_POS_MAP = Object.freeze({
  noun: 'n.',
  verb: 'v.',
  adjective: 'adj.',
  adverb: 'adv.',
  preposition: 'pre.',
  conjunction: 'con.',
  prefix: 'prefix',
});

// 過濾非例句的 Wiktionary 標籤行（如 "Near-synonym: ..."）
const NON_SENTENCE_PREFIX_RE = /^(?:near-?\s*synonym|synonym|antonym|coordinate\s+term|hypernym|hyponym|holonym|meronym|derived\s+term|related\s+term|see\s+also|compare|cf\.|alternative\s+form|usage\s+note|note|literal|literally|figuratively)s?\s*:/i;

// 過濾開頭為年份的書目引文（如 "1795, George Washington..."、"c. 1850..."、"(1998)..."）
const YEAR_CITATION_PREFIX_RE = /^[\[(]?\s*(?:(?:c|ca)\.?\s*)?(?:1\d{3}|20\d{2})s?(?:\b|[\]).,;:\-–—])/i;

const localShardCache = new Map();

/**
 * 清除記憶體中的字典分檔快取（主要供測試使用）。
 */
export function clearLocalDictCache() {
  localShardCache.clear();
}

/**
 * 正規化字典查表鍵值：NFC、彎引號轉直引號、去頭尾空白、連續空白合併、小寫。
 * @param {string} rawWord
 * @returns {string}
 */
export function normalizeDictKey(rawWord) {
  return String(rawWord ?? '')
    .normalize('NFC')
    .replace(/\u2019/g, "'")
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

/**
 * 計算單字對應的字典分檔名稱（開頭兩個小寫英文字母，不足兩字母歸入 "other"，避免底線開頭被 GitHub Pages Jekyll 略過）。
 * @param {string} rawWord
 * @returns {string}
 */
export function getDictShardKey(rawWord) {
  const letters = String(rawWord ?? '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^a-z]/g, '');
  return letters.length >= 2 ? letters.slice(0, 2) : 'other';
}

/**
 * 讓非同步操作同時受逾時與外部 AbortSignal 控制，確保無論下載或讀取內容卡住皆能於時限內結束。
 * @template T
 * @param {(signal: AbortSignal) => Promise<T>} task
 * @param {number} timeoutMs
 * @param {AbortSignal} [externalSignal]
 * @returns {Promise<T>}
 */
function runWithTimeoutAndAbort(task, timeoutMs, externalSignal) {
  const controller = new AbortController();

  if (externalSignal?.aborted) {
    const err = new Error('aborted');
    err.name = 'AbortError';
    err.abortedByCaller = true;
    return Promise.reject(err);
  }

  return new Promise((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const succeed = (val) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(val);
    };

    const onExternalAbort = () => {
      try {
        controller.abort();
      } catch {
        // ignore
      }
      const err = new Error('aborted');
      err.name = 'AbortError';
      err.abortedByCaller = true;
      fail(err);
    };

    if (externalSignal) {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const timer = setTimeout(() => {
      try {
        controller.abort();
      } catch {
        // ignore
      }
      const err = new Error('timeout');
      err.name = 'TimeoutError';
      err.timedOut = true;
      fail(err);
    }, timeoutMs);

    Promise.resolve()
      .then(() => task(controller.signal))
      .then(succeed, (err) => {
        if (externalSignal?.aborted) {
          const abortErr = new Error('aborted');
          abortErr.name = 'AbortError';
          abortErr.abortedByCaller = true;
          fail(abortErr);
          return;
        }
        fail(err);
      });
  });
}

/**
 * 查詢 App 內建的 ECDICT 分檔字典（按需下載單一分檔，附下載與讀取逾時及取消訊號）。
 * @param {string} rawWord
 * @param {object} [options]
 * @param {typeof fetch} [options.fetchImpl]
 * @param {string} [options.dictBaseUrl]
 * @param {number} [options.timeoutMs]
 * @param {AbortSignal} [options.signal]
 * @param {boolean} [options.isOffline]
 * @returns {Promise<{ ok: boolean, found: boolean, reason: string, shard: string, pos: string[], meaning: string }>}
 */
export async function lookupLocalDict(rawWord, options = {}) {
  const key = normalizeDictKey(rawWord);
  if (!key) {
    return { ok: true, found: false, reason: 'empty_word', shard: '', pos: [], meaning: '' };
  }

  const shard = getDictShardKey(key);
  const dictBaseUrl = options.dictBaseUrl || './dict';
  const cacheKey = `${dictBaseUrl}/${shard}`;

  let data = localShardCache.get(cacheKey);
  if (data === undefined) {
    const fetchImpl = options.fetchImpl || globalThis.fetch;
    if (typeof fetchImpl !== 'function') {
      return { ok: false, found: false, reason: 'network_error', shard, pos: [], meaning: '' };
    }

    const timeoutMs = Number.isFinite(options.timeoutMs)
      ? options.timeoutMs
      : DEFAULT_LOCAL_DICT_TIMEOUT_MS;

    try {
      const fetchOutcome = await runWithTimeoutAndAbort(async (signal) => {
        const res = await fetchImpl(`${dictBaseUrl}/${shard}.json`, { signal });
        if (!res) {
          return { ok: false, reason: 'network_error', data: null };
        }
        if (res.status === 404) {
          // 該兩字母組合於字典中無詞條（非異常）
          return { ok: true, reason: 'not_found', data: {} };
        }
        if (!res.ok) {
          return { ok: false, reason: 'http_error', data: null };
        }
        let parsed;
        try {
          parsed = await res.json();
        } catch {
          return { ok: false, reason: 'invalid_data', data: null };
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return { ok: false, reason: 'invalid_data', data: null };
        }
        return { ok: true, reason: 'ok', data: parsed };
      }, timeoutMs, options.signal);

      if (!fetchOutcome.ok) {
        return { ok: false, found: false, reason: fetchOutcome.reason, shard, pos: [], meaning: '' };
      }
      data = fetchOutcome.data;
      if (fetchOutcome.reason === 'ok') {
        localShardCache.set(cacheKey, data);
      }
    } catch (err) {
      if (err?.abortedByCaller) {
        return { ok: false, found: false, reason: 'aborted', shard, pos: [], meaning: '' };
      }
      if (err?.timedOut || err?.name === 'TimeoutError') {
        return { ok: false, found: false, reason: 'timeout', shard, pos: [], meaning: '' };
      }
      const offline = typeof options.isOffline === 'boolean'
        ? options.isOffline
        : (typeof navigator !== 'undefined' && navigator.onLine === false);
      return {
        ok: false,
        found: false,
        reason: offline ? 'offline' : 'network_error',
        shard,
        pos: [],
        meaning: '',
      };
    }
  }

  const entry = Object.prototype.hasOwnProperty.call(data, key) ? data[key] : null;
  if (!Array.isArray(entry) || entry.length < 2) {
    return { ok: true, found: false, reason: 'not_found', shard, pos: [], meaning: '' };
  }

  const posStr = typeof entry[0] === 'string' ? entry[0] : '';
  const meaning = typeof entry[1] === 'string' ? entry[1] : '';
  const pos = posStr ? normalizePosList(posStr.split(',')) : [];
  if (!meaning.trim() && pos.length === 0) {
    return { ok: true, found: false, reason: 'not_found', shard, pos: [], meaning: '' };
  }

  return {
    ok: true,
    found: true,
    reason: 'ok',
    shard,
    pos,
    meaning,
  };
}

/**
 * 判斷一條文字是否為可顯示的例句（過濾 Near-synonym: 等非句子標籤與年份開頭的書目引文）。
 * @param {unknown} raw
 * @returns {string|null} 清理後的純文字例句，不合條件回傳 null
 */
export function sanitizeExampleSentence(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/\r\n/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return null;
  if (NON_SENTENCE_PREFIX_RE.test(cleaned)) return null;
  if (YEAR_CITATION_PREFIX_RE.test(cleaned)) return null;
  return cleaned;
}

function isChineseLanguage(lang) {
  if (!lang || typeof lang !== 'object') return false;
  const code = String(lang.code || '').trim().toLowerCase();
  const name = String(lang.name || '').trim().toLowerCase();
  if (
    code === 'zh'
    || code === 'zh-hant'
    || code === 'zh-tw'
    || code === 'zh-hk'
    || code === 'cmn'
    || code === 'zho'
  ) {
    return true;
  }
  return name.includes('chinese');
}

/**
 * 解析 FreeDictionaryAPI.com 回應為純文字資料（例句最多 3 句、同義詞最多 5 個、備援中文翻譯與詞性）。
 * @param {unknown} data
 * @param {string} lookupWord
 * @returns {{ examples: string[], synonyms: string[], similarText: string, fallbackMeaning: string, fallbackPos: string[] }}
 */
export function parseFreeDictionaryResponse(data, lookupWord = '') {
  if (!data || typeof data !== 'object' || !Array.isArray(data.entries)) {
    throw new Error('無效的字典回應格式');
  }

  const selfKey = normalizeDictKey(lookupWord);
  const examples = [];
  const exampleSeen = new Set();
  const quoteCandidates = [];
  const quoteSeen = new Set();
  const synonyms = [];
  const synonymSeen = new Set();
  const zhTranslations = [];
  const zhSeen = new Set();
  const fallbackPos = [];
  const posSeen = new Set();

  if (/\s/.test(cleanWordText(lookupWord))) {
    fallbackPos.push('片語');
    posSeen.add('片語');
  }

  const addSynonym = (raw) => {
    if (synonyms.length >= MAX_SYNONYMS || typeof raw !== 'string') return;
    const cleaned = raw.trim().replace(/\s+/g, ' ');
    if (!cleaned) return;
    const lower = cleaned.toLowerCase();
    if (lower === selfKey || synonymSeen.has(lower)) return;
    synonymSeen.add(lower);
    synonyms.push(cleaned);
  };

  const addExample = (raw) => {
    if (examples.length >= MAX_EXAMPLES) return;
    const cleaned = sanitizeExampleSentence(raw);
    if (!cleaned) return;
    const lower = cleaned.toLowerCase();
    if (exampleSeen.has(lower)) return;
    exampleSeen.add(lower);
    examples.push(cleaned);
  };

  const addQuoteCandidate = (raw) => {
    if (quoteCandidates.length >= MAX_EXAMPLES) return;
    const cleaned = sanitizeExampleSentence(raw);
    if (!cleaned) return;
    if (cleaned.length > 240 || cleaned.includes('ſ')) return;
    const lower = cleaned.toLowerCase();
    if (quoteSeen.has(lower)) return;
    quoteSeen.add(lower);
    quoteCandidates.push(cleaned);
  };

  const addTranslation = (tr) => {
    if (!tr || typeof tr !== 'object' || !isChineseLanguage(tr.language)) return;
    if (typeof tr.word !== 'string') return;
    // 取斜線前的繁體（如 "津貼 /津贴" 或 "繁體/簡體" -> 取前半，避免誤切 "</script>" 等字元）
    const beforeSlash = tr.word.split(/(?:\s+\/\s*|(?<=[\u4e00-\u9fff])\s*\/\s*(?=[\u4e00-\u9fff]))/)[0].trim();
    if (!beforeSlash || zhSeen.has(beforeSlash)) return;
    zhSeen.add(beforeSlash);
    zhTranslations.push(beforeSlash);
  };

  const walkSenses = (senses) => {
    if (!Array.isArray(senses)) return;
    for (const sense of senses) {
      if (!sense || typeof sense !== 'object') continue;
      if (Array.isArray(sense.examples)) {
        for (const ex of sense.examples) addExample(ex);
      }
      if (Array.isArray(sense.quotes)) {
        for (const q of sense.quotes) {
          if (q && typeof q === 'object' && typeof q.text === 'string') {
            addQuoteCandidate(q.text);
          }
        }
      }
      if (Array.isArray(sense.synonyms)) {
        for (const syn of sense.synonyms) addSynonym(syn);
      }
      if (Array.isArray(sense.translations)) {
        for (const tr of sense.translations) addTranslation(tr);
      }
      if (Array.isArray(sense.subsenses)) {
        walkSenses(sense.subsenses);
      }
    }
  };

  for (const entry of data.entries) {
    if (!entry || typeof entry !== 'object') continue;
    if (typeof entry.partOfSpeech === 'string' && !posSeen.has('片語')) {
      const mapped = API_POS_MAP[entry.partOfSpeech.trim().toLowerCase()];
      if (mapped && !posSeen.has(mapped)) {
        posSeen.add(mapped);
        fallbackPos.push(mapped);
      }
    }
    if (Array.isArray(entry.synonyms)) {
      for (const syn of entry.synonyms) addSynonym(syn);
    }
    walkSenses(entry.senses);
  }

  const finalExamples = examples.length > 0 ? examples : quoteCandidates.slice(0, MAX_EXAMPLES);
  const similarText = synonyms.length > 0 ? `${SIMILAR_PREFIX}${synonyms.join(', ')}` : '';
  const fallbackMeaning = zhTranslations.slice(0, 6).join('、');

  return {
    examples: finalExamples,
    synonyms,
    similarText,
    fallbackMeaning,
    fallbackPos,
  };
}

/**
 * 查詢 FreeDictionaryAPI.com。
 * 只送出單字本身，不帶 GitHub 權杖、cookie、其他欄位或任何識別資料。
 *
 * @param {string} rawWord
 * @param {object} [options]
 * @param {boolean} [options.includeTranslations] - 內建字典查無解釋時設為 true
 * @param {number} [options.timeoutMs] - 逾時毫秒數（預設 8000）
 * @param {AbortSignal} [options.signal] - 外部取消訊號（例如使用者修改單字）
 * @param {typeof fetch} [options.fetchImpl]
 * @param {boolean} [options.isOffline]
 * @returns {Promise<{
 *   ok: boolean,
 *   reason: string,
 *   status?: number,
 *   examples: string[],
 *   synonyms: string[],
 *   similarText: string,
 *   fallbackMeaning: string,
 *   fallbackPos: string[],
 * }>}
 */
export async function fetchFreeDictionaryEntry(rawWord, options = {}) {
  const emptyResult = (reason, extra = {}) => ({
    ok: false,
    reason,
    examples: [],
    synonyms: [],
    similarText: '',
    fallbackMeaning: '',
    fallbackPos: [],
    ...extra,
  });

  const lookupKey = normalizeDictKey(rawWord);
  if (!lookupKey) {
    return emptyResult('empty_word');
  }

  const offline = typeof options.isOffline === 'boolean'
    ? options.isOffline
    : (typeof navigator !== 'undefined' && navigator.onLine === false);
  if (offline) {
    return emptyResult('offline');
  }

  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    return emptyResult('network_error');
  }

  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : DEFAULT_API_TIMEOUT_MS;
  const includeTranslations = Boolean(options.includeTranslations);
  const encodedWord = encodeURIComponent(lookupKey);
  const url = includeTranslations
    ? `${FREE_DICT_API_BASE}${encodedWord}?translations=true`
    : `${FREE_DICT_API_BASE}${encodedWord}`;

  try {
    return await runWithTimeoutAndAbort(async (signal) => {
      // 嚴格不帶 headers/token/cookie/referrer，只送出單字本身
      const res = await fetchImpl(url, {
        method: 'GET',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        signal,
      });

      if (!res) {
        return emptyResult('network_error');
      }
      if (res.status === 404) {
        return emptyResult('not_found', { status: 404 });
      }
      if (res.status === 429) {
        return emptyResult('rate_limited', { status: 429 });
      }
      if (!res.ok) {
        return emptyResult('http_error', { status: res.status });
      }

      let data;
      try {
        data = await res.json();
      } catch {
        return emptyResult('invalid_data');
      }

      if (!data || typeof data !== 'object' || !Array.isArray(data.entries)) {
        return emptyResult('invalid_data');
      }

      if (data.entries.length === 0) {
        return emptyResult('not_found', { status: res.status });
      }

      const parsed = parseFreeDictionaryResponse(data, lookupKey);
      return {
        ok: true,
        reason: 'ok',
        status: res.status,
        ...parsed,
      };
    }, timeoutMs, options.signal);
  } catch (err) {
    if (err?.abortedByCaller) {
      return emptyResult('aborted');
    }
    if (err?.timedOut || err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      return emptyResult('timeout');
    }
    return emptyResult('network_error');
  }
}

/**
 * 結合內建字典與 FreeDictionaryAPI.com 查詢單字資料。
 * 內建字典查不到解釋或暫時讀不到時附帶 translations=true 取得中文備援翻譯。
 *
 * @param {string} rawWord
 * @param {object} [options]
 * @param {typeof fetch} [options.fetchImpl]
 * @param {string} [options.dictBaseUrl]
 * @param {number} [options.localTimeoutMs]
 * @param {number} [options.timeoutMs]
 * @param {AbortSignal} [options.signal]
 * @param {boolean} [options.isOffline]
 * @returns {Promise<{
 *   word: string,
 *   local: { ok: boolean, found: boolean, reason: string, shard: string, pos: string[], meaning: string },
 *   online: object,
 *   pos: string[],
 *   meaning: string,
 *   examples: string[],
 *   similarText: string,
 *   hasAnyData: boolean,
 * }>}
 */
export async function lookupWordAutofill(rawWord, options = {}) {
  const cleanedWord = cleanWordText(rawWord);
  const local = await lookupLocalDict(cleanedWord, {
    fetchImpl: options.fetchImpl,
    dictBaseUrl: options.dictBaseUrl,
    timeoutMs: options.localTimeoutMs,
    signal: options.signal,
    isOffline: options.isOffline,
  });

  if (options.signal?.aborted || local.reason === 'aborted') {
    return {
      word: cleanedWord,
      local,
      online: {
        ok: false,
        reason: 'aborted',
        examples: [],
        synonyms: [],
        similarText: '',
        fallbackMeaning: '',
        fallbackPos: [],
      },
      pos: local.pos,
      meaning: local.meaning,
      examples: [],
      similarText: '',
      hasAnyData: local.found,
    };
  }

  const needTranslations = !local.meaning.trim();
  const online = await fetchFreeDictionaryEntry(cleanedWord, {
    includeTranslations: needTranslations,
    timeoutMs: options.timeoutMs,
    signal: options.signal,
    fetchImpl: options.fetchImpl,
    isOffline: options.isOffline,
  });

  const pos = local.pos.length > 0 ? local.pos : (online.fallbackPos || []);
  const meaning = local.meaning.trim() ? local.meaning : (online.fallbackMeaning || '');
  const examples = online.ok ? (online.examples || []) : [];
  const similarText = online.ok ? (online.similarText || '') : '';
  const hasAnyData = Boolean(
    pos.length > 0
    || meaning.trim()
    || examples.length > 0
    || similarText.trim(),
  );

  return {
    word: cleanedWord,
    local,
    online,
    pos,
    meaning,
    examples,
    similarText,
    hasAnyData,
  };
}

/**
 * 計算只填空白欄位的修補結果（絕不覆蓋已有內容；備註說明與延伸說明絕不填；例句不自動選）。
 *
 * @param {{ pos?: string[], meaning?: string, example?: string, similar?: string }} currentValues
 * @param {{ pos?: string[], meaning?: string, examples?: string[], similarText?: string }} lookupResult
 * @returns {{
 *   patch: { pos?: string[], meaning?: string, similar?: string },
 *   filledFields: string[],
 *   exampleCandidates: string[],
 *   skippedExistingFields: string[],
 * }}
 */
export function computeAutofillPatch(currentValues, lookupResult) {
  const patch = {};
  const filledFields = [];
  const skippedExistingFields = [];

  const curPos = normalizePosList(currentValues?.pos);
  const nextPos = normalizePosList(lookupResult?.pos);
  if (nextPos.length > 0) {
    if (curPos.length === 0) {
      patch.pos = nextPos;
      filledFields.push('pos');
    } else {
      skippedExistingFields.push('pos');
    }
  }

  const curMeaning = String(currentValues?.meaning ?? '').trim();
  const nextMeaning = String(lookupResult?.meaning ?? '').trim();
  if (nextMeaning) {
    if (!curMeaning) {
      patch.meaning = lookupResult.meaning;
      filledFields.push('meaning');
    } else {
      skippedExistingFields.push('meaning');
    }
  }

  const curSimilar = String(currentValues?.similar ?? '').trim();
  const nextSimilar = String(lookupResult?.similarText ?? '').trim();
  if (nextSimilar) {
    if (!curSimilar) {
      patch.similar = nextSimilar;
      filledFields.push('similar');
    } else {
      skippedExistingFields.push('similar');
    }
  }

  const curExample = String(currentValues?.example ?? '').trim();
  const rawCandidates = Array.isArray(lookupResult?.examples) ? lookupResult.examples.slice(0, MAX_EXAMPLES) : [];
  let exampleCandidates = [];
  if (rawCandidates.length > 0) {
    if (!curExample) {
      exampleCandidates = rawCandidates;
    } else {
      skippedExistingFields.push('example');
    }
  }

  return {
    patch,
    filledFields,
    exampleCandidates,
    skippedExistingFields,
  };
}

function formatOnlineFailureNote(reason) {
  switch (reason) {
    case 'offline':
      return '目前離線，例句與相似詞沒查到';
    case 'timeout':
      return '線上查詢逾時，例句與相似詞沒查到';
    case 'rate_limited':
      return '線上字典查詢次數達上限，例句與相似詞沒查到';
    case 'invalid_data':
      return '線上字典資料異常，例句與相似詞沒查到';
    case 'http_error':
      return '線上字典暫時無法連線，例句與相似詞沒查到';
    case 'network_error':
      return '線上字典連線中斷，例句與相似詞沒查到';
    case 'not_found':
      return '線上例句與相似詞沒查到';
    default:
      return '線上例句與相似詞沒查到';
  }
}

/**
 * 依查詢結果產生清楚的繁體中文狀態提示文字。
 * 只有在內建字典與線上字典皆正常回應且都沒有資料時，才顯示「查無」；
 * 任一邊讀取失敗／逾時／離線／5xx／壞資料時不可誤說成「查無」。
 *
 * @param {object} lookupResult
 * @param {{ filledFields: string[], exampleCandidates: string[], skippedExistingFields: string[] }} patchResult
 * @returns {{ tone: 'info'|'warn'|'empty', message: string }}
 */
export function buildAutofillStatusMessage(lookupResult, patchResult) {
  const { word, local, online, hasAnyData } = lookupResult;
  const { filledFields, exampleCandidates, skippedExistingFields } = patchResult;

  const localFailed = local?.ok === false;
  const onlineOk = Boolean(online?.ok);
  const onlineNotFound = online?.reason === 'not_found';
  const onlineFailed = !onlineOk && !onlineNotFound;
  const localFailureNote = '內建字典暫時讀不到，請稍後再試';
  const onlineNote = formatOnlineFailureNote(online?.reason);

  if (!hasAnyData) {
    // 只有兩邊都正常回應且都沒有資料，才顯示「查無」
    if (!localFailed && !onlineFailed) {
      return {
        tone: 'empty',
        message: `查無「${word}」的字典資料，仍可手動填寫並儲存。`,
      };
    }

    if (localFailed && onlineFailed) {
      return {
        tone: 'warn',
        message: `${localFailureNote}；${onlineNote}，仍可手動填寫並儲存。`,
      };
    }

    if (localFailed) {
      return {
        tone: 'warn',
        message: `${localFailureNote}；線上也沒有可用資料，仍可手動填寫並儲存。`,
      };
    }

    // 內建正常回應未收錄，但線上失敗（離線／5xx／斷線／逾時／429／壞資料）→ 不可說「查無」
    return {
      tone: 'warn',
      message: `內建字典未收錄「${word}」，且${onlineNote}，仍可手動填寫並儲存。`,
    };
  }

  const hasWarning = localFailed || !onlineOk;

  if (filledFields.length === 0 && exampleCandidates.length === 0) {
    const parts = [];
    if (skippedExistingFields.length > 0) {
      parts.push('已有內容的欄位未覆蓋');
    }
    if (localFailed) {
      parts.push(localFailureNote);
    }
    if (!onlineOk) {
      parts.push(onlineNote);
    }
    if (parts.length === 0) {
      parts.push('可填入的欄位皆已有內容，未覆蓋任何既有資料');
    }
    return {
      tone: hasWarning ? 'warn' : 'info',
      message: `${parts.join('；')}。`,
    };
  }

  const parts = [];
  if (filledFields.length > 0) {
    parts.push('已自動填入空白欄位，請確認後再儲存');
  }
  if (exampleCandidates.length > 0) {
    parts.push(`查到 ${exampleCandidates.length} 句例句，可點選填入`);
  }
  if (localFailed) {
    parts.push(localFailureNote);
  }
  if (!onlineOk) {
    parts.push(onlineNote);
  } else if (local?.found && exampleCandidates.length === 0 && !skippedExistingFields.includes('example')) {
    parts.push('線上沒有查到可用例句');
  }

  return {
    tone: hasWarning ? 'warn' : 'info',
    message: `${parts.join('；')}。`,
  };
}
