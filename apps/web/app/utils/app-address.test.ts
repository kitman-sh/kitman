import { describe, expect, test } from 'vitest'
import { appHref } from './app-address'

describe('appHref', () => {
  test('puts a path of the app below the path it is served at, once', () => {
    expect(appHref('/', '/runs/1?tab=files#top')).toBe('/runs/1?tab=files#top')
    expect(appHref('/app/', '/runs/1?tab=files#top')).toBe('/app/runs/1?tab=files#top')
    expect(appHref('/app/', '/app/runs/1')).toBe('/app/runs/1')
    expect(appHref('/app/', '/approvals')).toBe('/app/approvals')
  })

  test.each(['https://example.com/a', '//example.com/a', '#heading', 'mailto:someone@example.com'])(
    'leaves %s as it is',
    href => {
      expect(appHref('/', href)).toBe(href)
      expect(appHref('/app/', href)).toBe(href)
    }
  )
})
