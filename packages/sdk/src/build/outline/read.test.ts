import { describe, expect, it } from '@effect/vitest'
import { outlineLabel, outlineMermaid, outlineText, type OutlineNode } from '@kitman/core/loop-outline'
import { runOutline, type RunOutlineNode } from '@kitman/core/run-outline'
import { graphOf, readKitOutlines, readLoopOutlines, undeclaredAgent } from './index'

const config = `import { defineKit } from '@kitman-sh/sdk/loop'
import loop from './loop'

export default defineKit({ loops: [loop] })
`

/** The outline of the one Loop `loop.ts` defines, beside any other modules given. */
const outlineOf = (loop: string, others: { readonly [path: string]: string } = {}) => {
  const outline = readLoopOutlines(graphOf({ 'kitman.config.ts': config, 'loop.ts': loop, ...others })).get('loop')

  if (outline === undefined) throw new Error('the Loop has no outline')

  return outline
}

const head = `import { ask, call, defineLoop, first, phase, step, agent, verify, waitFor } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
`

const loopOf = (body: string, agents = "{ implementer: 'implementer' }") => `${head}
export default defineLoop({
  id: 'loop',
  title: 'Loop',
  input: Schema.Struct({}),
  output: Schema.Struct({}),
  agents: ${agents},
  checkout: 'none',
  capabilities: [],
  run: input =>
    Effect.gen(function* () {
${body}
    })
})
`

describe('readLoopOutlines', () => {
  it('records each Step in order with its name as written, its agent and where it is', () => {
    expect(
      outlineOf(
        loopOf(`
      for (let round = 1; ; round++) {
        yield* agent('implementer')(\`redraft:\${round}\`, { prompt: 'p', output: Schema.String })
      }`)
      )
    ).toEqual([
      {
        kind: 'repeat',
        label: 'for (let round = 1; ; round++)',
        nodes: [{ kind: 'step', step: 'agent', names: ['redraft:${round}'], agent: 'implementer', at: 'loop.ts:17' }],
        at: 'loop.ts:16'
      },
      { kind: 'end', at: 'loop.ts:19' }
    ])
  })

  it('holds a phase by its title around what it runs, with the ends of an Effect the Loop returns through it', () => {
    const outline = outlineOf(
      loopOf(`
      yield* phase('Prepare', verify('ready', {}))
      const checked = yield* phase('Check', round('gate'), { round: 1, maxRounds: 3 })

      return yield* phase(
        'Land',
        Effect.gen(function* () {
          if (checked.passed) return { status: 'landed' }
          yield* ask('late', { prompt: 'p', freeText: true, recommendationReason: 'r' })

          return { status: 'left_open' }
        })
      )`).replace(
        'export default',
        `const round = (name: string) => verify(name, {})

export default`
      )
    )

    expect(outlineText(outline)).toBe(
      [
        '- phase Prepare  (loop.ts:18)',
        '  - verify ready  (loop.ts:18)',
        '- phase Check  (loop.ts:19)',
        '  - verify gate  (loop.ts:5)',
        '- phase Land  (loop.ts:21)',
        '  - branch  (loop.ts:24)',
        '    - checked.passed:',
        '      - end landed  (loop.ts:24)',
        '  - ask late  (loop.ts:25)',
        '  - end left_open  (loop.ts:27)'
      ].join('\n')
    )
    expect(outlineMermaid('Loop', outline)).toContain('subgraph n1 ["phase Prepare"]')
  })

  it('names the end of an Effect returned through a phase by what that Effect gives', () => {
    expect(
      outlineOf(
        loopOf(`
      return yield* phase('Land', Effect.succeed({ status: 'landed' }))`)
      )
    ).toEqual([
      { kind: 'phase', title: 'Land', nodes: [], at: 'loop.ts:16' },
      { kind: 'end', statuses: ['landed'], at: 'loop.ts:16' }
    ])
  })

  it('leaves out a phase whose title the source does not write out, and keeps what it runs', () => {
    expect(
      outlineOf(
        loopOf(`
      yield* phase(input.title, verify('ready', {}))`)
      )
    ).toEqual([
      { kind: 'step', step: 'verify', names: ['ready'], at: 'loop.ts:16' },
      { kind: 'end', at: 'loop.ts:17' }
    ])
  })

  it('finds a Step named by a variable, or by a helper call in another file', () => {
    const outline = outlineOf(
      loopOf(`
      const name = input.again ? 'gate:again' : 'gate'
      yield* verify(name, {})
      yield* approved(at('approved', 2))`).replace(
        'import * as Effect',
        "import { approved, at } from './helpers'\nimport * as Effect"
      ),
      {
        'helpers.ts': `import { waitFor } from '@kitman-sh/sdk/loop'
export const at = (name: string, round: number) => (round === 1 ? name : \`\${name}:\${round}\`)
export const approved = (step: string) => waitFor(step, { event: 'change_request.approval', timeout: '1 day' })
`
      }
    )

    expect(outline.filter(node => node.kind === 'step')).toEqual([
      { kind: 'step', step: 'verify', names: ['gate:again', 'gate'], at: 'loop.ts:18' },
      { kind: 'step', step: 'waitFor', names: ['approved', 'approved:${round}'], at: 'helpers.ts:3' }
    ])
  })

  it('labels branches with their conditions, and shows repeats, many and a catchTag handler', () => {
    const outline = outlineOf(
      loopOf(`
      const answer = yield* ask('approve', { prompt: 'p', freeText: true, recommendationReason: 'r' })

      if (answer === 'Approve') yield* verify('gate', {})
      else yield* verify('other', {})

      yield* Effect.forEach(input.items, item => verify(\`check:\${item}\`, {}))
      yield* verify('flaky', {}).pipe(Effect.retry({ times: 2 }))
      yield* Effect.repeat(verify('poll', {}), { times: 3 })
      yield* waitFor('wait', { event: 'x', timeout: '1 hour' }).pipe(
        Effect.catchTag('WaitTimedOut', () => ask('late', { prompt: 'p', freeText: true, recommendationReason: 'r' }))
      )
      const late = input.late ? yield* verify('late-check', {}) : undefined`)
    )

    expect(outlineText(outline)).toBe(
      [
        '- ask approve  (loop.ts:16)',
        '- branch  (loop.ts:18)',
        "  - answer === 'Approve':",
        '    - verify gate  (loop.ts:18)',
        '  - else:',
        '    - verify other  (loop.ts:19)',
        '- many Effect.forEach(input.items)  (loop.ts:21)',
        '  - verify check:${item}  (loop.ts:21)',
        '- repeat Effect.retry({ times: 2 })  (loop.ts:22)',
        '  - verify flaky  (loop.ts:22)',
        '- repeat Effect.repeat({ times: 3 })  (loop.ts:23)',
        '  - verify poll  (loop.ts:23)',
        '- on failure  (loop.ts:25)',
        '  - tried:',
        '    - waitFor wait  (loop.ts:24)',
        '  - WaitTimedOut:',
        '    - ask late  (loop.ts:25)',
        '- branch  (loop.ts:27)',
        '  - input.late:',
        '    - verify late-check  (loop.ts:27)',
        '  - else:',
        '- end  (loop.ts:28)'
      ].join('\n')
    )
  })

  it('names ends by a literal status, through helpers, and by a typed failure tag', () => {
    const outline = outlineOf(
      loopOf(`
      if (input.stop) return done('stopped')
      if (input.broken) return yield* new Broken({ reason: 'r' })
      const status = input.fast ? 'fast' : 'slow'

      return { status, reason: 'r' }`).replace(
        'export default',
        `class Broken extends Schema.TaggedError<Broken>()('Broken', { reason: Schema.String }) {}
const done = (status: string) => ({ status, reason: 'done' })

export default`
      )
    )

    expect(
      outline
        .filter(node => node.kind === 'branch')
        .flatMap(node => (node.kind === 'branch' ? node.paths.flatMap(path => path.nodes) : []))
    ).toEqual([
      { kind: 'end', statuses: ['stopped'], at: 'loop.ts:19' },
      { kind: 'end', failure: 'Broken', at: 'loop.ts:20' }
    ])
    expect(outline.at(-1)).toEqual({ kind: 'end', statuses: ['fast', 'slow'], at: 'loop.ts:23' })
  })

  it('marks an end that can also give no status as decided at run time too', () => {
    const endOf = (returned: string) =>
      outlineOf(
        `${loopOf(`      return ${returned}`)}
const ready = () => Effect.gen(function* () { return input.y ? { status: 'a' } : { done: true } })
`
      ).at(-1)

    const some = { kind: 'end', statuses: ['a'], runtime: true, at: 'loop.ts:15' }

    expect(endOf("input.x ? { status: 'a' } : { done: true }")).toEqual(some)
    expect(endOf("input.x ? { status: 'a' } : undefined")).toEqual(some)
    expect(endOf("input.x ? { status: 'a' } : null")).toEqual(some)
    expect(endOf("input.x && { status: 'a' }")).toEqual(some)
    expect(endOf("{ status: 'b', ...(input.x ? { status: 'a' } : {}) }")).toEqual(some)
    expect(endOf("(input.x ? { status: 'a' } : undefined) ?? { status: 'b' }")).toEqual({
      kind: 'end',
      statuses: ['a', 'b'],
      at: 'loop.ts:15'
    })
    expect(endOf("input.x ? (yield* ready()) : { status: 'b' }")).toEqual({ ...some, statuses: ['a', 'b'] })
    expect(
      outlineOf(
        loopOf(`      const found = input.x ? { status: 'a' } : { done: true }

      if (!('done' in found)) return found`)
      )[0]
    ).toEqual({
      kind: 'branch',
      paths: [{ label: "!('done' in found)", nodes: [{ kind: 'end', statuses: ['a'], at: 'loop.ts:17' }] }],
      at: 'loop.ts:17'
    })
    expect(endOf('input.x ? { done: true } : undefined')).toEqual({ kind: 'end', at: 'loop.ts:15' })

    expect(endOf("yield* (input.x ? Effect.succeed({ status: 'a' }) : Effect.void)")).toEqual(some)
    expect(endOf("yield* (input.x ? Effect.succeed({ status: 'a' }) : Effect.never)")).toEqual({
      kind: 'end',
      statuses: ['a'],
      at: 'loop.ts:15'
    })
  })

  it('marks an end read through a helper that can end with no status, and no other', () => {
    const endOf = (body: string) =>
      outlineOf(
        `${loopOf('      const done = yield* helper(); return done')}
const helper = () => Effect.gen(function* () {
  ${body}
})
`
      ).find(node => node.kind === 'end' && node.at === 'loop.ts:15')

    const exact = { kind: 'end', statuses: ['a'], at: 'loop.ts:15' }
    const some = { ...exact, runtime: true }

    expect(endOf("if (input.y) return { status: 'a' }")).toEqual(some)
    expect(endOf("if (input.y) return\n  return { status: 'a' }")).toEqual(some)
    expect(endOf("while (input.y) { return { status: 'a' } }")).toEqual(some)
    expect(endOf("for (;;) { if (input.y) return { status: 'a' }\n break }")).toEqual(some)
    expect(endOf("for (;;) { switch (input.y) { case 1: break }\n return { status: 'a' } }")).toEqual(exact)
    expect(endOf("if (input.y) return { status: 'a' }\n yield* Effect.fail('no')")).toEqual(exact)
    expect(endOf("if (input.y) { return { status: 'a' } } else { throw input.y }")).toEqual(exact)
    expect(endOf("switch (input.y) { case 1: return { status: 'a' }\n case 2: return { status: 'a' } }")).toEqual(exact)
    expect(endOf("try { return { status: 'a' } } finally { input.y() }")).toEqual(exact)
  })

  it('marks an end a name with no status can reach, unless a check of the name ruled it out', () => {
    const endsOf = (body: string) =>
      outlineOf(loopOf(body))
        .flatMap(node => (node.kind === 'branch' ? node.paths.flatMap(path => path.nodes) : [node]))
        .flatMap(node => (node.kind === 'end' ? [[node.statuses, node.runtime === true]] : []))

    const exact = [
      [['a'], false],
      [['b'], false]
    ]

    const optional = "const found = input.x ? { status: 'a', result: { status: 'a' } } : undefined"

    expect(endsOf("const found = input.x ? { status: 'a' } : { done: true }\n return found")).toEqual([[['a'], true]])
    expect(endsOf(`${optional}\n return found`)).toEqual([[['a'], true]])
    expect(endsOf(`${optional}\n if (input.y) return found\n return { status: 'b' }`)).toEqual([
      [['a'], true],
      [['b'], false]
    ])
    expect(endsOf(`${optional}\n return { status: found?.status }`)).toEqual([[['a'], true]])

    for (const checked of [
      'if (found !== undefined) return { status: found.status }',
      'if (found !== undefined) return found',
      'if (found) return found.result',
      'const ok = found !== undefined\n if (ok) return found'
    ])
      expect(endsOf(`${optional}\n ${checked}\n return { status: 'b' }`)).toEqual(exact)

    expect(endsOf(`${optional}\n if (found === undefined) return { status: 'b' }\n return found`)).toEqual(
      exact.toReversed()
    )
    expect(
      endsOf(
        "const status = input.x ? 'a' : undefined\n if (status !== undefined) return { status }\n return { status: 'b' }"
      )
    ).toEqual(exact)
    expect(
      endsOf(`const find = () => { if (input.x) return { status: 'a' }\n return undefined }
        const found = find()
        if (found !== undefined) return { status: found.status }
        return { status: 'b' }`)
    ).toEqual(exact)
    expect(
      endsOf(
        "const found = input.x ? { status: 'a' } : null\n if (found !== null) return { status: found.status }\n return { status: 'b' }"
      )
    ).toEqual(exact)
    expect(endsOf(`${optional}\n return found?.result ?? { status: 'b' }`)).toEqual([[['a', 'b'], false]])
    expect(endsOf(`${optional}\n return { status: found?.status ?? 'b' }`)).toEqual([[['a', 'b'], false]])
    expect(endsOf(`${optional}\n return { status: found?.result.status ?? 'b' }`)).toEqual([[['a', 'b'], false]])
  })

  it('takes a loop that only leaves itself, or a Step told of a name, as no check of the name', () => {
    const lastOf = (body: string) =>
      outlineOf(loopOf(`      const found = input.x ? { status: 'a' } : undefined\n ${body}\n return found`)).at(-1)

    const unchecked = { kind: 'end', statuses: ['a'], runtime: true }
    const checked = { kind: 'end', statuses: ['a'] }

    expect(lastOf('if (found) for (const x of input.xs) { if (x) break }')).toMatchObject(unchecked)
    expect(lastOf('if (found) for (const x of input.xs) { if (x) continue }')).toMatchObject(unchecked)
    expect(lastOf('switch (found) { case undefined: break\n default: input.y() }')).toMatchObject(unchecked)
    expect(
      lastOf(`const told = yield* agent('implementer')('q', { prompt: \`\${found}\`, output: Schema.String })
        if (told) return { status: 'b' }`)
    ).toMatchObject(unchecked)
    expect(lastOf("if (!found) return { status: 'b' }")).not.toHaveProperty('runtime')
    expect(lastOf("for (const x of input.xs) { if (!found) return { status: 'b' } }")).toMatchObject(unchecked)
    expect(lastOf("const isGone = input.gone(found)\n if (isGone) return { status: 'b' }")).not.toHaveProperty(
      'runtime'
    )
    expect(lastOf("if (!found) { for (;;) { return { status: 'b' } } }")).toMatchObject(checked)
  })

  it('a Run that returned past a side reading an optional value reads the end it returned', () => {
    const outline = outlineOf(
      loopOf(`
      yield* agent('implementer')('review', { prompt: 'p', output: Schema.String })
      const found = input.x ? { status: 'a' } : undefined

      if (found !== undefined) return { status: found.status }

      return { status: 'b' }`)
    )

    const statesOf = (status: string) =>
      runOutline(
        outline,
        [
          {
            id: 'agent_work/review',
            name: 'review',
            kind: 'agent',
            status: 'succeeded',
            startedAt: '2026-11-24T10:00:00.000Z',
            endedAt: '2026-11-24T10:01:00.000Z',
            attempts: []
          }
        ],
        { status: 'completed', output: { status } }
      ).map(node => node.state)

    expect(statesOf('b')).toEqual(['succeeded', 'not_taken', 'succeeded'])
    expect(statesOf('a')).toEqual(['succeeded', 'succeeded', 'not_taken'])
  })

  it('a Run reads the end that writes what it returned, however the source ruled out the one before it', () => {
    const settle = `
const settle = () => Effect.gen(function* () { if (input.x) return { status: 'a' } })
const check = () => Effect.gen(function* () { return input.x ? { ok: true, status: 'a' } : { ok: false } })
`

    const returnedSide = (body: string, status: string) => {
      const outline = outlineOf(
        `${loopOf(`
      yield* agent('implementer')('review', { prompt: 'p', output: Schema.String })
      ${body}`)}${settle}`
      )

      const ends = (nodes: readonly RunOutlineNode[]): string[] =>
        nodes.flatMap(node => [
          ...(node.kind === 'end' && node.state === 'succeeded' ? [node.label.split(' ')[1] ?? ''] : []),
          ...(node.paths ?? []).flatMap(path => ends(path.nodes)),
          ...ends(node.nodes ?? [])
        ])

      return ends(
        runOutline(
          outline,
          [
            {
              id: 'agent_work/review',
              name: 'review',
              kind: 'agent',
              status: 'succeeded',
              startedAt: '2026-11-24T10:00:00.000Z',
              endedAt: '2026-11-24T10:01:00.000Z',
              attempts: []
            }
          ],
          { status: 'completed', output: { status } }
        )
      )
    }

    const found = 'let found = yield* settle()'
    const again = 'found = yield* settle()'
    const land = "if (input.land) return found\n return { status: 'c' }"

    for (const body of [
      `${found}\n if (found === undefined) found = { status: 'b' }\n ${land}`,
      `${found}\n if (!found) ${again}\n ${land}`,
      `${found}\n found ??= { status: 'b' }\n ${land}`,
      `${found}\n while (found === undefined) ${again}\n ${land}`,
      `${found}\n do { ${again} } while (!found)\n ${land}`,
      `${found}\n for (; found === undefined; ) ${again}\n ${land}`,
      `${found}\n for (;;) { if (found) break\n ${again} }\n ${land}`,
      `${found}\n if (found === undefined) yield* Effect.fail('no')\n ${land}`,
      `${found}\n if (input.land) return found!\n return { status: 'c' }`,
      `${found}\n const same = found\n if (same) return found\n return { status: 'c' }`,
      "let status = undefined\n if (input.x) status = 'a'\n else status = 'b'\n if (input.land) return { status }\n return { status: 'c' }",
      "const r = yield* check()\n if (r.ok) return { status: r.status }\n return { status: 'c' }"
    ]) {
      expect([body, returnedSide(body, 'c')]).toEqual([body, ['c']])
      expect([body, returnedSide(body, 'a')]).toEqual([body, ['a']])
    }
  })

  it('reads a helper that calls itself in statements quickly', { timeout: 1_000 }, () => {
    const outline = outlineOf(
      `${loopOf('      return yield* walk()')}
const walk = () => Effect.gen(function* () {
  if (input.x) return { status: 'a' }
  ${'yield* walk()\n'.repeat(12)}
})
`
    )

    expect(outline.filter(node => node.kind === 'end')).toEqual([
      { kind: 'end', statuses: ['a'], runtime: true, at: 'loop.ts:15' }
    ])
  })

  it("nests a defined Step's outline in its node, and links a call to the called Loop by id", () => {
    const outline = outlineOf(
      loopOf(`
      yield* green({ changeRequest: 'cr' })
      yield* call('review', review, {})`).replace(
        'export default',
        `const green = step('green', {
  payload: { changeRequest: Schema.String },
  run: ({ changeRequest }) =>
    Effect.gen(function* () {
      yield* waitFor('pipeline', { event: 'change_request.pipeline', timeout: '1 hour' })

      return { _tag: 'Green' }
    })
})
const review = { id: 'review', input: Schema.Struct({}), output: Schema.Struct({}) }

export default`
      )
    )

    expect(outline.slice(0, 2)).toEqual([
      {
        kind: 'step',
        step: 'green',
        names: ['green'],
        defined: true,
        outline: [
          { kind: 'step', step: 'waitFor', names: ['pipeline'], at: 'loop.ts:9' },
          { kind: 'end', statuses: ['Green'], at: 'loop.ts:11' }
        ],
        at: 'loop.ts:27'
      },
      { kind: 'call', names: ['review'], loop: 'review', at: 'loop.ts:28' }
    ])
  })

  it('marks a Step it cannot resolve, and a call of a Loop from data, as decided at run time', () => {
    const outline = outlineOf(
      loopOf(`
      const scheme = yield* VersionScheme
      yield* scheme.versions({ step: 'version' })
      yield* call('child', { id: input.loop, input: Schema.Struct({}), output: Schema.Struct({}) }, {})
      yield* call('routed', { id: input.loop }, { taskId: input.taskId })`).replace(
        'import * as Effect',
        "import { VersionScheme } from '@kitman-sh/sdk/loop'\nimport * as Effect"
      )
    )

    expect(outline.slice(0, 3)).toEqual([
      { kind: 'runtime', label: 'scheme.versions', at: 'loop.ts:18' },
      { kind: 'call', names: ['child'], runtime: true, at: 'loop.ts:19' },
      { kind: 'call', names: ['routed'], runtime: true, at: 'loop.ts:20' }
    ])
    expect(outline.slice(2, 3).map(outlineLabel)).toEqual(['call routed a Loop decided at run time'])
  })

  it('reads a call of a name bound to agent() as an agent Step, across files, and marks agent(seat)', () => {
    const outline = outlineOf(
      loopOf(
        `
      yield* implementer('fix', { prompt: 'p', output: Schema.String })
      yield* agent(input.seat)('review', { prompt: 'p', output: Schema.String })
      yield* reviewer('check', { prompt: 'p', output: Schema.String })`,
        "{ implementer: 'implementer' }"
      )
        .replace('import * as Effect', "import { reviewer } from './agents'\nimport * as Effect")
        .replace('export default', "const implementer = agent('implementer')\n\nexport default"),
      { 'agents.ts': "import { agent } from '@kitman-sh/sdk/loop'\n\nexport const reviewer = agent('reviewer')\n" }
    )

    expect(outline.slice(0, 3)).toEqual([
      { kind: 'step', step: 'agent', names: ['fix'], agent: 'implementer', at: 'loop.ts:19' },
      { kind: 'step', step: 'agent', names: ['review'], runtime: true, at: 'loop.ts:20' },
      { kind: 'step', step: 'agent', names: ['check'], agent: 'reviewer', at: 'loop.ts:21' }
    ])
    expect(undeclaredAgent('loop', outline, { implementer: 'implementer' })).toMatchObject({
      agent: 'reviewer',
      at: 'loop.ts:21'
    })
    expect(undeclaredAgent('loop', outline, { implementer: 'implementer', reviewer: 'reviewer' })).toBeUndefined()
  })

  it('reads a tapError as a branch on failure that goes on failing, not a Step after success', () => {
    const outline = outlineOf(
      loopOf(`
      yield* verify('gate', {}).pipe(Effect.tapErrorTag('VerifyFailed', () => ask('why', { prompt: 'p', freeText: true, recommendationReason: 'r' })))
      return { status: 'passed' }`).replace(
        /\}\)\n\}\)\n$/u,
        "}).pipe(Effect.tapError(() => ask('after', { prompt: 'p', freeText: true, recommendationReason: 'r' })))\n})\n"
      )
    )

    expect(outline).toEqual([
      {
        kind: 'branch',
        on: 'failure',
        nodes: [
          {
            kind: 'branch',
            on: 'failure',
            nodes: [{ kind: 'step', step: 'verify', names: ['gate'], at: 'loop.ts:16' }],
            paths: [
              {
                label: 'VerifyFailed',
                nodes: [
                  { kind: 'step', step: 'ask', names: ['why'], at: 'loop.ts:16' },
                  { kind: 'end', failure: 'VerifyFailed', at: 'loop.ts:16' }
                ]
              }
            ],
            at: 'loop.ts:16'
          },
          { kind: 'end', statuses: ['passed'], at: 'loop.ts:17' }
        ],
        paths: [
          {
            label: 'any failure',
            nodes: [
              { kind: 'step', step: 'ask', names: ['after'], at: 'loop.ts:18' },
              { kind: 'end', fails: true, at: 'loop.ts:18' }
            ]
          }
        ],
        at: 'loop.ts:18'
      }
    ])
  })

  it("ends the Loop where a handler piped onto run's own Effect returns", () => {
    const outline = outlineOf(
      loopOf(`
      yield* waitFor('wait', { event: 'x', timeout: '1 hour' })
      return { status: 'done' }`).replace(
        /\}\)\n\}\)\n$/u,
        `}).pipe(
      Effect.catchTag('WaitTimedOut', () => Effect.succeed({ status: 'timed_out' })),
      Effect.catchTags({ Closed: () => Effect.gen(function* () {
        yield* verify('closed', {})
        return { status: 'closed' }
      }) })
    )
})
`
      )
    )

    const ends = (nodes: readonly OutlineNode[]): string[] =>
      nodes.flatMap(node => {
        if (node.kind === 'end') return node.statuses ?? []

        return node.kind === 'branch'
          ? [...ends(node.nodes ?? []), ...node.paths.flatMap(path => ends(path.nodes))]
          : []
      })

    expect(ends(outline).toSorted()).toEqual(['closed', 'done', 'timed_out'])
    expect(outline).toHaveLength(1)
    expect(outlineMermaid('Loop', outline)).toContain('-->|"fails"|')
  })

  it('ends the Loop at a return nested in a block-bodied handler or run, and a failing handler only fails', () => {
    const statuses = (nodes: readonly OutlineNode[]): string[] =>
      nodes.flatMap(node => {
        if (node.kind === 'end')
          return node.failure === undefined ? (node.statuses ?? ['(none)']) : [`failing ${node.failure}`]

        return node.kind === 'branch'
          ? [...statuses(node.nodes ?? []), ...node.paths.flatMap(path => statuses(path.nodes))]
          : []
      })

    const handled = outlineOf(
      loopOf(`
      yield* waitFor('wait', { event: 'x', timeout: '1 hour' })
      return { status: 'done' }`).replace(
        /\}\)\n\}\)\n$/u,
        `}).pipe(
      Effect.catchTag('WaitTimedOut', e => {
        if (e.event === 'x') return Effect.succeed({ status: 'early' })
        return Effect.succeed({ status: 'late' })
      }),
      Effect.catchTag('Boom', () => Effect.fail(new Error('boom')))
    )
})
`
      )
    )

    expect(statuses(handled).toSorted()).toEqual(['done', 'early', 'failing Error', 'late'])

    const early = outlineOf(
      loopOf('').replace(
        /run: input =>\n {4}Effect\.gen\(function\* \(\) \{\n\n {4}\}\)\n/u,
        `run: input => {
    if (input.skip) return Effect.succeed({ status: 'skipped' })
    return Effect.gen(function* () {
      yield* verify('gate', {})
      return { status: 'passed' }
    })
  }
`
      )
    )

    expect(statuses(early)).toEqual(['skipped', 'passed'])
  })

  it('lets a tap go on into a later handler that catches its failure, and not past it', () => {
    const outline = outlineOf(
      loopOf(`
      yield* verify('a', {}).pipe(
        Effect.tapError(() => ask('log', { prompt: 'p', freeText: true, recommendationReason: 'r' })),
        Effect.catchAll(() => ask('recover', { prompt: 'p', freeText: true, recommendationReason: 'r' }))
      )
      yield* verify('b', {})`)
    )

    expect(outline[0]).toMatchObject({
      kind: 'branch',
      on: 'failure',
      nodes: [
        {
          kind: 'branch',
          on: 'failure',
          paths: [
            {
              label: 'any failure',
              nodes: [
                { kind: 'step', names: ['log'] },
                { kind: 'end', fails: true, caught: true }
              ]
            }
          ]
        }
      ],
      paths: [{ label: 'any failure', nodes: [{ kind: 'step', names: ['recover'] }] }]
    })
    expect(outlineText(outline)).toContain('goes on failing into the handlers that catch it')

    const diagram = outlineMermaid('Loop', outline).split('\n')

    const id = (label: string) =>
      diagram
        .findLast(line => line.includes(`"${label}"`))
        ?.trim()
        .split(/[[{(]/u)[0]

    expect(diagram).toContain(`  ${id('ask log')} --> ${id('on failure')}`)
    expect(diagram).not.toContain(`  ${id('ask log')} --> ${id('verify b')}`)
    expect(diagram).toContain(`  ${id('ask recover')} --> ${id('verify b')}`)
  })

  it('reads the list form of tapErrorTag, caught by a catchTag of the same list', () => {
    const outline = outlineOf(
      loopOf(`
      yield* verify('a', {}).pipe(
        Effect.tapErrorTag(['A', 'B'], () => ask('log', { prompt: 'p', freeText: true, recommendationReason: 'r' })),
        Effect.catchTag(['A', 'B'], () => Effect.succeed(1))
      )
      yield* verify('b', {})`)
    )

    expect(outline[0]).toMatchObject({
      nodes: [{ paths: [{ label: 'A | B', nodes: [{}, { kind: 'end', failure: 'A | B', caught: true }] }] }]
    })
  })

  it('reads an Effect bound to a name where it is yielded, as if written there', () => {
    const ask = (name: string) => `ask('${name}', { prompt: 'p', freeText: true, recommendationReason: 'r' })`

    const withoutAt = (nodes: readonly OutlineNode[]) => JSON.stringify(nodes).replaceAll(/"at":"[^"]*"/gu, '')

    const tapped = `verify('a', {}).pipe(Effect.tapErrorTag(['A', 'B'], () => ${ask('log')}))`
    const handlers = `Effect.catchTag('A', () => ${ask('ra')}), Effect.catchTag('B', () => ${ask('rb')})`
    const local = `verify('a', {}).pipe(Effect.tapError(() => ${ask('log')}))`

    for (const [declared, used, inline] of [
      [`const v = verify('a', {})`, 'yield* v', `yield* verify('a', {})`],
      [`const v = ${tapped}`, `yield* v.pipe(${handlers})`, `yield* ${tapped}.pipe(${handlers})`]
    ]) {
      const atModule = loopOf(`
      ${used}
      yield* verify('b', {})`).replace('export default', `${declared}\n\nexport default`)

      expect(withoutAt(outlineOf(atModule))).toEqual(
        withoutAt(
          outlineOf(
            loopOf(`
      ${inline}
      yield* verify('b', {})`)
          )
        )
      )
    }

    expect(
      withoutAt(
        outlineOf(
          loopOf(`
      const v = ${local}
      yield* v.pipe(Effect.catchAll(() => ${ask('recover')}))
      yield* verify('b', {})`)
        )
      )
    ).toEqual(
      withoutAt(
        outlineOf(
          loopOf(`
      yield* ${local}.pipe(Effect.catchAll(() => ${ask('recover')}))
      yield* verify('b', {})`)
        )
      )
    )
  })

  it('reads an imported Effect, or one a parameter is given, where it is yielded, and marks a reassigned one', () => {
    const ask = (name: string) => `ask('${name}', { prompt: 'p', freeText: true, recommendationReason: 'r' })`

    const withoutAt = (nodes: readonly OutlineNode[]) => JSON.stringify(nodes).replaceAll(/"at":"[^"]*"/gu, '')

    const inline = (body: string) => withoutAt(outlineOf(loopOf(`${body}\n      yield* verify('b', {})`)))

    const other = {
      'other.ts': `import { verify } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
export const v = verify('o', {})
export const g = Effect.gen(function* () { yield* verify('g', {}) })
`,
      'again.ts': `export { v as w } from './other'\n`
    }

    const importing = (body: string) =>
      withoutAt(
        outlineOf(
          loopOf(`${body}\n      yield* verify('b', {})`).replace(
            'import * as Effect',
            "import { v, g } from './other'\nimport { w } from './again'\nimport * as Effect"
          ),
          other
        )
      )

    expect(importing('      yield* v')).toEqual(inline("      yield* verify('o', {})"))
    expect(importing('      yield* w')).toEqual(inline("      yield* verify('o', {})"))
    expect(importing('      yield* g')).toEqual(inline("      yield* verify('g', {})"))
    expect(importing(`      yield* v.pipe(Effect.catchTag('A', () => ${ask('r')}))`)).toEqual(
      inline(`      yield* verify('o', {}).pipe(Effect.catchTag('A', () => ${ask('r')}))`)
    )

    const atModule = (declared: string, body: string) =>
      withoutAt(
        outlineOf(
          loopOf(`${body}\n      yield* verify('b', {})`).replace('export default', `${declared}\n\nexport default`)
        )
      )

    const helper = 'const h = (e: Effect.Effect<unknown>) => Effect.gen(function* () { yield* e })'

    expect(atModule(`const v = verify('a', {})\n${helper}`, '      yield* h(v)')).toEqual(
      atModule(helper, "      yield* h(verify('a', {}))")
    )

    const local = `verify('a', {}).pipe(Effect.tapError(() => ${ask('log')}))`

    expect(
      inline(`      const n = input.v
      const o = { v: 1 }
      const v = ${local}
      yield* v.pipe(Effect.catchAll(() => ${ask('recover')}))`)
    ).toEqual(
      inline(`      const n = input.v
      const o = { v: 1 }
      yield* ${local}.pipe(Effect.catchAll(() => ${ask('recover')}))`)
    )

    const reassigned = outlineOf(
      loopOf(`      v = verify('z', {})
      yield* v`).replace('export default', `let v = verify('a', {})\n\nexport default`)
    )

    expect(reassigned.filter(node => node.kind === 'step').map(node => node.kind === 'step' && node.names)).toEqual([
      ['z']
    ])
    expect(reassigned).toContainEqual({ kind: 'runtime', label: 'v', at: expect.stringMatching(/^loop\.ts:/u) })
  })

  it('lets a tap go on into handlers that between them catch every tag it names', () => {
    const ask = (name: string) => `ask('${name}', { prompt: 'p', freeText: true, recommendationReason: 'r' })`

    for (const handlers of [
      `Effect.catchTags({ A: () => ${ask('ra')}, B: () => ${ask('rb')} })`,
      `Effect.catchTag('A', () => ${ask('ra')}), Effect.catchTag('B', () => ${ask('rb')})`
    ]) {
      const outline = outlineOf(
        loopOf(`
      yield* verify('a', {}).pipe(Effect.tapErrorTag(['A', 'B'], () => ${ask('log')}), ${handlers})
      yield* verify('b', {})`)
      )

      expect(outlineText(outline)).toContain('goes on failing A | B into the handlers that catch it')

      const diagram = outlineMermaid('Loop', outline).split('\n')

      const id = (label: string) =>
        diagram
          .find(line => line.includes(`"${label}"`))
          ?.trim()
          .split(/[[{(]/u)[0]

      const forks = diagram.flatMap(line => (line.includes('{"on failure"}') ? [line.trim().split('{')[0]] : []))
      const from = (node: string | undefined) => diagram.filter(line => line.startsWith(`  ${node} -->`))

      expect(from(id('ask log')).every(line => forks.some(fork => line.endsWith(` ${fork}`)))).toBe(true)
      expect(diagram.filter(line => line.includes('(["end'))).toEqual([`  ${id('end')}(["end"])`])
      expect(from(id('ask ra'))).toEqual([`  ${id('ask ra')} --> ${id('verify b')}`])
      expect(from(id('ask rb'))).toEqual([`  ${id('ask rb')} --> ${id('verify b')}`])
    }
  })

  it('keeps a failure from a tap, or from Effect.fail of a value, as a failure, not a success', () => {
    const tapped = outlineOf(
      loopOf(`
      yield* verify('a', {}).pipe(Effect.tapError(() => ask('log', { prompt: 'p', freeText: true, recommendationReason: 'r' })))
      return { status: 'done' }`).replace(
        /\}\)\n\}\)\n$/u,
        "}).pipe(Effect.tap(() => ask('after', { prompt: 'p', freeText: true, recommendationReason: 'r' })))\n})\n"
      )
    )

    expect(
      outlineText(tapped)
        .split('\n')
        .map(line => line.trim().replace(/ {2}\(.*\)$/u, ''))
    ).toEqual([
      '- on failure',
      '- tried:',
      '- verify a',
      '- any failure:',
      '- ask log',
      '- end failing, decided at run time',
      '- ask after',
      '- end done'
    ])

    const inStep = outlineOf(
      loopOf(`
      yield* green({})
      yield* verify('after', {})`).replace(
        'export default',
        `const green = step('green', {
  payload: {},
  run: () => verify('inner', {}).pipe(Effect.tapError(() => ask('log', { prompt: 'p', freeText: true, recommendationReason: 'r' })))
})

export default`
      )
    )

    const diagram = outlineMermaid('Loop', inStep)

    expect(diagram).toContain('(["end failing, decided at run time"])')
    expect(diagram).not.toContain('returns')

    const failed = outlineOf(
      loopOf(`
      const r = yield* verify('a', {})
      if (r.bad) return yield* Effect.fail(r.error)
      return { status: 'done' }`)
    )

    expect(failed[1]).toMatchObject({ kind: 'branch', paths: [{ nodes: [{ kind: 'end', fails: true }] }] })
  })

  it("runs an operator piped after run's own Effect before each way it ends", () => {
    const outline = outlineOf(
      loopOf(`
      if (input.x) return { status: 'early' }
      yield* verify('gate', {})
      return { status: 'passed' }`).replace(
        /\}\)\n\}\)\n$/u,
        `}).pipe(
      Effect.catchTag('X', () => Effect.succeed({ status: 'caught' })),
      Effect.tap(() => ask('after', { prompt: 'p', freeText: true, recommendationReason: 'r' }))
    )
})
`
      )
    )

    const before = (nodes: readonly OutlineNode[], previous?: OutlineNode): string[] =>
      nodes.flatMap((node, index) => {
        const prior = index === 0 ? previous : nodes[index - 1]

        if (node.kind === 'end')
          return [`${prior?.kind === 'step' ? prior.names.join() : '?'} -> ${node.statuses?.join() ?? ''}`]

        return node.kind === 'branch'
          ? [...before(node.nodes ?? []), ...node.paths.flatMap(path => before(path.nodes))]
          : []
      })

    expect(before(outline).toSorted()).toEqual(['after -> caught', 'after -> early', 'after -> passed'])
  })

  it("ends the Loop with what an Effect.map piped after run's own Effect gives, not what run gave", () => {
    const outline = outlineOf(
      loopOf(`
      yield* verify('gate', {})
      return { status: 'ok' }`).replace(/\}\)\n\}\)\n$/u, "}).pipe(Effect.map(() => ({ status: 'mapped' })))\n})\n")
    )

    expect(outline.at(-1)).toMatchObject({ kind: 'end', statuses: ['mapped'] })
    expect(outlineText(outline)).not.toContain('end ok')
  })

  it('reads a Step the SDK defines with step, through its re-exports, with its own Steps', () => {
    const outline = readLoopOutlines(
      graphOf({
        'kitman.config.ts': config,
        'loop.ts': loopOf(`
      yield* level({})`).replace(
          'import * as Effect',
          "import { level } from '@kitman-sh/sdk/loop'\nimport * as Effect"
        ),
        'sdk/loop/index.ts': "export * from './steps'\nexport * from './level'\n",
        'sdk/loop/steps.ts': 'export const verify = (name: string) => takeStep(name)\nexport const step = () => 0\n',
        'sdk/loop/level.ts': `import { step, verify } from './steps'
import * as Effect from 'effect/Effect'

export const level = step('level', {
  run: () =>
    Effect.gen(function* () {
      yield* verify('sync', {})
      return { done: true }
    })
})
`
      })
    ).get('loop')

    expect(outline?.[0]).toEqual({
      kind: 'step',
      step: 'level',
      names: ['level'],
      defined: true,
      outline: [
        { kind: 'step', step: 'verify', names: ['sync'], at: 'sdk/loop/level.ts:7' },
        { kind: 'end', at: 'sdk/loop/level.ts:8' }
      ],
      at: 'loop.ts:17'
    })
  })

  it('marks a call of an SDK export it does not know, and a recursive helper, as decided at run time', () => {
    const outline = outlineOf(
      loopOf(`
      yield* someStep('x')
      yield* poll(1)`)
        .replace('import * as Effect', "import { someStep } from '@kitman-sh/sdk/loop'\nimport * as Effect")
        .replace(
          'export default',
          'const poll = (n: number): Effect.Effect<void> => verify(`poll:${n}`, {}).pipe(Effect.flatMap(r => (r ? Effect.void : poll(n + 1))))\n\nexport default'
        )
    )

    expect(outline.slice(0, 3)).toEqual([
      { kind: 'runtime', label: 'someStep', at: 'loop.ts:19' },
      { kind: 'step', step: 'verify', names: ['poll:${n}'], at: 'loop.ts:6' },
      {
        kind: 'branch',
        paths: [
          { label: 'r', nodes: [] },
          { label: 'else', nodes: [{ kind: 'runtime', label: 'poll again, by recursion', at: 'loop.ts:6' }] }
        ],
        at: 'loop.ts:6'
      }
    ])
  })

  it('keeps too many names as one pattern, and does not guess a spread argument', () => {
    const many = Array.from({ length: 20 }, (_, index) => `'s${index}'`)

    const outline = outlineOf(
      loopOf(
        `
      const name = ${many
        .slice(0, -1)
        .map(name => `input.n === ${name} ? ${name} :`)
        .join(' ')} ${many.at(-1)}
      yield* verify(name, {})
      yield* work(...['review', 'reviewer'])`,
        "{ reviewer: 'reviewer' }"
      ).replace(
        'export default',
        "const work = (name: string, role = 'implementer') => agent(role)(name, { prompt: 'p', output: Schema.String })\n\nexport default"
      )
    )

    expect(outline.filter(node => node.kind === 'step').map(node => node.kind === 'step' && node.names)).toEqual([
      ['s0', 's1', 's2', expect.stringMatching(/^\$\{input\.n === 's3'/u)],
      ['${name}']
    ])
    expect(outline.find(node => node.kind === 'step' && node.step === 'agent')).toMatchObject({ runtime: true })
    expect(undeclaredAgent('loop', outline, { reviewer: 'reviewer' })).toBeUndefined()
  })

  it('names a defined Step by its name through a variable, and draws its outline in a box', () => {
    const outline = outlineOf(
      loopOf(`
      yield* green({})`).replace(
        'export default',
        `const NAME = 'green'
const green = step(NAME, {
  payload: {},
  run: () => verify('inner', {})
})

export default`
      )
    )

    expect(outline[0]).toMatchObject({ kind: 'step', step: 'green', names: ['green'], defined: true })
    expect(outlineMermaid('Loop', outline)).toContain('subgraph n1 ["step green"]')
    expect(outlineMermaid('Loop', outline)).toContain('["verify inner"]')
  })

  it("draws a defined Step's return as leaving its box, and keeps the node before a box out of it", () => {
    const outline = outlineOf(
      loopOf(`
      yield* verify('before', {})
      yield* green({})
      yield* verify('after', {})`).replace(
        'export default',
        `const green = step('green', {
  payload: {},
  run: () =>
    Effect.gen(function* () {
      yield* verify('inner', {})
      return { ok: true }
    })
})

export default`
      )
    )

    expect(outlineMermaid('Loop', outline)).toBe(
      [
        'flowchart TD',
        '  start(["Loop"])',
        '  n1["verify before"]',
        '  subgraph n2 ["step green"]',
        '  n3["verify inner"]',
        '  n4["returns"]',
        '  end',
        '  n5["verify after"]',
        '  n6(["end"])',
        '  start --> n1',
        '  n1 --> n3',
        '  n3 --> n4',
        '  n4 --> n5',
        '  n5 --> n6'
      ].join('\n')
    )
  })

  it("draws a defined Step's early return as leaving its box, not going on to its next Step", () => {
    const outline = outlineOf(
      loopOf(`
      yield* green({})
      yield* verify('after', {})`).replace(
        'export default',
        `const green = step('green', {
  payload: {},
  run: () =>
    Effect.gen(function* () {
      const r = yield* verify('a', {})
      if (r.x) return { early: true }
      for (const item of r.items) {
        if (item) return { found: true }
        yield* verify('each', {})
      }
      yield* verify('b', {})
      return { late: true }
    })
})

export default`
      )
    )

    expect(outlineMermaid('Loop', outline)).toBe(
      [
        'flowchart TD',
        '  start(["Loop"])',
        '  subgraph n1 ["step green"]',
        '  n2["verify a"]',
        '  n3{"branch"}',
        '  n4["returns"]',
        '  n5{{"repeat for (const item of r.items)"}}',
        '  n6{"branch"}',
        '  n7["returns"]',
        '  n8["verify each"]',
        '  n9["verify b"]',
        '  n10["returns"]',
        '  end',
        '  n11["verify after"]',
        '  n12(["end"])',
        '  start --> n2',
        '  n2 --> n3',
        '  n3 -->|"r.x"| n4',
        '  n3 -->|"otherwise"| n5',
        '  n5 --> n6',
        '  n6 -->|"item"| n7',
        '  n6 -->|"otherwise"| n8',
        '  n8 -->|"again"| n5',
        '  n5 -->|"done"| n9',
        '  n9 --> n10',
        '  n4 --> n11',
        '  n7 --> n11',
        '  n10 --> n11',
        '  n11 --> n12'
      ].join('\n')
    )
  })

  it('says which Kit names in its extends a Kit it cannot follow', () => {
    const kits = readKitOutlines(
      graphOf({
        'kitman.config.ts': `import { defineKit } from '@kitman-sh/sdk/loop'
import middle from './middle'

export default defineKit({ loops: [], extends: [middle] })
`,
        'middle.ts': `import { defineKit } from '@kitman-sh/sdk/loop'
import { getKits } from 'somewhere'

export default defineKit({
  loops: [],
  extends: getKits()
})
`
      })
    )

    expect(kits.map(kit => [kit.extendsAt, kit.extendsUnread])).toEqual([
      ['kitman.config.ts:4', false],
      ['middle.ts:6', true]
    ])
  })

  it('says an end it partly knows can also be decided at run time', () => {
    expect(outlineText([{ kind: 'end', statuses: ['too_big'], runtime: true, at: 'loop.ts:1' }])).toBe(
      '- end too_big or decided at run time  (loop.ts:1)'
    )
  })

  it('shows first as one node with a path for each entry', () => {
    const outline = outlineOf(
      loopOf(`
      yield* first('gate', { checked: verify('a', {}), pushed: waitFor('b', { event: 'x', timeout: '1 hour' }) }, { keep: ['checked'] })`)
    )

    expect(outline[0]).toEqual({
      kind: 'first',
      names: ['gate'],
      paths: [
        { label: 'checked', nodes: [{ kind: 'step', step: 'verify', names: ['a'], at: 'loop.ts:16' }] },
        { label: 'pushed', nodes: [{ kind: 'step', step: 'waitFor', names: ['b'], at: 'loop.ts:16' }] }
      ],
      at: 'loop.ts:16'
    })
    expect(outlineText(outline)).toContain('- first gate  (loop.ts:16)')
  })

  const gate = "first('gate', { approved: waitFor('a', { event: 'x', timeout: '1 hour' }) })"

  const nodesIn = (nodes: readonly OutlineNode[]): OutlineNode[] =>
    nodes.flatMap(node => {
      switch (node.kind) {
        case 'branch':
          return [node, ...nodesIn(node.nodes ?? []), ...node.paths.flatMap(path => nodesIn(path.nodes))]
        case 'all':
        case 'first':
          return [node, ...node.paths.flatMap(path => nodesIn(path.nodes))]
        case 'repeat':
        case 'many':
          return [node, ...nodesIn(node.nodes)]
        default:
          return [node]
      }
    })

  /** Whether the test of `next._tag` in `body`, with `after` beside its Loop, is told by the `first`s it can hold. */
  const heldIn = (body: string, after = '') => {
    const nodes = nodesIn(outlineOf(`${loopOf(body)}${after}`))
    const [tested] = nodes.flatMap(node => (node.kind === 'branch' && node.tested !== undefined ? [node.tested] : []))
    const [names] = Object.values(tested ?? {})

    return names?.length === 0
      ? 'other'
      : names?.flatMap(name => [
          ...new Set(
            nodes.flatMap(node => (node.kind === 'first' && node.as?.includes(name) === true ? node.names : []))
          )
        ])
  }

  const test = "\n if (next._tag === 'approved') yield* verify('a', {})"

  it('tells a condition on a name by the first whose result the name holds, unchanged', () => {
    for (const binding of [
      `const next = yield* ${gate}`,
      `let next\n next = yield* ${gate}`,
      `const next = yield* ${gate}.pipe(Effect.catchTag('WaitTimedOut', () => Effect.succeed(undefined)))`,
      `const next = yield* ${gate}.pipe(Effect.tap(() => verify('b', {})), Effect.withSpan('x'))`,
      `const next = yield* Effect.tap(${gate}, () => verify('b', {}))`,
      `const next = input.x ? yield* ${gate} : undefined`,
      `const won = yield* ${gate}\n const next = won`,
      `let next = yield* ${gate}\n if (input.x) next = input.y ? yield* ${gate} : next`,
      `let next = yield* ${gate}\n for (;;) { if (input.x) next = input.y ? yield* ${gate} : next`,
      `const racing = ${gate}\n const next = yield* racing`,
      `const racing = ${gate}\n const next = yield* racing.pipe(Effect.orDie)`,
      `const next = yield* Effect.succeed(yield* ${gate})`,
      `const next = yield* Effect.gen(function* () { const won = yield* ${gate}; return won })`,
      `let next = { _tag: 'approved' }\n next = yield* ${gate}`,
      `let next\n if (input.x) next = yield* ${gate}\n else return { status: 'x' }`,
      `let next = yield* ${gate}\n if (input.x) { next = { _tag: 'approved' } } else`,
      `for (;;) { const next = yield* ${gate}\n if (input.x) continue`,
      `const won = yield* ${gate}\n const next = yield* Effect.as(verify('b', {}), won)`,
      `const won = yield* ${gate}\n const next = yield* verify('b', {}).pipe(Effect.as(won))`
    ])
      expect([binding, heldIn(`${binding}${test}${binding.includes('for (;;)') ? ' }' : ''}`)]).toEqual([
        binding,
        ['gate']
      ])

    expect(heldIn(`const { _tag } = yield* ${gate}\n if (_tag === 'approved') yield* verify('a', {})`)).toEqual([
      'gate'
    ])
    expect(
      heldIn(`const next = yield* ${gate}\n switch (next._tag) { case 'approved': yield* verify('a', {}) }`)
    ).toEqual(['gate'])
    expect(heldIn(`const next = yield* ${gate}\n const v = next._tag === 'a' ? yield* verify('a', {}) : 1`)).toEqual([
      'gate'
    ])
    expect(heldIn(`const next = yield* ${gate}${test}\n next.x = 1`)).toEqual(['gate'])
    expect(
      heldIn(
        `const next = yield* raced()${test}`,
        `\nconst raced = () => Effect.gen(function* () { const won = yield* ${gate}; return won })`
      )
    ).toEqual(['gate'])
    expect(
      heldIn(
        `const won = yield* ${gate}\n yield* decide(won)`,
        `\nconst decide = next => Effect.gen(function* () {${test}\n })`
      )
    ).toEqual(['gate'])
  })

  it('says when a name holds something else as its first fails', () => {
    const orElse = (binding: string) => {
      const branches = nodesIn(outlineOf(loopOf(`${binding}${test}`))).filter(
        node => node.kind === 'branch' && node.tested !== undefined
      )

      return branches.flatMap(node => (node.kind === 'branch' ? (node.orElse ?? []) : []))
    }

    const late = "Effect.succeed({ _tag: 'late' })"

    for (const binding of [
      `const next = yield* ${gate}.pipe(Effect.catchTag('WaitTimedOut', () => ${late}))`,
      `const next = yield* ${gate}.pipe(Effect.catchTags({ WaitTimedOut: () => ${late} }))`,
      `const next = yield* ${gate}.pipe(Effect.catch(cause => Effect.succeed(cause)))`,
      `const next = yield* ${gate}.pipe(Effect.orElseSucceed(() => ({ _tag: 'late' })))`,
      `const next = yield* Effect.matchEffect(${gate}, { onFailure: () => ${late}, onSuccess: Effect.succeed })`,
      `const next = yield* ${gate}.pipe(Effect.match({ onFailure: () => ({ _tag: 'late' }), onSuccess: won => ({ ...won, at: 1 }) }))`,
      `const next = (yield* ${gate}) ?? { _tag: 'late' }`,
      `let next\n try { next = yield* ${gate} } catch { next = { _tag: 'late' } }`
    ])
      expect([binding, heldIn(`${binding}${test}`), orElse(binding)]).toEqual([binding, ['gate'], ['next']])

    for (const binding of [
      `const next = yield* ${gate}.pipe(Effect.catchTag('WaitTimedOut', () => Effect.succeed(undefined)))`,
      `const next = yield* ${gate}.pipe(Effect.map(won => ({ ...won, at: 1 })))`
    ])
      expect([binding, heldIn(`${binding}${test}`), orElse(binding)]).toEqual([binding, ['gate'], []])

    for (const binding of [
      `const next = yield* ${gate}.pipe(Effect.map(won => ({ ...won, _tag: 'x' })))`,
      `const next = yield* ${gate}.pipe(Effect.map(won => ({ ...won, [input.key]: 'x' })))`,
      `const next = (yield* Effect.void) ?? (input.x ? yield* ${gate} : { _tag: 'approved' })`,
      `const next = yield* ${gate}.pipe(Effect.map(won => ({ ...won, ...{ _tag: 'x' } })))`,
      `const next = yield* ${gate}.pipe(Effect.match({ onFailure: () => 1, onSuccess: () => ({ _tag: 'x' }) }))`,
      `let next = yield* ${gate}\n try { yield* verify('b', {}) } catch { next = { _tag: 'late' } }`
    ])
      expect([binding, heldIn(`${binding}${test}`)]).toEqual([binding, 'other'])
  })

  it('tells a condition by no first when the name can hold something else', () => {
    for (const binding of [
      `const next = yield* Effect.as(${gate}, { _tag: 'approved' })`,
      `const next = yield* ${gate}.pipe(Effect.map(won => ({ _tag: won.x })))`,
      `const next = yield* ${gate}.pipe(Effect.result)`,
      `const next = yield* ${gate}.pipe(changed())`,
      `let next = yield* ${gate}\n next = { _tag: 'approved' }`,
      `let next = yield* ${gate}\n next = undefined`,
      `let next = { _tag: 'approved' }\n next = input.x ? yield* ${gate} : next`,
      `let next = yield* ${gate}\n next ??= { _tag: 'approved' }`,
      `let next = yield* ${gate}\n ;[next] = others`,
      `let next = yield* ${gate}\n ;({ next } = others)`,
      `let next = yield* ${gate}\n for (next of others) yield* verify('b', {})`,
      `let next = yield* ${gate}\n if (input.x) next = { _tag: 'approved' }`,
      `let next = yield* ${gate}\n if (input.x) next = undefined`,
      `let next\n const reset = () => { next = { _tag: 'approved' } }\n next = yield* ${gate}\n reset()`,
      `let next = yield* ${gate}\n const reset = () => { next = { _tag: 'approved' } }\n reset()`,
      `const next = input.x ? yield* ${gate} : { _tag: 'approved' }`,
      `const next = yield* verify('b', {})`,
      `let next = yield* ${gate}\n while (input.x) {${test}\n next = { _tag: 'approved' } }`,
      `yield* ${gate}\n for (const next of others)`
    ])
      expect([binding, heldIn(`${binding}${test}`)]).toEqual([binding, 'other'])

    expect(
      heldIn(
        `let next\n for (;;) {${test}
          ${Array.from({ length: 20 }, () => `if (input.y) next = input.z ? next : yield* ${gate}`).join('\n')} }`
      )
    ).toBe('other')

    expect(
      heldIn(
        `const held = yield* ${gate}\n const next = yield* again(held)${test}`,
        "\nconst again = won => Effect.gen(function* () { return won.x ? yield* again(made) : won })\nconst made = { _tag: 'approved' }"
      )
    ).toBe('other')

    const twice = outlineOf(
      `${loopOf(`
      const a = yield* raced('a')
      const b = yield* raced('b')
      if (a._tag === 'x') yield* verify('a', {})`)}
const raced = name => Effect.gen(function* () {
  const won = yield* first(name, { x: waitFor(name, { event: 'x', timeout: '1 hour' }) })
  return won
})`
    )

    const [tested] = twice.flatMap(node => (node.kind === 'branch' ? Object.values(node.tested ?? {}) : []))

    expect(
      twice.flatMap(node => (node.kind === 'first' && node.as?.some(name => tested?.includes(name)) ? node.names : []))
    ).toEqual(['a'])
    expect(heldIn(`if (input.next._tag === 'approved') yield* verify('a', {})`)).toBeUndefined()
    expect(heldIn(`const { won: next } = yield* ${gate}${test}`)).toBeUndefined()
    expect(heldIn(`const next = yield* ${gate}.pipe(Effect.map(({ inner }) => inner))${test}`)).toBeUndefined()
    expect(
      heldIn(
        `const won = yield* ${gate}\n yield* decide(won)`,
        `\nconst decide = next => Effect.gen(function* () { next = { _tag: 'approved' }${test}\n })`
      )
    ).toBe('other')
    expect(
      heldIn(`const run = Effect.fn(function* () { next = yield* ${gate}${test}\n })\n let next\n yield* run()`)
    ).toEqual(['gate'])

    const [maybe] = nodesIn(outlineOf(loopOf(`const next = input.x ? yield* ${gate} : { _tag: 'approved' }`))).filter(
      node => node.kind === 'first'
    )

    expect(maybe).not.toHaveProperty('as')
  })

  it('reads a wrapper that takes a failure as a value as a failure branch around what it wraps', () => {
    const step = "agent('implementer')('build', { prompt: 'p', output: Schema.String })"
    const taking = (body: string) => outlineText(outlineOf(loopOf(body))).replaceAll(/ {2}\(loop\.ts:\d+\)/gu, '')

    const wrapped = (label: string, inside = '    - agent build as implementer') =>
      `- on failure\n  - tried:\n${inside}\n  - ${label}:\n- end`

    for (const taken of [
      ...['result', 'option', 'exit', 'ignore', 'isFailure'].flatMap(name => [
        `Effect.${name}(${step})`,
        `${step}.pipe(Effect.${name})`
      ]),
      `${step}.pipe(Effect.ignore({ log: true }))`,
      `${step}.pipe(Effect.orElseSucceed(() => ''))`,
      `Effect.orElseSucceed(${step}, () => '')`
    ])
      expect([taken, taking(`const r = yield* ${taken}`)]).toEqual([taken, wrapped('goes on')])

    for (const matched of ['match', 'matchEffect', 'matchCause', 'matchCauseEffect'])
      expect(taking(`yield* ${step}.pipe(Effect.${matched}({ onFailure: () => 0, onSuccess: () => 1 }))`)).toBe(
        wrapped('onFailure')
      )

    expect(taking(`yield* Effect.result(Effect.forEach(input.ts, t => ${step}))`)).toBe(
      wrapped('goes on', '    - many Effect.forEach(input.ts)\n      - agent build as implementer')
    )
    expect(taking(`yield* Effect.result(${step})\n yield* verify('a', {})`)).toBe(
      wrapped('goes on').replace('- end', '- verify a\n- end')
    )
    expect(taking(`yield* ${step}.pipe(Effect.map(text => text.length))`)).toBe('- agent build as implementer\n- end')
    expect(taking('yield* Effect.result(Effect.succeed(1))')).toBe('- end')
  })

  it('follows a helper given to pipe that returns the function taking the Effect', () => {
    const outline = outlineOf(
      loopOf(`
      yield* verify('gate', {}).pipe(endedOn('late'))`).replace(
        'export default',
        `const endedOn =
  (name: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.catch(() => ask(name, { prompt: 'p', freeText: true, recommendationReason: 'r' }))
    )

export default`
      )
    )

    expect(outlineText(outline)).toContain('- verify gate  (loop.ts:23)')
    expect(outlineText(outline)).toContain('  - any failure:\n    - ask late  (loop.ts:9)')
  })

  it('wraps run’s own Effect when a helper given to pipe returns the function taking it', () => {
    const outline = outlineOf(`
import { defineLoop, verify, ask } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

const endedOn =
  (name: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.catch(() => Effect.succeed({ status: name })))

const wrap = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.catch(effect, () => ask('fallback', { prompt: 'p', freeText: true, recommendationReason: 'r' }))

export default defineLoop({
  id: 'loop',
  title: 'Loop',
  input: Schema.Void,
  output: Schema.Struct({ status: Schema.String }),
  run: () =>
    Effect.gen(function* () {
      yield* verify('gate', {}).pipe(wrap)
      return { status: 'ok' }
    }).pipe(endedOn('late'))
})
`)

    expect(outlineText(outline)).toBe(
      [
        '- on failure  (loop.ts:9)',
        '  - tried:',
        '    - on failure  (loop.ts:12)',
        '      - tried:',
        '        - verify gate  (loop.ts:21)',
        '      - any failure:',
        '        - ask fallback  (loop.ts:12)',
        '    - end ok  (loop.ts:22)',
        '  - any failure:',
        '    - end late  (loop.ts:9)'
      ].join('\n')
    )
  })

  it('reads the callbacks of matchEffect as the paths its failure and its success take, in the order written', () => {
    const handlers = "{ onSuccess: () => verify('ok', {}), onFailure: () => verify('bad', {}) }"

    for (const matched of [
      `Effect.matchEffect(verify('a', {}), ${handlers})`,
      `verify('a', {}).pipe(Effect.matchEffect(${handlers}))`,
      `verify('a', {}).pipe(Effect.matchCauseEffect(handlers))`
    ]) {
      const outline = outlineOf(`${loopOf(`yield* ${matched}`)}\nconst handlers = ${handlers}`)

      expect(outline[0]).toMatchObject({
        kind: 'branch',
        on: 'failure',
        nodes: [{ names: ['a'] }],
        paths: [
          { label: 'onSuccess', on: 'success', nodes: [{ names: ['ok'] }] },
          { label: 'onFailure', nodes: [{ names: ['bad'] }] }
        ]
      })
      expect(outlineMermaid('loop', outline)).toContain('-->|"onSuccess"|')
    }
  })

  it('lets a tap in an Effect whose failure the code takes as a value go on past it', () => {
    const tapped = nodesIn(
      outlineOf(loopOf(`const r = yield* Effect.result(verify('a', {}).pipe(Effect.tapError(() => verify('b', {}))))`))
    )

    expect(tapped.filter(node => node.kind === 'end').at(0)).toMatchObject({ caught: true })
  })

  it('marks a list and side-by-side Effects that run one after another', () => {
    const orderOf = (body: string) =>
      nodesIn(outlineOf(loopOf(body))).flatMap(node =>
        node.kind === 'all' || node.kind === 'many' ? [node.sequential] : []
      )

    for (const options of ['', ', {}', ', { concurrency: 1 }', ', { discard: true }'])
      for (const run of [
        `Effect.all([verify('a', {}), verify('b', {})]${options})`,
        `Effect.forEach(input.ts, t => verify(t, {})${options})`,
        `Effect.all(input.ts.map(t => verify(t, {}))${options})`
      ])
        expect([run, new Set(orderOf(`yield* ${run}`))]).toEqual([run, new Set([true])])

    for (const options of [
      "{ concurrency: 'unbounded' }",
      '{ concurrency: 2 }',
      '{ concurrency: input.n }',
      'input.o',
      '{ ...input.o }'
    ])
      expect(orderOf(`yield* Effect.all([verify('a', {})], ${options})`)).toEqual([undefined])

    const body = 't => verify(t, {})'

    for (const list of [
      `let n = 1\n if (input.x) n = 4\n yield* Effect.forEach(input.ts, ${body}, { concurrency: n })`,
      `let opts = { concurrency: 1 }\n if (input.x) opts = { concurrency: 4 }\n yield* Effect.forEach(input.ts, ${body}, opts)`,
      `const opts = {}\n opts.concurrency = 4\n yield* Effect.forEach(input.ts, ${body}, opts)`,
      'yield* Effect.forEach(input.ts, t => Effect.forkChild(verify(t, {})))',
      'yield* Effect.forEach(input.ts, t => verify(t, {}).pipe(Effect.forkChild))',
      'yield* Effect.forEach(input.ts, t => verify(t, {}).pipe(Effect.forkScoped({ startImmediately: true })))',
      "yield* Effect.all([Effect.forkChild(verify('a', {}))])",
      `yield* Effect.all(input.ts.map(t => Effect.forkChild(verify(t, {}))))`,
      `yield* Effect.all(yield* Effect.forEach(input.ts, ${body}, { concurrency: 'unbounded' }))`,
      `yield* Effect.all(input.ts.flatMap(t => [verify(t, {})]))`
    ])
      expect([list, orderOf(list)]).toEqual([list, [undefined]])

    expect(orderOf(`const n = 1\n yield* Effect.forEach(input.ts, ${body}, { concurrency: n })`)).toEqual([true])
    expect(
      nodesIn(
        outlineOf(
          loopOf(
            `yield* Effect.all((yield* Effect.forEach(input.ts, ${body}, { concurrency: 2 })).map(p => verify(p, {})))`
          )
        )
      ).flatMap(node =>
        node.kind === 'many' || node.kind === 'runtime' ? [node.kind === 'many' && node.sequential] : []
      )
    ).toEqual([undefined, true])
  })

  it('reads a Loop whose run throws when called, since it never calls it', () => {
    const thrown = outlineOf(`${head}
const refuse = (): void => {
  throw new Error('run was called')
}

export default defineLoop({
  id: 'loop',
  title: 'Loop',
  input: Schema.Struct({}),
  output: Schema.Struct({}),
  agents: {},
  checkout: 'none',
  capabilities: [],
  run: () => {
    refuse()

    return Effect.gen(function* () {
      yield* verify('gate', {})
    })
  }
})
`)

    expect(thrown.filter(node => node.kind === 'step')).toEqual([
      { kind: 'step', step: 'verify', names: ['gate'], at: 'loop.ts:21' }
    ])
  })

  it('draws no otherwise exit for a switch whose case falls through to default', () => {
    const outline = outlineOf(
      loopOf(`
      switch (input.mode) {
        case 'a':
          yield* verify('a', {})
          break
        case 'b':
        default:
          yield* verify('rest', {})
      }
      return { status: 'done' }`)
    )

    expect(JSON.stringify(outline)).toContain("input.mode is 'b' or default")
    expect(outlineMermaid('Loop', outline)).not.toContain('otherwise')
  })

  it('reads the same source to the same outline, and draws it as Mermaid', () => {
    const source = loopOf(`
      if (input.go) yield* verify('gate', {})
      return { status: 'done' }`)

    expect(outlineOf(source)).toEqual(outlineOf(source))
    expect(outlineMermaid('Loop', outlineOf(source))).toBe(
      [
        'flowchart TD',
        '  start(["Loop"])',
        '  n1{"branch"}',
        '  n2["verify gate"]',
        '  n3(["end done"])',
        '  start --> n1',
        '  n1 -->|"input.go"| n2',
        '  n2 --> n3',
        '  n1 -->|"otherwise"| n3'
      ].join('\n')
    )
  })
})
