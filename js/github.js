/**
 * GitHub Contents API 讀寫模組
 * 僅存取 Evan717717/vocab-data 的 words.json。
 * 支援大於 1 MB 檔案自動改用 Git Blob API 讀取，以及 UTF-8 安全 Base64 編解碼。
 */

import { mergeWords } from './scheduler.js';

export const DATA_OWNER = 'Evan717717';
export const DATA_REPO = 'vocab-data';
export const DATA_PATH = 'words.json';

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

/**
 * 從 GitHub 讀取最新版 words.json 與其 sha。
 * @param {string} token
 * @returns {Promise<{ words: Array<object>, sha: string }>}
 */
export async function fetchWordsFromGitHub(token) {
  if (!token) {
    throw new Error('尚未設定 GitHub 權杖。');
  }

  const res = await fetch(`${API_BASE}/contents/${DATA_PATH}`, {
    method: 'GET',
    headers: buildHeaders(token),
    cache: 'no-store',
  });

  if (!res.ok) {
    const msg = await readErrorMessage(res);
    const err = new Error(formatApiError(res.status, msg));
    err.status = res.status;
    throw err;
  }

  const data = await res.json();
  const sha = data.sha;
  let base64Content = data.encoding === 'base64' ? data.content : '';

  // GitHub Contents API 對超過 1 MB 的檔案不回傳 content，改用 Git Blob API 讀取
  if (!base64Content && sha) {
    const blobRes = await fetch(`${API_BASE}/git/blobs/${sha}`, {
      method: 'GET',
      headers: buildHeaders(token),
      cache: 'no-store',
    });
    if (!blobRes.ok) {
      const msg = await readErrorMessage(blobRes);
      const err = new Error(formatApiError(blobRes.status, msg));
      err.status = blobRes.status;
      throw err;
    }
    const blobData = await blobRes.json();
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
 * 寫入前先讀遠端最新版，以 updatedAt 較新的為準合併，再合併成一次 commit 寫回。
 * 若遇到 409 衝突自動重試一次。
 *
 * @param {string} token
 * @param {Record<string, object>} pendingMap
 * @returns {Promise<{ words: Array<object>, sha: string, syncedIds: string[] }>}
 */
export async function syncPendingToGitHub(token, pendingMap) {
  const snapshot = { ...(pendingMap || {}) };
  const syncedIds = Object.keys(snapshot);

  if (syncedIds.length === 0) {
    const latest = await fetchWordsFromGitHub(token);
    return { ...latest, syncedIds: [] };
  }

  const attemptSync = async () => {
    const { words: remoteWords, sha } = await fetchWordsFromGitHub(token);
    const mergedWords = mergeWords(remoteWords, snapshot);
    const jsonStr = `${JSON.stringify(mergedWords, null, 2)}\n`;
    const contentBase64 = utf8ToBase64(jsonStr);

    const putRes = await fetch(`${API_BASE}/contents/${DATA_PATH}`, {
      method: 'PUT',
      headers: {
        ...buildHeaders(token),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        message: `chore(review): sync ${syncedIds.length} reviewed word${syncedIds.length > 1 ? 's' : ''}`,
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
