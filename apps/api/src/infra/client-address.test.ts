import { describe, expect, test } from 'vitest'
import { clientAddress } from './client-address'

const from = (headers: HeadersInit) => new Request('https://api.kitman.example/v1/auth/sign-in/email', { headers })

describe('the address a request is from', () => {
  test('is the hop our proxy added, whatever else the client sent', () => {
    const request = from({ 'cf-connecting-ip': '198.51.100.42', 'x-forwarded-for': '203.0.113.9, 192.0.2.7' })

    expect(clientAddress()(request, null)).toBe('192.0.2.7')
  })

  test('is in the header the proxy is known to set, when it is there', () => {
    const cloudflare = clientAddress('cf-connecting-ip')

    expect(cloudflare(from({ 'cf-connecting-ip': '198.51.100.42', 'x-forwarded-for': '192.0.2.7' }), null)).toBe(
      '198.51.100.42'
    )
    expect(cloudflare(from({ 'x-forwarded-for': '192.0.2.7' }), null)).toBe('192.0.2.7')
  })

  test("is the connection's own without a proxy", () => {
    expect(clientAddress()(from({}), { requestIP: () => ({ address: '192.0.2.1' }) })).toBe('192.0.2.1')
    expect(clientAddress()(from({}), null)).toBe('unknown')
  })
})
