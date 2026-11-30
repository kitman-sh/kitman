import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'

const runsStylesheet = readFileSync(new URL('./routes/runs.css', import.meta.url), 'utf8').replaceAll(
  /\/\*[\s\S]*?\*\//g,
  ''
)

/** Drops each `@media (max-width: …)` block, so only rules that reach a desktop window are read. */
function withoutNarrowMediaBlocks(css: string) {
  const start = css.search(/@media \(max-width:/)

  if (start === -1) return css
  let depth = 0
  let end = css.indexOf('{', start)

  for (; end < css.length; end++) {
    if (css[end] === '{') depth++

    if (css[end] === '}' && --depth === 0) break
  }

  return withoutNarrowMediaBlocks(css.slice(0, start) + css.slice(end + 1))
}

const desktopStylesheet = withoutNarrowMediaBlocks(runsStylesheet)

/** Desktop overrides inside media and container queries count too. */
function declarationsAnywhere(selector: string) {
  return [...desktopStylesheet.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .flatMap(([, prelude = '', body = '']) => (prelude.split(',').some(part => part.trim() === selector) ? [body] : []))
    .join(';')
}

describe('Run detail Steps layout', () => {
  test('lays every Step out without a hidden horizontal scroll, as a vertical list or a wrapping graph', () => {
    const lane = declarationsAnywhere('.kitman-run-graph-lane')
    const graph = declarationsAnywhere('.kitman-run-graph')

    expect(graph).not.toBe('')
    expect(lane).not.toMatch(/overflow(-x)?:\s*(auto|scroll|hidden)/)
    expect(graph).not.toMatch(/width:\s*max-content|flex-wrap:\s*nowrap|overflow(-x)?:\s*(auto|scroll|hidden)/)
    expect(graph).toMatch(/flex-wrap:\s*wrap/)
  })

  test('lets a column and its Step cards shrink to a pane narrower than a card', () => {
    expect(declarationsAnywhere('.kitman-run-column')).toMatch(/grid-template-columns:\s*minmax\(0, 1fr\)/)
    expect(declarationsAnywhere('.kitman-run-column')).toMatch(/min-width:\s*min\(11\.25rem, 100%\)/)
    expect(declarationsAnywhere('.kitman-run-node')).toMatch(/grid-template-columns:\s*minmax\(0, 1fr\)/)
    expect(declarationsAnywhere('.kitman-run-node-button')).toMatch(/max-width:\s*100%/)
    expect(declarationsAnywhere('.kitman-run-node-expandable .kitman-run-node-button')).not.toMatch(/max-width/)
    expect(declarationsAnywhere('.kitman-run-node-action')).not.toMatch(/right:\s*-/)
  })

  test('places a Step id in a grid column only inside a Step card', () => {
    expect(declarationsAnywhere('.kitman-step-id')).not.toMatch(/grid-column/)
  })

  test('opens a Step beside the Run only when the Run detail itself is wide enough, and shows ids whole', () => {
    expect(runsStylesheet).toMatch(/@container kitman-run \(width >= 44rem\)\s*\{\s*\.kitman-run-layout-stepped\s*\{/)
    expect(runsStylesheet).toMatch(
      /@container kitman-run \(width < 44rem\)\s*\{\s*\.kitman-run-layout-stepped > \.kitman-run-page\s*\{\s*display:\s*none/
    )
    expect(declarationsAnywhere('.kitman-run-node-id')).not.toMatch(/white-space:\s*nowrap|text-overflow/)
  })
})
