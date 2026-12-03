import { describe, expect, it } from '@effect/vitest'
import { freeTextComparisons, graphOf } from './index'

const header = `import { ask, defineLoop } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import { pipe } from 'effect'

const reason = 'r'
`

const loopWith = (body: string, before = '') => `${header}${before}
export const run = () =>
  Effect.gen(function* () {
${body}
  })
`

const found = (sources: { readonly [path: string]: string }) =>
  freeTextComparisons(graphOf(sources)).map(found => found.comparison)

const comparedIn = (body: string, before = '') => found({ 'loop.ts': loopWith(body, before) })

const question = "{ prompt: 'p', freeText: true, informationOnly: true, recommendationReason: reason }"

const asked = `const words = yield* ask('why', ${question})`

describe('freeTextComparisons', () => {
  it.each([
    ["if (words.text === 'approve') return 1", "words.text === 'approve'"],
    ["if ('lgtm' == words.text.trim().toLowerCase()) return 1", "'lgtm' == words.text.trim().toLowerCase()"],
    ['if (String(words) !== `ok`) return 1', 'String(words) !== `ok`'],
    ["switch (words.text) { case 'yes': return 1 }", "switch (words.text) { case 'yes': return 1 }"],
    ["if (words.text.startsWith('Approve')) return 1", "words.text.startsWith('Approve')"],
    ["if (words.text['startsWith']('Approve')) return 1", "words.text['startsWith']('Approve')"],
    ['if (/approve/i.test(words.text)) return 1', '/approve/i.test(words.text)'],
    ["if (['yes', 'ok'].includes(words.text)) return 1", "['yes', 'ok'].includes(words.text)"],
    ["const said = words.text.trim()\n    if (said === 'yes') return 1", "said === 'yes'"],
    ["const { text } = words\n    if (text === 'yes') return 1", "text === 'yes'"],
    ["let said = ''\n    said = words.text\n    if (said === 'yes') return 1", "said === 'yes'"],
    ["const approval = 'approve'\n    if (words.text === approval) return 1", 'words.text === approval'],
    ["const fixed = new Set(['yes'])\n    if (fixed.has(words.text)) return 1", 'fixed.has(words.text)'],
    ['const pattern = /yes/u\n    if (pattern.test(words.text)) return 1', 'pattern.test(words.text)'],
    ['if (words.text) return 1', 'words.text'],
    ['const table = { yes: 1 }\n    return table[words.text]', 'table[words.text]'],
    ["const held = { said: words.text }\n    if (held.said === 'yes') return 1", "held.said === 'yes'"]
  ])('finds a free-text answer branched on: %s', (code, comparison) => {
    expect(comparedIn(`${asked}\n    ${code}`)).toEqual([comparison])
  })

  it.each([
    [
      'a Question held in a name',
      `const q = ${question}\n    const words = yield* ask('why', q)\n    if (words.text === 'yes') return 1`
    ],
    [
      'a Question spread from another',
      `const q = ${question}\n    const words = yield* ask('why', { ...q })\n    if (words.text === 'yes') return 1`
    ],
    ['an Effect.map callback', `return yield* Effect.map(ask('why', ${question}), answer => answer.text === 'yes')`],
    [
      'a pipe method',
      `return yield* ask('why', ${question}).pipe(Effect.map(answer => answer.text), Effect.map(text => text === 'yes'))`
    ],
    ['a pipe function', `return yield* pipe(ask('why', ${question}), Effect.map(answer => answer.text === 'yes'))`],
    ['an array callback', `${asked}\n    return words.text.split(' ').some(word => word === 'yes')`]
  ])('follows the answer through %s', (_, body) => {
    expect(comparedIn(body)).toHaveLength(1)
  })

  it('follows an answer into a helper that compares it, and out of one that returns it', () => {
    const before = `
const approves = (said: { readonly text: string }) => said.text === 'yes'

function textOf(said: { readonly text: string }) {
  return said.text
}
`

    expect(comparedIn(`${asked}\n    return approves(words)`, before)).toEqual(["said.text === 'yes'"])
    expect(comparedIn(`${asked}\n    return textOf(words) === 'yes'`, before)).toEqual(["textOf(words) === 'yes'"])
  })

  it("follows an answer across the Kit's modules, and an ask the Kit re-exports", () => {
    expect(
      found({
        'sdk.ts': "export { ask } from '@kitman-sh/sdk/loop'",
        'check.ts': "export const approves = (text: string) => text === 'yes'",
        'loop.ts': `import { ask as asking } from './sdk'
import { approves } from './check'
import * as Effect from 'effect/Effect'

export const run = () =>
  Effect.gen(function* () {
    const words = yield* asking('why', { prompt: 'p', freeText: true, informationOnly: true, recommendationReason: 'r' })
    return approves(words.text)
  })
`
      })
    ).toEqual(["text === 'yes'"])
  })

  it('leaves alone words handed on, an empty answer told by blank, and options compared to their values', () => {
    expect(
      comparedIn(`${asked}
    const prompt = \`Do this: \${words.text}\`
    if (words.blank) return prompt
    if (words.text.length > 10) return prompt
    const choice = yield* ask('pick', { prompt: 'p', options: ['a', 'b'], recommended: 'a', recommendationReason: reason })
    if (choice === 'a') return words.text
    const other = 'x'
    return other === 'x'`)
    ).toEqual([])
  })

  it("leaves alone a name that only shadows a free-text answer, another object's ask, and an error handler", () => {
    expect(
      comparedIn(`${asked}
    const check = (words: { text: string }) => words.text === 'yes'
    const service = { ask: (_: string, __: unknown) => Effect.succeed('yes') }
    const said = yield* service.ask('why', ${question})
    const caught = yield* Effect.catch(ask('why', ${question}), error => Effect.succeed(String(error) === 'boom'))
    return [check, said === 'yes', caught]`)
    ).toEqual([])
  })

  it('names where it found each comparison', () => {
    const [first] = freeTextComparisons(
      graphOf({ 'loop.ts': loopWith(`${asked}\n    if (words.text === 'approve') return 1`) })
    )

    expect(first?.at).toBe('loop.ts:10')
  })
})
