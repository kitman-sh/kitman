import * as RuntimeType from '@kitman/core/runtime-type'

const fallbackThemeColors = {
  light: '#f7fafb',
  dark: '#151827'
} as const

type ThemeMode = 'light' | 'dark'

function normalizeMode(mode: string): ThemeMode {
  if (mode === 'dark') return 'dark'

  if (mode === 'system') {
    if (RuntimeType.isUndefined(window)) return 'light'

    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  }

  return 'light'
}

function themeColorFromDocument(): string {
  if (RuntimeType.isUndefined(window)) return ''
  const value = getComputedStyle(document.documentElement).getPropertyValue('--kitman-theme-color').trim()

  return isThemeColorHex(value) ? value : ''
}

function isThemeColorHex(value: string): value is `#${string}` {
  return /^#[0-9a-fA-F]{6}$/.test(value)
}

export function themeColorForMode(mode: string): string {
  const normalizedMode = normalizeMode(mode)
  const themeColor = themeColorFromDocument()

  return themeColor.length > 0 ? themeColor : fallbackThemeColors[normalizedMode]
}
