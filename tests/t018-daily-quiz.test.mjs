/**
 * T-018：今日小考的選字、出題、判定與計分
 *
 * 只使用自編假資料，不連網。單字物件全部凍結：出題或計分若寫入單字會直接丟錯（AC-05）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {
  buildQuestion,
  clozeMask,
  computeStars,
  createQuizSession,
  findClozeLine,
  getQuizCandidates,
  isClozeCorrect,
  maskWord,
  maxRevealed,
  sortQuizWords,
} from '../js/quiz.js';

const TODAY = '2026-12-24';

function freeze(obj) {
  Object.values(obj).forEach((v) => { if (v && typeof v === 'object') freeze(v); });
  return Object.freeze(obj);
}

function word(id, text, extra = {}) {
  return freeze({
    id,
    word: text,
    pos: ['n.'],
    meaning: `中文${id}`,
    example: `The ${text} is here.`,
    similar: '',
    level: 3,
    lastReviewed: TODAY,
    ...extra,
  });
}

/** 固定順序的亂數，讓測試可重現 */
function seeded(seed = 1) {
  let s = seed;
  return () => {
    s = (s * 16807) % 2147483647;
    return (s - 1) / 2147483646;
  };
}

const many = (n, extra) => Array.from({ length: n }, (_, i) => word(`w${String(i).padStart(2, '0')}`, `zorb${'abcdefghijklmnopqrstuvwxy'[i]}`, extra));

test('AC-01：只考今天複習過、有解釋的字', () => {
  const words = [
    word('a', 'alpha'),
    word('b', 'bravo', { lastReviewed: '2026-12-23' }),
    word('c', 'charlie', { lastReviewed: null }),
    word('d', 'delta', { meaning: ' ' }),
  ];
  assert.deepEqual(getQuizCandidates(words, TODAY).map((w) => w.id), ['a']);
  assert.equal(getQuizCandidates([], TODAY).length, 0);
});

test('AC-01：忘了的（等級 2）優先，其次等級低的', () => {
  const words = [word('a', 'aaa', { level: 9 }), word('b', 'bbb', { level: 2 }), word('c', 'ccc', { level: 3 })];
  assert.deepEqual(sortQuizWords(words).map((w) => w.id), ['b', 'c', 'a']);
});

test('AC-01：25 個字分三輪（10、10、5），考完後「再考一次」從頭開始', () => {
  const words = many(25);
  const session = createQuizSession({ getWords: () => words, todayStr: TODAY, rng: seeded() });
  const rounds = [];
  for (let r = 0; r < 4; r += 1) {
    session.startRound();
    const ids = session.status().pots.map((p) => p.id);
    while (session.current()) {
      session.answer(true);
      session.advance();
    }
    rounds.push({ ids, remaining: session.summary().remaining });
  }
  assert.deepEqual(rounds.map((r) => r.ids.length), [10, 10, 5, 10]);
  assert.deepEqual(rounds.map((r) => r.remaining), [15, 5, 0, 15]);
  assert.equal(new Set(rounds.slice(0, 3).flatMap((r) => r.ids)).size, 25);
});

test('AC-02：三種題型輪流；片語、長字、無例句、例句不含該字時改用下一種', () => {
  const words = many(6);
  const build = (w, i) => buildQuestion(w, i, { words, rng: seeded() }).type;
  const plain = word('p', 'subsidy', { example: 'A subsidy helps.' });
  assert.deepEqual([0, 1, 2].map((i) => build(plain, i)), ['choice', 'spell', 'cloze']);
  // 片語不拼字 → 填空
  const phrase = word('q', 'take off', { example: 'The plane takes off now.' });
  assert.equal(build(phrase, 1), 'cloze');
  // 超過 12 個字母不拼字
  assert.equal(build(word('l', 'extraordinarily', { example: 'Extraordinarily good.' }), 1), 'cloze');
  // 沒有例句：填空輪到時改為選擇
  assert.equal(build(word('n', 'orange', { example: '' }), 2), 'choice');
  // 例句不含該字且是片語：拼字、填空都不適用
  assert.equal(build(word('m', 'give in', { example: 'Never surrender.' }), 1), 'choice');
});

test('AC-02：挖空整字比對、允許字尾，答題前遮掉其他出現的位置', () => {
  assert.equal(findClozeLine(['Scatter the seeds.', 'The cat naps.'], 'cat').before, 'The ');
  assert.equal(findClozeLine(['Scatter.'], 'cat'), null);
  assert.equal(findClozeLine(['He walked home.'], 'walk').answer, 'walked');
  assert.equal(findClozeLine(['Two Boxes.'], 'box').answer, 'Boxes');
  assert.equal(findClozeLine(['A foible, two foibles.'], 'foible').after, ', two ＿＿.');
  assert.equal(maskWord('subsidy 的意思', 'subsidy'), '＿＿ 的意思');
  const q = buildQuestion(word('z', 'quilt', { meaning: 'quilt 被子' }), 0, { words: [], rng: seeded() });
  assert.equal(q.zhHint, '＿＿ 被子');
  assert.ok(q.options.every((o) => !/quilt/i.test(o.text)));
});

test('AC-02：多個意思只考第 1 個意思的中文與例句', () => {
  const w = word('s', 'affection', { meaning: '喜愛；疾病', example: 'An affection of the throat.\n/\nGreat affection.' });
  const getSenses = () => ({ senses: [{ pos: ['n.'], zh: '喜愛', lines: ['Great affection.'] }, { pos: ['n.'], zh: '疾病', lines: [] }] });
  const q = buildQuestion(w, 2, { words: [w], getSenses, rng: seeded() });
  assert.equal(q.type, 'cloze');
  assert.equal(q.zh, '喜愛');
  assert.equal(q.before, 'Great ');
});

test('AC-02：填空露字與判定', () => {
  assert.equal(clozeMask('takes off', 1), 't____ ___');
  assert.equal(maxRevealed('takes off'), 7);
  assert.equal(maxRevealed('a'), 0);
  const q = { answer: 'walked', word: 'walk' };
  assert.ok(isClozeCorrect('  WALKED ', q));
  assert.ok(isClozeCorrect('walk', q));
  assert.ok(!isClozeCorrect('walks', q));
  assert.ok(!isClozeCorrect('   ', q));
});

test('AC-03：干擾選項優先同詞性、不重複、不取相似詞', () => {
  const target = word('t', 'affect', { pos: ['v.'], meaning: '影響', similar: 'affect vs effect' });
  const words = [
    target,
    word('1', 'effect', { pos: ['v.'], meaning: '實現' }),
    word('2', 'alter', { pos: ['v.'], meaning: '改變' }),
    word('3', 'modify', { pos: ['v.'], meaning: '改變' }),
    word('4', 'sway', { pos: ['v.'], meaning: '動搖' }),
    word('5', 'shift', { pos: ['v.'], meaning: '影響' }),
    word('6', 'banana', { pos: ['n.'], meaning: '香蕉' }),
    word('7', 'move', { pos: ['v.'], meaning: '移動' }),
  ];
  for (let seed = 1; seed <= 30; seed += 1) {
    const texts = buildQuestion(target, 0, { words, rng: seeded(seed) }).options.map((o) => o.text);
    assert.equal(texts.length, 4);
    assert.equal(new Set(texts).size, 4);
    assert.ok(!texts.includes('實現'), '相似詞欄列出的字不可當干擾');
    assert.ok(!texts.includes('香蕉'), '同詞性足夠時不取別的詞性');
  }
});

test('AC-03：單字不足時有幾個給幾個', () => {
  const only = word('a', 'solo');
  assert.equal(buildQuestion(only, 0, { words: [only] }).options.length, 1);
});

test('AC-02：拼字打散後不等於原字；全部相同字母不出拼字', () => {
  for (let seed = 1; seed <= 30; seed += 1) {
    const q = buildQuestion(word('a', 'abb', { example: '' }), 1, { words: [], rng: seeded(seed) });
    assert.notEqual(q.tiles.join(''), 'abb');
  }
  assert.equal(buildQuestion(word('z', 'zzz', { example: '' }), 1, { words: [] }).type, 'choice');
});

test('AC-04：答錯最後補考一次、連點不重複計分、連勝與星星', () => {
  const words = many(3);
  const session = createQuizSession({ getWords: () => words, todayStr: TODAY, rng: seeded() });
  session.startRound();
  const first = session.current();
  assert.deepEqual(session.answer(false), { correct: false, comboBefore: 0, combo: 0, willRetry: true });
  assert.equal(session.answer(true), null);
  session.advance();
  session.current();
  assert.equal(session.answer(true).comboBefore, 0);
  session.advance();
  session.current();
  assert.equal(session.answer(true).comboBefore, 1);
  session.advance();
  const retry = session.current();
  assert.equal(retry.id, first.id);
  assert.equal(retry.retry, true);
  assert.equal(session.answer(false).willRetry, false);
  session.advance();
  assert.equal(session.current(), null);
  assert.deepEqual(session.summary(), {
    total: 3, firstCorrect: 2, bestCombo: 2, stars: 2, remaining: 0,
  });
  assert.equal(session.status().pots.filter((p) => p.bloomed).length, 2);
  assert.deepEqual([computeStars(10, 10), computeStars(6, 10), computeStars(5, 10), computeStars(0, 0)], [3, 2, 1, 1]);
});

test('第 20 點：考到的字被遠端刪除時略過', () => {
  let words = many(3);
  const session = createQuizSession({ getWords: () => words, todayStr: TODAY, rng: seeded() });
  session.startRound();
  const shown = session.current();
  words = words.filter((w) => w.id === shown.id || w.id === 'w02');
  assert.equal(session.current(), shown, '背景同步不重新出題');
  session.answer(true);
  session.advance();
  assert.equal(session.current().id, 'w02');
  assert.equal(session.status().pots.length, 2);
});

test('AC-05：小考模組不接觸儲存與同步', () => {
  for (const file of ['../js/quiz.js', '../js/quiz-view.js']) {
    const source = fs.readFileSync(new URL(file, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /storage\.js|github\.js|localStorage|indexedDB|fetch\(/, file);
  }
});

test('審查 1：例句與中文提示的其他詞形都遮掉', () => {
  const cases = [
    ['study', 'He studies and studied.'],
    ['stop', 'It stopped, then kept stopping.'],
    ['make', 'We are making one.'],
    ['run', 'Keep running.'],
    ['city', 'Two cities.'],
    ['knife', 'Sharp knives.'],
    ['leaf', 'Dry leaves.'],
    ['die', 'The fire is dying.'],
  ];
  for (const [w, rest] of cases) {
    const cloze = findClozeLine([`I ${w}. ${rest}`], w);
    const shown = `${cloze.before}|${cloze.after}`;
    assert.equal(maskWord(shown, w), shown);
    assert.doesNotMatch(cloze.after, /stud|stop|mak|runn|cit|kniv|leav|dying/i, w);
  }
  assert.equal(findClozeLine(['He studies, so I study.'], 'study').before, 'He ＿＿, so I ');
  const hint = (w, meaning) => buildQuestion(word('h', w, { meaning }), 0, { words: [] }).zhHint;
  assert.equal(hint('stop', '停止（stopped, stopping）'), '停止');
  assert.equal(hint('give up', '放棄（gave up 過去式）'), '放棄');
});

test('審查 2：選擇題的例句含正解中文時遮掉', () => {
  const w = word('z', 'zorb', { meaning: '蘋果', example: '蘋果 means a zorb 蘋果 today.' });
  const q = buildQuestion(w, 0, { words: [w] });
  assert.equal(q.sentence.before, '＿＿ means a ');
  assert.equal(q.sentence.after, ' ＿＿ today.');
});

test('審查 3：選項直接拿掉英文詞，不插 ＿＿', () => {
  const target = word('a', 'app', { meaning: 'app 應用程式' });
  const words = [target, word('b', 'pan', { meaning: '鍋子（pan）' }), word('c', 'cup', { meaning: '杯子；cups' }), word('d', 'mug', { meaning: '馬克杯' })];
  const texts = buildQuestion(target, 0, { words, rng: seeded() }).options.map((o) => o.text);
  assert.deepEqual([...texts].sort(), ['應用程式', '杯子', '鍋子', '馬克杯'].sort());
  // 解釋只有英文原字，拿掉後沒有中文可考
  assert.equal(getQuizCandidates([word('e', 'taxi', { meaning: 'taxi' })], TODAY).length, 0);
});
