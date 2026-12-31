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
  isSameReviewState,
  mergeWords,
  reviewWord,
} from './scheduler.js';
import {
  clearAddDraft,
  clearCachedWords,
  clearPendingBases,
  clearPendingChanges,
  clearToken,
  getCachedExampleTranslation,
  getToken,
  loadAddDraft,
  loadCachedWords,
  loadMeta,
  loadPendingBases,
  loadPendingChanges,
  loadPendingOwnReviews,
  loadSettings,
  loadUndoGuards,
  saveAddDraft,
  saveCachedExampleTranslation,
  saveCachedWords,
  saveMeta,
  savePendingBases,
  savePendingChanges,
  savePendingOwnReviews,
  saveSettings,
  saveToken,
  saveUndoGuards,
} from './storage.js';
import { fetchWordsFromGitHub, syncPendingToGitHub } from './github.js';
import { renderMarkdown } from './markdown.js';
import { createAudioManager, isAnyPronunciationSupported, normalizeAudioText } from './audio.js';
import { playCompleteSound, playForgotSound, playRememberSound, prepareSounds } from './sound.js';
import {
  POS_OPTIONS,
  applyWordEdit,
  cleanWordText,
  createNewWord,
  extractEditableSnapshot,
  findDuplicateWord,
  hasEditableChanges,
  normalizePosList,
  normalizeWordForCompare,
  resetWordForReview,
} from './word-form.js';
import {
  buildAutofillStatusMessage,
  computeAutofillPatch,
  lookupWordAutofill,
} from './autofill.js';
import { translateExampleText, translateSingleSentence } from './translate.js';
import {
  MAX_MANUAL_PHRASE_WORDS,
  extractExampleSentenceLines,
  findExistingWordForLookup,
  findPhrasesAtWord,
  formatLookupErrorMessage,
  groupExampleLines,
  lookupInflections,
  lookupManualPhraseRange,
  lookupSingleWord,
  splitExampleRawLines,
  tokenizeExampleLine,
} from './word-lookup.js';
import {
  createSentenceNotesManager,
  findNotePhrasesAtWord,
  findNotePhrasesInChunk,
} from './sentence-notes.js';
import {
  createSensesManager,
  shouldShowSensesPendingHint,
} from './senses.js';
import {
  createPicturesManager,
  getPictureAssetUrl,
} from './pictures.js';
import {
  REPORT_KINDS,
  REPORT_MAX_COMMENT_LENGTH,
  buildMarksFromSelection,
  buildReportSections,
  createReportPayload,
  createReportsManager,
  extractSeenSnapshot,
} from './reports.js';
import {
  clampPlantLevel,
  computeDoneGardenData,
  computeFrontWordFontSizePx,
  pickFlowerColor,
  renderPlantSvg,
  renderSkySvg,
} from './plant.js';
import { getQuizCandidates } from './quiz.js';
import { createQuizView } from './quiz-view.js';
import {
  SEARCH_BATCH_SIZE,
  buildSearchIndex,
  formatMeaningPreview,
  normalizeSearchText,
  searchWords,
} from './search.js';

const BATCH_SYNC_THRESHOLD = 10;
const REVIEW_INPUT_GUARD_MS = 400;
const ADD_SAVE_GUARD_MS = 400;
const SEARCH_ROW_INPUT_GUARD_MS = 400;
const ALL_VIEW_IDS = ['setup-view', 'loading-view', 'review-view', 'done-view', 'quiz-view', 'search-view', 'word-form-view', 'report-view'];

function createEmptyAutofillDraftData() {
  return {
    sourceWordKey: null,
    autoFields: [],
    pickedExample: null,
    exampleCandidates: [],
  };
}

function createEmptyAddDraft() {
  return {
    word: '',
    pos: [],
    meaning: '',
    example: '',
    similar: '',
    note: '',
    moreExpanded: false,
    autofill: createEmptyAutofillDraftData(),
  };
}

function createEmptyAutofillState() {
  return {
    sourceWordKey: null,
    autoFields: new Set(),
    pickedExample: null,
    exampleCandidates: [],
    statusMessage: '',
    statusTone: 'info',
  };
}

function createAutofillStateFromDraft(draft) {
  const af = createEmptyAutofillState();
  const saved = draft && draft.autofill;
  if (!saved || typeof saved !== 'object') return af;
  if (typeof saved.sourceWordKey === 'string' && saved.sourceWordKey.trim()) {
    af.sourceWordKey = saved.sourceWordKey.trim();
  }
  if (Array.isArray(saved.autoFields)) {
    for (const field of saved.autoFields) {
      if (['pos', 'meaning', 'example', 'similar'].includes(field)) {
        af.autoFields.add(field);
      }
    }
  }
  if (typeof saved.pickedExample === 'string' && saved.pickedExample) {
    af.pickedExample = saved.pickedExample;
  }
  if (Array.isArray(saved.exampleCandidates)) {
    af.exampleCandidates = saved.exampleCandidates.filter((s) => typeof s === 'string' && s);
  }
  return af;
}

function serializeAutofillState(af) {
  if (!af) return createEmptyAutofillDraftData();
  return {
    sourceWordKey: af.sourceWordKey || null,
    autoFields: Array.from(af.autoFields || []),
    pickedExample: af.pickedExample || null,
    exampleCandidates: Array.isArray(af.exampleCandidates) ? [...af.exampleCandidates] : [],
  };
}

const initialMeta = loadMeta();
// 已有權杖時，重開 App 一律回到自己的單字庫，不停在範例模式（T-005）
if (initialMeta.mode === 'demo' && getToken()) {
  initialMeta.mode = 'github';
  saveMeta(initialMeta);
}
const initialAddDrafts = {
  github: loadAddDraft('github') || createEmptyAddDraft(),
  demo: loadAddDraft('demo') || createEmptyAddDraft(),
};
const state = {
  words: [],
  dueQueue: [],
  sessionTotal: 0,
  sessionReviewed: 0,
  renderedCardId: null,
  isFlipped: false,
  isAnimating: false,
  // T-016：本次開啟 App 期間連續「記得」的張數；換日或切換模式時歸零並換一個 epoch
  rememberStreak: 0,
  streakContext: '',
  streakEpoch: 0,
  reviewInputGuardUntil: 0,
  addSaveGuardUntil: 0,
  searchInputGuardUntil: 0,
  pending: loadPendingChanges(initialMeta.mode),
  pendingBases: initialMeta.mode === 'github' ? loadPendingBases() : {},
  pendingOwnReviews: initialMeta.mode === 'github' ? loadPendingOwnReviews() : {},
  undoGuards: initialMeta.mode === 'github' ? loadUndoGuards() : {},
  settings: loadSettings(),
  meta: initialMeta,
  undoStacks: {
    github: [],
    demo: [],
  },
  syncStatus: 'idle', // idle | synced | pending | syncing | error | demo
  isSyncing: false,
  isExitingDemo: false,
  syncQueued: false,
  preserveDueOrderOnNextSync: false,
  preserveDueOrderOnQueuedSync: false,
  isSavingWord: false,
  needsQueueRebuildOnToday: false,
  wordFormMode: 'add', // add | edit
  editReturnTarget: 'today', // today | search
  editingWordId: null,
  editingOriginalSnapshot: null,
  editReturnSenseState: null,
  pendingDiscardAction: null,
  searchQuery: '',
  searchScrollTop: 0,
  searchResults: [],
  searchRenderedCount: 0,
  searchIndex: null,
  searchIndexSource: null,
  searchIndexVersion: 0,
  wordsVersion: 0,
  isSearchComposing: false,
  pendingBackScrollReset: false,
  lastLoadFailed: false,
  addDrafts: initialAddDrafts,
  addDraftDirtyInMemory: {
    github: false,
    demo: false,
  },
  addDraft: initialAddDrafts[initialMeta.mode === 'demo' ? 'demo' : 'github'],
  autofillRequestSeq: 0,
  autofillAbortController: null,
  addAutofillStates: {
    github: createAutofillStateFromDraft(initialAddDrafts.github),
    demo: createAutofillStateFromDraft(initialAddDrafts.demo),
  },
  editAutofillState: createEmptyAutofillState(),
  quickAddReturnCardId: null,
  quickAddReturnScrollTop: 0,
  quickAddReturnExampleStates: null,
  quickAddReturnSenseState: null,
  quickAddOriginalSnapshot: null,
  quickAddAutofillState: createEmptyAutofillState(),
  lookupOpen: false,
  lookupRequestSeq: 0,
  lookupAbortController: null,
  lookupCardId: null,
  lookupLineIndex: null,
  lookupStartWordIndex: null,
  lookupEndWordIndex: null,
  lookupPhraseSelecting: false,
  lookupExampleLines: [],
  lookupLastTriggerEl: null,
  suppressWordClickUntil: 0,
  translationRequestSeq: 0,
  translationAbortController: null,
  translationExpanded: false,
  translationCanCollapse: false,
  selectedPos: [],
  extraPosOptions: [],
  todayStr: getTodayDateStr(),
  lastNonLoadingView: 'setup-view',
  tokenEpoch: 0,
  activeModeLoad: null,
  pendingInitialGithubReload: false,
  activeSpeakBtn: null,
  speakingLineIndex: null,
  speakFeedbackSeq: 0,
  activeSenses: null,
  activeSensesSignature: '',
  senseCardId: null,
  senseIndex: 0,
  senseRevealed: new Set(),
  senseLineStates: new Map(),
  pendingSensesRefresh: false,
  backDisplayedWord: null,
  pendingBackCardRefresh: false,
  targetHighlightSeq: 0,
  suppressCardFlipUntil: 0,
  suppressBackClicksUntil: 0,
  revealTouchGuardUntil: 0,
  reportReturnTouchGuardUntil: 0,
  lastSenseNextClickAt: 0,
  todayReturnSnapshot: null,
  renderedBackPicsKey: '',
  renderedCardPicsList: [],
  pendingPicturesRefresh: false,
  renderedReportedBadgeKey: '',
  pendingReportedBadgeRefresh: false,
  reportWord: null,
  reportSeen: null,
  reportSections: [],
  reportSelectedSegments: new Set(),
  reportSelectedKinds: new Set(),
  reportExpandedSections: new Set(),
  reportComment: '',
  reportReturnSnapshot: null,
  reportPendingDiscardAction: null,
  reportFocusBeforeDiscard: null,
  isSubmittingReport: false,
};

const SENSE_DOUBLE_CLICK_GUARD_MS = 350;
const REPORT_RETURN_TOUCH_GUARD_MS = 700;
const REVEAL_BTN_TEXT_WITH_EXAMPLE = '先看例句猜猜看，再點這裡看意思';
const REVEAL_BTN_TEXT_NO_EXAMPLE = '先想想看，再點這裡看意思';

let modeLoadSeq = 0;
let activeTokenSaveSeq = 0;
const audioManager = createAudioManager();
const notesManager = createSentenceNotesManager();
const sensesManager = createSensesManager();
const picturesManager = createPicturesManager();
let quizView = null;
const reportsManager = createReportsManager();

function recordPendingBaseIfFirstChange(wordId, baseWord, mode = getCurrentMode()) {
  if (mode !== 'github' || !wordId || !baseWord) return;
  if (Object.prototype.hasOwnProperty.call(state.pending, wordId)) return;
  if (Object.prototype.hasOwnProperty.call(state.pendingBases, wordId)) return;
  try {
    state.pendingBases[wordId] = JSON.parse(JSON.stringify(baseWord));
    savePendingBases(state.pendingBases);
  } catch {
    // ignore
  }
}

function recordPendingOwnReview(wordId, reviewObj, mode = getCurrentMode()) {
  if (mode !== 'github' || !wordId || !reviewObj) return;
  const snap = {
    level: reviewObj.level,
    due: reviewObj.due,
    lastReviewed: reviewObj.lastReviewed,
  };
  const existing = Array.isArray(state.pendingOwnReviews[wordId]) ? state.pendingOwnReviews[wordId] : [];
  if (!existing.some((item) => isSameReviewState(item, snap))) {
    state.pendingOwnReviews[wordId] = [...existing, snap];
    savePendingOwnReviews(state.pendingOwnReviews);
  }
}

/**
 * PR #26 F3：本機同步合併產生較新的 updatedAt 且保留本機複習狀態時，
 * 1. 更新 undoStacks.github 對應紀錄的 reviewedWord.updatedAt，讓合併後仍可復原並保留遠端新內容；
 * 2. 若同步傳送中已按復原，同步推進 undoGuards[id] 與 pending[id].updatedAt，避免把自己的合併當成他機更新。
 */
function reconcileUndoAfterSync(mergedWords, pendingSnapshot, syncedIds, latestPending, latestUndoGuards) {
  if (!Array.isArray(mergedWords) || !Array.isArray(syncedIds) || syncedIds.length === 0) return;
  const mergedById = new Map(mergedWords.map((w) => [w && w.id, w]));

  for (const id of syncedIds) {
    const sentWord = pendingSnapshot[id];
    const mergedWord = mergedById.get(id);
    if (!sentWord || !mergedWord || !mergedWord.updatedAt) continue;
    if (!isSameReviewState(mergedWord, sentWord)) continue;

    // 1. 更新記憶體中的復原紀錄時間戳
    for (const entry of state.undoStacks.github) {
      if (
        entry
        && entry.reviewedWord
        && entry.reviewedWord.id === id
        && entry.reviewedWord.updatedAt === sentWord.updatedAt
        && isSameReviewState(mergedWord, entry.reviewedWord)
      ) {
        entry.reviewedWord = { ...entry.reviewedWord, updatedAt: mergedWord.updatedAt };
      }
    }

    // 2. 同步進行中若已按下復原，推進 undoGuard 與待同步復原時間戳，同時保留原本基準與自有複習紀錄
    if (latestUndoGuards && latestUndoGuards[id] === sentWord.updatedAt) {
      latestUndoGuards[id] = mergedWord.updatedAt;
      if (latestPending && latestPending[id]) {
        const curTs = latestPending[id].updatedAt ? Date.parse(latestPending[id].updatedAt) : NaN;
        const mergedTs = Date.parse(mergedWord.updatedAt);
        if (Number.isNaN(curTs) || (!Number.isNaN(mergedTs) && curTs <= mergedTs)) {
          latestPending[id] = {
            ...latestPending[id],
            updatedAt: createNewerIso(mergedWord.updatedAt),
          };
        }
      }
    }
  }
}

async function syncReportsAfterMainSync(token, expectedEpoch = state.tokenEpoch) {
  if (!token || getCurrentMode() !== 'github' || expectedEpoch !== state.tokenEpoch) return;
  if (state.isSyncing) return;
  try {
    await reportsManager.flushPendingReports(token);
    if (expectedEpoch !== state.tokenEpoch || getCurrentMode() !== 'github') return;
    const listRes = await reportsManager.refreshOpenReportsList(token);
    if (expectedEpoch !== state.tokenEpoch || getCurrentMode() !== 'github') return;
    if (listRes && listRes.changed) {
      refreshCurrentCardReportedBadge();
    }
  } catch {
    // 永不讓回報同步影響主流程
  }
}

function refreshSensesInBackground(token) {
  if (getCurrentMode() !== 'github') return;
  const reqToken = token || getToken();
  if (!reqToken) return;
  sensesManager.refresh(reqToken, {
    onUpdated: () => {
      if (getCurrentMode() === 'github' && getToken() === reqToken) {
        refreshCurrentCardSenses();
      }
    },
  }).catch(() => {});
}

function prefetchUpcomingPictures() {
  if (!Array.isArray(state.dueQueue) || state.dueQueue.length === 0) return;
  picturesManager.prefetchCards(state.dueQueue, getCurrentMode());
}

function refreshPicturesInBackground(token) {
  if (getCurrentMode() !== 'github') return;
  const reqToken = token || getToken();
  if (!reqToken) return;
  picturesManager.refresh(reqToken, {
    onUpdated: () => {
      if (getCurrentMode() === 'github' && getToken() === reqToken) {
        prefetchUpcomingPictures();
        refreshCurrentCardPictures();
      }
    },
  }).catch(() => {});
}

function prefetchUpcomingNotes() {
  const mode = getCurrentMode();
  if (mode === 'demo') return;
  const token = getToken();
  if (!token || !Array.isArray(state.dueQueue) || state.dueQueue.length === 0) return;
  const targetCardId = state.dueQueue[0]?.id || null;
  notesManager.prefetchCards(state.dueQueue, {
    token,
    mode,
    onUpdated: () => {
      if (
        getCurrentMode() === 'github'
        && targetCardId
        && state.dueQueue[0]?.id === targetCardId
        && state.renderedCardId === targetCardId
      ) {
        refreshCurrentCardExampleNotes();
      }
    },
  }).catch(() => {});
}

function refreshNotesManifestAndPrefetch(token) {
  if (!token || getCurrentMode() !== 'github') return;
  notesManager.refreshManifest(token)
    .then(() => {
      if (getCurrentMode() === 'github' && getToken() === token) {
        prefetchUpcomingNotes();
      }
    })
    .catch(() => {});
}

function hasValidActiveModeLoad() {
  return Boolean(
    state.activeModeLoad
    && state.activeModeLoad.reqId === modeLoadSeq
    && state.activeModeLoad.tokenEpoch === state.tokenEpoch,
  );
}

function restoreCurrentModeView() {
  if (getCurrentMode() === 'demo') {
    const view = state.lastNonLoadingView && state.lastNonLoadingView !== 'setup-view' && state.lastNonLoadingView !== 'loading-view'
      ? state.lastNonLoadingView
      : (state.dueQueue.length > 0 ? 'review-view' : 'done-view');
    showView(view);
    return;
  }
  if (!getToken()) {
    showView('setup-view');
    return;
  }
  if (state.words.length > 0) {
    const view = state.lastNonLoadingView && state.lastNonLoadingView !== 'setup-view' && state.lastNonLoadingView !== 'loading-view'
      ? state.lastNonLoadingView
      : (state.dueQueue.length > 0 ? 'review-view' : 'done-view');
    showView(view);
    return;
  }
  showView('setup-view');
}

function stopAllAudio() {
  state.speakFeedbackSeq += 1;
  audioManager.stop();
  clearSpeakingButtonState();
}

function prefetchUpcomingAudio() {
  const mode = getCurrentMode();
  const token = getToken();
  if (mode !== 'github' || !token || state.settings.accent !== 'en-US') {
    audioManager.cancelPrefetch();
    return;
  }
  if (!Array.isArray(state.dueQueue) || state.dueQueue.length === 0) return;
  audioManager.prefetchCards(state.dueQueue, {
    token,
    mode,
    accent: state.settings.accent,
  });
}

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
    'app', 'demo-banner', 'demo-exit-btn',
    'remaining-badge', 'streak-badge', 'sync-status-btn', 'sync-status-text',
    'settings-open-btn', 'progress-track', 'progress-fill', 'progress-segments', 'toast',
    'setup-view', 'setup-form', 'setup-token-input', 'setup-toggle-token',
    'setup-error', 'setup-submit-btn', 'setup-demo-btn',
    'loading-view', 'loading-text',
    'review-view', 'flashcard', 'card-front', 'card-back',
    'front-sky', 'front-plant', 'back-plant-stage', 'back-sky', 'back-plant', 'back-pics',
    'front-level', 'front-due', 'front-word', 'front-sense-count', 'front-pos', 'front-speak-btn',
    'back-word', 'back-pos', 'back-level', 'back-report-btn', 'back-edit-btn', 'back-speak-word-btn',
    'back-reported-badge',
    'back-sense-nav', 'back-sense-label', 'back-sense-tabs', 'back-sense-pos',
    'back-senses-pending-hint', 'back-sense-reveal-btn',
    'back-meaning', 'back-example-section', 'back-example-header', 'back-example', 'back-example-translation',
    'back-translate-example-btn', 'back-sense-next-wrap', 'back-sense-next-btn',
    'back-similar-section', 'back-similar',
    'back-note-section', 'back-note',
    'back-detail-section', 'back-detail',
    'word-lookup-panel', 'lookup-panel-title', 'lookup-select-phrase-btn', 'lookup-close-btn', 'lookup-panel-body',
    'undo-btn', 'undo-label', 'forgot-btn', 'forgot-hint', 'remember-btn', 'remember-hint',
    'done-view', 'done-garden', 'done-title', 'done-summary', 'done-streak', 'done-undo-btn', 'done-sync-btn', 'done-quiz-btn', 'quiz-view',
    'search-view', 'search-input', 'search-status', 'search-results-scroll',
    'search-intro', 'search-total-count', 'search-results-list',
    'search-empty-state', 'search-empty-text', 'search-add-word-btn', 'search-load-more-btn',
    'word-form-view', 'word-form-title', 'word-form-subtitle', 'word-form',
    'word-form-word', 'word-form-autofill-btn', 'word-form-autofill-status', 'word-form-error',
    'word-form-more-toggle', 'word-form-more-toggle-text', 'word-form-more-fields',
    'word-form-pos-autofill-badge', 'word-form-meaning-autofill-badge',
    'word-form-example-autofill-badge', 'word-form-similar-autofill-badge',
    'word-form-example-picker', 'word-form-example-list',
    'word-form-pos-group', 'word-form-meaning', 'word-form-example',
    'word-form-similar', 'word-form-note',
    'word-form-detail-group', 'word-form-detail',
    'word-form-discard-banner', 'word-form-discard-stay-btn', 'word-form-discard-confirm-btn',
    'word-form-cancel-btn', 'word-form-save-btn',
    'word-form-reset-section', 'word-form-reset-btn',
    'word-form-reset-banner', 'word-form-reset-text',
    'word-form-reset-cancel-btn', 'word-form-reset-confirm-btn',
    'report-view', 'report-title', 'report-cancel-btn',
    'report-discard-banner', 'report-discard-stay-btn', 'report-discard-confirm-btn',
    'report-scroll', 'report-sections', 'report-kinds-group',
    'report-comment', 'report-comment-count', 'report-submit-btn',
    'bottom-nav', 'nav-today-btn', 'nav-search-btn', 'nav-add-btn',
    'settings-modal', 'settings-close-btn',
    'settings-mode-label', 'settings-pending-label', 'settings-last-sync-label',
    'settings-token-input', 'settings-toggle-token',
    'settings-save-token-btn', 'settings-sync-now-btn',
    'settings-demo-btn', 'settings-clear-token-btn',
    'settings-demo-confirm-banner', 'settings-demo-cancel-btn', 'settings-demo-confirm-btn',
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

function shouldAnimate() {
  if (!state.settings.animations) return false;
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    try {
      if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        return false;
      }
    } catch {
      // ignore
    }
  }
  return true;
}

function applyAnimationPreference() {
  document.documentElement.dataset.animations = state.settings.animations ? 'on' : 'off';
}

function mountSkyBackgrounds() {
  const skyMarkup = renderSkySvg();
  if (el['front-sky']) {
    el['front-sky'].innerHTML = skyMarkup;
  }
  if (el['back-sky']) {
    el['back-sky'].innerHTML = skyMarkup;
  }
}

function updateSkyState(viewId = getActiveViewId()) {
  const hasSky = viewId === 'review-view';
  if (el.app?.dataset) {
    el.app.dataset.sky = hasSky ? 'on' : 'off';
    el.app.dataset.view = viewId;
    el.app.dataset.flipped = hasSky && state.isFlipped ? 'true' : 'false';
  }
  if (document.documentElement?.dataset) {
    document.documentElement.dataset.sky = hasSky ? 'on' : 'off';
  }
}

function getPendingCount() {
  return Object.keys(state.pending).length;
}

function hideDemoSwitchConfirm() {
  if (el['settings-demo-confirm-banner']) {
    el['settings-demo-confirm-banner'].classList.add('hidden');
  }
}

function updateDemoBanner(viewId = getActiveViewId()) {
  const showBanner = getCurrentMode() === 'demo'
    && viewId !== 'setup-view'
    && viewId !== 'loading-view';
  if (el['demo-banner']) {
    el['demo-banner'].classList.toggle('hidden', !showBanner);
  }
  if (el.app) {
    el.app.dataset.mode = showBanner ? 'demo' : 'github';
  }
}

function updateSyncIndicator(overrideState, overrideText) {
  const count = getPendingCount();
  let visualState = overrideState;
  let text = overrideText;

  if (!visualState) {
    if (state.meta.mode === 'demo') {
      visualState = 'demo';
      text = '範例模式';
    } else if (!getToken()) {
      visualState = 'idle';
      text = '未連線';
    } else if (state.isSyncing) {
      visualState = 'syncing';
      text = '同步中…';
    } else if (count > 0) {
      visualState = 'pending';
      text = `待同步 ${count}`;
    } else if (state.lastLoadFailed || (getActiveViewId() === 'setup-view' && state.words.length === 0)) {
      visualState = 'error';
      text = '連線失敗';
    } else {
      visualState = 'synced';
      text = '已同步';
    }
  }

  state.syncStatus = visualState;
  el['sync-status-btn'].dataset.state = visualState;
  el['sync-status-btn'].title = state.meta.mode === 'demo' ? '點擊回到我的單字庫' : '點擊立即同步';
  el['sync-status-text'].textContent = text;
  updateDemoBanner();
  updateSettingsSyncSummary();
}

function updateSettingsSyncSummary() {
  if (!el['settings-mode-label']) return;
  const isDemo = state.meta.mode === 'demo';
  el['settings-mode-label'].textContent = isDemo
    ? '模式：範例資料（不同步 GitHub）'
    : '模式：GitHub 同步（Evan717717/vocab-data）';
  el['settings-pending-label'].textContent = `待同步筆數：${getPendingCount()} 筆`;
  el['settings-last-sync-label'].textContent = state.meta.lastSyncAt
    ? `上次同步：${new Date(state.meta.lastSyncAt).toLocaleString('zh-TW', { hour12: false })}`
    : '上次同步：尚未同步';
  if (el['settings-demo-btn']) {
    el['settings-demo-btn'].textContent = isDemo ? '回到我的單字庫' : '切換範例資料';
  }
  if (isDemo) {
    hideDemoSwitchConfirm();
  }
}

function updateBottomNav(viewId) {
  if (!el['bottom-nav']) return;
  const shouldHide = viewId === 'setup-view' || viewId === 'loading-view';
  el['bottom-nav'].classList.toggle('hidden', shouldHide);
  if (shouldHide) return;

  const isSearchActive = viewId === 'search-view'
    || (viewId === 'word-form-view' && state.wordFormMode === 'edit' && state.editReturnTarget === 'search');
  const isAddActive = viewId === 'word-form-view' && state.wordFormMode === 'add';
  const isTodayActive = !isSearchActive && !isAddActive;

  const setNavActive = (btn, active) => {
    if (!btn) return;
    btn.classList.toggle('active', active);
    if (active) {
      btn.setAttribute('aria-current', 'page');
    } else {
      btn.removeAttribute?.('aria-current');
    }
  };

  setNavActive(el['nav-today-btn'], isTodayActive);
  setNavActive(el['nav-search-btn'], isSearchActive);
  setNavActive(el['nav-add-btn'], isAddActive);
}

function showView(viewId) {
  // T-018：離開小考畫面就結束小考（進度只放記憶體），之後也不會自動回到小考
  if (viewId !== 'quiz-view') {
    quizView?.stop();
  }
  if (viewId !== 'loading-view' && viewId !== 'quiz-view') {
    state.lastNonLoadingView = viewId;
  }
  if (viewId !== 'review-view') {
    closeWordLookupPanel({ stopAudio: false });
    stopAllAudio();
  }
  for (const id of ALL_VIEW_IDS) {
    if (el[id]) {
      el[id].classList.toggle('hidden', id !== viewId);
    }
  }
  updateSkyState(viewId);
  updateBottomNav(viewId);
  updateDemoBanner(viewId);
  if (viewId === 'setup-view') {
    renderTopbar();
  }
}

function getActiveViewId() {
  for (const id of ALL_VIEW_IDS) {
    if (el[id] && !el[id].classList.contains('hidden')) {
      return id;
    }
  }
  return 'setup-view';
}

function isValidStreakDate(dateStr, todayStr = getTodayDateStr()) {
  if (typeof dateStr !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    return false;
  }
  return dateStr <= todayStr;
}

function updateStreakForToday(todayStr = getEffectiveTodayStr()) {
  // 範例模式不可讀寫真實的連續天數與最後複習日期（PR #10 Review #1）
  if (getCurrentMode() === 'demo') return;

  const today = todayStr;
  const lastDate = state.meta.lastReviewDate;

  // 若裝置先前被寫入晚於今天的未來日期，視為無效日期，從 1 開始
  if (!isValidStreakDate(lastDate, today)) {
    state.meta.streakCount = 1;
    state.meta.lastReviewDate = today;
    saveMeta(state.meta);
    return;
  }

  if (lastDate === today) return;

  const yesterdayStr = addDays(today, -1);

  if (lastDate === yesterdayStr) {
    state.meta.streakCount = (state.meta.streakCount || 0) + 1;
  } else {
    state.meta.streakCount = 1;
  }
  state.meta.lastReviewDate = today;
  saveMeta(state.meta);
}

/** T-016：模式（範例／正式）或日期變了就把連續記得歸零；之前的復原紀錄不再帶回舊次數。 */
function syncRememberStreakContext() {
  const context = `${getCurrentMode()}|${getEffectiveTodayStr()}`;
  if (context === state.streakContext) return;
  state.streakContext = context;
  state.streakEpoch += 1;
  state.rememberStreak = 0;
}

function renderTopbar() {
  syncRememberStreakContext();
  const isSetupVisible = Boolean(el['setup-view'] && !el['setup-view'].classList.contains('hidden'));
  const remaining = state.dueQueue.length;
  if (isSetupVisible) {
    el['remaining-badge'].textContent = '單字複習';
  } else if (remaining > 0) {
    el['remaining-badge'].textContent = `今日剩 ${remaining} 張`;
  } else {
    el['remaining-badge'].textContent = '今日已完成';
  }

  const showRealStreak = getCurrentMode() !== 'demo'
    && state.meta.streakCount > 0
    && (!state.meta.lastReviewDate || isValidStreakDate(state.meta.lastReviewDate, getTodayDateStr()));
  if (showRealStreak) {
    const streakLabel = `連續 ${state.meta.streakCount} 天`;
    el['streak-badge'].textContent = streakLabel;
    el['streak-badge'].classList.remove('hidden');
    if (el['done-streak']) {
      el['done-streak'].textContent = `已${streakLabel}複習`;
      el['done-streak'].classList.remove('hidden');
    }
  } else {
    el['streak-badge'].classList.add('hidden');
    if (el['done-streak']) {
      el['done-streak'].textContent = '';
      el['done-streak'].classList.add('hidden');
    }
  }

  let pct;
  let totalForProgress = 0;
  if (isSetupVisible) {
    pct = 0;
    totalForProgress = 0;
  } else if (remaining === 0 && state.sessionTotal === 0) {
    pct = 100;
    totalForProgress = 0;
  } else {
    totalForProgress = Math.max(state.sessionTotal, state.sessionReviewed + remaining, 1);
    pct = Math.min(100, Math.round((state.sessionReviewed / totalForProgress) * 100));
  }
  el['progress-fill'].style.width = `${pct}%`;
  el['progress-track'].setAttribute('aria-valuenow', String(pct));

  const useSegmented = !isSetupVisible && totalForProgress > 0 && totalForProgress <= 20;
  if (el['progress-track']?.dataset) {
    el['progress-track'].dataset.style = useSegmented ? 'segmented' : 'bar';
  }
  if (el['progress-segments']) {
    el['progress-segments'].innerHTML = '';
    if (useSegmented) {
      const doneCount = remaining === 0
        ? totalForProgress
        : Math.min(state.sessionReviewed, totalForProgress);
      for (let i = 0; i < totalForProgress; i += 1) {
        const seg = document.createElement('span');
        seg.className = i < doneCount ? 'progress-seg done' : 'progress-seg';
        el['progress-segments'].appendChild(seg);
      }
      el['progress-segments'].classList.remove('hidden');
    } else {
      el['progress-segments'].classList.add('hidden');
    }
  }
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

function updateDecisionHints(word) {
  if (!word) return;
  const nextLevel = Math.min(Math.max(Number(word.level) || MIN_ACTIVE_LEVEL, MIN_ACTIVE_LEVEL) + 1, MAX_LEVEL);
  const nextDays = state.settings.intervals[nextLevel] ?? DEFAULT_INTERVALS[nextLevel];
  const forgotDays = state.settings.intervals[MIN_ACTIVE_LEVEL] ?? DEFAULT_INTERVALS[MIN_ACTIVE_LEVEL];
  el['remember-hint'].textContent = `Lv.${nextLevel}・${nextDays} 天後`;
  el['forgot-hint'].textContent = `回 Lv.2・${forgotDays} 天後`;
}

function resetExampleTranslationUI() {
  state.translationRequestSeq += 1;
  if (state.translationAbortController) {
    try {
      state.translationAbortController.abort();
    } catch {
      // ignore
    }
    state.translationAbortController = null;
  }
  state.translationExpanded = false;
  state.translationCanCollapse = false;
  if (el['back-example-translation']) {
    el['back-example-translation'].innerHTML = '';
    el['back-example-translation'].classList.add('hidden');
  }
  if (el['back-translate-example-btn']) {
    el['back-translate-example-btn'].textContent = '翻譯';
    el['back-translate-example-btn'].setAttribute('aria-expanded', 'false');
    el['back-translate-example-btn'].disabled = false;
  }
}

function isRetryableTranslationFailure(item) {
  return Boolean(item && !item.ok && item.reason !== 'too_long');
}

function renderExampleTranslationBox(results, { loading = false } = {}) {
  const container = el['back-example-translation'];
  if (!container) return;
  container.innerHTML = '';

  if (loading) {
    const p = document.createElement('p');
    p.className = 'translation-line';
    p.textContent = '正在翻譯例句…';
    container.appendChild(p);
    container.classList.remove('hidden');
    return;
  }

  const list = Array.isArray(results) ? results : [];
  const hasSuccess = list.some((item) => item.ok);
  const hasMachineSuccess = list.some((item) => item.ok && !item.fromNote);
  const hasRetryableFailure = list.some(isRetryableTranslationFailure);

  if (hasSuccess && (hasMachineSuccess || hasRetryableFailure)) {
    const meta = document.createElement('div');
    meta.className = 'translation-meta';
    if (hasMachineSuccess) {
      const badge = document.createElement('span');
      badge.className = 'translation-badge';
      badge.textContent = '機器翻譯';
      meta.appendChild(badge);
    }
    if (hasRetryableFailure) {
      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'translation-retry-btn';
      retryBtn.textContent = '重試';
      retryBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        runExampleTranslation();
      });
      meta.appendChild(retryBtn);
    }
    container.appendChild(meta);
  }

  for (const item of list) {
    const p = document.createElement('p');
    if (item.ok) {
      p.className = 'translation-line';
      // 一律以純文字顯示翻譯結果，絕不寫入 innerHTML
      p.textContent = item.text;
    } else {
      p.className = 'translation-error';
      p.textContent = item.message || '翻譯暫時無法使用，請稍後重試';
    }
    container.appendChild(p);
  }

  container.classList.remove('hidden');
}

async function runExampleTranslation() {
  const currentWord = state.dueQueue[0];
  if (!currentWord || !currentWord.example || !currentWord.example.trim()) {
    return;
  }

  // 取消前一次可能尚未結束的翻譯請求
  if (state.translationAbortController) {
    try {
      state.translationAbortController.abort();
    } catch {
      // ignore
    }
    state.translationAbortController = null;
  }

  const reqSeq = ++state.translationRequestSeq;
  const cardId = currentWord.id;
  const exampleSnapshot = currentWord.example;
  const controller = new AbortController();
  state.translationAbortController = controller;
  state.translationExpanded = true;
  state.translationCanCollapse = true;

  if (el['back-translate-example-btn']) {
    el['back-translate-example-btn'].textContent = '翻譯中…';
    el['back-translate-example-btn'].setAttribute('aria-expanded', 'true');
  }
  renderExampleTranslationBox([], { loading: true });

  const mode = getCurrentMode();
  const noteZhLines = new Set();
  const outcome = await translateExampleText(exampleSnapshot, {
    signal: controller.signal,
    getCached: (line) => {
      const note = notesManager.getNoteSync(line, mode);
      if (note && note.zh) {
        noteZhLines.add(line);
        return note.zh;
      }
      return getCachedExampleTranslation(line);
    },
    setCached: saveCachedExampleTranslation,
  });

  // 查詢途中換卡、翻頁、編輯或使用者收起時，丟棄舊翻譯結果（AC-09）
  const latestCard = state.dueQueue[0];
  if (
    reqSeq !== state.translationRequestSeq
    || controller.signal.aborted
    || outcome.aborted
    || getActiveViewId() !== 'review-view'
    || !latestCard
    || latestCard.id !== cardId
    || latestCard.example !== exampleSnapshot
  ) {
    return;
  }

  state.translationAbortController = null;
  const annotatedResults = outcome.results.map((item) => (
    item.ok && noteZhLines.has(item.source)
      ? { ...item, fromNote: true }
      : item
  ));
  const hasRetryableFailure = annotatedResults.some(isRetryableTranslationFailure);
  // 只要顯示任何翻譯，或失敗項目皆不可重試（如太長），主按鈕為「收起翻譯」；全部失敗且可重試時才維持「重試翻譯」
  const allFailedAndRetryable = !outcome.hasSuccess && hasRetryableFailure;
  state.translationCanCollapse = !allFailedAndRetryable;
  renderExampleTranslationBox(annotatedResults);

  if (el['back-translate-example-btn']) {
    el['back-translate-example-btn'].textContent = allFailedAndRetryable ? '重試翻譯' : '收起翻譯';
    el['back-translate-example-btn'].setAttribute('aria-expanded', 'true');
  }
}

async function handleToggleExampleTranslation() {
  const currentWord = state.dueQueue[0];
  if (!currentWord || !currentWord.example || !currentWord.example.trim()) {
    return;
  }

  if (state.translationExpanded && state.translationCanCollapse) {
    resetExampleTranslationUI();
    return;
  }

  await runExampleTranslation();
}

// ---------- 例句點單字、片語辨識與小面板（T-010） ----------

function clearExampleWordHighlights() {
  for (const lineObj of state.lookupExampleLines) {
    for (const btn of lineObj.wordButtons.values()) {
      btn.classList.remove('selected', 'range-anchor');
      btn.setAttribute('aria-pressed', 'false');
    }
    if (lineObj.chunkButtons) {
      for (const cBtn of lineObj.chunkButtons.values()) {
        cBtn.classList.remove('selected');
        cBtn.setAttribute('aria-pressed', 'false');
      }
    }
    lineObj.selectedChunkIndex = null;
  }
}

function highlightExampleWordRange(lineIndex, startWordIndex, endWordIndex, { asAnchor = false } = {}) {
  clearExampleWordHighlights();
  const lineObj = state.lookupExampleLines[lineIndex];
  if (!lineObj) return;
  const lo = Math.min(startWordIndex, endWordIndex);
  const hi = Math.max(startWordIndex, endWordIndex);
  for (let i = lo; i <= hi; i += 1) {
    const btn = lineObj.wordButtons.get(i);
    if (btn) {
      btn.classList.add(asAnchor ? 'range-anchor' : 'selected');
      btn.setAttribute('aria-pressed', 'true');
    }
  }
}

function scrollLookupTargetIntoView(targetEl) {
  if (!targetEl) return;
  targetEl.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
}

function closeWordLookupPanel({ stopAudio = true, returnFocus = false } = {}) {
  const wasOpen = state.lookupOpen;
  const focusTarget = returnFocus ? state.lookupLastTriggerEl : null;

  state.lookupRequestSeq += 1;
  if (state.lookupAbortController) {
    try {
      state.lookupAbortController.abort();
    } catch {
      // ignore
    }
    state.lookupAbortController = null;
  }

  state.lookupOpen = false;
  state.lookupCardId = null;
  state.lookupLineIndex = null;
  state.lookupStartWordIndex = null;
  state.lookupEndWordIndex = null;
  state.lookupPhraseSelecting = false;
  state.lookupLastTriggerEl = null;

  clearExampleWordHighlights();

  if (el['word-lookup-panel']) {
    el['word-lookup-panel'].classList.add('hidden');
  }
  if (el['lookup-panel-title']) {
    el['lookup-panel-title'].textContent = '';
  }
  if (el['lookup-panel-body']) {
    el['lookup-panel-body'].innerHTML = '';
  }
  if (el['lookup-select-phrase-btn']) {
    el['lookup-select-phrase-btn'].classList.add('hidden');
    el['lookup-select-phrase-btn'].textContent = '選片語';
  }
  if (el.app?.dataset) {
    el.app.dataset.lookupOpen = 'false';
  }
  if (stopAudio && wasOpen) {
    stopAllAudio();
  }
  if (focusTarget && typeof focusTarget.focus === 'function') {
    focusTarget.focus();
  }
}

function createLookupEntryElement({
  word,
  pos = [],
  meaning = '',
  isPhrase = false,
  tagLabel = '',
  surfaceWord = '',
  exampleLine = '',
}) {
  const wrap = document.createElement('div');
  wrap.className = 'lookup-entry';

  const head = document.createElement('div');
  head.className = 'lookup-entry-head';

  if (tagLabel) {
    const tag = document.createElement('span');
    tag.className = isPhrase ? 'lookup-type-tag phrase-tag' : 'lookup-type-tag';
    tag.textContent = tagLabel;
    head.appendChild(tag);
  }

  const wordEl = document.createElement('span');
  wordEl.className = 'lookup-entry-word';
  wordEl.setAttribute('lang', 'en');
  wordEl.textContent = word;
  head.appendChild(wordEl);

  const posList = Array.isArray(pos) ? pos.filter(Boolean) : [];
  if (posList.length > 0) {
    const posWrap = document.createElement('span');
    posWrap.className = 'lookup-entry-pos';
    for (const p of posList) {
      const chip = document.createElement('span');
      chip.className = 'pos-chip';
      chip.textContent = p;
      posWrap.appendChild(chip);
    }
    head.appendChild(posWrap);
  }

  wrap.appendChild(head);

  if (meaning && meaning.trim()) {
    const meaningEl = document.createElement('p');
    meaningEl.className = 'lookup-entry-meaning';
    meaningEl.textContent = meaning;
    wrap.appendChild(meaningEl);
  }

  const actions = document.createElement('div');
  actions.className = 'lookup-entry-actions';

  if (isAnyPronunciationSupported()) {
    const speakBtn = document.createElement('button');
    speakBtn.type = 'button';
    speakBtn.className = 'lookup-speak-btn';
    speakBtn.setAttribute('aria-label', `唸出 ${word}`);
    speakBtn.textContent = '發音';
    speakBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const inLibrary = state.words.some(
        (w) => normalizeAudioText(w.word) === normalizeAudioText(word),
      );
      speakWithButtonFeedback(word, speakBtn, { expectRecording: inLibrary });
    });
    actions.appendChild(speakBtn);
  }

  const existing = findExistingWordForLookup(state.words, {
    baseWord: word,
    surfaceWord,
  });
  if (existing) {
    const badge = document.createElement('span');
    badge.className = 'lookup-existing-badge';
    badge.textContent = `已在單字庫，Lv. ${existing.level}`;
    actions.appendChild(badge);
  } else {
    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'lookup-add-btn';
    addBtn.textContent = '加入單字卡';
    addBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      openQuickAddView({
        word,
        pos: posList.length > 0 ? posList : (isPhrase ? ['片語'] : []),
        meaning: meaning || '',
        example: exampleLine || '',
      });
    });
    actions.appendChild(addBtn);
  }

  wrap.appendChild(actions);
  return wrap;
}

function showLookupPanelShell({ title = '', showPhraseBtn = false, phraseBtnText = '選片語' } = {}) {
  if (!el['word-lookup-panel']) return;
  if (el['lookup-panel-title']) {
    el['lookup-panel-title'].textContent = title;
  }
  if (el['lookup-select-phrase-btn']) {
    el['lookup-select-phrase-btn'].classList.toggle('hidden', !showPhraseBtn);
    el['lookup-select-phrase-btn'].textContent = phraseBtnText;
  }
  el['word-lookup-panel'].classList.remove('hidden');
  if (el.app?.dataset) {
    el.app.dataset.lookupOpen = 'true';
  }
}

function renderLookupMessage(message, { isError = false } = {}) {
  if (!el['lookup-panel-body']) return;
  el['lookup-panel-body'].innerHTML = '';
  const p = document.createElement('p');
  p.className = isError ? 'lookup-message error' : 'lookup-message';
  p.textContent = message;
  el['lookup-panel-body'].appendChild(p);
}

function isLookupRequestCurrent(reqSeq, controller, cardId) {
  const latestCard = state.dueQueue[0];
  return Boolean(
    reqSeq === state.lookupRequestSeq
    && (!controller || !controller.signal.aborted)
    && state.lookupOpen
    && getActiveViewId() === 'review-view'
    && state.isFlipped
    && latestCard
    && latestCard.id === cardId,
  );
}

async function runWordLookup(lineIndex, wordIndex, triggerEl = null) {
  const currentCard = state.dueQueue[0];
  const lineObj = state.lookupExampleLines[lineIndex];
  if (!currentCard || !lineObj) return;
  const token = lineObj.tokens.find((t) => t.type === 'word' && t.wordIndex === wordIndex);
  if (!token) return;

  if (state.lookupAbortController) {
    try {
      state.lookupAbortController.abort();
    } catch {
      // ignore
    }
    state.lookupAbortController = null;
  }

  stopAllAudio();
  const reqSeq = ++state.lookupRequestSeq;
  const controller = new AbortController();
  state.lookupAbortController = controller;
  state.lookupOpen = true;
  state.lookupCardId = currentCard.id;
  state.lookupLineIndex = lineIndex;
  state.lookupStartWordIndex = wordIndex;
  state.lookupEndWordIndex = wordIndex;
  state.lookupPhraseSelecting = false;
  state.lookupLastTriggerEl = triggerEl || lineObj.wordButtons.get(wordIndex) || null;

  highlightExampleWordRange(lineIndex, wordIndex, wordIndex);
  showLookupPanelShell({
    title: token.text,
    showPhraseBtn: true,
    phraseBtnText: '選片語',
  });
  renderLookupMessage('正在查詢字典…');
  scrollLookupTargetIntoView(state.lookupLastTriggerEl);

  const [phraseRes, wordRes] = await Promise.all([
    findPhrasesAtWord(lineObj.tokens, wordIndex, { signal: controller.signal }),
    lookupSingleWord(token.text, { signal: controller.signal }),
  ]);

  if (!isLookupRequestCurrent(reqSeq, controller, currentCard.id)) {
    return;
  }
  state.lookupAbortController = null;

  const body = el['lookup-panel-body'];
  if (!body) return;
  body.innerHTML = '';

  const notePhrases = findNotePhrasesAtWord(lineObj.tokens, lineObj.note, wordIndex);
  const dictPhrases = phraseRes.ok ? phraseRes.phrases : [];
  const wordEntries = wordRes.entries || [];

  const shownPhraseKeys = new Set();

  // 1a. 事先寫好的片語排在字典結果前面（T-011 #3 / AC-03）
  for (const np of notePhrases) {
    const key = normalizeWordForCompare(np.base);
    if (key) shownPhraseKeys.add(key);
    body.appendChild(createLookupEntryElement({
      word: np.base,
      pos: ['片語'],
      meaning: np.zh,
      isPhrase: true,
      tagLabel: '片語',
      surfaceWord: np.parts.join(' '),
      exampleLine: lineObj.rawLine,
    }));
  }

  // 1b. 再列內建字典片語（最多 3 個，長的在前，排除重複）
  for (const ph of dictPhrases) {
    if (shownPhraseKeys.has(normalizeWordForCompare(ph.word))) continue;
    body.appendChild(createLookupEntryElement({
      word: ph.word,
      pos: ph.pos,
      meaning: ph.meaning,
      isPhrase: true,
      tagLabel: '片語',
      surfaceWord: ph.surfaceText,
      exampleLine: lineObj.rawLine,
    }));
  }

  // 2. 再列單字（原形在前，變化形另有獨立意思時兩者皆列）
  for (const entry of wordEntries) {
    body.appendChild(createLookupEntryElement({
      word: entry.word,
      pos: entry.pos,
      meaning: entry.meaning,
      isPhrase: false,
      surfaceWord: token.text,
      exampleLine: lineObj.rawLine,
    }));
  }

  // 3. 查無單字或字典讀取失敗時
  if (notePhrases.length === 0 && dictPhrases.length === 0 && wordEntries.length === 0) {
    const msg = document.createElement('p');
    if (!wordRes.ok) {
      msg.className = 'lookup-message error';
      msg.textContent = formatLookupErrorMessage(wordRes.reason);
    } else {
      msg.className = 'lookup-message';
      msg.textContent = '內建字典沒有這個字';
    }
    body.appendChild(msg);

    body.appendChild(createLookupEntryElement({
      word: token.lookupKey || token.text,
      pos: [],
      meaning: '',
      isPhrase: false,
      surfaceWord: token.text,
      exampleLine: lineObj.rawLine,
    }));
  } else if (wordEntries.length === 0 && !wordRes.ok) {
    const msg = document.createElement('p');
    msg.className = 'lookup-message error';
    msg.textContent = formatLookupErrorMessage(wordRes.reason);
    body.appendChild(msg);
  }

  scrollLookupTargetIntoView(state.lookupLastTriggerEl);
}

async function runManualPhraseLookup(lineIndex, startIdx, endIdx) {
  const currentCard = state.dueQueue[0];
  const lineObj = state.lookupExampleLines[lineIndex];
  if (!currentCard || !lineObj) return;

  if (state.lookupAbortController) {
    try {
      state.lookupAbortController.abort();
    } catch {
      // ignore
    }
    state.lookupAbortController = null;
  }

  stopAllAudio();
  const reqSeq = ++state.lookupRequestSeq;
  const controller = new AbortController();
  state.lookupAbortController = controller;
  state.lookupOpen = true;
  state.lookupCardId = currentCard.id;
  state.lookupLineIndex = lineIndex;
  state.lookupStartWordIndex = startIdx;
  state.lookupEndWordIndex = endIdx;
  state.lookupPhraseSelecting = false;

  highlightExampleWordRange(lineIndex, startIdx, endIdx);
  showLookupPanelShell({
    title: '查詢選取片語',
    showPhraseBtn: true,
    phraseBtnText: '重選片語',
  });
  renderLookupMessage('正在查詢內建字典…');
  scrollLookupTargetIntoView(lineObj.wordButtons.get(startIdx));

  const res = await lookupManualPhraseRange(lineObj.tokens, startIdx, endIdx, {
    signal: controller.signal,
  });

  if (!isLookupRequestCurrent(reqSeq, controller, currentCard.id)) {
    return;
  }
  state.lookupAbortController = null;

  if (el['lookup-panel-title']) {
    el['lookup-panel-title'].textContent = res.surfaceText || '查詢選取片語';
  }

  const body = el['lookup-panel-body'];
  if (!body) return;
  body.innerHTML = '';

  if (res.found && res.entries.length > 0) {
    for (const entry of res.entries) {
      body.appendChild(createLookupEntryElement({
        word: entry.word,
        pos: entry.pos,
        meaning: entry.meaning,
        isPhrase: entry.isPhrase,
        tagLabel: entry.isPhrase ? '片語' : '',
        surfaceWord: res.surfaceText,
        exampleLine: lineObj.rawLine,
      }));
    }
    return;
  }

  const msg = document.createElement('p');
  if (!res.ok) {
    msg.className = 'lookup-message error';
    msg.textContent = formatLookupErrorMessage(res.reason);
  } else {
    msg.className = 'lookup-message';
    msg.textContent = '內建字典沒有這個片語';
  }
  body.appendChild(msg);

  const mtContainer = document.createElement('div');
  mtContainer.className = 'lookup-mt-slot';
  body.appendChild(mtContainer);

  const translateBtn = document.createElement('button');
  translateBtn.type = 'button';
  translateBtn.className = 'lookup-translate-btn';
  translateBtn.textContent = '翻譯這幾個字';
  translateBtn.addEventListener('click', async (e) => {
    e.stopPropagation();
    const targetText = res.surfaceText;
    if (!targetText) return;

    const cached = getCachedExampleTranslation(targetText);
    if (typeof cached === 'string' && cached.trim()) {
      renderManualPhraseTranslationResult(mtContainer, { ok: true, text: cached });
      return;
    }

    const mtReqSeq = ++state.lookupRequestSeq;
    const mtController = new AbortController();
    state.lookupAbortController = mtController;
    translateBtn.disabled = true;
    translateBtn.textContent = '翻譯中…';

    const tr = await translateSingleSentence(targetText, {
      signal: mtController.signal,
    });

    if (!isLookupRequestCurrent(mtReqSeq, mtController, currentCard.id)) {
      return;
    }
    state.lookupAbortController = null;
    translateBtn.disabled = false;
    translateBtn.textContent = '翻譯這幾個字';

    if (tr.ok) {
      try {
        saveCachedExampleTranslation(targetText, tr.text);
      } catch {
        // ignore cache quota failure
      }
      renderManualPhraseTranslationResult(mtContainer, { ok: true, text: tr.text });
    } else {
      renderManualPhraseTranslationResult(mtContainer, {
        ok: false,
        message: tr.message || '翻譯暫時無法使用，請稍後重試',
      });
    }
  });

  const entryWrap = createLookupEntryElement({
    word: res.surfaceText,
    pos: res.wordCount > 1 ? ['片語'] : [],
    meaning: '',
    isPhrase: res.wordCount > 1,
    surfaceWord: res.surfaceText,
    exampleLine: lineObj.rawLine,
  });
  const actionsRow = entryWrap.querySelector?.('.lookup-entry-actions');
  if (actionsRow) {
    actionsRow.appendChild(translateBtn);
  } else {
    body.appendChild(translateBtn);
  }
  body.appendChild(entryWrap);
}

function renderManualPhraseTranslationResult(container, result) {
  if (!container) return;
  container.innerHTML = '';
  if (result.ok) {
    const box = document.createElement('div');
    box.className = 'lookup-mt-box';
    const label = document.createElement('span');
    label.className = 'lookup-mt-label';
    label.textContent = '機器翻譯，僅供參考';
    const text = document.createElement('p');
    text.className = 'lookup-mt-text';
    text.textContent = result.text;
    box.appendChild(label);
    box.appendChild(text);
    container.appendChild(box);
  } else {
    const err = document.createElement('p');
    err.className = 'lookup-message error';
    err.textContent = result.message || '翻譯暫時無法使用，請稍後重試';
    container.appendChild(err);
  }
}

function handleLookupPhraseSelectToggle() {
  if (!state.lookupOpen || state.lookupLineIndex === null || state.lookupStartWordIndex === null) {
    return;
  }
  if (state.lookupPhraseSelecting) {
    // 取消選取模式，恢復原本點到的字
    state.lookupPhraseSelecting = false;
    runWordLookup(state.lookupLineIndex, state.lookupStartWordIndex, state.lookupLastTriggerEl);
    return;
  }

  state.lookupPhraseSelecting = true;
  state.lookupRequestSeq += 1;
  if (state.lookupAbortController) {
    try {
      state.lookupAbortController.abort();
    } catch {
      // ignore
    }
    state.lookupAbortController = null;
  }

  highlightExampleWordRange(state.lookupLineIndex, state.lookupStartWordIndex, state.lookupStartWordIndex, {
    asAnchor: true,
  });
  showLookupPanelShell({
    title: '選片語',
    showPhraseBtn: true,
    phraseBtnText: '取消',
  });
  renderLookupMessage(`請再點同一行的另一個字（最多 ${MAX_MANUAL_PHRASE_WORDS} 個字）`);
}

function handleExampleWordClick(lineIndex, wordIndex, btnEl) {
  if (Date.now() < state.suppressWordClickUntil) return;
  if (!state.isFlipped || getActiveViewId() !== 'review-view') return;

  if (state.lookupPhraseSelecting && state.lookupLineIndex !== null && state.lookupStartWordIndex !== null) {
    if (lineIndex !== state.lookupLineIndex) {
      renderLookupMessage('片語不可跨行，請點同一行的另一個字', { isError: true });
      return;
    }
    const startIdx = Math.min(state.lookupStartWordIndex, wordIndex);
    const endIdx = Math.max(state.lookupStartWordIndex, wordIndex);
    if (endIdx - startIdx + 1 > MAX_MANUAL_PHRASE_WORDS) {
      renderLookupMessage(`最多選 ${MAX_MANUAL_PHRASE_WORDS} 個字，請重新點選或按取消`, { isError: true });
      return;
    }
    runManualPhraseLookup(lineIndex, startIdx, endIdx);
    return;
  }

  runWordLookup(lineIndex, wordIndex, btnEl);
}

function renderExampleLineSentence(lineObj, lineIndex) {
  const { sentenceEl, tokens, note, isSplit } = lineObj;
  sentenceEl.innerHTML = '';
  lineObj.wordButtons.clear();
  lineObj.chunkButtons.clear();

  const showChunks = Boolean(isSplit && note && Array.isArray(note.chunks) && note.chunks.length >= 2);
  sentenceEl.classList.toggle('is-split', showChunks);

  if (showChunks) {
    note.chunks.forEach((chunk, chunkIndex) => {
      if (chunkIndex > 0) {
        const sep = document.createElement('span');
        sep.className = 'example-chunk-sep';
        sep.setAttribute('aria-hidden', 'true');
        sep.textContent = '/';
        sentenceEl.appendChild(sep);
      }
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'example-chunk-btn';
      btn.textContent = chunk.en;
      btn.dataset.lineIndex = String(lineIndex);
      btn.dataset.chunkIndex = String(chunkIndex);
      btn.dataset.chunkType = chunk.type;
      const isSelected = lineObj.selectedChunkIndex === chunkIndex;
      if (isSelected) btn.classList.add('selected');
      btn.setAttribute('aria-pressed', isSelected ? 'true' : 'false');
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        handleExampleChunkClick(lineIndex, chunkIndex, btn);
      });
      lineObj.chunkButtons.set(chunkIndex, btn);
      sentenceEl.appendChild(btn);
    });
    return;
  }

  for (const tok of tokens) {
    if (tok.type === 'word') {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'example-word-btn';
      if (lineObj.targetWordIndices?.has(tok.wordIndex)) {
        btn.classList.add('target-word');
      }
      btn.textContent = tok.text;
      btn.dataset.lineIndex = String(lineIndex);
      btn.dataset.wordIndex = String(tok.wordIndex);
      btn.setAttribute('aria-pressed', 'false');
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        handleExampleWordClick(lineIndex, tok.wordIndex, btn);
      });
      lineObj.wordButtons.set(tok.wordIndex, btn);
      sentenceEl.appendChild(btn);
    } else {
      const sep = document.createElement('span');
      sep.className = 'example-sep';
      sep.textContent = tok.text;
      sentenceEl.appendChild(sep);
    }
  }
}

async function runSingleWordFromChunk(wordText, rawLine, triggerEl = null) {
  const currentCard = state.dueQueue[0];
  if (!currentCard) return;

  if (state.lookupAbortController) {
    try { state.lookupAbortController.abort(); } catch { /* ignore */ }
    state.lookupAbortController = null;
  }
  stopAllAudio();
  const reqSeq = ++state.lookupRequestSeq;
  const controller = new AbortController();
  state.lookupAbortController = controller;
  state.lookupOpen = true;
  state.lookupCardId = currentCard.id;
  state.lookupPhraseSelecting = false;

  // 清空面板前先把焦點移到面板內的關閉按鈕，避免被移除按鈕造成焦點掉到頁面最外層（PR #20 #6）
  el['lookup-close-btn']?.focus?.();

  showLookupPanelShell({
    title: wordText,
    showPhraseBtn: false,
  });
  renderLookupMessage('正在查詢字典…');

  const wordRes = await lookupSingleWord(wordText, { signal: controller.signal });
  if (!isLookupRequestCurrent(reqSeq, controller, currentCard.id)) {
    return;
  }
  state.lookupAbortController = null;

  const body = el['lookup-panel-body'];
  if (!body) return;
  body.innerHTML = '';

  const wordEntries = wordRes.entries || [];
  for (const entry of wordEntries) {
    body.appendChild(createLookupEntryElement({
      word: entry.word,
      pos: entry.pos,
      meaning: entry.meaning,
      isPhrase: false,
      surfaceWord: wordText,
      exampleLine: rawLine,
    }));
  }

  if (wordEntries.length === 0) {
    const msg = document.createElement('p');
    if (!wordRes.ok) {
      msg.className = 'lookup-message error';
      msg.textContent = formatLookupErrorMessage(wordRes.reason);
    } else {
      msg.className = 'lookup-message';
      msg.textContent = '內建字典沒有這個字';
    }
    body.appendChild(msg);

    body.appendChild(createLookupEntryElement({
      word: wordRes.lookupKey || wordText,
      pos: [],
      meaning: '',
      isPhrase: false,
      surfaceWord: wordText,
      exampleLine: rawLine,
    }));
  }

  // 渲染完成後將焦點留在面板內（優先第一個操作按鈕，其次關閉按鈕）
  const firstPanelBtn = body.querySelector?.('button') || el['lookup-close-btn'];
  firstPanelBtn?.focus?.();
  scrollLookupTargetIntoView(triggerEl);
}

function handleExampleChunkClick(lineIndex, chunkIndex, chunkBtn) {
  if (Date.now() < state.suppressWordClickUntil) return;
  if (!state.isFlipped || getActiveViewId() !== 'review-view') return;
  const currentCard = state.dueQueue[0];
  const lineObj = state.lookupExampleLines[lineIndex];
  const chunk = lineObj?.note?.chunks?.[chunkIndex];
  if (!currentCard || !lineObj || !chunk) return;

  if (state.lookupAbortController) {
    try { state.lookupAbortController.abort(); } catch { /* ignore */ }
    state.lookupAbortController = null;
  }
  stopAllAudio();
  state.lookupRequestSeq += 1;
  state.lookupOpen = true;
  state.lookupCardId = currentCard.id;
  state.lookupLineIndex = lineIndex;
  state.lookupStartWordIndex = null;
  state.lookupEndWordIndex = null;
  state.lookupPhraseSelecting = false;
  state.lookupLastTriggerEl = chunkBtn;

  clearExampleWordHighlights();
  lineObj.selectedChunkIndex = chunkIndex;
  chunkBtn.classList.add('selected');
  chunkBtn.setAttribute('aria-pressed', 'true');

  showLookupPanelShell({
    title: chunk.en,
    showPhraseBtn: false,
  });

  const body = el['lookup-panel-body'];
  if (!body) return;
  body.innerHTML = '';

  const head = document.createElement('div');
  head.className = 'lookup-entry-head';
  const typeTag = document.createElement('span');
  const isPhraseChunk = chunk.type === 'phrase';
  typeTag.className = isPhraseChunk ? 'lookup-type-tag phrase-tag' : 'lookup-type-tag grammar-tag';
  typeTag.textContent = isPhraseChunk ? '片語' : '文法';
  head.appendChild(typeTag);
  body.appendChild(head);

  if (chunk.zh) {
    const zhEl = document.createElement('p');
    zhEl.className = 'lookup-chunk-zh';
    zhEl.textContent = chunk.zh;
    body.appendChild(zhEl);
  }

  if (chunk.why) {
    const whyEl = document.createElement('p');
    whyEl.className = 'lookup-chunk-why';
    whyEl.textContent = chunk.why;
    body.appendChild(whyEl);
  }

  // 該段含事先寫好的 phrases 時，列出原形與中文並可加入單字卡（T-011 #2 / AC-04）
  const chunkPhrases = findNotePhrasesInChunk(lineObj.tokens, lineObj.note, chunkIndex);
  for (const np of chunkPhrases) {
    body.appendChild(createLookupEntryElement({
      word: np.base,
      pos: ['片語'],
      meaning: np.zh,
      isPhrase: true,
      tagLabel: '片語',
      surfaceWord: np.parts.join(' '),
      exampleLine: lineObj.rawLine,
    }));
  }

  // 面板內該段的單字仍可點來查（T-011 #2）
  const chunkWordTokens = tokenizeExampleLine(chunk.en).filter((t) => t.type === 'word');
  if (chunkWordTokens.length > 0) {
    const wordsRow = document.createElement('div');
    wordsRow.className = 'lookup-chunk-words';
    const label = document.createElement('span');
    label.className = 'lookup-chunk-words-label';
    label.textContent = '查單字：';
    wordsRow.appendChild(label);
    for (const wt of chunkWordTokens) {
      const wBtn = document.createElement('button');
      wBtn.type = 'button';
      wBtn.className = 'lookup-chunk-word-btn';
      wBtn.textContent = wt.text;
      wBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        runSingleWordFromChunk(wt.text, lineObj.rawLine, chunkBtn);
      });
      wordsRow.appendChild(wBtn);
    }
    body.appendChild(wordsRow);
  }

  scrollLookupTargetIntoView(chunkBtn);
}

function renderExampleLineGrammar(lineObj) {
  const { grammarEl, note, grammarOpen } = lineObj;
  if (!grammarEl) return;
  grammarEl.innerHTML = '';
  const items = note && Array.isArray(note.grammar) ? note.grammar : [];
  if (!grammarOpen || items.length === 0) {
    grammarEl.classList.add('hidden');
    return;
  }
  const list = document.createElement('ul');
  list.className = 'example-grammar-list';
  for (const g of items) {
    const li = document.createElement('li');
    li.textContent = g;
    list.appendChild(li);
  }
  grammarEl.appendChild(list);
  grammarEl.classList.remove('hidden');
}

function renderExampleLineTranslation(lineObj, { loading = false, result = null } = {}) {
  const { translationEl, translationOpen } = lineObj;
  if (!translationEl) return;
  translationEl.innerHTML = '';
  if (!translationOpen) {
    translationEl.classList.add('hidden');
    return;
  }
  if (loading) {
    const p = document.createElement('p');
    p.className = 'translation-line';
    p.textContent = '正在翻譯例句…';
    translationEl.appendChild(p);
    translationEl.classList.remove('hidden');
    return;
  }
  if (!result) {
    translationEl.classList.add('hidden');
    return;
  }
  if (result.ok) {
    if (result.isMachine) {
      const badge = document.createElement('span');
      badge.className = 'translation-badge';
      badge.textContent = '機器翻譯';
      translationEl.appendChild(badge);
    }
    const p = document.createElement('p');
    p.className = 'translation-line';
    p.textContent = result.text;
    translationEl.appendChild(p);
  } else {
    const p = document.createElement('p');
    p.className = 'translation-error';
    p.textContent = result.message || '翻譯暫時無法使用，請稍後重試';
    translationEl.appendChild(p);
  }
  translationEl.classList.remove('hidden');
}

async function handleToggleLineTranslation(lineObj, btnEl) {
  if (lineObj.translationOpen) {
    lineObj.translationOpen = false;
    lineObj.translationResult = null;
    lineObj.translationReqSeq += 1;
    if (lineObj.translationAbort) {
      try { lineObj.translationAbort.abort(); } catch { /* ignore */ }
      lineObj.translationAbort = null;
    }
    btnEl.setAttribute('aria-expanded', 'false');
    renderExampleLineTranslation(lineObj);
    return;
  }

  const currentCard = state.dueQueue[0];
  if (!currentCard) return;

  lineObj.translationOpen = true;
  btnEl.setAttribute('aria-expanded', 'true');

  // 有事先寫好的中文就直接顯示，不呼叫 MyMemory（T-011 #5 / AC-05）
  if (lineObj.note && lineObj.note.zh) {
    lineObj.translationResult = { ok: true, text: lineObj.note.zh, isMachine: false };
    renderExampleLineTranslation(lineObj, { result: lineObj.translationResult });
    return;
  }

  // 沒有寫好的中文，走原本的快取與 MyMemory 流程
  const cached = getCachedExampleTranslation(lineObj.rawLine);
  if (typeof cached === 'string' && cached.trim()) {
    lineObj.translationResult = { ok: true, text: cached, isMachine: true };
    renderExampleLineTranslation(lineObj, { result: lineObj.translationResult });
    return;
  }

  const reqSeq = ++lineObj.translationReqSeq;
  const cardId = currentCard.id;
  const controller = new AbortController();
  lineObj.translationAbort = controller;
  renderExampleLineTranslation(lineObj, { loading: true });

  const tr = await translateSingleSentence(lineObj.rawLine, { signal: controller.signal });
  if (
    reqSeq !== lineObj.translationReqSeq
    || controller.signal.aborted
    || !lineObj.translationOpen
    || state.dueQueue[0]?.id !== cardId
    || getActiveViewId() !== 'review-view'
  ) {
    return;
  }
  lineObj.translationAbort = null;

  if (tr.ok) {
    try {
      saveCachedExampleTranslation(lineObj.rawLine, tr.text);
    } catch {
      // ignore
    }
    lineObj.translationResult = { ok: true, text: tr.text, isMachine: true };
    renderExampleLineTranslation(lineObj, { result: lineObj.translationResult });
  } else {
    lineObj.translationResult = { ok: false, message: tr.message || '翻譯暫時無法使用，請稍後重試' };
    renderExampleLineTranslation(lineObj, { result: lineObj.translationResult });
  }
}

const LINE_SPEAK_ICON_SVG = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><path d="M15.54 8.46a5 5 0 0 1 0 7.07"></path></svg>';

function renderExampleLineActions(lineObj, lineIndex) {
  const { actionsEl, note } = lineObj;
  if (!actionsEl) return;
  actionsEl.innerHTML = '';
  lineObj.speakBtn = null;

  // T-012 #5：每一句的按鈕列最前面加「發音」圖示按鈕，只唸這一句
  if (isAnyPronunciationSupported()) {
    const speakBtn = document.createElement('button');
    speakBtn.type = 'button';
    speakBtn.className = 'example-note-btn example-speak-btn';
    speakBtn.setAttribute('aria-label', '唸出這句例句');
    speakBtn.title = '發音';
    speakBtn.innerHTML = LINE_SPEAK_ICON_SVG;
    const isCurrentlySpeaking = state.speakingLineIndex === lineIndex && state.activeSpeakBtn !== null;
    if (isCurrentlySpeaking && state.activeSpeakBtn.classList?.contains('loading')) {
      speakBtn.classList.add('loading');
      state.activeSpeakBtn = speakBtn;
      speakBtn.setAttribute('aria-pressed', 'false');
    } else if (isCurrentlySpeaking) {
      speakBtn.classList.add('speaking');
      speakBtn.setAttribute('aria-pressed', 'true');
      state.activeSpeakBtn = speakBtn;
    } else {
      speakBtn.setAttribute('aria-pressed', 'false');
    }
    speakBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      speakWithButtonFeedback(lineObj.rawLine, speakBtn, { lineIndex });
    });
    lineObj.speakBtn = speakBtn;
    actionsEl.appendChild(speakBtn);
  }

  const hasChunks = Boolean(note && Array.isArray(note.chunks) && note.chunks.length >= 2);
  const hasGrammar = Boolean(note && Array.isArray(note.grammar) && note.grammar.length > 0);

  if (hasChunks) {
    const splitBtn = document.createElement('button');
    splitBtn.type = 'button';
    splitBtn.className = 'example-note-btn example-split-btn';
    splitBtn.textContent = '拆句子';
    splitBtn.setAttribute('aria-expanded', lineObj.isSplit ? 'true' : 'false');
    splitBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      lineObj.isSplit = !lineObj.isSplit;
      splitBtn.setAttribute('aria-expanded', lineObj.isSplit ? 'true' : 'false');
      if (state.lookupOpen && state.lookupLineIndex === lineIndex) {
        closeWordLookupPanel({ stopAudio: true });
      }
      renderExampleLineSentence(lineObj, lineIndex);
    });
    actionsEl.appendChild(splitBtn);
  }

  if (hasGrammar) {
    const grammarBtn = document.createElement('button');
    grammarBtn.type = 'button';
    grammarBtn.className = 'example-note-btn example-grammar-btn';
    grammarBtn.textContent = '文法';
    grammarBtn.setAttribute('aria-expanded', lineObj.grammarOpen ? 'true' : 'false');
    grammarBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      lineObj.grammarOpen = !lineObj.grammarOpen;
      grammarBtn.setAttribute('aria-expanded', lineObj.grammarOpen ? 'true' : 'false');
      renderExampleLineGrammar(lineObj);
    });
    actionsEl.appendChild(grammarBtn);
  }

  // 每一行一律在最後保留單一「整句翻譯」入口，無論有無說明（PR #20 #4）
  const trBtn = document.createElement('button');
  trBtn.type = 'button';
  trBtn.className = 'example-note-btn example-line-translate-btn';
  trBtn.textContent = '整句翻譯';
  trBtn.setAttribute('aria-expanded', lineObj.translationOpen ? 'true' : 'false');
  trBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    handleToggleLineTranslation(lineObj, trBtn);
  });
  actionsEl.appendChild(trBtn);

  actionsEl.classList.remove('hidden');
}

function refreshCurrentCardExampleNotes() {
  const mode = getCurrentMode();
  state.lookupExampleLines.forEach((lineObj, lineIndex) => {
    const prevNote = lineObj.note || null;
    const latestNote = notesManager.getNoteSync(lineObj.rawLine, mode) || null;
    const noteChanged = JSON.stringify(prevNote) !== JSON.stringify(latestNote);
    if (!noteChanged) {
      return;
    }

    lineObj.note = latestNote;
    const nextHasChunks = Boolean(latestNote && Array.isArray(latestNote.chunks) && latestNote.chunks.length >= 2);
    const nextHasGrammar = Boolean(latestNote && Array.isArray(latestNote.grammar) && latestNote.grammar.length > 0);

    // 說明內容有變更時，關閉這一句原本開啟的舊面板，避免與新段落對不上（PR #20 #2）
    if (state.lookupOpen && state.lookupLineIndex === lineIndex) {
      closeWordLookupPanel({ stopAudio: true });
    }

    if (lineObj.isSplit) {
      if (!nextHasChunks) {
        lineObj.isSplit = false;
      }
      lineObj.selectedChunkIndex = null;
      renderExampleLineSentence(lineObj, lineIndex);
    }

    if (lineObj.grammarOpen) {
      if (!nextHasGrammar) {
        lineObj.grammarOpen = false;
      }
      renderExampleLineGrammar(lineObj);
    }

    if (lineObj.translationOpen) {
      if (latestNote && latestNote.zh) {
        lineObj.translationResult = { ok: true, text: latestNote.zh, isMachine: false };
        renderExampleLineTranslation(lineObj, { result: lineObj.translationResult });
      } else if (lineObj.translationResult && !lineObj.translationResult.isMachine) {
        lineObj.translationOpen = false;
        lineObj.translationResult = null;
        renderExampleLineTranslation(lineObj);
      }
    }

    renderExampleLineActions(lineObj, lineIndex);
  });
}

function abortAllLineTranslations() {
  for (const lineObj of state.lookupExampleLines) {
    lineObj.translationReqSeq += 1;
    if (lineObj.translationAbort) {
      try { lineObj.translationAbort.abort(); } catch { /* ignore */ }
      lineObj.translationAbort = null;
    }
  }
}

function renderExampleLinesIntoContainer(container, groups, { showGroupNumbers = false } = {}) {
  const mode = getCurrentMode();
  const lineObjs = [];
  let lineIndex = 0;

  groups.forEach((groupLines, groupIdx) => {
    let targetParent = container;
    if (showGroupNumbers) {
      const groupEl = document.createElement('div');
      groupEl.className = 'example-group';
      groupEl.dataset.groupIndex = String(groupIdx);

      const groupLabel = document.createElement('div');
      groupLabel.className = 'section-label example-group-label';
      groupLabel.textContent = `例句 ${groupIdx + 1}`;
      groupEl.appendChild(groupLabel);
      container.appendChild(groupEl);
      targetParent = groupEl;
    }

    for (const rawLine of groupLines) {
      const currentLineIndex = lineIndex;
      lineIndex += 1;
      const tokens = tokenizeExampleLine(rawLine);
      const note = notesManager.getNoteSync(rawLine, mode);

      const lineBlock = document.createElement('div');
      lineBlock.className = 'example-line-block';
      lineBlock.dataset.lineIndex = String(currentLineIndex);

      const sentenceEl = document.createElement('div');
      sentenceEl.className = 'example-line-sentence';

      const actionsEl = document.createElement('div');
      actionsEl.className = 'example-line-actions example-notes-bar hidden';

      const grammarEl = document.createElement('div');
      grammarEl.className = 'example-grammar-box hidden';

      const translationEl = document.createElement('div');
      translationEl.className = 'example-line-translation hidden';

      const lineObj = {
        rawLine,
        tokens,
        note,
        isSplit: false,
        selectedChunkIndex: null,
        grammarOpen: false,
        translationOpen: false,
        translationReqSeq: 0,
        translationAbort: null,
        wordButtons: new Map(),
        chunkButtons: new Map(),
        speakBtn: null,
        lineBlock,
        sentenceEl,
        actionsEl,
        grammarEl,
        translationEl,
      };

      renderExampleLineSentence(lineObj, currentLineIndex);
      lineBlock.appendChild(sentenceEl);
      lineBlock.appendChild(actionsEl);
      lineBlock.appendChild(grammarEl);
      lineBlock.appendChild(translationEl);
      targetParent.appendChild(lineBlock);

      lineObjs.push(lineObj);
    }
  });

  state.lookupExampleLines = lineObjs;
  lineObjs.forEach((lineObj, idx) => {
    renderExampleLineActions(lineObj, idx);
  });
}

function renderBackExample(word, { overrideLines = null } = {}) {
  const container = el['back-example'];
  if (!container) return;
  abortAllLineTranslations();
  container.innerHTML = '';
  state.lookupExampleLines = [];

  const isSenseOverride = Array.isArray(overrideLines);
  const groups = isSenseOverride
    ? (overrideLines.length > 0 ? [overrideLines] : [])
    : groupExampleLines(word?.example || '');

  if (groups.length === 0) {
    el['back-example-section']?.classList.add('hidden');
    return;
  }

  // 既有假 DOM 單元測試會直接讀 back-example.textContent（無子節點自動串接），
  // 真實瀏覽器（typeof Node !== 'undefined'）則由子節點自動組成 textContent
  if (typeof Node === 'undefined') {
    container.textContent = groups.flat().join('\n');
  }

  const showGroupNumbers = !isSenseOverride && groups.length >= 2;
  if (el['back-example-header']) {
    el['back-example-header'].classList.toggle('hidden', showGroupNumbers);
  }

  renderExampleLinesIntoContainer(container, groups, { showGroupNumbers });
  el['back-example-section']?.classList.remove('hidden');
}

function renderCardPlant(word, { grow = false } = {}) {
  if (!word) return;
  const plantSvg = renderPlantSvg(word.level, word.word);
  if (el['front-plant']) {
    el['front-plant'].innerHTML = plantSvg;
    el['front-plant'].classList.remove('plant-grow');
    if (grow && shouldAnimate()) {
      void el['front-plant'].offsetWidth;
      el['front-plant'].classList.add('plant-grow');
    }
  }
  if (el['back-plant']) {
    el['back-plant'].innerHTML = plantSvg;
  }
}

function isAnyMeaningRevealed() {
  return state.senseRevealed.size > 0;
}

function renderCardExtraSections(word) {
  const revealed = Boolean(word && isAnyMeaningRevealed());
  if (el['back-similar-section']) {
    if (revealed && word.similar && word.similar.trim()) {
      if (el['back-similar']) el['back-similar'].textContent = word.similar;
      el['back-similar-section'].classList.remove('hidden');
    } else {
      if (el['back-similar']) el['back-similar'].textContent = '';
      el['back-similar-section'].classList.add('hidden');
    }
  }

  if (el['back-note-section']) {
    if (revealed && word.note && word.note.trim()) {
      if (el['back-note']) el['back-note'].innerHTML = renderMarkdown(word.note);
      el['back-note-section'].classList.remove('hidden');
    } else {
      if (el['back-note']) el['back-note'].innerHTML = '';
      el['back-note-section'].classList.add('hidden');
    }
  }

  if (el['back-detail-section']) {
    if (revealed && word.detail && word.detail.trim()) {
      if (el['back-detail']) el['back-detail'].innerHTML = renderMarkdown(word.detail);
      el['back-detail-section'].classList.remove('hidden');
    } else {
      if (el['back-detail']) el['back-detail'].innerHTML = '';
      el['back-detail-section'].classList.add('hidden');
    }
  }
}

function renderCardPictures(word, { force = false, useSnapshot = false } = {}) {
  const picsEl = el['back-pics'];
  const stageEl = el['back-plant-stage'];
  if (!picsEl || !stageEl) return;

  const pics = useSnapshot
    ? [...state.renderedCardPicsList]
    : (word ? picturesManager.getWordPicturesSync(word, getCurrentMode()) : []);
  if (!useSnapshot) {
    state.renderedCardPicsList = [...pics];
  }
  const revealed = isAnyMeaningRevealed();
  const nextKey = `${word?.id || ''}|${revealed ? '1' : '0'}|${pics.join(',')}`;
  if (!force && nextKey === state.renderedBackPicsKey) {
    return;
  }
  state.renderedBackPicsKey = nextKey;

  picsEl.innerHTML = '';
  if (pics.length === 0) {
    picsEl.classList.add('hidden');
    stageEl.classList.remove('has-pics');
    if (stageEl.dataset) {
      delete stageEl.dataset.picCount;
    }
    return;
  }

  // T-015 #3 & #14：有小圖的卡片預留植物區高度（has-pics），點開前不放入圖片、不透露圖檔，點開後高度不變
  stageEl.classList.add('has-pics');
  if (!revealed) {
    picsEl.classList.add('hidden');
    if (stageEl.dataset) {
      delete stageEl.dataset.picCount;
    }
    return;
  }

  if (stageEl.dataset) {
    stageEl.dataset.picCount = String(pics.length);
  }
  picsEl.classList.remove('hidden');

  for (const picName of pics) {
    const url = getPictureAssetUrl(picName);
    if (!url) continue;
    const img = document.createElement('img');
    img.className = 'back-pic-img';
    img.setAttribute('alt', '');
    img.setAttribute('draggable', 'false');
    img.setAttribute('decoding', 'async');
    img.dataset.picName = picName;
    img.addEventListener('load', () => {
      picturesManager.markPictureLoaded(picName);
    }, { once: true });
    img.addEventListener('error', () => {
      // T-013 #12：載入失敗只隱藏該張圖，維持本張卡風景高度避免按鈕移動
      img.classList.add('hidden');
    }, { once: true });
    img.setAttribute('src', url);
    img.src = url;
    picsEl.appendChild(img);
  }
}

function refreshCurrentCardPictures() {
  if (getCurrentMode() !== 'github' || state.dueQueue.length === 0) return;
  const currentWord = state.dueQueue[0];
  if (!currentWord || state.renderedCardId !== currentWord.id) return;

  const pics = picturesManager.getWordPicturesSync(currentWord, 'github');
  const currentListKey = state.renderedCardPicsList.join(',');
  const nextListKey = pics.join(',');
  const nextKey = `${currentWord.id}|${isAnyMeaningRevealed() ? '1' : '0'}|${nextListKey}`;
  if (nextKey === state.renderedBackPicsKey && currentListKey === nextListKey) {
    state.pendingPicturesRefresh = false;
    return;
  }

  // T-013 #4 & T-015 AC-06：正在看背面時不要當場改版面，等換卡或重新翻面才套用
  if (state.isFlipped) {
    state.pendingPicturesRefresh = true;
    return;
  }

  state.pendingPicturesRefresh = false;
  renderCardPictures(currentWord, { force: true });
}

function renderCardReportedBadge(word, { force = false } = {}) {
  const badgeEl = el['back-reported-badge'];
  if (!badgeEl) return;
  const isReported = Boolean(
    getCurrentMode() === 'github'
    && word
    && word.id
    && reportsManager.hasOpenReport(word.id),
  );
  const nextKey = `${word?.id || ''}|${isReported ? '1' : '0'}`;
  if (!force && nextKey === state.renderedReportedBadgeKey) {
    return;
  }
  state.renderedReportedBadgeKey = nextKey;
  badgeEl.classList.toggle('hidden', !isReported);
}

function refreshCurrentCardReportedBadge() {
  if (getCurrentMode() !== 'github' || state.dueQueue.length === 0) return;
  const currentWord = state.dueQueue[0];
  if (!currentWord || state.renderedCardId !== currentWord.id) return;

  const isReported = reportsManager.hasOpenReport(currentWord.id);
  const nextKey = `${currentWord.id}|${isReported ? '1' : '0'}`;
  if (nextKey === state.renderedReportedBadgeKey) {
    state.pendingReportedBadgeRefresh = false;
    return;
  }

  // T-014 #20：標示變動不可讓正在點的按鈕移動；正在看背面時延後至換卡或重新翻面套用
  if (state.isFlipped) {
    state.pendingReportedBadgeRefresh = true;
    return;
  }

  state.pendingReportedBadgeRefresh = false;
  renderCardReportedBadge(currentWord, { force: true });
}

function renderDoneView() {
  const todayStr = getEffectiveTodayStr();
  const data = computeDoneGardenData(state.words, todayStr);
  if (el['done-title']) {
    el['done-title'].textContent = data.title;
  }
  if (el['done-summary']) {
    el['done-summary'].textContent = data.summary;
  }
  if (el['done-garden']) {
    el['done-garden'].innerHTML = data.plants
      .map((p) => renderPlantSvg(p.level, p.word, {
        className: data.hasReviewedToday ? 'garden-plant' : 'garden-plant garden-plant-sample',
        decorative: p.isSample,
      }))
      .join('');
    el['done-garden'].dataset.plantCount = String(data.plants.length);
    el['done-garden'].dataset.hasReviewed = data.hasReviewedToday ? 'true' : 'false';
  }
  updateQuizEntry(todayStr);
}

/** T-018：今天複習過至少 1 個可考的字，才顯示「今日小考」 */
function updateQuizEntry(todayStr) {
  if (!el['done-quiz-btn']) return;
  const available = getQuizCandidates(state.words, todayStr, getQuizSenses).length > 0;
  el['done-quiz-btn'].classList.toggle('hidden', !available);
  // 有小考時它是主要按鈕，同步按鈕退為次要
  el['done-sync-btn']?.classList.toggle('btn-primary', !available);
  el['done-sync-btn']?.classList.toggle('btn-secondary', available);
}

function getQuizSenses(word) {
  return sensesManager.getWordSensesSync(word, getCurrentMode());
}

function openQuiz() {
  if (!quizView || getActiveViewId() !== 'done-view') return;
  const todayStr = getEffectiveTodayStr();
  if (getQuizCandidates(state.words, todayStr, getQuizSenses).length === 0) return;
  showView('quiz-view');
  quizView.start(todayStr);
}

/** 回到「今日完成」；期間同步帶進新的到期卡片時回到複習 */
function exitQuiz() {
  if (getActiveViewId() !== 'quiz-view') return;
  // 沿用返回保護：離開鈕的連點不可點到下一個畫面的按鈕
  state.reportReturnTouchGuardUntil = Date.now() + REPORT_RETURN_TOUCH_GUARD_MS;
  state.reviewInputGuardUntil = Date.now() + REVIEW_INPUT_GUARD_MS;
  if (state.needsQueueRebuildOnToday || getEffectiveTodayStr() !== state.todayStr) {
    rebuildQueueFromWords();
    return;
  }
  renderCurrentCard(false);
}

function captureCurrentExampleLineStates() {
  return state.lookupExampleLines.map((lineObj) => {
    const hasResolvedResult = Boolean(
      lineObj.translationResult
      || (lineObj.note && lineObj.note.zh),
    );
    const cachedText = !hasResolvedResult && lineObj.translationOpen
      ? getCachedExampleTranslation(lineObj.rawLine)
      : null;
    const effectiveResult = lineObj.translationResult
      ? { ...lineObj.translationResult }
      : (lineObj.note && lineObj.note.zh && lineObj.translationOpen
        ? { ok: true, text: lineObj.note.zh, isMachine: false }
        : (typeof cachedText === 'string' && cachedText.trim()
          ? { ok: true, text: cachedText, isMachine: true }
          : null));
    return {
      rawLine: lineObj.rawLine,
      isSplit: Boolean(lineObj.isSplit),
      grammarOpen: Boolean(lineObj.grammarOpen),
      translationOpen: Boolean(lineObj.translationOpen && effectiveResult),
      translationResult: effectiveResult,
    };
  });
}

function saveCurrentSenseLineStates() {
  if (!state.activeSenses || state.activeSenses.length < 2) return;
  state.senseLineStates.set(state.senseIndex, captureCurrentExampleLineStates());
}

function computeWordContentKey(word) {
  if (!word) return '';
  return JSON.stringify([
    word.word || '',
    Array.isArray(word.pos) ? word.pos : [],
    word.meaning || '',
    word.example || '',
  ]);
}

function resetSenseSessionState(cardId = null) {
  state.senseCardId = cardId;
  state.senseIndex = 0;
  state.senseRevealed = new Set();
  state.senseLineStates = new Map();
  state.pendingSensesRefresh = false;
  state.lastSenseNextClickAt = 0;
  state.suppressBackClicksUntil = 0;
  state.revealTouchGuardUntil = 0;
  state.todayReturnSnapshot = null;
  state.targetHighlightSeq += 1;
}

function getCardSensesInfo(word) {
  const mode = getCurrentMode();
  const valid = sensesManager.getWordSensesSync(word, mode);
  const hasValidSenses = Boolean(valid);
  const multiSenses = valid && Array.isArray(valid.senses) && valid.senses.length >= 2
    ? valid.senses
    : null;
  const signature = multiSenses ? JSON.stringify(multiSenses) : (hasValidSenses ? 'single' : '');
  return { hasValidSenses, multiSenses, signature };
}

function markLineTargetWordIndices(lineObj, indices) {
  if (!lineObj.targetWordIndices) {
    lineObj.targetWordIndices = new Set();
  }
  for (const idx of indices) {
    lineObj.targetWordIndices.add(idx);
    const btn = lineObj.wordButtons.get(idx);
    if (btn) {
      btn.classList.add('target-word');
    }
  }
}

async function applyTargetWordHighlights(word) {
  const seq = ++state.targetHighlightSeq;
  const headwordTokens = tokenizeExampleLine(word?.word || '')
    .filter((t) => t.type === 'word')
    .map((t) => t.lookupKey)
    .filter(Boolean);
  if (headwordTokens.length === 0) return;

  const linesSnapshot = [...state.lookupExampleLines];
  if (linesSnapshot.length === 0) return;

  if (headwordTokens.length === 1) {
    const targetKey = headwordTokens[0];
    const uniqueOtherKeys = new Set();

    for (const lineObj of linesSnapshot) {
      const exactIndices = [];
      for (const tok of lineObj.tokens) {
        if (tok.type !== 'word') continue;
        if (tok.lookupKey === targetKey) {
          exactIndices.push(tok.wordIndex);
        } else if (tok.lookupKey) {
          uniqueOtherKeys.add(tok.lookupKey);
        }
      }
      if (exactIndices.length > 0) {
        markLineTargetWordIndices(lineObj, exactIndices);
      }
    }

    if (uniqueOtherKeys.size === 0) return;
    const keysArr = [...uniqueOtherKeys];
    const inflResults = await Promise.all(
      keysArr.map((k) => lookupInflections(k).catch(() => ({ ok: false, lemmas: [] }))),
    );
    if (seq !== state.targetHighlightSeq) return;

    const matchedKeys = new Set();
    keysArr.forEach((k, i) => {
      const r = inflResults[i];
      if (r && r.ok && Array.isArray(r.lemmas) && r.lemmas.includes(targetKey)) {
        matchedKeys.add(k);
      }
    });
    if (matchedKeys.size === 0) return;

    for (const lineObj of linesSnapshot) {
      const inflIndices = [];
      for (const tok of lineObj.tokens) {
        if (tok.type === 'word' && matchedKeys.has(tok.lookupKey)) {
          inflIndices.push(tok.wordIndex);
        }
      }
      if (inflIndices.length > 0) {
        markLineTargetWordIndices(lineObj, inflIndices);
      }
    }
    return;
  }

  // 片語／多字目標詞：比對同一 runId 內連續單字（含變化形還原）
  const uniqueKeys = new Set();
  for (const lineObj of linesSnapshot) {
    for (const tok of lineObj.tokens) {
      if (tok.type === 'word' && tok.lookupKey) uniqueKeys.add(tok.lookupKey);
    }
  }
  const keysArr = [...uniqueKeys];
  const inflResults = await Promise.all(
    keysArr.map((k) => lookupInflections(k).catch(() => ({ ok: false, lemmas: [] }))),
  );
  if (seq !== state.targetHighlightSeq) return;

  const formsMap = new Map();
  keysArr.forEach((k, i) => {
    const forms = new Set([k]);
    const r = inflResults[i];
    if (r && r.ok && Array.isArray(r.lemmas)) {
      for (const l of r.lemmas) forms.add(l);
    }
    formsMap.set(k, forms);
  });

  const targetLen = headwordTokens.length;
  for (const lineObj of linesSnapshot) {
    const wordTokens = lineObj.tokens.filter((t) => t.type === 'word');
    const matchedIndices = [];
    for (let i = 0; i <= wordTokens.length - targetLen; i += 1) {
      const firstRun = wordTokens[i].runId;
      let ok = true;
      for (let j = 0; j < targetLen; j += 1) {
        const wt = wordTokens[i + j];
        if (wt.runId !== firstRun) {
          ok = false;
          break;
        }
        const forms = formsMap.get(wt.lookupKey);
        if (!forms || !forms.has(headwordTokens[j])) {
          ok = false;
          break;
        }
      }
      if (ok) {
        for (let j = 0; j < targetLen; j += 1) {
          matchedIndices.push(wordTokens[i + j].wordIndex);
        }
      }
    }
    if (matchedIndices.length > 0) {
      markLineTargetWordIndices(lineObj, matchedIndices);
    }
  }
}

function renderSenseBackView(word, { restoreLineStates = null } = {}) {
  const senses = state.activeSenses;
  if (!Array.isArray(senses) || senses.length < 2) return;
  const total = senses.length;
  const idx = Math.min(Math.max(state.senseIndex, 0), total - 1);
  state.senseIndex = idx;
  const sense = senses[idx];

  if (el['front-sense-count']) {
    el['front-sense-count'].textContent = `共 ${total} 個意思`;
    el['front-sense-count'].classList.remove('hidden');
  }
  el['back-pos']?.classList.add('hidden');
  el['back-senses-pending-hint']?.classList.add('hidden');

  if (el['back-sense-nav']) {
    el['back-sense-nav'].classList.remove('hidden');
  }
  if (el['back-sense-label']) {
    el['back-sense-label'].textContent = `第 ${idx + 1} 個意思，共 ${total} 個`;
  }
  if (el['back-sense-tabs']) {
    el['back-sense-tabs'].innerHTML = '';
    for (let i = 0; i < total; i += 1) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'sense-tab-btn';
      btn.textContent = String(i + 1);
      btn.dataset.senseIndex = String(i);
      btn.setAttribute('aria-label', `第 ${i + 1} 個意思`);
      btn.setAttribute('aria-pressed', i === idx ? 'true' : 'false');
      if (i === idx) {
        btn.setAttribute('aria-current', 'true');
      }
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        switchSense(i, { focusActiveTab: true });
      });
      el['back-sense-tabs'].appendChild(btn);
    }
  }

  if (el['back-sense-pos']) {
    const posList = Array.isArray(sense.pos) ? sense.pos.filter(Boolean) : [];
    renderPosChips(el['back-sense-pos'], posList);
    el['back-sense-pos'].classList.toggle('hidden', posList.length === 0);
  }

  const hasExamples = Array.isArray(sense.lines) && sense.lines.length > 0;
  const isRevealed = state.senseRevealed.has(idx);
  if (isRevealed) {
    el['back-sense-reveal-btn']?.classList.add('hidden');
    if (el['back-meaning']) {
      el['back-meaning'].textContent = sense.zh;
      el['back-meaning'].classList.remove('hidden');
    }
  } else {
    if (el['back-sense-reveal-btn']) {
      el['back-sense-reveal-btn'].textContent = hasExamples
        ? REVEAL_BTN_TEXT_WITH_EXAMPLE
        : REVEAL_BTN_TEXT_NO_EXAMPLE;
      el['back-sense-reveal-btn'].classList.remove('hidden');
    }
    if (el['back-meaning']) {
      el['back-meaning'].textContent = '';
      el['back-meaning'].classList.add('hidden');
    }
  }

  renderBackExample(word, { overrideLines: sense.lines });
  const statesToApply = restoreLineStates || state.senseLineStates.get(idx) || null;
  if (statesToApply) {
    applyRestoredExampleStates(statesToApply);
  }
  applyTargetWordHighlights(word);

  if (el['back-sense-next-wrap']) {
    el['back-sense-next-wrap'].classList.toggle('hidden', idx >= total - 1);
  }
}

function renderGeneralBackView(word, { hasValidSenses = false } = {}) {
  state.targetHighlightSeq += 1;
  el['front-sense-count']?.classList.add('hidden');
  if (el['front-sense-count']) el['front-sense-count'].textContent = '';
  el['back-sense-nav']?.classList.add('hidden');
  if (el['back-sense-tabs']) el['back-sense-tabs'].innerHTML = '';
  el['back-sense-pos']?.classList.add('hidden');
  el['back-sense-next-wrap']?.classList.add('hidden');

  el['back-pos']?.classList.remove('hidden');
  renderPosChips(el['back-pos'], word.pos);

  const showPending = shouldShowSensesPendingHint(word, {
    mode: getCurrentMode(),
    hasValidSenses,
  });
  el['back-senses-pending-hint']?.classList.toggle('hidden', !showPending);

  const hasExamples = groupExampleLines(word?.example || '').length > 0;
  const isRevealed = state.senseRevealed.has(0);
  if (isRevealed) {
    el['back-sense-reveal-btn']?.classList.add('hidden');
    if (el['back-meaning']) {
      el['back-meaning'].textContent = (word.meaning && word.meaning.trim())
        ? word.meaning
        : '（尚未填寫解釋）';
      el['back-meaning'].classList.remove('hidden');
    }
  } else {
    if (el['back-sense-reveal-btn']) {
      el['back-sense-reveal-btn'].textContent = hasExamples
        ? REVEAL_BTN_TEXT_WITH_EXAMPLE
        : REVEAL_BTN_TEXT_NO_EXAMPLE;
      el['back-sense-reveal-btn'].classList.remove('hidden');
    }
    if (el['back-meaning']) {
      el['back-meaning'].textContent = '';
      el['back-meaning'].classList.add('hidden');
    }
  }

  renderBackExample(word);
}

function renderCardSenseOrGeneralBack(word, { preserveSenseState = null } = {}) {
  const info = getCardSensesInfo(word);
  state.activeSenses = info.multiSenses;
  state.activeSensesSignature = info.signature;

  const nextSenseCount = info.multiSenses ? info.multiSenses.length : 1;
  const prevSenseCount = preserveSenseState
    ? (Number.isInteger(preserveSenseState.senseCount) ? preserveSenseState.senseCount : 1)
    : null;
  const sameCard = Boolean(
    preserveSenseState
    && (!preserveSenseState.cardId || preserveSenseState.cardId === word.id),
  );
  const canPreserveReveal = Boolean(
    sameCard
    && prevSenseCount === nextSenseCount
    && (!info.multiSenses || preserveSenseState.sensesSignature === info.signature),
  );

  let preserved = false;
  if (canPreserveReveal) {
    state.senseCardId = word.id;
    state.senseRevealed = new Set(
      [...(preserveSenseState.senseRevealed || [])].filter(
        (i) => Number.isInteger(i) && i >= 0 && i < nextSenseCount,
      ),
    );
    state.pendingSensesRefresh = false;
    if (info.multiSenses) {
      state.senseIndex = Number.isInteger(preserveSenseState.senseIndex)
        ? Math.min(Math.max(preserveSenseState.senseIndex, 0), nextSenseCount - 1)
        : 0;
      const sameLines = Boolean(
        (!preserveSenseState.contentKey || preserveSenseState.contentKey === computeWordContentKey(word))
        && preserveSenseState.sensesSignature === info.signature,
      );
      state.senseLineStates = sameLines
        ? new Map(preserveSenseState.senseLineStates || [])
        : new Map();
    } else {
      state.senseIndex = 0;
      state.senseLineStates = new Map();
    }
    preserved = true;
  } else {
    resetSenseSessionState(word.id);
  }

  if (info.multiSenses) {
    renderSenseBackView(word);
  } else {
    renderGeneralBackView(word, { hasValidSenses: info.hasValidSenses });
  }
  return preserved;
}

function switchSense(nextIndex, { fromNextBtn = false, focusActiveTab = false } = {}) {
  if (!state.activeSenses || state.activeSenses.length < 2) return;
  if (nextIndex < 0 || nextIndex >= state.activeSenses.length) return;
  const word = state.dueQueue[0];
  if (!word) return;

  if (!fromNextBtn) {
    state.lastSenseNextClickAt = 0;
  }

  if (nextIndex === state.senseIndex) {
    if (focusActiveTab) {
      const tabBtns = el['back-sense-tabs']?.querySelectorAll?.('.sense-tab-btn') || [];
      tabBtns[nextIndex]?.focus?.();
    }
    return;
  }

  saveCurrentSenseLineStates();
  stopAllAudio();
  closeWordLookupPanel({ stopAudio: true });

  state.senseIndex = nextIndex;
  renderSenseBackView(word);

  const backScroll = el['card-back']?.querySelector?.('.back-scroll');
  if (backScroll) backScroll.scrollTop = 0;
  if (el['card-back']) el['card-back'].scrollTop = 0;

  if (fromNextBtn || focusActiveTab) {
    const tabBtns = el['back-sense-tabs']?.querySelectorAll?.('.sense-tab-btn') || [];
    const targetTab = tabBtns[nextIndex];
    if (targetTab && typeof targetTab.focus === 'function') {
      targetTab.focus();
    } else {
      el['back-sense-label']?.focus?.();
    }
  }
}

function getBackDisplayedWord() {
  const current = state.dueQueue[0] || null;
  if (state.backDisplayedWord && current && state.backDisplayedWord.id === current.id) {
    return state.backDisplayedWord;
  }
  return current;
}

function handleRevealSenseMeaning() {
  const word = getBackDisplayedWord();
  if (!word) return;
  const backScroll = el['card-back']?.querySelector?.('.back-scroll');
  const prevScrollTop = backScroll ? (backScroll.scrollTop || 0) : 0;
  const wasAnyRevealed = isAnyMeaningRevealed();

  if (state.activeSenses && state.activeSenses.length >= 2) {
    const sense = state.activeSenses[state.senseIndex];
    if (!sense) return;
    state.senseRevealed.add(state.senseIndex);
    el['back-sense-reveal-btn']?.classList.add('hidden');
    if (el['back-meaning']) {
      el['back-meaning'].textContent = sense.zh;
      el['back-meaning'].classList.remove('hidden');
      el['back-meaning'].focus?.({ preventScroll: true });
    }
  } else {
    state.senseRevealed.add(0);
    el['back-sense-reveal-btn']?.classList.add('hidden');
    if (el['back-meaning']) {
      el['back-meaning'].textContent = (word.meaning && word.meaning.trim())
        ? word.meaning
        : '（尚未填寫解釋）';
      el['back-meaning'].classList.remove('hidden');
      el['back-meaning'].focus?.({ preventScroll: true });
    }
  }

  if (!wasAnyRevealed) {
    renderCardPictures(word, { force: true, useSnapshot: state.pendingPicturesRefresh });
    renderCardExtraSections(word);
  }

  if (backScroll) {
    backScroll.scrollTop = prevScrollTop;
  }
}

function refreshCurrentCardSenses() {
  if (getCurrentMode() !== 'github' || state.dueQueue.length === 0) return;
  const currentWord = state.dueQueue[0];
  if (!currentWord || state.renderedCardId !== currentWord.id) return;

  const info = getCardSensesInfo(currentWord);
  if (info.signature === state.activeSensesSignature) {
    return;
  }

  const activeView = getActiveViewId();
  const modalOpen = Boolean(el['settings-modal'] && !el['settings-modal'].classList.contains('hidden'));
  // T-015 #8 & AC-06：正在看背面時延後至重新翻面或換卡再套用，避免按鈕移動或重蓋／打開內容
  const isUserBusy = state.isFlipped || state.lookupOpen || activeView !== 'review-view' || modalOpen;
  if (isUserBusy) {
    state.pendingSensesRefresh = true;
    return;
  }

  stopAllAudio();
  state.pendingSensesRefresh = false;
  const snap = snapshotSenseSessionState(currentWord);
  renderCardSenseOrGeneralBack(currentWord, { preserveSenseState: snap });
  renderCardPictures(currentWord, { force: true });
  renderCardExtraSections(currentWord);
}

function renderCardContent(word, { grow = false, preserveSenseState = null } = {}) {
  if (!word) return false;
  state.renderedCardId = word.id;
  state.backDisplayedWord = JSON.parse(JSON.stringify(word));
  state.pendingBackCardRefresh = false;
  closeWordLookupPanel({ stopAudio: true });
  resetExampleTranslationUI();

  // 植物、已回報標示與單字字級
  renderCardPlant(word, { grow });
  state.pendingReportedBadgeRefresh = false;
  renderCardReportedBadge(word, { force: true });
  if (el.flashcard && typeof el.flashcard.style?.setProperty === 'function') {
    el.flashcard.style.setProperty('--word-fs', `${computeFrontWordFontSizePx(word.word)}px`);
  }

  // 正面
  el['front-level'].textContent = `Lv. ${word.level}`;
  el['front-due'].textContent = word.due ? `到期 ${word.due}` : '';
  el['front-word'].textContent = word.word || '';
  renderPosChips(el['front-pos'], word.pos);

  // 背面（一次看一個意思 或 一般顯示）——先決定 senseRevealed，再繪製記憶小圖與附屬區塊
  el['back-word'].textContent = word.word || '';
  el['back-level'].textContent = `Lv. ${word.level}`;

  const sensePreserved = renderCardSenseOrGeneralBack(word, { preserveSenseState });

  state.pendingPicturesRefresh = false;
  renderCardPictures(word, { force: true });
  renderCardExtraSections(word);

  updateDecisionHints(word);

  // 發音支援檢查
  const speechOk = isAnyPronunciationSupported();
  el['front-speak-btn'].classList.toggle('hidden', !speechOk);
  el['back-speak-word-btn'].classList.toggle('hidden', !speechOk);

  // 預先下載目前與接下來 3 張卡片的單字與每一行例句錄音、例句拆句說明、記憶小圖（非阻塞）
  prefetchUpcomingAudio();
  prefetchUpcomingNotes();
  prefetchUpcomingPictures();
  return sensePreserved;
}

function resetCardScrollPositions() {
  const frontCenter = el['card-front']?.querySelector?.('.front-center');
  const backScroll = el['card-back']?.querySelector?.('.back-scroll');
  if (frontCenter) frontCenter.scrollTop = 0;
  if (el['card-front']) el['card-front'].scrollTop = 0;
  if (el['card-back']) el['card-back'].scrollTop = 0;
  if (backScroll) backScroll.scrollTop = 0;
  state.pendingBackScrollReset = Boolean(el['card-back']?.classList?.contains('hidden'));
}

function renderCurrentCard(withEnterAnimation = false) {
  closeWordLookupPanel({ stopAudio: true });
  stopAllAudio();
  resetExampleTranslationUI();
  state.isFlipped = false;
  showView(state.dueQueue.length === 0 ? 'done-view' : 'review-view');
  renderTopbar();
  updateUndoUI();

  if (state.dueQueue.length === 0) {
    state.renderedCardId = null;
    state.backDisplayedWord = null;
    state.pendingBackCardRefresh = false;
    state.renderedBackPicsKey = '';
    state.renderedCardPicsList = [];
    state.pendingPicturesRefresh = false;
    state.renderedReportedBadgeKey = '';
    state.pendingReportedBadgeRefresh = false;
    resetSenseSessionState(null);
    renderDoneView();
    return;
  }

  const word = state.dueQueue[0];
  const card = el.flashcard;

  card.classList.remove('anim-enter', 'anim-flip', 'anim-exit-left', 'anim-exit-right');
  card.style.transform = '';
  card.style.opacity = '';
  if (withEnterAnimation && shouldAnimate()) {
    void card.offsetWidth;
    card.classList.add('anim-enter');
  }

  el['card-front'].classList.remove('hidden');
  el['card-back'].classList.add('hidden');
  updateSkyState('review-view');
  renderCardContent(word, { grow: withEnterAnimation });
  resetCardScrollPositions();
}

function flipCard() {
  if (state.dueQueue.length === 0 || state.isAnimating) return;
  closeWordLookupPanel({ stopAudio: true });
  stopAllAudio();
  if (state.pendingBackCardRefresh && state.dueQueue[0]) {
    // PR #28 F1：翻回正面時一次將整張卡（正面＋背面）換成同步後的最新同版本，依第 8 點保留點開狀態
    const currentWord = state.dueQueue[0];
    const snap = snapshotSenseSessionState(state.backDisplayedWord || currentWord);
    state.pendingBackCardRefresh = false;
    state.pendingSensesRefresh = false;
    state.pendingPicturesRefresh = false;
    state.pendingReportedBadgeRefresh = false;
    renderCardContent(currentWord, { preserveSenseState: snap });
    state.pendingBackScrollReset = true;
  } else if (state.pendingSensesRefresh && state.dueQueue[0]) {
    state.pendingSensesRefresh = false;
    const currentWord = state.dueQueue[0];
    const snap = snapshotSenseSessionState(state.backDisplayedWord || currentWord);
    renderCardSenseOrGeneralBack(currentWord, { preserveSenseState: snap });
    renderCardPictures(currentWord, { force: true });
    renderCardExtraSections(currentWord);
    state.pendingBackScrollReset = true;
  }
  state.isFlipped = !state.isFlipped;
  if (state.isFlipped && state.pendingPicturesRefresh && state.dueQueue[0]) {
    state.pendingPicturesRefresh = false;
    renderCardPictures(state.dueQueue[0], { force: true });
  }
  if (state.isFlipped && state.pendingReportedBadgeRefresh && state.dueQueue[0]) {
    state.pendingReportedBadgeRefresh = false;
    renderCardReportedBadge(state.dueQueue[0], { force: true });
  }
  el['card-front'].classList.toggle('hidden', state.isFlipped);
  el['card-back'].classList.toggle('hidden', !state.isFlipped);
  if (state.isFlipped && state.pendingBackScrollReset) {
    const backScroll = el['card-back']?.querySelector?.('.back-scroll');
    if (el['card-back']) el['card-back'].scrollTop = 0;
    if (backScroll) backScroll.scrollTop = 0;
    state.pendingBackScrollReset = false;
  }
  updateSkyState('review-view');
  if (shouldAnimate()) {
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
  state.wordsVersion += 1;
}

function handleDecision(outcome) {
  if (state.dueQueue.length === 0 || state.isAnimating) return;
  if (Date.now() < state.reviewInputGuardUntil) return;
  closeWordLookupPanel({ stopAudio: true });
  stopAllAudio();
  resetExampleTranslationUI();

  const mode = getCurrentMode();
  const todayStr = getEffectiveTodayStr();
  if (todayStr !== state.todayStr) {
    state.todayStr = todayStr;
    if (mode === 'github') {
      state.undoStacks.github = [];
    }
  }

  syncRememberStreakContext();
  const streakBefore = state.rememberStreak;

  const currentWord = state.dueQueue[0];
  const hadPendingBefore = Object.prototype.hasOwnProperty.call(state.pending, currentWord.id);
  const previousPendingEntry = hadPendingBefore ? { ...state.pending[currentWord.id] } : null;

  const updatedWord = reviewWord(currentWord, outcome, todayStr, {
    intervals: state.settings.intervals,
  });

  // 立即更新記憶體與本機儲存（AC-04 保證關閉重開不遺失）
  recordPendingBaseIfFirstChange(currentWord.id, currentWord, mode);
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
    streakBefore,
    streakEpoch: state.streakEpoch,
  });
  if (stack.length > 30) {
    stack.shift();
  }

  state.dueQueue.shift();
  state.sessionReviewed += 1;
  updateStreakForToday(todayStr);
  updateSyncIndicator();

  // 播放必須留在點擊／觸控事件中同步呼叫；最後一張只播完成音效
  const finishedSession = state.dueQueue.length === 0;
  if (finishedSession) {
    playCompleteSound(state.settings.sound);
  } else if (outcome === 'remember') {
    playRememberSound(state.settings.sound, streakBefore);
  } else {
    playForgotSound(state.settings.sound);
  }
  state.rememberStreak = outcome === 'remember' && !finishedSession ? streakBefore + 1 : 0;

  const advance = () => {
    state.isAnimating = false;
    const activeView = getActiveViewId();
    if (activeView === 'review-view' || activeView === 'done-view') {
      renderCurrentCard(true);
    } else {
      renderTopbar();
      updateUndoUI();
    }
    // 每滿 10 張或今日全部複習完時自動批次同步
    if (getCurrentMode() === 'github' && (getPendingCount() >= BATCH_SYNC_THRESHOLD || finishedSession)) {
      syncNow({ silent: true });
    }
  };

  if (shouldAnimate()) {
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
  closeWordLookupPanel({ stopAudio: true });
  stopAllAudio();

  const entry = stack.pop();
  const prev = entry.previousWord;
  const reviewedUpdatedAt = entry.reviewedWord ? entry.reviewedWord.updatedAt : null;
  const currentInMemory = state.words.find((w) => w.id === prev.id) || null;

  // 若這個字在復原前已被另一台裝置更新（本機已同步到較新的遠端版本），不覆蓋並提示
  if (mode === 'github' && reviewedUpdatedAt) {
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

  // 只還原等級與日期相關欄位，保留最新編輯內容
  const baseRestored = currentInMemory
    ? {
      ...currentInMemory,
      level: prev.level,
      due: prev.due,
      lastReviewed: prev.lastReviewed,
      legacyErrorDate: prev.legacyErrorDate,
    }
    : { ...prev };

  let restoredWord = baseRestored;
  if (mode === 'github') {
    // PR #26 F2：復原時保留最早的基準，不刪除；若先前已同步且無基準，以復原前記憶體中的版本作基準；
    // 同時記下剛剛復原的那筆複習狀態（ownReviewStates），避免被已送達或傳送中的同筆複習蓋回，並保留遠端內容修正。
    if (!Object.prototype.hasOwnProperty.call(state.pendingBases, prev.id) && !Object.prototype.hasOwnProperty.call(state.pending, prev.id)) {
      recordPendingBaseIfFirstChange(prev.id, currentInMemory || prev, mode);
    }
    if (entry.reviewedWord) {
      recordPendingOwnReview(prev.id, entry.reviewedWord, mode);
    }
    restoredWord = {
      ...baseRestored,
      updatedAt: createNewerIso(reviewedUpdatedAt),
    };
    applyWordUpdateInMemory(restoredWord);
    state.pending[prev.id] = restoredWord;
    if (reviewedUpdatedAt) {
      state.undoGuards[prev.id] = reviewedUpdatedAt;
      saveUndoGuards(state.undoGuards);
    }
  } else {
    applyWordUpdateInMemory(baseRestored);
    if (entry.hadPendingBefore && entry.previousPendingEntry) {
      state.pending[prev.id] = {
        ...baseRestored,
        updatedAt: entry.previousPendingEntry.updatedAt,
      };
    } else {
      delete state.pending[prev.id];
    }
  }

  saveCachedWords(state.words, mode);
  savePendingChanges(state.pending, mode);

  syncRememberStreakContext();
  state.rememberStreak = entry.streakEpoch === state.streakEpoch ? entry.streakBefore : 0;

  // 放回清單前先移除同 id 卡片，避免重複出現
  state.dueQueue = state.dueQueue.filter((w) => w.id !== restoredWord.id);
  state.dueQueue.unshift(restoredWord);
  state.sessionReviewed = Math.max(0, state.sessionReviewed - 1);

  updateSyncIndicator();
  renderCurrentCard(true);
  showToast(`已復原「${restoredWord.word}」`);
}

function rebuildQueueFromWords() {
  state.needsQueueRebuildOnToday = false;
  state.todayStr = getEffectiveTodayStr();
  state.dueQueue = getDueWords(state.words, state.todayStr);
  state.sessionTotal = state.dueQueue.length;
  state.sessionReviewed = 0;
  renderCurrentCard(true);
}

function mergeDueQueuePreservingOrder(prevQueue, allWords, todayStr) {
  const freshDue = getDueWords(allWords, todayStr);
  if (!Array.isArray(prevQueue) || prevQueue.length === 0) {
    return freshDue;
  }
  const freshById = new Map(freshDue.map((w) => [w.id, w]));
  const kept = [];
  const seen = new Set();
  for (const prev of prevQueue) {
    if (!prev || !prev.id) continue;
    const updated = freshById.get(prev.id);
    if (updated) {
      kept.push(updated);
      seen.add(prev.id);
    }
  }
  for (const item of freshDue) {
    if (!seen.has(item.id)) {
      kept.push(item);
    }
  }
  return kept;
}

function refreshDueQueueAfterSync() {
  const prevToday = state.todayStr;
  const currentToday = getEffectiveTodayStr();
  const dateChanged = currentToday !== prevToday;
  state.todayStr = currentToday;
  if (dateChanged) {
    state.undoStacks.github = [];
  }

  const activeView = getActiveViewId();
  const fromSearchEditSync = Boolean(state.preserveDueOrderOnNextSync);
  state.preserveDueOrderOnNextSync = false;
  const preserveOrder = !dateChanged && (
    activeView === 'search-view'
    || (activeView === 'word-form-view' && state.wordFormMode === 'edit' && state.editReturnTarget === 'search')
    || fromSearchEditSync
  );

  if (activeView === 'word-form-view' || activeView === 'search-view' || activeView === 'report-view') {
    state.dueQueue = preserveOrder
      ? mergeDueQueuePreservingOrder(state.dueQueue, state.words, state.todayStr)
      : getDueWords(state.words, state.todayStr);
    if (dateChanged) {
      state.needsQueueRebuildOnToday = true;
    }
    if (activeView === 'search-view') {
      renderSearchView({ preserveBatchCount: true, restoreScroll: true });
    }
    renderTopbar();
    return;
  }

  const prevCurrent = state.dueQueue[0] || null;
  const prevQueueLen = state.dueQueue.length;

  state.dueQueue = preserveOrder
    ? mergeDueQueuePreservingOrder(state.dueQueue, state.words, state.todayStr)
    : getDueWords(state.words, state.todayStr);
  const nextCurrent = state.dueQueue[0] || null;

  if (activeView !== 'review-view' && activeView !== 'done-view') {
    return;
  }

  const becameEmpty = prevQueueLen > 0 && state.dueQueue.length === 0;
  const becameNonEmpty = prevQueueLen === 0 && state.dueQueue.length > 0;
  const sameCardUpdated = Boolean(
    activeView === 'review-view'
    && !becameEmpty
    && !becameNonEmpty
    && prevCurrent
    && nextCurrent
    && prevCurrent.id === nextCurrent.id
    && JSON.stringify(prevCurrent) !== JSON.stringify(nextCurrent),
  );
  const currentChanged = !prevCurrent || !nextCurrent
    || prevCurrent.id !== nextCurrent.id
    || JSON.stringify(prevCurrent) !== JSON.stringify(nextCurrent);

  if (sameCardUpdated) {
    if (state.isFlipped) {
      // PR #28 F1：停在背面時維持翻面時的同一版本（不當場改任何背面文字／詞性／解釋／例句／按鈕／相似詞／備註／延伸說明），
      // 延後至翻回正面或換卡時一次換成最新版；複習／編輯／同步仍讀取 state.dueQueue[0] 最新資料
      state.pendingBackCardRefresh = true;
      renderCardPlant(nextCurrent);
      el['front-level'].textContent = `Lv. ${nextCurrent.level}`;
      el['front-due'].textContent = nextCurrent.due ? `到期 ${nextCurrent.due}` : '';
      el['front-word'].textContent = nextCurrent.word || '';
      renderPosChips(el['front-pos'], nextCurrent.pos);
      updateDecisionHints(nextCurrent);
      refreshCurrentCardPictures();
      refreshCurrentCardReportedBadge();
    } else {
      const snap = snapshotSenseSessionState(state.backDisplayedWord || prevCurrent);
      renderCardContent(nextCurrent, { preserveSenseState: snap });
    }
    renderTopbar();
    updateUndoUI();
  } else if (becameEmpty || becameNonEmpty || currentChanged) {
    renderCurrentCard(false);
  } else {
    if (state.lookupOpen) {
      closeWordLookupPanel({ stopAudio: true });
    }
    if (activeView === 'done-view' && state.dueQueue.length === 0) {
      renderDoneView();
    }
    renderTopbar();
    updateUndoUI();
  }
}

function onInvalidatedSyncLockReleased() {
  if (getActiveViewId() !== 'loading-view') {
    updateSyncIndicator();
  }
  if (state.syncQueued) {
    state.syncQueued = false;
    const nextPreserveDueOrder = state.preserveDueOrderOnQueuedSync;
    state.preserveDueOrderOnQueuedSync = false;
    if (getCurrentMode() === 'github' && getToken() && getPendingCount() > 0 && !isBrowserOffline()) {
      if (nextPreserveDueOrder) {
        state.preserveDueOrderOnNextSync = true;
      }
      syncNow({ silent: true, queueIfBusy: true });
    }
  }
}

function isBrowserOffline() {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

async function syncNow({ silent = false, queueIfBusy = false } = {}) {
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
  if (state.isSyncing) {
    if (queueIfBusy) {
      state.syncQueued = true;
    }
    return false;
  }
  if (isBrowserOffline()) {
    updateSyncIndicator();
    if (!silent) showToast('目前離線，變更已保存在本機，待連線後同步');
    return false;
  }

  state.isSyncing = true;
  const syncTokenEpoch = state.tokenEpoch;
  updateSyncIndicator('syncing', '同步中…');

  // 確保不會與正在進行的回報 PUT 同時寫入 GitHub（T-014 #14）
  await reportsManager.waitForIdle();
  if (syncTokenEpoch !== state.tokenEpoch || !getToken() || getCurrentMode() !== 'github') {
    state.isSyncing = false;
    state.syncQueued = false;
    updateSyncIndicator();
    return false;
  }

  // 一律從 GitHub 專屬儲存讀取快照，確保不會混入其他模式資料
  const pendingSnapshot = { ...loadPendingChanges('github') };
  const pendingBasesSnapshot = { ...loadPendingBases() };
  const pendingOwnReviewsSnapshot = { ...loadPendingOwnReviews() };
  const undoGuardsSnapshot = { ...loadUndoGuards() };

  try {
    const {
      words: mergedWords,
      syncedIds,
      skippedUndoIds = [],
      conflictedUndoWords = [],
    } = await syncPendingToGitHub(token, pendingSnapshot, {
      undoGuards: undoGuardsSnapshot,
      pendingBases: pendingBasesSnapshot,
      pendingOwnReviews: pendingOwnReviewsSnapshot,
    });

    // 完成時只讀寫 GitHub 專屬儲存，保留同步期間新增的真實複習結果
    const latestGithubPending = loadPendingChanges('github');
    const latestGithubPendingBases = loadPendingBases();
    const latestGithubPendingOwnReviews = loadPendingOwnReviews();
    const latestGithubUndoGuards = loadUndoGuards();
    for (const id of [...syncedIds, ...skippedUndoIds]) {
      if (
        latestGithubPending[id]
        && pendingSnapshot[id]
        && latestGithubPending[id].updatedAt === pendingSnapshot[id].updatedAt
      ) {
        delete latestGithubPending[id];
        delete latestGithubPendingBases[id];
        delete latestGithubPendingOwnReviews[id];
        delete latestGithubUndoGuards[id];
      }
    }
    reconcileUndoAfterSync(mergedWords, pendingSnapshot, syncedIds, latestGithubPending, latestGithubUndoGuards);
    savePendingChanges(latestGithubPending, 'github');
    savePendingBases(latestGithubPendingBases);
    savePendingOwnReviews(latestGithubPendingOwnReviews);
    saveUndoGuards(latestGithubUndoGuards);

    const updatedGithubWords = mergeWords(
      mergedWords,
      latestGithubPending,
      latestGithubPendingBases,
      latestGithubPendingOwnReviews,
    );
    saveCachedWords(updatedGithubWords, 'github');

    state.meta.lastSyncAt = new Date().toISOString();
    saveMeta(state.meta);
    state.isSyncing = false;

    // 若等待同步回應期間使用者已清除權杖，絕不可覆蓋設定畫面或顯示真實單字（T-006 #9）
    if (syncTokenEpoch !== state.tokenEpoch || !getToken()) {
      state.syncQueued = false;
      state.preserveDueOrderOnNextSync = false;
      state.preserveDueOrderOnQueuedSync = false;
      updateSyncIndicator();
      return false;
    }

    // 若等待同步回應期間使用者已切到範例模式，不得更動目前模式的記憶體狀態、清單與畫面
    if (getCurrentMode() !== 'github') {
      state.syncQueued = false;
      state.preserveDueOrderOnNextSync = false;
      state.preserveDueOrderOnQueuedSync = false;
      updateSyncIndicator();
      return true;
    }

    state.pending = latestGithubPending;
    state.pendingBases = latestGithubPendingBases;
    state.pendingOwnReviews = latestGithubPendingOwnReviews;
    state.undoGuards = latestGithubUndoGuards;
    state.words = updatedGithubWords;
    state.wordsVersion += 1;
    state.lastLoadFailed = false;

    updateSyncIndicator();
    refreshDueQueueAfterSync();
    refreshNotesManifestAndPrefetch(token);
    refreshSensesInBackground(token);
    refreshPicturesInBackground(token);

    if (conflictedUndoWords.length > 0) {
      const names = conflictedUndoWords.map((c) => `「${c.word}」`).join('、');
      showToast(`${names}已被其他裝置更新，未覆蓋遠端資料`, 4200);
    } else if (!silent) {
      showToast(syncedIds.length > 0 ? `已同步 ${syncedIds.length} 筆變更` : '已與 GitHub 保持最新');
    }

    // 若同步進行中又有新增／編輯排隊等待同步，立即再同步一次
    if (state.syncQueued) {
      state.syncQueued = false;
      const nextPreserveDueOrder = state.preserveDueOrderOnQueuedSync;
      state.preserveDueOrderOnQueuedSync = false;
      if (getCurrentMode() === 'github' && getToken() && getPendingCount() > 0 && !isBrowserOffline()) {
        if (nextPreserveDueOrder) {
          state.preserveDueOrderOnNextSync = true;
        }
        return syncNow({ silent: true, queueIfBusy: true });
      }
    }

    // words.json 同步完成後，依序補送待送回報並更新已回報清單（不影響主同步結果）
    syncReportsAfterMainSync(token, syncTokenEpoch);
    return true;
  } catch (err) {
    state.isSyncing = false;
    state.syncQueued = false;
    if (syncTokenEpoch !== state.tokenEpoch || !getToken()) {
      state.preserveDueOrderOnNextSync = false;
      state.preserveDueOrderOnQueuedSync = false;
      updateSyncIndicator();
      return false;
    }
    if (getCurrentMode() !== 'github') {
      state.preserveDueOrderOnNextSync = false;
      state.preserveDueOrderOnQueuedSync = false;
      updateSyncIndicator();
      return false;
    }
    // T-010 #18：同一權杖、同一模式的寫入失敗保留順序標記，重試成功時維持今日卡片、順序與翻面
    if (state.preserveDueOrderOnQueuedSync) {
      state.preserveDueOrderOnNextSync = true;
      state.preserveDueOrderOnQueuedSync = false;
    }
    if (isBrowserOffline()) {
      updateSyncIndicator();
    } else {
      updateSyncIndicator('error', '同步失敗');
    }
    if (!silent) {
      showToast(err.message || '同步失敗，結果仍保存在本機', 4000);
    }
    return false;
  }
}

async function loadFromGitHub(token, { isInitialSetup = false, commitTokenOnSuccess = false } = {}) {
  const reqId = ++modeLoadSeq;
  activeTokenSaveSeq += 1; // 新的模式讀取使先前進行中的儲存權杖作廢
  state.pendingInitialGithubReload = false;
  const loadTokenEpoch = state.tokenEpoch;

  // 啟動或返回時若有待同步資料且已有本機快取：先顯示本機快取讓使用者立即複習，
  // 寫入則交由 syncNow 在背景繼續（不替寫入加逾時、不重複寫入、不遺失待同步資料與背景期間的新複習）
  if (!isInitialSetup && !commitTokenOnSuccess) {
    const pendingSnapshot = loadPendingChanges('github');
    const hasPending = Object.keys(pendingSnapshot).length > 0;
    const cached = loadCachedWords('github');
    if (hasPending && cached && cached.length > 0) {
      state.activeModeLoad = null;
      state.pending = pendingSnapshot;
      state.pendingBases = loadPendingBases();
      state.pendingOwnReviews = loadPendingOwnReviews();
      state.undoGuards = loadUndoGuards();
      state.meta.mode = 'github';
      saveMeta(state.meta);
      state.words = mergeWords(cached, state.pending, state.pendingBases, state.pendingOwnReviews);
      state.wordsVersion += 1;
      state.lastLoadFailed = false;
      updateSyncIndicator();
      rebuildQueueFromWords();
      refreshSensesInBackground(token);
      refreshPicturesInBackground(token);
      if (!isBrowserOffline()) {
        syncNow({ silent: true, queueIfBusy: true });
      }
      return true;
    }
  }

  const loadObj = { reqId, tokenEpoch: loadTokenEpoch };
  state.activeModeLoad = loadObj;

  showView('loading-view');
  el['loading-text'].textContent = '正在從 GitHub 讀取單字庫…';
  updateSyncIndicator('syncing', '讀取中…');

  let acquiredSyncLock = false;
  try {
    // 一律讀取 GitHub 專屬的待同步佇列、基準與復原保護，避免混入範例模式資料
    const pendingSnapshot = { ...loadPendingChanges('github') };
    const pendingBasesSnapshot = { ...loadPendingBases() };
    const pendingOwnReviewsSnapshot = { ...loadPendingOwnReviews() };
    const undoGuardsSnapshot = { ...loadUndoGuards() };
    const hasPending = Object.keys(pendingSnapshot).length > 0;
    let words;
    let conflictedUndoWords = [];

    if (hasPending && !state.isSyncing) {
      await reportsManager.waitForIdle();
      state.isSyncing = true;
      acquiredSyncLock = true;
      const result = await syncPendingToGitHub(token, pendingSnapshot, {
        undoGuards: undoGuardsSnapshot,
        pendingBases: pendingBasesSnapshot,
        pendingOwnReviews: pendingOwnReviewsSnapshot,
      });
      const latestGithubPending = loadPendingChanges('github');
      const latestGithubPendingBases = loadPendingBases();
      const latestGithubPendingOwnReviews = loadPendingOwnReviews();
      const latestGithubUndoGuards = loadUndoGuards();
      const resolvedIds = [...(result.syncedIds || []), ...(result.skippedUndoIds || [])];
      for (const id of resolvedIds) {
        if (
          latestGithubPending[id]
          && pendingSnapshot[id]
          && latestGithubPending[id].updatedAt === pendingSnapshot[id].updatedAt
        ) {
          delete latestGithubPending[id];
          delete latestGithubPendingBases[id];
          delete latestGithubPendingOwnReviews[id];
          delete latestGithubUndoGuards[id];
        }
      }
      reconcileUndoAfterSync(result.words, pendingSnapshot, result.syncedIds || [], latestGithubPending, latestGithubUndoGuards);
      savePendingChanges(latestGithubPending, 'github');
      savePendingBases(latestGithubPendingBases);
      savePendingOwnReviews(latestGithubPendingOwnReviews);
      saveUndoGuards(latestGithubUndoGuards);
      words = mergeWords(result.words, latestGithubPending, latestGithubPendingBases, latestGithubPendingOwnReviews);
      conflictedUndoWords = result.conflictedUndoWords || [];
    } else {
      const result = await fetchWordsFromGitHub(token);
      words = mergeWords(result.words, loadPendingChanges('github'), loadPendingBases(), loadPendingOwnReviews());
    }

    const releasedSyncLock = acquiredSyncLock;
    if (acquiredSyncLock) {
      state.isSyncing = false;
      acquiredSyncLock = false;
    }

    // 若等待回應期間已有更新的模式切換、儲存權杖成功或清除權杖，絕不可覆蓋畫面或顯示真實單字
    if (reqId !== modeLoadSeq || loadTokenEpoch !== state.tokenEpoch) {
      if (releasedSyncLock) {
        onInvalidatedSyncLockReleased();
      }
      return false;
    }

    saveCachedWords(words, 'github');
    state.meta.lastSyncAt = new Date().toISOString();
    saveMeta(state.meta);

    if (commitTokenOnSuccess) {
      const prevToken = getToken();
      if (prevToken && prevToken !== token) {
        reportsManager.clearStatusCacheForTokenChange();
        await Promise.all([
          notesManager.clearCache().catch(() => {}),
          sensesManager.clearCache().catch(() => {}),
          picturesManager.clearCache().catch(() => {}),
        ]);
        if (reqId !== modeLoadSeq || loadTokenEpoch !== state.tokenEpoch) {
          return false;
        }
        state.renderedBackPicsKey = '';
        state.pendingPicturesRefresh = false;
        state.renderedReportedBadgeKey = '';
        state.pendingReportedBadgeRefresh = false;
        resetSenseSessionState(null);
      }
      saveToken(token);
    }
    state.pending = loadPendingChanges('github');
    state.pendingBases = loadPendingBases();
    state.pendingOwnReviews = loadPendingOwnReviews();
    state.undoGuards = loadUndoGuards();
    state.words = words;
    state.wordsVersion += 1;
    state.lastLoadFailed = false;
    state.meta.mode = 'github';
    saveMeta(state.meta);

    updateSyncIndicator();
    rebuildQueueFromWords();
    refreshNotesManifestAndPrefetch(token);
    refreshSensesInBackground(token);
    refreshPicturesInBackground(token);
    syncReportsAfterMainSync(token, loadTokenEpoch);

    if (conflictedUndoWords.length > 0) {
      const names = conflictedUndoWords.map((c) => `「${c.word}」`).join('、');
      showToast(`${names}已被其他裝置更新，未覆蓋遠端資料`, 4200);
    } else if (isInitialSetup) {
      showToast(`連線成功，已載入 ${words.length} 筆單字`);
    }
    return true;
  } catch (err) {
    const releasedSyncLock = acquiredSyncLock;
    if (acquiredSyncLock) {
      state.isSyncing = false;
      acquiredSyncLock = false;
    }
    if (reqId !== modeLoadSeq || loadTokenEpoch !== state.tokenEpoch) {
      if (releasedSyncLock) {
        onInvalidatedSyncLockReleased();
      }
      return false;
    }
    const cached = loadCachedWords('github');
    if (!isInitialSetup && cached && cached.length > 0) {
      // 離線或暫時失敗時，仍可用本機快取 + 待同步資料繼續複習
      state.pending = loadPendingChanges('github');
      state.pendingBases = loadPendingBases();
      state.pendingOwnReviews = loadPendingOwnReviews();
      state.undoGuards = loadUndoGuards();
      state.meta.mode = 'github';
      saveMeta(state.meta);
      state.words = mergeWords(cached, state.pending, state.pendingBases, state.pendingOwnReviews);
      state.wordsVersion += 1;
      state.lastLoadFailed = false;
      updateSyncIndicator('error', '離線快取');
      rebuildQueueFromWords();
      refreshSensesInBackground(token);
      refreshPicturesInBackground(token);
      showToast(`無法連線 GitHub，已載入本機快取（${err.message}）`, 4200);
      return true;
    }
    state.lastLoadFailed = true;
    updateSyncIndicator('error', '連線失敗');
    throw err;
  } finally {
    if (state.activeModeLoad === loadObj) {
      state.activeModeLoad = null;
    }
  }
}

/**
 * 設定頁儲存權杖：獨立序號管理。
 * - 後來的儲存權杖、切換範例、返回單字庫或清除權杖，都會立即讓它作廢（不存權杖、不換畫面、不跳提示）。
 * - 驗證失敗時：若原本的讀取仍有效就讓它繼續；否則回到使用者目前所在模式的畫面。
 */
async function saveTokenFromSettings(token) {
  const saveSeq = ++activeTokenSaveSeq;
  const saveTokenEpoch = state.tokenEpoch;
  const saveModeSeq = modeLoadSeq;

  const isSaveStillValid = () => (
    saveSeq === activeTokenSaveSeq
    && saveTokenEpoch === state.tokenEpoch
    && modeLoadSeq === saveModeSeq
  );

  const startedOnReportView = getActiveViewId() === 'report-view';
  if (!startedOnReportView && getActiveViewId() !== 'loading-view') {
    showView('loading-view');
    el['loading-text'].textContent = '正在從 GitHub 讀取單字庫…';
    updateSyncIndicator('syncing', '讀取中…');
  } else if (startedOnReportView) {
    updateSyncIndicator('syncing', '讀取中…');
  }

  let acquiredSyncLock = false;
  try {
    const pendingSnapshot = { ...loadPendingChanges('github') };
    const pendingBasesSnapshot = { ...loadPendingBases() };
    const pendingOwnReviewsSnapshot = { ...loadPendingOwnReviews() };
    const undoGuardsSnapshot = { ...loadUndoGuards() };
    const hasPending = Object.keys(pendingSnapshot).length > 0;
    let words;
    let conflictedUndoWords = [];

    if (hasPending && !state.isSyncing) {
      await reportsManager.waitForIdle();
      state.isSyncing = true;
      acquiredSyncLock = true;
      const result = await syncPendingToGitHub(token, pendingSnapshot, {
        undoGuards: undoGuardsSnapshot,
        pendingBases: pendingBasesSnapshot,
        pendingOwnReviews: pendingOwnReviewsSnapshot,
      });
      const latestGithubPending = loadPendingChanges('github');
      const latestGithubPendingBases = loadPendingBases();
      const latestGithubPendingOwnReviews = loadPendingOwnReviews();
      const latestGithubUndoGuards = loadUndoGuards();
      const resolvedIds = [...(result.syncedIds || []), ...(result.skippedUndoIds || [])];
      for (const id of resolvedIds) {
        if (
          latestGithubPending[id]
          && pendingSnapshot[id]
          && latestGithubPending[id].updatedAt === pendingSnapshot[id].updatedAt
        ) {
          delete latestGithubPending[id];
          delete latestGithubPendingBases[id];
          delete latestGithubPendingOwnReviews[id];
          delete latestGithubUndoGuards[id];
        }
      }
      reconcileUndoAfterSync(result.words, pendingSnapshot, result.syncedIds || [], latestGithubPending, latestGithubUndoGuards);
      savePendingChanges(latestGithubPending, 'github');
      savePendingBases(latestGithubPendingBases);
      savePendingOwnReviews(latestGithubPendingOwnReviews);
      saveUndoGuards(latestGithubUndoGuards);
      words = mergeWords(result.words, latestGithubPending, latestGithubPendingBases, latestGithubPendingOwnReviews);
      conflictedUndoWords = result.conflictedUndoWords || [];
    } else {
      const result = await fetchWordsFromGitHub(token);
      words = mergeWords(result.words, loadPendingChanges('github'), loadPendingBases(), loadPendingOwnReviews());
    }

    const releasedSyncLock = acquiredSyncLock;
    if (acquiredSyncLock) {
      state.isSyncing = false;
      acquiredSyncLock = false;
    }

    // 已作廢：不可存權杖、不可換畫面、不可跳提示，但若持有同步鎖須恢復頂部狀態與排隊同步（T-008 #22）
    if (!isSaveStillValid()) {
      if (releasedSyncLock) {
        onInvalidatedSyncLockReleased();
      }
      return false;
    }

    // 驗證成功：接管並使較早的讀取作廢
    const prevToken = getToken();
    const tokenChanged = Boolean(prevToken && prevToken !== token);
    if (tokenChanged) {
      reportsManager.clearStatusCacheForTokenChange();
      await Promise.all([
        notesManager.clearCache().catch(() => {}),
        sensesManager.clearCache().catch(() => {}),
        picturesManager.clearCache().catch(() => {}),
      ]);
      if (!isSaveStillValid()) {
        return false;
      }
      state.renderedBackPicsKey = '';
      state.pendingPicturesRefresh = false;
      state.renderedReportedBadgeKey = '';
      state.pendingReportedBadgeRefresh = false;
      resetSenseSessionState(null);
    }
    modeLoadSeq += 1;
    state.activeModeLoad = null;
    state.pendingInitialGithubReload = false;

    saveToken(token);
    saveCachedWords(words, 'github');
    state.meta.lastSyncAt = new Date().toISOString();
    state.meta.mode = 'github';
    saveMeta(state.meta);

    state.pending = loadPendingChanges('github');
    state.pendingBases = loadPendingBases();
    state.pendingOwnReviews = loadPendingOwnReviews();
    state.undoGuards = loadUndoGuards();
    state.words = words;
    state.wordsVersion += 1;
    state.lastLoadFailed = false;
    resetSearchState();

    updateSyncIndicator();
    if (getActiveViewId() === 'report-view') {
      state.dueQueue = getDueWords(state.words, state.todayStr);
      state.needsQueueRebuildOnToday = true;
      renderTopbar();
    } else {
      rebuildQueueFromWords();
    }
    refreshNotesManifestAndPrefetch(token);
    refreshSensesInBackground(token);
    refreshPicturesInBackground(token);
    syncReportsAfterMainSync(token, saveTokenEpoch);

    if (conflictedUndoWords.length > 0) {
      const names = conflictedUndoWords.map((c) => `「${c.word}」`).join('、');
      showToast(`${names}已被其他裝置更新，未覆蓋遠端資料`, 4200);
    } else {
      showToast(`連線成功，已載入 ${words.length} 筆單字`);
    }
    return true;
  } catch (err) {
    const releasedSyncLock = acquiredSyncLock;
    if (acquiredSyncLock) {
      state.isSyncing = false;
      acquiredSyncLock = false;
    }
    // 已作廢：不可換畫面、不可跳提示，但若持有同步鎖須恢復頂部狀態與排隊同步（T-008 #22）
    if (!isSaveStillValid()) {
      if (releasedSyncLock) {
        onInvalidatedSyncLockReleased();
      }
      return false;
    }
    // 原本的讀取若仍有效（未作廢）就讓它繼續；否則若先前首次讀取被範例模式中斷，用原權杖重讀自己的單字庫（T-010 #19）
    if (!hasValidActiveModeLoad()) {
      const existingToken = getToken();
      if (
        state.pendingInitialGithubReload
        && getCurrentMode() === 'github'
        && existingToken
        && state.words.length === 0
      ) {
        state.pendingInitialGithubReload = false;
        showToast(err.message || '連線失敗，已保留原權杖', 4000);
        try {
          await loadFromGitHub(existingToken);
        } catch (reloadErr) {
          if (getCurrentMode() === 'github' && getActiveViewId() === 'loading-view') {
            showView('setup-view');
            updateSyncIndicator();
            if (el['setup-error']) {
              el['setup-error'].textContent = reloadErr.message || '無法連線 GitHub，請重新檢查權杖。';
              el['setup-error'].classList.remove('hidden');
            }
          }
        }
        return false;
      }
      restoreCurrentModeView();
      updateSyncIndicator();
    }
    showToast(err.message || '連線失敗，已保留原權杖', 4000);
    return false;
  }
}

async function loadDemoSamples() {
  const interruptedInitialLoad = Boolean(
    (state.activeModeLoad || state.pendingInitialGithubReload)
    && getCurrentMode() === 'github'
    && getToken()
    && state.words.length === 0,
  );
  state.pendingInitialGithubReload = interruptedInitialLoad;
  const reqId = ++modeLoadSeq;
  const demoTokenSaveSeq = ++activeTokenSaveSeq; // 切到範例模式使先前進行中的儲存權杖作廢
  state.activeModeLoad = null;
  const activeView = getActiveViewId();
  const previousView = activeView !== 'loading-view'
    ? activeView
    : (state.lastNonLoadingView || 'setup-view');
  audioManager.cancelPrefetch();
  stopAllAudio();
  showView('loading-view');
  el['loading-text'].textContent = '正在載入範例資料…';
  try {
    const res = await fetch('./samples/words.sample.json', { cache: 'no-store' });
    if (!res.ok) throw new Error(`無法讀取範例檔（HTTP ${res.status}）`);
    const sampleWords = await res.json();
    if (reqId !== modeLoadSeq || demoTokenSaveSeq !== activeTokenSaveSeq) {
      return;
    }
    state.pendingInitialGithubReload = false;
    state.meta.mode = 'demo';
    saveMeta(state.meta);

    // 範例模式使用完全獨立的快取與待同步佇列，不碰 GitHub 真實資料
    state.pending = loadPendingChanges('demo');
    const cached = loadCachedWords('demo');
    const isSameDemo = cached && cached.length === sampleWords.length
      && cached.every((w) => String(w.id || '').startsWith('sample'));
    state.words = isSameDemo ? mergeWords(cached, state.pending) : mergeWords(sampleWords, state.pending);
    state.wordsVersion += 1;
    saveCachedWords(state.words, 'demo');
    resetSearchState();

    updateSyncIndicator();
    rebuildQueueFromWords();
    showToast('已載入 3 筆範例資料（不同步 GitHub）');
  } catch (err) {
    if (reqId !== modeLoadSeq || demoTokenSaveSeq !== activeTokenSaveSeq) {
      return;
    }
    showToast(err.message || '載入範例資料失敗', 3500);
    const token = getToken();
    if (interruptedInitialLoad && getCurrentMode() === 'github' && token) {
      state.pendingInitialGithubReload = false;
      try {
        await loadFromGitHub(token);
      } catch (reloadErr) {
        if (getCurrentMode() === 'github' && getActiveViewId() === 'loading-view') {
          showView('setup-view');
          updateSyncIndicator();
          if (el['setup-error']) {
            el['setup-error'].textContent = reloadErr.message || '無法連線 GitHub，請重新檢查權杖。';
            el['setup-error'].classList.remove('hidden');
          }
        }
      }
      return;
    }
    state.pendingInitialGithubReload = false;
    showView(previousView);
    updateSyncIndicator();
    if (previousView === 'review-view' && getCurrentMode() === 'github' && token && state.settings.accent === 'en-US') {
      prefetchUpcomingAudio();
    }
  }
}

async function exitDemoMode() {
  if (getCurrentMode() !== 'demo' || state.isExitingDemo) return false;
  state.isExitingDemo = true;

  const activeView = getActiveViewId();
  const previousView = activeView !== 'loading-view'
    ? activeView
    : (state.lastNonLoadingView || 'setup-view');
  const exitTokenEpoch = state.tokenEpoch;
  const clearEditStateOnExit = () => {
    if (previousView === 'word-form-view') {
      if (state.wordFormMode === 'edit') {
        state.editAutofillState = createEmptyAutofillState();
        state.editingWordId = null;
        state.editingOriginalSnapshot = null;
        state.wordFormMode = 'add';
        state.editReturnTarget = 'today';
      }
      cancelActiveAutofill();
      hideDiscardBanner();
      hideResetBanner();
      clearWordFormError();
    }
  };

  try {
    stopAllAudio();
    resetExampleTranslationUI();
    hideDemoSwitchConfirm();

    // 若在範例模式新增畫面，先保存範例草稿（不破壞表單狀態，失敗時仍可繼續輸入）
    if (previousView === 'word-form-view' && state.wordFormMode === 'add') {
      syncAddDraftFromDom();
    }

    const token = getToken();
    if (!token) {
      modeLoadSeq += 1;
      activeTokenSaveSeq += 1;
      state.activeModeLoad = null;
      clearEditStateOnExit();
      resetSearchState();
      state.meta.mode = 'github';
      saveMeta(state.meta);
      state.words = [];
      state.wordsVersion += 1;
      state.dueQueue = [];
      state.sessionTotal = 0;
      state.sessionReviewed = 0;
      state.pending = loadPendingChanges('github');
      state.undoGuards = loadUndoGuards();
      updateSyncIndicator();
      showView('setup-view');
      return true;
    }

    if (isBrowserOffline()) {
      const cached = loadCachedWords('github');
      if (cached && cached.length > 0) {
        modeLoadSeq += 1;
        activeTokenSaveSeq += 1;
        state.activeModeLoad = null;
        clearEditStateOnExit();
        resetSearchState();
        state.pending = loadPendingChanges('github');
        state.undoGuards = loadUndoGuards();
        state.meta.mode = 'github';
        saveMeta(state.meta);
        state.words = mergeWords(cached, state.pending);
        state.wordsVersion += 1;
        state.lastLoadFailed = false;
        updateSyncIndicator('error', '離線快取');
        rebuildQueueFromWords();
        refreshSensesInBackground(token);
        refreshPicturesInBackground(token);
        showToast('目前離線，已載入本機快取單字庫', 3500);
        return true;
      }
      updateSyncIndicator();
      showToast('目前離線且沒有本機單字快取，暫時留在範例模式', 4000);
      return false;
    }

    try {
      const loaded = await loadFromGitHub(token);
      if (loaded) {
        clearEditStateOnExit();
        resetSearchState();
        return true;
      }
      return false;
    } catch (err) {
      if (exitTokenEpoch !== state.tokenEpoch) {
        return false;
      }
      showView(previousView);
      updateSyncIndicator();
      showToast(`無法連線 GitHub 且沒有本機快取，暫時留在範例模式（${err.message || '連線失敗'}）`, 4200);
      return false;
    }
  } finally {
    state.isExitingDemo = false;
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
  if (activeView === 'quiz-view') {
    // 不打斷進行中的小考，離開時再重建今日清單
    state.needsQueueRebuildOnToday = true;
    if (startMode === 'github' && getToken()) {
      syncNow({ silent: true, queueIfBusy: true });
    }
    return;
  }
  if (activeView === 'setup-view' || activeView === 'loading-view') {
    return;
  }

  if (activeView === 'word-form-view' || activeView === 'search-view' || activeView === 'report-view') {
    state.needsQueueRebuildOnToday = true;
    if (activeView === 'search-view') {
      state.dueQueue = getDueWords(state.words, state.todayStr);
      state.sessionTotal = state.dueQueue.length;
      state.sessionReviewed = 0;
      renderTopbar();
      renderSearchView({ preserveBatchCount: true, restoreScroll: true });
    }
    if (startMode === 'github' && getToken()) {
      syncNow({ silent: true, queueIfBusy: true });
    }
    return;
  }

  if (startMode === 'github' && getToken()) {
    const hasPending = Object.keys(loadPendingChanges('github')).length > 0;
    if (hasPending && state.words.length > 0) {
      rebuildQueueFromWords();
      syncNow({ silent: true, queueIfBusy: true });
      return;
    }
    await syncNow({ silent: true });
    if (getCurrentMode() !== 'github' || !getToken()) return;
  }
  if (getCurrentMode() !== startMode) return;
  const latestView = getActiveViewId();
  if (latestView === 'quiz-view' || latestView === 'word-form-view' || latestView === 'search-view' || latestView === 'report-view') {
    state.needsQueueRebuildOnToday = true;
    return;
  }
  rebuildQueueFromWords();
}

// ---------- 新增／編輯共用表單（T-003） ----------

function clearWordFormError() {
  if (!el['word-form-error']) return;
  el['word-form-error'].textContent = '';
  el['word-form-error'].classList.add('hidden');
}

function showWordFormError(message, { focusWord = false } = {}) {
  if (!el['word-form-error']) return;
  el['word-form-error'].textContent = message;
  el['word-form-error'].classList.remove('hidden');
  if (focusWord) {
    el['word-form-word']?.focus?.({ preventScroll: true });
  }
  el['word-form-error'].scrollIntoView?.({ block: 'center' });
}

function hideDiscardBanner() {
  state.pendingDiscardAction = null;
  if (el['word-form-discard-banner']) {
    el['word-form-discard-banner'].classList.add('hidden');
  }
}

function showDiscardBanner(action) {
  state.pendingDiscardAction = action;
  if (el['word-form-discard-banner']) {
    el['word-form-discard-banner'].classList.remove('hidden');
  }
}

function getActiveAutofillState() {
  if (state.wordFormMode === 'edit') {
    return state.editAutofillState;
  }
  if (state.wordFormMode === 'quick-add') {
    return state.quickAddAutofillState;
  }
  return state.addAutofillStates[getCurrentMode()];
}

function resetActiveAutofillState() {
  if (state.wordFormMode === 'edit') {
    state.editAutofillState = createEmptyAutofillState();
    return state.editAutofillState;
  }
  if (state.wordFormMode === 'quick-add') {
    state.quickAddAutofillState = createEmptyAutofillState();
    return state.quickAddAutofillState;
  }
  const mode = getCurrentMode();
  state.addAutofillStates[mode] = createEmptyAutofillState();
  return state.addAutofillStates[mode];
}

function cancelActiveAutofill() {
  const hadActiveRequest = Boolean(state.autofillAbortController);
  state.autofillRequestSeq += 1;
  if (state.autofillAbortController) {
    try {
      state.autofillAbortController.abort();
    } catch {
      // ignore
    }
    state.autofillAbortController = null;
  }
  if (el['word-form-autofill-btn']) {
    el['word-form-autofill-btn'].disabled = false;
    el['word-form-autofill-btn'].textContent = '自動填入';
  }
  const af = getActiveAutofillState();
  if (af && (hadActiveRequest || af.statusMessage === '正在查詢字典…')) {
    setAutofillStatus('', 'info', af);
  }
}

function setAutofillFieldBadge(field, visible, af = getActiveAutofillState()) {
  const badgeEl = el[`word-form-${field}-autofill-badge`];
  if (visible) {
    af.autoFields.add(field);
    badgeEl?.classList.remove('hidden');
  } else {
    af.autoFields.delete(field);
    badgeEl?.classList.add('hidden');
  }
}

function setAutofillStatus(message, tone = 'info', af = getActiveAutofillState()) {
  af.statusMessage = message || '';
  af.statusTone = tone || 'info';
  const statusEl = el['word-form-autofill-status'];
  if (!statusEl) return;
  if (!message) {
    statusEl.textContent = '';
    statusEl.dataset.tone = '';
    statusEl.classList.add('hidden');
    return;
  }
  statusEl.textContent = message;
  statusEl.dataset.tone = tone;
  statusEl.classList.remove('hidden');
}

function clearExampleCandidatesDomOnly() {
  if (el['word-form-example-list']) {
    el['word-form-example-list'].innerHTML = '';
  }
  el['word-form-example-picker']?.classList.add('hidden');
}

function clearExampleCandidates({ clearPicked = true } = {}, af = getActiveAutofillState()) {
  af.exampleCandidates = [];
  if (clearPicked) {
    af.pickedExample = null;
  }
  clearExampleCandidatesDomOnly();
}

function updateExampleCandidatePressedState(af = getActiveAutofillState()) {
  const listEl = el['word-form-example-list'];
  if (!listEl || !Array.isArray(listEl.children)) return;
  for (const child of listEl.children) {
    const sentence = child.dataset?.sentence ?? child.textContent;
    const isPicked = Boolean(af.pickedExample && sentence === af.pickedExample);
    child.setAttribute('aria-pressed', isPicked ? 'true' : 'false');
  }
}

function renderExampleCandidates(candidates, { preservePicked = false } = {}, af = getActiveAutofillState()) {
  const previousPicked = preservePicked ? af.pickedExample : null;
  clearExampleCandidatesDomOnly();
  af.exampleCandidates = [];
  if (!preservePicked) {
    af.pickedExample = null;
  }

  if (!Array.isArray(candidates) || candidates.length === 0) return;

  const pickerEl = el['word-form-example-picker'];
  const listEl = el['word-form-example-list'];
  if (!pickerEl || !listEl) return;

  af.exampleCandidates = [...candidates];
  if (preservePicked) {
    af.pickedExample = previousPicked;
  }

  for (const sentence of candidates) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'example-candidate-btn';
    // 一律以純文字顯示外部例句，絕不以 HTML 解析
    btn.textContent = sentence;
    btn.dataset.sentence = sentence;
    const isPicked = Boolean(af.pickedExample && sentence === af.pickedExample);
    btn.setAttribute('aria-pressed', isPicked ? 'true' : 'false');
    btn.addEventListener('click', () => {
      const exampleInput = el['word-form-example'];
      if (!exampleInput) return;
      const activeAf = getActiveAutofillState();
      const curVal = exampleInput.value;
      const isExampleAuto = activeAf.autoFields.has('example');
      if (curVal.trim() && !isExampleAuto && curVal !== activeAf.pickedExample) {
        showToast('例句欄位已有內容，未覆蓋');
        return;
      }
      exampleInput.value = sentence;
      activeAf.pickedExample = sentence;
      setAutofillFieldBadge('example', true, activeAf);
      updateExampleCandidatePressedState(activeAf);
      clearWordFormError();
      hideDiscardBanner();
      if (state.wordFormMode === 'add') {
        syncAddDraftFromDom();
      }
    });
    listEl.appendChild(btn);
  }
  pickerEl.classList.remove('hidden');
}

function applyAutofillStateToDom(af = getActiveAutofillState()) {
  for (const field of ['pos', 'meaning', 'example', 'similar']) {
    const badgeEl = el[`word-form-${field}-autofill-badge`];
    badgeEl?.classList.toggle('hidden', !af.autoFields.has(field));
  }
  const statusEl = el['word-form-autofill-status'];
  if (statusEl) {
    if (af.statusMessage) {
      statusEl.textContent = af.statusMessage;
      statusEl.dataset.tone = af.statusTone || 'info';
      statusEl.classList.remove('hidden');
    } else {
      statusEl.textContent = '';
      statusEl.dataset.tone = '';
      statusEl.classList.add('hidden');
    }
  }
  if (Array.isArray(af.exampleCandidates) && af.exampleCandidates.length > 0) {
    renderExampleCandidates(af.exampleCandidates, { preservePicked: true }, af);
  } else {
    clearExampleCandidatesDomOnly();
  }
}

function clearAutofillUI({ cancelRequest = true, resetState = true } = {}) {
  if (cancelRequest) {
    cancelActiveAutofill();
  }
  const af = resetState ? resetActiveAutofillState() : getActiveAutofillState();
  if (!resetState) {
    af.autoFields.clear();
    af.sourceWordKey = null;
    af.pickedExample = null;
    af.exampleCandidates = [];
    af.statusMessage = '';
    af.statusTone = 'info';
  }
  applyAutofillStateToDom(af);
}

/**
 * 換了新單字後再按「自動填入」時，先清掉舊字留下且使用者沒改過的欄位（含詞性與點選的例句）。
 * 使用者自己輸入或改過的欄位絕不動。
 */
function clearUnmodifiedAutofilledFields(af = getActiveAutofillState()) {
  let clearedAny = false;

  if (af.autoFields.has('pos')) {
    state.selectedPos = [];
    if (state.wordFormMode === 'add') {
      state.extraPosOptions = [];
    } else if (state.editingOriginalSnapshot) {
      const origPos = normalizePosList(state.editingOriginalSnapshot.pos);
      state.extraPosOptions = origPos.filter((p) => !POS_OPTIONS.includes(p));
    }
    renderWordFormPosOptions();
    setAutofillFieldBadge('pos', false, af);
    clearedAny = true;
  }

  if (af.autoFields.has('meaning')) {
    if (el['word-form-meaning']) el['word-form-meaning'].value = '';
    setAutofillFieldBadge('meaning', false, af);
    clearedAny = true;
  }

  if (af.autoFields.has('example')) {
    if (el['word-form-example']) el['word-form-example'].value = '';
    af.pickedExample = null;
    setAutofillFieldBadge('example', false, af);
    clearedAny = true;
  }

  if (af.autoFields.has('similar')) {
    if (el['word-form-similar']) el['word-form-similar'].value = '';
    setAutofillFieldBadge('similar', false, af);
    clearedAny = true;
  }

  clearExampleCandidates({ clearPicked: true }, af);
  af.sourceWordKey = null;

  if (clearedAny && state.wordFormMode === 'add') {
    syncAddDraftFromDom();
  }
}

async function handleWordFormAutofill() {
  clearWordFormError();
  hideDiscardBanner();

  const cleanedWord = cleanWordText(el['word-form-word'] ? el['word-form-word'].value : '');
  if (!cleanedWord) {
    showWordFormError('請先輸入單字', { focusWord: true });
    return;
  }

  cancelActiveAutofill();

  const af = getActiveAutofillState();
  const reqSeq = ++state.autofillRequestSeq;
  const requestedWordKey = normalizeWordForCompare(cleanedWord);
  const isSameWordReclick = Boolean(af.sourceWordKey && af.sourceWordKey === requestedWordKey);
  const isDifferentWord = Boolean(af.sourceWordKey && af.sourceWordKey !== requestedWordKey);

  // 換字再按：先清掉舊字留下且使用者未改過的值（含詞性與點選的例句），使用者自己輸入／改過的欄位不動
  if (isDifferentWord) {
    clearUnmodifiedAutofilledFields(af);
  }

  const prevCandidatesForSameWord = isSameWordReclick ? [...af.exampleCandidates] : [];
  const controller = new AbortController();
  state.autofillAbortController = controller;

  if (el['word-form-autofill-btn']) {
    el['word-form-autofill-btn'].disabled = true;
    el['word-form-autofill-btn'].textContent = '查詢中…';
  }
  setAutofillStatus('正在查詢字典…', 'info', af);

  try {
    const lookupResult = await lookupWordAutofill(cleanedWord, {
      signal: controller.signal,
    });

    // 若查詢途中已改單字、重查、送出或離開表單，丟棄舊結果（AC-04）
    const currentWordKey = normalizeWordForCompare(el['word-form-word'] ? el['word-form-word'].value : '');
    if (
      reqSeq !== state.autofillRequestSeq
      || controller.signal.aborted
      || getActiveViewId() !== 'word-form-view'
      || currentWordKey !== requestedWordKey
    ) {
      return;
    }

    const activeAf = getActiveAutofillState();
    const rawValues = readWordFormValues();
    // 由自動填入產生、使用者沒改過的值不算「已有內容」
    const effectiveValues = {
      ...rawValues,
      pos: activeAf.autoFields.has('pos') ? [] : rawValues.pos,
      meaning: activeAf.autoFields.has('meaning') ? '' : rawValues.meaning,
      example: activeAf.autoFields.has('example') ? '' : rawValues.example,
      similar: activeAf.autoFields.has('similar') ? '' : rawValues.similar,
    };

    const patchResult = computeAutofillPatch(effectiveValues, lookupResult);
    const { patch, filledFields, exampleCandidates } = patchResult;

    if (patch.pos && patch.pos.length > 0) {
      state.selectedPos = [...patch.pos];
      for (const p of patch.pos) {
        if (!POS_OPTIONS.includes(p) && !state.extraPosOptions.includes(p)) {
          state.extraPosOptions.push(p);
        }
      }
      renderWordFormPosOptions();
      setAutofillFieldBadge('pos', true, activeAf);
    } else if (isSameWordReclick && activeAf.autoFields.has('pos')) {
      setAutofillFieldBadge('pos', true, activeAf);
    }

    if (typeof patch.meaning === 'string' && el['word-form-meaning']) {
      el['word-form-meaning'].value = patch.meaning;
      setAutofillFieldBadge('meaning', true, activeAf);
    } else if (isSameWordReclick && activeAf.autoFields.has('meaning')) {
      setAutofillFieldBadge('meaning', true, activeAf);
    }

    if (typeof patch.similar === 'string' && el['word-form-similar']) {
      el['word-form-similar'].value = patch.similar;
      setAutofillFieldBadge('similar', true, activeAf);
    } else if (isSameWordReclick && activeAf.autoFields.has('similar')) {
      setAutofillFieldBadge('similar', true, activeAf);
    }

    // 例句候選：同一字重按保留已點選例句與標示；若重按時線上暫時失敗，保留既有候選
    const finalCandidates = exampleCandidates.length > 0
      ? exampleCandidates
      : (isSameWordReclick && !lookupResult.online?.ok ? prevCandidatesForSameWord : []);

    if (finalCandidates.length > 0) {
      renderExampleCandidates(finalCandidates, { preservePicked: isSameWordReclick }, activeAf);
      if (isSameWordReclick && activeAf.autoFields.has('example')) {
        setAutofillFieldBadge('example', true, activeAf);
        updateExampleCandidatePressedState(activeAf);
      }
    } else if (!isSameWordReclick) {
      clearExampleCandidates({ clearPicked: true }, activeAf);
    }

    if (
      lookupResult.hasAnyData
      || activeAf.autoFields.size > 0
      || finalCandidates.length > 0
    ) {
      activeAf.sourceWordKey = requestedWordKey;
    } else {
      activeAf.sourceWordKey = null;
    }

    if (state.wordFormMode === 'add' && (filledFields.length > 0 || finalCandidates.length > 0)) {
      setMoreFieldsExpanded(true);
    }
    if (state.wordFormMode === 'add') {
      syncAddDraftFromDom();
    }

    const status = buildAutofillStatusMessage(lookupResult, patchResult);
    setAutofillStatus(status.message, status.tone, activeAf);
  } catch {
    if (reqSeq !== state.autofillRequestSeq || controller.signal.aborted) {
      return;
    }
    setAutofillStatus('自動填入查詢失敗，仍可手動填寫並儲存。', 'warn', getActiveAutofillState());
  } finally {
    if (reqSeq === state.autofillRequestSeq) {
      state.autofillAbortController = null;
      if (el['word-form-autofill-btn']) {
        el['word-form-autofill-btn'].disabled = false;
        el['word-form-autofill-btn'].textContent = '自動填入';
      }
    }
  }
}

function renderWordFormPosOptions() {
  const container = el['word-form-pos-group'];
  if (!container) return;
  container.innerHTML = '';
  const options = [...POS_OPTIONS, ...state.extraPosOptions];
  for (const pos of options) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pos-option-btn';
    btn.textContent = pos;
    btn.dataset.pos = pos;
    const pressed = state.selectedPos.includes(pos);
    btn.setAttribute('aria-pressed', pressed ? 'true' : 'false');
    btn.addEventListener('click', () => {
      if (state.selectedPos.includes(pos)) {
        state.selectedPos = state.selectedPos.filter((p) => p !== pos);
      } else {
        state.selectedPos = [...state.selectedPos, pos];
      }
      btn.setAttribute('aria-pressed', state.selectedPos.includes(pos) ? 'true' : 'false');
      setAutofillFieldBadge('pos', false);
      if (state.wordFormMode === 'add') {
        syncAddDraftFromDom();
      }
      hideDiscardBanner();
    });
    container.appendChild(btn);
  }
}

function setMoreFieldsExpanded(expanded) {
  if (!el['word-form-more-fields'] || !el['word-form-more-toggle']) return;
  el['word-form-more-fields'].classList.toggle('hidden', !expanded);
  el['word-form-more-toggle'].setAttribute('aria-expanded', expanded ? 'true' : 'false');
  if (el['word-form-more-toggle-text']) {
    el['word-form-more-toggle-text'].textContent = expanded ? '收合選填欄位' : '更多欄位（選填）';
  }
}

function readWordFormValues() {
  return {
    word: el['word-form-word'] ? el['word-form-word'].value : '',
    pos: normalizePosList(state.selectedPos),
    meaning: el['word-form-meaning'] ? el['word-form-meaning'].value : '',
    example: el['word-form-example'] ? el['word-form-example'].value : '',
    similar: el['word-form-similar'] ? el['word-form-similar'].value : '',
    note: el['word-form-note'] ? el['word-form-note'].value : '',
    detail: el['word-form-detail'] ? el['word-form-detail'].value : '',
  };
}

function syncAddDraftFromDom() {
  if (state.wordFormMode !== 'add') return;
  const mode = getCurrentMode();
  const moreExpanded = Boolean(
    el['word-form-more-fields'] && !el['word-form-more-fields'].classList.contains('hidden'),
  );
  const draft = {
    word: el['word-form-word'] ? el['word-form-word'].value : '',
    pos: [...state.selectedPos],
    meaning: el['word-form-meaning'] ? el['word-form-meaning'].value : '',
    example: el['word-form-example'] ? el['word-form-example'].value : '',
    similar: el['word-form-similar'] ? el['word-form-similar'].value : '',
    note: el['word-form-note'] ? el['word-form-note'].value : '',
    moreExpanded,
    autofill: serializeAutofillState(state.addAutofillStates[mode]),
  };
  state.addDrafts[mode] = draft;
  state.addDraft = draft;
  const saved = saveAddDraft(draft, mode);
  state.addDraftDirtyInMemory[mode] = !saved;
}

function applyAddDraftToDom() {
  const draft = state.addDraft || createEmptyAddDraft();
  if (el['word-form-word']) el['word-form-word'].value = draft.word;
  if (el['word-form-meaning']) el['word-form-meaning'].value = draft.meaning;
  if (el['word-form-example']) el['word-form-example'].value = draft.example;
  if (el['word-form-similar']) el['word-form-similar'].value = draft.similar;
  if (el['word-form-note']) el['word-form-note'].value = draft.note;
  if (el['word-form-detail']) el['word-form-detail'].value = '';
  state.selectedPos = [...(draft.pos || [])];
  state.extraPosOptions = state.selectedPos.filter((p) => !POS_OPTIONS.includes(p));
  renderWordFormPosOptions();
  setMoreFieldsExpanded(Boolean(draft.moreExpanded));
}

function isEditingDirty() {
  if (state.wordFormMode !== 'edit' || !state.editingOriginalSnapshot) return false;
  return hasEditableChanges(state.editingOriginalSnapshot, readWordFormValues());
}

function hideResetBanner() {
  if (el['word-form-reset-banner']) {
    el['word-form-reset-banner'].classList.add('hidden');
  }
  if (el['word-form-reset-btn']) {
    el['word-form-reset-btn'].classList.remove('hidden');
  }
}

function clearEditSessionState() {
  cancelActiveAutofill();
  state.editAutofillState = createEmptyAutofillState();
  applyAutofillStateToDom(state.editAutofillState);
  state.editingWordId = null;
  state.editingOriginalSnapshot = null;
  state.editReturnSenseState = null;
  state.wordFormMode = 'add';
  state.editReturnTarget = 'today';
  hideDiscardBanner();
  hideResetBanner();
  clearWordFormError();
}

// ---------- 全庫搜尋畫面（T-008） ----------

function getSearchIndex() {
  if (
    state.searchIndex
    && state.searchIndexSource === state.words
    && state.searchIndexVersion === state.wordsVersion
  ) {
    return state.searchIndex;
  }
  state.searchIndex = buildSearchIndex(state.words);
  state.searchIndexSource = state.words;
  state.searchIndexVersion = state.wordsVersion;
  return state.searchIndex;
}

function resetSearchState() {
  state.searchQuery = '';
  state.searchScrollTop = 0;
  state.searchResults = [];
  state.searchRenderedCount = 0;
  state.isSearchComposing = false;
  if (el['search-input']) {
    el['search-input'].value = '';
  }
  if (el['search-results-scroll']) {
    el['search-results-scroll'].scrollTop = 0;
  }
}

function saveSearchScrollPosition() {
  if (getActiveViewId() === 'search-view' && el['search-results-scroll']) {
    state.searchScrollTop = el['search-results-scroll'].scrollTop || 0;
  }
}

function hasExistingAddDraft(mode = getCurrentMode()) {
  const draft = state.addDraftDirtyInMemory[mode]
    ? (state.addDrafts[mode] || createEmptyAddDraft())
    : (loadAddDraft(mode) || state.addDrafts[mode] || createEmptyAddDraft());
  if (!draft || typeof draft !== 'object') return false;
  return Boolean(
    String(draft.word || '').trim()
    || String(draft.meaning || '').trim()
    || String(draft.example || '').trim()
    || String(draft.similar || '').trim()
    || String(draft.note || '').trim()
    || (Array.isArray(draft.pos) && draft.pos.length > 0),
  );
}

const miniPlantTemplateCache = new Map();

function createMiniPlantNode(level, word) {
  const clamped = clampPlantLevel(level);
  const colorKey = clamped >= 7 ? pickFlowerColor(word) : 'noflower';
  const cacheKey = `${clamped}|${colorKey}`;
  let tpl = miniPlantTemplateCache.get(cacheKey);
  if (tpl === undefined) {
    const svgMarkup = renderPlantSvg(clamped, word, {
      className: 'mini-plant',
      decorative: true,
    });
    const holder = document.createElement('div');
    holder.innerHTML = svgMarkup;
    tpl = holder.firstElementChild && typeof holder.firstElementChild.cloneNode === 'function'
      ? holder.firstElementChild
      : svgMarkup;
    miniPlantTemplateCache.set(cacheKey, tpl);
  }
  return typeof tpl === 'string' ? tpl : tpl.cloneNode(true);
}

function createSearchRowElement(word) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'search-row';
  btn.setAttribute('role', 'listitem');
  btn.dataset.wordId = word.id;

  const plantWrap = document.createElement('div');
  plantWrap.className = 'search-row-plant';
  plantWrap.setAttribute('aria-hidden', 'true');
  const plantNode = createMiniPlantNode(word.level, word.word);
  if (typeof plantNode === 'string') {
    plantWrap.innerHTML = plantNode;
  } else {
    plantWrap.appendChild(plantNode);
  }

  const body = document.createElement('span');
  body.className = 'search-row-body';

  const top = document.createElement('span');
  top.className = 'search-row-top';

  const wordEl = document.createElement('strong');
  wordEl.className = 'search-row-word';
  wordEl.setAttribute('lang', 'en');
  wordEl.textContent = word.word || '';

  const levelEl = document.createElement('span');
  levelEl.className = 'search-row-level';
  levelEl.textContent = `Lv. ${word.level}`;

  top.appendChild(wordEl);
  top.appendChild(levelEl);

  const meaningEl = document.createElement('span');
  meaningEl.className = 'search-row-meaning';
  meaningEl.textContent = formatMeaningPreview(word.meaning);

  body.appendChild(top);
  body.appendChild(meaningEl);

  btn.appendChild(plantWrap);
  btn.appendChild(body);

  btn.addEventListener('click', () => {
    if (Date.now() < state.searchInputGuardUntil) return;
    openEditViewForWord(word.id, { returnTo: 'search' });
  });

  return btn;
}

function updateSearchLoadMoreButton() {
  const btn = el['search-load-more-btn'];
  if (!btn) return;
  const remaining = state.searchResults.length - state.searchRenderedCount;
  if (remaining > 0) {
    btn.textContent = `顯示更多（還有 ${remaining} 筆）`;
    btn.classList.remove('hidden');
  } else {
    btn.classList.add('hidden');
  }
}

function appendSearchResultsBatch(targetCount) {
  const listEl = el['search-results-list'];
  if (!listEl) return;
  const total = state.searchResults.length;
  const limit = Math.min(targetCount, total);
  if (limit <= state.searchRenderedCount) {
    updateSearchLoadMoreButton();
    return;
  }

  const fragment = typeof document.createDocumentFragment === 'function'
    ? document.createDocumentFragment()
    : null;
  for (let i = state.searchRenderedCount; i < limit; i += 1) {
    const row = createSearchRowElement(state.searchResults[i]);
    if (fragment) {
      fragment.appendChild(row);
    } else {
      listEl.appendChild(row);
    }
  }
  if (fragment) {
    listEl.appendChild(fragment);
  }
  state.searchRenderedCount = limit;
  updateSearchLoadMoreButton();
}

function renderSearchView({ preserveBatchCount = false, restoreScroll = false } = {}) {
  if (!el['search-view']) return;

  const prevRendered = state.searchRenderedCount;
  if (el['search-total-count']) {
    el['search-total-count'].textContent = `共 ${state.words.length} 個單字`;
  }
  // 中文輸入法選字期間不可覆寫輸入框或重繪列表，等 compositionend 完成後再更新（PR #16 必修 2）
  if (state.isSearchComposing) {
    return;
  }
  if (el['search-input'] && el['search-input'].value !== state.searchQuery) {
    el['search-input'].value = state.searchQuery;
  }

  const normQuery = normalizeSearchText(state.searchQuery);
  if (!normQuery) {
    state.searchResults = [];
    state.searchRenderedCount = 0;
    if (el['search-results-list']) el['search-results-list'].innerHTML = '';
    el['search-intro']?.classList.remove('hidden');
    el['search-status']?.classList.add('hidden');
    el['search-empty-state']?.classList.add('hidden');
    el['search-load-more-btn']?.classList.add('hidden');
    if (restoreScroll && el['search-results-scroll']) {
      el['search-results-scroll'].scrollTop = 0;
    }
    return;
  }

  el['search-intro']?.classList.add('hidden');
  const matches = searchWords(getSearchIndex(), state.searchQuery, { indexed: true });
  state.searchResults = matches;
  state.searchRenderedCount = 0;
  if (el['search-results-list']) {
    el['search-results-list'].innerHTML = '';
  }

  if (matches.length === 0) {
    el['search-status']?.classList.add('hidden');
    el['search-load-more-btn']?.classList.add('hidden');
    if (el['search-empty-text']) {
      el['search-empty-text'].textContent = `找不到「${state.searchQuery.trim()}」`;
    }
    el['search-empty-state']?.classList.remove('hidden');
    return;
  }

  el['search-empty-state']?.classList.add('hidden');
  if (el['search-status']) {
    el['search-status'].textContent = `共找到 ${matches.length} 筆`;
    el['search-status'].classList.remove('hidden');
  }

  const batchTarget = preserveBatchCount
    ? Math.max(SEARCH_BATCH_SIZE, prevRendered)
    : SEARCH_BATCH_SIZE;
  appendSearchResultsBatch(batchTarget);

  if (restoreScroll && el['search-results-scroll']) {
    el['search-results-scroll'].scrollTop = state.searchScrollTop;
  }
}

function handleSearchQueryChange(rawValue) {
  state.searchQuery = String(rawValue ?? '');
  state.searchScrollTop = 0;
  renderSearchView({ preserveBatchCount: false, restoreScroll: false });
  if (el['search-results-scroll']) {
    el['search-results-scroll'].scrollTop = 0;
  }
}

function handleSearchScroll() {
  const scrollEl = el['search-results-scroll'];
  if (!scrollEl) return;
  state.searchScrollTop = scrollEl.scrollTop || 0;
  if (state.searchRenderedCount >= state.searchResults.length) return;
  const scrollHeight = scrollEl.scrollHeight || 0;
  const clientHeight = scrollEl.clientHeight || 0;
  if (scrollHeight > 0 && state.searchScrollTop + clientHeight >= scrollHeight - 120) {
    appendSearchResultsBatch(state.searchRenderedCount + SEARCH_BATCH_SIZE);
  }
}

function handleSearchAddWord() {
  const mode = getCurrentMode();
  if (hasExistingAddDraft(mode)) {
    showToast('新增頁已有草稿，未覆蓋；請先到「新增」處理現有草稿', 3500);
    return;
  }
  saveSearchScrollPosition();
  const candidate = cleanWordText(state.searchQuery);
  const draft = { ...createEmptyAddDraft(), word: candidate };
  state.addDrafts[mode] = draft;
  state.addDraft = draft;
  const saved = saveAddDraft(draft, mode);
  state.addDraftDirtyInMemory[mode] = !saved;
  state.addAutofillStates[mode] = createEmptyAutofillState();
  stopAllAudio();
  enterAddMode();
}

function enterSearchMode() {
  stopAllAudio();
  showView('search-view');
  renderSearchView({ preserveBatchCount: true, restoreScroll: true });
}

function returnToSearchView() {
  state.searchInputGuardUntil = Date.now() + SEARCH_ROW_INPUT_GUARD_MS;
  clearEditSessionState();
  enterSearchMode();
}

function isQuickAddDirty() {
  if (state.wordFormMode !== 'quick-add' || !state.quickAddOriginalSnapshot) return false;
  return hasEditableChanges(state.quickAddOriginalSnapshot, readWordFormValues());
}

function isWordFormSessionDirty() {
  return isEditingDirty() || isQuickAddDirty();
}

function clearQuickAddSessionState() {
  cancelActiveAutofill();
  state.quickAddAutofillState = createEmptyAutofillState();
  applyAutofillStateToDom(state.quickAddAutofillState);
  state.quickAddReturnCardId = null;
  state.quickAddReturnScrollTop = 0;
  state.quickAddReturnExampleStates = null;
  state.quickAddReturnSenseState = null;
  state.quickAddOriginalSnapshot = null;
  state.wordFormMode = 'add';
  hideDiscardBanner();
  hideResetBanner();
  clearWordFormError();
}

function snapshotSenseSessionState(word = state.dueQueue[0]) {
  if (!word) return null;
  const isMulti = Boolean(state.activeSenses && state.activeSenses.length >= 2);
  if (isMulti) {
    saveCurrentSenseLineStates();
  }
  const clonedLines = new Map();
  if (isMulti) {
    for (const [k, v] of state.senseLineStates.entries()) {
      clonedLines.set(k, v.map((item) => ({
        ...item,
        translationResult: item.translationResult ? { ...item.translationResult } : null,
      })));
    }
  }
  return {
    cardId: word.id,
    contentKey: computeWordContentKey(word),
    sensesSignature: state.activeSensesSignature,
    senseCount: isMulti ? state.activeSenses.length : 1,
    senseIndex: isMulti ? state.senseIndex : 0,
    senseRevealed: new Set(state.senseRevealed),
    senseLineStates: clonedLines,
  };
}

function captureTodayReturnSnapshotIfOnReview() {
  if (getActiveViewId() !== 'review-view') return;
  const currentWord = state.dueQueue[0];
  if (!currentWord || state.renderedCardId !== currentWord.id) return;
  const backScroll = el['card-back']?.querySelector?.('.back-scroll');
  state.todayReturnSnapshot = {
    cardId: currentWord.id,
    contentKey: computeWordContentKey(currentWord),
    scrollTop: backScroll ? (backScroll.scrollTop || 0) : 0,
    exampleStates: captureCurrentExampleLineStates(),
    senseState: snapshotSenseSessionState(currentWord),
  };
}

function openQuickAddView({ word = '', pos = [], meaning = '', example = '' } = {}) {
  const currentCard = state.dueQueue[0];
  const backScroll = el['card-back']?.querySelector?.('.back-scroll');
  const savedScrollTop = backScroll ? (backScroll.scrollTop || 0) : 0;
  const savedExampleStates = captureCurrentExampleLineStates();
  const savedSenseState = snapshotSenseSessionState(currentCard);

  closeWordLookupPanel({ stopAudio: true });
  stopAllAudio();

  // 嚴格不讀寫、不覆蓋、不清除新增頁原有的草稿（T-010 #12 / AC-06）
  state.wordFormMode = 'quick-add';
  state.editReturnTarget = 'today';
  state.editingWordId = null;
  state.editingOriginalSnapshot = null;
  state.quickAddReturnCardId = currentCard ? currentCard.id : null;
  state.quickAddReturnScrollTop = savedScrollTop;
  state.quickAddReturnExampleStates = savedExampleStates;
  state.quickAddReturnSenseState = savedSenseState;

  const normalizedPos = normalizePosList(pos);
  state.quickAddOriginalSnapshot = {
    word: String(word ?? ''),
    pos: [...normalizedPos],
    meaning: String(meaning ?? ''),
    example: String(example ?? ''),
    similar: '',
    note: '',
    detail: '',
  };

  hideDiscardBanner();
  hideResetBanner();
  clearWordFormError();
  clearAutofillUI({ cancelRequest: true, resetState: true });

  state.selectedPos = [...normalizedPos];
  state.extraPosOptions = normalizedPos.filter((p) => !POS_OPTIONS.includes(p));

  if (el['word-form-title']) el['word-form-title'].textContent = '加入單字卡';
  if (el['word-form-subtitle']) el['word-form-subtitle'].textContent = '隔天開始複習';
  if (el['word-form-word']) el['word-form-word'].value = state.quickAddOriginalSnapshot.word;
  if (el['word-form-meaning']) el['word-form-meaning'].value = state.quickAddOriginalSnapshot.meaning;
  if (el['word-form-example']) el['word-form-example'].value = state.quickAddOriginalSnapshot.example;
  if (el['word-form-similar']) el['word-form-similar'].value = '';
  if (el['word-form-note']) el['word-form-note'].value = '';
  if (el['word-form-detail']) el['word-form-detail'].value = '';

  renderWordFormPosOptions();
  if (el['word-form-more-toggle']) el['word-form-more-toggle'].classList.add('hidden');
  if (el['word-form-more-fields']) el['word-form-more-fields'].classList.remove('hidden');
  if (el['word-form-detail-group']) el['word-form-detail-group'].classList.add('hidden');
  if (el['word-form-cancel-btn']) el['word-form-cancel-btn'].classList.remove('hidden');
  if (el['word-form-reset-section']) el['word-form-reset-section'].classList.add('hidden');

  showView('word-form-view');
  if (el['word-form-view']) {
    el['word-form-view'].scrollTop = 0;
  }
}

function openSearchView() {
  const activeView = getActiveViewId();
  if (activeView === 'search-view') {
    return;
  }
  if (activeView === 'word-form-view' && isWordFormSessionDirty()) {
    showDiscardBanner('search');
    return;
  }
  if (activeView === 'report-view') {
    if (isReportDirty()) {
      showReportDiscardBanner('search');
      return;
    }
    clearReportSessionState();
  }
  captureTodayReturnSnapshotIfOnReview();
  if (activeView === 'word-form-view' && state.wordFormMode === 'add') {
    syncAddDraftFromDom();
    cancelActiveAutofill();
  } else if (activeView === 'word-form-view' && state.wordFormMode === 'edit') {
    clearEditSessionState();
  } else if (activeView === 'word-form-view' && state.wordFormMode === 'quick-add') {
    clearQuickAddSessionState();
  }
  enterSearchMode();
}

function enterAddMode() {
  saveSearchScrollPosition();
  if (state.wordFormMode === 'quick-add') {
    clearQuickAddSessionState();
  }
  state.wordFormMode = 'add';
  state.editReturnTarget = 'today';
  state.editingWordId = null;
  state.editingOriginalSnapshot = null;
  hideDiscardBanner();
  hideResetBanner();
  clearWordFormError();
  cancelActiveAutofill();

  const mode = getCurrentMode();
  if (state.addDraftDirtyInMemory[mode]) {
    state.addDraft = state.addDrafts[mode] || createEmptyAddDraft();
  } else {
    state.addDraft = loadAddDraft(mode) || state.addDrafts[mode] || createEmptyAddDraft();
    state.addDrafts[mode] = state.addDraft;
  }

  if (el['word-form-title']) el['word-form-title'].textContent = '新增單字';
  if (el['word-form-subtitle']) el['word-form-subtitle'].textContent = '隔天開始複習';
  if (el['word-form-more-toggle']) el['word-form-more-toggle'].classList.remove('hidden');
  if (el['word-form-detail-group']) el['word-form-detail-group'].classList.add('hidden');
  if (el['word-form-cancel-btn']) el['word-form-cancel-btn'].classList.add('hidden');
  if (el['word-form-reset-section']) el['word-form-reset-section'].classList.add('hidden');

  applyAddDraftToDom();
  // 同次開啟期間，切到「今日」再回「新增」時保留自動填入標示、例句候選與未修改判斷
  applyAutofillStateToDom(state.addAutofillStates[mode]);
  showView('word-form-view');
}

function openAddView() {
  const activeView = getActiveViewId();
  if (activeView === 'word-form-view' && state.wordFormMode === 'add') {
    return;
  }
  if (activeView === 'word-form-view' && isWordFormSessionDirty()) {
    showDiscardBanner('add');
    return;
  }
  if (activeView === 'report-view') {
    if (isReportDirty()) {
      showReportDiscardBanner('add');
      return;
    }
    clearReportSessionState();
  }
  captureTodayReturnSnapshotIfOnReview();
  stopAllAudio();
  enterAddMode();
}

function openEditViewForWord(wordId, { returnTo = 'today' } = {}) {
  const latest = state.words.find((w) => w.id === wordId)
    || state.dueQueue.find((w) => w.id === wordId);
  if (!latest) return;

  if (returnTo === 'search') {
    saveSearchScrollPosition();
    state.editReturnSenseState = null;
  } else {
    const backScroll = el['card-back']?.querySelector?.('.back-scroll');
    state.editReturnSenseState = {
      cardId: latest.id,
      scrollTop: backScroll ? (backScroll.scrollTop || 0) : 0,
      exampleStates: captureCurrentExampleLineStates(),
      senseState: snapshotSenseSessionState(latest),
    };
  }
  if (getActiveViewId() === 'word-form-view' && state.wordFormMode === 'add') {
    syncAddDraftFromDom();
  }

  stopAllAudio();
  resetExampleTranslationUI();
  state.wordFormMode = 'edit';
  state.editReturnTarget = returnTo;
  state.editingWordId = latest.id;
  state.editingOriginalSnapshot = extractEditableSnapshot(latest);
  hideDiscardBanner();
  hideResetBanner();
  clearWordFormError();
  clearAutofillUI({ cancelRequest: true, resetState: true });

  const existingPos = normalizePosList(latest.pos);
  state.selectedPos = [...existingPos];
  state.extraPosOptions = existingPos.filter((p) => !POS_OPTIONS.includes(p));

  if (el['word-form-title']) el['word-form-title'].textContent = '編輯單字';
  if (el['word-form-subtitle']) el['word-form-subtitle'].textContent = `Lv. ${latest.level}`;
  if (el['word-form-word']) el['word-form-word'].value = latest.word || '';
  if (el['word-form-meaning']) el['word-form-meaning'].value = latest.meaning || '';
  if (el['word-form-example']) el['word-form-example'].value = latest.example || '';
  if (el['word-form-similar']) el['word-form-similar'].value = latest.similar || '';
  if (el['word-form-note']) el['word-form-note'].value = latest.note || '';
  if (el['word-form-detail']) el['word-form-detail'].value = latest.detail || '';

  renderWordFormPosOptions();
  if (el['word-form-more-toggle']) el['word-form-more-toggle'].classList.add('hidden');
  if (el['word-form-more-fields']) el['word-form-more-fields'].classList.remove('hidden');
  if (el['word-form-detail-group']) el['word-form-detail-group'].classList.remove('hidden');
  if (el['word-form-cancel-btn']) el['word-form-cancel-btn'].classList.remove('hidden');

  if (el['word-form-reset-section']) {
    const showReset = returnTo === 'search';
    el['word-form-reset-section'].classList.toggle('hidden', !showReset);
    if (showReset && el['word-form-reset-btn']) {
      el['word-form-reset-btn'].textContent = Number(latest.level) === 1 ? '開始複習' : '重來';
    }
  }

  showView('word-form-view');
  if (el['word-form-view']) {
    el['word-form-view'].scrollTop = 0;
  }
}

function openEditView() {
  if (state.dueQueue.length === 0) return;
  const currentCard = state.dueQueue[0];
  openEditViewForWord(currentCard.id, { returnTo: 'today' });
}

function handleWordFormResetRequest() {
  if (state.wordFormMode !== 'edit' || state.editReturnTarget !== 'search') return;
  if (isEditingDirty()) {
    hideResetBanner();
    showWordFormError('有尚未儲存的修改，請先按「儲存」或「取消」後再重來');
    return;
  }
  clearWordFormError();
  hideDiscardBanner();
  const latest = state.words.find((w) => w.id === state.editingWordId);
  if (!latest) return;
  if (el['word-form-reset-text']) {
    el['word-form-reset-text'].textContent = Number(latest.level) === 1
      ? '等級 1 會變成等級 2，明天開始複習。'
      : `等級 ${latest.level} 會變回等級 2，明天開始複習。`;
  }
  // 直接取代「重來」按鈕位置並捲動確保確認內容完整可見（PR #16 必修 3）
  el['word-form-reset-btn']?.classList.add('hidden');
  el['word-form-reset-banner']?.classList.remove('hidden');
  el['word-form-reset-banner']?.scrollIntoView?.({ block: 'nearest' });
  if (el['word-form-view'] && typeof el['word-form-view'].scrollHeight === 'number') {
    el['word-form-view'].scrollTop = el['word-form-view'].scrollHeight;
  }
}

function handleWordFormResetConfirm() {
  if (state.wordFormMode !== 'edit' || state.editReturnTarget !== 'search' || state.isSavingWord) return;
  if (isEditingDirty()) {
    hideResetBanner();
    showWordFormError('有尚未儲存的修改，請先按「儲存」或「取消」後再重來');
    return;
  }

  const latestWord = state.words.find((w) => w.id === state.editingWordId);
  if (!latestWord) {
    hideResetBanner();
    showWordFormError('找不到要重來的單字');
    return;
  }

  state.isSavingWord = true;
  if (el['word-form-reset-confirm-btn']) el['word-form-reset-confirm-btn'].disabled = true;

  try {
    const mode = getCurrentMode();
    const todayStr = getEffectiveTodayStr();
    const resetWord = resetWordForReview(latestWord, todayStr, {
      nowIso: createNewerIso(latestWord.updatedAt),
    });

    const nextPending = { ...state.pending, [resetWord.id]: resetWord };
    const savedOk = savePendingChanges(nextPending, mode);
    if (!savedOk) {
      hideResetBanner();
      showWordFormError('本機儲存空間不足，無法重來，請稍後再試');
      showToast('本機儲存失敗，未更改等級', 3500);
      return;
    }

    recordPendingBaseIfFirstChange(latestWord.id, latestWord, mode);
    state.pending = nextPending;
    applyWordUpdateInMemory(resetWord);
    saveCachedWords(state.words, mode);

    // 若此字在今日清單中就移出，進度總數同步減一（不改 sessionReviewed、不改連續天數）
    const wasInDueQueue = state.dueQueue.some((w) => w.id === resetWord.id);
    if (wasInDueQueue) {
      state.dueQueue = state.dueQueue.filter((w) => w.id !== resetWord.id);
      state.sessionTotal = Math.max(0, state.sessionTotal - 1);
    }

    // 清掉此字的復原紀錄（保留其他字的復原紀錄），避免之後按復原把等級改回去
    const stack = getUndoStack(mode);
    state.undoStacks[mode] = stack.filter(
      (entry) => entry.previousWord?.id !== resetWord.id && entry.reviewedWord?.id !== resetWord.id,
    );
    if (mode === 'github' && Object.prototype.hasOwnProperty.call(state.undoGuards, resetWord.id)) {
      delete state.undoGuards[resetWord.id];
      saveUndoGuards(state.undoGuards);
    }

    updateSyncIndicator();
    renderTopbar();
    updateUndoUI();
    returnToSearchView();
    showToast(`已將「${resetWord.word}」設為等級 2，明天開始複習`);

    if (mode === 'github') {
      syncNow({ silent: true, queueIfBusy: true });
    }
  } finally {
    state.isSavingWord = false;
    if (el['word-form-reset-confirm-btn']) el['word-form-reset-confirm-btn'].disabled = false;
  }
}

function applyRestoredExampleStates(savedStates) {
  if (!Array.isArray(savedStates) || savedStates.length === 0) return;
  state.lookupExampleLines.forEach((lineObj, lineIndex) => {
    const saved = savedStates[lineIndex];
    if (!saved || saved.rawLine !== lineObj.rawLine) return;
    const hasChunks = Boolean(lineObj.note && Array.isArray(lineObj.note.chunks) && lineObj.note.chunks.length >= 2);
    const hasGrammar = Boolean(lineObj.note && Array.isArray(lineObj.note.grammar) && lineObj.note.grammar.length > 0);
    if (saved.isSplit && hasChunks) {
      lineObj.isSplit = true;
      renderExampleLineSentence(lineObj, lineIndex);
    }
    if (saved.grammarOpen && hasGrammar) {
      lineObj.grammarOpen = true;
      renderExampleLineGrammar(lineObj);
    }
    if (saved.translationOpen) {
      let resolved = null;
      if (lineObj.note && lineObj.note.zh) {
        resolved = { ok: true, text: lineObj.note.zh, isMachine: false };
      } else if (saved.translationResult) {
        resolved = { ...saved.translationResult };
      } else {
        const cached = getCachedExampleTranslation(lineObj.rawLine);
        if (typeof cached === 'string' && cached.trim()) {
          resolved = { ok: true, text: cached, isMachine: true };
        }
      }
      if (resolved) {
        lineObj.translationOpen = true;
        lineObj.translationResult = resolved;
        renderExampleLineTranslation(lineObj, { result: lineObj.translationResult });
      } else {
        lineObj.translationOpen = false;
        lineObj.translationResult = null;
        renderExampleLineTranslation(lineObj);
      }
    }
    renderExampleLineActions(lineObj, lineIndex);
  });
}

function restoreReviewView({
  preferBackForWordId = null,
  restoreBackScrollTop = null,
  restoreExampleStates = null,
  restoreSenseState = null,
  skipReviewInputGuard = false,
} = {}) {
  if (!skipReviewInputGuard) {
    state.reviewInputGuardUntil = Date.now() + REVIEW_INPUT_GUARD_MS;
  }

  if (state.needsQueueRebuildOnToday || getEffectiveTodayStr() !== state.todayStr) {
    rebuildQueueFromWords();
    return;
  }

  if (state.dueQueue.length === 0) {
    state.renderedCardId = null;
    state.isFlipped = false;
    showView('done-view');
    renderDoneView();
    renderTopbar();
    updateUndoUI();
    return;
  }

  // 若編輯途中同步帶進更早到期的卡片，但原本正在編輯的這張仍在今日清單中，回到同一張背面
  if (preferBackForWordId) {
    const editedIdx = state.dueQueue.findIndex((w) => w.id === preferBackForWordId);
    if (editedIdx > 0) {
      const [editedCard] = state.dueQueue.splice(editedIdx, 1);
      state.dueQueue.unshift(editedCard);
    }
  }

  const currentWord = state.dueQueue[0];
  const expectedId = preferBackForWordId || state.renderedCardId;
  const cardChanged = !expectedId || currentWord.id !== expectedId;

  const todaySnap = state.todayReturnSnapshot;
  state.todayReturnSnapshot = null;
  let effectiveSenseState = restoreSenseState;
  let effectiveExampleStates = restoreExampleStates;
  let effectiveScrollTop = restoreBackScrollTop;
  if (
    !cardChanged
    && effectiveSenseState === null
    && effectiveExampleStates === null
    && todaySnap
    && todaySnap.cardId === currentWord.id
  ) {
    effectiveSenseState = todaySnap.senseState;
    if (todaySnap.contentKey === computeWordContentKey(currentWord)) {
      effectiveExampleStates = todaySnap.exampleStates;
      if (effectiveScrollTop === null) {
        effectiveScrollTop = todaySnap.scrollTop;
      }
    }
  }

  const card = el.flashcard;
  card.classList.remove('anim-enter', 'anim-flip', 'anim-exit-left', 'anim-exit-right');
  card.style.transform = '';
  card.style.opacity = '';

  const sensePreserved = renderCardContent(currentWord, {
    preserveSenseState: !cardChanged ? effectiveSenseState : null,
  });

  if (cardChanged) {
    state.isFlipped = false;
  } else if (preferBackForWordId) {
    state.isFlipped = true;
  }

  const sensesChangedWhileAway = Boolean(!cardChanged && effectiveSenseState && !sensePreserved);

  if (
    !cardChanged
    && state.isFlipped
    && effectiveExampleStates
    && !state.activeSenses
    && (!effectiveSenseState || effectiveSenseState.senseCount === 1)
  ) {
    applyRestoredExampleStates(effectiveExampleStates);
  }

  el['card-front'].classList.toggle('hidden', state.isFlipped);
  el['card-back'].classList.toggle('hidden', !state.isFlipped);
  showView('review-view');
  if (cardChanged || sensesChangedWhileAway) {
    resetCardScrollPositions();
  } else if (effectiveScrollTop !== null && state.isFlipped) {
    const backScroll = el['card-back']?.querySelector?.('.back-scroll');
    if (backScroll) {
      void backScroll.offsetHeight;
      backScroll.scrollTop = effectiveScrollTop;
    }
  }
  updateSkyState('review-view');
  renderTopbar();
  updateUndoUI();
}

function returnToCardBack() {
  const editedId = state.editingWordId;
  const savedEditSenseState = state.editReturnSenseState && state.editReturnSenseState.cardId === editedId
    ? state.editReturnSenseState
    : null;
  clearEditSessionState();
  restoreReviewView({
    preferBackForWordId: editedId,
    restoreBackScrollTop: savedEditSenseState ? savedEditSenseState.scrollTop : null,
    restoreExampleStates: savedEditSenseState ? savedEditSenseState.exampleStates : null,
    restoreSenseState: savedEditSenseState ? savedEditSenseState.senseState : null,
  });
}

function returnFromQuickAdd() {
  const returnCardId = state.quickAddReturnCardId;
  const savedScrollTop = state.quickAddReturnScrollTop;
  const savedExampleStates = state.quickAddReturnExampleStates;
  const savedSenseState = state.quickAddReturnSenseState;
  clearQuickAddSessionState();
  restoreReviewView({
    preferBackForWordId: returnCardId,
    restoreBackScrollTop: savedScrollTop,
    restoreExampleStates: savedExampleStates,
    restoreSenseState: savedSenseState,
  });
}

function returnFromEdit() {
  if (state.wordFormMode === 'quick-add') {
    returnFromQuickAdd();
    return;
  }
  if (state.editReturnTarget === 'search') {
    returnToSearchView();
    return;
  }
  returnToCardBack();
}

function navigateToTodayView() {
  saveSearchScrollPosition();
  const activeView = getActiveViewId();
  if (activeView === 'report-view') {
    returnToCardBackFromReport({ focusReportBtn: true });
    return;
  }
  if (activeView === 'quiz-view') {
    exitQuiz();
    return;
  }
  const wasEdit = activeView === 'word-form-view' && state.wordFormMode === 'edit';
  const wasQuickAdd = activeView === 'word-form-view' && state.wordFormMode === 'quick-add';
  if (activeView === 'word-form-view' && state.wordFormMode === 'add') {
    syncAddDraftFromDom();
    cancelActiveAutofill();
  }
  if (wasQuickAdd) {
    returnFromQuickAdd();
    return;
  }
  if (wasEdit) {
    if (state.editReturnTarget === 'search') {
      // 從搜尋開啟編輯後點「今日」，不改變今日卡片順序與翻面狀態
      clearEditSessionState();
      restoreReviewView();
      return;
    }
    returnToCardBack();
    return;
  }

  restoreReviewView();
}

function openTodayView() {
  const activeView = getActiveViewId();
  if (activeView === 'review-view' || activeView === 'done-view') {
    return;
  }
  if (activeView === 'word-form-view' && isWordFormSessionDirty()) {
    showDiscardBanner('today');
    return;
  }
  if (activeView === 'report-view' && isReportDirty()) {
    showReportDiscardBanner('today');
    return;
  }
  navigateToTodayView();
}

function handleWordFormCancel() {
  if (state.wordFormMode !== 'edit' && state.wordFormMode !== 'quick-add') return;
  if (isWordFormSessionDirty()) {
    showDiscardBanner('cancel');
    return;
  }
  returnFromEdit();
}

function handleConfirmDiscard() {
  const action = state.pendingDiscardAction;
  hideDiscardBanner();
  if (action === 'add') {
    enterAddMode();
  } else if (action === 'search') {
    if (state.wordFormMode === 'quick-add') {
      clearQuickAddSessionState();
      enterSearchMode();
    } else {
      returnToSearchView();
    }
  } else if (action === 'today') {
    navigateToTodayView();
  } else {
    returnFromEdit();
  }
}

function formatDuplicateMessage(dup) {
  const dueText = dup.due ? dup.due : '未排程';
  const meaningText = dup.meaning && dup.meaning.trim() ? dup.meaning.trim() : '尚未填寫';
  return `「${dup.word}」已存在（Lv. ${dup.level}・下次複習：${dueText}・解釋：${meaningText}）`;
}

function handleWordFormSubmit(e) {
  if (e && typeof e.preventDefault === 'function') {
    e.preventDefault();
  }
  if (state.isSavingWord) return;

  clearWordFormError();
  hideDiscardBanner();
  hideResetBanner();

  const isEdit = state.wordFormMode === 'edit';
  const isQuickAdd = state.wordFormMode === 'quick-add';
  const formValues = readWordFormValues();
  const cleanedWord = cleanWordText(formValues.word);
  if (!cleanedWord) {
    if (!isEdit && !isQuickAdd && Date.now() < state.addSaveGuardUntil) {
      return;
    }
    showWordFormError('請輸入單字', { focusWord: true });
    return;
  }

  const shouldCheckDuplicate = !isEdit
    || normalizeWordForCompare(cleanedWord) !== normalizeWordForCompare(state.editingOriginalSnapshot?.word);
  const duplicate = shouldCheckDuplicate
    ? findDuplicateWord(state.words, cleanedWord, { excludeId: isEdit ? state.editingWordId : null })
    : null;
  if (duplicate) {
    showWordFormError(formatDuplicateMessage(duplicate), { focusWord: true });
    return;
  }

  state.isSavingWord = true;
  if (el['word-form-save-btn']) el['word-form-save-btn'].disabled = true;

  try {
    const mode = getCurrentMode();

    if (!isEdit) {
      const todayStr = getEffectiveTodayStr();
      const newWord = createNewWord(formValues, todayStr, {
        existingWords: state.words,
      });

      const nextPending = { ...state.pending, [newWord.id]: newWord };
      const savedOk = savePendingChanges(nextPending, mode);
      if (!savedOk) {
        showWordFormError('本機儲存空間不足，無法儲存，請稍後再試');
        showToast('本機儲存失敗，已保留輸入內容', 3500);
        return;
      }

      state.pending = nextPending;
      applyWordUpdateInMemory(newWord);
      saveCachedWords(state.words, mode);

      if (isQuickAdd) {
        // 從查詢面板加入單字卡：不動新增頁草稿，回到同一張卡片背面與原捲動位置（T-010 #11, #12）
        state.preserveDueOrderOnNextSync = true;
        if (state.isSyncing) {
          state.preserveDueOrderOnQueuedSync = true;
        }
        updateSyncIndicator();
        returnFromQuickAdd();
        showToast(`已新增「${newWord.word}」，明天開始複習`);
        if (mode === 'github') {
          syncNow({ silent: true, queueIfBusy: true });
        }
        return;
      }

      // 清空欄位與本機草稿並留在新增畫面，方便連續新增
      const keepExpanded = Boolean(
        el['word-form-more-fields'] && !el['word-form-more-fields'].classList.contains('hidden'),
      );
      clearAddDraft(mode);
      state.addDraftDirtyInMemory[mode] = false;
      const nextDraft = { ...createEmptyAddDraft(), moreExpanded: keepExpanded };
      state.addDrafts[mode] = nextDraft;
      state.addDraft = nextDraft;
      state.addSaveGuardUntil = Date.now() + ADD_SAVE_GUARD_MS;
      clearAutofillUI({ cancelRequest: true, resetState: true });
      applyAddDraftToDom();

      updateSyncIndicator();
      showToast(`已新增「${newWord.word}」，明天開始複習`);

      if (mode === 'github') {
        syncNow({ silent: true, queueIfBusy: true });
      }
      return;
    }

    // 編輯模式：以記憶體中最新版本的該單字為底，只覆蓋使用者改過的欄位
    const latestWord = state.words.find((w) => w.id === state.editingWordId)
      || state.dueQueue.find((w) => w.id === state.editingWordId);
    if (!latestWord) {
      showWordFormError('找不到要編輯的單字');
      return;
    }

    const { changed, word: editedWord } = applyWordEdit(
      latestWord,
      state.editingOriginalSnapshot,
      formValues,
      createNewerIso(latestWord.updatedAt),
    );

    if (!changed) {
      returnFromEdit();
      return;
    }

    const nextPending = { ...state.pending, [editedWord.id]: editedWord };
    const savedOk = savePendingChanges(nextPending, mode);
    if (!savedOk) {
      showWordFormError('本機儲存空間不足，無法儲存，請稍後再試');
      showToast('本機儲存失敗，已保留輸入內容', 3500);
      return;
    }

    recordPendingBaseIfFirstChange(latestWord.id, latestWord, mode);
    state.pending = nextPending;
    applyWordUpdateInMemory(editedWord);
    state.dueQueue = state.dueQueue.map((w) => (w.id === editedWord.id ? editedWord : w));
    if (mode === 'github' && Object.prototype.hasOwnProperty.call(state.undoGuards, editedWord.id)) {
      delete state.undoGuards[editedWord.id];
      saveUndoGuards(state.undoGuards);
    }
    saveCachedWords(state.words, mode);
    updateSyncIndicator();

    const wasFromSearch = state.editReturnTarget === 'search';
    if (wasFromSearch) {
      state.preserveDueOrderOnNextSync = true;
      if (state.isSyncing) {
        state.preserveDueOrderOnQueuedSync = true;
      }
    }
    returnFromEdit();
    showToast(`已更新「${editedWord.word}」`);

    if (mode === 'github') {
      syncNow({ silent: true, queueIfBusy: true });
    }
  } finally {
    state.isSavingWord = false;
    if (el['word-form-save-btn']) el['word-form-save-btn'].disabled = false;
  }
}

function clearSpeakingButtonState() {
  if (state.activeSpeakBtn) {
    state.activeSpeakBtn.classList?.remove('speaking');
    state.activeSpeakBtn.classList?.remove('loading');
    if (state.activeSpeakBtn.classList?.contains('example-speak-btn')) {
      state.activeSpeakBtn.setAttribute('aria-pressed', 'false');
    }
    state.activeSpeakBtn = null;
  }
  state.speakingLineIndex = null;
}

function speakWithButtonFeedback(text, buttonEl, { lineIndex = null, expectRecording = true } = {}) {
  if (!text) return;
  const seq = ++state.speakFeedbackSeq;
  clearSpeakingButtonState();
  audioManager.speak(text, {
    lang: state.settings.accent,
    rate: state.settings.rate,
    token: getToken(),
    mode: getCurrentMode(),
    expectRecording,
    onLoading: () => {
      if (seq !== state.speakFeedbackSeq) return;
      state.activeSpeakBtn = buttonEl || null;
      state.speakingLineIndex = lineIndex;
      buttonEl?.classList?.add('loading');
      // 很快就抓到的話不跳訊息
      setTimeout(() => {
        if (seq === state.speakFeedbackSeq && buttonEl?.classList?.contains('loading')) {
          showToast('錄音載入中…');
        }
      }, 600)?.unref?.();
    },
    onNotice: (message) => {
      if (seq === state.speakFeedbackSeq) showToast(message, 3500);
    },
    onStart: () => {
      if (seq !== state.speakFeedbackSeq) return;
      clearSpeakingButtonState();
      const targetBtn = lineIndex !== null
        ? (state.lookupExampleLines[lineIndex]?.speakBtn || buttonEl)
        : buttonEl;
      state.activeSpeakBtn = targetBtn || null;
      state.speakingLineIndex = lineIndex;
      targetBtn?.classList?.add('speaking');
      if (targetBtn?.classList?.contains('example-speak-btn')) {
        targetBtn.setAttribute('aria-pressed', 'true');
      }
    },
    onEnd: () => {
      if (seq === state.speakFeedbackSeq) {
        clearSpeakingButtonState();
      } else {
        buttonEl?.classList?.remove('speaking');
        if (buttonEl?.classList?.contains('example-speak-btn')) {
          buttonEl.setAttribute('aria-pressed', 'false');
        }
      }
    },
  });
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
        if (getActiveViewId() === 'review-view' && state.dueQueue.length > 0) {
          updateDecisionHints(state.dueQueue[0]);
        }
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
  hideDemoSwitchConfirm();
  renderIntervalsSettings();
  updateSettingsSyncSummary();
  el['settings-modal'].classList.remove('hidden');
}

function closeSettings() {
  hideDemoSwitchConfirm();
  el['settings-modal'].classList.add('hidden');
}

function bindSwipeGestures() {
  let startX = 0;
  let startY = 0;
  let tracking = false;
  let horizontalLock = false;

  el.flashcard.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1 || state.isAnimating) return;
    const now = Date.now();
    if (
      now < state.reviewInputGuardUntil
      || now < state.reportReturnTouchGuardUntil
      || now < state.revealTouchGuardUntil
    ) return;
    const blockingTarget = e.target && typeof e.target.closest === 'function'
      ? e.target.closest('button, .md-table-wrap, table')
      : null;
    if (
      blockingTarget
      && !blockingTarget.classList?.contains('example-word-btn')
      && !blockingTarget.classList?.contains('example-chunk-btn')
    ) {
      return;
    }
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

    if (horizontalLock && shouldAnimate()) {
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
    state.suppressWordClickUntil = Date.now() + 350;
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

// ---------- T-014：卡片問題回報頁 ----------

function isReportDirty() {
  return (
    state.reportSelectedSegments.size > 0
    || state.reportSelectedKinds.size > 0
    || state.reportComment.trim().length > 0
  );
}

function hideReportDiscardBanner({ restoreFocus = false } = {}) {
  const prevFocus = state.reportFocusBeforeDiscard;
  state.reportPendingDiscardAction = null;
  state.reportFocusBeforeDiscard = null;
  if (el['report-discard-banner']) {
    el['report-discard-banner'].classList.add('hidden');
  }
  if (restoreFocus && getActiveViewId() === 'report-view') {
    const canRestore = Boolean(
      prevFocus
      && prevFocus !== el['report-discard-stay-btn']
      && prevFocus !== el['report-discard-confirm-btn']
      && prevFocus.isConnected !== false
      && typeof prevFocus.focus === 'function',
    );
    if (canRestore) {
      prevFocus.focus();
    } else if (el['report-cancel-btn']) {
      el['report-cancel-btn'].focus?.();
    }
  }
}

function showReportDiscardBanner(action) {
  const active = typeof document !== 'undefined' ? document.activeElement : null;
  if (
    active
    && active !== el['report-discard-stay-btn']
    && active !== el['report-discard-confirm-btn']
    && typeof active.closest === 'function'
    && active.closest('#report-view')
  ) {
    state.reportFocusBeforeDiscard = active;
  } else {
    state.reportFocusBeforeDiscard = el['report-cancel-btn'] || null;
  }
  state.reportPendingDiscardAction = action;
  if (el['report-discard-banner']) {
    el['report-discard-banner'].classList.remove('hidden');
    el['report-discard-stay-btn']?.focus?.();
  }
}

function clearReportSessionState() {
  state.reportWord = null;
  state.reportSeen = null;
  state.reportSections = [];
  state.reportSelectedSegments = new Set();
  state.reportSelectedKinds = new Set();
  state.reportExpandedSections = new Set();
  state.reportComment = '';
  state.reportReturnSnapshot = null;
  state.reportPendingDiscardAction = null;
  state.reportFocusBeforeDiscard = null;
  state.isSubmittingReport = false;
  hideReportDiscardBanner();
}

function updateReportSubmitButton() {
  const btn = el['report-submit-btn'];
  if (!btn) return;
  const count = state.reportSelectedSegments.size;
  const canSubmit = !state.isSubmittingReport && isReportDirty();
  btn.disabled = !canSubmit;
  btn.textContent = count > 0 ? `送出回報（圈了 ${count} 處）` : '送出回報';
}

function updateReportSectionActionButton(section, actionBtn) {
  if (!section || !actionBtn) return;
  const ids = section.segmentIds || [];
  const allSelected = ids.length > 0 && ids.every((id) => state.reportSelectedSegments.has(id));
  actionBtn.setAttribute('aria-pressed', allSelected ? 'true' : 'false');
  actionBtn.textContent = allSelected ? '取消整段' : '整段';
}

function renderReportSectionsDom({ focusSectionId = null } = {}) {
  const container = el['report-sections'];
  if (!container) return;
  container.innerHTML = '';
  let focusTargetBtn = null;

  for (const sec of state.reportSections) {
    const block = document.createElement('div');
    block.className = 'report-block';
    block.dataset.reportSection = sec.id;
    block.dataset.reportField = sec.field;

    const header = document.createElement('div');
    header.className = 'report-section-header';

    const titleEl = document.createElement('div');
    titleEl.className = 'report-section-title';
    titleEl.textContent = sec.title;
    header.appendChild(titleEl);

    const isCollapsed = Boolean(sec.collapsedByDefault && !state.reportExpandedSections.has(sec.id));

    if (isCollapsed) {
      const expandBtn = document.createElement('button');
      expandBtn.type = 'button';
      expandBtn.className = 'report-section-action-btn';
      expandBtn.textContent = '顯示';
      expandBtn.setAttribute('aria-expanded', 'false');
      expandBtn.addEventListener('click', () => {
        state.reportExpandedSections.add(sec.id);
        renderReportSectionsDom({ focusSectionId: sec.id });
      });
      header.appendChild(expandBtn);
      block.appendChild(header);

      if (sec.collapseHint) {
        const hint = document.createElement('p');
        hint.className = 'report-collapse-hint';
        hint.textContent = sec.collapseHint;
        block.appendChild(hint);
      }
      container.appendChild(block);
      continue;
    }

    const selectAllBtn = document.createElement('button');
    selectAllBtn.type = 'button';
    selectAllBtn.className = 'report-section-action-btn';
    updateReportSectionActionButton(sec, selectAllBtn);
    if (focusSectionId && sec.id === focusSectionId) {
      focusTargetBtn = selectAllBtn;
    }
    header.appendChild(selectAllBtn);
    block.appendChild(header);

    const segBtnMap = new Map();

    const syncSectionButtons = () => {
      for (const [id, btn] of segBtnMap.entries()) {
        const pressed = state.reportSelectedSegments.has(id);
        btn.setAttribute('aria-pressed', pressed ? 'true' : 'false');
        if (sec.kind === 'pictures') {
          const markEl = btn.querySelector?.('.report-pic-mark');
          if (markEl) markEl.textContent = pressed ? '✓ 已圈選' : '點選';
        }
      }
      updateReportSectionActionButton(sec, selectAllBtn);
      updateReportSubmitButton();
    };

    const toggleSegment = (segId) => {
      hideReportDiscardBanner();
      if (state.reportSelectedSegments.has(segId)) {
        state.reportSelectedSegments.delete(segId);
      } else {
        state.reportSelectedSegments.add(segId);
      }
      syncSectionButtons();
    };

    selectAllBtn.addEventListener('click', () => {
      hideReportDiscardBanner();
      const ids = sec.segmentIds || [];
      const allSelected = ids.length > 0 && ids.every((id) => state.reportSelectedSegments.has(id));
      for (const id of ids) {
        if (allSelected) {
          state.reportSelectedSegments.delete(id);
        } else {
          state.reportSelectedSegments.add(id);
        }
      }
      syncSectionButtons();
    });

    if (sec.kind === 'text') {
      const linesWrap = document.createElement('div');
      linesWrap.className = 'report-lines';
      if (sec.lang) linesWrap.setAttribute('lang', sec.lang);

      for (const lineObj of sec.lines || []) {
        if (!lineObj.tokens || lineObj.tokens.length === 0) continue;
        const lineDiv = document.createElement('div');
        lineDiv.className = 'report-line';
        for (const tok of lineObj.tokens) {
          if (tok.type === 'seg') {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'report-seg-btn';
            btn.textContent = tok.text;
            btn.dataset.segId = tok.id;
            btn.setAttribute('aria-pressed', state.reportSelectedSegments.has(tok.id) ? 'true' : 'false');
            btn.addEventListener('click', () => toggleSegment(tok.id));
            segBtnMap.set(tok.id, btn);
            lineDiv.appendChild(btn);
          } else {
            const span = document.createElement('span');
            span.className = 'report-sep';
            span.textContent = tok.text;
            lineDiv.appendChild(span);
          }
        }
        linesWrap.appendChild(lineDiv);
      }
      block.appendChild(linesWrap);
    } else if (sec.kind === 'chips') {
      const wrap = document.createElement('div');
      wrap.className = 'report-chips-wrap';
      for (const item of sec.items || []) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'report-seg-btn';
        btn.textContent = item.label;
        btn.dataset.segId = item.id;
        btn.setAttribute('aria-pressed', state.reportSelectedSegments.has(item.id) ? 'true' : 'false');
        btn.addEventListener('click', () => toggleSegment(item.id));
        segBtnMap.set(item.id, btn);
        wrap.appendChild(btn);
      }
      block.appendChild(wrap);
    } else if (sec.kind === 'pictures') {
      const wrap = document.createElement('div');
      wrap.className = 'report-pics-wrap';
      for (const item of sec.items || []) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'report-pic-btn';
        btn.dataset.segId = item.id;
        btn.setAttribute('aria-label', item.label);
        const pressed = state.reportSelectedSegments.has(item.id);
        btn.setAttribute('aria-pressed', pressed ? 'true' : 'false');

        const url = getPictureAssetUrl(item.text);
        if (url) {
          const img = document.createElement('img');
          img.className = 'report-pic-img';
          img.setAttribute('alt', '');
          img.setAttribute('draggable', 'false');
          img.setAttribute('src', url);
          img.src = url;
          btn.appendChild(img);
        }

        const mark = document.createElement('span');
        mark.className = 'report-pic-mark';
        mark.textContent = pressed ? '✓ 已圈選' : '點選';
        btn.appendChild(mark);

        btn.addEventListener('click', () => toggleSegment(item.id));
        segBtnMap.set(item.id, btn);
        wrap.appendChild(btn);
      }
      block.appendChild(wrap);
    } else if (sec.kind === 'notes') {
      const list = document.createElement('div');
      list.className = 'report-notes-list';
      for (const item of sec.items || []) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'report-note-btn';
        btn.dataset.segId = item.id;
        btn.setAttribute('aria-pressed', state.reportSelectedSegments.has(item.id) ? 'true' : 'false');

        if (item.badge) {
          const badge = document.createElement('span');
          badge.className = 'report-note-badge';
          badge.textContent = item.badge;
          btn.appendChild(badge);
        }
        const textSpan = document.createElement('span');
        textSpan.textContent = item.label;
        btn.appendChild(textSpan);

        btn.addEventListener('click', () => toggleSegment(item.id));
        segBtnMap.set(item.id, btn);
        list.appendChild(btn);
      }
      block.appendChild(list);
    }

    container.appendChild(block);
  }
  if (focusTargetBtn && typeof focusTargetBtn.focus === 'function') {
    focusTargetBtn.focus();
  }
}

function renderReportKindsDom() {
  const group = el['report-kinds-group'];
  if (!group) return;
  group.innerHTML = '';

  for (const kind of REPORT_KINDS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'report-kind-chip';
    btn.dataset.kindId = kind.id;
    btn.textContent = kind.label;
    btn.setAttribute('aria-pressed', state.reportSelectedKinds.has(kind.id) ? 'true' : 'false');
    btn.addEventListener('click', () => {
      hideReportDiscardBanner();
      if (state.reportSelectedKinds.has(kind.id)) {
        state.reportSelectedKinds.delete(kind.id);
        btn.setAttribute('aria-pressed', 'false');
      } else {
        state.reportSelectedKinds.add(kind.id);
        btn.setAttribute('aria-pressed', 'true');
      }
      updateReportSubmitButton();
    });
    group.appendChild(btn);
  }
}

function updateReportCommentCount() {
  if (el['report-comment-count']) {
    el['report-comment-count'].textContent = `${state.reportComment.length} / ${REPORT_MAX_COMMENT_LENGTH}`;
  }
}

function openReportView() {
  if (state.dueQueue.length === 0 || !state.isFlipped) return;
  const currentCard = getBackDisplayedWord();
  if (!currentCard) return;

  const backScroll = el['card-back']?.querySelector?.('.back-scroll');
  const returnSnapshot = {
    cardId: currentCard.id,
    scrollTop: backScroll ? (backScroll.scrollTop || 0) : 0,
    exampleStates: captureCurrentExampleLineStates(),
    senseState: snapshotSenseSessionState(currentCard),
  };

  // T-014 #2：開啟時停止發音、關閉查詢面板
  stopAllAudio();
  closeWordLookupPanel({ stopAudio: true });

  const mode = getCurrentMode();
  const totalSenses = state.activeSenses && state.activeSenses.length >= 2
    ? state.activeSenses.length
    : 1;
  const hasNoRevealedSenses = state.senseRevealed.size === 0;
  const hasUnseenSenses = state.senseRevealed.size < totalSenses;
  const pictures = state.pendingPicturesRefresh
    ? [...state.renderedCardPicsList]
    : picturesManager.getWordPicturesSync(currentCard, mode);

  clearReportSessionState();
  state.reportWord = JSON.parse(JSON.stringify(currentCard));
  state.reportSeen = extractSeenSnapshot(currentCard);
  state.reportReturnSnapshot = returnSnapshot;
  state.reportSections = buildReportSections(state.reportWord, {
    pictures,
    hasUnseenSenses,
    hasNoRevealedSenses,
    getExampleNote: (rawLine) => notesManager.getNoteSync(rawLine, mode),
    getCachedTranslation: (rawLine) => getCachedExampleTranslation(rawLine),
  });

  if (el['report-title']) {
    el['report-title'].textContent = `回報 ${state.reportWord.word || ''}`;
  }
  if (el['report-comment']) {
    el['report-comment'].value = '';
  }
  updateReportCommentCount();
  renderReportSectionsDom();
  renderReportKindsDom();
  updateReportSubmitButton();

  showView('report-view');
  if (el['report-scroll']) {
    el['report-scroll'].scrollTop = 0;
  }
  if (el['report-cancel-btn']) {
    el['report-cancel-btn'].focus?.();
  }
}

function returnToCardBackFromReport({ focusReportBtn = true, forceReportedBadge = false } = {}) {
  const snap = state.reportReturnSnapshot;
  clearReportSessionState();
  // PR #26 F5：從回報頁回到卡片後 700ms 內忽略觸控，鍵盤操作不受影響
  state.reportReturnTouchGuardUntil = Date.now() + REPORT_RETURN_TOUCH_GUARD_MS;
  restoreReviewView({
    preferBackForWordId: snap ? snap.cardId : null,
    restoreBackScrollTop: snap ? snap.scrollTop : null,
    restoreExampleStates: snap ? snap.exampleStates : null,
    restoreSenseState: snap ? snap.senseState : null,
    skipReviewInputGuard: true,
  });
  if (forceReportedBadge && state.dueQueue[0] && snap && state.dueQueue[0].id === snap.cardId) {
    state.pendingReportedBadgeRefresh = false;
    renderCardReportedBadge(state.dueQueue[0], { force: true });
  }
  if (
    focusReportBtn
    && state.isFlipped
    && el['review-view']
    && !el['review-view'].classList.contains('hidden')
    && el['card-back']
    && !el['card-back'].classList.contains('hidden')
    && el['back-report-btn']
  ) {
    el['back-report-btn'].focus?.();
  }
}

function handleReportCancel() {
  if (getActiveViewId() !== 'report-view') return;
  if (isReportDirty()) {
    showReportDiscardBanner('cancel');
    return;
  }
  returnToCardBackFromReport({ focusReportBtn: true });
}

function handleReportConfirmDiscard() {
  const action = state.reportPendingDiscardAction;
  hideReportDiscardBanner();
  if (action === 'search') {
    clearReportSessionState();
    enterSearchMode();
  } else if (action === 'add') {
    clearReportSessionState();
    enterAddMode();
  } else {
    returnToCardBackFromReport({ focusReportBtn: true });
  }
}

function handleReportSubmit() {
  if (state.isSubmittingReport || !state.reportWord) return;
  if (!isReportDirty()) return;

  state.isSubmittingReport = true;
  if (el['report-submit-btn']) {
    el['report-submit-btn'].disabled = true;
  }

  try {
    const mode = getCurrentMode();
    if (mode === 'demo') {
      // T-014 #17：範例模式完整試用，但不送出也不保存
      returnToCardBackFromReport({ focusReportBtn: true, forceReportedBadge: false });
      showToast('範例模式不會真的送出');
      return;
    }

    const marks = buildMarksFromSelection(state.reportSections, state.reportSelectedSegments);
    const report = createReportPayload({
      word: state.reportWord,
      seen: state.reportSeen,
      kinds: Array.from(state.reportSelectedKinds),
      comment: state.reportComment,
      marks,
    });

    const saved = reportsManager.enqueueReport(report);
    if (!saved) {
      state.isSubmittingReport = false;
      updateReportSubmitButton();
      showToast('本機儲存空間不足，無法記下回報，請稍後再試', 3500);
      return;
    }

    returnToCardBackFromReport({ focusReportBtn: true, forceReportedBadge: true });
    showToast('已記下，明天早上處理');

    const token = getToken();
    const epoch = state.tokenEpoch;
    if (token && !isBrowserOffline() && !state.isSyncing) {
      syncReportsAfterMainSync(token, epoch);
    }
  } finally {
    state.isSubmittingReport = false;
  }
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

  // 卡片翻面、發音與編輯
  el.flashcard.addEventListener('click', (e) => {
    if (e.target.closest('button')) return;
    if (e.target.closest('.example-line-sentence, .example-text')) return;
    if (Date.now() < state.suppressCardFlipUntil) return;
    const selection = window.getSelection?.().toString();
    if (selection) return;
    flipCard();
  });

  el.flashcard.addEventListener('keydown', (e) => {
    const target = e.target;
    if (
      target
      && target !== el.flashcard
      && (
        ['BUTTON', 'A', 'INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)
        || (typeof target.closest === 'function' && target.closest('button, a, input, textarea, select'))
      )
    ) {
      return;
    }
    if (e.key === ' ' || e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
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

  if (el['back-translate-example-btn']) {
    el['back-translate-example-btn'].addEventListener('click', (e) => {
      e.stopPropagation();
      handleToggleExampleTranslation();
    });
  }

  if (el['back-report-btn']) {
    el['back-report-btn'].addEventListener('click', (e) => {
      e.stopPropagation();
      openReportView();
    });
  }

  if (el['back-edit-btn']) {
    el['back-edit-btn'].addEventListener('click', (e) => {
      e.stopPropagation();
      openEditView();
    });
  }

  // 卡片問題回報頁（T-014）
  if (el['report-cancel-btn']) {
    el['report-cancel-btn'].addEventListener('click', () => handleReportCancel());
  }
  if (el['report-discard-stay-btn']) {
    el['report-discard-stay-btn'].addEventListener('click', () => hideReportDiscardBanner({ restoreFocus: true }));
  }
  if (el['report-discard-confirm-btn']) {
    el['report-discard-confirm-btn'].addEventListener('click', () => handleReportConfirmDiscard());
  }
  if (el['report-comment']) {
    el['report-comment'].addEventListener('focus', () => {
      el['report-comment'].scrollIntoView?.({ block: 'center' });
    });
    el['report-comment'].addEventListener('input', () => {
      hideReportDiscardBanner();
      const raw = String(el['report-comment'].value || '');
      const clipped = raw.length > REPORT_MAX_COMMENT_LENGTH
        ? raw.slice(0, REPORT_MAX_COMMENT_LENGTH)
        : raw;
      if (clipped !== raw) {
        el['report-comment'].value = clipped;
      }
      state.reportComment = clipped;
      updateReportCommentCount();
      updateReportSubmitButton();
    });
  }
  if (el['report-submit-btn']) {
    el['report-submit-btn'].addEventListener('click', () => handleReportSubmit());
  }

  // PR #26 F5 & T-015 #15：從回報頁回到卡片後 700ms 內，或點開解釋後 350ms 內，忽略 review-view 內的滑鼠／觸控點擊，鍵盤不受影響
  if (el['review-view']) {
    el['review-view'].addEventListener('click', (e) => {
      if (e.detail === 0) return;
      const now = Date.now();
      if (now < state.reportReturnTouchGuardUntil || now < state.revealTouchGuardUntil) {
        e.preventDefault();
        e.stopPropagation();
        if (typeof e.stopImmediatePropagation === 'function') {
          e.stopImmediatePropagation();
        }
      }
    }, true);
  }

  // T-015 #19（PR #26 issuecomment-8019877876）：從回報頁返回後的 700ms 保護也涵蓋「今日完成」畫面的按鈕，鍵盤不受影響
  if (el['done-view']) {
    el['done-view'].addEventListener('click', (e) => {
      if (e.detail === 0) return;
      if (Date.now() < state.reportReturnTouchGuardUntil) {
        e.preventDefault();
        e.stopPropagation();
        if (typeof e.stopImmediatePropagation === 'function') {
          e.stopImmediatePropagation();
        }
      }
    }, true);
  }

  // 底部導覽列（今日 / 搜尋 / 新增）
  if (el['nav-today-btn']) {
    el['nav-today-btn'].addEventListener('click', () => openTodayView());
  }
  if (el['nav-search-btn']) {
    el['nav-search-btn'].addEventListener('click', () => openSearchView());
  }
  if (el['nav-add-btn']) {
    el['nav-add-btn'].addEventListener('click', () => openAddView());
  }

  // 搜尋畫面（T-008：IME 選字中不搜尋，選完才更新；捲動分批載入）
  if (el['search-input']) {
    el['search-input'].addEventListener('compositionstart', () => {
      state.isSearchComposing = true;
    });
    el['search-input'].addEventListener('compositionend', () => {
      state.isSearchComposing = false;
      handleSearchQueryChange(el['search-input'].value);
    });
    el['search-input'].addEventListener('input', (e) => {
      if (state.isSearchComposing || e?.isComposing) return;
      handleSearchQueryChange(el['search-input'].value);
    });
  }
  if (el['search-results-scroll']) {
    el['search-results-scroll'].addEventListener('scroll', () => handleSearchScroll());
  }
  if (el['search-load-more-btn']) {
    el['search-load-more-btn'].addEventListener('click', () => {
      appendSearchResultsBatch(state.searchRenderedCount + SEARCH_BATCH_SIZE);
    });
  }
  if (el['search-add-word-btn']) {
    el['search-add-word-btn'].addEventListener('click', () => handleSearchAddWord());
  }

  // 新增／編輯共用表單
  if (el['word-form']) {
    el['word-form'].addEventListener('submit', handleWordFormSubmit);
  }
  if (el['word-form-autofill-btn']) {
    el['word-form-autofill-btn'].addEventListener('click', () => handleWordFormAutofill());
  }
  if (el['word-form-more-toggle']) {
    el['word-form-more-toggle'].addEventListener('click', () => {
      const isExpanded = el['word-form-more-toggle'].getAttribute('aria-expanded') === 'true';
      setMoreFieldsExpanded(!isExpanded);
      if (state.wordFormMode === 'add') {
        syncAddDraftFromDom();
      }
    });
  }
  for (const fieldId of [
    'word-form-word', 'word-form-meaning', 'word-form-example',
    'word-form-similar', 'word-form-note', 'word-form-detail',
  ]) {
    if (el[fieldId]) {
      el[fieldId].addEventListener('input', () => {
        clearWordFormError();
        hideDiscardBanner();
        hideResetBanner();
        const af = getActiveAutofillState();
        if (fieldId === 'word-form-word') {
          // 僅取消進行中的查詢並收起舊候選列，不動任何欄位值與自動填入來源追蹤
          cancelActiveAutofill();
          setAutofillStatus('', 'info', af);
          clearExampleCandidates({ clearPicked: false }, af);
        } else if (fieldId === 'word-form-meaning') {
          setAutofillFieldBadge('meaning', false, af);
        } else if (fieldId === 'word-form-similar') {
          setAutofillFieldBadge('similar', false, af);
        } else if (fieldId === 'word-form-example') {
          af.pickedExample = null;
          setAutofillFieldBadge('example', false, af);
          updateExampleCandidatePressedState(af);
        }
        if (state.wordFormMode === 'add') {
          syncAddDraftFromDom();
        }
      });
    }
  }
  if (el['word-form-cancel-btn']) {
    el['word-form-cancel-btn'].addEventListener('click', () => handleWordFormCancel());
  }
  if (el['word-form-discard-stay-btn']) {
    el['word-form-discard-stay-btn'].addEventListener('click', () => hideDiscardBanner());
  }
  if (el['word-form-discard-confirm-btn']) {
    el['word-form-discard-confirm-btn'].addEventListener('click', () => handleConfirmDiscard());
  }
  if (el['word-form-reset-btn']) {
    el['word-form-reset-btn'].addEventListener('click', () => handleWordFormResetRequest());
  }
  if (el['word-form-reset-cancel-btn']) {
    el['word-form-reset-cancel-btn'].addEventListener('click', () => hideResetBanner());
  }
  if (el['word-form-reset-confirm-btn']) {
    el['word-form-reset-confirm-btn'].addEventListener('click', () => handleWordFormResetConfirm());
  }

  // 記得 / 忘了 / 復原
  el['remember-btn'].addEventListener('click', () => handleDecision('remember'));
  el['forgot-btn'].addEventListener('click', () => handleDecision('forgot'));
  el['undo-btn'].addEventListener('click', () => handleUndo());
  el['done-undo-btn'].addEventListener('click', () => handleUndo());
  el['done-quiz-btn']?.addEventListener('click', () => openQuiz());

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
    if (ok && getCurrentMode() === 'github') {
      const activeView = getActiveViewId();
      if (activeView === 'quiz-view' || activeView === 'word-form-view' || activeView === 'search-view' || activeView === 'report-view') {
        state.needsQueueRebuildOnToday = true;
      } else {
        rebuildQueueFromWords();
      }
    }
  });

  // 範例模式固定返回鈕
  if (el['demo-exit-btn']) {
    el['demo-exit-btn'].addEventListener('click', () => exitDemoMode());
  }

  // 頂部同步與設定
  el['sync-status-btn'].addEventListener('click', () => {
    if (getCurrentMode() === 'demo') {
      exitDemoMode();
      return;
    }
    syncNow({ silent: false });
  });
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
    closeSettings();
    await saveTokenFromSettings(token);
  });

  el['settings-sync-now-btn'].addEventListener('click', async () => {
    const ok = await syncNow({ silent: false });
    if (ok && state.meta.mode === 'github') {
      // PR #28 F2：syncNow 內的 refreshDueQueueAfterSync 已更新 review-view／done-view／search-view／word-form-view／report-view，
      // 不可在 review-view 無條件重畫而翻回正面或重蓋；清單換成別張卡時 refreshDueQueueAfterSync 會自動從正面開始
      const activeView = getActiveViewId();
      if (activeView === 'report-view' || activeView === 'quiz-view') {
        state.needsQueueRebuildOnToday = true;
      } else if (
        activeView !== 'review-view'
        && activeView !== 'done-view'
        && activeView !== 'word-form-view'
        && activeView !== 'search-view'
      ) {
        rebuildQueueFromWords();
      }
    }
  });

  el['settings-demo-btn'].addEventListener('click', () => {
    if (getCurrentMode() === 'demo') {
      closeSettings();
      exitDemoMode();
      return;
    }
    if (getToken() && el['settings-demo-confirm-banner']) {
      el['settings-demo-confirm-banner'].classList.remove('hidden');
      return;
    }
    closeSettings();
    loadDemoSamples();
  });

  if (el['settings-demo-cancel-btn']) {
    el['settings-demo-cancel-btn'].addEventListener('click', () => hideDemoSwitchConfirm());
  }

  if (el['settings-demo-confirm-btn']) {
    el['settings-demo-confirm-btn'].addEventListener('click', () => {
      hideDemoSwitchConfirm();
      closeSettings();
      loadDemoSamples();
    });
  }

  el['settings-clear-token-btn'].addEventListener('click', () => {
    modeLoadSeq += 1;
    activeTokenSaveSeq += 1;
    state.tokenEpoch += 1;
    state.activeModeLoad = null;
    state.pendingInitialGithubReload = false;
    state.syncQueued = false;
    state.preserveDueOrderOnNextSync = false;
    state.preserveDueOrderOnQueuedSync = false;
    state.lastLoadFailed = false;
    clearToken();
    reportsManager.clearStatusCacheForTokenChange();
    clearReportSessionState();
    stopAllAudio();
    audioManager.clearCache().catch(() => {});
    notesManager.clearCache().catch(() => {});
    sensesManager.clearCache().catch(() => {});
    picturesManager.clearCache().catch(() => {});
    state.renderedBackPicsKey = '';
    state.pendingPicturesRefresh = false;
    state.renderedReportedBadgeKey = '';
    state.pendingReportedBadgeRefresh = false;
    resetSenseSessionState(null);
    resetExampleTranslationUI();
    cancelActiveAutofill();
    state.editAutofillState = createEmptyAutofillState();
    state.addAutofillStates.github = createEmptyAutofillState();
    applyAutofillStateToDom(createEmptyAutofillState());
    resetSearchState();
    hideResetBanner();
    state.meta.mode = 'github';
    saveMeta(state.meta);
    state.words = [];
    state.wordsVersion += 1;
    state.dueQueue = [];
    state.sessionTotal = 0;
    state.sessionReviewed = 0;
    state.editingWordId = null;
    state.editingOriginalSnapshot = null;
    state.editReturnTarget = 'today';
    closeWordLookupPanel({ stopAudio: false });
    clearQuickAddSessionState();
    closeSettings();
    updateSyncIndicator();
    showView('setup-view');
    showToast('已清除本機權杖');
  });

  // T-013 #17：按「看下一個意思」切換後 350ms 內，在卡片背面以 capture 階段忽略所有滑鼠／觸控點擊（鍵盤操作不受影響）
  if (el['card-back']) {
    el['card-back'].addEventListener('click', (e) => {
      if (e.detail === 0) return;
      if (Date.now() < state.suppressBackClicksUntil) {
        e.preventDefault();
        e.stopPropagation();
        if (typeof e.stopImmediatePropagation === 'function') {
          e.stopImmediatePropagation();
        }
      }
    }, true);
  }

  if (el['back-sense-reveal-btn']) {
    el['back-sense-reveal-btn'].addEventListener('click', (e) => {
      e.stopPropagation();
      state.lastSenseNextClickAt = 0;
      if (e.detail !== 0) {
        const guardUntil = Date.now() + SENSE_DOUBLE_CLICK_GUARD_MS;
        state.suppressCardFlipUntil = Math.max(state.suppressCardFlipUntil, guardUntil);
        state.suppressBackClicksUntil = Math.max(state.suppressBackClicksUntil, guardUntil);
        state.revealTouchGuardUntil = Math.max(state.revealTouchGuardUntil, guardUntil);
      }
      handleRevealSenseMeaning();
    });
  }
  if (el['back-sense-next-btn']) {
    el['back-sense-next-btn'].addEventListener('click', (e) => {
      e.stopPropagation();
      const isKeyboardClick = e.detail === 0;
      const now = Date.now();
      if (!isKeyboardClick && now - state.lastSenseNextClickAt < SENSE_DOUBLE_CLICK_GUARD_MS) {
        return;
      }
      if (state.activeSenses && state.senseIndex < state.activeSenses.length - 1) {
        if (!isKeyboardClick) {
          state.lastSenseNextClickAt = now;
          state.suppressBackClicksUntil = now + SENSE_DOUBLE_CLICK_GUARD_MS;
          state.suppressCardFlipUntil = now + SENSE_DOUBLE_CLICK_GUARD_MS;
        }
        switchSense(state.senseIndex + 1, { fromNextBtn: true });
      }
    });
  }

  if (el['lookup-close-btn']) {
    el['lookup-close-btn'].addEventListener('click', (e) => {
      e.stopPropagation();
      closeWordLookupPanel({ stopAudio: true, returnFocus: true });
    });
  }
  if (el['lookup-select-phrase-btn']) {
    el['lookup-select-phrase-btn'].addEventListener('click', (e) => {
      e.stopPropagation();
      handleLookupPhraseSelectToggle();
    });
  }

  el['setting-accent'].addEventListener('change', () => {
    stopAllAudio();
    state.settings.accent = el['setting-accent'].value;
    state.settings = saveSettings(state.settings);
    if (state.settings.accent === 'en-US' && getActiveViewId() === 'review-view') {
      prefetchUpcomingAudio();
    } else {
      audioManager.cancelPrefetch();
    }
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
    if (getActiveViewId() === 'review-view' && state.dueQueue.length > 0) {
      updateDecisionHints(state.dueQueue[0]);
    }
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

    if (e.key === 'Escape' && state.lookupOpen) {
      e.preventDefault();
      closeWordLookupPanel({ stopAudio: true, returnFocus: true });
      return;
    }

    const target = e.target;
    const inLookupOrExample = Boolean(
      state.lookupOpen
      || (target && typeof target.closest === 'function' && target.closest('.lookup-panel, .example-text, .example-notes-bar, .example-grammar-box, .sense-nav, .sense-next-wrap, .sense-reveal-btn')),
    );

    if (e.key === ' ' || e.key === 'Enter') {
      if (
        target
        && (
          ['BUTTON', 'A'].includes(target.tagName)
          || (typeof target.closest === 'function' && target.closest('button, a'))
        )
      ) {
        return;
      }
      e.preventDefault();
      flipCard();
    } else if (e.key === 'ArrowRight' || e.key === '2') {
      if (inLookupOrExample) return;
      e.preventDefault();
      handleDecision('remember');
    } else if (e.key === 'ArrowLeft' || e.key === '1') {
      if (inLookupOrExample) return;
      e.preventDefault();
      handleDecision('forgot');
    } else if ((e.key === 'z' || e.key === 'Z') && !e.metaKey && !e.ctrlKey) {
      if (state.lookupOpen) return;
      handleUndo();
    } else if (e.key === 's' || e.key === 'S') {
      if (state.lookupOpen) return;
      const word = state.dueQueue[0];
      if (word) speakWithButtonFeedback(word.word, state.isFlipped ? el['back-speak-word-btn'] : el['front-speak-btn']);
    }
  });

  // 離開畫面時停止發音並自動將待同步結果寫回 GitHub；回到前景若日期已變，先同步再重建今日清單
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      stopAllAudio();
      if (getCurrentMode() === 'github') {
        if (getPendingCount() > 0) {
          syncNow({ silent: true });
        } else if (getToken() && reportsManager.getPendingReportCount() > 0 && !isBrowserOffline() && !state.isSyncing) {
          syncReportsAfterMainSync(getToken(), state.tokenEpoch);
        }
      }
    } else if (document.visibilityState === 'visible') {
      handleReturnToForeground();
    }
  });

  window.addEventListener('pageshow', () => {
    handleReturnToForeground();
  });

  window.addEventListener('pagehide', () => {
    stopAllAudio();
    if (getCurrentMode() === 'github') {
      if (getPendingCount() > 0) {
        syncNow({ silent: true });
      } else if (getToken() && reportsManager.getPendingReportCount() > 0 && !isBrowserOffline() && !state.isSyncing) {
        syncReportsAfterMainSync(getToken(), state.tokenEpoch);
      }
    }
  });

  window.addEventListener('online', () => {
    audioManager.handleOnline();
    if (getCurrentMode() === 'github' && getToken()) {
      if (getPendingCount() > 0) {
        syncNow({ silent: true, queueIfBusy: true });
      } else if (reportsManager.getPendingReportCount() > 0 && !state.isSyncing) {
        syncReportsAfterMainSync(getToken(), state.tokenEpoch);
      }
    }
    if (getCurrentMode() === 'github' && getToken() && getActiveViewId() === 'review-view') {
      prefetchUpcomingAudio();
      prefetchUpcomingPictures();
    }
  });

  bindSwipeGestures();
}

function registerServiceWorker() {
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    const backfillPics = () => {
      picturesManager.backfillPicturesCache?.().catch(() => {});
    };
    navigator.serviceWorker.addEventListener?.('controllerchange', backfillPics);
    navigator.serviceWorker.register('./sw.js')
      .then(() => navigator.serviceWorker.ready)
      .then(() => {
        if (navigator.serviceWorker.controller) {
          backfillPics();
        }
      })
      .catch(() => {});
  }
}

async function init() {
  bindElements();
  mountSkyBackgrounds();
  applyAnimationPreference();
  if (el['quiz-view']) {
    quizView = createQuizView({
      root: el['quiz-view'],
      getWords: () => state.words,
      getSenses: getQuizSenses,
      isSoundOn: () => state.settings.sound,
      shouldAnimate,
      onExit: exitQuiz,
    });
  }
  bindEvents();
  registerServiceWorker();
  prepareSounds();

  const token = getToken();
  if (state.meta.mode === 'demo' && !token) {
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
