// Yehulu's notifications helper. It only shows notifications and opens the
// app when one is tapped: it keeps no copy of the app (pages always load
// fresh from the internet).

self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()))

self.addEventListener('push', (event) => {
  let data = {}
  try { data = event.data ? event.data.json() : {} } catch { data = { body: event.data?.text() } }
  event.waitUntil((async () => {
    await self.registration.showNotification(data.title || 'Yehulu', {
      body: data.body || '',
      icon: '/pwa-192.png',
      badge: '/pwa-192.png',
      data: { url: data.url || '/' },
    })
    // Note that it arrived, and tell an open Yehulu (the test in Settings
    // uses this; the note is still there if the page was paused).
    const note = new Response(JSON.stringify({ at: Date.now(), title: data.title || '' }))
    await caches.open('yehulu-push').then(c => c.put('/last-push', note)).catch(() => {})
    const open = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    for (const client of open) client.postMessage({ type: 'yehulu-push', title: data.title })
  })())
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const url = new URL(event.notification.data?.url || '/', self.location.origin).href
  event.waitUntil((async () => {
    const open = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    for (const client of open) {
      if (client.url.startsWith(self.location.origin)) {
        await client.focus()
        if ('navigate' in client) await client.navigate(url)
        return
      }
    }
    await self.clients.openWindow(url)
  })())
})
