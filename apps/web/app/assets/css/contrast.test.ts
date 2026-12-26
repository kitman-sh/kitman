import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'

const stylesheet = readFileSync(new URL('./main.css', import.meta.url), 'utf8')

type Oklch = readonly [lightness: number, chroma: number, hue: number]

function tokenSet(prelude: string) {
  const start = stylesheet.indexOf(`\n${prelude} {`)
  const block = stylesheet.slice(start, stylesheet.indexOf('}', start))
  const tokens = new Map<string, Oklch>()

  for (const [, name = '', l, c, h] of block.matchAll(/--kitman-([\w-]+):\s*oklch\(([\d.]+) ([\d.]+) ([\d.]+)\)/g)) {
    tokens.set(name, [Number(l), Number(c), Number(h)])
  }

  return tokens
}

/** WCAG relative luminance of an oklch colour, gamut-clipped to sRGB. */
function luminance([lightness, chroma, hue]: Oklch) {
  const a = chroma * Math.cos((hue * Math.PI) / 180)
  const b = chroma * Math.sin((hue * Math.PI) / 180)
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3

  const [red, green, blue] = [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s
  ].map(channel => Math.min(1, Math.max(0, channel)))

  return 0.2126 * (red ?? 0) + 0.7152 * (green ?? 0) + 0.0722 * (blue ?? 0)
}

function contrast(foreground: Oklch, background: Oklch) {
  const [x, y] = [luminance(foreground), luminance(background)]

  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05)
}

const surfaces = ['canvas', 'surface', 'card', 'side']

const statusRoles = ['live', 'attention', 'warning', 'error', 'success', 'stopped']

const textPairs = [
  ...['ink', 'ink-muted', 'ink-faint'].flatMap(ink => surfaces.map(surface => [ink, surface] as const)),
  ...[...statusRoles, 'link'].flatMap(role => surfaces.map(surface => [role, surface] as const)),
  ...statusRoles.map(role => [role, `${role}-soft`] as const),
  ['ink', 'primary-soft'] as const,
  // What a Question's coral panel holds.
  ...['ink', 'ink-muted', 'link', 'error'].map(ink => [ink, 'attention-soft'] as const),
  ['on-primary', 'primary'] as const
]

const uiPairs = ['primary', 'focus'].flatMap(role => surfaces.map(surface => [role, surface] as const))

describe.each([
  ['light', tokenSet(':root')],
  ['dark', tokenSet('.dark')]
])('%s token contrast (WCAG 2.1 AA)', (_theme, tokens) => {
  const color = (name: string): Oklch => {
    const value = tokens.get(name)

    expect(value, `--kitman-${name}`).toBeDefined()

    return value ?? [0, 0, 0]
  }

  test.each(textPairs)('text %s on %s reaches 4.5:1', (foreground, background) => {
    expect(contrast(color(foreground), color(background))).toBeGreaterThanOrEqual(4.5)
  })

  test.each(uiPairs)('%s on %s reaches 3:1', (foreground, background) => {
    expect(contrast(color(foreground), color(background))).toBeGreaterThanOrEqual(3)
  })
})

test('measures contrast the WCAG way', () => {
  expect(contrast([0, 0, 0], [1, 0, 0])).toBeCloseTo(21, 1)
  expect(contrast([1, 0, 0], [1, 0, 0])).toBe(1)
})
