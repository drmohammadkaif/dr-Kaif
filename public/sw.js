// Dr. Kaif service worker: makes the app open instantly and work with no internet.
// Bump VERSION when you change the app so phones pick up the new files.
const VERSION = 'drkaif-v7';
const FONTS = 'drkaif-fonts'; // kept across versions so the font never disappears offline
const SHELL = ['/', '/index.html', '/manifest.webmanifest', '/icons/icon-192.png', '/icons/icon-512.png', '/icons/maskable-512.png', '/icons/apple-touch-icon.png', '/icons/favicon.svg'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== VERSION && k !== FONTS).map((k) => caches.delete(k)))).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  // Google Fonts: save the first copy, then serve it with no internet.
  if (url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com') {
    event.respondWith(caches.open(FONTS).then((c) => c.match(req).then((hit) => {
      const net = fetch(req).then((res) => { if (res && (res.ok || res.type === 'opaque')) c.put(req, res.clone()); return res; }).catch(() => hit);
      return hit || net;
    })));
    return;
  }
  if (url.origin !== location.origin || url.pathname.startsWith('/api/')) return; // never cache the API

  // Page loads: try the network first (so updates arrive), fall back to the saved copy when offline or slow.
  if (req.mode === 'navigate') {
    event.respondWith(
      new Promise((resolve) => {
        let settled = false;
        const fallback = () => caches.match('/index.html').then((r) => r || caches.match('/'));
        const timer = setTimeout(() => { if (!settled) fallback().then((r) => { if (r && !settled) { settled = true; resolve(r); } }); }, 3500);
        fetch(req).then((res) => {
          clearTimeout(timer);
          if (res && res.ok) { const copy = res.clone(); caches.open(VERSION).then((c) => c.put('/index.html', copy)); }
          if (!settled) { settled = true; resolve(res); }
        }).catch(() => { clearTimeout(timer); if (!settled) fallback().then((r) => { settled = true; resolve(r || Response.error()); }); });
      })
    );
    return;
  }

  // Other files (icons, manifest): serve the saved copy, refresh it in the background.
  event.respondWith(
    caches.match(req).then((hit) => {
      const net = fetch(req).then((res) => {
        if (res && res.ok) { const copy = res.clone(); caches.open(VERSION).then((c) => c.put(req, copy)); }
        return res;
      }).catch(() => hit);
      return hit || net;
    })
  );
});

// ---- background alerts ----
// The phone gets a tiny encrypted wake-up from your Worker. The reminder text is looked up here, on the device.
function idbGet(key) {
  return new Promise((resolve) => {
    try {
      const q = indexedDB.open('drk-rem', 1);
      q.onupgradeneeded = () => q.result.createObjectStore('kv');
      q.onerror = () => resolve(null);
      q.onsuccess = () => {
        try { const r = q.result.transaction('kv').objectStore('kv').get(key); r.onsuccess = () => resolve(r.result || null); r.onerror = () => resolve(null); }
        catch (e) { resolve(null); }
      };
    } catch (e) { resolve(null); }
  });
}
self.addEventListener('push', (event) => {
  event.waitUntil((async () => {
    let d = {};
    try { d = event.data ? event.data.json() : {}; } catch (e) { /* no payload */ }
    const map = (await idbGet('map')) || {};
    const it = d.id ? map[d.id] : null;
    const title = it ? (it.k === 'timer' ? 'Timer finished' : it.k === 'alarm' ? 'Alarm' : 'Reminder') : 'Dr. Kaif';
    const body = it ? it.t : 'You have a reminder. Open the app to see it.';
    await self.registration.showNotification(title, {
      body, tag: d.id || 'drk', icon: '/icons/icon-192.png', badge: '/icons/icon-192.png',
      requireInteraction: true, vibrate: [200, 100, 200, 100, 200], data: { id: d.id || null },
    });
  })());
});
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of all) { if ('focus' in c) { try { await c.focus(); } catch (e) { /* ignore */ } return; } }
    await self.clients.openWindow('/?go=plan');
  })());
});
