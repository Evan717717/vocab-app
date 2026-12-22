#!/usr/bin/env node
/**
 * 從 ECDICT ecdict.csv 建立精簡臺灣繁體英漢字典分檔（dict/*.json）。
 *
 * 資料來源：
 * - 專案：https://github.com/skywind3000/ECDICT（MIT License）
 * - 下載網址：https://raw.githubusercontent.com/skywind3000/ECDICT/39cfb9672c0906b63569e0453c2e6abfb9ab182a/ecdict.csv
 * - ECDICT commit：39cfb9672c0906b63569e0453c2e6abfb9ab182a（2026-11-02）
 *
 * 建置依賴（僅建置期使用，不可加入 App 執行依賴）：
 * - opencc-js（cn -> twp，簡體轉臺灣繁體）
 *
 * 使用方式範例：
 *   mkdir -p /tmp/ecdict-build
 *   curl -L -o /tmp/ecdict-build/ecdict.csv \
 *     https://raw.githubusercontent.com/skywind3000/ECDICT/39cfb9672c0906b63569e0453c2e6abfb9ab182a/ecdict.csv
 *   npm --prefix /tmp/ecdict-build install --no-save opencc-js
 *   NODE_PATH=/tmp/ecdict-build/node_modules node tools/build_dict.mjs /tmp/ecdict-build/ecdict.csv
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

export const ECDICT_COMMIT = '39cfb9672c0906b63569e0453c2e6abfb9ab182a';
export const ECDICT_DOWNLOAD_URL = `https://raw.githubusercontent.com/skywind3000/ECDICT/${ECDICT_COMMIT}/ecdict.csv`;

const POS_MAP = Object.freeze({
  n: 'n.',
  v: 'v.',
  vt: 'v.',
  vi: 'v.',
  a: 'adj.',
  adj: 'adj.',
  ad: 'adv.',
  adv: 'adv.',
  prep: 'pre.',
  conj: 'con.',
});

// 常見語言／用法標籤（非專業領域標籤），避免誤刪一般口語或單複數說明
const NON_DOMAIN_BRACKET_TAGS = new Set([
  '[美]',
  '[英]',
  '[口]',
  '[俚]',
  '[美口]',
  '[复]',
  '[单复同]',
  '[苏]',
  '[澳]',
  '[英方]',
]);

/**
 * 計算單字對應的字典分檔名稱（開頭兩個英文字母，不足兩字母歸入 "_"）。
 * 與 js/autofill.js 保持一致。
 * @param {string} rawWord
 * @returns {string}
 */
export function getDictShardKey(rawWord) {
  const letters = String(rawWord ?? '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^a-z]/g, '');
  return letters.length >= 2 ? letters.slice(0, 2) : '_';
}

/**
 * 正規化字典查表鍵值：NFC、彎引號轉直引號、去頭尾空白、連續空白合一、小寫。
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
 * 判斷是否應收錄此列（有中文解釋，且有考試標籤、柯林斯星級、牛津核心或 BNC／當代詞頻）。
 * @param {object} row
 * @returns {boolean}
 */
export function shouldIncludeRow(row) {
  const tr = String(row.translation ?? '').trim();
  if (!tr) return false;
  const tag = String(row.tag ?? '').trim();
  const collins = String(row.collins ?? '').trim();
  const oxford = String(row.oxford ?? '').trim();
  const bnc = String(row.bnc ?? '').trim();
  const frq = String(row.frq ?? '').trim();
  return Boolean(
    tag
    || (collins && collins !== '0')
    || (oxford && oxford !== '0')
    || (bnc && bnc !== '0')
    || (frq && frq !== '0'),
  );
}

/**
 * 清理中文解釋行：將字面上的 \n 轉成真正的換行，並移除 [医]、[计]、[经] 等專業標籤行；
 * 若全部被移除，則保留原本的行。
 * @param {string} rawTranslation
 * @returns {string[]}
 */
export function cleanTranslationLines(rawTranslation) {
  const normalized = String(rawTranslation ?? '')
    .replace(/\\r\\n/g, '\n')
    .replace(/\\n/g, '\n')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');

  const lines = normalized
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

  if (lines.length === 0) return [];

  const filtered = lines.filter((line) => {
    const match = line.match(/^(\[[^\]]+\])/);
    if (!match) return true;
    return NON_DOMAIN_BRACKET_TAGS.has(match[1]);
  });

  return filtered.length > 0 ? filtered : lines;
}

/**
 * 依規則從單字與解釋行擷取 App 詞性陣列。
 * 詞性對應：n.→n.；v./vt./vi.→v.；a./adj.→adj.；ad./adv.→adv.；prep.→pre.；conj.→con.；含空白的詞→片語。對不到的留空。
 * @param {string} word
 * @param {string[]} lines
 * @returns {string[]}
 */
export function extractMappedPos(word, lines) {
  const cleanedWord = String(word ?? '').trim().replace(/\s+/g, ' ');
  if (/\s/.test(cleanedWord)) {
    return ['片語'];
  }

  const out = [];
  const seen = new Set();
  const addPos = (mapped) => {
    if (mapped && !seen.has(mapped)) {
      seen.add(mapped);
      out.push(mapped);
    }
  };

  for (const line of lines) {
    // 匹配行首的詞性標記（如 "n. "、"vt. "、"vt.&vi. "、"a. "、"prep. "）
    const prefixMatch = line.match(/^([a-zA-Z.&/]+)\s+/);
    if (!prefixMatch || !prefixMatch[1].includes('.')) continue;

    const tokenMatches = prefixMatch[1].toLowerCase().match(/[a-z]+(?=\.)/g);
    if (!tokenMatches) continue;

    for (const token of tokenMatches) {
      if (Object.prototype.hasOwnProperty.call(POS_MAP, token)) {
        addPos(POS_MAP[token]);
      }
    }
  }

  return out;
}

/**
 * 串流解析標準 RFC 4180 CSV（支援引號內逗號與雙引號跳脫），逐列呼叫 onRow。
 * @param {string} filePath
 * @param {(row: Record<string, string>) => void} onRow
 */
function streamCsvRows(filePath, onRow) {
  const content = fs.readFileSync(filePath, 'utf8');
  let headers = null;
  let field = '';
  let row = [];
  let inQuotes = false;

  const commitRow = () => {
    row.push(field);
    field = '';
    if (row.length === 1 && row[0] === '') {
      row = [];
      return;
    }
    if (!headers) {
      headers = row.map((h) => h.replace(/^\uFEFF/, '').trim());
    } else {
      const obj = {};
      for (let i = 0; i < headers.length; i += 1) {
        obj[headers[i]] = row[i] ?? '';
      }
      onRow(obj);
    }
    row = [];
  };

  for (let i = 0; i < content.length; i += 1) {
    const ch = content[i];
    if (inQuotes) {
      if (ch === '"') {
        if (content[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (content[i + 1] === '\n') {
        i += 1;
      }
      commitRow();
    } else if (ch === '\n') {
      commitRow();
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    commitRow();
  }
}

function loadOpenCcConverter() {
  const require = createRequire(import.meta.url);
  let OpenCC;
  try {
    OpenCC = require('opencc-js');
  } catch (err) {
    throw new Error(
      '找不到建置工具 opencc-js。請先於暫存目錄安裝後透過 NODE_PATH 執行，例如：\n'
      + '  npm --prefix /tmp/ecdict-build install --no-save opencc-js\n'
      + '  NODE_PATH=/tmp/ecdict-build/node_modules node tools/build_dict.mjs /tmp/ecdict-build/ecdict.csv',
    );
  }
  return OpenCC.Converter({ from: 'cn', to: 'twp' });
}

export function buildDictionary(csvPath, outDir) {
  if (!fs.existsSync(csvPath)) {
    throw new Error(`找不到 CSV 檔：${csvPath}`);
  }

  const convertToTw = loadOpenCcConverter();
  const shards = new Map();
  let totalRows = 0;
  let includedCount = 0;

  streamCsvRows(csvPath, (row) => {
    totalRows += 1;
    if (!shouldIncludeRow(row)) return;

    const key = normalizeDictKey(row.word);
    if (!key) return;

    const lines = cleanTranslationLines(row.translation);
    if (lines.length === 0) return;

    const pos = extractMappedPos(row.word, lines);
    const traditionalMeaning = convertToTw(lines.join('\n')).trim();
    if (!traditionalMeaning) return;

    const shardKey = getDictShardKey(key);
    if (!shards.has(shardKey)) {
      shards.set(shardKey, {});
    }
    const bucket = shards.get(shardKey);
    if (!Object.prototype.hasOwnProperty.call(bucket, key)) {
      // 精簡格式：[詞性逗號字串, 臺灣繁體中文解釋]
      bucket[key] = [pos.join(','), traditionalMeaning];
      includedCount += 1;
    }
  });

  fs.mkdirSync(outDir, { recursive: true });

  // 清除舊的分檔 JSON（保留 LICENSE-ECDICT.txt 等非 JSON 檔）
  for (const name of fs.readdirSync(outDir)) {
    if (name.endsWith('.json')) {
      fs.unlinkSync(path.join(outDir, name));
    }
  }

  let maxGzipBytes = 0;
  let maxGzipFile = '';
  let totalRawBytes = 0;
  let totalGzipBytes = 0;

  const sortedShardKeys = [...shards.keys()].sort();
  for (const shardKey of sortedShardKeys) {
    const bucket = shards.get(shardKey);
    const sortedBucket = {};
    for (const k of Object.keys(bucket).sort()) {
      sortedBucket[k] = bucket[k];
    }
    const jsonText = JSON.stringify(sortedBucket);
    const outFile = path.join(outDir, `${shardKey}.json`);
    fs.writeFileSync(outFile, jsonText, 'utf8');

    const rawBytes = Buffer.byteLength(jsonText, 'utf8');
    const gzipBytes = zlib.gzipSync(jsonText, { level: 9 }).length;
    totalRawBytes += rawBytes;
    totalGzipBytes += gzipBytes;
    if (gzipBytes > maxGzipBytes) {
      maxGzipBytes = gzipBytes;
      maxGzipFile = `${shardKey}.json`;
    }
  }

  return {
    totalRows,
    includedCount,
    shardCount: sortedShardKeys.length,
    totalRawBytes,
    totalGzipBytes,
    maxGzipFile,
    maxGzipBytes,
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  let csvPath = '';
  let outDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dict');

  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--out' && args[i + 1]) {
      outDir = path.resolve(args[i + 1]);
      i += 1;
    } else if (!csvPath) {
      csvPath = args[i];
    }
  }

  if (!csvPath) {
    console.error('用法：NODE_PATH=/path/to/node_modules node tools/build_dict.mjs <ecdict.csv> [--out dict]');
    process.exit(1);
  }

  const stats = buildDictionary(csvPath, outDir);
  console.log(`ECDICT commit: ${ECDICT_COMMIT}`);
  console.log(`讀取列數：${stats.totalRows}`);
  console.log(`收錄詞數：${stats.includedCount}`);
  console.log(`分檔數量：${stats.shardCount}`);
  console.log(`總大小（未壓縮）：${(stats.totalRawBytes / 1024 / 1024).toFixed(2)} MB`);
  console.log(`總大小（gzip）：${(stats.totalGzipBytes / 1024 / 1024).toFixed(2)} MB`);
  console.log(`最大單檔（gzip）：${stats.maxGzipFile} = ${(stats.maxGzipBytes / 1024).toFixed(2)} KB`);
}
