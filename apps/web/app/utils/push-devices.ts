import type { PushDevice, PushDeviceChange, PushDeviceInput, PushEvent, PushSettings } from '@kitman/core'
import { webAddress } from '@kitman/core/web-address'
import { browserFetchJson } from './browser-request'

export const pushEventChoices: readonly { readonly event: PushEvent; readonly label: string; readonly help: string }[] =
  [
    { event: 'question_asked', label: 'A Run asks you a Question', help: 'With its recommended answer.' },
    { event: 'run_failed', label: 'A Run of yours fails', help: 'Failed, canceled or expired.' },
    { event: 'run_done', label: 'A Run of yours is done', help: 'Finished, or ready for review.' }
  ]

/** Whether this browser can take push notifications, or what stands in the way. */
export type PushSupport = 'supported' | 'install' | 'unsupported' | 'blocked'

export const pushSupportOf = (browser: {
  readonly serviceWorker: boolean
  readonly pushManager: boolean
  readonly permission: NotificationPermission | undefined
  readonly userAgent: string
  readonly standalone: boolean
}): PushSupport => {
  // On iPhone and iPad, only an app added to the Home Screen gets pushes.
  if (/iPhone|iPad|iPod/.test(browser.userAgent) && !browser.standalone) return 'install'

  if (!browser.serviceWorker || !browser.pushManager || browser.permission === undefined) return 'unsupported'

  return browser.permission === 'denied' ? 'blocked' : 'supported'
}

const browserNames: readonly (readonly [RegExp, string])[] = [
  [/Edg\//, 'Edge'],
  [/OPR\//, 'Opera'],
  [/Firefox\//, 'Firefox'],
  [/Chrome\//, 'Chrome'],
  [/Safari\//, 'Safari']
]

const platformNames: readonly (readonly [RegExp, string])[] = [
  [/Android/, 'Android'],
  [/iPhone|iPad|iPod/, 'iOS'],
  [/Mac OS X/, 'macOS'],
  [/Windows/, 'Windows'],
  [/Linux/, 'Linux']
]

/** How the person tells this device from their others, such as "Chrome on Android". */
export const deviceLabelOf = (userAgent: string) => {
  const browser = browserNames.find(([pattern]) => pattern.test(userAgent))?.[1] ?? 'A browser'
  const platform = platformNames.find(([pattern]) => pattern.test(userAgent))?.[1]

  return platform === undefined ? browser : `${browser} on ${platform}`
}

export const applicationServerKeyOf = (publicKey: string) => {
  const base64 = publicKey.replaceAll('-', '+').replaceAll('_', '/')
  const binary = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, '='))

  return Uint8Array.from(binary, character => character.charCodeAt(0))
}

/** Finds this browser among the person's devices, as the server hashes its endpoint. */
export const endpointHashOf = async (endpoint: string) => {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(endpoint))

  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('')
}

export const thisDeviceOf = async (devices: readonly PushDevice[], subscription: PushSubscription | null) => {
  if (subscription === null) return undefined
  const hash = await endpointHashOf(subscription.endpoint)

  return devices.find(device => device.endpointHash === hash)
}

const json = (method: string, body?: PushDeviceInput | PushDeviceChange): RequestInit => ({
  method,
  credentials: 'include',
  ...(body === undefined ? undefined : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
})

export const pushApi = (apiBaseUrl: string) => ({
  settings: () => browserFetchJson<PushSettings>('pushSettings', `${apiBaseUrl}/v1/me/push`, json('GET')),
  register: (subscription: Pick<PushSubscription, 'toJSON'>, label: string, events?: readonly PushEvent[]) => {
    const { endpoint = '', keys = {} } = subscription.toJSON()

    return browserFetchJson<PushDevice>(
      'registerPushDevice',
      `${apiBaseUrl}/v1/me/push/devices`,
      json('PUT', {
        endpoint,
        keys: { p256dh: keys.p256dh ?? '', auth: keys.auth ?? '' },
        label,
        ...(events === undefined ? undefined : { events })
      })
    )
  },
  change: (id: string, change: PushDeviceChange) =>
    browserFetchJson<PushDevice>(
      'changePushDevice',
      `${apiBaseUrl}/v1/me/push/devices/${encodeURIComponent(id)}`,
      json('PATCH', change)
    ),
  remove: (id: string) =>
    browserFetchJson<{ readonly removed: boolean }>(
      'removePushDevice',
      `${apiBaseUrl}/v1/me/push/devices/${encodeURIComponent(id)}`,
      json('DELETE')
    )
})

/** The service worker that shows pushes; it is given the API so "Accept recommendation" can answer. */
export const pushWorkerUrl = (apiBaseUrl: string, baseUrl: string) =>
  webAddress(baseUrl, `/sw.js?api=${encodeURIComponent(`${apiBaseUrl}/v1`)}`)

/** When a worker that was just registered can take a subscription. */
const activated = ({ active, installing, waiting }: ServiceWorkerRegistration) =>
  new Promise<void>(done => {
    const coming = installing ?? waiting

    if (active !== null || coming === null) {
      done()

      return
    }

    coming.addEventListener('statechange', () => {
      if (coming.state === 'activated' || coming.state === 'redundant') done()
    })
  })

/**
 * Takes over from the worker of when the app was served at the root, which would open pushes at addresses the app has
 * left. Its device keeps what the person chose for it.
 */
export const replaceRootWorker = async (worker: ServiceWorkerRegistration, api: ReturnType<typeof pushApi>) => {
  const registrations = await navigator.serviceWorker.getRegistrations()

  const former = registrations.find(({ active }) => {
    const script = active === null ? undefined : new URL(active.scriptURL)

    return script?.pathname === '/sw.js' && script.searchParams.has('api')
  })

  if (former === undefined || former.scope === worker.scope) return
  await activated(worker)

  const subscription = await former.pushManager.getSubscription()
  const device = subscription === null ? undefined : await thisDeviceOf((await api.settings()).devices, subscription)

  if (subscription !== null && device !== undefined) {
    const moved = await worker.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: subscription.options.applicationServerKey
    })

    const registered = await api.register(moved, device.label, device.events)

    if (!device.enabled) await api.change(registered.id, { enabled: false })

    await api.remove(device.id)
  }

  await former.unregister()
}

/** Stops this browser's pushes, so a person who signs out is not pushed here; the server drops the device then. */
export const unsubscribeThisBrowser = async () => {
  const registration = await navigator.serviceWorker?.getRegistration()
  const subscription = await registration?.pushManager.getSubscription()

  await subscription?.unsubscribe()
}
