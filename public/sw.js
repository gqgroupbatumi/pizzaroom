// Сервис-воркер Pizza Room.
// Касса и кухня (/pos/, /kassa/, /kitchen/) открываются даже без интернета: последняя версия программы хранится в компьютере.
// Сначала всегда берём свежую версию из сети; нет сети — показываем сохранённую. Данные (/api/) НЕ кэшируются здесь —
// продажи без интернета хранит сама программа и отправляет на сервер, когда связь вернётся. Сайт для клиентов не трогаем.
const C = 'pr-staff-v1';
const SHELL = ['/pos/', '/kassa/', '/kitchen/', '/logo-dark.png', '/logo-light.png'];
self.addEventListener('install', (e) => { self.skipWaiting(); e.waitUntil(caches.open(C).then((c) => Promise.all(SHELL.map((u) => c.add(new Request(u, { cache: 'reload' })).catch(() => {}))))); });
self.addEventListener('activate', (e) => e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== C).map((k) => caches.delete(k)))).then(() => self.clients.claim())));
const staffPage = (u) => /^\/(pos|kassa|kitchen)\/?$/.test(u.pathname);
self.addEventListener('fetch', (e) => {
  const r = e.request; if (r.method !== 'GET') return;
  const u = new URL(r.url); if (u.origin !== location.origin || u.pathname.startsWith('/api/')) return;
  if (r.mode === 'navigate' && staffPage(u)) {
    const key = '/' + u.pathname.split('/')[1] + '/';
    e.respondWith(fetch(r).then((res) => { if (res.ok) { const cp = res.clone(); caches.open(C).then((c) => c.put(key, cp)); } return res; })
      .catch(() => caches.match(key).then((m) => m || new Response('<h2 style="font-family:sans-serif;padding:30px">Нет интернета. Откройте программу, когда связь появится.</h2>', { headers: { 'content-type': 'text/html; charset=utf-8' } }))));
    return;
  }
  // картинки товаров и логотип в кассе: из памяти, если уже были
  let ref = null; try { ref = r.referrer ? new URL(r.referrer) : null; } catch (x) {}
  if (ref && staffPage(ref) && /^\/img\/|^\/logo-/.test(u.pathname)) {
    e.respondWith(caches.match(r).then((m) => m || fetch(r).then((res) => { if (res.ok && u.pathname.startsWith('/img/')) { const cp = res.clone(); caches.open(C).then((c) => c.put(r, cp)); } return res; })));
  }
});
