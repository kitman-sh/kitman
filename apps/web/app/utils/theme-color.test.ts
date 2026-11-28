import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { themeColorForMode } from './theme-color'

describe('browser theme color', () => {
  let themeToken = ''

  const browserWindow = {
    matchMedia: vi.fn<(query: string) => Pick<MediaQueryList, 'matches'>>(() => ({ matches: false }))
  }

  const documentElement = {
    style: {
      getPropertyValue: () => themeToken,
      setProperty: (_name: string, value: string) => {
        themeToken = value
      },
      removeProperty: () => {
        themeToken = ''
      }
    }
  }

  beforeEach(() => {
    themeToken = ''
    vi.stubGlobal('window', browserWindow)
    vi.stubGlobal('document', { documentElement })
    vi.stubGlobal('getComputedStyle', () => ({
      getPropertyValue: () => themeToken
    }))
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  test('uses a CSS token when it is present', () => {
    const originalToken = document.documentElement.style.getPropertyValue('--kitman-theme-color')
    document.documentElement.style.setProperty('--kitman-theme-color', '#0f0f0f')

    try {
      expect(themeColorForMode('light')).toBe('#0f0f0f')
    } finally {
      if (originalToken.length > 0) document.documentElement.style.setProperty('--kitman-theme-color', originalToken)
      else document.documentElement.style.removeProperty('--kitman-theme-color')
    }
  })

  test('falls back when CSS token is not a valid hex color', () => {
    const originalToken = document.documentElement.style.getPropertyValue('--kitman-theme-color')
    document.documentElement.style.setProperty('--kitman-theme-color', 'var(--kitman-canvas)')

    try {
      expect(themeColorForMode('light')).toBe('#f7fafb')
    } finally {
      if (originalToken.length > 0) document.documentElement.style.setProperty('--kitman-theme-color', originalToken)
      else document.documentElement.style.removeProperty('--kitman-theme-color')
    }
  })

  test('returns concrete browser-valid colors for both application modes', () => {
    expect(themeColorForMode('light')).toMatch(/^#[0-9a-f]{6}$/i)
    expect(themeColorForMode('dark')).toMatch(/^#[0-9a-f]{6}$/i)
    expect(themeColorForMode('light')).not.toBe(themeColorForMode('dark'))
  })

  test('infers system mode from media query', () => {
    const matchMediaSpy = vi.spyOn(window, 'matchMedia').mockReturnValue({
      matches: true,
      media: '(prefers-color-scheme: dark)',
      onchange: null,
      addListener: vi.fn<MediaQueryList['addListener']>(),
      removeListener: vi.fn<MediaQueryList['removeListener']>(),
      addEventListener: vi.fn<MediaQueryList['addEventListener']>(),
      removeEventListener: vi.fn<MediaQueryList['removeEventListener']>(),
      dispatchEvent: vi.fn<MediaQueryList['dispatchEvent']>()
    } satisfies MediaQueryList)

    try {
      expect(themeColorForMode('system')).toBe('#151827')
    } finally {
      matchMediaSpy.mockRestore()
    }
  })
})
