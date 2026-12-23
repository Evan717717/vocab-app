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
 * - opencc-js（cn -> twp，指定一般詞彙改用 cn -> tw 避免轉成電腦用語）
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

// 一般詞義改用 cn -> tw，避免 twp 轉成電腦術語（PR #8 審查規則）
export const CN_TO_TW_WORDS = Object.freeze([
  '支持', '循环', '连接', '高级', '保存', '消息', '添加', '联系', '声明', '局部',
  '设备', '打开', '项目', '社区', '刷新', '扩展', '发布', '对象', '进程', '呼出',
]);

// 「文件」僅下列單字維持 twp 轉「檔案」，其餘保留「文件」
export const FILE_ARCHIVE_WORDS = Object.freeze(new Set([
  'file', 'filename', 'filer', 'folder', 'archive',
]));

// 「程序」僅開頭為 procedur / proceeding / process 或此集合內單字保留「程序」，其餘維持「程式」
export const PROCEDURE_EXACT_WORDS = Object.freeze(new Set([
  'caveat', 'ground rule',
]));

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
 * 計算單字對應的字典分檔名稱（開頭兩個英文字母，不足兩字母歸入 "other"，避免底線開頭被 GitHub Pages Jekyll 略過）。
 * 與 js/autofill.js 保持一致。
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
 * 判斷「程序」在該單字中是否應保留「程序」（否則維持 twp「程式」）。
 * @param {string} normalizedWord
 * @returns {boolean}
 */
export function shouldKeepProcedureTerm(normalizedWord) {
  const key = normalizeDictKey(normalizedWord);
  return (
    key.startsWith('procedur')
    || key.startsWith('proceeding')
    || key.startsWith('process')
    || PROCEDURE_EXACT_WORDS.has(key)
  );
}

/**
 * 判斷「文件」在該單字中是否維持 twp「檔案」（否則保留「文件」）。
 * @param {string} normalizedWord
 * @returns {boolean}
 */
export function shouldConvertDocumentToArchive(normalizedWord) {
  return FILE_ARCHIVE_WORDS.has(normalizeDictKey(normalizedWord));
}

/**
 * 去除單一解釋行內重複的詞義，保留原本詞性前綴與分隔符，不切斷括號內逗號。
 * @param {string} line
 * @returns {string}
 */
export function dedupeLineTerms(line) {
  const raw = String(line ?? '').trim();
  if (!raw) return '';

  let prefix = '';
  let body = raw;
  const prefixMatch = body.match(/^((?:\[[^\]]+\]\s+|[a-zA-Z.&/]+\.\s+)+)/);
  if (prefixMatch) {
    prefix = prefixMatch[1];
    body = body.slice(prefix.length);
  }

  // 在括號外依常見分隔符（, / ， / ; / ； / 、）分段，保留原分隔符
  const parts = [];
  const delims = [];
  let depth = 0;
  let start = 0;

  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === '(' || ch === '（' || ch === '[' || ch === '【') {
      depth += 1;
    } else if ((ch === ')' || ch === '）' || ch === ']' || ch === '】') && depth > 0) {
      depth -= 1;
    } else if (depth === 0 && (ch === ',' || ch === '，' || ch === ';' || ch === '；' || ch === '、')) {
      let end = i + 1;
      while (end < body.length && body[end] === ' ') {
        end += 1;
      }
      parts.push(body.slice(start, i));
      delims.push(body.slice(i, end));
      start = end;
      i = end - 1;
    }
  }
  parts.push(body.slice(start));

  if (parts.length <= 1) {
    return raw;
  }

  const seen = new Set();
  let result = '';
  let keptCount = 0;
  for (let i = 0; i < parts.length; i += 1) {
    const term = parts[i].trim();
    if (!term) continue;
    if (seen.has(term)) continue;
    seen.add(term);
    if (keptCount > 0) {
      result += delims[i - 1] || ', ';
    }
    result += term;
    keptCount += 1;
  }

  return (prefix + result).trim();
}

/**
 * 依規則將 ECDICT 簡體解釋轉為臺灣繁體並去除同列重複詞。
 * @param {string[]} lines
 * @param {string} normalizedWord
 * @param {{ convertTw: (s: string) => string, convertTwp: (s: string) => string }} converters
 * @returns {string}
 */
export function convertTranslationLines(lines, normalizedWord, converters) {
  const { convertTw, convertTwp } = converters;
  const keepProcedure = shouldKeepProcedureTerm(normalizedWord);
  const useArchive = shouldConvertDocumentToArchive(normalizedWord);

  const replacements = [];
  const makePlaceholder = (targetText) => {
    const token = String.fromCharCode(0xE000 + replacements.length);
    replacements.push([token, targetText]);
    return token;
  };

  let text = lines.join('\n');

  // 1. 「编程序」轉成「寫程式」（須早於「程序」與 twp 轉換）
  if (text.includes('编程序')) {
    const ph = makePlaceholder('寫程式');
    text = text.replaceAll('编程序', ph);
  }

  // 2. 「程序」：僅特定單字保留「程序」，其餘留給 twp 轉成「程式」
  if (keepProcedure && text.includes('程序')) {
    const ph = makePlaceholder('程序');
    text = text.replaceAll('程序', ph);
  }

  // 3. 「文件」：除 file/filename/filer/folder/archive 外，保留「文件」
  if (!useArchive && text.includes('文件')) {
    const ph = makePlaceholder('文件');
    text = text.replaceAll('文件', ph);
  }

  // 4. 20 個一般詞改用 cn -> tw
  for (const word of CN_TO_TW_WORDS) {
    if (text.includes(word)) {
      const ph = makePlaceholder(convertTw(word));
      text = text.replaceAll(word, ph);
    }
  }

  // 5. 其餘交由 cn -> twp 轉換，再還原保護詞
  let converted = convertTwp(text);
  for (const [token, targetText] of replacements) {
    converted = converted.replaceAll(token, targetText);
  }
  converted = converted.replaceAll('檔案檔案', '檔案');

  // 6. 同一行內重複的詞只留一個
  return converted
    .split('\n')
    .map((line) => dedupeLineTerms(line))
    .filter(Boolean)
    .join('\n')
    .trim();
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
 * 清理一般片語的中文解釋行：只保留非專業領域、非 [网络] 的一般解釋行；若全被過濾則回傳空陣列。
 * @param {string} rawTranslation
 * @returns {string[]}
 */
export function cleanGeneralPhraseLines(rawTranslation) {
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

  return lines.filter((line) => {
    const match = line.match(/^(\[[^\]]+\])/);
    if (!match) return true;
    return NON_DOMAIN_BRACKET_TAGS.has(match[1]);
  });
}

const INFLECTION_CODES = new Set(['p', 'd', 'i', '3', 'r', 't', 's']);
const CLEAN_ENGLISH_TOKEN_RE = /^[a-z]+(?:['-][a-z]+)*$/;

/**
 * 判斷是否為 2～5 個乾淨英文單字組成的一般片語（不含標點，可含內部 ' 或 -）。
 * @param {string} normalizedKey
 * @returns {boolean}
 */
export function isEligiblePhraseKey(normalizedKey) {
  if (!normalizedKey || !/\s/.test(normalizedKey)) return false;
  const words = normalizedKey.split(' ');
  if (words.length < 2 || words.length > 5) return false;
  return words.every((tok) => CLEAN_ENGLISH_TOKEN_RE.test(tok));
}

/**
 * 解析 ECDICT exchange 欄，回傳 [變化形, 原形] 配對陣列。
 * @param {string} normalizedWord
 * @param {string} rawExchange
 * @returns {Array<[string, string]>}
 */
export function parseExchangePairs(normalizedWord, rawExchange) {
  const out = [];
  if (!normalizedWord || /\s/.test(normalizedWord) || !rawExchange) return out;
  const parts = String(rawExchange).split('/');
  for (const part of parts) {
    const idx = part.indexOf(':');
    if (idx <= 0) continue;
    const code = part.slice(0, idx).trim();
    const val = normalizeDictKey(part.slice(idx + 1));
    if (!val || /\s/.test(val) || val === normalizedWord) continue;
    if (!CLEAN_ENGLISH_TOKEN_RE.test(val)) continue;
    if (code === '0') {
      // normalizedWord 是 val 的變化形
      out.push([normalizedWord, val]);
    } else if (INFLECTION_CODES.has(code)) {
      // val 是 normalizedWord 的變化形
      out.push([val, normalizedWord]);
    }
  }
  return out;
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

function loadOpenCcConverters() {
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
  return {
    convertTw: OpenCC.Converter({ from: 'cn', to: 'tw' }),
    convertTwp: OpenCC.Converter({ from: 'cn', to: 'twp' }),
  };
}

function writeShardDirectory(targetDir, shardMap) {
  fs.mkdirSync(targetDir, { recursive: true });
  for (const name of fs.readdirSync(targetDir)) {
    if (name.endsWith('.json')) {
      fs.unlinkSync(path.join(targetDir, name));
    }
  }

  let maxRawBytes = 0;
  let maxRawFile = '';
  let maxGzipBytes = 0;
  let maxGzipFile = '';
  let totalRawBytes = 0;
  let totalGzipBytes = 0;

  const sortedShardKeys = [...shardMap.keys()].sort();
  for (const shardKey of sortedShardKeys) {
    const bucket = shardMap.get(shardKey);
    const sortedBucket = {};
    for (const k of Object.keys(bucket).sort()) {
      sortedBucket[k] = bucket[k];
    }
    const jsonText = JSON.stringify(sortedBucket);
    const outFile = path.join(targetDir, `${shardKey}.json`);
    fs.writeFileSync(outFile, jsonText, 'utf8');

    const rawBytes = Buffer.byteLength(jsonText, 'utf8');
    const gzipBytes = zlib.gzipSync(jsonText, { level: 9 }).length;
    totalRawBytes += rawBytes;
    totalGzipBytes += gzipBytes;
    if (rawBytes > maxRawBytes) {
      maxRawBytes = rawBytes;
      maxRawFile = `${shardKey}.json`;
    }
    if (gzipBytes > maxGzipBytes) {
      maxGzipBytes = gzipBytes;
      maxGzipFile = `${shardKey}.json`;
    }
  }

  return {
    shardCount: sortedShardKeys.length,
    totalRawBytes,
    totalGzipBytes,
    maxRawFile,
    maxRawBytes,
    maxGzipFile,
    maxGzipBytes,
  };
}

export function buildDictionary(csvPath, outDir) {
  if (!fs.existsSync(csvPath)) {
    throw new Error(`找不到 CSV 檔：${csvPath}`);
  }

  const converters = loadOpenCcConverters();
  const shards = new Map();
  const coreWordSet = new Set();
  const rawInflections = new Map(); // form -> Set<lemma>
  const phraseShards = new Map();
  let totalRows = 0;
  let includedCount = 0;
  let phraseCount = 0;

  streamCsvRows(csvPath, (row) => {
    totalRows += 1;
    const key = normalizeDictKey(row.word);
    if (!key) return;

    // 1. 收集所有單字的變化形對照（來自 exchange 欄）
    if (row.exchange && !/\s/.test(key)) {
      const pairs = parseExchangePairs(key, row.exchange);
      for (const [form, lemma] of pairs) {
        if (!rawInflections.has(form)) {
          rawInflections.set(form, new Set());
        }
        rawInflections.get(form).add(lemma);
      }
    }

    // 2. 核心字典（沿用 T-004 篩選規則）
    if (shouldIncludeRow(row)) {
      const lines = cleanTranslationLines(row.translation);
      if (lines.length > 0) {
        const pos = extractMappedPos(row.word, lines);
        const traditionalMeaning = convertTranslationLines(lines, key, converters);
        if (traditionalMeaning) {
          const shardKey = getDictShardKey(key);
          if (!shards.has(shardKey)) {
            shards.set(shardKey, {});
          }
          const bucket = shards.get(shardKey);
          if (!Object.prototype.hasOwnProperty.call(bucket, key)) {
            // 精簡格式：[詞性逗號字串, 臺灣繁體中文解釋]
            bucket[key] = [pos.join(','), traditionalMeaning];
            coreWordSet.add(key);
            includedCount += 1;
          }
        }
      }
    }

    // 3. 一般片語（2～5 字，去掉只有專業領域或網路來源解釋的，沿用繁體轉換與例外詞）
    if (isEligiblePhraseKey(key) && row.translation && row.translation.trim()) {
      const generalLines = cleanGeneralPhraseLines(row.translation);
      if (generalLines.length > 0) {
        const traditionalMeaning = convertTranslationLines(generalLines, key, converters);
        if (traditionalMeaning) {
          const pShardKey = getDictShardKey(key);
          if (!phraseShards.has(pShardKey)) {
            phraseShards.set(pShardKey, {});
          }
          const pBucket = phraseShards.get(pShardKey);
          if (!Object.prototype.hasOwnProperty.call(pBucket, key)) {
            pBucket[key] = traditionalMeaning;
            phraseCount += 1;
          }
        }
      }
    }
  });

  // 4. 篩選變化形對照：僅保留原形存在於核心字典的配對
  const inflectionShards = new Map();
  let inflectionCount = 0;
  for (const [form, lemmaSet] of rawInflections.entries()) {
    const validLemmas = [...lemmaSet].filter((lemma) => coreWordSet.has(lemma)).sort();
    if (validLemmas.length === 0) continue;
    const iShardKey = getDictShardKey(form);
    if (!inflectionShards.has(iShardKey)) {
      inflectionShards.set(iShardKey, {});
    }
    const iBucket = inflectionShards.get(iShardKey);
    iBucket[form] = validLemmas.length === 1 ? validLemmas[0] : validLemmas;
    inflectionCount += 1;
  }

  const coreStats = writeShardDirectory(outDir, shards);
  const inflectionStats = writeShardDirectory(path.join(outDir, 'inflections'), inflectionShards);
  const phraseStats = writeShardDirectory(path.join(outDir, 'phrases'), phraseShards);

  return {
    totalRows,
    includedCount,
    shardCount: coreStats.shardCount,
    totalRawBytes: coreStats.totalRawBytes,
    totalGzipBytes: coreStats.totalGzipBytes,
    maxRawFile: coreStats.maxRawFile,
    maxRawBytes: coreStats.maxRawBytes,
    maxGzipFile: coreStats.maxGzipFile,
    maxGzipBytes: coreStats.maxGzipBytes,
    inflections: {
      count: inflectionCount,
      ...inflectionStats,
    },
    phrases: {
      count: phraseCount,
      ...phraseStats,
    },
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
  console.log(`核心字典：${stats.includedCount} 詞，${stats.shardCount} 檔，未壓縮 ${(stats.totalRawBytes / 1024 / 1024).toFixed(2)} MB，gzip ${(stats.totalGzipBytes / 1024 / 1024).toFixed(2)} MB，最大 gzip ${stats.maxGzipFile} = ${(stats.maxGzipBytes / 1024).toFixed(2)} KB`);
  console.log(`變化形對照：${stats.inflections.count} 筆，${stats.inflections.shardCount} 檔，未壓縮 ${(stats.inflections.totalRawBytes / 1024 / 1024).toFixed(2)} MB，最大單檔 ${stats.inflections.maxRawFile} = ${(stats.inflections.maxRawBytes / 1024).toFixed(2)} KB`);
  console.log(`一般片語：${stats.phrases.count} 筆，${stats.phrases.shardCount} 檔，未壓縮 ${(stats.phrases.totalRawBytes / 1024 / 1024).toFixed(2)} MB，最大單檔 ${stats.phrases.maxRawFile} = ${(stats.phrases.maxRawBytes / 1024).toFixed(2)} KB`);
  const addedRawBytes = stats.inflections.totalRawBytes + stats.phrases.totalRawBytes;
  console.log(`新增總量（未壓縮）：${(addedRawBytes / 1024 / 1024).toFixed(2)} MB`);
}
