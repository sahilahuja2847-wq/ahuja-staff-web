// Ahuja Attendance – offline cache + background sync
const CACHE = 'ahuja-att-v32';
const SHELL = ['./', './index.html', './manifest.json', './icon-192.png', './icon-512.png',
  './ocr/tesseract.min.js', './ocr/worker.min.js', './ocr/tesseract-core-simd-lstm.wasm.js',
  './ocr/tesseract-core-lstm.wasm.js', './ocr/eng.traineddata.gz'];

self.addEventListener('install', e => {
  // No skipWaiting: the new worker waits until old app windows close, so old pages never meet a new worker mid-session.
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)));
});
// Only when the person taps "Update now": the page reloads right after, so no old page keeps running on the new worker.
self.addEventListener('message', e => { if (e.data && e.data.type === 'SKIP_WAITING') self.skipWaiting(); });
// Tapping the 9-hour alarm notification opens the app
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    for (const c of list) if ('focus' in c) return c.focus();
    return clients.openWindow('./');
  }));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const u = new URL(req.url);
  if (u.hostname.includes('script.google') || u.hostname.includes('googleusercontent')) return; // never cache server
  if (u.origin === location.origin && u.pathname.includes('/ocr/')) {
    // big OCR files: cache first (download once)
    e.respondWith(caches.match(req).then(r => r || fetch(req).then(res => {
      const cp = res.clone(); caches.open(CACHE).then(c => c.put(req, cp)); return res;
    })));
    return;
  }
  if (u.origin === location.origin) {
    // network first (so app updates arrive), cache when offline
    e.respondWith(fetch(req).then(r => {
      const cp = r.clone(); caches.open(CACHE).then(c => c.put(req, cp)); return r;
    }).catch(() => caches.match(req, { ignoreSearch: true }).then(r => r || caches.match('./index.html'))));
    return;
  }
  if (u.hostname.includes('fonts.g')) {
    e.respondWith(caches.match(req).then(r => r || fetch(req).then(res => {
      const cp = res.clone(); caches.open(CACHE).then(c => c.put(req, cp)); return res;
    })));
  }
});

/* Background sync: Android Chrome sends pending entries when internet returns, even if app is closed */
self.addEventListener('sync', e => { if (e.tag === 'punch-sync') e.waitUntil(syncAll()); });

function idb() {
  return new Promise((res, rej) => {
    // No version number: opens the current version. A fixed old number throws VersionError after the app upgrades the database.
    const r = indexedDB.open('ahuja-att');
    r.onupgradeneeded = () => {
      const d = r.result;
      if (!d.objectStoreNames.contains('punches')) d.createObjectStore('punches', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('meta')) d.createObjectStore('meta');
      if (!d.objectStoreNames.contains('posts')) d.createObjectStore('posts', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('chats')) d.createObjectStore('chats', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('msgs')) d.createObjectStore('msgs', { keyPath: 'id' });
    };
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
}
async function tx(store, mode, fn) {
  const d = await idb();
  return new Promise((res, rej) => {
    const t = d.transaction(store, mode); let out; const r = fn(t.objectStore(store));
    if (r) r.onsuccess = () => { out = r.result; };
    t.oncomplete = () => res(out); t.onerror = () => rej(t.error);
  });
}
async function syncAll() {
  const url = await tx('meta', 'readonly', s => s.get('scriptUrl'));
  if (!url || !/^https:\/\/script\.google/.test(url)) return;
  const dev = await tx('meta', 'readonly', s => s.get('dev'));   // this phone's own key
  const all = await tx('punches', 'readonly', s => s.getAll());
  const pend = all.filter(p => !p.synced).sort((a, b) => a.ts - b.ts);
  for (const p of pend) {
    const { synced, ...body } = p;
    const text = JSON.stringify({ action: 'punch', p: body, dev });
    const ac = new AbortController(), t = setTimeout(() => ac.abort(), 60000 + text.length / 4);   // a stuck send gives up, then Chrome retries later
    let j;
    try { j = await (await fetch(url, { method: 'POST', body: text, signal: ac.signal })).json(); } finally { clearTimeout(t); }
    if (!j.ok && j.wait) return;                       // phone not allowed yet: entry stays saved, sent again later
    if (!j.ok) throw new Error(j.error || 'server');   // throwing makes Chrome retry later
    p.synced = true;
    await tx('punches', 'readwrite', s => s.put(p));
  }
}
