/**
 * 今日小考（T-018）：選字、出題、判定與計分。
 * 純邏輯，不碰畫面、儲存或網路；傳入的單字物件只讀不改。
 */

import { extractExampleSentenceLines } from './word-lookup.js';

export const QUIZ_ROUND_SIZE = 10;
export const QUIZ_TYPES = Object.freeze(['choice', 'spell', 'cloze']);
const FORGOT_LEVEL = 2;
const MASK = '＿＿';

// ---------- 文字處理 ----------

/** 解釋欄整理成一行；「/」分隔行不顯示 */
export function formatGloss(text) {
  return String(text ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/\s+/g, ' '))
    .filter((line) => line && line !== '/')
    .join('；');
}

const straightQuotes = (text) => String(text ?? '').replace(/’/g, "'");
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 整字比對（不分大小寫），每個單字允許字尾 s、es、d、ed、ing */
function wordPattern(word) {
  const tokens = straightQuotes(word).trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;
  const body = tokens
    .map((t) => `${escapeRegExp(t)}${/[a-z]$/i.test(t) ? '(?:s|es|d|ed|ing)?' : ''}`)
    .join('\\s+');
  return new RegExp(`(?<![A-Za-z0-9])${body}(?![A-Za-z0-9])`, 'gi');
}

/** 回傳該行所有符合位置 [{ start, end }] */
export function findWordMatches(line, word, pattern = wordPattern(word)) {
  if (!pattern) return [];
  return [...straightQuotes(line).matchAll(pattern)]
    .map((m) => ({ start: m.index, end: m.index + m[0].length }));
}

/** 遮字用：一個單字可能出現的規則詞形（寧可多遮） */
function inflections(token) {
  const forms = new Set([token, ...['s', 'es', 'd', 'ed', 'ing'].map((suffix) => token + suffix)]);
  const lower = token.toLowerCase();
  const stem = (n) => token.slice(0, -n);
  // 子音重複：stop → stopped、run → running
  if (/[aeiou][b-df-hj-np-tvz]$/.test(lower)) {
    const doubled = token + token.slice(-1);
    ['ed', 'ing'].forEach((suffix) => forms.add(doubled + suffix));
  }
  if (lower.endsWith('e')) forms.add(`${stem(1)}ing`); // make → making
  if (/[^aeiou]y$/.test(lower)) ['ies', 'ied'].forEach((suffix) => forms.add(stem(1) + suffix));
  if (lower.endsWith('ie')) forms.add(`${stem(2)}ying`); // die → dying
  if (lower.endsWith('fe')) forms.add(`${stem(2)}ves`); // knife → knives
  else if (lower.endsWith('f')) forms.add(`${stem(1)}ves`);
  return [...forms].sort((a, b) => b.length - a.length);
}

function maskPattern(word) {
  const tokens = straightQuotes(word).trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;
  const body = tokens
    .map((t) => (/^[a-z]+$/i.test(t) ? `(?:${inflections(t).join('|')})` : escapeRegExp(t)))
    .join('\\s+');
  return new RegExp(`(?<![A-Za-z0-9])${body}(?![A-Za-z0-9])`, 'gi');
}

/** 含英文字母的括號整段拿掉（裡面常是詞形，例如「（stopped, stopping）」） */
const LATIN_BRACKET = /[（(\[【][^（()）\[\]【】]*[A-Za-z][^（()）\[\]【】]*[）)\]】]/g;

/** 去掉中文裡的空括號、多餘空白與落單的標點 */
function tidy(text) {
  return text
    .replace(/[（(\[【]\s*[）)\]】]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/([（(【]) | (?=[）)】；、，。])/g, '$1')
    .replace(/([；、，])(?:\s*[；、，])+/g, '$1')
    .replace(/^[\s；;、，,:：/]+|[\s；;、，,:：/]+$/g, '');
}

/** 選項用的中文：直接拿掉英文詞形，不留「＿＿」以免標出答案 */
export function optionText(gloss, ...words) {
  return tidy(words.reduce(
    (text, word) => replaceMatches(text, word, ''),
    String(gloss ?? '').replace(LATIN_BRACKET, ''),
  ));
}

/** 題目的中文提示 */
export function hintText(gloss, word) {
  return tidy(maskWord(String(gloss ?? '').replace(LATIN_BRACKET, ''), word));
}

/** 例句裡如果直接寫了正解中文，也要遮掉 */
function maskChinese(text, gloss) {
  const terms = String(gloss ?? '').replace(LATIN_BRACKET, '').match(/\p{Script=Han}+/gu) || [];
  return terms
    .sort((a, b) => b.length - a.length)
    .reduce((out, term) => out.split(term).join(MASK), String(text));
}

/** 第一個含有這個單字的例句行 */
export function findClozeLine(lines, word) {
  for (const line of lines) {
    const matches = findWordMatches(line, word);
    if (matches.length > 0) {
      const { start, end } = matches[0];
      return {
        // 同一行其他位置再出現答案或其他詞形時遮掉
        before: maskWord(line.slice(0, start), word),
        answer: line.slice(start, end),
        after: maskWord(line.slice(end), word),
      };
    }
  }
  return null;
}

function replaceMatches(text, word, replacement) {
  const source = String(text ?? '');
  let out = '';
  let last = 0;
  for (const { start, end } of findWordMatches(source, word, maskPattern(word))) {
    out += source.slice(last, start) + replacement;
    last = end;
  }
  return out + source.slice(last);
}

export function maskWord(text, word) {
  return replaceMatches(text, word, MASK);
}

const normalizeAnswer = (text) => straightQuotes(text).trim().replace(/\s+/g, ' ').toLowerCase();

/** 填空：接受句中的形式或單字原形 */
export function isClozeCorrect(input, question) {
  const given = normalizeAnswer(input);
  return Boolean(given)
    && (given === normalizeAnswer(question.answer) || given === normalizeAnswer(question.word));
}

/** 填空欄位的樣子：露出前 revealed 個字母，空格與符號照原樣 */
export function clozeMask(answer, revealed) {
  let shown = 0;
  return [...answer].map((c) => {
    if (!/[\p{L}\p{N}]/u.test(c)) return c;
    shown += 1;
    return shown <= revealed ? c : '_';
  }).join('');
}

/** 最多可露出的字母數（最後一個字母不露） */
export function maxRevealed(answer) {
  return Math.max(0, [...answer].filter((c) => /[\p{L}\p{N}]/u.test(c)).length - 1);
}

// ---------- 出題 ----------

export function shuffle(items, rng = Math.random) {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** 這個字要考的中文、詞性與例句行：多個意思只用第 1 個 */
export function getQuizMaterial(word, sensesEntry = null) {
  const sense = sensesEntry?.senses?.[0];
  if (sense) {
    return {
      zh: formatGloss(sense.zh),
      pos: sense.pos?.length ? sense.pos : (word.pos || []),
      lines: sense.lines || [],
    };
  }
  return {
    zh: formatGloss(word.meaning),
    pos: word.pos || [],
    lines: extractExampleSentenceLines(word.example || ''),
  };
}

function buildOptions(word, material, words, getSenses, rng) {
  const self = normalizeAnswer(word.word);
  const samePos = [];
  const otherPos = [];
  for (const other of words) {
    if (!other || other.id === word.id) continue;
    const name = normalizeAnswer(other.word);
    if (!name || name === self) continue;
    const sharesPos = (other.pos || []).some((p) => material.pos.includes(p));
    (sharesPos ? samePos : otherPos).push(other);
  }

  const correct = optionText(material.zh, word.word);
  const options = [{ text: correct, correct: true }];
  const seen = new Set([correct]);
  for (const other of [...shuffle(samePos, rng), ...shuffle(otherPos, rng)]) {
    if (options.length >= 4) break;
    if (findWordMatches(word.similar || '', other.word).length > 0) continue;
    const gloss = getQuizMaterial(other, getSenses(other)).zh;
    const text = optionText(gloss, other.word, word.word);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    options.push({ text, correct: false });
  }
  return shuffle(options, rng);
}

function scrambleLetters(word, rng) {
  const letters = [...word];
  if (new Set(letters).size < 2) return null;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const mixed = shuffle(letters, rng);
    if (mixed.join('') !== word) return mixed;
  }
  return [...letters.slice(1), letters[0]];
}

/**
 * typeIndex 依 選擇 → 拼字 → 填空 輪流；不適用就換下一種，選擇題一定適用。
 */
export function buildQuestion(word, typeIndex, { words, getSenses = () => null, rng = Math.random }) {
  const material = getQuizMaterial(word, getSenses(word));
  const cloze = findClozeLine(material.lines, word.word);
  const base = {
    id: word.id,
    word: word.word,
    pos: material.pos,
    zh: material.zh,
    zhHint: hintText(material.zh, word.word),
  };

  for (let offset = 0; offset < QUIZ_TYPES.length; offset += 1) {
    const type = QUIZ_TYPES[(typeIndex + offset) % QUIZ_TYPES.length];
    if (type === 'spell' && /^[A-Za-z]{3,12}$/.test(word.word)) {
      const tiles = scrambleLetters(word.word, rng);
      if (tiles) return { ...base, type, tiles };
    }
    if (type === 'cloze' && cloze) return { ...base, type, ...cloze };
    if (type === 'choice') break;
  }
  return {
    ...base,
    type: 'choice',
    sentence: cloze && {
      before: maskChinese(cloze.before, material.zh),
      answer: cloze.answer,
      after: maskChinese(cloze.after, material.zh),
    },
    options: buildOptions(word, material, words, getSenses, rng),
  };
}

// ---------- 一次小考（只放記憶體） ----------

/** 拿掉英文詞後還有中文解釋可以當選項，才能出題 */
function isQuizable(word, sensesEntry) {
  return Boolean(optionText(getQuizMaterial(word, sensesEntry).zh, word.word));
}

/** 今天複習過、而且有解釋可以考的字 */
export function getQuizCandidates(words, todayStr, getSenses = () => null) {
  return (Array.isArray(words) ? words : []).filter((w) => w
    && w.lastReviewed === todayStr
    && String(w.word || '').trim()
    && isQuizable(w, getSenses(w)));
}

/** 今天忘了的（等級 2）優先，其次等級低的 */
export function sortQuizWords(words) {
  const level = (w) => Number(w.level) || FORGOT_LEVEL;
  return [...words].sort((a, b) => (level(a) === FORGOT_LEVEL ? 0 : 1) - (level(b) === FORGOT_LEVEL ? 0 : 1)
    || level(a) - level(b)
    || String(a.word).localeCompare(String(b.word)));
}

export function computeStars(firstCorrect, total) {
  if (total > 0 && firstCorrect === total) return 3;
  return total > 0 && firstCorrect / total >= 0.6 ? 2 : 1;
}

export function createQuizSession({ getWords, todayStr, getSenses = () => null, rng = Math.random }) {
  const asked = new Set();
  let round = null;

  const candidates = () => getQuizCandidates(getWords(), todayStr, getSenses);

  function startRound() {
    let pool = candidates().filter((w) => !asked.has(w.id));
    if (pool.length === 0) {
      asked.clear();
      pool = candidates();
    }
    const batch = sortQuizWords(pool).slice(0, QUIZ_ROUND_SIZE);
    batch.forEach((w) => asked.add(w.id));
    round = {
      ids: batch.map((w) => w.id),
      queue: batch.map((w, i) => ({ id: w.id, typeIndex: i, retry: false, result: null })),
      pos: 0,
      question: null,
      answered: false,
      firstCorrect: 0,
      firstTotal: 0,
      combo: 0,
      bestCombo: 0,
      bloomed: new Set(),
    };
  }

  /** 目前的題目；本輪結束回傳 null */
  function current() {
    if (!round) return null;
    if (round.question) return round.question;
    while (round.pos < round.queue.length) {
      const item = round.queue[round.pos];
      const words = getWords();
      const word = words.find((w) => w.id === item.id);
      // 遠端刪掉（或清空解釋）的字略過
      if (word && isQuizable(word, getSenses(word))) {
        round.question = {
          ...buildQuestion(word, item.typeIndex, { words, getSenses, rng }),
          retry: item.retry,
        };
        return round.question;
      }
      round.queue.splice(round.pos, 1);
      if (!item.retry) round.ids = round.ids.filter((id) => id !== item.id);
    }
    return null;
  }

  /** 判定目前這題；已經判定過回傳 null（連點不重複計分） */
  function answer(correct) {
    if (!round?.question || round.answered) return null;
    round.answered = true;
    const item = round.queue[round.pos];
    item.result = Boolean(correct);
    const comboBefore = round.combo;
    if (!item.retry) {
      round.firstTotal += 1;
      if (correct) round.firstCorrect += 1;
    }
    let willRetry = false;
    if (correct) {
      round.combo += 1;
      round.bestCombo = Math.max(round.bestCombo, round.combo);
      round.bloomed.add(item.id);
    } else {
      round.combo = 0;
      if (!item.retry) {
        round.queue.push({ ...item, retry: true, result: null });
        willRetry = true;
      }
    }
    return { correct: Boolean(correct), comboBefore, combo: round.combo, willRetry };
  }

  function advance() {
    if (!round?.answered) return;
    round.pos += 1;
    round.question = null;
    round.answered = false;
  }

  function status() {
    const words = getWords();
    return {
      pos: round.pos,
      results: round.queue.map((q) => q.result),
      combo: round.combo,
      pots: round.ids.map((id) => ({
        id,
        word: words.find((w) => w.id === id)?.word || '',
        bloomed: round.bloomed.has(id),
      })),
    };
  }

  function summary() {
    return {
      total: round.firstTotal,
      firstCorrect: round.firstCorrect,
      bestCombo: round.bestCombo,
      stars: computeStars(round.firstCorrect, round.firstTotal),
      remaining: candidates().filter((w) => !asked.has(w.id)).length,
    };
  }

  return { startRound, current, answer, advance, status, summary, candidates };
}
