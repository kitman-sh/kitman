// Kitman's service worker: shows push notifications and opens what they link to. It caches nothing.

// The Kitman API with its version, which the page passes when it registers this worker.
const api = new URL(self.location.href).searchParams.get('api')

// The app's address, which this file is directly below: the root, or a path such as /app/.
const app = new URL('.', self.location.href).href

self.addEventListener('install', () => self.skipWaiting())

self.addEventListener('activate', event => event.waitUntil(self.clients.claim()))

self.addEventListener('push', event => {
  const message = event.data ? event.data.json() : undefined

  if (!message?.title) return

  const actions =
    message.accept && 'actions' in Notification.prototype ? [{ action: 'accept', title: 'Accept recommendation' }] : []

  event.waitUntil(
    self.registration.showNotification(message.title, {
      body: message.body,
      tag: message.tag,
      renotify: !message.quiet,
      icon: `${app}icons/kitman-192.png`,
      badge: `${app}icons/kitman-badge-96.png`,
      data: message,
      actions
    })
  )
})

/** Opens a path of the app's, such as /runs/1; nothing else. */
const open = async path => {
  if (!/^\/(?![\\/])/.test(path)) return

  const address = `${app}${path.slice(1)}`
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
  const shown = windows.find(client => client.url.startsWith(app))

  if (shown) {
    await shown.focus()

    return shown.navigate(address)
  }

  return self.clients.openWindow(address)
}

const accept = async message => {
  const { runId, questionId, value } = message.accept

  const response = await fetch(
    `${api}/runs/${encodeURIComponent(runId)}/questions/${encodeURIComponent(questionId)}/answer`,
    {
      method: 'POST',
      credentials: 'include',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ value, idempotencyKey: `push:${questionId}` })
    }
  ).catch(() => undefined)

  // The person answers on the page instead, such as when they are signed out.
  if (!response || !response.ok) return open(message.url)
}

self.addEventListener('notificationclick', event => {
  event.notification.close()
  const message = event.notification.data

  if (!message?.url) return

  event.waitUntil(event.action === 'accept' && message.accept && api ? accept(message) : open(message.url))
})
