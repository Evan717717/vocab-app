/**
 * 盆栽樣式純繪圖與完成畫面計算模組（T-007）
 * 僅由 level 與單字字串決定外觀，不依賴 DOM，不新增任何資料欄位。
 */

export const PLANT_MIN_LEVEL = 1;
export const PLANT_MAX_LEVEL = 10;

export const FLOWER_COLORS = Object.freeze([
  '#ff8f7a',
  '#ffd04d',
  '#ff9ecb',
  '#fff',
  '#ff7a66',
]);

/**
 * 將任意輸入等級安全限制在 1～10 的整數範圍內。
 * 空值、NaN 或非有效數字一律回傳 1，絕不拋錯。
 */
export function clampPlantLevel(level) {
  if (level === null || level === undefined || level === '') {
    return PLANT_MIN_LEVEL;
  }
  const num = Number(level);
  if (Number.isNaN(num)) {
    return PLANT_MIN_LEVEL;
  }
  if (num === Infinity) {
    return PLANT_MAX_LEVEL;
  }
  if (num === -Infinity) {
    return PLANT_MIN_LEVEL;
  }
  const rounded = Math.round(num);
  if (rounded < PLANT_MIN_LEVEL) return PLANT_MIN_LEVEL;
  if (rounded > PLANT_MAX_LEVEL) return PLANT_MAX_LEVEL;
  return rounded;
}

/**
 * 由單字字串固定算出花色（同一個字永遠同色，不隨等級改變）。
 */
export function pickFlowerColor(word) {
  const normalized = String(word ?? '').trim().toLowerCase();
  let hash = 2166136261;
  for (let i = 0; i < normalized.length; i += 1) {
    hash ^= normalized.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const index = (hash >>> 0) % FLOWER_COLORS.length;
  return FLOWER_COLORS[index];
}

/**
 * 計算指定等級植物的幾何數據（高度、莖頂 Y、葉對數、花朵數）。
 */
export function getPlantMetrics(level) {
  const clampedLevel = clampPlantLevel(level);
  const stemHeight = 14 + clampedLevel * 15.5;
  const stemTopY = 212 - stemHeight;
  const leafPairs = Math.max(1, Math.round(clampedLevel * 0.75));
  const flowerCount = clampedLevel >= 7 ? clampedLevel - 6 : 0;
  return {
    level: clampedLevel,
    stemHeight,
    stemTopY,
    leafPairs,
    flowerCount,
  };
}

function sanitizeClassName(cls) {
  return String(cls || '')
    .replace(/[^a-zA-Z0-9 _-]/g, '')
    .trim();
}

/**
 * 產生盆栽行內 SVG 字串。
 * @param {number|string|null|undefined} level
 * @param {string} word
 * @param {{ className?: string, decorative?: boolean }} [options]
 * @returns {string}
 */
export function renderPlantSvg(level, word = '', options = {}) {
  const metrics = getPlantMetrics(level);
  const l = metrics.level;
  const color = pickFlowerColor(word);
  const top = metrics.stemTopY;
  const xAt = (y) => 100 + Math.sin((212 - y) / 34) * (3 + l * 0.7);

  let stemPath = 'M100 214';
  let lastY = 214;
  for (let y = 210; y >= top; y -= 4) {
    stemPath += `L${xAt(y).toFixed(1)} ${y}`;
    lastY = y;
  }
  if (lastY > top) {
    stemPath += `L${xAt(top).toFixed(1)} ${top.toFixed(1)}`;
  }

  const leafSvg = (y, dir, scale) => (
    `<g class="plant-leaf" transform="translate(${xAt(y).toFixed(1)} ${y.toFixed(1)}) scale(${(dir * scale).toFixed(3)} ${scale.toFixed(3)}) rotate(-24)">`
    + '<path d="M0 0C10-20 34-22 52-6 36 10 14 12 0 0Z" fill="#3fae62"/>'
    + '<path d="M0 0C16 0 34-2 52-6 36 10 14 12 0 0Z" fill="#25834a"/>'
    + '</g>'
  );

  let leavesMarkup = '';
  const n = metrics.leafPairs;
  for (let i = 0; i < n; i += 1) {
    const y = top + 4 + (i * (198 - top)) / n;
    const s = Math.min(1, 0.5 + i * 0.12 + l * 0.03);
    leavesMarkup += leafSvg(y, 1, s) + leafSvg(y + 5, -1, s * 0.94);
  }

  const flowerSvg = (cx, cy, r) => {
    const petals = [0, 72, 144, 216, 288]
      .map((deg) => `<ellipse cy="-11" rx="8" ry="11" fill="${color}" transform="rotate(${deg})"/>`)
      .join('');
    return `<g class="plant-flower" transform="translate(${cx.toFixed(1)} ${cy.toFixed(1)}) scale(${r})">${petals}<circle r="6.5" fill="#e8940c"/></g>`;
  };

  let flowersMarkup = '';
  if (l >= 7) flowersMarkup += flowerSvg(xAt(top), top - 4, 1.1);
  if (l >= 8) flowersMarkup += flowerSvg(xAt(top) + 34, top + 30, 0.8);
  if (l >= 9) flowersMarkup += flowerSvg(xAt(top) - 36, top + 44, 0.85);
  if (l >= 10) flowersMarkup += flowerSvg(xAt(top) + 40, top + 78, 0.75);

  const safeCls = sanitizeClassName(options.className);
  const classAttr = safeCls ? ` class="plant-svg ${safeCls}"` : ' class="plant-svg"';
  const a11yAttr = options.decorative
    ? ' aria-hidden="true"'
    : ` role="img" aria-label="等級 ${l} 的植物"`;

  return (
    `<svg${classAttr} viewBox="0 12 200 258"${a11yAttr}`
    + ` data-plant-level="${l}"`
    + ` data-flower-color="${color}"`
    + ` data-stem-height="${metrics.stemHeight.toFixed(1)}"`
    + ` data-flower-count="${metrics.flowerCount}">`
    + `<path class="plant-stem" d="${stemPath}" fill="none" stroke="#2c8a4c" stroke-width="${(4 + l * 0.3).toFixed(1)}" stroke-linecap="round"/>`
    + leavesMarkup
    + flowersMarkup
    + '<ellipse cx="100" cy="213" rx="38" ry="6" fill="#4b2e22"/>'
    + '<path d="M64 222h72l-8 44q-1 4-6 4H78q-5 0-6-4z" fill="#d8693a"/>'
    + '<path d="M112 222h24l-8 44q-1 4-6 4h-14z" fill="#b14e26"/>'
    + '<path d="M58 210h84v13q0 3-3 3H61q-3 0-3-3z" fill="#e87d4c"/>'
    + '<path d="M116 210h26v13q0 3-3 3h-23z" fill="#c55c30"/>'
    + '</svg>'
  );
}

/**
 * 產生風景背景 SVG（所有樣式類別使用專屬 plant-sky-* 前綴，由外部 CSS 變數控制深淺色）。
 */
export function renderSkySvg() {
  return (
    '<svg class="plant-sky-svg" viewBox="0 0 390 380" preserveAspectRatio="xMidYMax slice" aria-hidden="true">'
    + '<g class="plant-sky-celestial">'
    + '<circle class="plant-sky-sun-disc" cx="72" cy="188" r="32"/>'
    + '<path class="plant-sky-cloud" transform="translate(236 40)" d="M30 150q4-20 24-18 10-20 32-10 20-6 24 12 18 0 18 16z" opacity=".85"/>'
    + '</g>'
    + '<path class="plant-sky-hill-far" d="M0 250Q70 180 150 232T300 210T390 236V380H0z"/>'
    + '<path class="plant-sky-hill-mid" d="M0 292Q90 236 190 284T390 262V380H0z"/>'
    + '<path class="plant-sky-hill-near" d="M0 336Q120 296 230 330T390 316V380H0z"/>'
    + '</svg>'
  );
}

/**
 * 計算今日完成畫面需要的盆栽與統計文字：
 * - 取 lastReviewed === todayStr 的單字，最多 5 盆，依等級由高到低挑選。
 * - 等級 2 視為忘了，其餘視為記得，重開 App 後數字依然正確。
 * - 今天沒有複習過任何字時，回傳示意植物與「今天沒有要複習的字」，不顯示 0 個。
 */
export function computeDoneGardenData(words, todayStr) {
  const list = Array.isArray(words) ? words : [];
  const reviewedToday = list.filter((w) => w && w.lastReviewed === todayStr);
  const totalCount = reviewedToday.length;

  if (totalCount === 0) {
    return {
      hasReviewedToday: false,
      totalCount: 0,
      rememberCount: 0,
      forgotCount: 0,
      title: '今天沒有要複習的字',
      summary: '可以好好休息，或到「新增」加入新單字。',
      plants: [{ level: 5, word: 'sprout', isSample: true }],
    };
  }

  const forgotCount = reviewedToday.filter((w) => Number(w.level) === 2).length;
  const rememberCount = totalCount - forgotCount;

  const topWords = [...reviewedToday]
    .sort((a, b) => {
      const diff = clampPlantLevel(b.level) - clampPlantLevel(a.level);
      if (diff !== 0) return diff;
      return String(a.word || '').localeCompare(String(b.word || ''));
    })
    .slice(0, 5);

  return {
    hasReviewedToday: true,
    totalCount,
    rememberCount,
    forgotCount,
    title: '今天的單字都看完了',
    summary: forgotCount === 0
      ? `${totalCount} 個字，全部記得。`
      : `${totalCount} 個字，記得 ${rememberCount} 個，${forgotCount} 個明天再見。`,
    plants: topWords.map((w) => ({
      level: clampPlantLevel(w.level),
      word: w.word || '',
      isSample: false,
    })),
  };
}

/**
 * 依單字長度計算正面單字字級（px），範圍 34～50px。
 */
export function computeFrontWordFontSizePx(word) {
  const len = Math.max(1, String(word || '').trim().length);
  return Math.round(Math.min(50, Math.max(34, 560 / len)));
}
