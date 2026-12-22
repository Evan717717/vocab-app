/**
 * 單字記憶曲線 App 主控制器（T-001）
 */

import {
  DEFAULT_INTERVALS,
  MAX_LEVEL,
  MIN_ACTIVE_LEVEL,
  getDueWords,
  getTodayDateStr,
  mergeWords,
  reviewWord,
} from './scheduler.js';
import {
  clearPendingChanges,
  clearToken,
  getToken,
  loadCachedWords,
  loadMeta,
  loadPendingChanges,
  loadSettings,
  saveCachedWords,
  saveMeta,
  savePendingChanges,
  saveSettings,
  saveToken,
} from './storage.js';
import { fetchWordsFromGitHub, syncPendingToGitHub } from './github.js';
import { renderMarkdown } from './markdown.js';
import { isSpeechSupported, speakText, stopSpeaking } from './speech.js';
import { playCompleteSound, playForgotSound, playRememberSound } from './sound.js';

const BATCH_SYNC_THRESHOLD = 10;

const state = {
  words: [],
  dueQueue: [],
  sessionTotal: 0,
  sessionReviewed: 0,
  isFlipped: false,
  isAnimating: false,
  pending: loadPendingChanges(),
  settings: loadSettings(),
  meta: loadMeta(),
  undoStack: [], // 支援連續復原上一步
  syncStatus: 'idle', // idle | synced | pending | syncing | error | demo
  isSyncing: false,
  todayStr: getTodayDateStr(),
};

const el = {};

function $(id) {
  return document.getElementById(id);
}

function bindElements() {
  const ids = [
    'remaining-badge', 'streak-badge', 'sync-status-btn', 'sync-status-text',
    'settings-open-btn', 'progress-track', 'progress-fill', 'toast',
    'setup-view', 'setup-form', 'setup-token-input', 'setup-toggle-token',
    'setup-error', 'setup-submit-btn', 'setup-demo-btn',
    'loading-view', 'loading-text',
    'review-view', 'flashcard', 'card-front', 'card-back',
    'front-level', 'front-due', 'front-word', 'front-pos', 'front-speak-btn',
    'back-word', 'back-pos', 'back-level', 'back-speak-word-btn',
    'back-meaning', 'back-example-section', 'back-example', 'back-speak-example-btn',
    'back-similar-section', 'back-similar',
    'back-note-section', 'back-note',
    'back-detail-section', 'back-detail',
    'undo-btn', 'undo-label', 'forgot-btn', 'forgot-hint', 'remember-btn', 'remember-hint',
    'done-view', 'done-summary', 'done-undo-btn', 'done-sync-btn',
    'settings-modal', 'settings-close-btn',
    'settings-mode-label', 'settings-pending-label', 'settings-last-sync-label',
    'settings-token-input', 'settings-toggle-token',
    'settings-save-token-btn', 'settings-sync-now-btn',
    'settings-demo-btn', 'settings-clear-token-btn',
    'setting-accent', 'setting-rate', 'setting-sound', 'setting-animations',
    'settings-reset-intervals-btn', 'intervals-grid',
  ];
  for (const id of ids) {
    el[id] = $(id);
  }
}

let toastTimer = null;
function showToast(message, durationMs = 2600) {
  if (!el.toast) return;
  el.toast.textContent = message;
  el.toast.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.toast.classList.add('hidden');
  }, durationMs);
}

function applyAnimationPreference() {
  document.documentElement.dataset.animations = state.settings.animations ? 'on' : 'off';
}

function getPendingCount() {
  return Object.keys(state.pending).length;
}

function updateSyncIndicator(overrideState, overrideText) {
  const count = getPendingCount();
  let visualState = overrideState;
  let text = overrideText;

  if (!visualState) {
    if (state.meta.mode === 'demo') {
      visualState = 'demo';
      text = '範例模式';
    } else if (state.isSyncing) {
      visualState = 'syncing';
      text = '同步中…';
    } else if (!getToken()) {
      visualState = 'idle';
      text = '未連線';
    } else if (count > 0) {
      visualState = 'pending';
      text = `待同步 ${count}`;
    } else {
      visualState = 'synced';
      text = '已同步';
    }
  }

  state.syncStatus = visualState;
  el['sync-status-btn'].dataset.state = visualState;
  el['sync-status-text'].textContent = text;
  updateSettingsSyncSummary();
}

function updateSettingsSyncSummary() {
  if (!el['settings-mode-label']) return;
  el['settings-mode-label'].textContent = state.meta.mode === 'demo'
    ? '模式：範例資料（不同步 GitHub）'
    : '模式：GitHub 同步（Evan717717/vocab-data）';
  el['settings-pending-label'].textContent = `待同步筆數：${getPendingCount()} 筆`;
  el['settings-last-sync-label'].textContent = state.meta.lastSyncAt
    ? `上次同步：${new Date(state.meta.lastSyncAt).toLocaleString('zh-TW', { hour12: false })}`
    : '上次同步：尚未同步';
}

function showView(viewId) {
  for (const id of ['setup-view', 'loading-view', 'review-view', 'done-view']) {
    el[id].classList.toggle('hidden', id !== viewId);
  }
}

function updateStreakForToday() {
  const today = state.todayStr;
  if (state.meta.lastReviewDate === today) return;

  const yesterdayDate = new Date();
  yesterdayDate.setDate(yesterdayDate.getDate() - 1);
  const yesterdayStr = getTodayDateStr(yesterdayDate);

  if (state.meta.lastReviewDate === yesterdayStr) {
    state.meta.streakCount = (state.meta.streakCount || 0) + 1;
  } else {
    state.meta.streakCount = 1;
  }
  state.meta.lastReviewDate = today;
  saveMeta(state.meta);
}

function renderTopbar() {
  const remaining = state.dueQueue.length;
  if (el['setup-view'] && !el['setup-view'].classList.contains('hidden')) {
    el['remaining-badge'].textContent = '單字複習';
  } else if (remaining > 0) {
    el['remaining-badge'].textContent = `今日剩 ${remaining} 張`;
  } else {
    el['remaining-badge'].textContent = '今日已完成';
  }

  if (state.meta.streakCount > 0) {
    el['streak-badge'].textContent = `連續 ${state.meta.streakCount} 天`;
    el['streak-badge'].classList.remove('hidden');
  } else {
    el['streak-badge'].classList.add('hidden');
  }

  const total = Math.max(state.sessionTotal, state.sessionReviewed + remaining, 1);
  const pct = remaining === 0 && state.sessionTotal === 0
    ? 100
    : Math.min(100, Math.round((state.sessionReviewed / total) * 100));
  el['progress-fill'].style.width = `${pct}%`;
  el['progress-track'].setAttribute('aria-valuenow', String(pct));
}

function renderPosChips(container, posList) {
  container.innerHTML = '';
  const items = Array.isArray(posList) ? posList.filter(Boolean) : [];
  for (const pos of items) {
    const span = document.createElement('span');
    span.className = 'pos-chip';
    span.textContent = pos;
    container.appendChild(span);
  }
}

function updateUndoUI() {
  const last = state.undoStack[state.undoStack.length - 1];
  if (last) {
    el['undo-label'].textContent = `復原「${last.previousWord.word}」`;
    el['undo-btn'].classList.remove('hidden');
    el['done-undo-btn'].classList.remove('hidden');
  } else {
    el['undo-btn'].classList.add('hidden');
    el['done-undo-btn'].classList.add('hidden');
  }
}

function renderCurrentCard(withEnterAnimation = false) {
  stopSpeaking();
  state.isFlipped = false;
  renderTopbar();
  updateUndoUI();

  if (state.dueQueue.length === 0) {
    showView('done-view');
    const summaryText = state.sessionReviewed > 0
      ? `本次完成了 ${state.sessionReviewed} 個單字。`
      : '今天沒有到期的單字，好好休息吧！';
    el['done-summary'].textContent = summaryText;
    return;
  }

  showView('review-view');
  const word = state.dueQueue[0];
  const card = el.flashcard;

  card.classList.remove('anim-enter', 'anim-flip', 'anim-exit-left', 'anim-exit-right');
  card.style.transform = '';
  card.style.opacity = '';
  if (withEnterAnimation && state.settings.animations) {
    void card.offsetWidth;
    card.classList.add('anim-enter');
  }

  // 正面
  el['card-front'].classList.remove('hidden');
  el['card-back'].classList.add('hidden');
  el['front-level'].textContent = `Lv. ${word.level}`;
  el['front-due'].textContent = word.due ? `到期 ${word.due}` : '';
  el['front-word'].textContent = word.word || '';
  renderPosChips(el['front-pos'], word.pos);

  // 背面
  el['back-word'].textContent = word.word || '';
  renderPosChips(el['back-pos'], word.pos);
  el['back-level'].textContent = `Lv. ${word.level}`;
  el['back-meaning'].textContent = word.meaning || '（尚未填寫解釋）';

  if (word.example && word.example.trim()) {
    el['back-example'].textContent = word.example;
    el['back-example-section'].classList.remove('hidden');
  } else {
    el['back-example-section'].classList.add('hidden');
  }

  if (word.similar && word.similar.trim()) {
    el['back-similar'].textContent = word.similar;
    el['back-similar-section'].classList.remove('hidden');
  } else {
    el['back-similar-section'].classList.add('hidden');
  }

  if (word.note && word.note.trim()) {
    el['back-note'].innerHTML = renderMarkdown(word.note);
    el['back-note-section'].classList.remove('hidden');
  } else {
    el['back-note-section'].classList.add('hidden');
  }

  if (word.detail && word.detail.trim()) {
    el['back-detail'].innerHTML = renderMarkdown(word.detail);
    el['back-detail-section'].classList.remove('hidden');
  } else {
    el['back-detail-section'].classList.add('hidden');
  }

  // 動態顯示按鈕上的下次天數提示
  const nextLevel = Math.min(Math.max(Number(word.level) || MIN_ACTIVE_LEVEL, MIN_ACTIVE_LEVEL) + 1, MAX_LEVEL);
  const nextDays = state.settings.intervals[nextLevel] ?? DEFAULT_INTERVALS[nextLevel];
  const forgotDays = state.settings.intervals[MIN_ACTIVE_LEVEL] ?? DEFAULT_INTERVALS[MIN_ACTIVE_LEVEL];
  el['remember-hint'].textContent = `Lv.${nextLevel}・${nextDays} 天後`;
  el['forgot-hint'].textContent = `回 Lv.2・${forgotDays} 天後`;

  // 發音支援檢查
  const speechOk = isSpeechSupported();
  el['front-speak-btn'].classList.toggle('hidden', !speechOk);
  el['back-speak-word-btn'].classList.toggle('hidden', !speechOk);
  el['back-speak-example-btn'].classList.toggle('hidden', !speechOk);
}

function flipCard() {
  if (state.dueQueue.length === 0 || state.isAnimating) return;
  state.isFlipped = !state.isFlipped;
  el['card-front'].classList.toggle('hidden', state.isFlipped);
  el['card-back'].classList.toggle('hidden', !state.isFlipped);
  if (state.settings.animations) {
    el.flashcard.classList.remove('anim-flip');
    void el.flashcard.offsetWidth;
    el.flashcard.classList.add('anim-flip');
  }
}

function applyWordUpdateInMemory(updatedWord) {
  const idx = state.words.findIndex((w) => w.id === updatedWord.id);
  if (idx >= 0) {
    state.words[idx] = updatedWord;
  } else {
    state.words.push(updatedWord);
  }
}

function handleDecision(outcome) {
  if (state.dueQueue.length === 0 || state.isAnimating) return;
  stopSpeaking();

  const currentWord = state.dueQueue[0];
  const hadPendingBefore = Object.prototype.hasOwnProperty.call(state.pending, currentWord.id);
  const previousPendingEntry = hadPendingBefore ? { ...state.pending[currentWord.id] } : null;

  const updatedWord = reviewWord(currentWord, outcome, state.todayStr, {
    intervals: state.settings.intervals,
  });

  // 立即更新記憶體與本機儲存（AC-04 保證關閉重開不遺失）
  applyWordUpdateInMemory(updatedWord);
  state.pending[updatedWord.id] = updatedWord;
  saveCachedWords(state.words);
  savePendingChanges(state.pending);

  state.undoStack.push({
    previousWord: { ...currentWord },
    hadPendingBefore,
    previousPendingEntry,
  });
  if (state.undoStack.length > 30) {
    state.undoStack.shift();
  }

  state.dueQueue.shift();
  state.sessionReviewed += 1;
  updateStreakForToday();
  updateSyncIndicator();

  if (outcome === 'remember') {
    playRememberSound(state.settings.sound);
  } else {
    playForgotSound(state.settings.sound);
  }

  const finishedSession = state.dueQueue.length === 0;
  if (finishedSession) {
    playCompleteSound(state.settings.sound);
  }

  const advance = () => {
    state.isAnimating = false;
    renderCurrentCard(true);
    // 每滿 10 張或今日全部複習完時自動批次同步
    if (state.meta.mode === 'github' && (getPendingCount() >= BATCH_SYNC_THRESHOLD || finishedSession)) {
      syncNow({ silent: true });
    }
  };

  if (state.settings.animations) {
    state.isAnimating = true;
    el.flashcard.classList.add(outcome === 'remember' ? 'anim-exit-right' : 'anim-exit-left');
    setTimeout(advance, 190);
  } else {
    advance();
  }
}

function handleUndo() {
  if (state.undoStack.length === 0 || state.isAnimating) return;
  stopSpeaking();

  const entry = state.undoStack.pop();
  const prev = entry.previousWord;

  applyWordUpdateInMemory(prev);
  if (entry.hadPendingBefore && entry.previousPendingEntry) {
    state.pending[prev.id] = entry.previousPendingEntry;
  } else {
    delete state.pending[prev.id];
  }

  saveCachedWords(state.words);
  savePendingChanges(state.pending);

  state.dueQueue.unshift(prev);
  state.sessionReviewed = Math.max(0, state.sessionReviewed - 1);

  updateSyncIndicator();
  renderCurrentCard(true);
  showToast(`已復原「${prev.word}」`);
}

function rebuildQueueFromWords() {
  const realToday = getTodayDateStr();
  state.todayStr = state.meta.mode === 'demo' && realToday < '2027-01-10'
    ? '2027-01-10'
    : realToday;
  state.dueQueue = getDueWords(state.words, state.todayStr);
  state.sessionTotal = state.dueQueue.length;
  state.sessionReviewed = 0;
  renderCurrentCard(true);
}

async function syncNow({ silent = false } = {}) {
  if (state.meta.mode === 'demo') {
    if (!silent) showToast('目前為範例模式，不會寫回 GitHub');
    updateSyncIndicator();
    return true;
  }
  const token = getToken();
  if (!token) {
    if (!silent) showToast('請先在設定輸入 GitHub 權杖');
    updateSyncIndicator();
    return false;
  }
  if (state.isSyncing) return false;

  state.isSyncing = true;
  updateSyncIndicator('syncing', '同步中…');

  try {
    const pendingSnapshot = { ...state.pending };
    const { words: mergedWords, syncedIds } = await syncPendingToGitHub(token, pendingSnapshot);

    // 只移除這次成功寫回且期間未被再次修改的 pending 項目
    for (const id of syncedIds) {
      if (state.pending[id] && state.pending[id].updatedAt === pendingSnapshot[id].updatedAt) {
        delete state.pending[id];
      }
    }
    savePendingChanges(state.pending);

    // 若同步期間使用者又複習了新卡，再合併一次本機最新 pending
    state.words = mergeWords(mergedWords, state.pending);
    saveCachedWords(state.words);

    state.meta.lastSyncAt = new Date().toISOString();
    saveMeta(state.meta);

    state.isSyncing = false;
    updateSyncIndicator();

    if (!silent) {
      showToast(syncedIds.length > 0 ? `已同步 ${syncedIds.length} 筆複習結果` : '已與 GitHub 保持最新');
    }
    return true;
  } catch (err) {
    state.isSyncing = false;
    updateSyncIndicator('error', '同步失敗');
    if (!silent) {
      showToast(err.message || '同步失敗，結果仍保存在本機', 4000);
    }
    return false;
  }
}

async function loadFromGitHub(token, { isInitialSetup = false } = {}) {
  showView('loading-view');
  el['loading-text'].textContent = '正在從 GitHub 讀取單字庫…';
  updateSyncIndicator('syncing', '讀取中…');

  try {
    // 若本機已有尚未同步的複習紀錄，先合併寫回再顯示
    const hasPending = getPendingCount() > 0;
    let words;
    if (hasPending) {
      const result = await syncPendingToGitHub(token, state.pending);
      words = result.words;
      clearPendingChanges();
      state.pending = {};
    } else {
      const result = await fetchWordsFromGitHub(token);
      words = result.words;
    }

    state.words = words;
    state.meta.mode = 'github';
    state.meta.lastSyncAt = new Date().toISOString();
    saveCachedWords(words);
    saveMeta(state.meta);

    updateSyncIndicator();
    rebuildQueueFromWords();
    if (isInitialSetup) {
      showToast(`連線成功，已載入 ${words.length} 筆單字`);
    }
    return true;
  } catch (err) {
    const cached = loadCachedWords();
    if (!isInitialSetup && cached && cached.length > 0) {
      // 離線或暫時失敗時，仍可用本機快取 + 待同步資料繼續複習
      state.words = mergeWords(cached, state.pending);
      updateSyncIndicator('error', '離線快取');
      rebuildQueueFromWords();
      showToast(`無法連線 GitHub，已載入本機快取（${err.message}）`, 4200);
      return true;
    }
    updateSyncIndicator('error', '連線失敗');
    throw err;
  }
}

async function loadDemoSamples() {
  showView('loading-view');
  el['loading-text'].textContent = '正在載入範例資料…';
  try {
    const res = await fetch('./samples/words.sample.json', { cache: 'no-store' });
    if (!res.ok) throw new Error(`無法讀取範例檔（HTTP ${res.status}）`);
    const sampleWords = await res.json();
    state.meta.mode = 'demo';
    saveMeta(state.meta);

    // 若本機在範例模式已有未清除的進度，保留本機進度（驗證 AC-04 關閉重開）
    const cached = loadCachedWords();
    const isSameDemo = cached && cached.length === sampleWords.length
      && cached.every((w) => String(w.id || '').startsWith('sample'));
    state.words = isSameDemo ? mergeWords(cached, state.pending) : mergeWords(sampleWords, state.pending);
    saveCachedWords(state.words);

    updateSyncIndicator();
    rebuildQueueFromWords();
    showToast('已載入 3 筆範例資料（不同步 GitHub）');
  } catch (err) {
    showView('setup-view');
    showToast(err.message || '載入範例資料失敗', 3500);
  }
}

function speakWithButtonFeedback(text, buttonEl) {
  if (!text) return;
  const ok = speakText(text, {
    lang: state.settings.accent,
    rate: state.settings.rate,
    onStart: () => buttonEl?.classList.add('speaking'),
    onEnd: () => buttonEl?.classList.remove('speaking'),
  });
  if (!ok) {
    showToast('此瀏覽器不支援語音朗讀');
  }
}

function renderIntervalsSettings() {
  el['intervals-grid'].innerHTML = '';
  for (let lv = MIN_ACTIVE_LEVEL; lv <= MAX_LEVEL; lv += 1) {
    const wrap = document.createElement('div');
    wrap.className = 'interval-item';

    const label = document.createElement('label');
    label.setAttribute('for', `interval-lv-${lv}`);
    label.textContent = `Lv. ${lv}`;

    const input = document.createElement('input');
    input.id = `interval-lv-${lv}`;
    input.type = 'number';
    input.min = '1';
    input.max = '3650';
    input.value = String(state.settings.intervals[lv] ?? DEFAULT_INTERVALS[lv]);
    input.addEventListener('change', () => {
      const val = Number(input.value);
      if (Number.isInteger(val) && val >= 1) {
        state.settings.intervals[lv] = val;
        state.settings = saveSettings(state.settings);
        if (state.dueQueue.length > 0) renderCurrentCard(false);
      } else {
        input.value = String(state.settings.intervals[lv]);
      }
    });

    wrap.appendChild(label);
    wrap.appendChild(input);
    el['intervals-grid'].appendChild(wrap);
  }
}

function openSettings() {
  el['settings-token-input'].value = getToken();
  el['settings-token-input'].type = 'password';
  el['settings-toggle-token'].textContent = '顯示';
  el['setting-accent'].value = state.settings.accent;
  el['setting-rate'].value = String(state.settings.rate);
  el['setting-sound'].checked = state.settings.sound;
  el['setting-animations'].checked = state.settings.animations;
  renderIntervalsSettings();
  updateSettingsSyncSummary();
  el['settings-modal'].classList.remove('hidden');
}

function closeSettings() {
  el['settings-modal'].classList.add('hidden');
}

function bindSwipeGestures() {
  let startX = 0;
  let startY = 0;
  let tracking = false;
  let horizontalLock = false;

  el.flashcard.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1 || state.isAnimating) return;
    startX = e.touches[0].clientX;
    startY = e.touches[0].clientY;
    tracking = true;
    horizontalLock = false;
  }, { passive: true });

  el.flashcard.addEventListener('touchmove', (e) => {
    if (!tracking || e.touches.length !== 1) return;
    const dx = e.touches[0].clientX - startX;
    const dy = e.touches[0].clientY - startY;

    if (!horizontalLock) {
      if (Math.abs(dy) > 14 && Math.abs(dy) > Math.abs(dx)) {
        tracking = false;
        return;
      }
      if (Math.abs(dx) > 16 && Math.abs(dx) > Math.abs(dy) * 1.4) {
        horizontalLock = true;
      }
    }

    if (horizontalLock && state.settings.animations) {
      const clamped = Math.max(-140, Math.min(140, dx));
      el.flashcard.style.transition = 'none';
      el.flashcard.style.transform = `translateX(${clamped}px) rotate(${clamped * 0.04}deg)`;
    }
  }, { passive: true });

  el.flashcard.addEventListener('touchend', (e) => {
    if (!tracking) return;
    tracking = false;
    el.flashcard.style.transition = '';

    if (!horizontalLock) return;
    const endX = e.changedTouches[0].clientX;
    const dx = endX - startX;
    if (dx > 90) {
      handleDecision('remember');
    } else if (dx < -90) {
      handleDecision('forgot');
    } else {
      el.flashcard.style.transform = '';
    }
  });
}

function bindEvents() {
  // 首次設定
  el['setup-toggle-token'].addEventListener('click', () => {
    const isHidden = el['setup-token-input'].type === 'password';
    el['setup-token-input'].type = isHidden ? 'text' : 'password';
    el['setup-toggle-token'].textContent = isHidden ? '隱藏' : '顯示';
  });

  el['setup-form'].addEventListener('submit', async (e) => {
    e.preventDefault();
    const token = el['setup-token-input'].value.trim();
    if (!token) return;
    el['setup-error'].classList.add('hidden');
    el['setup-submit-btn'].disabled = true;

    try {
      saveToken(token);
      state.meta.mode = 'github';
      saveMeta(state.meta);
      await loadFromGitHub(token, { isInitialSetup: true });
    } catch (err) {
      clearToken();
      showView('setup-view');
      el['setup-error'].textContent = err.message || '無法連線到 GitHub，請確認權杖是否正確。';
      el['setup-error'].classList.remove('hidden');
    } finally {
      el['setup-submit-btn'].disabled = false;
    }
  });

  el['setup-demo-btn'].addEventListener('click', () => {
    loadDemoSamples();
  });

  // 卡片翻面與發音
  el.flashcard.addEventListener('click', (e) => {
    if (e.target.closest('button')) return;
    const selection = window.getSelection?.().toString();
    if (selection) return;
    flipCard();
  });

  el.flashcard.addEventListener('keydown', (e) => {
    if (e.key === ' ' || e.key === 'Enter') {
      e.preventDefault();
      flipCard();
    }
  });

  el['front-speak-btn'].addEventListener('click', (e) => {
    e.stopPropagation();
    const word = state.dueQueue[0];
    if (word) speakWithButtonFeedback(word.word, el['front-speak-btn']);
  });

  el['back-speak-word-btn'].addEventListener('click', (e) => {
    e.stopPropagation();
    const word = state.dueQueue[0];
    if (word) speakWithButtonFeedback(word.word, el['back-speak-word-btn']);
  });

  el['back-speak-example-btn'].addEventListener('click', (e) => {
    e.stopPropagation();
    const word = state.dueQueue[0];
    if (word && word.example) speakWithButtonFeedback(word.example, el['back-speak-example-btn']);
  });

  // 記得 / 忘了 / 復原
  el['remember-btn'].addEventListener('click', () => handleDecision('remember'));
  el['forgot-btn'].addEventListener('click', () => handleDecision('forgot'));
  el['undo-btn'].addEventListener('click', () => handleUndo());
  el['done-undo-btn'].addEventListener('click', () => handleUndo());

  el['done-sync-btn'].addEventListener('click', async () => {
    if (state.meta.mode === 'demo') {
      clearPendingChanges();
      state.pending = {};
      localStorage.removeItem('vocab_app_v1_words');
      await loadDemoSamples();
      return;
    }
    const ok = await syncNow({ silent: false });
    if (ok) rebuildQueueFromWords();
  });

  // 頂部同步與設定
  el['sync-status-btn'].addEventListener('click', () => syncNow({ silent: false }));
  el['settings-open-btn'].addEventListener('click', openSettings);
  el['settings-close-btn'].addEventListener('click', closeSettings);
  el['settings-modal'].addEventListener('click', (e) => {
    if (e.target === el['settings-modal']) closeSettings();
  });

  // 設定頁按鈕
  el['settings-toggle-token'].addEventListener('click', () => {
    const isHidden = el['settings-token-input'].type === 'password';
    el['settings-token-input'].type = isHidden ? 'text' : 'password';
    el['settings-toggle-token'].textContent = isHidden ? '隱藏' : '顯示';
  });

  el['settings-save-token-btn'].addEventListener('click', async () => {
    const token = el['settings-token-input'].value.trim();
    if (!token) {
      showToast('請先輸入 GitHub 權杖');
      return;
    }
    saveToken(token);
    state.meta.mode = 'github';
    saveMeta(state.meta);
    closeSettings();
    try {
      await loadFromGitHub(token, { isInitialSetup: true });
    } catch (err) {
      showToast(err.message || '連線失敗', 4000);
    }
  });

  el['settings-sync-now-btn'].addEventListener('click', async () => {
    const ok = await syncNow({ silent: false });
    if (ok && state.meta.mode === 'github') {
      rebuildQueueFromWords();
    }
  });

  el['settings-demo-btn'].addEventListener('click', () => {
    closeSettings();
    loadDemoSamples();
  });

  el['settings-clear-token-btn'].addEventListener('click', () => {
    clearToken();
    state.meta.mode = 'github';
    saveMeta(state.meta);
    closeSettings();
    updateSyncIndicator();
    showView('setup-view');
    showToast('已清除本機權杖');
  });

  el['setting-accent'].addEventListener('change', () => {
    state.settings.accent = el['setting-accent'].value;
    state.settings = saveSettings(state.settings);
  });

  el['setting-rate'].addEventListener('change', () => {
    state.settings.rate = Number(el['setting-rate'].value);
    state.settings = saveSettings(state.settings);
  });

  el['setting-sound'].addEventListener('change', () => {
    state.settings.sound = el['setting-sound'].checked;
    state.settings = saveSettings(state.settings);
  });

  el['setting-animations'].addEventListener('change', () => {
    state.settings.animations = el['setting-animations'].checked;
    state.settings = saveSettings(state.settings);
    applyAnimationPreference();
  });

  el['settings-reset-intervals-btn'].addEventListener('click', () => {
    state.settings.intervals = { ...DEFAULT_INTERVALS };
    state.settings = saveSettings(state.settings);
    renderIntervalsSettings();
    if (state.dueQueue.length > 0) renderCurrentCard(false);
    showToast('已重設為預設間隔');
  });

  // 鍵盤快捷鍵（電腦使用方便）
  document.addEventListener('keydown', (e) => {
    if (!el['settings-modal'].classList.contains('hidden')) {
      if (e.key === 'Escape') closeSettings();
      return;
    }
    if (el['review-view'].classList.contains('hidden')) return;
    if (e.target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName)) return;

    if (e.key === ' ' || e.key === 'Enter') {
      e.preventDefault();
      flipCard();
    } else if (e.key === 'ArrowRight' || e.key === '2') {
      e.preventDefault();
      handleDecision('remember');
    } else if (e.key === 'ArrowLeft' || e.key === '1') {
      e.preventDefault();
      handleDecision('forgot');
    } else if ((e.key === 'z' || e.key === 'Z') && !e.metaKey && !e.ctrlKey) {
      handleUndo();
    } else if (e.key === 's' || e.key === 'S') {
      const word = state.dueQueue[0];
      if (word) speakWithButtonFeedback(word.word, state.isFlipped ? el['back-speak-word-btn'] : el['front-speak-btn']);
    }
  });

  // 離開畫面時自動將待同步結果寫回 GitHub
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && state.meta.mode === 'github' && getPendingCount() > 0) {
      syncNow({ silent: true });
    }
  });

  window.addEventListener('pagehide', () => {
    if (state.meta.mode === 'github' && getPendingCount() > 0) {
      syncNow({ silent: true });
    }
  });

  bindSwipeGestures();
}

function registerServiceWorker() {
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
}

async function init() {
  bindElements();
  applyAnimationPreference();
  bindEvents();
  registerServiceWorker();

  const token = getToken();
  if (state.meta.mode === 'demo') {
    await loadDemoSamples();
    return;
  }

  if (!token) {
    updateSyncIndicator();
    renderTopbar();
    showView('setup-view');
    return;
  }

  try {
    await loadFromGitHub(token);
  } catch (err) {
    showView('setup-view');
    el['setup-error'].textContent = err.message || '無法連線 GitHub，請重新檢查權杖。';
    el['setup-error'].classList.remove('hidden');
  }
}

init();
