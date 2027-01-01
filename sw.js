'use strict';

const CACHE_NAME = 'ai-daily-planner-v11';

const APP_SHELL = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './manifest.webmanifest',
  './assets/avatar.jpg',
  './assets/hero-art.png',
  './assets/keynote.jpg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const { request } = event;

  // Never intercept non-GET requests (e.g. AI proxy and feedback POST calls).
  if (request.method !== 'GET') {
    return;
  }

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }

  // Never cache cross-origin or API calls.
  if (url.origin !== self.location.origin) {
    return;
  }
  if (
    url.hostname.includes('googleapis.com') ||
    url.hostname === 'script.google.com' ||
    url.hostname === 'script.googleusercontent.com' ||
    url.hostname.endsWith('workers.dev') ||
    url.pathname.includes('/interactions')
  ) {
    return;
  }

  // Only handle http(s) requests inside our app scope.
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return;
  }

  // Navigation requests: serve cached shell immediately offline, otherwise update cache on success.
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response && response.ok && response.type === 'basic') {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put('./index.html', copy));
          }
          return response;
        })
        .catch(() => caches.match('./index.html').then((cached) => cached || caches.match('./')))
    );
    return;
  }

  // Static app-shell assets: cache-first with safe network fallback & caching.
  event.respondWith(
    caches.match(request).then((cached) => {
      if (cached) {
        return cached;
      }
      return fetch(request).then((response) => {
        if (response && response.ok && response.type === 'basic') {
          const isShellPath = APP_SHELL.some((asset) => {
            const resolved = new URL(asset, self.registration.scope);
            return resolved.pathname === url.pathname;
          });
          if (isShellPath) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
          }
        }
        return response;
      });
    })
  );
});
