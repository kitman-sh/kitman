import { afterEach, describe, expect, test, vi } from 'vitest'
import {
  applicationServerKeyOf,
  deviceLabelOf,
  endpointHashOf,
  pushApi,
  pushSupportOf,
  pushWorkerUrl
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
    expect(pushWorkerUrl('https://api.kitman.example')).toBe('/sw.js?api=https%3A%2F%2Fapi.kitman.example%2Fv1')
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
