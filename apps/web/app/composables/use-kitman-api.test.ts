import { describe, expect, test } from 'vitest'
import { resolveKitmanBrowserApiBaseUrl } from './use-kitman-api'

describe('resolveKitmanBrowserApiBaseUrl', () => {
  test('uses the active 127.0.0.1 browser origin for a localhost same-origin proxy', () => {
    expect(resolveKitmanBrowserApiBaseUrl('http://localhost:3011', 'http://127.0.0.1:3011')).toBe(
      'http://127.0.0.1:3011'
    )
  })

  test('uses the active localhost browser origin for a 127.0.0.1 same-origin proxy', () => {
    expect(resolveKitmanBrowserApiBaseUrl('http://127.0.0.1:3011', 'http://localhost:3011')).toBe(
      'http://localhost:3011'
    )
  })

  test('keeps direct API origins when the port differs from the web origin', () => {
    expect(resolveKitmanBrowserApiBaseUrl('http://localhost:3002', 'http://127.0.0.1:3011')).toBe(
      'http://localhost:3002'
    )
  })

  test('keeps non-loopback configured origins unchanged', () => {
    expect(resolveKitmanBrowserApiBaseUrl('https://api.kitman.test', 'https://app.kitman.test')).toBe(
      'https://api.kitman.test'
    )
  })
})
