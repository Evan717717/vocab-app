/**
 * 今日小考的畫面與操作（T-018）。出題與計分在 quiz.js。
 */

import {
  clozeMask,
  createQuizSession,
  isClozeCorrect,
  maxRevealed,
} from './quiz.js';
import { renderPlantSvg } from './plant.js';
import { playCompleteSound, playForgotSound, playRememberSound, playTapSound } from './sound.js';

/** 換題、出結果後忽略指標點擊的時間，避免連點跳過結果卡或誤選 */
const TAP_GUARD_MS = 350;
/** 一直連點時保護時間會順延，但最多到這個長度 */
const TAP_GUARD_MAX_MS = 1200;
const PRAISE = ['答對了！', '漂亮！', '三連勝！', '太強了！', '勢不可擋！'];
const CONFETTI_COLORS = ['#ffb400', '#ff7a66', '#ff9ecb', '#49b068', '#5cc8ff'];
const SEEDLING_LEVEL = 2;
const BLOOM_LEVEL = 7;

function h(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(className, text, onClick) {
  const node = h('button', className, text);
  node.type = 'button';
  node.addEventListener('click', onClick);
  return node;
}

export function createQuizView({
  root,
  getWords,
  getSenses,
  isSoundOn,
  shouldAnimate,
  onExit,
}) {
  let session = null;
  let guardUntil = 0;
  let guardLimit = 0;
  let parts = {};
  let confettiFrame = 0;

  const sound = () => isSoundOn();
  const guard = () => {
    guardUntil = Date.now() + TAP_GUARD_MS;
    guardLimit = Date.now() + TAP_GUARD_MAX_MS;
  };

  root.addEventListener('click', (e) => {
    if (e.detail !== 0 && Date.now() < guardUntil) {
      e.preventDefault();
      e.stopPropagation();
      guardUntil = Math.min(Date.now() + TAP_GUARD_MS, guardLimit);
    }
  }, true);

  // iPhone 彈出鍵盤時墊高底部，讓「對答案」捲得到
  const viewport = typeof window !== 'undefined' ? window.visualViewport : null;
  viewport?.addEventListener('resize', () => {
    const overlap = Math.max(0, window.innerHeight - viewport.height);
    root.style.paddingBottom = session && overlap > 0 ? `${overlap + 16}px` : '';
    if (session) parts.check?.scrollIntoView({ block: 'nearest' });
  });

  // ---------- 效果 ----------

  function stopConfetti() {
    if (confettiFrame) cancelAnimationFrame(confettiFrame);
    confettiFrame = 0;
    parts.canvas?.remove();
    parts.canvas = null;
  }

  function confetti(anchor, count) {
    if (!shouldAnimate() || typeof requestAnimationFrame !== 'function') return;
    stopConfetti();
    const canvas = h('canvas', 'quiz-confetti');
    canvas.setAttribute('aria-hidden', 'true');
    const g = canvas.getContext?.('2d');
    if (!g) return;
    canvas.width = window.innerWidth;
    canvas.height = window.innerHeight;
    document.body.appendChild(canvas);
    parts.canvas = canvas;
    const rect = anchor.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    let bits = Array.from({ length: count }, (_, i) => {
      const angle = Math.random() * Math.PI * 2;
      const speed = 3 + Math.random() * 7;
      return {
        x,
        y,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed - 5,
        size: 4 + Math.random() * 5,
        color: CONFETTI_COLORS[i % CONFETTI_COLORS.length],
        life: 50 + Math.random() * 30,
        turn: Math.random() * 6,
      };
    });
    const step = () => {
      g.clearRect(0, 0, canvas.width, canvas.height);
      bits = bits.filter((p) => p.life-- > 0);
      for (const p of bits) {
        p.x += p.vx;
        p.y += p.vy;
        p.vy += 0.35;
        p.vx *= 0.97;
        p.turn += 0.2;
        g.save();
        g.globalAlpha = Math.min(1, p.life / 20);
        g.fillStyle = p.color;
        g.translate(p.x, p.y);
        g.rotate(p.turn);
        g.fillRect(-p.size / 2, -p.size / 2, p.size, p.size * 0.6);
        g.restore();
      }
      if (bits.length > 0) confettiFrame = requestAnimationFrame(step);
      else stopConfetti();
    };
    confettiFrame = requestAnimationFrame(step);
  }

  // ---------- 共用區塊 ----------

  function renderGarden(newId = null) {
    const { pots } = session.status();
    parts.garden.replaceChildren(...pots.map((pot) => {
      const node = h('span', `quiz-pot${pot.id === newId ? ' quiz-pot-new' : ''}`);
      node.dataset.bloomed = pot.bloomed ? 'true' : 'false';
      node.innerHTML = renderPlantSvg(pot.bloomed ? BLOOM_LEVEL : SEEDLING_LEVEL, pot.word, { decorative: true });
      // 小花園很矮：裁掉盆栽圖上方與兩側的留白
      node.firstElementChild?.setAttribute('viewBox', '40 60 120 212');
      return node;
    }));
  }

  function renderProgress() {
    const { pos, results, combo } = session.status();
    parts.dots.replaceChildren(...results.map((result, i) => {
      const state = result === null ? (i === pos ? 'now' : '') : (result ? 'ok' : 'bad');
      return h('i', state);
    }));
    parts.dots.setAttribute('aria-label', `第 ${Math.min(pos + 1, results.length)} 題，共 ${results.length} 題`);
    parts.combo.textContent = combo > 1 ? `連勝 ${combo}` : '';
  }

  function mountFrame() {
    const header = h('div', 'quiz-header');
    const title = h('h1', 'quiz-title', '今日小考');
    title.id = 'quiz-title';
    parts.combo = h('span', 'quiz-combo');
    header.append(title, parts.combo, button('btn-secondary btn-sm quiz-leave', '離開', onExit));
    parts.garden = h('div', 'quiz-garden');
    parts.garden.setAttribute('aria-hidden', 'true');
    parts.dots = h('div', 'quiz-dots');
    parts.dots.setAttribute('role', 'img');
    parts.body = h('div', 'quiz-body');
    root.replaceChildren(header, parts.garden, parts.dots, parts.body);
  }

  // ---------- 題目 ----------

  function sentenceNode({ before, after }, blank) {
    const p = h('p', 'quiz-sentence');
    p.lang = 'en';
    p.append(before, blank, after);
    return p;
  }

  function meaningNode(question) {
    return h('p', 'quiz-zh', [question.pos.join(' '), question.zhHint].filter(Boolean).join(' '));
  }

  function giveUpButton() {
    return button('btn-ghost quiz-giveup', '不知道', () => judge(false));
  }

  function renderChoice(question) {
    const { sentence } = question;
    if (sentence) {
      parts.body.append(
        sentenceNode(sentence, h('u', 'quiz-target', sentence.answer)),
        h('p', 'quiz-prompt', '畫線的字是什麼意思？'),
      );
    } else {
      const word = h('p', 'quiz-word', question.word);
      word.lang = 'en';
      parts.body.append(word, h('p', 'quiz-prompt', '這個字是什麼意思？'));
    }
    const options = question.options.map((option) => {
      const node = button('quiz-option', option.text, () => {
        options.forEach(({ node: other, correct }) => {
          if (correct) other.classList.add('right');
        });
        if (!option.correct) node.classList.add('bad');
        judge(option.correct, node);
      });
      return { node, correct: option.correct };
    });
    parts.body.append(...options.map((o) => o.node));
    return options[0]?.node;
  }

  function renderSpell(question) {
    const slots = h('div', 'quiz-slots');
    const slotNodes = question.tiles.map(() => h('span'));
    slots.append(...slotNodes);
    const typed = [];
    const paint = () => slotNodes.forEach((slot, i) => {
      slot.textContent = i < typed.length ? question.tiles[typed[i]] : '';
    });

    const tiles = h('div', 'quiz-tiles');
    const tileNodes = question.tiles.map((letter, index) => {
      const node = button('quiz-tile', letter, (e) => {
        typed.push(index);
        node.disabled = true;
        paint();
        if (typed.length === question.tiles.length) {
          judge(typed.map((i) => question.tiles[i]).join('') === question.word, slots);
          return;
        }
        playTapSound(sound());
        // 鍵盤操作時焦點移到下一個還能按的字母
        if (e.detail === 0) {
          (tileNodes.slice(index + 1).find((t) => !t.disabled) || tileNodes.find((t) => !t.disabled))?.focus();
        }
      });
      return node;
    });
    tiles.append(...tileNodes);

    const back = button('btn-secondary quiz-back', '退一格', () => {
      const index = typed.pop();
      if (index === undefined) return;
      tileNodes[index].disabled = false;
      paint();
    });
    const row = h('div', 'quiz-row');
    row.append(back, giveUpButton());
    parts.body.append(meaningNode(question), slots, tiles, row);
    return tileNodes[0];
  }

  function renderCloze(question) {
    const limit = maxRevealed(question.answer);
    let revealed = Math.min(1, limit);
    const blank = h('span', 'quiz-blank', clozeMask(question.answer, revealed));

    const input = h('input', 'text-input quiz-input');
    input.type = 'text';
    input.setAttribute('aria-label', '打出缺的字');
    input.setAttribute('placeholder', '打出缺的字');
    input.setAttribute('autocomplete', 'off');
    input.setAttribute('autocapitalize', 'off');
    input.setAttribute('autocorrect', 'off');
    input.setAttribute('spellcheck', 'false');
    input.setAttribute('enterkeyhint', 'done');

    const submit = () => {
      if (!input.value.trim()) {
        input.focus();
        return;
      }
      judge(isClozeCorrect(input.value, question), parts.check);
    };
    input.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || e.isComposing || e.repeat) return;
      e.preventDefault();
      submit();
    });
    parts.check = button('btn-primary quiz-check', '對答案', submit);
    const hint = button('btn-secondary quiz-hint', '提示一個字母', () => {
      revealed = Math.min(revealed + 1, limit);
      blank.textContent = clozeMask(question.answer, revealed);
      hint.disabled = revealed >= limit;
      input.focus();
    });
    hint.disabled = revealed >= limit;
    const row = h('div', 'quiz-row');
    row.append(hint, giveUpButton());
    parts.body.append(sentenceNode(question, blank), meaningNode(question), input, parts.check, row);
    return input;
  }

  function showQuestion() {
    const question = session.current();
    if (!question) {
      // 可考的字都被刪掉、一題也沒作答時，不顯示「0 / 0」
      if (session.summary().total === 0) onExit();
      else showSummary();
      return;
    }
    guard();
    parts.check = null;
    parts.body.replaceChildren();
    parts.body.dataset.type = question.type;
    renderProgress();
    renderGarden();
    if (question.retry) parts.body.append(h('p', 'quiz-retry', '剛剛錯的字，扳回一城！'));
    const render = { choice: renderChoice, spell: renderSpell, cloze: renderCloze }[question.type];
    const focusTarget = render(question);
    root.scrollTop = 0;
    focusTarget?.focus({ preventScroll: true });
  }

  function judge(correct, anchor) {
    const question = session.current();
    const outcome = session.answer(correct);
    if (!outcome) return;
    guard();
    if (outcome.correct) playRememberSound(sound(), outcome.comboBefore);
    else playForgotSound(sound());

    for (const node of parts.body.querySelectorAll('button, input')) node.disabled = true;

    const card = h('div', `quiz-result${outcome.correct ? '' : ' bad'}`);
    card.setAttribute('role', 'status');
    const word = h('b', '', question.word);
    word.lang = 'en';
    card.append(
      h('strong', '', outcome.correct ? PRAISE[Math.min(outcome.combo, PRAISE.length) - 1] : '差一點'),
      word,
      h('span', '', question.zh),
    );
    if (outcome.willRetry) card.append(h('span', 'quiz-again-note', '等下再考一次'));

    renderProgress();
    renderGarden(outcome.correct ? question.id : null);

    const { pos, results } = session.status();
    const next = button('btn-primary quiz-next', pos + 1 < results.length ? '下一題' : '看成績', () => {
      session.advance();
      showQuestion();
    });
    parts.body.append(card, next);
    next.focus({ preventScroll: true });
    next.scrollIntoView({ block: 'nearest' });

    if (outcome.correct) {
      confetti(anchor || card, 30 + outcome.combo * 14);
    } else if (shouldAnimate()) {
      parts.body.classList.remove('quiz-shake');
      void parts.body.offsetWidth;
      parts.body.classList.add('quiz-shake');
    }
  }

  function showSummary() {
    const { total, firstCorrect, bestCombo, stars, remaining } = session.summary();
    guard();
    parts.body.replaceChildren();
    parts.body.dataset.type = 'summary';
    parts.body.classList.remove('quiz-shake');
    parts.dots.replaceChildren();
    parts.dots.removeAttribute('aria-label');
    parts.combo.textContent = '';
    renderGarden();

    const starRow = h('div', 'quiz-stars');
    starRow.setAttribute('role', 'img');
    starRow.setAttribute('aria-label', `${stars} 顆星`);
    starRow.append(...[0, 1, 2].map((i) => h('span', i < stars ? 'on' : '', '★')));
    const headline = ['完成了！', '很不錯！', '全對！太厲害了'][stars - 1];
    const again = button(
      'btn-primary quiz-again',
      remaining > 0 ? `再考下一輪（還有 ${remaining} 個）` : '再考一次',
      () => {
        stopConfetti();
        session.startRound();
        showQuestion();
      },
    );
    parts.body.append(
      starRow,
      h('p', 'quiz-headline', headline),
      h('p', 'quiz-score', `第一次就答對 ${firstCorrect} / ${total}，最高連勝 ${bestCombo}`),
      again,
      button('btn-secondary quiz-done', '回到今日完成', onExit),
    );
    root.scrollTop = 0;
    again.focus({ preventScroll: true });
    playCompleteSound(sound());
    confetti(starRow, 160);
  }

  return {
    start(todayStr) {
      session = createQuizSession({ getWords, getSenses, todayStr });
      session.startRound();
      mountFrame();
      showQuestion();
    },
    /** 離開小考：進度只放記憶體，直接丟掉 */
    stop() {
      if (!session) return;
      session = null;
      stopConfetti();
      root.style.paddingBottom = '';
      root.replaceChildren();
      parts = {};
    },
  };
}
