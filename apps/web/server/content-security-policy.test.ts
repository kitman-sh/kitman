import { afterEach, describe, expect, test, vi } from 'vitest'
import { contentSecurityPolicy } from './utils/content-security-policy'

afterEach(() => vi.unstubAllGlobals())

type Html = Record<'head' | 'bodyPrepend' | 'body' | 'bodyAppend', string[]>

type RenderHook = (html: Html, context: { event: object }) => void

/** The policy the plugin sends with a page. */
const policyOf = async (html: Html) => {
  const sent = new Map<string, string>()
  const hooks: RenderHook[] = []

  vi.stubGlobal('defineNitroPlugin', <Plugin>(plugin: Plugin) => plugin)
  vi.stubGlobal(
    'setResponseHeader',
    (...[, name, value]: [event: unknown, name: string, value: string]) => void sent.set(name, value)
  )

  const { default: plugin } = await import('./plugins/content-security-policy')

  // SAFETY: the plugin only registers hooks, which is all this stand-in for the Nitro app records.
  plugin({ hooks: { hook: (_name: string, hook: RenderHook) => void hooks.push(hook) } } as never)

  for (const hook of hooks) hook(html, { event: {} })

  return sent.get('content-security-policy')
}

describe("the app's content security policy", () => {
  test("names Nuxt's inline scripts, and none that came with what the app rendered", async () => {
    const own = '<script>window.__NUXT__={}</script>'

    const page = { head: ['<title>Inbox</title>'], bodyPrepend: [], body: ['<p>Inbox</p>'], bodyAppend: [own] }

    expect(await policyOf(page)).toBe(contentSecurityPolicy(own))
    expect(await policyOf({ ...page, body: ['<script>elsewhere()</script>'] })).toBe(contentSecurityPolicy(own))
  })

  test('hashes what a browser would run inline, and leaves out data and script files', () => {
    expect(contentSecurityPolicy('<script>alert(1)</script><script type="module" src="/a.js"></script>')).toContain(
      "script-src 'self' 'sha256-bhHHL3z2vDgxUt0W3dWQOrprscmda2Y5pLsLg4GF+pI=';"
    )
    expect(contentSecurityPolicy('<script type="application/json">{}</script>')).toContain("script-src 'self';")
    expect(contentSecurityPolicy('')).not.toContain('unsafe')
  })
})

describe('the page an HTML Run File is shown in', () => {
  test('has an origin of its own however it is opened, and only Kitman can frame it', async () => {
    vi.stubGlobal('defineEventHandler', <Handler>(handler: Handler) => handler)

    const { default: handler } = await import('./routes/html-preview.get')

    // SAFETY: the handler reads nothing of its event.
    const { headers } = handler({} as never)

    expect(headers.get('content-security-policy')).toBe("sandbox allow-scripts; frame-ancestors 'self'")
    expect(headers.get('x-frame-options')).toBe('SAMEORIGIN')
  })
})
