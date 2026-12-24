/**
 * 卡片問題回報模組（T-014）
 *
 * - 切段與合併（#4、#12）：支援中英混合、括號、emoji、連續空白、CRLF，保證 text === rawLine.slice(start, end)
 * - 本機佇列與依序補送（#13、#14）：Contents API PUT 新增檔案（不帶 sha），422 視為成功、409 重試一次
 * - 已回報清單（#18～#20）：只讀 reports/open/ 檔名清單，不讀內容；404 視為全部處理完，10 分鐘保護視窗
 * - 安全（#15、#16）：權杖清除或更換時清除未送出回報與快取，絕不送到別的帳號，不寫入 console 或網址
 */

import { DATA_OWNER, DATA_REPO, utf8ToBase64 } from './github.js';
import { isExampleSeparatorLine } from './word-lookup.js';

export const REPORT_KINDS = Object.freeze([
  Object.freeze({ id: 'meaning-wrong', label: '意思不對' }),
  Object.freeze({ id: 'not-split', label: '意思沒有分開' }),
  Object.freeze({ id: 'example-bad', label: '例句不自然' }),
  Object.freeze({ id: 'translation-wrong', label: '翻譯或文法不對' }),
  Object.freeze({ id: 'picture-bad', label: '圖不合適' }),
  Object.freeze({ id: 'audio-bad', label: '發音不對' }),
  Object.freeze({ id: 'other', label: '其他' }),
]);

export const REPORT_KIND_IDS = new Set(REPORT_KINDS.map((k) => k.id));
export const REPORT_MAX_COMMENT_LENGTH = 500;
export const REPORT_COMMIT_MESSAGE = 'chore(report): add card report';
export const REPORT_RECENT_WINDOW_MS = 10 * 60 * 1000;
export const DEFAULT_REPORT_TIMEOUT_MS = 15000;

export const PENDING_REPORTS_KEY = 'vocab_app_v1_pending_reports';
export const REPORT_STATUS_KEY = 'vocab_app_v1_report_status';

const API_BASE = `https://api.github.com/repos/${DATA_OWNER}/${DATA_REPO}`;
const REPORT_FILENAME_RE = /^(.+)_\d{8}T\d{6}Z_[a-z0-9]{6}\.json$/;

// 有實際文字／數字／emoji 內容才做成可點按鈕；純標點與空白不做按鈕
const CONTENT_CHAR_RE = /[\p{L}\p{N}\p{Extended_Pictographic}]/u;
const MEANING_DELIM_RE = /[；;，,、。/／（）()＝=]+/g;
const LEADING_OPEN_PUNCT_RE = /^[(\[{「『（【"'“‘«—–-]+/;
const TRAILING_PURE_PUNCT_RE = /[\p{P}\p{S}\s]+$/u;
const LEADING_PURE_PUNCT_RE = /^[\p{P}\p{S}\s]+/u;
const MIXED_TOKEN_RE = /([A-Za-z0-9]+(?:['\u2019-][A-Za-z0-9]+)*)|([\s；;，,、。/／（）()＝=]+)|([^\s；;，,、。/／（）()＝=A-Za-z0-9]+)/g;

function hasSelectableContent(str) {
  return typeof str === 'string' && CONTENT_CHAR_RE.test(str);
}

/**
 * 依換行（支援 CRLF / CR / LF）切分欄位原文，保留空行以維持行號一致。
 * @param {unknown} text
 * @returns {string[]}
 */
export function splitFieldLines(text) {
  if (typeof text !== 'string' || text.length === 0) return [];
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
}

/**
 * 將一段非分隔文字拆成前導空白／純標點 + 核心可點段 + 尾隨空白／純標點。
 * @param {string} rawLine
 * @param {number} baseStart
 * @param {string} chunk
 * @param {Array<object>} out
 * @param {{ stripTrailingPunct?: boolean }} [options]
 */
function pushStrippedTextChunk(rawLine, baseStart, chunk, out, { stripTrailingPunct = true } = {}) {
  if (!chunk) return;
  if (!hasSelectableContent(chunk)) {
    out.push({ type: 'sep', text: chunk, start: baseStart, end: baseStart + chunk.length });
    return;
  }

  let relStart = 0;
  let relEnd = chunk.length;

  // 去掉前導空白與不屬於 emoji 的純標點
  while (relStart < relEnd) {
    const rest = chunk.slice(relStart, relEnd);
    const m = LEADING_PURE_PUNCT_RE.exec(rest);
    if (!m) break;
    // 確保不剝掉 Extended_Pictographic（如 emoji）
    const candidate = m[0];
    if (CONTENT_CHAR_RE.test(candidate)) {
      // 逐 code point 前進到第一個 CONTENT_CHAR_RE
      let safeLen = 0;
      for (const ch of candidate) {
        if (CONTENT_CHAR_RE.test(ch)) break;
        safeLen += ch.length;
      }
      if (safeLen === 0) break;
      relStart += safeLen;
      break;
    }
    relStart += candidate.length;
  }

  if (stripTrailingPunct) {
    while (relEnd > relStart) {
      const rest = chunk.slice(relStart, relEnd);
      const m = TRAILING_PURE_PUNCT_RE.exec(rest);
      if (!m) break;
      const candidate = m[0];
      if (CONTENT_CHAR_RE.test(candidate)) {
        const chars = Array.from(candidate);
        let safeLen = 0;
        for (let i = chars.length - 1; i >= 0; i -= 1) {
          if (CONTENT_CHAR_RE.test(chars[i])) break;
          safeLen += chars[i].length;
        }
        if (safeLen === 0) break;
        relEnd -= safeLen;
        break;
      }
      relEnd -= candidate.length;
    }
  } else {
    // 僅去尾隨空白
    while (relEnd > relStart && /\s/.test(chunk[relEnd - 1])) {
      relEnd -= 1;
    }
  }

  if (relStart > 0) {
    out.push({
      type: 'sep',
      text: rawLine.slice(baseStart, baseStart + relStart),
      start: baseStart,
      end: baseStart + relStart,
    });
  }

  if (relEnd > relStart) {
    const segStart = baseStart + relStart;
    const segEnd = baseStart + relEnd;
    const segText = rawLine.slice(segStart, segEnd);
    out.push({
      type: hasSelectableContent(segText) ? 'seg' : 'sep',
      text: segText,
      start: segStart,
      end: segEnd,
    });
  }

  if (relEnd < chunk.length) {
    out.push({
      type: 'sep',
      text: rawLine.slice(baseStart + relEnd, baseStart + chunk.length),
      start: baseStart + relEnd,
      end: baseStart + chunk.length,
    });
  }
}

/**
 * 解釋欄位單行切段：依 `；;，,、。/／（）()＝=` 切開，純標點與空白不做按鈕。
 * @param {string} rawLine
 */
export function tokenizeMeaningLine(rawLine) {
  const src = String(rawLine ?? '');
  if (!src) return [];
  const tokens = [];
  let lastIndex = 0;
  MEANING_DELIM_RE.lastIndex = 0;
  let match;
  while ((match = MEANING_DELIM_RE.exec(src)) !== null) {
    if (match.index > lastIndex) {
      pushStrippedTextChunk(src, lastIndex, src.slice(lastIndex, match.index), tokens, { stripTrailingPunct: true });
    }
    tokens.push({
      type: 'sep',
      text: match[0],
      start: match.index,
      end: match.index + match[0].length,
    });
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < src.length) {
    pushStrippedTextChunk(src, lastIndex, src.slice(lastIndex), tokens, { stripTrailingPunct: true });
  }
  return tokens;
}

/**
 * 例句單行切段：每個英文字一段，標點跟著前面的字；純斜線分隔線與純標點不做按鈕。
 * @param {string} rawLine
 */
export function tokenizeExampleLineForReport(rawLine) {
  const src = String(rawLine ?? '');
  if (!src) return [];
  if (isExampleSeparatorLine(src)) {
    return [{ type: 'sep', text: src, start: 0, end: src.length }];
  }

  const tokens = [];
  const re = /(\s+)|(\S+)/g;
  let match;
  while ((match = re.exec(src)) !== null) {
    const start = match.index;
    const text = match[0];
    const end = start + text.length;
    if (match[1]) {
      tokens.push({ type: 'sep', text, start, end });
      continue;
    }
    if (!hasSelectableContent(text)) {
      tokens.push({ type: 'sep', text, start, end });
      continue;
    }
    const leadMatch = LEADING_OPEN_PUNCT_RE.exec(text);
    if (leadMatch && leadMatch[0].length < text.length) {
      const leadLen = leadMatch[0].length;
      const remainder = text.slice(leadLen);
      if (hasSelectableContent(remainder)) {
        tokens.push({ type: 'sep', text: text.slice(0, leadLen), start, end: start + leadLen });
        tokens.push({ type: 'seg', text: remainder, start: start + leadLen, end });
        continue;
      }
    }
    tokens.push({ type: 'seg', text, start, end });
  }
  return tokens;
}

/**
 * 易混淆／相似詞、備註說明、延伸說明單行切段：
 * 英文以字、中文依 `；;，,、。/／（）()＝=` 與空白切開，純標點不做按鈕。
 * @param {string} rawLine
 */
export function tokenizeMixedLine(rawLine) {
  const src = String(rawLine ?? '');
  if (!src) return [];
  const tokens = [];
  MIXED_TOKEN_RE.lastIndex = 0;
  let match;
  while ((match = MIXED_TOKEN_RE.exec(src)) !== null) {
    const start = match.index;
    const text = match[0];
    const end = start + text.length;
    if (match[1]) {
      tokens.push({ type: 'seg', text, start, end });
    } else if (match[2]) {
      tokens.push({ type: 'sep', text, start, end });
    } else {
      pushStrippedTextChunk(src, start, text, tokens, { stripTrailingPunct: true });
    }
  }
  return tokens;
}

/**
 * 依 T-014 第 4 點建立回報頁的所有區塊與可選小段（無內容的區塊不顯示）。
 *
 * @param {object} word
 * @param {object} [options]
 * @param {string[]} [options.pictures]
 * @param {boolean} [options.hasUnseenSenses]
 * @param {boolean} [options.hasNoRevealedSenses]
 * @param {(rawLine: string) => ({ zh?: string, chunks?: Array<{en: string, zh: string}>, grammar?: string[] }|null)} [options.getExampleNote]
 * @param {(rawLine: string) => (string|null)} [options.getCachedTranslation]
 * @returns {Array<object>}
 */
export function buildReportSections(word, {
  pictures = [],
  hasUnseenSenses = false,
  hasNoRevealedSenses = false,
  getExampleNote = null,
  getCachedTranslation = null,
} = {}) {
  if (!word || typeof word !== 'object') return [];

  const sections = [];
  let segCounter = 0;

  const nextSegId = (prefix) => {
    segCounter += 1;
    return `${prefix}-${segCounter}`;
  };

  // 1. 單字（word）
  const wordText = typeof word.word === 'string' ? word.word : '';
  if (wordText.trim()) {
    const segId = nextSegId('word');
    sections.push({
      id: 'sec-word',
      field: 'word',
      title: '單字',
      kind: 'text',
      collapsedByDefault: false,
      lines: [
        {
          lineIndex: 0,
          rawLine: wordText,
          tokens: [
            {
              type: 'seg',
              id: segId,
              field: 'word',
              line: 0,
              segOrder: 0,
              start: 0,
              end: wordText.length,
              text: wordText,
            },
          ],
        },
      ],
      segmentIds: [segId],
    });
  }

  // 2. 詞性（pos）
  const posList = Array.isArray(word.pos) ? word.pos.filter((p) => typeof p === 'string' && p.trim()) : [];
  if (posList.length > 0) {
    const segIds = [];
    const items = posList.map((p, idx) => {
      const id = nextSegId('pos');
      segIds.push(id);
      return {
        id,
        field: 'pos',
        line: idx,
        start: 0,
        end: p.length,
        text: p,
        label: p,
      };
    });
    sections.push({
      id: 'sec-pos',
      field: 'pos',
      title: '詞性',
      kind: 'chips',
      collapsedByDefault: false,
      items,
      segmentIds: segIds,
    });
  }

  // 3. 解釋（meaning）
  const meaningLines = splitFieldLines(word.meaning || '');
  if (meaningLines.some((l) => l.trim().length > 0)) {
    const segIds = [];
    const lines = meaningLines.map((rawLine, lineIndex) => {
      let segOrder = 0;
      const tokens = tokenizeMeaningLine(rawLine).map((tok) => {
        if (tok.type !== 'seg') return tok;
        const id = nextSegId('meaning');
        segIds.push(id);
        const order = segOrder;
        segOrder += 1;
        return { ...tok, id, field: 'meaning', line: lineIndex, segOrder: order };
      });
      return { lineIndex, rawLine, tokens };
    });
    if (segIds.length > 0) {
      const collapseMeaning = Boolean(hasNoRevealedSenses || hasUnseenSenses);
      sections.push({
        id: 'sec-meaning',
        field: 'meaning',
        title: '解釋',
        kind: 'text',
        collapsedByDefault: collapseMeaning,
        collapseHint: hasNoRevealedSenses
          ? '先收合避免破題'
          : (hasUnseenSenses ? '還有未看過的意思，先收合避免破題' : ''),
        lines,
        segmentIds: segIds,
      });
    }
  }

  // 4. 例句（每行一區，純斜線分隔線不可點也不算發音句）
  const exampleRawLines = splitFieldLines(word.example || '');
  const validExampleEntries = [];
  exampleRawLines.forEach((rawLine, lineIndex) => {
    if (!rawLine.trim()) return;
    if (isExampleSeparatorLine(rawLine)) {
      return;
    }
    const segIds = [];
    let segOrder = 0;
    const tokens = tokenizeExampleLineForReport(rawLine).map((tok) => {
      if (tok.type !== 'seg') return tok;
      const id = nextSegId('example');
      segIds.push(id);
      const order = segOrder;
      segOrder += 1;
      return { ...tok, id, field: 'example', line: lineIndex, segOrder: order };
    });
    if (segIds.length > 0) {
      validExampleEntries.push({ lineIndex, rawLine, tokens, segIds });
    }
  });

  validExampleEntries.forEach((entry, displayIdx) => {
    sections.push({
      id: `sec-example-${entry.lineIndex}`,
      field: 'example',
      title: validExampleEntries.length > 1 ? `例句 ${displayIdx + 1}` : '例句',
      kind: 'text',
      lang: 'en',
      collapsedByDefault: false,
      lines: [
        {
          lineIndex: entry.lineIndex,
          rawLine: entry.rawLine,
          tokens: entry.tokens,
        },
      ],
      segmentIds: entry.segIds,
    });
  });

  // 5. 記憶小圖（picture）
  const validPics = Array.isArray(pictures) ? pictures.filter((p) => typeof p === 'string' && p.trim()) : [];
  if (validPics.length > 0) {
    const segIds = [];
    const items = validPics.map((picName, idx) => {
      const id = nextSegId('pic');
      segIds.push(id);
      return {
        id,
        field: 'picture',
        line: idx,
        text: picName,
        label: `記憶小圖 ${idx + 1}`,
      };
    });
    sections.push({
      id: 'sec-picture',
      field: 'picture',
      title: '記憶小圖',
      kind: 'pictures',
      collapsedByDefault: Boolean(hasNoRevealedSenses),
      collapseHint: hasNoRevealedSenses ? '先收合避免破題' : '',
      items,
      segmentIds: segIds,
    });
  }

  // 6. 發音（audio）：單字（line: -1）+ 每句例句（line: rawLineIndex）
  if (wordText.trim() || validExampleEntries.length > 0) {
    const segIds = [];
    const items = [];
    if (wordText.trim()) {
      const id = nextSegId('audio');
      segIds.push(id);
      items.push({
        id,
        field: 'audio',
        line: -1,
        text: '單字的發音',
        label: '單字的發音',
      });
    }
    validExampleEntries.forEach((entry, displayIdx) => {
      const id = nextSegId('audio');
      segIds.push(id);
      const label = validExampleEntries.length > 1
        ? `例句 ${displayIdx + 1} 的發音`
        : '例句的發音';
      items.push({
        id,
        field: 'audio',
        line: entry.lineIndex,
        text: label,
        label,
      });
    });
    if (items.length > 0) {
      sections.push({
        id: 'sec-audio',
        field: 'audio',
        title: '發音',
        kind: 'chips',
        collapsedByDefault: false,
        items,
        segmentIds: segIds,
      });
    }
  }

  // 7～9. 易混淆／相似詞、備註說明、延伸說明
  const extraTextFields = [
    { field: 'similar', title: '易混淆／相似詞' },
    { field: 'note', title: '備註說明' },
    { field: 'detail', title: '延伸說明' },
  ];

  for (const { field, title } of extraTextFields) {
    const rawLines = splitFieldLines(word[field] || '');
    if (!rawLines.some((l) => l.trim().length > 0)) continue;
    const segIds = [];
    const lines = rawLines.map((rawLine, lineIndex) => {
      let segOrder = 0;
      const tokens = tokenizeMixedLine(rawLine).map((tok) => {
        if (tok.type !== 'seg') return tok;
        const id = nextSegId(field);
        segIds.push(id);
        const order = segOrder;
        segOrder += 1;
        return { ...tok, id, field, line: lineIndex, segOrder: order };
      });
      return { lineIndex, rawLine, tokens };
    });
    if (segIds.length > 0) {
      sections.push({
        id: `sec-${field}`,
        field,
        title,
        kind: 'text',
        collapsedByDefault: Boolean(hasNoRevealedSenses),
        collapseHint: hasNoRevealedSenses ? '先收合避免破題' : '',
        lines,
        segmentIds: segIds,
      });
    }
  }

  // 10. 翻譯、拆句子與文法（預設收合，無內容不顯示）
  const noteItems = [];
  const noteSegIds = [];
  validExampleEntries.forEach((entry, displayIdx) => {
    const note = typeof getExampleNote === 'function' ? getExampleNote(entry.rawLine) : null;
    const cachedTrans = typeof getCachedTranslation === 'function' ? getCachedTranslation(entry.rawLine) : null;
    const zh = (note && typeof note.zh === 'string' && note.zh.trim())
      ? note.zh.trim()
      : (typeof cachedTrans === 'string' && cachedTrans.trim() ? cachedTrans.trim() : '');
    const prefix = validExampleEntries.length > 1 ? `例句 ${displayIdx + 1} ` : '';

    if (zh) {
      const id = nextSegId('trans');
      noteSegIds.push(id);
      noteItems.push({
        id,
        field: 'translation',
        line: entry.lineIndex,
        index: 0,
        text: zh,
        badge: `${prefix}翻譯`,
        label: zh,
      });
    }

    if (note && Array.isArray(note.chunks) && note.chunks.length > 0) {
      note.chunks.forEach((chunk, chunkIdx) => {
        const chunkZh = chunk && typeof chunk.zh === 'string' ? chunk.zh.trim() : '';
        if (!chunkZh) return;
        const id = nextSegId('chunk');
        noteSegIds.push(id);
        const chunkEn = chunk && typeof chunk.en === 'string' ? chunk.en.trim() : '';
        noteItems.push({
          id,
          field: 'chunk',
          line: entry.lineIndex,
          index: chunkIdx,
          text: chunkZh,
          badge: `${prefix}拆句 ${chunkIdx + 1}`,
          label: chunkEn ? `${chunkEn} — ${chunkZh}` : chunkZh,
        });
      });
    }

    if (note && Array.isArray(note.grammar) && note.grammar.length > 0) {
      note.grammar.forEach((g, gIdx) => {
        const gText = typeof g === 'string' ? g.trim() : '';
        if (!gText) return;
        const id = nextSegId('grammar');
        noteSegIds.push(id);
        noteItems.push({
          id,
          field: 'grammar',
          line: entry.lineIndex,
          index: gIdx,
          text: gText,
          badge: `${prefix}文法 ${gIdx + 1}`,
          label: gText,
        });
      });
    }
  });

  if (noteItems.length > 0) {
    sections.push({
      id: 'sec-notes',
      field: 'notes',
      title: '翻譯、拆句子與文法',
      kind: 'notes',
      collapsedByDefault: true,
      items: noteItems,
      segmentIds: noteSegIds,
    });
  }

  return sections;
}

/**
 * 依選取的小段 ID 集合組出標準 `marks` 陣列：
 * - 同欄位、同行的相鄰文字小段合併為一筆，中間的標點與空白一起算進去，保證 `text === rawLine.slice(start, end)`。
 * - picture / audio / translation / chunk / grammar 各獨立成筆。
 *
 * @param {Array<object>} sections
 * @param {Set<string>|Array<string>} selectedIds
 * @returns {Array<object>}
 */
export function buildMarksFromSelection(sections, selectedIds) {
  const selected = selectedIds instanceof Set ? selectedIds : new Set(selectedIds || []);
  const marks = [];

  for (const sec of sections || []) {
    if (sec.kind === 'text') {
      for (const lineObj of sec.lines || []) {
        const segTokens = (lineObj.tokens || []).filter((t) => t.type === 'seg');
        let runStart = null;
        let runEnd = null;
        let runField = null;

        const flushRun = () => {
          if (runStart !== null && runEnd !== null) {
            marks.push({
              field: runField,
              line: lineObj.lineIndex,
              start: runStart,
              end: runEnd,
              text: lineObj.rawLine.slice(runStart, runEnd),
            });
          }
          runStart = null;
          runEnd = null;
          runField = null;
        };

        for (const tok of segTokens) {
          if (selected.has(tok.id)) {
            if (runStart === null) {
              runStart = tok.start;
              runField = tok.field;
            }
            runEnd = tok.end;
          } else {
            flushRun();
          }
        }
        flushRun();
      }
    } else if (sec.kind === 'chips' || sec.kind === 'pictures' || sec.kind === 'notes') {
      for (const item of sec.items || []) {
        if (!selected.has(item.id)) continue;
        if (item.field === 'pos') {
          marks.push({
            field: 'pos',
            line: item.line,
            start: item.start,
            end: item.end,
            text: item.text,
          });
        } else if (item.field === 'picture' || item.field === 'audio') {
          marks.push({
            field: item.field,
            line: item.line,
            text: item.text,
          });
        } else {
          marks.push({
            field: item.field,
            line: item.line,
            index: item.index,
            text: item.text,
          });
        }
      }
    }
  }

  return marks;
}

// ---------- 時間格式與回報資料結構（#12） ----------

export function formatUtcFilenameTimestamp(date = new Date()) {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  const hh = String(date.getUTCHours()).padStart(2, '0');
  const mm = String(date.getUTCMinutes()).padStart(2, '0');
  const ss = String(date.getUTCSeconds()).padStart(2, '0');
  return `${y}${m}${d}T${hh}${mm}${ss}Z`;
}

export function formatLocalIsoWithOffset(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const absMin = Math.abs(offsetMin);
  const offH = String(Math.floor(absMin / 60)).padStart(2, '0');
  const offM = String(absMin % 60).padStart(2, '0');
  return `${y}-${m}-${d}T${hh}:${mm}:${ss}${sign}${offH}:${offM}`;
}

export function generateRandomReportSuffix(length = 6) {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(length);
    crypto.getRandomValues(bytes);
    for (let i = 0; i < length; i += 1) {
      out += alphabet[bytes[i] % alphabet.length];
    }
    return out;
  }
  for (let i = 0; i < length; i += 1) {
    out += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return out;
}

export function extractSeenSnapshot(word) {
  return {
    word: typeof word?.word === 'string' ? word.word : '',
    pos: Array.isArray(word?.pos) ? [...word.pos] : [],
    meaning: typeof word?.meaning === 'string' ? word.meaning : '',
    example: typeof word?.example === 'string' ? word.example : '',
    similar: typeof word?.similar === 'string' ? word.similar : '',
    note: typeof word?.note === 'string' ? word.note : '',
    detail: typeof word?.detail === 'string' ? word.detail : '',
    updatedAt: typeof word?.updatedAt === 'string' ? word.updatedAt : '',
  };
}

export function createReportPayload({
  word,
  seen = null,
  kinds = [],
  comment = '',
  marks = [],
  now = new Date(),
  randomSuffix = null,
}) {
  const wordId = String(word?.id || '').trim();
  const suffix = (typeof randomSuffix === 'string' && /^[a-z0-9]{6}$/.test(randomSuffix))
    ? randomSuffix
    : generateRandomReportSuffix(6);
  const ts = formatUtcFilenameTimestamp(now);
  const id = `${wordId}_${ts}_${suffix}`;
  const validKinds = Array.from(new Set(
    (Array.isArray(kinds) ? kinds : []).filter((k) => REPORT_KIND_IDS.has(k)),
  ));
  const cleanComment = String(comment ?? '').slice(0, REPORT_MAX_COMMENT_LENGTH);
  const seenSnapshot = seen ? { ...seen, pos: Array.isArray(seen.pos) ? [...seen.pos] : [] } : extractSeenSnapshot(word);

  return {
    v: 1,
    id,
    createdAt: formatLocalIsoWithOffset(now),
    wordId,
    word: seenSnapshot.word,
    kinds: validKinds,
    comment: cleanComment,
    marks: Array.isArray(marks) ? marks : [],
    seen: seenSnapshot,
  };
}

export function getReportFilePath(reportId) {
  return `reports/open/${reportId}.json`;
}

export function parseWordIdFromReportFilename(filename) {
  if (typeof filename !== 'string') return null;
  const m = REPORT_FILENAME_RE.exec(filename);
  return m ? m[1] : null;
}

// ---------- GitHub Contents API 與本機佇列管理器（#13～#20） ----------

function buildApiHeaders(token, withJsonBody = false) {
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (withJsonBody) {
    headers['Content-Type'] = 'application/json';
  }
  return headers;
}

async function fetchWithTimeout(fetchImpl, url, options, timeoutMs) {
  const effectiveTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : DEFAULT_REPORT_TIMEOUT_MS;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timedOut = false;
  let timer = null;
  let rejectTimeout = null;

  const timeoutPromise = new Promise((_, reject) => {
    rejectTimeout = reject;
  });

  timer = setTimeout(() => {
    timedOut = true;
    try { controller?.abort(); } catch { /* ignore */ }
    const err = new Error('timeout');
    err.name = 'TimeoutError';
    rejectTimeout(err);
  }, effectiveTimeout);

  try {
    const res = await Promise.race([
      fetchImpl(url, controller ? { ...options, signal: controller.signal } : options),
      timeoutPromise,
    ]);
    return { ok: true, res };
  } catch (err) {
    if (timedOut || err?.name === 'TimeoutError') {
      return { ok: false, reason: 'timeout' };
    }
    return { ok: false, reason: 'network_error' };
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

export function createReportsManager({
  fetchImpl = (...args) => globalThis.fetch(...args),
  timeoutMs = DEFAULT_REPORT_TIMEOUT_MS,
  nowFn = () => Date.now(),
  storage = null,
} = {}) {
  const getStorage = () => {
    if (storage) return storage;
    try {
      return typeof localStorage !== 'undefined' ? localStorage : null;
    } catch {
      return null;
    }
  };

  function safeReadJson(key, fallback) {
    try {
      const s = getStorage();
      if (!s) return fallback;
      const raw = s.getItem(key);
      if (!raw) return fallback;
      return JSON.parse(raw);
    } catch {
      return fallback;
    }
  }

  function safeWriteJson(key, val) {
    try {
      const s = getStorage();
      if (!s) return false;
      s.setItem(key, JSON.stringify(val));
      return true;
    } catch {
      return false;
    }
  }

  function loadQueue() {
    const arr = safeReadJson(PENDING_REPORTS_KEY, []);
    if (!Array.isArray(arr)) return [];
    return arr.filter((item) => item && typeof item === 'object' && typeof item.id === 'string' && item.id);
  }

  function saveQueue(queue) {
    return safeWriteJson(PENDING_REPORTS_KEY, Array.isArray(queue) ? queue : []);
  }

  function loadStatus() {
    const raw = safeReadJson(REPORT_STATUS_KEY, null);
    const remoteOpenWordIds = new Set(
      Array.isArray(raw?.remoteOpenWordIds)
        ? raw.remoteOpenWordIds.filter((id) => typeof id === 'string' && id)
        : [],
    );
    const recentSent = {};
    if (raw?.recentSent && typeof raw.recentSent === 'object' && !Array.isArray(raw.recentSent)) {
      for (const [k, v] of Object.entries(raw.recentSent)) {
        if (typeof k === 'string' && k && Number.isFinite(Number(v))) {
          recentSent[k] = Number(v);
        }
      }
    }
    return { remoteOpenWordIds, recentSent };
  }

  function saveStatus(status) {
    return safeWriteJson(REPORT_STATUS_KEY, {
      remoteOpenWordIds: Array.from(status.remoteOpenWordIds),
      recentSent: status.recentSent,
    });
  }

  let epoch = 0;
  let flushPromise = null;
  let pendingQueue = loadQueue();
  let statusState = loadStatus();

  function isOffline() {
    return typeof navigator !== 'undefined' && navigator.onLine === false;
  }

  function syncFromStorage() {
    pendingQueue = loadQueue();
    statusState = loadStatus();
  }

  /**
   * 將回報存入本機佇列（先存再送）。
   */
  function enqueueReport(report) {
    if (!report || !report.id) return false;
    syncFromStorage();
    if (!pendingQueue.some((r) => r.id === report.id)) {
      pendingQueue.push(report);
    }
    const saved = saveQueue(pendingQueue);
    if (saved && report.wordId) {
      statusState.recentSent[report.wordId] = nowFn();
      saveStatus(statusState);
    }
    return saved;
  }

  async function putSingleReport(token, report) {
    const url = `${API_BASE}/contents/${getReportFilePath(report.id)}`;
    const body = JSON.stringify({
      message: REPORT_COMMIT_MESSAGE,
      content: utf8ToBase64(JSON.stringify(report, null, 2)),
    });

    const sendOnce = () => fetchWithTimeout(
      fetchImpl,
      url,
      {
        method: 'PUT',
        headers: buildApiHeaders(token, true),
        body,
      },
      timeoutMs,
    );

    let attempt = await sendOnce();
    if (!attempt.ok) {
      return { ok: false, retryable: true, reason: attempt.reason };
    }
    let status = attempt.res.status;
    if (status === 409) {
      // #13：409 重試一次
      attempt = await sendOnce();
      if (!attempt.ok) {
        return { ok: false, retryable: true, reason: attempt.reason };
      }
      status = attempt.res.status;
    }

    if (status === 200 || status === 201 || status === 422) {
      // #13：422 表示同名檔案已存在（先前其實已送達），視為成功
      return { ok: true, status, alreadyExisted: status === 422 };
    }

    return { ok: false, retryable: true, status };
  }

  /**
   * 依序補送本機佇列中的未送出回報；不拋錯，不影響 words.json 同步。
   */
  async function flushPendingReports(token) {
    if (!token || isOffline()) {
      return { sent: 0, remaining: getPendingReportCount() };
    }
    if (flushPromise) {
      return flushPromise;
    }

    const myEpoch = epoch;
    const p = (async () => {
      let sent = 0;
      try {
        syncFromStorage();
        const snapshot = [...pendingQueue];
        for (const report of snapshot) {
          if (myEpoch !== epoch || isOffline()) break;
          const res = await putSingleReport(token, report);
          if (myEpoch !== epoch) break;
          if (!res.ok) {
            // 離線、逾時、403、500 等都不遺失也不打擾，留待下次同步
            break;
          }
          sent += 1;
          syncFromStorage();
          pendingQueue = pendingQueue.filter((item) => item.id !== report.id);
          saveQueue(pendingQueue);
          if (report.wordId) {
            statusState.recentSent[report.wordId] = nowFn();
            saveStatus(statusState);
          }
        }
      } catch {
        // 永不因回報失敗干擾主同步
      }
      return { sent, remaining: getPendingReportCount() };
    })();

    flushPromise = p;
    p.finally(() => {
      if (flushPromise === p) {
        flushPromise = null;
      }
    });
    return p;
  }

  /**
   * 讀取 reports/open/ 目錄清單（只看檔名，不讀內容），更新已回報標示。
   * 404 視為全部處理完；清單中沒有且送出超過 10 分鐘者移除標示；失敗時維持原狀。
   */
  async function refreshOpenReportsList(token) {
    if (!token || isOffline()) {
      return { ok: false, reason: 'skipped', changed: false };
    }
    const myEpoch = epoch;
    try {
      const attempt = await fetchWithTimeout(
        fetchImpl,
        `${API_BASE}/contents/reports/open`,
        {
          method: 'GET',
          headers: buildApiHeaders(token, false),
          cache: 'no-store',
        },
        timeoutMs,
      );
      if (myEpoch !== epoch) return { ok: false, reason: 'stale', changed: false };
      if (!attempt.ok) return { ok: false, reason: attempt.reason, changed: false };

      const { res } = attempt;
      let nextRemoteIds;
      if (res.status === 404) {
        nextRemoteIds = new Set();
      } else if (res.ok) {
        let data;
        try {
          data = await res.json();
        } catch {
          return { ok: false, reason: 'invalid_json', changed: false };
        }
        if (!Array.isArray(data)) {
          return { ok: false, reason: 'invalid_data', changed: false };
        }
        nextRemoteIds = new Set();
        for (const entry of data) {
          if (entry && typeof entry.name === 'string') {
            const wordId = parseWordIdFromReportFilename(entry.name);
            if (wordId) nextRemoteIds.add(wordId);
          }
        }
      } else {
        // 403、500 等讀取失敗：維持原狀
        return { ok: false, reason: 'http_error', status: res.status, changed: false };
      }

      if (myEpoch !== epoch) return { ok: false, reason: 'stale', changed: false };
      syncFromStorage();
      const prevSignature = JSON.stringify({
        r: Array.from(statusState.remoteOpenWordIds).sort(),
        s: Object.keys(statusState.recentSent).sort(),
      });

      const now = nowFn();
      const nextRecent = {};
      for (const [wId, sentAt] of Object.entries(statusState.recentSent)) {
        if (nextRemoteIds.has(wId) || (now - sentAt) < REPORT_RECENT_WINDOW_MS) {
          nextRecent[wId] = sentAt;
        }
      }

      statusState = {
        remoteOpenWordIds: nextRemoteIds,
        recentSent: nextRecent,
      };
      saveStatus(statusState);

      const nextSignature = JSON.stringify({
        r: Array.from(statusState.remoteOpenWordIds).sort(),
        s: Object.keys(statusState.recentSent).sort(),
      });

      return { ok: true, changed: prevSignature !== nextSignature };
    } catch {
      return { ok: false, reason: 'error', changed: false };
    }
  }

  function hasOpenReport(wordId) {
    if (!wordId) return false;
    syncFromStorage();
    if (pendingQueue.some((r) => r.wordId === wordId)) return true;
    if (statusState.remoteOpenWordIds.has(wordId)) return true;
    const sentAt = statusState.recentSent[wordId];
    if (Number.isFinite(sentAt)) {
      return true;
    }
    return false;
  }

  function getPendingReportCount() {
    syncFromStorage();
    return pendingQueue.length;
  }

  function getPendingReports() {
    syncFromStorage();
    return [...pendingQueue];
  }

  function isFlushing() {
    return Boolean(flushPromise);
  }

  async function waitForIdle() {
    if (flushPromise) {
      try {
        await flushPromise;
      } catch {
        // ignore
      }
    }
  }

  /**
   * 清除或更換權杖時僅清空已回報清單快取並作廢進行中請求，保留未送出的回報佇列待新權杖補送（PR #26 F4）。
   */
  function clearStatusCacheForTokenChange() {
    epoch += 1;
    statusState = { remoteOpenWordIds: new Set(), recentSent: {} };
    try {
      const s = getStorage();
      if (s) {
        s.removeItem(REPORT_STATUS_KEY);
      }
    } catch {
      // ignore
    }
  }

  return {
    enqueueReport,
    flushPendingReports,
    refreshOpenReportsList,
    hasOpenReport,
    getPendingReportCount,
    getPendingReports,
    isFlushing,
    waitForIdle,
    clearStatusCacheForTokenChange,
  };
}
