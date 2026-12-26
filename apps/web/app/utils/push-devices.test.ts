import { afterEach, describe, expect, test, vi } from 'vitest'
import {
  applicationServerKeyOf,
  deviceLabelOf,
  endpointHashOf,
  pushApi,
  pushSupportOf,
  pushWorkerUrl,
  replaceRootWorker
} from './push-devices'

const android =
  'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Mobile Safari/537.36'

const iphone =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'

const browser = {
  serviceWorker: true,
  pushManager: true,
  permission: 'default' as const,
  userAgent: android,
  standalone: false
}

describe('pushSupportOf', () => {
  test('takes pushes in a browser with a service worker and push, unless notifications are blocked', () => {
    expect(pushSupportOf(browser)).toBe('supported')
    expect(pushSupportOf({ ...browser, permission: 'denied' })).toBe('blocked')
    expect(pushSupportOf({ ...browser, pushManager: false })).toBe('unsupported')
  })

  test('asks for Kitman on the Home Screen on an iPhone first', () => {
    expect(pushSupportOf({ ...browser, userAgent: iphone })).toBe('install')
    expect(pushSupportOf({ ...browser, userAgent: iphone, standalone: true })).toBe('supported')
  })
})

describe('deviceLabelOf', () => {
  test('names the browser and the platform', () => {
    expect(deviceLabelOf(android)).toBe('Chrome on Android')
    expect(deviceLabelOf(iphone)).toBe('Safari on iOS')
    expect(deviceLabelOf('curl/8')).toBe('A browser')
  })
})

describe('push keys', () => {
  test('decodes the VAPID public key a browser subscribes with', () => {
    expect([...applicationServerKeyOf('BP4z-_8')]).toEqual([4, 254, 51, 251, 255])
  })

  test('hashes an endpoint as the server does', async () => {
    expect(await endpointHashOf('https://push.example.com/a')).toBe(
      '6ec15ed3a4afc9c517ccf0de0c1634248bbdfa701ca1380846d5d2b0ed2f5274'
    )
  })

  test('tells the worker where the API is', () => {
    const query = '?api=https%3A%2F%2Fapi.kitman.example%2Fv1'

    expect(pushWorkerUrl('https://api.kitman.example', '/')).toBe(`/sw.js${query}`)
    expect(pushWorkerUrl('https://api.kitman.example', '/app/')).toBe(`/app/sw.js${query}`)
  })
})

describe('pushApi', () => {
  afterEach(() => vi.unstubAllGlobals())

  test('calls the push routes under the API version', async () => {
    const calls: string[] = []

    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      calls.push(`${init?.method} ${input}`)

      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
    })

    const api = pushApi('https://api.kitman.example')

    const subscription = {
      toJSON: () => ({ endpoint: 'https://fcm.googleapis.com/fcm/send/a', keys: { p256dh: 'k', auth: 'a' } })
    }

    await api.settings()
    await api.register(subscription, 'Chrome')
    await api.change('d1', { enabled: false })
    await api.remove('d1')

    expect(calls).toEqual([
      'GET https://api.kitman.example/v1/me/push',
      'PUT https://api.kitman.example/v1/me/push/devices',
      'PATCH https://api.kitman.example/v1/me/push/devices/d1',
      'DELETE https://api.kitman.example/v1/me/push/devices/d1'
    ])
  })
})

describe('replaceRootWorker', () => {
  afterEach(() => vi.unstubAllGlobals())

  const endpoint = 'https://push.example.com/a'

  type Subscribed = { readonly endpoint: string; readonly options: { readonly applicationServerKey: string } }

  const registration = (
    scriptURL: string,
    scope: string,
    subscription: Subscribed | null,
    /** The worker while it is not active yet. */
    installing: EventTarget | null = null
  ) => ({
    active: installing === null ? { scriptURL } : null,
    installing,
    waiting: null,
    scope,
    unregister: vi.fn<() => Promise<boolean>>(async () => true),
    pushManager: {
      getSubscription: vi.fn<() => Promise<Subscribed | null>>(async () => subscription),
      subscribe: vi.fn<(options: PushSubscriptionOptionsInit) => Promise<Pick<PushSubscription, 'toJSON'>>>(
        async () => ({
          toJSON: () => ({ endpoint: 'https://push.example.com/b', keys: { p256dh: 'k', auth: 'a' } })
        })
      )
    }
  })

  const root = (subscription: Subscribed | null) =>
    registration('https://kitman.example/sw.js?api=x', 'https://kitman.example/', subscription)

  const replace = async (
    worker: ReturnType<typeof registration>,
    registrations: readonly ReturnType<typeof registration>[]
  ) => {
    const calls: string[] = []

    vi.stubGlobal('navigator', { serviceWorker: { getRegistrations: async () => registrations } })
    vi.stubGlobal('fetch', async (input: string, init?: { readonly method: string; readonly body?: string }) => {
      calls.push(`${init?.method} ${input} ${init?.body ?? ''}`.trim())

      const answer =
        init?.method === 'GET'
          ? {
              devices: [
                {
                  id: 'old',
                  endpointHash: await endpointHashOf(endpoint),
                  label: 'Phone',
                  events: ['run_done'],
                  enabled: false
                }
              ]
            }
          : { id: 'new' }

      return new Response(JSON.stringify(answer), { headers: { 'content-type': 'application/json' } })
    })

    // SAFETY: test double; only the members replaceRootWorker reads are provided.
    await replaceRootWorker(worker as never, pushApi(''))

    return calls
  }

  test('moves the device with its choices, then removes the worker at the root', async () => {
    const former = root({ endpoint, options: { applicationServerKey: 'key' } })
    const worker = registration('https://kitman.example/app/sw.js?api=x', 'https://kitman.example/app/', null)

    expect(await replace(worker, [worker, former])).toEqual([
      'GET /v1/me/push',
      'PUT /v1/me/push/devices {"endpoint":"https://push.example.com/b","keys":{"p256dh":"k","auth":"a"},"label":"Phone","events":["run_done"]}',
      'PATCH /v1/me/push/devices/new {"enabled":false}',
      'DELETE /v1/me/push/devices/old'
    ])
    expect(worker.pushManager.subscribe).toHaveBeenCalledWith({ userVisibleOnly: true, applicationServerKey: 'key' })
    expect(former.unregister).toHaveBeenCalledOnce()
  })

  test('waits for a worker on its first visit, which cannot subscribe before it is active', async () => {
    const coming = Object.assign(new EventTarget(), { state: 'installing' })
    const worker = registration('https://kitman.example/app/sw.js?api=x', 'https://kitman.example/app/', null, coming)
    const former = root({ endpoint, options: { applicationServerKey: 'key' } })
    const replaced = replace(worker, [worker, former])

    await new Promise(done => setTimeout(done))
    expect(worker.pushManager.subscribe).not.toHaveBeenCalled()

    coming.state = 'activated'
    coming.dispatchEvent(new Event('statechange'))
    await replaced

    expect(worker.pushManager.subscribe).toHaveBeenCalledOnce()
    expect(former.unregister).toHaveBeenCalledOnce()
  })

  test('keeps the worker of an app served at the root', async () => {
    const worker = root(null)

    expect(await replace(worker, [worker])).toEqual([])
    expect(worker.unregister).not.toHaveBeenCalled()
  })
})

describe('the service worker', () => {
  type SwEvent = {
    readonly action?: string
    readonly data?: { readonly json: () => object }
    readonly notification?: { readonly close: () => void; readonly data: { readonly url: string } }
    readonly waitUntil: (promise: Promise<unknown>) => void
  }

  const workerAt = async (app: string, windows: readonly string[] = []) => {
    const { readFileSync } = await import('node:fs')
    const { runInNewContext } = await import('node:vm')
    const listeners = new Map<string, (event: SwEvent) => void>()
    const opened: string[] = []
    const icons: string[] = []

    const clients = windows.map(url => ({
      url,
      focus: async () => {},
      navigate: async (target: string) => {
        opened.push(`${url} -> ${target}`)
      }
    }))

    runInNewContext(readFileSync(new URL('../../public/sw.js', import.meta.url), 'utf8'), {
      URL,
      Notification: { prototype: {} },
      fetch: vi.fn<typeof fetch>(),
      self: {
        location: { href: `${app}sw.js?api=https%3A%2F%2Fapi.kitman.example%2Fv1`, origin: new URL(app).origin },
        clients: {
          matchAll: async () => clients,
          openWindow: async (url: string) => {
            opened.push(url)
          }
        },
        registration: {
          showNotification: async (_title: string, options: { readonly icon: string }) => {
            icons.push(options.icon)
          }
        },
        addEventListener: (name: string, listener: (event: SwEvent) => void) => {
          listeners.set(name, listener)
        }
      }
    })

    const send = async (name: string, event: Omit<SwEvent, 'waitUntil'>) => {
      const pending: Promise<unknown>[] = []

      listeners.get(name)?.({ ...event, waitUntil: promise => pending.push(promise) })
      await Promise.all(pending)
    }

    return {
      opened,
      icons,
      click: (url: string) =>
        send('notificationclick', { action: '', notification: { close: () => {}, data: { url } } }),
      push: () => send('push', { data: { json: () => ({ title: 'A Run failed', url: '/runs/1' }) } })
    }
  }

  test.each(['https://kitman.example/', 'https://kitman.example/app/'])(
    'shows its icon and opens the pages of the app at %s, and nothing else',
    async app => {
      const worker = await workerAt(app)

      await worker.push()
      expect(worker.icons).toEqual([`${app}icons/kitman-192.png`])

      await worker.click('https://evil.example/phish')
      await worker.click('//evil.example/phish')
      await worker.click('javascript:alert(1)')
      expect(worker.opened).toEqual([])

      await worker.click('/inbox?item=1')
      expect(worker.opened).toEqual([`${app}inbox?item=1`])
    }
  )

  test('uses an open window of the app, not one of the site around it', async () => {
    const app = 'https://kitman.example/app/'
    const worker = await workerAt(app, ['https://kitman.example/docs', `${app}runs`])

    await worker.click('/inbox')
    expect(worker.opened).toEqual([`${app}runs -> ${app}inbox`])
  })
})
