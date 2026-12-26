import { readdirSync, readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'

const stylesheet = readFileSync(new URL('./main.css', import.meta.url), 'utf8')

const routeStylesheets = readdirSync(new URL('./routes/', import.meta.url)).map(name =>
  readFileSync(new URL(`./routes/${name}`, import.meta.url), 'utf8')
)

/** Each innermost rule as its selectors and declarations. */
function rules(source: string) {
  return [...source.replaceAll(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(
    ([, prelude = '', body = '']) => ({
      selectors: prelude.split(',').map(selector => selector.trim()),
      body
    })
  )
}

function ruleBlock(source: string, prelude: string) {
  const start = source.indexOf(prelude)

  if (start < 0) return ''
  const openingBrace = source.indexOf('{', start + prelude.length)
  let depth = 1

  for (let index = openingBrace + 1; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1

    if (source[index] === '}') depth -= 1

    if (depth === 0) return source.slice(openingBrace + 1, index)
  }

  return ''
}

describe('reduced-motion policy', () => {
  test('stops the motion tokens, and the live pulse without a global override', () => {
    const reducedMotion = ruleBlock(stylesheet, '@media (prefers-reduced-motion: reduce)')

    expect(reducedMotion).not.toMatch(/\*\s*,\s*\*::before\s*,\s*\*::after/)
    expect(reducedMotion).toMatch(/--kitman-duration-fast:\s*0ms/)
    expect(reducedMotion).toMatch(/--kitman-duration-pane:\s*0ms/)
    expect(reducedMotion).toMatch(/\.kitman-live-pulse,\s*\.animate-spin,\s*\.animate-pulse\s*\{\s*animation:\s*none/)
  })
})

describe('design token contract', () => {
  test('defines the approved semantic palette, type stack, geometry, and dark mode', () => {
    for (const token of [
      '--kitman-canvas',
      '--kitman-surface',
      '--kitman-elevated',
      '--kitman-muted',
      '--kitman-ink',
      '--kitman-ink-muted',
      '--kitman-border',
      '--kitman-side',
      '--kitman-card',
      '--kitman-link',
      '--kitman-live',
      '--kitman-attention'
    ]) {
      expect(stylesheet).toContain(token)
    }

    expect(stylesheet).toContain("--font-sans: 'Public Sans', ui-sans-serif, system-ui")
    expect(stylesheet).toContain("--font-display: 'Gabarito', 'Public Sans'")
    expect(stylesheet).toContain('--ui-radius: 0.375rem')
    expect(stylesheet).toContain('outline: 3px solid')
    expect(stylesheet).toContain('.dark {')
  })

  test('does not retain superseded product-design language in executable theme guidance', () => {
    for (const literal of ['Relay', `Today${'Projection'}`, 'Automations', `Agent${'Definition'}`]) {
      expect(stylesheet).not.toContain(literal)
    }
  })
})

describe('coarse-pointer interaction targets', () => {
  test('covers public authentication and native disclosure controls', () => {
    expect(stylesheet).toContain(':is(.kitman-app-shell, .kitman-auth-shell)')
    expect(stylesheet).toMatch(/:where\([^)]*summary[^)]*\)/)
  })

  test('gives inline links a measurable touch-target height', () => {
    const coarsePointerRules = ruleBlock(stylesheet, '@media (pointer: coarse), (max-width: 37.499rem)')

    expect(coarsePointerRules).toMatch(/:where\(a\)\s*\{[^}]*display:\s*inline-flex/s)
    expect(coarsePointerRules).toMatch(/:where\(a\)\s*\{[^}]*align-items:\s*center/s)
  })
})

describe('sidebar widths', () => {
  test('is 236px wide from 1024px, 56px of icons from 600px, and a tab bar under 600px', () => {
    const collapsed = ruleBlock(stylesheet, '@media (min-width: 37.5rem) and (max-width: 63.999rem)')
    const phone = ruleBlock(stylesheet, '@media (max-width: 37.499rem)')

    expect(ruleBlock(stylesheet, '.kitman-sidebar')).toContain('inline-size: 14.75rem')
    expect(collapsed).toMatch(/\.kitman-sidebar\s*\{[^}]*inline-size:\s*3\.5rem/s)
    expect(phone).toMatch(/\.kitman-sidebar,\s*\.kitman-header-search\s*\{[^}]*display:\s*none/s)
    expect(phone).toMatch(/\.kitman-mobile-bottom-nav\s*\{[^}]*display:\s*grid/s)
    expect(stylesheet).not.toContain('.kitman-sidebar-search')
  })
})

describe('top bar', () => {
  const phone = ruleBlock(stylesheet, '@media (max-width: 37.499rem)')

  const shownAtPhoneWidth = (selector: string) =>
    rules(phone).some(rule => rule.selectors.includes(selector) && /display:\s*(?!none)[a-z-]+/.test(rule.body))

  const hiddenAbovePhoneWidth = (selector: string) =>
    rules(stylesheet.replace(phone, '')).some(
      rule => rule.selectors.includes(selector) && /display:\s*none/.test(rule.body)
    )

  test('shows the page title and its own search and create actions only below 600px', () => {
    for (const selector of ['.kitman-top-bar-title', '.kitman-top-bar-actions']) {
      expect(hiddenAbovePhoneWidth(selector)).toBe(true)
      expect(shownAtPhoneWidth(selector)).toBe(true)
    }
  })

  test('hides the wide search and New work menu below 600px, so one search control shows at each width', () => {
    expect(hiddenAbovePhoneWidth('.kitman-header-search')).toBe(false)
    expect(
      rules(phone).some(rule => rule.selectors.includes('.kitman-header-search') && /display:\s*none/.test(rule.body))
    ).toBe(true)
  })
})

describe('domain navigation styling', () => {
  test('keeps responsive toolbar and scope rules inside the mobile media query', () => {
    const mobileRules = ruleBlock(stylesheet, '@media (max-width: 47.999rem)')

    expect(mobileRules).toContain('.kitman-global-context-controls')
    expect(mobileRules).toContain('.kitman-page-toolbar')
    expect(mobileRules).toContain('.kitman-scope-select')
  })
})

describe('page shell', () => {
  const allRules = [stylesheet, ...routeStylesheets].flatMap(rules)
  const pageSelector = /^\.kitman(-[a-z]+)*-page$/

  test('leaves every page on the one sheet of paper', () => {
    expect(ruleBlock(stylesheet, '.kitman-app-shell')).toContain('background: var(--kitman-side)')
    expect(ruleBlock(stylesheet, '.kitman-paper')).toContain('background: var(--kitman-canvas)')

    const tinted = allRules.filter(
      rule => rule.selectors.some(selector => pageSelector.test(selector)) && /background/.test(rule.body)
    )

    expect(tinted.map(rule => rule.selectors.join(', '))).toEqual([])
  })

  test('gives list pages the shell width rather than a column of their own', () => {
    const narrowed = allRules
      .filter(rule => /(^|[\s;])(max-)?width:/.test(rule.body))
      .flatMap(rule => rule.selectors.filter(selector => pageSelector.test(selector)))

    expect([...new Set(narrowed)].sort()).toEqual([
      '.kitman-page',
      '.kitman-project-page',
      '.kitman-settings-page',
      '.kitman-task-page'
    ])
  })

  test('styles breadcrumbs once, in the shell', () => {
    const crumbRules = allRules.filter(rule => rule.selectors.some(selector => selector.includes('crumbs')))

    expect(crumbRules.length).toBeGreaterThan(0)
    expect(routeStylesheets.join('\n')).not.toContain('crumbs')
    expect(
      crumbRules.flatMap(rule => rule.selectors).filter(selector => !selector.startsWith('.kitman-crumbs'))
    ).toEqual([])
  })
})

describe('placeholders', () => {
  test('set placeholders in italic, so a prefilled value in upright text never reads as one', () => {
    expect(ruleBlock(stylesheet, '::placeholder')).toMatch(/font-style:\s*italic/)
  })
})

describe('Run table', () => {
  const runs = readFileSync(new URL('./routes/runs.css', import.meta.url), 'utf8')

  const mediaBlocks = [...runs.matchAll(/@media[^{]*\{/g)].map(match => ruleBlock(runs, match[0].slice(0, -1).trim()))

  test('lays out by its own width, so a Task pane beside it narrows it as a phone does', () => {
    expect(ruleBlock(runs, '.kitman-runs-frame')).toMatch(/container:\s*runs\s*\/\s*inline-size/)
    expect(ruleBlock(runs, '@container runs (max-width: 37.499rem)')).toMatch(/\.kitman-runs thead/)
    expect(mediaBlocks.filter(block => /\.kitman-runs[\s,{-]/.test(block))).toEqual([])
  })

  test('scrolls inside its own frame when even that layout is too wide', () => {
    expect(ruleBlock(runs, '.kitman-runs-frame')).toMatch(/overflow-x:\s*auto/)
  })
})
