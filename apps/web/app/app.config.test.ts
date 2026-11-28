import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'

const source = readFileSync(new URL('./app.config.ts', import.meta.url), 'utf8')

describe('dashboard panel layout', () => {
  test('constrains panels to the shell so their bodies remain scrollable below global navigation', () => {
    expect(source).toMatch(/dashboardPanel:[\s\S]*?root:\s*'[^']*\bmin-h-0\b[^']*\bh-full\b[^']*'/)
  })

  test('sets the canonical compact geometry on the shared Nuxt UI controls', () => {
    for (const component of ['button', 'input', 'badge', 'table', 'slideover', 'drawer', 'alert']) {
      expect(source).toMatch(new RegExp(`\\b${component}:`))
    }

    expect(source).toMatch(/rounded-lg/)
    expect(source).toMatch(/rounded-xl/)
  })

  test('binds semantic colors and shared shell defaults through Nuxt UI', () => {
    for (const color of ["primary: 'cobalt'", "secondary: 'aqua'", "neutral: 'graphite'"]) {
      expect(source).toContain(color)
    }

    for (const component of ['dashboardNavbar', 'dashboardSidebarToggle']) {
      expect(source).toMatch(new RegExp(`\\b${component}:`))
    }
  })
})
