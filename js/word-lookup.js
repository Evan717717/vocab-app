/**
 * 例句點單字與片語查詢模組（T-010）
 *
 * - 單字切分：帶 '（含彎引號 ’）或 - 的英文字算一個字，標點不可點。
 * - 變化形對照：按需讀取 ./dict/inflections/<兩字母>.json，優先顯示原形。
 * - 一般片語比對：按需讀取 ./dict/phrases/<兩字母>.json（與核心字典），
 *   只比對同一行、無標點隔開的連在一起 2～5 個字，最多 3 個片語，長的在前。
 * - 手動選片語：最多 8 個字、不跨行，先查內建字典；查無時由呼叫端決定是否觸發 MyMemory。
 */

import {
  clearLocalDictCache,
  getDictShardKey,
  lookupLocalDict,
  normalizeDictKey,
} from './autofill.js';
import { findDuplicateWord } from './word-form.js';

export const DEFAULT_LOOKUP_TIMEOUT_MS = 4000;
export const MAX_AUTO_PHRASES = 3;
export const MAX_AUTO_PHRASE_WORDS = 5;
export const MAX_MANUAL_PHRASE_WORDS = 8;

const WORD_TOKEN_RE = /[A-Za-z]+(?:['\u2019-][A-Za-z]+)*/g;
const PURE_INFLECTION_LINE_RE = /^(?:[a-z]+\.\s*)?(?:.*?(?:的(?:過去式|過去分詞|現在分詞|複數|第三人稱單數|比較級|最高級)(?:和(?:過去分詞|過去式))?)[）)]?)$/;
const PLURAL_ONLY_LINE_RE = /^pl\.\s/i;

const inflectionShardCache = new Map();
const phraseShardCache = new Map();

/**
 * 清除所有記憶體中的字典分檔快取（供測試使用）。
 */
export function clearWordLookupCaches() {
  clearLocalDictCache();
  inflectionShardCache.clear();
  phraseShardCache.clear();
}

/**
 * 去掉所有格 's（含彎引號 ’s）並正規化為字典鍵值。
 * @param {string} rawToken
 * @returns {string}
 */
export function normalizeLookupWordKey(rawToken) {
  const norm = normalizeDictKey(rawToken);
  if (!norm) return '';
  if (norm.endsWith("'s") && norm.length > 2) {
    return norm.slice(0, -2);
  }
  return norm;
}

/**
 * 將單行英文例句切分為可點擊單字與分隔符（空白／標點）。
 * 串接回所有 token.text 會完全等於原始 line。
 * 相鄰兩個單字只有在中間僅含空白（無任何標點）時才具有相同的 runId。
 *
 * @param {string} line
 * @returns {Array<{ type: 'word'|'sep', text: string, norm?: string, lookupKey?: string, wordIndex?: number, runId?: number }>}
 */
export function tokenizeExampleLine(line) {
  const src = String(line ?? '');
  if (!src) return [];

  const tokens = [];
  let lastIndex = 0;
  let wordIndex = 0;
  let runId = 0;
  let hasWordInCurrentRun = false;

  WORD_TOKEN_RE.lastIndex = 0;
  let match;
  while ((match = WORD_TOKEN_RE.exec(src)) !== null) {
    if (match.index > lastIndex) {
      const sepText = src.slice(lastIndex, match.index);
      tokens.push({ type: 'sep', text: sepText });
      // 只要間隔含有非空白字元（標點、符號等），就切斷片語連續區段
      if (hasWordInCurrentRun && /\S/.test(sepText)) {
        runId += 1;
        hasWordInCurrentRun = false;
      }
    }

    const text = match[0];
    const norm = normalizeDictKey(text);
    const lookupKey = normalizeLookupWordKey(text);
    tokens.push({
      type: 'word',
      text,
      norm,
      lookupKey,
      wordIndex,
      runId,
    });
    wordIndex += 1;
    hasWordInCurrentRun = true;
    lastIndex = match.index + text.length;
  }

  if (lastIndex < src.length) {
    tokens.push({ type: 'sep', text: src.slice(lastIndex) });
  }

  return tokens;
}

/**
 * 將多行例句切成行陣列（保留空行以外的各行）。
 * @param {string} exampleText
 * @returns {string[]}
 */
export function splitExampleRawLines(exampleText) {
  if (typeof exampleText !== 'string') return [];
  return exampleText
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

const EXAMPLE_SEPARATOR_LINE_RE = /^[/／]+$/;

/**
 * 判斷單行例句是否為純斜線分隔線（`/`、`／`，可重複、前後可有空白）。
 * 行內夾著斜線（如 `and/or`、`1/2`）回傳 false。
 * @param {string} line
 * @returns {boolean}
 */
export function isExampleSeparatorLine(line) {
  const trimmed = String(line ?? '').trim();
  return trimmed.length > 0 && EXAMPLE_SEPARATOR_LINE_RE.test(trimmed);
}

/**
 * 將例句文字依分隔線分成多個非空群組（T-012 #1～#3）。
 * 開頭、結尾或連續的分隔線絕不產生空群組。
 * @param {string} exampleText
 * @returns {string[][]}
 */
export function groupExampleLines(exampleText) {
  const rawLines = splitExampleRawLines(exampleText);
  const groups = [];
  let current = [];

  for (const line of rawLines) {
    if (isExampleSeparatorLine(line)) {
      if (current.length > 0) {
        groups.push(current);
        current = [];
      }
    } else {
      current.push(line);
    }
  }

  if (current.length > 0) {
    groups.push(current);
  }
  return groups;
}

/**
 * 取出所有非分隔線的例句行（保留原本順序）。
 * @param {string} exampleText
 * @returns {string[]}
 */
export function extractExampleSentenceLines(exampleText) {
  return groupExampleLines(exampleText).flat();
}

/**
 * 判斷變化形自身的字典解釋是否含有「獨立意思」（非單純「xxx的過去式／複數」或「pl. ...」）。
 * @param {string} meaning
 * @param {string[]} lemmas
 * @returns {boolean}
 */
export function hasIndependentMeaning(meaning, lemmas = []) {
  const text = String(meaning ?? '').trim();
  if (!text) return false;
  const lemmaSet = new Set((lemmas || []).map((l) => normalizeDictKey(l)).filter(Boolean));
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  for (const line of lines) {
    if (PLURAL_ONLY_LINE_RE.test(line)) continue;
    if (PURE_INFLECTION_LINE_RE.test(line)) continue;
    // 例如 "n. 研究；學習；學業（study的複數）"
    let mentionsLemmaInflection = false;
    for (const lemma of lemmaSet) {
      if (
        line.includes(`（${lemma}的`)
        || line.includes(`(${lemma}的`)
        || line.toLowerCase().startsWith(`${lemma}的`)
      ) {
        mentionsLemmaInflection = true;
        break;
      }
    }
    if (mentionsLemmaInflection) continue;
    return true;
  }
  return false;
}

async function fetchJsonShard(url, cacheMap, options = {}) {
  const cached = cacheMap.get(url);
  if (cached !== undefined) {
    return { ok: true, reason: 'ok', data: cached };
  }

  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    return { ok: false, reason: 'network_error', data: null };
  }

  const timeoutMs = Number.isFinite(options.timeoutMs)
    ? options.timeoutMs
    : DEFAULT_LOOKUP_TIMEOUT_MS;
  const externalSignal = options.signal;

  if (externalSignal?.aborted) {
    return { ok: false, reason: 'aborted', data: null };
  }

  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timedOut = false;
  let timer = null;
  let rejectTimeout = null;

  const onExternalAbort = () => {
    try {
      controller?.abort();
    } catch {
      // ignore
    }
  };
  if (externalSignal) {
    externalSignal.addEventListener?.('abort', onExternalAbort, { once: true });
  }

  const timeoutPromise = new Promise((_, reject) => {
    rejectTimeout = reject;
  });

  if (timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      try {
        controller?.abort();
      } catch {
        // ignore
      }
      const err = new Error('timeout');
      err.name = 'TimeoutError';
      rejectTimeout(err);
    }, timeoutMs);
  }

  try {
    const res = await Promise.race([
      fetchImpl(url, controller ? { signal: controller.signal } : undefined),
      timeoutPromise,
    ]);
    if (!res) {
      return { ok: false, reason: 'network_error', data: null };
    }
    if (res.status === 404) {
      cacheMap.set(url, {});
      return { ok: true, reason: 'not_found', data: {} };
    }
    if (!res.ok) {
      return { ok: false, reason: 'http_error', data: null };
    }
    let parsed;
    try {
      parsed = await Promise.race([res.json(), timeoutPromise]);
    } catch (jsonErr) {
      if (timedOut || jsonErr?.name === 'TimeoutError') {
        return { ok: false, reason: 'timeout', data: null };
      }
      return { ok: false, reason: 'invalid_data', data: null };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, reason: 'invalid_data', data: null };
    }
    cacheMap.set(url, parsed);
    return { ok: true, reason: 'ok', data: parsed };
  } catch (err) {
    if (externalSignal?.aborted) {
      return { ok: false, reason: 'aborted', data: null };
    }
    if (timedOut || err?.name === 'TimeoutError') {
      return { ok: false, reason: 'timeout', data: null };
    }
    if (err?.name === 'AbortError') {
      return { ok: false, reason: 'aborted', data: null };
    }
    const offline = typeof options.isOffline === 'boolean'
      ? options.isOffline
      : (typeof navigator !== 'undefined' && navigator.onLine === false);
    return { ok: false, reason: offline ? 'offline' : 'network_error', data: null };
  } finally {
    if (timer !== null) clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener?.('abort', onExternalAbort);
    }
  }
}

/**
 * 查詢單字變化形對照表，回傳對應原形陣列。
 * @param {string} rawWord
 * @param {object} [options]
 * @returns {Promise<{ ok: boolean, lemmas: string[], reason: string }>}
 */
export async function lookupInflections(rawWord, options = {}) {
  const key = normalizeLookupWordKey(rawWord);
  if (!key || /\s/.test(key)) {
    return { ok: true, lemmas: [], reason: 'ok' };
  }
  const dictBaseUrl = options.dictBaseUrl || './dict';
  const shard = getDictShardKey(key);
  const url = `${dictBaseUrl}/inflections/${shard}.json`;
  const res = await fetchJsonShard(url, inflectionShardCache, options);
  if (!res.ok) {
    return { ok: false, lemmas: [], reason: res.reason };
  }
  const entry = Object.prototype.hasOwnProperty.call(res.data, key) ? res.data[key] : null;
  if (typeof entry === 'string' && entry) {
    return { ok: true, lemmas: [entry], reason: 'ok' };
  }
  if (Array.isArray(entry)) {
    const lemmas = entry.filter((v) => typeof v === 'string' && v);
    return { ok: true, lemmas, reason: 'ok' };
  }
  return { ok: true, lemmas: [], reason: 'not_found' };
}

/**
 * 查詢一般片語字典分檔。
 * @param {string} rawPhrase
 * @param {object} [options]
 * @returns {Promise<{ ok: boolean, found: boolean, meaning: string, reason: string }>}
 */
export async function lookupPhraseDict(rawPhrase, options = {}) {
  const key = normalizeDictKey(rawPhrase);
  if (!key || !/\s/.test(key)) {
    return { ok: true, found: false, meaning: '', reason: 'not_found' };
  }
  const dictBaseUrl = options.dictBaseUrl || './dict';
  const shard = getDictShardKey(key);
  const url = `${dictBaseUrl}/phrases/${shard}.json`;
  const res = await fetchJsonShard(url, phraseShardCache, options);
  if (!res.ok) {
    return { ok: false, found: false, meaning: '', reason: res.reason };
  }
  const entry = Object.prototype.hasOwnProperty.call(res.data, key) ? res.data[key] : null;
  if (typeof entry === 'string' && entry.trim()) {
    return { ok: true, found: true, meaning: entry, reason: 'ok' };
  }
  return { ok: true, found: false, meaning: '', reason: 'not_found' };
}

/**
 * 查詢單一單字（含變化形還原與獨立意思判斷）。
 * 原形一律排在前面；若變化形本身另有獨立意思，兩個都列出。
 *
 * @param {string} rawToken
 * @param {object} [options]
 * @returns {Promise<{
 *   ok: boolean,
 *   found: boolean,
 *   reason: string,
 *   surface: string,
 *   lookupKey: string,
 *   lemmas: string[],
 *   entries: Array<{ word: string, pos: string[], meaning: string, isLemma: boolean, isPhrase: boolean }>,
 * }>}
 */
export async function lookupSingleWord(rawToken, options = {}) {
  const surface = String(rawToken ?? '').trim();
  const lookupKey = normalizeLookupWordKey(surface);
  if (!lookupKey) {
    return { ok: true, found: false, reason: 'empty_word', surface, lookupKey: '', lemmas: [], entries: [] };
  }

  const inflRes = await lookupInflections(lookupKey, options);
  if (inflRes.reason === 'aborted') {
    return { ok: false, found: false, reason: 'aborted', surface, lookupKey, lemmas: [], entries: [] };
  }

  const lemmas = inflRes.ok ? inflRes.lemmas.filter((l) => l !== lookupKey) : [];

  const lookupTargets = [...lemmas, lookupKey];
  const results = await Promise.all(
    lookupTargets.map((target) => lookupLocalDict(target, options)),
  );

  let hadError = !inflRes.ok;
  let errorReason = !inflRes.ok ? inflRes.reason : 'ok';

  for (const r of results) {
    if (r.reason === 'aborted') {
      return { ok: false, found: false, reason: 'aborted', surface, lookupKey, lemmas, entries: [] };
    }
    if (!r.ok) {
      hadError = true;
      if (errorReason === 'ok') errorReason = r.reason;
    }
  }

  const entries = [];
  const seen = new Set();

  // 1. 先列原形
  for (let i = 0; i < lemmas.length; i += 1) {
    const lemma = lemmas[i];
    const r = results[i];
    if (r && r.ok && r.found && !seen.has(lemma)) {
      seen.add(lemma);
      entries.push({
        word: lemma,
        pos: r.pos,
        meaning: r.meaning,
        isLemma: true,
        isPhrase: false,
      });
    }
  }

  // 2. 再看變化形／原字本身
  const surfaceResult = results[lemmas.length];
  if (surfaceResult && surfaceResult.ok && surfaceResult.found && !seen.has(lookupKey)) {
    const shouldIncludeSurface = entries.length === 0
      || hasIndependentMeaning(surfaceResult.meaning, lemmas);
    if (shouldIncludeSurface) {
      seen.add(lookupKey);
      entries.push({
        word: lookupKey,
        pos: surfaceResult.pos,
        meaning: surfaceResult.meaning,
        isLemma: entries.length === 0,
        isPhrase: false,
      });
    }
  }

  if (entries.length > 0) {
    return {
      ok: true,
      found: true,
      reason: 'ok',
      surface,
      lookupKey,
      lemmas,
      entries,
    };
  }

  return {
    ok: !hadError,
    found: false,
    reason: hadError ? errorReason : 'not_found',
    surface,
    lookupKey,
    lemmas,
    entries: [],
  };
}

function generatePhraseCandidates(wordFormsList, maxCandidates = 12) {
  let results = [''];
  for (const forms of wordFormsList) {
    const next = [];
    for (const prefix of results) {
      for (const form of forms) {
        next.push(prefix ? `${prefix} ${form}` : form);
        if (next.length >= maxCandidates) break;
      }
      if (next.length >= maxCandidates) break;
    }
    results = next;
  }
  return Array.from(new Set(results.filter(Boolean)));
}

/**
 * 自動比對包含被點單字的連在一起 2～5 字片語（不跨行、不跨標點）。
 * 最多回傳 3 個片語，長的在前。
 *
 * @param {Array<object>} lineTokens - tokenizeExampleLine 的結果
 * @param {number} clickedWordIndex
 * @param {object} [options]
 * @returns {Promise<{
 *   ok: boolean,
 *   reason: string,
 *   phrases: Array<{ word: string, pos: string[], meaning: string, isPhrase: true, wordCount: number, startWordIndex: number, endWordIndex: number, surfaceText: string }>,
 * }>}
 */
export async function findPhrasesAtWord(lineTokens, clickedWordIndex, options = {}) {
  const wordTokens = (lineTokens || []).filter((t) => t.type === 'word');
  const clicked = wordTokens.find((t) => t.wordIndex === clickedWordIndex);
  if (!clicked) {
    return { ok: true, reason: 'ok', phrases: [] };
  }

  const runTokens = wordTokens.filter((t) => t.runId === clicked.runId);
  if (runTokens.length < 2) {
    return { ok: true, reason: 'ok', phrases: [] };
  }

  const posInRun = runTokens.findIndex((t) => t.wordIndex === clickedWordIndex);
  const minIdx = Math.max(0, posInRun - (MAX_AUTO_PHRASE_WORDS - 1));
  const maxIdx = Math.min(runTokens.length - 1, posInRun + (MAX_AUTO_PHRASE_WORDS - 1));
  const relevantTokens = runTokens.slice(minIdx, maxIdx + 1);

  // 查詢視窗內每個字的變化形原形（例如 gave -> give）
  const inflResults = await Promise.all(
    relevantTokens.map((tok) => lookupInflections(tok.lookupKey, options)),
  );

  let hadError = false;
  let errorReason = 'ok';
  const formsByWordIndex = new Map();

  for (let i = 0; i < relevantTokens.length; i += 1) {
    const tok = relevantTokens[i];
    const infl = inflResults[i];
    if (infl.reason === 'aborted') {
      return { ok: false, reason: 'aborted', phrases: [] };
    }
    if (!infl.ok) {
      hadError = true;
      if (errorReason === 'ok') errorReason = infl.reason;
    }
    const forms = [tok.lookupKey];
    if (infl.ok && infl.lemmas.length > 0) {
      for (const lemma of infl.lemmas.slice(0, 2)) {
        if (!forms.includes(lemma)) forms.push(lemma);
      }
    }
    formsByWordIndex.set(tok.wordIndex, forms);
  }

  // 產生所有包含 clickedWordIndex 的 2～5 字視窗與候選片語
  const candidateMeta = new Map(); // phraseKey -> { wordCount, startWordIndex, endWordIndex, surfaceText }
  for (let start = minIdx; start <= posInRun; start += 1) {
    for (let end = Math.max(posInRun, start + 1); end <= maxIdx; end += 1) {
      const len = end - start + 1;
      if (len < 2 || len > MAX_AUTO_PHRASE_WORDS) continue;
      const slice = runTokens.slice(start, end + 1);
      const wordFormsList = slice.map((t) => formsByWordIndex.get(t.wordIndex) || [t.lookupKey]);
      const surfaceText = slice.map((t) => t.text).join(' ');
      const candidates = generatePhraseCandidates(wordFormsList, 8);
      for (const cand of candidates) {
        const existing = candidateMeta.get(cand);
        if (!existing || len > existing.wordCount) {
          candidateMeta.set(cand, {
            wordCount: len,
            startWordIndex: slice[0].wordIndex,
            endWordIndex: slice[slice.length - 1].wordIndex,
            surfaceText,
          });
        }
      }
    }
  }

  const allCandidates = [...candidateMeta.keys()];
  if (allCandidates.length === 0) {
    return { ok: !hadError, reason: hadError ? errorReason : 'ok', phrases: [] };
  }

  // 先查一般片語字典，必要時補查核心字典（部分核心片語如 look forward to 也存在核心字典）
  const phraseLookups = await Promise.all(
    allCandidates.map(async (cand) => {
      const pr = await lookupPhraseDict(cand, options);
      if (pr.reason === 'aborted') return { cand, aborted: true };
      if (pr.ok && pr.found) {
        return { cand, ok: true, found: true, meaning: pr.meaning };
      }
      const core = await lookupLocalDict(cand, options);
      if (core.reason === 'aborted') return { cand, aborted: true };
      if (core.ok && core.found) {
        return { cand, ok: true, found: true, meaning: core.meaning };
      }
      const failed = !pr.ok || !core.ok;
      return {
        cand,
        ok: !failed,
        found: false,
        reason: !pr.ok ? pr.reason : (!core.ok ? core.reason : 'not_found'),
      };
    }),
  );

  const matched = [];
  for (const res of phraseLookups) {
    if (res.aborted) {
      return { ok: false, reason: 'aborted', phrases: [] };
    }
    if (!res.ok) {
      hadError = true;
      if (errorReason === 'ok') errorReason = res.reason;
      continue;
    }
    if (res.found) {
      const meta = candidateMeta.get(res.cand);
      matched.push({
        word: res.cand,
        pos: ['片語'],
        meaning: res.meaning,
        isPhrase: true,
        wordCount: meta.wordCount,
        startWordIndex: meta.startWordIndex,
        endWordIndex: meta.endWordIndex,
        surfaceText: meta.surfaceText,
      });
    }
  }

  matched.sort((a, b) => {
    if (b.wordCount !== a.wordCount) return b.wordCount - a.wordCount;
    if (b.word.length !== a.word.length) return b.word.length - a.word.length;
    return a.word.localeCompare(b.word);
  });

  return {
    ok: matched.length > 0 || !hadError,
    reason: matched.length > 0 ? 'ok' : (hadError ? errorReason : 'ok'),
    phrases: matched.slice(0, MAX_AUTO_PHRASES),
  };
}

/**
 * 查詢使用者手動選取的片語範圍（同一行，最多 8 個字）：只查內建字典，不送外部翻譯。
 *
 * @param {Array<object>} lineTokens
 * @param {number} indexA
 * @param {number} indexB
 * @param {object} [options]
 * @returns {Promise<{
 *   ok: boolean,
 *   found: boolean,
 *   reason: string,
 *   wordCount: number,
 *   startWordIndex: number,
 *   endWordIndex: number,
 *   surfaceText: string,
 *   entries: Array<{ word: string, pos: string[], meaning: string, isPhrase: boolean }>,
 * }>}
 */
export async function lookupManualPhraseRange(lineTokens, indexA, indexB, options = {}) {
  const startIdx = Math.min(indexA, indexB);
  const endIdx = Math.max(indexA, indexB);
  const wordCount = endIdx - startIdx + 1;

  if (wordCount > MAX_MANUAL_PHRASE_WORDS) {
    return {
      ok: false,
      found: false,
      reason: 'too_many_words',
      wordCount,
      startWordIndex: startIdx,
      endWordIndex: endIdx,
      surfaceText: '',
      entries: [],
    };
  }

  // 從 lineTokens 擷取 startIdx..endIdx 之間的原始文字（含中間空白／標點）
  const selectedWordTokens = [];
  let capturing = false;
  let surfaceText = '';
  for (const tok of lineTokens || []) {
    if (tok.type === 'word' && tok.wordIndex === startIdx) {
      capturing = true;
    }
    if (capturing) {
      surfaceText += tok.text;
      if (tok.type === 'word') {
        selectedWordTokens.push(tok);
      }
    }
    if (tok.type === 'word' && tok.wordIndex === endIdx) {
      break;
    }
  }
  surfaceText = surfaceText.trim();

  if (selectedWordTokens.length === 0) {
    return {
      ok: true,
      found: false,
      reason: 'empty_word',
      wordCount: 0,
      startWordIndex: startIdx,
      endWordIndex: endIdx,
      surfaceText: '',
      entries: [],
    };
  }

  // 若只選到 1 個字，直接走單字查詢
  if (selectedWordTokens.length === 1) {
    const single = await lookupSingleWord(selectedWordTokens[0].text, options);
    return {
      ok: single.ok,
      found: single.found,
      reason: single.reason,
      wordCount: 1,
      startWordIndex: startIdx,
      endWordIndex: endIdx,
      surfaceText,
      entries: single.entries,
    };
  }

  // 2～8 個字：先試原字與原形組合查內建片語字典與核心字典
  const inflResults = await Promise.all(
    selectedWordTokens.map((tok) => lookupInflections(tok.lookupKey, options)),
  );

  let hadError = false;
  let errorReason = 'ok';
  const wordFormsList = [];
  for (let i = 0; i < selectedWordTokens.length; i += 1) {
    const tok = selectedWordTokens[i];
    const infl = inflResults[i];
    if (infl.reason === 'aborted') {
      return {
        ok: false,
        found: false,
        reason: 'aborted',
        wordCount,
        startWordIndex: startIdx,
        endWordIndex: endIdx,
        surfaceText,
        entries: [],
      };
    }
    if (!infl.ok) {
      hadError = true;
      if (errorReason === 'ok') errorReason = infl.reason;
    }
    const forms = [tok.lookupKey];
    if (infl.ok && infl.lemmas.length > 0) {
      for (const lemma of infl.lemmas.slice(0, 2)) {
        if (!forms.includes(lemma)) forms.push(lemma);
      }
    }
    wordFormsList.push(forms);
  }

  const candidates = generatePhraseCandidates(wordFormsList, 12);
  const rawNormalized = normalizeDictKey(surfaceText);
  if (rawNormalized && !candidates.includes(rawNormalized)) {
    candidates.unshift(rawNormalized);
  }

  const entries = [];
  const seen = new Set();
  for (const cand of candidates) {
    const pr = await lookupPhraseDict(cand, options);
    if (pr.reason === 'aborted') {
      return {
        ok: false,
        found: false,
        reason: 'aborted',
        wordCount,
        startWordIndex: startIdx,
        endWordIndex: endIdx,
        surfaceText,
        entries: [],
      };
    }
    if (!pr.ok) {
      hadError = true;
      if (errorReason === 'ok') errorReason = pr.reason;
    } else if (pr.found && !seen.has(cand)) {
      seen.add(cand);
      entries.push({ word: cand, pos: ['片語'], meaning: pr.meaning, isPhrase: true });
      continue;
    }

    const core = await lookupLocalDict(cand, options);
    if (core.reason === 'aborted') {
      return {
        ok: false,
        found: false,
        reason: 'aborted',
        wordCount,
        startWordIndex: startIdx,
        endWordIndex: endIdx,
        surfaceText,
        entries: [],
      };
    }
    if (!core.ok) {
      hadError = true;
      if (errorReason === 'ok') errorReason = core.reason;
    } else if (core.found && !seen.has(cand)) {
      seen.add(cand);
      entries.push({
        word: cand,
        pos: core.pos.length > 0 ? core.pos : ['片語'],
        meaning: core.meaning,
        isPhrase: true,
      });
    }
  }

  return {
    ok: entries.length > 0 || !hadError,
    found: entries.length > 0,
    reason: entries.length > 0 ? 'ok' : (hadError ? errorReason : 'not_found'),
    wordCount,
    startWordIndex: startIdx,
    endWordIndex: endIdx,
    surfaceText,
    entries,
  };
}

/**
 * 檢查單字或片語是否已在單字庫（以原形與句中寫法比對，規則同現有重複檢查）。
 * @param {Array<object>} allWords
 * @param {{ baseWord?: string, surfaceWord?: string }} target
 * @returns {object|null}
 */
export function findExistingWordForLookup(allWords, { baseWord = '', surfaceWord = '' } = {}) {
  if (!Array.isArray(allWords) || allWords.length === 0) return null;
  if (baseWord) {
    const hitBase = findDuplicateWord(allWords, baseWord);
    if (hitBase) return hitBase;
  }
  if (surfaceWord) {
    const hitSurface = findDuplicateWord(allWords, surfaceWord);
    if (hitSurface) return hitSurface;
    const stripped = normalizeLookupWordKey(surfaceWord);
    if (stripped && stripped !== normalizeDictKey(surfaceWord)) {
      const hitStripped = findDuplicateWord(allWords, stripped);
      if (hitStripped) return hitStripped;
    }
  }
  return null;
}

/**
 * 將字典讀取失敗原因轉成友善的繁體中文說明。
 * @param {string} reason
 * @returns {string}
 */
export function formatLookupErrorMessage(reason) {
  switch (reason) {
    case 'offline':
      return '目前離線，這個字的字典檔尚未快取，請連線後再查';
    case 'timeout':
      return '字典檔讀取逾時，請稍後再試';
    case 'too_many_words':
      return `最多選 ${MAX_MANUAL_PHRASE_WORDS} 個字`;
    default:
      return '字典檔暫時讀不到，請稍後再試';
  }
}
