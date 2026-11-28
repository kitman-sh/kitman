// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'

// happy-dom's getComputedStyle neither expands border-block or padding-block nor resolves var(), so this cascades the stylesheets itself.
const stylesheet = ['main.css', 'routes/resources.css']
  .map(file => readFileSync(`${import.meta.dirname}/${file}`, 'utf8'))
  .join('\n')
  .replace(/\/\*[\s\S]*?\*\//g, '')

type Rule = { selector: string; declarations: string; order: number }

function parseRules(source: string, width: number, rules: Rule[] = []) {
  let index = 0

  while (index < source.length) {
    const open = source.indexOf('{', index)

    if (open < 0) break

    const prelude = source
      .slice(index, open)
      .replace(/^[\s\S]*;/, '')
      .trim()

    let depth = 1
    let close = open + 1

    for (; close < source.length && depth > 0; close += 1) {
      if (source[close] === '{') depth += 1

      if (source[close] === '}') depth -= 1
    }

    const body = source.slice(open + 1, close - 1)

    if (prelude.startsWith('@media')) {
      if (mediaMatches(prelude.slice('@media'.length), width)) parseRules(body, width, rules)
    } else if (!prelude.startsWith('@')) {
      rules.push({ selector: prelude, declarations: body, order: rules.length })
    }

    index = close
  }

  return rules
}

function toPx(value: string) {
  const amount = Number.parseFloat(value)

  return value.trim().endsWith('rem') || value.trim().endsWith('em') ? amount * 16 : amount
}

function mediaMatches(query: string, width: number) {
  return query.split(',').some(alternative =>
    [...alternative.matchAll(/\(([^)]*)\)/g)].every(([, feature = '']) => {
      const [name = '', value = ''] = feature.split(':').map(part => part.trim())

      if (name === 'min-width') return width >= toPx(value)

      if (name === 'max-width') return width <= toPx(value)

      return false
    })
  )
}

function specificity(selector: string) {
  const ids = selector.match(/#[\w-]+/g)?.length ?? 0
  const classes = selector.match(/\.[\w-]+|\[[^\]]*\]|:(?!:)[\w-]+/g)?.length ?? 0

  const elements =
    selector.replace(/\.[\w-]+|#[\w-]+|\[[^\]]*\]|:+[\w-]+(\([^)]*\))?/g, ' ').match(/[a-z][\w-]*/gi)?.length ?? 0

  return ids * 10_000 + classes * 100 + elements
}

const edges = ['top', 'right', 'bottom', 'left'] as const

function boxSides(value: string) {
  const parts = value.trim().split(/\s+/)
  const [top = '0', right = top, bottom = top, left = right] = parts

  return { top, right, bottom, left }
}

function borderWidth(value: string) {
  const width = value.split(/\s+/).find(part => /^\d|^thin|^medium|^thick/.test(part))

  if (/\bnone\b|\bhidden\b/.test(value) || value.trim() === '0') return '0'

  return width ?? '3px'
}

function longhands(property: string, value: string): Array<[string, string]> {
  const box = (prefix: string, suffix = '') => {
    const sides = boxSides(value)

    return edges.map((edge): [string, string] => [`${prefix}-${edge}${suffix}`, sides[edge]])
  }

  const block = (prefix: string, suffix = ''): Array<[string, string]> => {
    const [start = '0', end = start] = value.trim().split(/\s+/)

    return [
      [`${prefix}-top${suffix}`, start],
      [`${prefix}-bottom${suffix}`, end]
    ]
  }

  switch (property) {
    case 'padding':
    case 'margin':
      return box(property)
    case 'padding-block':
    case 'margin-block':
      return block(property.replace('-block', ''))
    case 'border':
      return edges.map(edge => [`border-${edge}-width`, borderWidth(value)])
    case 'border-block':
      return [
        ['border-top-width', borderWidth(value)],
        ['border-bottom-width', borderWidth(value)]
      ]
    case 'border-width':
      return box('border', '-width')
    case 'border-block-width':
      return block('border', '-width')
    case 'border-block-end':
      return [['border-bottom-width', borderWidth(value)]]
    case 'border-block-end-width':
      return [['border-bottom-width', value]]
    default:
      if (/^border-(top|right|bottom|left)$/.test(property)) return [[`${property}-width`, borderWidth(value)]]

      return [[property, value]]
  }
}

// happy-dom matches `:has(> :last-child > .x)` on every element, so a closing `:has()` is resolved through querySelector.
function matchesHas(element: Element, selector: string) {
  const has = /^(.*):has\((.*)\)$/.exec(selector)

  if (!has) return element.matches(selector)
  const [, base = '', relative = ''] = has

  return (base === '' || element.matches(base)) && element.querySelector(`:scope ${relative}`) !== null
}

function safelyMatches(element: Element, selector: string) {
  try {
    return matchesHas(element, selector)
  } catch {
    return false
  }
}

function cascade(element: Element, rules: Rule[]) {
  const winners = new Map<string, { weight: [number, number, number]; value: string }>()

  for (const rule of rules) {
    for (const selector of rule.selector.split(',').map(part => part.trim())) {
      if (!safelyMatches(element, selector)) continue

      for (const declaration of rule.declarations.split(';')) {
        const colon = declaration.indexOf(':')

        if (colon < 0) continue
        const property = declaration.slice(0, colon).trim()
        const raw = declaration.slice(colon + 1).trim()
        const important = raw.endsWith('!important') ? 1 : 0
        const value = raw.replace(/\s*!important$/, '')
        const weight: [number, number, number] = [important, specificity(selector), rule.order]

        for (const [longhand, longhandValue] of longhands(property, value)) {
          const current = winners.get(longhand)

          const wins =
            !current ||
            weight[0] > current.weight[0] ||
            (weight[0] === current.weight[0] &&
              (weight[1] > current.weight[1] || (weight[1] === current.weight[1] && weight[2] >= current.weight[2])))

          if (wins) winners.set(longhand, { weight, value: longhandValue })
        }
      }
    }
  }

  return (property: string) => toPx(winners.get(property)?.value ?? '0') || 0
}

const viewports = [
  { label: 'desktop', width: 1440 },
  { label: 'phone', width: 390 }
]

const rows =
  '<dl class="kitman-settings-rows kitman-settings-rows-detail"><div><dt>Workspace</dt><dd>Acme</dd></div><div><dt>Your access</dt><dd>Admin</dd></div></dl>'

const list = '<ul class="kitman-settings-list"><li><strong>One</strong></li><li><strong>Two</strong></li></ul>'

const empty = '<div class="kitman-settings-empty"><strong>Nothing here</strong></div>'

const ledger = '<ol class="kitman-resource-ledger"><li class="kitman-resource-row">Team</li></ol>'

const direct = ':scope > :last-child'

const wrapped = ':scope > :last-child > :last-child'

// Endings whose closing line these stylesheets draw, with the element that draws it.
const styledEndings = {
  rows: { markup: rows, closing: direct },
  list: { markup: list, closing: direct },
  empty: { markup: empty, closing: direct },
  'wrapped rows': { markup: `<div>${rows}</div>`, closing: wrapped },
  'wrapped list': { markup: `<div>${list}</div>`, closing: wrapped },
  'wrapped empty': { markup: `<div>${empty}</div>`, closing: wrapped },
  'resource ledger': { markup: ledger, closing: direct },
  'wrapped resource ledger': { markup: `<div>${ledger}</div>`, closing: wrapped },
  'storage cards': {
    markup:
      '<div class="kitman-storage"><section class="kitman-storage-card"><h3>Usage</h3></section><section class="kitman-storage-card"><h3>Limits</h3></section></div>',
    closing: wrapped
  }
} satisfies Record<string, { markup: string; closing: string }>

// Endings whose closing line is Nuxt UI's outline ring, outside these stylesheets.
const componentEndings = {
  'connections empty state':
    '<div data-slot="root" class="kitman-settings-empty-state ring ring-default"><p>No connections yet</p></div>'
} satisfies Record<string, string>

function sections(markup: string) {
  document.body.innerHTML = `<main class="kitman-settings-content"><section class="kitman-settings-section"><div class="kitman-settings-section-heading"><div><h2>Heading</h2></div></div>${markup}</section><section class="kitman-settings-section"><div class="kitman-settings-section-heading"><div><h2>Next</h2></div></div>${markup}</section></main>`

  return [...document.querySelectorAll('main > section')]
}

function sectionEnding(section: Element, rules: Rule[]) {
  const sectionStyle = cascade(section, rules)

  return { divider: sectionStyle('border-bottom-width'), emptySpace: sectionStyle('padding-bottom') }
}

const noDividerOrEmptySpace = { divider: 0, emptySpace: 0 }

describe('settings section ending', () => {
  for (const viewport of viewports) {
    const rules = parseRules(stylesheet, viewport.width)

    for (const [name, ending] of Object.entries(styledEndings)) {
      test(`a section ending in ${name} closes with one divider and no empty row (${viewport.label})`, () => {
        for (const section of sections(ending.markup)) {
          const closing = section.querySelector(ending.closing)

          if (!closing) throw new Error('the section has no closing element')
          const closingStyle = cascade(closing, rules)

          expect(sectionEnding(section, rules), 'the section draws a second divider or an empty row').toEqual(
            noDividerOrEmptySpace
          )
          expect(closingStyle('border-bottom-width'), 'the closing element draws the divider').toBeGreaterThan(0)
          expect(closingStyle('margin-bottom'), 'empty space below the closing divider').toBe(0)
        }
      })
    }

    for (const [name, markup] of Object.entries(componentEndings)) {
      test(`a section ending in ${name} closes with one divider and no empty row (${viewport.label})`, () => {
        for (const section of sections(markup))
          expect(sectionEnding(section, rules), 'the section draws a second divider or an empty row').toEqual(
            noDividerOrEmptySpace
          )
      })
    }
  }
})
