/**
 * 單字記憶曲線 App 主控制器（T-001）
 */

import {
  DEFAULT_INTERVALS,
  MAX_LEVEL,
  MIN_ACTIVE_LEVEL,
  addDays,
  getDueWords,
  getTodayDateStr,
  mergeWords,
  reviewWord,
} from './scheduler.js';
import {
  clearCachedWords,
  clearPendingChanges,
  clearToken,
  getToken,
  loadCachedWords,
  loadMeta,
  loadPendingChanges,
  loadSettings,
  loadUndoGuards,
  saveCachedWords,
  saveMeta,
  savePendingChanges,
  saveSettings,
  saveToken,
  saveUndoGuards,
} from './storage.js';
import { fetchWordsFromGitHub, syncPendingToGitHub } from './github.js';
import { renderMarkdown } from './markdown.js';
import { isSpeechSupported, speakText, stopSpeaking } from './speech.js';
import { playCompleteSound, playForgotSound, playRememberSound } from './sound.js';

const BATCH_SYNC_THRESHOLD = 10;

const initialMeta = loadMeta();
const state = {
  words: [],
  dueQueue: [],
  sessionTotal: 0,
  sessionReviewed: 0,
  isFlipped: false,
  isAnimating: false,
  pending: loadPendingChanges(initialMeta.mode),
  undoGuards: initialMeta.mode === 'github' ? loadUndoGuards() : {},
  settings: loadSettings(),
  meta: initialMeta,
  undoStacks: {
    github: [],
    demo: [],
  },
  syncStatus: 'idle', // idle | synced | pending | syncing | error | demo
  isSyncing: false,
  todayStr: getTodayDateStr(),
};

let modeLoadSeq = 0;

function getCurrentMode() {
  return state.meta.mode === 'demo' ? 'demo' : 'github';
}

function getUndoStack(mode = getCurrentMode()) {
  return state.undoStacks[mode];
}

function getEffectiveTodayStr() {
  const realToday = getTodayDateStr();
  return getCurrentMode() === 'demo' && realToday < '2027-01-10'
    ? '2027-01-10'
    : realToday;
}

function createNewerIso(referenceIso) {
  const nowMs = Date.now();
  const refMs = referenceIso ? Date.parse(referenceIso) : NaN;
  const targetMs = !Number.isNaN(refMs) && nowMs <= refMs ? refMs + 1 : nowMs;
  return new Date(targetMs).toISOString();
}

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
  if (viewId === 'setup-view') {
    renderTopbar();
  }
}

function getActiveViewId() {
  for (const id of ['setup-view', 'loading-view', 'review-view', 'done-view']) {
    if (el[id] && !el[id].classList.contains('hidden')) {
      return id;
    }
  }
  return 'setup-view';
}

function updateStreakForToday(todayStr = getEffectiveTodayStr()) {
  const today = todayStr;
  if (state.meta.lastReviewDate === today) return;

  const yesterdayStr = addDays(today, -1);

  if (state.meta.lastReviewDate === yesterdayStr) {
    state.meta.streakCount = (state.meta.streakCount || 0) + 1;
  } else {
    state.meta.streakCount = 1;
  }
  state.meta.lastReviewDate = today;
  saveMeta(state.meta);
}

function renderTopbar() {
  const isSetupVisible = Boolean(el['setup-view'] && !el['setup-view'].classList.contains('hidden'));
  const remaining = state.dueQueue.length;
  if (isSetupVisible) {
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

  let pct;
  if (isSetupVisible) {
    pct = 0;
  } else if (remaining === 0 && state.sessionTotal === 0) {
    pct = 100;
  } else {
    const total = Math.max(state.sessionTotal, state.sessionReviewed + remaining, 1);
    pct = Math.min(100, Math.round((state.sessionReviewed / total) * 100));
  }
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
  const stack = getUndoStack();
  const last = stack[stack.length - 1];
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
  showView(state.dueQueue.length === 0 ? 'done-view' : 'review-view');
  renderTopbar();
  updateUndoUI();

  if (state.dueQueue.length === 0) {
    const summaryText = state.sessionReviewed > 0
      ? `本次完成了 ${state.sessionReviewed} 個單字。`
      : '今天沒有到期的單字，好好休息吧！';
    el['done-summary'].textContent = summaryText;
    return;
  }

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

  const mode = getCurrentMode();
  const todayStr = getEffectiveTodayStr();
  if (todayStr !== state.todayStr) {
    state.todayStr = todayStr;
    if (mode === 'github') {
      state.undoStacks.github = [];
    }
  }

  const currentWord = state.dueQueue[0];
  const hadPendingBefore = Object.prototype.hasOwnProperty.call(state.pending, currentWord.id);
  const previousPendingEntry = hadPendingBefore ? { ...state.pending[currentWord.id] } : null;

  const updatedWord = reviewWord(currentWord, outcome, todayStr, {
    intervals: state.settings.intervals,
  });

  // 立即更新記憶體與本機儲存（AC-04 保證關閉重開不遺失）
  applyWordUpdateInMemory(updatedWord);
  state.pending[updatedWord.id] = updatedWord;
  if (mode === 'github' && Object.prototype.hasOwnProperty.call(state.undoGuards, updatedWord.id)) {
    delete state.undoGuards[updatedWord.id];
    saveUndoGuards(state.undoGuards);
  }
  saveCachedWords(state.words, mode);
  savePendingChanges(state.pending, mode);

  const stack = getUndoStack(mode);
  stack.push({
    previousWord: { ...currentWord },
    reviewedWord: { ...updatedWord },
    hadPendingBefore,
    previousPendingEntry,
  });
  if (stack.length > 30) {
    stack.shift();
  }

  state.dueQueue.shift();
  state.sessionReviewed += 1;
  updateStreakForToday(todayStr);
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
    if (getCurrentMode() === 'github' && (getPendingCount() >= BATCH_SYNC_THRESHOLD || finishedSession)) {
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
  const mode = getCurrentMode();
  const stack = getUndoStack(mode);
  if (stack.length === 0 || state.isAnimating) return;
  stopSpeaking();

  const entry = stack.pop();
  const prev = entry.previousWord;
  const reviewedUpdatedAt = entry.reviewedWord ? entry.reviewedWord.updatedAt : null;

  // 若這個字在復原前已被另一台裝置更新（本機已同步到較新的遠端版本），不覆蓋並提示
  if (mode === 'github' && reviewedUpdatedAt) {
    const currentInMemory = state.words.find((w) => w.id === prev.id);
    if (
      currentInMemory
      && currentInMemory.updatedAt
      && Date.parse(currentInMemory.updatedAt) > Date.parse(reviewedUpdatedAt)
    ) {
      updateUndoUI();
      updateSyncIndicator();
      showToast(`「${prev.word}」已被其他裝置更新，未覆蓋遠端資料`, 4200);
      return;
    }
  }

  let restoredWord = prev;
  if (mode === 'github') {
    // GitHub 模式的復原一律帶新 updatedAt 放進待同步佇列並保留復原保護，不猜測遠端狀態
    restoredWord = {
      ...prev,
      updatedAt: createNewerIso(reviewedUpdatedAt),
    };
    applyWordUpdateInMemory(restoredWord);
    state.pending[prev.id] = restoredWord;
    if (reviewedUpdatedAt) {
      state.undoGuards[prev.id] = reviewedUpdatedAt;
      saveUndoGuards(state.undoGuards);
    }
  } else {
    applyWordUpdateInMemory(prev);
    if (entry.hadPendingBefore && entry.previousPendingEntry) {
      state.pending[prev.id] = entry.previousPendingEntry;
    } else {
      delete state.pending[prev.id];
    }
  }

  saveCachedWords(state.words, mode);
  savePendingChanges(state.pending, mode);

  // 放回清單前先移除同 id 卡片，避免重複出現
  state.dueQueue = state.dueQueue.filter((w) => w.id !== restoredWord.id);
  state.dueQueue.unshift(restoredWord);
  state.sessionReviewed = Math.max(0, state.sessionReviewed - 1);

  updateSyncIndicator();
  renderCurrentCard(true);
  showToast(`已復原「${prev.word}」`);
}

function rebuildQueueFromWords() {
  state.todayStr = getEffectiveTodayStr();
  state.dueQueue = getDueWords(state.words, state.todayStr);
  state.sessionTotal = state.dueQueue.length;
  state.sessionReviewed = 0;
  renderCurrentCard(true);
}

function refreshDueQueueAfterSync() {
  const prevToday = state.todayStr;
  state.todayStr = getEffectiveTodayStr();
  if (state.todayStr !== prevToday) {
    state.undoStacks.github = [];
  }
  const prevCurrent = state.dueQueue[0] || null;
  const prevQueueLen = state.dueQueue.length;

  state.dueQueue = getDueWords(state.words, state.todayStr);
  const nextCurrent = state.dueQueue[0] || null;

  const activeView = getActiveViewId();
  if (activeView !== 'review-view' && activeView !== 'done-view') {
    return;
  }

  const becameEmpty = prevQueueLen > 0 && state.dueQueue.length === 0;
  const becameNonEmpty = prevQueueLen === 0 && state.dueQueue.length > 0;
  const currentChanged = !prevCurrent || !nextCurrent
    || prevCurrent.id !== nextCurrent.id
    || JSON.stringify(prevCurrent) !== JSON.stringify(nextCurrent);

  if (becameEmpty || becameNonEmpty || currentChanged) {
    renderCurrentCard(false);
  } else {
    renderTopbar();
    updateUndoUI();
  }
}

async function syncNow({ silent = false } = {}) {
  if (getCurrentMode() === 'demo') {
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

  // 一律從 GitHub 專屬儲存讀取快照，確保不會混入其他模式資料
  const pendingSnapshot = { ...loadPendingChanges('github') };
  const undoGuardsSnapshot = { ...loadUndoGuards() };

  try {
    const {
      words: mergedWords,
      syncedIds,
      skippedUndoIds = [],
      conflictedUndoWords = [],
    } = await syncPendingToGitHub(token, pendingSnapshot, { undoGuards: undoGuardsSnapshot });

    // 完成時只讀寫 GitHub 專屬儲存，保留同步期間新增的真實複習結果
    const latestGithubPending = loadPendingChanges('github');
    const latestGithubUndoGuards = loadUndoGuards();
    for (const id of [...syncedIds, ...skippedUndoIds]) {
      if (
        latestGithubPending[id]
        && pendingSnapshot[id]
        && latestGithubPending[id].updatedAt === pendingSnapshot[id].updatedAt
      ) {
        delete latestGithubPending[id];
        delete latestGithubUndoGuards[id];
      }
    }
    savePendingChanges(latestGithubPending, 'github');
    saveUndoGuards(latestGithubUndoGuards);

    const updatedGithubWords = mergeWords(mergedWords, latestGithubPending);
    saveCachedWords(updatedGithubWords, 'github');

    state.meta.lastSyncAt = new Date().toISOString();
    saveMeta(state.meta);
    state.isSyncing = false;

    // 若等待同步回應期間使用者已切到範例模式，不得更動目前模式的記憶體狀態、清單與畫面
    if (getCurrentMode() !== 'github') {
      updateSyncIndicator();
      return true;
    }

    state.pending = latestGithubPending;
    state.undoGuards = latestGithubUndoGuards;
    state.words = updatedGithubWords;

    updateSyncIndicator();
    refreshDueQueueAfterSync();

    if (conflictedUndoWords.length > 0) {
      const names = conflictedUndoWords.map((c) => `「${c.word}」`).join('、');
      showToast(`${names}已被其他裝置更新，未覆蓋遠端資料`, 4200);
    } else if (!silent) {
      showToast(syncedIds.length > 0 ? `已同步 ${syncedIds.length} 筆複習結果` : '已與 GitHub 保持最新');
    }
    return true;
  } catch (err) {
    state.isSyncing = false;
    if (getCurrentMode() !== 'github') {
      updateSyncIndicator();
      return false;
    }
    updateSyncIndicator('error', '同步失敗');
    if (!silent) {
      showToast(err.message || '同步失敗，結果仍保存在本機', 4000);
    }
    return false;
  }
}

async function loadFromGitHub(token, { isInitialSetup = false, commitTokenOnSuccess = false } = {}) {
  const reqId = ++modeLoadSeq;
  showView('loading-view');
  el['loading-text'].textContent = '正在從 GitHub 讀取單字庫…';
  updateSyncIndicator('syncing', '讀取中…');

  try {
    // 一律讀取 GitHub 專屬的待同步佇列與復原保護，避免混入範例模式資料
    const pendingSnapshot = { ...loadPendingChanges('github') };
    const undoGuardsSnapshot = { ...loadUndoGuards() };
    const hasPending = Object.keys(pendingSnapshot).length > 0;
    let words;
    let conflictedUndoWords = [];

    if (hasPending) {
      const result = await syncPendingToGitHub(token, pendingSnapshot, { undoGuards: undoGuardsSnapshot });
      const latestGithubPending = loadPendingChanges('github');
      const latestGithubUndoGuards = loadUndoGuards();
      const resolvedIds = [...(result.syncedIds || []), ...(result.skippedUndoIds || [])];
      for (const id of resolvedIds) {
        if (
          latestGithubPending[id]
          && pendingSnapshot[id]
          && latestGithubPending[id].updatedAt === pendingSnapshot[id].updatedAt
        ) {
          delete latestGithubPending[id];
          delete latestGithubUndoGuards[id];
        }
      }
      savePendingChanges(latestGithubPending, 'github');
      saveUndoGuards(latestGithubUndoGuards);
      words = mergeWords(result.words, latestGithubPending);
      conflictedUndoWords = result.conflictedUndoWords || [];
    } else {
      const result = await fetchWordsFromGitHub(token);
      words = mergeWords(result.words, loadPendingChanges('github'));
    }

    saveCachedWords(words, 'github');
    state.meta.lastSyncAt = new Date().toISOString();
    saveMeta(state.meta);

    // 若等待回應期間已有更新的模式切換，不覆蓋新模式的畫面與狀態
    if (reqId !== modeLoadSeq) {
      return false;
    }

    if (commitTokenOnSuccess) {
      saveToken(token);
    }
    state.pending = loadPendingChanges('github');
    state.undoGuards = loadUndoGuards();
    state.words = words;
    state.meta.mode = 'github';
    saveMeta(state.meta);

    updateSyncIndicator();
    rebuildQueueFromWords();

    if (conflictedUndoWords.length > 0) {
      const names = conflictedUndoWords.map((c) => `「${c.word}」`).join('、');
      showToast(`${names}已被其他裝置更新，未覆蓋遠端資料`, 4200);
    } else if (isInitialSetup) {
      showToast(`連線成功，已載入 ${words.length} 筆單字`);
    }
    return true;
  } catch (err) {
    if (reqId !== modeLoadSeq) {
      return false;
    }
    const cached = loadCachedWords('github');
    if (!isInitialSetup && cached && cached.length > 0) {
      // 離線或暫時失敗時，仍可用本機快取 + 待同步資料繼續複習
      state.pending = loadPendingChanges('github');
      state.undoGuards = loadUndoGuards();
      state.meta.mode = 'github';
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
  const reqId = ++modeLoadSeq;
  showView('loading-view');
  el['loading-text'].textContent = '正在載入範例資料…';
  try {
    const res = await fetch('./samples/words.sample.json', { cache: 'no-store' });
    if (!res.ok) throw new Error(`無法讀取範例檔（HTTP ${res.status}）`);
    const sampleWords = await res.json();
    if (reqId !== modeLoadSeq) {
      return;
    }
    state.meta.mode = 'demo';
    saveMeta(state.meta);

    // 範例模式使用完全獨立的快取與待同步佇列，不碰 GitHub 真實資料
    state.pending = loadPendingChanges('demo');
    const cached = loadCachedWords('demo');
    const isSameDemo = cached && cached.length === sampleWords.length
      && cached.every((w) => String(w.id || '').startsWith('sample'));
    state.words = isSameDemo ? mergeWords(cached, state.pending) : mergeWords(sampleWords, state.pending);
    saveCachedWords(state.words, 'demo');

    updateSyncIndicator();
    rebuildQueueFromWords();
    showToast('已載入 3 筆範例資料（不同步 GitHub）');
  } catch (err) {
    if (reqId !== modeLoadSeq) {
      return;
    }
    showView('setup-view');
    showToast(err.message || '載入範例資料失敗', 3500);
  }
}

async function handleReturnToForeground() {
  const startMode = getCurrentMode();
  const currentToday = getEffectiveTodayStr();
  if (currentToday === state.todayStr) return;

  const activeView = getActiveViewId();
  state.todayStr = currentToday;
  if (startMode === 'github') {
    state.undoStacks.github = [];
  }
  if (activeView === 'setup-view' || activeView === 'loading-view') {
    return;
  }

  if (startMode === 'github' && getToken()) {
    await syncNow({ silent: true });
    if (getCurrentMode() !== 'github') return;
  }
  if (getCurrentMode() !== startMode) return;
  rebuildQueueFromWords();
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
      await loadFromGitHub(token, { isInitialSetup: true, commitTokenOnSuccess: true });
    } catch (err) {
      showView('setup-view');
      updateSyncIndicator();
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
    if (getCurrentMode() === 'demo') {
      clearPendingChanges('demo');
      clearCachedWords('demo');
      state.pending = {};
      state.undoStacks.demo = [];
      await loadDemoSamples();
      return;
    }
    const ok = await syncNow({ silent: false });
    if (ok && getCurrentMode() === 'github') rebuildQueueFromWords();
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
    const previousView = getActiveViewId();
    closeSettings();
    try {
      await loadFromGitHub(token, { isInitialSetup: true, commitTokenOnSuccess: true });
    } catch (err) {
      showView(previousView);
      updateSyncIndicator();
      showToast(err.message || '連線失敗，已保留原權杖', 4000);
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

  // 離開畫面時自動將待同步結果寫回 GitHub；回到前景若日期已變，先同步再重建今日清單
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && getCurrentMode() === 'github' && getPendingCount() > 0) {
      syncNow({ silent: true });
    } else if (document.visibilityState === 'visible') {
      handleReturnToForeground();
    }
  });

  window.addEventListener('pageshow', () => {
    handleReturnToForeground();
  });

  window.addEventListener('pagehide', () => {
    if (getCurrentMode() === 'github' && getPendingCount() > 0) {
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
