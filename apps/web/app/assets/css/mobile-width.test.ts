import { readdirSync, readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8').replaceAll(/\/\*[\s\S]*?\*\//g, '')

const stylesheets = [
  read('./main.css'),
  ...readdirSync(new URL('./routes/', import.meta.url)).map(name => read(`./routes/${name}`))
]

const runsStylesheet = read('./routes/runs.css')

/** The declarations of every innermost rule, at any width, with a selector that ends in `target`. */
const declarationsFor = (sources: readonly string[], target: string) =>
  sources.flatMap(source =>
    [...source.matchAll(/([^{}]+)\{([^{}]*)\}/g)].flatMap(([, prelude = '', body = '']) =>
      prelude.split(',').some(selector => selector.trim().endsWith(target)) ? [body] : []
    )
  )

describe('a team Task row at a phone width', () => {
  test('lets its title wrap past one line, onto at least two', () => {
    const title = declarationsFor(stylesheets, '.kitman-task-title')
    const wraps = title.filter(body => /white-space:\s*(normal|pre-wrap|pre-line|break-spaces)/.test(body))

    expect(title).not.toEqual([])
    expect(wraps).not.toEqual([])

    const clamps = wraps.flatMap(body => [...body.matchAll(/line-clamp:\s*(\d+)/g)].map(([, lines]) => Number(lines)))

    expect(clamps.filter(lines => lines < 2)).toEqual([])
  })

  test('keeps the Task key shown', () => {
    for (const body of declarationsFor(stylesheets, '.kitman-task-key')) expect(body).not.toMatch(/display:\s*none/)
  })
})

describe('a Runs card', () => {
  test('keeps the Task key inline on the title line, not in a column of its own', () => {
    const key = declarationsFor([runsStylesheet], '.kitman-runs-key')
    const link = declarationsFor([runsStylesheet], '.kitman-runs-title a')

    expect(key).not.toEqual([])

    for (const body of key)
      expect(body).not.toMatch(/display:\s*(block|flex|grid|table)|float:|position:\s*absolute|width:/)

    for (const body of link) expect(body).not.toMatch(/display:\s*(flex|grid|table)/)
  })
})
