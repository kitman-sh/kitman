import { describe, expect, test } from 'vitest'
import { policyTag } from './content-security-policy'

const scripts = (html: string) => /script-src ([^;]*)/u.exec(policyTag(html))?.[1]

describe('policyTag', () => {
  test('allows each inline script that runs, once, by its hash', () => {
    const html = '<script>alert(1)</script><script data-hid="way">alert(1)</script><script type="importmap">{}</script>'

    expect(scripts(html)).toBe(
      "'self' 'sha256-bhHHL3z2vDgxUt0W3dWQOrprscmda2Y5pLsLg4GF+pI=' 'sha256-RBNvo1WzZ4oRRq0W9+hknpT7T8If536DEMBg9hyq/4o='"
    )
  })

  test('leaves out files and data', () => {
    const html =
      '<script type="module" src="/_nuxt/a.js"></script><script type="application/json">{}</script><script type="application/ld+json">{}</script>'

    expect(scripts(html)).toBe("'self'")
  })
})
