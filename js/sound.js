/**
 * 操作音效模組（T-016「遊戲過關」）
 * - 啟動時用 OfflineAudioContext 把各音效算成 WAV blob，不需要音檔，離線可用
 * - 用獨立的 <audio> 播放器播放（不用即時 Web Audio），讓 iPhone 靜音模式下也聽得到
 * - 尚未算好、瀏覽器不支援或 play() 被拒時安靜略過，不影響判定
 */

const SAMPLE_RATE = 44100;
const RENDER_SECONDS = 2;
const LEAD_IN = 0.01;

/** 連續記得時每次升高的半音數；第 8 個以後維持最高階 */
export const REMEMBER_STEPS = [0, 2, 4, 7, 9, 12, 14, 16];

// ---------- 音效內容 ----------

/** 一個音：頻率、起點、長度、音量、波形、滑到的頻率 */
function tone(ctx, out, freq, at, dur, volume, type = 'sine', slideTo) {
  const start = LEAD_IN + at;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, start);
  if (slideTo) {
    osc.frequency.exponentialRampToValueAtTime(slideTo, start + dur * 0.6);
  }
  gain.gain.setValueAtTime(0.0001, start);
  gain.gain.exponentialRampToValueAtTime(volume, start + 0.008);
  gain.gain.exponentialRampToValueAtTime(0.0001, start + dur);
  osc.connect(gain);
  gain.connect(out);
  osc.start(start);
  osc.stop(start + dur + 0.02);
}

/** 金幣音色：方波加三角波 */
function coin(ctx, out, freq, at, dur, volume) {
  tone(ctx, out, freq, at, dur, volume * 0.35, 'square');
  tone(ctx, out, freq, at, dur, volume, 'triangle');
}

function drawRemember(step) {
  const k = 2 ** (step / 12);
  return (ctx, out) => {
    coin(ctx, out, 987.77 * k, 0, 0.08, 0.14);
    coin(ctx, out, 1318.5 * k, 0.07, 0.35, 0.16);
  };
}

function drawForgot(ctx, out) {
  tone(ctx, out, 300, 0, 0.2, 0.2, 'triangle', 150);
}

function drawComplete(ctx, out) {
  const starts = [0, 0.09, 0.18, 0.27, 0.42, 0.51];
  [523, 659, 784, 1047, 784, 1047].forEach((freq, i) => {
    coin(ctx, out, freq, starts[i], i === 5 ? 0.7 : 0.13, 0.15);
  });
  [131, 196, 262].forEach((freq, i) => {
    tone(ctx, out, freq, i * 0.25, 0.3, 0.15, 'triangle');
  });
}

/** 拼字點字母的輕點擊聲 */
function drawTap(ctx, out) {
  tone(ctx, out, 765, 0, 0.06, 0.07);
}

// ---------- 算成 WAV ----------

function encodeWav(samples) {
  const view = new DataView(new ArrayBuffer(44 + samples.length * 2));
  const writeText = (offset, text) => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
  };
  writeText(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  writeText(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // 單聲道
  view.setUint32(24, SAMPLE_RATE, true);
  view.setUint32(28, SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeText(36, 'data');
  view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i += 1) {
    view.setInt16(44 + i * 2, Math.max(-1, Math.min(1, samples[i])) * 32767, true);
  }
  return new Blob([view], { type: 'audio/wav' });
}

async function renderClip(OfflineContext, draw) {
  const ctx = new OfflineContext(1, SAMPLE_RATE * RENDER_SECONDS, SAMPLE_RATE);
  const out = ctx.createDynamicsCompressor();
  out.connect(ctx.destination);
  draw(ctx, out);
  const buffer = await new Promise((resolve, reject) => {
    ctx.oncomplete = (event) => resolve(event.renderedBuffer);
    const pending = ctx.startRendering(); // 舊版 Safari 不回傳 Promise，只觸發 oncomplete
    if (pending) pending.catch(reject);
  });
  const data = buffer.getChannelData(0);
  let end = data.length;
  while (end > 1 && Math.abs(data[end - 1]) < 0.0005) end -= 1; // 去掉尾端靜音
  return URL.createObjectURL(encodeWav(data.subarray(0, end)));
}

const clips = { remember: [], forgot: null, complete: null, tap: null };
let preparing = null;
let player = null;

/** 把所有音效先算好；重複呼叫只算一次，任何一步失敗都不丟出錯誤。 */
export function prepareSounds() {
  if (preparing) return preparing;
  const OfflineContext = typeof window === 'undefined'
    ? null
    : window.OfflineAudioContext || window.webkitOfflineAudioContext;
  if (!OfflineContext) return Promise.resolve();

  const render = async (draw, store) => {
    try {
      store(await renderClip(OfflineContext, draw));
    } catch {
      // 這一個音效算不出來就略過
    }
  };
  preparing = (async () => {
    await render(drawForgot, (url) => { clips.forgot = url; });
    for (let i = 0; i < REMEMBER_STEPS.length; i += 1) {
      await render(drawRemember(REMEMBER_STEPS[i]), (url) => { clips.remember[i] = url; });
    }
    await render(drawComplete, (url) => { clips.complete = url; });
    await render(drawTap, (url) => { clips.tap = url; });
  })();
  return preparing;
}

// ---------- 播放 ----------

/** 必須在點擊／觸控／按鍵事件中同步呼叫。與發音播放器分開。 */
function play(url) {
  if (!url) return;
  try {
    if (!player) player = new Audio();
    player.src = url;
    const result = player.play();
    if (result) result.catch(() => {});
  } catch {
    // ignore audio errors
  }
}

/** streak = 這次之前連續記得的張數（第一張記得傳 0） */
export function playRememberSound(enabled, streak = 0) {
  if (!enabled) return;
  const step = Math.min(Math.max(0, Math.floor(streak) || 0), REMEMBER_STEPS.length - 1);
  play(clips.remember[step]);
}

export function playForgotSound(enabled) {
  if (!enabled) return;
  play(clips.forgot);
}

export function playCompleteSound(enabled) {
  if (!enabled) return;
  play(clips.complete);
}

export function playTapSound(enabled) {
  if (!enabled) return;
  play(clips.tap);
}
