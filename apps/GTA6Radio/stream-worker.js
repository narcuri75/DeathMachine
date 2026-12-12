'use strict';

const pendingRedirects = new Set();
const redirectLimit = 128;

self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

self.addEventListener('fetch', event => {
  const { request } = event;
  if (request.method !== 'GET' || request.destination !== 'audio' || !request.headers.has('range')) return;
  const url = new URL(request.url);
  if (url.origin !== 'https://leonidapedia.wiki' || !url.pathname.startsWith('/media/radio/')) return;
  if (pendingRedirects.delete(url.searchParams.get('radio_range'))) return;

  // Give each new range a fresh cache key. A native redirect preserves the Range header.
  const token = crypto.getRandomValues(new Uint32Array(2)).join('-');
  if (pendingRedirects.size >= redirectLimit) pendingRedirects.delete(pendingRedirects.values().next().value);
  pendingRedirects.add(token);
  url.searchParams.set('radio_range', token);
  event.respondWith(Response.redirect(url.href, 307));
});
