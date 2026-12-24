/**
 * GitHub Contents API 讀寫模組
 * 僅存取 Evan717717/vocab-data 的 words.json。
 * 支援大於 1 MB 檔案自動改用 Git Blob API 讀取，以及 UTF-8 安全 Base64 編解碼。
 */

import { isSameReviewState, mergeWords } from './scheduler.js';

export const DATA_OWNER = 'Evan717717';
export const DATA_REPO = 'vocab-data';
export const DATA_PATH = 'words.json';
export const DEFAULT_GITHUB_READ_TIMEOUT_MS = 15000;

const API_BASE = `https://api.github.com/repos/${DATA_OWNER}/${DATA_REPO}`;

/**
 * 將 UTF-8 字串安全編碼為 Base64（分塊處理，支援數 MB 檔案）。
 * @param {string} str
 * @returns {string}
 */
export function utf8ToBase64(str) {
  const bytes = new TextEncoder().encode(str);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

/**
 * 將 Base64（可含換行符號）安全解碼為 UTF-8 字串。
 * @param {string} base64
 * @returns {string}
 */
export function base64ToUtf8(base64) {
  const cleaned = String(base64 || '').replace(/\s+/g, '');
  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder('utf-8').decode(bytes);
}

function buildHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
}

function formatApiError(status, bodyMessage) {
  if (status === 401) {
    return 'GitHub 權杖無效或已過期，請到設定更新權杖。';
  }
  if (status === 403) {
    return '權限不足或達到 GitHub API 速率限制，請確認權杖具備 vocab-data 的 Contents 讀寫權限。';
  }
  if (status === 404) {
    return `找不到 ${DATA_OWNER}/${DATA_REPO} 的 ${DATA_PATH}，請確認權杖已授權該 repo。`;
  }
  if (status === 409) {
    return '同步衝突（遠端檔案已被更新），請重試。';
  }
  return `GitHub API 錯誤（HTTP ${status}）${bodyMessage ? `：${bodyMessage}` : ''}`;
}

async function readErrorMessage(response) {
  try {
    const json = await response.json();
    return json && json.message ? json.message : '';
  } catch {
    return '';
  }
}

async function fetchGitHubJsonWithTimeout(url, options, timeoutMs = DEFAULT_GITHUB_READ_TIMEOUT_MS) {
  const effectiveTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : DEFAULT_GITHUB_READ_TIMEOUT_MS;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timedOut = false;
  let timer = null;
  let rejectTimeout = null;

  const timeoutPromise = new Promise((_, reject) => {
    rejectTimeout = reject;
  });

  timer = setTimeout(() => {
    timedOut = true;
    try {
      controller?.abort();
    } catch {
      // ignore
    }
    const err = new Error('連線 GitHub 逾時，請稍後再試。');
    err.name = 'TimeoutError';
    rejectTimeout(err);
  }, effectiveTimeout);

  try {
    const fetchOptions = controller ? { ...options, signal: controller.signal } : options;
    const res = await Promise.race([
      fetch(url, fetchOptions),
      timeoutPromise,
    ]);

    if (!res.ok) {
      const msg = await Promise.race([
        readErrorMessage(res),
        timeoutPromise,
      ]);
      const err = new Error(formatApiError(res.status, msg));
      err.status = res.status;
      throw err;
    }

    return await Promise.race([
      res.json(),
      timeoutPromise,
    ]);
  } catch (err) {
    if (timedOut || (err && err.name === 'TimeoutError')) {
      const timeoutErr = new Error('連線 GitHub 逾時，請稍後再試。');
      timeoutErr.name = 'TimeoutError';
      throw timeoutErr;
    }
    throw err;
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}

/**
 * 從 GitHub 讀取最新版 words.json 與其 sha。
 * 讀取 Contents 與 Blob（含內容解析）皆套用 15 秒逾時。
 * @param {string} token
 * @param {object} [options]
 * @param {number} [options.timeoutMs]
 * @returns {Promise<{ words: Array<object>, sha: string }>}
 */
export async function fetchWordsFromGitHub(token, options = {}) {
  if (!token) {
    throw new Error('尚未設定 GitHub 權杖。');
  }

  const timeoutMs = options && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : DEFAULT_GITHUB_READ_TIMEOUT_MS;

  const data = await fetchGitHubJsonWithTimeout(
    `${API_BASE}/contents/${DATA_PATH}`,
    {
      method: 'GET',
      headers: buildHeaders(token),
      cache: 'no-store',
    },
    timeoutMs,
  );

  const sha = data.sha;
  let base64Content = data.encoding === 'base64' ? data.content : '';

  // GitHub Contents API 對超過 1 MB 的檔案不回傳 content，改用 Git Blob API 讀取
  if (!base64Content && sha) {
    const blobData = await fetchGitHubJsonWithTimeout(
      `${API_BASE}/git/blobs/${sha}`,
      {
        method: 'GET',
        headers: buildHeaders(token),
        cache: 'no-store',
      },
      timeoutMs,
    );
    base64Content = blobData.content || '';
  }

  const text = base64ToUtf8(base64Content);
  const words = JSON.parse(text);
  if (!Array.isArray(words)) {
    throw new Error('words.json 格式錯誤：預期為單字陣列。');
  }
  return { words, sha };
}

/**
 * 以與 vocab-data/words.json 一致的格式序列化（1 格縮排、檔尾不加換行）。
 * @param {Array<object>} words
 * @returns {string}
 */
export function formatWordsJson(words) {
  return JSON.stringify(words, null, 1);
}

/**
 * 寫入前先讀遠端最新版，以 updatedAt 較新的為準合併，再合併成一次 commit 寫回。
 * 若 pending 項目附帶 undoGuards，且遠端該字已被其他裝置更新（updatedAt 晚於復原基準），
 * 則不覆蓋遠端並回報 conflictedUndoWords。
 * 若遇到 409 衝突自動重試一次。
 * 注意：僅讀取 GET 套用逾時，寫入 PUT 不加逾時以避免誤判寫入失敗。
 *
 * @param {string} token
 * @param {Record<string, object>} pendingMap
 * @param {object} [options]
 * @param {Record<string, string>} [options.undoGuards]
 * @param {number} [options.readTimeoutMs]
 * @returns {Promise<{ words: Array<object>, sha: string, syncedIds: string[], skippedUndoIds: string[], conflictedUndoWords: Array<{ id: string, word: string }> }>}
 */
export async function syncPendingToGitHub(token, pendingMap, options = {}) {
  const snapshot = { ...(pendingMap || {}) };
  const undoGuards = options && options.undoGuards && typeof options.undoGuards === 'object'
    ? { ...options.undoGuards }
    : {};
  const pendingBases = options && options.pendingBases && typeof options.pendingBases === 'object'
    ? { ...options.pendingBases }
    : {};
  const pendingOwnReviews = options && options.pendingOwnReviews && typeof options.pendingOwnReviews === 'object'
    ? { ...options.pendingOwnReviews }
    : {};
  const readOptions = options && Number.isFinite(options.readTimeoutMs) && options.readTimeoutMs > 0
    ? { timeoutMs: options.readTimeoutMs }
    : undefined;
  const allPendingIds = Object.keys(snapshot);

  if (allPendingIds.length === 0) {
    const latest = await fetchWordsFromGitHub(token, readOptions);
    return {
      ...latest,
      syncedIds: [],
      skippedUndoIds: [],
      conflictedUndoWords: [],
    };
  }

  const attemptSync = async () => {
    const { words: remoteWords, sha } = await fetchWordsFromGitHub(token, readOptions);
    const remoteById = new Map(remoteWords.map((w) => [w && w.id, w]));

    const effectivePending = {};
    const skippedUndoIds = [];
    const conflictedUndoWords = [];

    for (const [id, localWord] of Object.entries(snapshot)) {
      const guardBaseIso = undoGuards[id];
      if (guardBaseIso) {
        const remoteWord = remoteById.get(id);
        const remoteTs = remoteWord && remoteWord.updatedAt ? Date.parse(remoteWord.updatedAt) : NaN;
        const guardTs = Date.parse(guardBaseIso);
        if (remoteWord && !Number.isNaN(remoteTs) && !Number.isNaN(guardTs) && remoteTs > guardTs) {
          const baseWord = pendingBases[id] || null;
          const ownReviews = Array.isArray(pendingOwnReviews[id]) ? pendingOwnReviews[id] : [];
          // 若遠端只改內容欄位、複習欄位仍為基準或本機剛送達的那一筆，交由欄位逐組合併保留雙方修改；
          // 若遠端複習欄位已被其他裝置改過（或無基準），維持原本復原保護不覆蓋遠端
          const remoteReviewUnchanged = Boolean(
            baseWord && (
              isSameReviewState(remoteWord, baseWord)
              || ownReviews.some((own) => isSameReviewState(remoteWord, own))
            ),
          );
          if (!remoteReviewUnchanged) {
            skippedUndoIds.push(id);
            conflictedUndoWords.push({
              id,
              word: remoteWord.word || (localWord && localWord.word) || id,
            });
            continue;
          }
        }
      }
      effectivePending[id] = localWord;
    }

    const syncedIds = Object.keys(effectivePending);
    if (syncedIds.length === 0) {
      return {
        words: remoteWords,
        sha,
        syncedIds: [],
        skippedUndoIds,
        conflictedUndoWords,
      };
    }

    const mergedWords = mergeWords(remoteWords, effectivePending, pendingBases, pendingOwnReviews);
    const jsonStr = formatWordsJson(mergedWords);
    const contentBase64 = utf8ToBase64(jsonStr);

    const putRes = await fetch(`${API_BASE}/contents/${DATA_PATH}`, {
      method: 'PUT',
      headers: {
        ...buildHeaders(token),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        message: `chore(sync): sync ${syncedIds.length} word update${syncedIds.length > 1 ? 's' : ''}`,
        content: contentBase64,
        sha,
      }),
    });

    if (!putRes.ok) {
      const msg = await readErrorMessage(putRes);
      const err = new Error(formatApiError(putRes.status, msg));
      err.status = putRes.status;
      throw err;
    }

    const result = await putRes.json();
    return {
      words: mergedWords,
      sha: result.content ? result.content.sha : sha,
      syncedIds,
      skippedUndoIds,
      conflictedUndoWords,
    };
  };

  try {
    return await attemptSync();
  } catch (err) {
    if (err && err.status === 409) {
      return attemptSync();
    }
    throw err;
  }
}
