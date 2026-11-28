import { describe, expect, it } from 'vitest'
import { serverApiBaseUrl } from './server-api-base-url'

const publicUrl = { kitmanApiBaseUrl: 'https://api.kitman.dev' }

describe('the API address server rendering calls', () => {
  it('prefers the in-cluster address, then the dev proxy target, then the public URL', () => {
    expect(
      serverApiBaseUrl({
        kitmanApiServerUrl: 'http://kitman-api',
        kitmanApiProxyTarget: 'http://proxy',
        public: publicUrl
      })
    ).toBe('http://kitman-api')
    expect(serverApiBaseUrl({ kitmanApiServerUrl: '', kitmanApiProxyTarget: 'http://proxy', public: publicUrl })).toBe(
      'http://proxy'
    )
    expect(serverApiBaseUrl({ kitmanApiServerUrl: '', kitmanApiProxyTarget: '', public: publicUrl })).toBe(
      'https://api.kitman.dev'
    )
  })
})
