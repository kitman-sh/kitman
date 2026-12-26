import { existsSync, readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'

const designSystem = readFileSync(new URL('../../DESIGN.md', import.meta.url), 'utf8')

const nuxtConfig = readFileSync(new URL('../../nuxt.config.ts', import.meta.url), 'utf8')

const foundationStyles = readFileSync(new URL('../../app/assets/css/main.css', import.meta.url), 'utf8')

const routeStyleFiles = [
  'decisions.css',
  'inbox.css',
  'knowledge.css',
  'marketplace.css',
  'records.css',
  'resources.css',
  'runs.css'
] as const

const pageFiles = [
  'inbox/index.vue',
  'index.vue',
  'knowledge/docs/[...path].vue',
  'knowledge/docs/index.vue',
  'knowledge/index.vue',
  'login.vue',
  'loops/-/agents/[agentId].vue',
  'marketplace/index.vue',
  'runners.vue',
  'settings/[[section]].vue'
] as const

const productPageSources = pageFiles.map(pageFile =>
  readFileSync(new URL(`../../app/pages/${pageFile}`, import.meta.url), 'utf8')
)

const productComponentSources = ['GlobalSearchDialog.vue', 'settings/AuditLog.vue'].map(componentFile =>
  readFileSync(new URL(`../../app/components/${componentFile}`, import.meta.url), 'utf8')
)

const migratedPageSources = pageFiles.flatMap(pageFile =>
  /^(?:decisions|inbox|knowledge|loops|marketplace)\/|^runners\.vue$/.test(pageFile)
    ? [readFileSync(new URL(`../../app/pages/${pageFile}`, import.meta.url), 'utf8')]
    : []
)

describe('production design contract', () => {
  test('takes its look from the brand, whose specification it links', () => {
    expect(designSystem).toContain('[brand specification](../../brand-spec.md)')
    expect(existsSync(new URL('../../../../brand-spec.md', import.meta.url))).toBe(true)
    expect(nuxtConfig).toContain('@kitman/brand/colors.css')
    expect(nuxtConfig).toContain('@kitman/brand/dog.css')
  })

  test('says what the tokens are, in both modes', () => {
    const documented = [...designSystem.matchAll(/^\| .*?`([a-z-]+)` +\| `(oklch\([^`]+)` +\| `(oklch\([^`]+)`/gm)]

    expect(documented.length).toBeGreaterThan(20)

    const [day = '', night = ''] = foundationStyles.split('\n.dark {')

    for (const [, token, light, dark] of documented) {
      expect(day).toContain(`--kitman-${token}: ${light};`)
      expect(night).toContain(`--kitman-${token}: ${dark};`)
    }
  })

  test('has retired the look before it', () => {
    for (const source of [designSystem, foundationStyles]) {
      expect(source).not.toMatch(/cobalt|aqua|graphite|Signal K/i)
    }
  })

  test('defines the canonical product and accessibility rules', () => {
    expect(designSystem).toContain('The Inbox is the default route')
    expect(designSystem).toContain('Members')
    expect(designSystem).toContain('Run')
    expect(designSystem).toContain('Marketplace')
    expect(designSystem).toContain('WCAG 2.2 AA')
  })

  test('does not retain superseded design guidance', () => {
    for (const literal of [
      'Relay',
      `Today${'Projection'}`,
      'Automations',
      `Agent${'Definition'}`,
      'compatibility route',
      'output/imagegen'
    ]) {
      expect(designSystem).not.toContain(literal)
    }
  })

  test('keeps every product page on the canonical flat-surface primitives', () => {
    for (const source of productPageSources) {
      expect(source).not.toMatch(/<UCard\b/)
      expect(source).not.toMatch(/<U(?:Slideover|Drawer)\b/)
      expect(source).not.toMatch(/\sstyle=/)
      expect(source).not.toMatch(
        /(?:bg|border|text)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3}/
      )
      expect(source).not.toMatch(/grid-cols-[6-9]/)
    }
  })

  test('keeps product labels in sentence case', () => {
    for (const source of [...productPageSources, ...productComponentSources]) {
      expect(source).not.toMatch(/\buppercase\b/)
      expect(source).not.toMatch(/text-transform:\s*uppercase/)
    }
  })

  test('keeps route-family styling out of the foundation stylesheet', () => {
    expect(foundationStyles).not.toMatch(
      /\.kitman-(?:audit|decision|docs|inbox|knowledge|marketplace|my-teams|record|resource)[-_{.:]/
    )

    for (const styleFile of routeStyleFiles) {
      expect(existsSync(new URL(`../../app/assets/css/routes/${styleFile}`, import.meta.url))).toBe(true)
      expect(nuxtConfig).toContain(`~/assets/css/routes/${styleFile}`)
    }
  })

  test('does not reintroduce legacy dashboard headers on migrated route families', () => {
    for (const source of migratedPageSources) {
      expect(source).not.toMatch(/<UDashboard(?:Navbar|Toolbar)\b/)
    }
  })

  test('keeps the route styles token-driven without a second utility or component system', () => {
    for (const styleFile of routeStyleFiles) {
      const source = readFileSync(new URL(`../../app/assets/css/routes/${styleFile}`, import.meta.url), 'utf8')
      expect(source).not.toMatch(/@import\s+['"](?:tailwindcss|@nuxt\/ui)/)
      expect(source).not.toContain('@theme')
      expect(source).not.toMatch(/#[\da-f]{3,8}\b/i)
      expect(source).not.toMatch(/text-transform:\s*uppercase/)
    }

    expect(foundationStyles).not.toMatch(/text-transform:\s*uppercase/)
  })
})
