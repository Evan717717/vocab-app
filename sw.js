const CACHE_NAME = 'vocab-app-shell-v10';
const SHELL_ASSETS = [
  './',
  './index.html',
  './styles.css',
  './manifest.webmanifest',
  './js/app.js',
  './js/plant.js',
  './js/search.js',
  './js/scheduler.js',
  './js/word-form.js',
  './js/autofill.js',
  './js/word-lookup.js',
  './js/sentence-notes.js',
  './js/senses.js',
  './js/translate.js',
  './js/storage.js',
  './js/github.js',
  './js/markdown.js',
  './js/speech.js',
  './js/audio.js',
  './js/sound.js',
  './samples/words.sample.json',
  './icons/icon-sprout.svg',
  './icons/apple-touch-icon-sprout-180.png',
  './icons/icon-sprout-192.png',
  './icons/icon-sprout-512.png',
  './icons/icon-sprout-maskable-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_ASSETS)).then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(
      keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)),
    )).then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  // 永不快取 GitHub API，確保單字資料為最新
  if (url.hostname === 'api.github.com') {
    return;
  }

  // 同源靜態檔案採 network-first，離線時退回快取
  if (url.origin === self.location.origin) {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response && response.ok) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy)).catch(() => {});
          }
          return response;
        })
        .catch(() => caches.match(request)),
    );
  }
});
