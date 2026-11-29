// Agent Room service worker: makes the site installable as a phone app and shows push notifications.
// It deliberately caches nothing, so the app is never stale after a deploy.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data?.json() || {}; } catch { data = { body: event.data?.text() }; }
  event.waitUntil(self.registration.showNotification(data.title || 'Agent Room', {
    body: data.body || '',
    tag: data.tag || undefined,
    renotify: !!data.tag,
    dir: 'auto',
    lang: 'he',
    icon: '/icons/icon-192.png',
    badge: '/icons/badge-96.png',
    data: { url: data.url || '/inbox' },
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = new URL(event.notification.data?.url || '/inbox', self.location.origin).href;
  event.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const same = wins.find((w) => w.url === url) || wins.find((w) => new URL(w.url).origin === self.location.origin);
    if (same) {
      await same.focus();
      if (same.url !== url && 'navigate' in same) return same.navigate(url);
      return;
    }
    return self.clients.openWindow(url);
  })());
});

// A subscription can be rotated by the browser; tell the server about the new one.
self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    all.forEach((c) => c.postMessage({ type: 'push-resubscribe' }));
  })());
});
