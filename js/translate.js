/**
 * 例句翻譯模組（T-005 / D-003）
 * - 來源：MyMemory 免費 API（https://api.mymemory.translated.net/get?q={句子}&langpair=en|zh-TW）
 * - 只送出例句文字，不帶 GitHub 權杖、cookie、email 或其他欄位
 * - 逾時 8 秒、單行上限 500 bytes、多行逐行查詢並依序回傳
 * - 同時檢查 HTTP 狀態、responseStatus、quotaFinished 與警告文字
 */

export const MYMEMORY_API_URL = 'https://api.mymemory.translated.net/get';
export const DEFAULT_TRANSLATE_TIMEOUT_MS = 8000;
export const MAX_TRANSLATE_LINE_BYTES = 500;
export const TRANSLATION_LANGPAIR = 'en|zh-TW';

const utf8Encoder = new TextEncoder();

export function getUtf8ByteLength(text) {
  return utf8Encoder.encode(String(text || '')).length;
}

export function splitExampleLines(exampleText) {
  if (typeof exampleText !== 'string') return [];
  return exampleText
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

export function buildMyMemoryUrl(sentence) {
  const q = encodeURIComponent(String(sentence || ''));
  const langpair = encodeURIComponent(TRANSLATION_LANGPAIR);
  return `${MYMEMORY_API_URL}?q=${q}&langpair=${langpair}`;
}

function isAbortError(err) {
  return Boolean(err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'));
}

function isBrowserOffline() {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

function isMyMemoryWarningText(text) {
  const upper = String(text || '').trim().toUpperCase();
  if (!upper) return false;
  return (
    upper.startsWith('MYMEMORY WARNING:')
    || upper.includes('YOU USED ALL AVAILABLE FREE TRANSLATIONS')
    || upper.includes('QUERY LENGTH LIMIT EXCEEDED')
  );
}

function isQueryLengthWarning(text) {
  return String(text || '').toUpperCase().includes('QUERY LENGTH LIMIT EXCEEDED');
}

async function fetchJsonWithTimeout(url, { fetchImpl, signal, timeoutMs }) {
  const controller = new AbortController();
  let timedOut = false;
  let timer = null;

  const onOuterAbort = () => {
    try {
      controller.abort();
    } catch {
      // ignore
    }
  };

  if (signal) {
    if (signal.aborted) {
      onOuterAbort();
    } else {
      signal.addEventListener('abort', onOuterAbort, { once: true });
    }
  }

  let timeoutReject = null;
  const timeoutPromise = new Promise((_, reject) => {
    timeoutReject = reject;
  });

  if (timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      try {
        controller.abort();
      } catch {
        // ignore
      }
      const err = new Error('timeout');
      err.name = 'TimeoutError';
      timeoutReject(err);
    }, timeoutMs);
  }

  try {
    const res = await Promise.race([
      fetchImpl(url, {
        method: 'GET',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        signal: controller.signal,
      }),
      timeoutPromise,
    ]);

    if (res.status === 429) {
      return { ok: false, reason: 'quota_exceeded', status: 429 };
    }
    if (!res.ok) {
      return { ok: false, reason: 'http_error', status: res.status };
    }

    const data = await Promise.race([
      res.json(),
      timeoutPromise,
    ]);
    return { ok: true, status: res.status, data };
  } catch (err) {
    if (timedOut || (err && err.name === 'TimeoutError')) {
      return { ok: false, reason: 'timeout' };
    }
    if ((signal && signal.aborted) || isAbortError(err)) {
      return { ok: false, reason: 'aborted' };
    }
    if (err instanceof SyntaxError) {
      return { ok: false, reason: 'bad_data' };
    }
    return { ok: false, reason: isBrowserOffline() ? 'offline' : 'network_error' };
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
    if (signal) {
      signal.removeEventListener('abort', onOuterAbort);
    }
  }
}

const NAMED_HTML_ENTITIES = Object.freeze({
  quot: '"',
  apos: "'",
  lt: '<',
  gt: '>',
  nbsp: ' ',
  amp: '&',
});

export function decodeHtmlEntities(text) {
  return String(text || '').replace(
    /&(#x[0-9a-fA-F]+|#[0-9]+|quot|apos|lt|gt|nbsp|amp);/gi,
    (match, token) => {
      if (token.startsWith('#x') || token.startsWith('#X')) {
        const cp = Number.parseInt(token.slice(2), 16);
        if (Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff) {
          return String.fromCodePoint(cp);
        }
        return match;
      }
      if (token.startsWith('#')) {
        const cp = Number.parseInt(token.slice(1), 10);
        if (Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff) {
          return String.fromCodePoint(cp);
        }
        return match;
      }
      const lower = token.toLowerCase();
      return Object.prototype.hasOwnProperty.call(NAMED_HTML_ENTITIES, lower)
        ? NAMED_HTML_ENTITIES[lower]
        : match;
    },
  );
}

export function validateMyMemoryResponse(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, reason: 'bad_data', message: '翻譯回應格式異常，請稍後重試' };
  }

  if (data.quotaFinished === true) {
    return { ok: false, reason: 'quota_exceeded', message: '今日免費翻譯額度已用完，請明天再試' };
  }

  const responseStatus = Number(data.responseStatus);
  if (responseStatus === 429) {
    return { ok: false, reason: 'quota_exceeded', message: '今日免費翻譯額度已用完，請明天再試' };
  }
  if (responseStatus !== 200) {
    return { ok: false, reason: 'api_error', message: '翻譯服務暫時無法使用，請稍後重試' };
  }

  const rawTranslatedText = data.responseData && typeof data.responseData.translatedText === 'string'
    ? data.responseData.translatedText.trim()
    : '';

  if (!rawTranslatedText) {
    return { ok: false, reason: 'bad_data', message: '沒有取得翻譯內容，請稍後重試' };
  }

  const translatedText = decodeHtmlEntities(rawTranslatedText).trim();
  if (!translatedText) {
    return { ok: false, reason: 'bad_data', message: '沒有取得翻譯內容，請稍後重試' };
  }

  if (isMyMemoryWarningText(translatedText)) {
    if (isQueryLengthWarning(translatedText)) {
      return { ok: false, reason: 'too_long', message: '這句例句太長，無法使用免費翻譯' };
    }
    return { ok: false, reason: 'quota_exceeded', message: '今日免費翻譯額度已用完，請明天再試' };
  }

  return { ok: true, text: translatedText };
}

export function getTranslateErrorMessage(reason) {
  switch (reason) {
    case 'offline':
      return '目前離線，無法查詢翻譯';
    case 'quota_exceeded':
      return '今日免費翻譯額度已用完，請明天再試';
    case 'timeout':
      return '翻譯連線逾時，請稍後重試';
    case 'too_long':
      return '這句例句超過 500 bytes，無法使用免費翻譯';
    case 'bad_data':
      return '翻譯回應格式異常，請稍後重試';
    case 'aborted':
      return '';
    default:
      return '翻譯暫時無法使用，請稍後重試';
  }
}

/**
 * 查詢單句例句翻譯（不含快取）。
 */
export async function translateSingleSentence(
  sentence,
  {
    fetchImpl = globalThis.fetch,
    signal,
    timeoutMs = DEFAULT_TRANSLATE_TIMEOUT_MS,
  } = {},
) {
  const cleaned = String(sentence || '').trim();
  if (!cleaned) {
    return { ok: false, reason: 'empty', message: '' };
  }

  if (getUtf8ByteLength(cleaned) > MAX_TRANSLATE_LINE_BYTES) {
    return {
      ok: false,
      reason: 'too_long',
      message: getTranslateErrorMessage('too_long'),
    };
  }

  if (signal && signal.aborted) {
    return { ok: false, reason: 'aborted', message: '' };
  }

  if (isBrowserOffline()) {
    return {
      ok: false,
      reason: 'offline',
      message: getTranslateErrorMessage('offline'),
    };
  }

  if (typeof fetchImpl !== 'function') {
    return {
      ok: false,
      reason: 'network_error',
      message: getTranslateErrorMessage('network_error'),
    };
  }

  const url = buildMyMemoryUrl(cleaned);
  const fetched = await fetchJsonWithTimeout(url, { fetchImpl, signal, timeoutMs });
  if (!fetched.ok) {
    return {
      ok: false,
      reason: fetched.reason,
      message: getTranslateErrorMessage(fetched.reason),
    };
  }

  return validateMyMemoryResponse(fetched.data);
}

/**
 * 逐行翻譯多行例句，依序回傳每行結果。
 * 支援外部傳入本機快取讀寫函式（getCached / setCached）。
 */
export async function translateExampleText(
  exampleText,
  {
    fetchImpl = globalThis.fetch,
    signal,
    timeoutMs = DEFAULT_TRANSLATE_TIMEOUT_MS,
    getCached = () => null,
    setCached = () => false,
  } = {},
) {
  const lines = splitExampleLines(exampleText);
  const results = [];
  let aborted = false;
  let stopReason = null;

  for (const line of lines) {
    if (signal && signal.aborted) {
      aborted = true;
      break;
    }

    const cached = getCached(line);
    if (typeof cached === 'string' && cached.trim()) {
      results.push({
        source: line,
        ok: true,
        text: cached,
        fromCache: true,
      });
      continue;
    }

    if (stopReason) {
      results.push({
        source: line,
        ok: false,
        reason: stopReason,
        message: getTranslateErrorMessage(stopReason),
      });
      continue;
    }

    const res = await translateSingleSentence(line, {
      fetchImpl,
      signal,
      timeoutMs,
    });

    if (res.reason === 'aborted' || (signal && signal.aborted)) {
      aborted = true;
      break;
    }

    if (res.ok) {
      try {
        setCached(line, res.text);
      } catch {
        // 快取寫入失敗不得影響翻譯顯示
      }
      results.push({
        source: line,
        ok: true,
        text: res.text,
        fromCache: false,
      });
    } else {
      results.push({
        source: line,
        ok: false,
        reason: res.reason,
        message: res.message || getTranslateErrorMessage(res.reason),
      });
      if (res.reason === 'offline' || res.reason === 'quota_exceeded') {
        stopReason = res.reason;
      }
    }
  }

  return {
    aborted,
    results,
    hasSuccess: results.some((r) => r.ok),
    hasFailure: results.some((r) => !r.ok),
    allFromCache: results.length > 0 && results.every((r) => r.ok && r.fromCache),
  };
}
