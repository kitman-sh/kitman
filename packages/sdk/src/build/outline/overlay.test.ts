import { describe, expect, it } from '@effect/vitest'
import type { RunGraphNode } from '@kitman/core/loop'
import {
  runOutline,
  runOutlineText,
  type ReturnedRun,
  type RunOutlineNode,
  type SettledFirst
} from '@kitman/core/run-outline'
import { graphOf, readLoopOutlines } from './index'

const config = `import { defineKit } from '@kitman-sh/sdk/loop'
import loop from './loop'

export default defineKit({ loops: [loop] })
`

const outlineOf = (body: string, after = '') =>
  outlineOfRun(
    `Effect.gen(function* () {
${body}
    })`,
    after
  )

const outlineOfRun = (run: string, after = '') => {
  const loop = `import { agent, ask, call, defineLoop, first, step, verify, waitFor } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

const work = name => agent('implementer')(name, { prompt: 'p', output: Schema.String })
const wait = name => waitFor(name, { event: 'x', timeout: '1 hour' })
${after}
export default defineLoop({
  id: 'loop',
  run: input =>
    ${run}
})
`

  const outline = readLoopOutlines(graphOf({ 'kitman.config.ts': config, 'loop.ts': loop })).get('loop')

  if (outline === undefined) throw new Error('the Loop has no outline')

  return outline
}

const minute = (at: number) => `2026-11-24T10:${String(at).padStart(2, '0')}:00.000Z`

type Happened = readonly [name: string, from: number, to?: number | undefined, how?: 'failed' | 'stopped' | undefined]

const kinds = ['wait', 'child', 'check', 'activity', 'question'] as const

/** A Step by its name, after its kind when that is not an agent's, as `wait approved`. */
const nodeOf = ([label, from, to, how]: Happened): RunGraphNode => {
  const kind = kinds.find(prefix => label.startsWith(`${prefix} `)) ?? 'agent'
  const name = label.replace(`${kind} `, '')

  return {
    id: label,
    kind,
    name,
    status: how ?? (to === undefined ? 'running' : 'succeeded'),
    startedAt: minute(from),
    ...(to === undefined ? undefined : { endedAt: minute(to) }),
    attempts: []
  }
}

const entries = (taken: Readonly<Record<string, readonly string[]>>) =>
  Object.entries(taken).map(([entry, names]) => ({ entry, names }))

const won = (
  name: string,
  winner: string,
  at: number,
  stopped: Readonly<Record<string, readonly string[]>> = {},
  kept: Readonly<Record<string, readonly string[]>> = {}
): SettledFirst => ({ name, winner, stopped: entries(stopped), kept: entries(kept), at: minute(at) })

const running: ReturnedRun = { status: 'running', output: null }

const failed: ReturnedRun = { status: 'failed', output: null }

const completed = (status: string): ReturnedRun => ({ status: 'completed', output: { status } })

const drawn = (
  body: string,
  run: ReturnedRun,
  steps: readonly Happened[],
  firsts: readonly SettledFirst[] = [],
  after = ''
) => runOutline(outlineOf(body, after), steps.map(nodeOf), run, firsts)

/** The same for a Loop whose `run` gives the Effect `of`. */
const drawnAs = (of: string, run: ReturnedRun, steps: readonly Happened[], firsts: readonly SettledFirst[] = []) =>
  runOutline(outlineOfRun(of), steps.map(nodeOf), run, firsts)

/** Each branch side or handler taken, outermost first, each end reached, and how often each list or repeat ran. */
const reading = (nodes: readonly RunOutlineNode[]) => {
  const taken: string[] = []
  const ends: string[] = []
  const counts: number[] = []

  const read = (inner: readonly RunOutlineNode[]): void => {
    for (const node of inner) {
      if (node.kind === 'end' && (node.state === 'succeeded' || node.state === 'failed')) ends.push(node.label)

      if (node.kind === 'repeat' || node.kind === 'many') counts.push(node.visits?.length ?? 0)
      read(node.tried ?? [])

      for (const path of node.paths ?? []) {
        if (path.taken && node.kind === 'branch') taken.push(path.label)
        read(path.nodes)
      }

      read(node.nodes ?? [])
    }
  }

  read(nodes)

  return { taken, ends, counts }
}

const lines = (nodes: readonly RunOutlineNode[]) =>
  runOutlineText(nodes)
    .split('\n')
    .map(line => line.trim().replace(/^- /u, ''))

const gate = (name: string, round = '') =>
  `${name} = yield* first('gate${round}', { approved: wait('approved${round}'), commented: wait('commented${round}') })`

/** The journal of that gate, won by `winner`, from `from` on, and its record. */
const passed = (winner: 'approved' | 'commented', from: number, round = '') => {
  const loser = winner === 'approved' ? 'commented' : 'approved'

  const steps: Happened[] = [
    [`wait ${winner}${round}`, from, from + 1],
    [`wait ${loser}${round}`, from, from + 1, 'stopped']
  ]

  return { steps, record: won(`gate${round}`, winner, from + 1, { [loser]: [`${loser}${round}`] }) }
}

const keeping = (round = '') =>
  `yield* first('gate${round}', { approved: wait('approved${round}'), built: call('built${round}', build) }, { keep: ['built'] })`

describe("a Run's journal laid over the outline the reader reads", () => {
  it('reads a condition against the `first` whose result its name holds', () => {
    const a = passed('approved', 0)
    const b = passed('commented', 3, ':2')
    const done = "return { status: 'done' }"

    expect(
      reading(
        drawn(
          `const ${gate('a')}
          if (a._tag === 'commented') yield* work('reply')
          const ${gate('b', ':2')}
          if (b._tag === 'approved') ${done}
          else ${done}`,
          completed('done'),
          [...a.steps, ...b.steps],
          [a.record, b.record]
        )
      ).taken
    ).toEqual(['else'])

    const changed: Happened[] = [
      ['wait changed', 3, 4],
      ['wait different', 3, 4, 'stopped']
    ]

    expect(
      reading(
        drawn(
          `let ${gate('next')}
          next = yield* first('gate:2', { changed: wait('changed'), different: wait('different') })
          if (next._tag === 'approved') ${done}
          else ${done}`,
          completed('done'),
          [...a.steps, ...changed],
          [a.record, won('gate:2', 'changed', 4, { different: ['different'] })]
        )
      ).taken
    ).toEqual(['else'])
  })

  it('leaves a condition open when its name may not hold the result of a `first`', () => {
    const { steps, record } = passed('approved', 0)

    for (const binding of [
      `const ${gate('next').replace('yield* ', 'yield* Effect.as(')}, { _tag: 'commented' })`,
      `const ${gate('next')}.pipe(Effect.map(() => ({ _tag: 'commented' })))`,
      `let ${gate('next')}\n next = { _tag: 'commented' }`
    ])
      for (const reply of ['', "yield* work('reply')"])
        expect([
          binding,
          reading(
            drawn(
              `${binding}
              ${reply}
              if (next._tag === 'commented') return { status: 'done' }
              else return { status: 'done' }`,
              completed('done'),
              [...steps, ...(reply === '' ? [] : [['reply', 2, 3] as const])],
              [record]
            )
          ).taken
        ]).toEqual([binding, ["next._tag === 'commented'"]])
  })

  it('marks an end a winner leads to before one it speaks against, whatever each writes', () => {
    const { steps, record } = passed('approved', 0)

    expect(
      reading(
        drawn(
          `const ${gate('next')}
          if (next._tag === 'approved') return { status: input.status }
          return { status: 'done' }`,
          completed('done'),
          steps,
          [record]
        )
      )
    ).toMatchObject({ taken: ["next._tag === 'approved'"], ends: ['end decided at run time'] })
  })

  it('goes through no `first` the journal has no record of', () => {
    expect(
      reading(
        drawn(
          `${keeping()}
          const v = yield* verify('checks', {})
          const again = v.red ? ${keeping(':2')} : undefined
          return { status: 'done' }`,
          completed('done'),
          [
            ['wait approved', 0, 1],
            ['child built', 0, 5],
            ['check checks', 2, 3]
          ],
          [won('gate', 'approved', 1, {}, { built: ['built'] })]
        )
      ).taken
    ).toEqual([])
  })

  it('goes on from a tap into the handler around it', () => {
    for (const [tapped, caught] of [
      ['tapError(', 'catch('],
      ["tapErrorTag('StepFailed', ", "catchTag('StepFailed', "]
    ])
      for (const [run, to] of [
        [running, undefined],
        [completed('bad'), 5]
      ] as const) {
        const handler = caught === 'catch(' ? 'any failure' : 'StepFailed'

        expect(
          reading(
            drawn(
              `const building = Effect.gen(function* () {
                yield* work('build').pipe(Effect.${tapped}() => work('notify')))
                yield* work('report')
                return { status: 'ok' }
              })
              return yield* building.pipe(
                Effect.${caught}() => Effect.gen(function* () { yield* work('report'); return { status: 'bad' } }))
              )`,
              run,
              [['build', 0, 1, 'failed'], ['notify', 2, 3], to === undefined ? ['report', 4] : ['report', 4, to]]
            )
          ).taken
        ).toEqual([handler, handler])
      }
  })

  it("keeps a sequential list's items apart past a defined Step a `first` stopped in each", () => {
    const item = (task: string, visit: number, from: number): Happened[] => [
      [`wait approved:${task}`, from, from + 1],
      [`green#${visit}/build`, from, from + 1, 'stopped'],
      [`green#${visit + 1}/build`, from + 2, from + 3],
      [`activity step/green#${visit + 1}`, from + 3, from + 3],
      [`after:${task}`, from + 4, from + 5]
    ]

    for (const concurrency of ['1', 'input.n']) {
      const [list] = drawn(
        `yield* Effect.forEach(input.tasks, t => Effect.gen(function* () {
            yield* first(\`gate:\${t}\`, { approved: wait(\`approved:\${t}\`), green: green() })
            yield* green()
            yield* work(\`after:\${t}\`)
          }), { concurrency: ${concurrency} })`,
        running,
        [...item('A', 1, 0), ...item('B', 3, 6)],
        [
          won('gate:A', 'approved', 1, { green: ['green#1', 'green#1/build'] }),
          won('gate:B', 'approved', 7, { green: ['green#3', 'green#3/build'] })
        ],
        "const green = step('green', { run: () => work('build') })"
      )

      expect(list?.visits?.map(({ label, nodes }) => [label, nodes[1]?.visits?.map(visit => visit.label)])).toEqual([
        ['A', ['green#2']],
        ['B', ['green#4']]
      ])
    }
  })

  it('counts a round that ended the Run with no Step, and its end in no other', () => {
    const [repeat] = drawn(
      `for (let n = 1; ; n++) {
        if (state.done) return { status: 'done' }
        else yield* work(\`fix:\${n}\`)
      }`,
      completed('done'),
      [
        ['fix:1', 0, 1],
        ['fix:2', 2, 3]
      ]
    )

    expect(repeat?.visits?.map(visit => reading(visit.nodes).taken)).toEqual([['else'], ['else'], ['state.done']])
    expect(runOutlineText(repeat === undefined ? [] : [repeat])).toContain('ran 3 times')
  })

  it('reads a repeat the Run entered for no Step of its own as reached, with the side around it', () => {
    expect(
      reading(
        drawn(
          `yield* work('a')
          if (input.x) {
            while (true) {
              if (input.y) return { status: 'no' }
              yield* work('b')
            }
          }
          return { status: 'yes' }`,
          completed('no'),
          [['a', 0, 1]]
        )
      )
    ).toEqual({ taken: ['input.x', 'input.y'], ends: ['end no'], counts: [1] })

    expect(
      reading(
        drawn(
          `${keeping()}
          if (input.x) {
            while (true) {
              yield* call('built', build)
              yield* work('b')
            }
          }`,
          running,
          [
            ['wait approved', 0, 1],
            ['child built', 0]
          ],
          [won('gate', 'approved', 1, {}, { built: ['built'] })]
        )
      )
    ).toEqual({ taken: ['input.x'], ends: [], counts: [1] })
  })

  it("tells a list's items apart by the part of their names that does not tell the rounds around it", () => {
    const labels = (header: string, inside: string, names: readonly string[]) => {
      const [repeat] = drawn(
        `${header} {
          ${inside}
        }`,
        running,
        names.map((name, index) => [name, index * 2, index * 2 + 1] as const)
      )

      return repeat?.visits?.map(visit =>
        visit.nodes.find(node => node.kind === 'many')?.visits?.map(item => item.label)
      )
    }

    const list = (name: string) => `yield* Effect.forEach(input.tasks, task => work(\`${name}\`))`
    const both = [['A', 'B'], ['A']]

    for (const header of ['for (let round = 1; ; round++)', 'while (true)'])
      expect(labels(header, list('build:${round}:${task}'), ['build:1:A', 'build:1:B', 'build:2:A'])).toEqual(both)

    expect(
      labels('while (true)', `yield* work(\`plan:\${round}\`)\n${list('build:${round}:${task}')}`, [
        'plan:x',
        'build:x:A',
        'build:x:B',
        'plan:y',
        'build:y:A'
      ])
    ).toEqual(both)
    expect(labels('while (true)', list('build:${task}:${round}'), ['build:A:1', 'build:B:1', 'build:A:2'])).toEqual(
      both
    )
    expect(labels('while (true)', list('build:${round}:${task}'), ['build:1:1', 'build:1:2', 'build:2:1'])).toEqual([
      ['1', '2'],
      ['1']
    ])
  })

  it('draws a Step the outline lacks in no run-time part further on', () => {
    const body = `
      yield* agent('planner')('plan', {})
      yield* ask('next:1', {})
      if (input.x) yield* input.planWaves()`

    const tried: Happened[] = [['plan', 0, 3]]

    expect(lines(drawn(body, running, tried))).toEqual([
      'agent plan as planner: succeeded',
      'ask next:1: upcoming',
      'branch: upcoming',
      'input.x:',
      'decided at run time: input.planWaves: upcoming',
      'end: upcoming'
    ])
    expect(lines(drawn(body, running, [...tried, ['stray', 4, 5]])).slice(0, 4)).toEqual([
      'agent plan as planner: succeeded',
      'stray, not in the outline: succeeded',
      'ask next:1: upcoming',
      'branch: upcoming'
    ])
    expect(reading(drawn(body, running, [...tried, ['question next:1', 4, 5], ['wave', 6, 7]])).taken).toEqual([
      'input.x'
    ])
  })

  it('goes on from a failure where a wrapper takes it, not from inside it', () => {
    const build = "yield* work('build')"
    const report = "yield* work('report')"
    const inner = `Effect.gen(function* () { ${build}; ${report} }).pipe(Effect.catch(() => work('report')))`

    const steps: Happened[] = [
      ['build', 0, 1, 'failed'],
      ['report', 2]
    ]

    for (const wrapped of [`Effect.result(${inner})`, `${inner}.pipe(Effect.ignore)`])
      expect([wrapped, reading(drawn(`yield* ${wrapped}`, running, steps)).taken]).toEqual([wrapped, ['any failure']])

    expect(
      reading(
        drawn(
          `yield* Effect.gen(function* () { yield* Effect.result(work('build')); ${report} }).pipe(
            Effect.catch(() => work('report'))
          )`,
          running,
          steps
        )
      ).taken
    ).toEqual(['goes on'])

    expect(
      reading(
        drawn(
          `const r = yield* Effect.exit(work('build'))
          if (r.lost) return { status: 'lost' }
          return { status: 'done' }`,
          completed('lost'),
          steps.slice(0, 1)
        )
      )
    ).toMatchObject({ taken: ['goes on', 'r.lost'], ends: ['end lost'] })
  })

  it('takes the callback of matchEffect its Effect came out with', () => {
    for (const callbacks of [
      "{ onFailure: () => work('report'), onSuccess: () => work('report') }",
      "{ onSuccess: () => work('report'), onFailure: () => work('report') }"
    ])
      for (const matched of [
        `Effect.matchEffect(work('build'), ${callbacks})`,
        `work('build').pipe(Effect.matchCauseEffect(${callbacks}))`
      ])
        for (const [how, taken] of [
          ['failed', 'onFailure'],
          [undefined, 'onSuccess']
        ] as const)
          for (const body of [`yield* ${matched}`, `yield* ${matched}\n yield* work('ship')`]) {
            const steps: Happened[] = [how === undefined ? ['build', 0, 1] : ['build', 0, 1, how], ['report', 2, 3]]

            expect([body, reading(drawn(body, running, steps)).taken]).toEqual([body, [taken]])
            expect(reading(drawn(body, completed(''), [...steps, ['ship', 4, 5]])).taken).toEqual([taken])
          }

    expect(
      reading(
        drawn(
          `const r = yield* Effect.matchEffect(work('build'), { onFailure: () => work('fix'), onSuccess: () => Effect.gen(function* () {
            if (input.x) yield* work('report')
          }) })
          yield* work('ship')`,
          running,
          [
            ['build', 0, 1],
            ['ship', 2]
          ]
        )
      ).taken
    ).toEqual([])
  })

  it('asks again for a kept Step in no path before the one ahead of it is over', () => {
    const paths = (options: string, steps: readonly Happened[], run = running) =>
      lines(
        drawn(
          `${keeping()}
          yield* Effect.all([work('review'), call('built', build)]${options})`,
          run,
          [['wait approved', 0, 1], ...steps],
          [won('gate', 'approved', 1, {}, { built: ['built'] })]
        )
      ).filter(line => line.startsWith('#'))

    for (const options of ['', ', { concurrency: 1 }']) {
      expect(
        paths(options, [
          ['child built', 0],
          ['review', 2]
        ])
      ).toEqual(['#1 (taken):', '#2:'])
      expect(
        paths(options, [
          ['child built', 0],
          ['review', 2, 3]
        ])
      ).toEqual(['#1 (taken):', '#2 (taken):'])
      expect(
        paths(
          options,
          [
            ['child built', 0, 5],
            ['review', 2, 3]
          ],
          completed('')
        )
      ).toEqual(['#1 (taken):', '#2 (taken):'])
    }

    expect(
      paths(", { concurrency: 'unbounded' }", [
        ['child built', 0],
        ['review', 2]
      ])
    ).toEqual(['#1 (taken):', '#2 (taken):'])
  })

  it('goes on from a failed Step the outline lacks from where it is drawn', () => {
    const handled = ".pipe(Effect.catchTag('StepFailed', () => Effect.fail(new Broke({}))))"

    const stray: Happened = ['stray', 2, 3, 'failed']

    expect(
      reading(drawn(`yield* work('deploy')${handled}\n yield* input.run()`, failed, [['deploy', 0, 1], stray]))
    ).toMatchObject({ taken: [], ends: [] })
    expect(reading(drawn(`yield* input.run()${handled}`, failed, [stray]))).toMatchObject({
      taken: ['StepFailed'],
      ends: ['end failing Broke']
    })
    expect(reading(drawn(`yield* work('deploy')${handled}`, failed, [['deploy', 0, 1], stray]))).toMatchObject({
      taken: ['StepFailed'],
      ends: ['end failing Broke']
    })
  })

  it('waits for no kept Step past a tried part whose Step still runs or lies ahead', () => {
    const building: Happened[] = [
      ['wait approved', 0, 1],
      ['child built', 0]
    ]

    const record = won('gate', 'approved', 1, {}, { built: ['built'] })
    const both = "Effect.gen(function* () { yield* work('a'); yield* work('b') })"

    const wrappers = [
      (inner: string) => `Effect.result(${inner})`,
      (inner: string) => `Effect.ignore(${inner})`,
      (inner: string) =>
        `Effect.matchEffect(${inner}, { onFailure: () => Effect.void, onSuccess: () => work('ship') })`,
      (inner: string) => `${inner}.pipe(Effect.catch(() => Effect.void))`,
      (inner: string) => `${inner}.pipe(Effect.catch(() => call('built', build)))`
    ]

    for (const wrapped of wrappers.map(wrap => wrap(both)))
      for (const steps of [
        [['a', 2]],
        [['a', 2, 3]],
        [
          ['a', 2, 3],
          ['b', 4]
        ]
      ] satisfies Happened[][])
        for (const after of [
          "yield* call('built', build)",
          "while (true) { yield* call('built', build); yield* work('next') }"
        ]) {
          const read = lines(
            drawn(`${keeping()}\n yield* ${wrapped}\n ${after}`, running, [...building, ...steps], [record])
          )

          expect([wrapped, read.filter(line => line.startsWith('call built') && line.endsWith('running'))]).toEqual([
            wrapped,
            ['call built a Loop decided at run time: running']
          ])
          expect(read.filter(line => line.endsWith('not taken'))).toEqual([])
        }

    const branching = (steps: readonly Happened[]) =>
      reading(
        drawn(
          `${keeping()}
          yield* Effect.ignore(work('note'))
          if (input.x) yield* call('built', build)
          else yield* work('other')`,
          running,
          [...building, ...steps],
          [record]
        )
      ).taken

    expect(branching([['note', 2]])).toEqual([])
    expect(branching([['note', 2, 3]])).toEqual(['input.x'])
    expect(branching([['note', 2, 3, 'failed']])).toEqual(['goes on', 'input.x'])
  })

  it('waits for a kept Step in the handler of code that failed after its last Step', () => {
    expect(
      reading(
        drawn(
          `${keeping()}
          yield* Effect.gen(function* () { yield* work('note'); yield* Effect.sync(check) }).pipe(
            Effect.catch(() => call('built', build))
          )`,
          running,
          [
            ['wait approved', 0, 1],
            ['child built', 0],
            ['note', 2, 3]
          ],
          [won('gate', 'approved', 1, {}, { built: ['built'] })]
        )
      ).taken
    ).toEqual(['any failure'])
  })

  const outerWrappers = [
    (inner: string) => `Effect.ignore(${inner})`,
    (inner: string) => `Effect.result(${inner})`,
    (inner: string) => `Effect.exit(${inner})`,
    (inner: string) => `Effect.option(${inner})`,
    (inner: string) => `Effect.match(${inner}, { onFailure: () => 1, onSuccess: () => 2 })`,
    (inner: string) => `${inner}.pipe(Effect.orElseSucceed(() => 1))`,
    (inner: string) => `${inner}.pipe(Effect.catch(() => Effect.void))`
  ]

  const silent = (nodes: readonly RunOutlineNode[]) =>
    reading(nodes).taken.map(label => (label === 'onFailure' || label === 'any failure' ? 'goes on' : label))

  it('goes on past a wrapper only with a failure no handler inside it can take', () => {
    for (const wrap of outerWrappers)
      for (const handled of [
        "work('build').pipe(Effect.catchTag('StepFailed', () => work('fix')))",
        "work('build').pipe(Effect.catchIf(isLost, () => work('fix')))",
        "work('build').pipe(Effect.tapError(() => work('fix')))"
      ]) {
        const body = `yield* ${wrap(handled)}\n yield* work('next')`
        const build: Happened = ['build', 0, 1, 'failed']
        const read = (...steps: Happened[]) => drawn(body, running, [build, ...steps])

        expect([body, silent(read())]).toEqual([body, []])
        expect(lines(read()).filter(line => line.endsWith('not taken'))).toEqual([])
        expect(silent(read(['fix', 2]))).toHaveLength(1)
      }

    for (const wrap of outerWrappers)
      for (const [tapped, label] of [
        ["work('build').pipe(Effect.tapErrorTag('StepFailed', () => work('notify')))", 'StepFailed'],
        [
          "work('build').pipe(Effect.catchTag('StepFailed', () => Effect.gen(function* () { yield* work('notify'); yield* Effect.fail(new Broke({})) })))",
          'StepFailed'
        ]
      ] as const) {
        const read = (...steps: Happened[]) =>
          silent(drawn(`yield* ${wrap(tapped)}\n yield* work('next')`, running, [['build', 0, 1, 'failed'], ...steps]))

        expect(read(['notify', 2])).toEqual([label])
        expect([tapped, read(['notify', 2, 3]).toSorted()]).toEqual([tapped, ['goes on', label].toSorted()])
        expect([tapped, read(['notify', 2, 3], ['next', 4]).toSorted()]).toEqual([
          tapped,
          ['goes on', label].toSorted()
        ])
      }
  })

  it('goes on past a wrapper with the failure of any of the Effects that ran side by side', () => {
    const both = (options: string) => `yield* Effect.ignore(Effect.all([work('a'), work('b')]${options}))`
    const unbounded = both(", { concurrency: 'unbounded' }")
    const list = "yield* Effect.ignore(Effect.forEach(input.ts, t => work(`${t}`), { concurrency: 'unbounded' }))"

    for (const body of [unbounded, list])
      for (const other of [
        ['b', 1, 2],
        ['b', 1, 3, 'stopped']
      ] satisfies Happened[])
        expect([body, reading(drawn(body, running, [['a', 0, 3, 'failed'], other])).taken]).toEqual([body, ['goes on']])

    expect(
      reading(
        drawn(unbounded, running, [
          ['a', 0, 3, 'failed'],
          ['b', 1]
        ])
      ).taken
    ).toEqual([])
  })

  it('takes the only handler of a failure the Run is past', () => {
    const read = (body: string, ...steps: Happened[]) => reading(drawn(body, running, steps)).taken
    const one = "yield* work('a').pipe(Effect.catchTag('StepFailed', () => Effect.void))\n yield* work('z')"

    expect(read(one, ['a', 0, 1, 'failed'])).toEqual([])
    expect(read(one, ['a', 0, 1, 'failed'], ['z', 2])).toEqual(['StepFailed'])
    expect(read(one, ['a', 0, 1], ['z', 2])).toEqual([])

    const a: Happened = ['a', 0, 1, 'failed']

    for (const past of [[], [['y', 4]]] satisfies Happened[][])
      expect(
        read(
          `yield* Effect.gen(function* () {
            yield* work('a').pipe(Effect.catchTag('StepFailed', () => Effect.void))
          }).pipe(Effect.catch(() => work('fix')))
          yield* work('y')`,
          a,
          ['fix', 2, 3],
          ...past
        )
      ).toEqual(['any failure'])

    expect(
      read(
        `yield* work('a').pipe(Effect.catchTags({ A: () => Effect.void, B: () => work('fix') }))
        yield* work('z')`,
        a,
        ['z', 2]
      )
    ).toEqual(['A'])
    expect(
      read(
        `yield* Effect.ignore(work('a').pipe(Effect.tapErrorTag('Other', () => work('notify'))))
        yield* work('z')`,
        a,
        ['z', 2]
      )
    ).toEqual(['goes on'])
  })

  it('goes on past a wrapper with no failure that is tried again, or whose handler goes on', () => {
    const read = (body: string, ...steps: Happened[]) =>
      reading(drawn(`${body}\n yield* work('z')`, running, [['a', 0, 1, 'failed'], ...steps])).taken

    const retried = "yield* Effect.ignore(work('a').pipe(Effect.retry({ times: 2 })))"

    expect(read(retried)).toEqual([])
    expect(read(retried, ['z', 2])).toEqual(['goes on'])

    expect(read("yield* Effect.ignore(work('a').pipe(Effect.tapError(() => Effect.log('x'))))")).toEqual(['goes on'])

    const inside =
      "yield* Effect.gen(function* () { yield* work('a').pipe(Effect.catchTag('Other', () => Effect.void)) }).pipe(Effect.retry({ times: 2 }))"

    const [repeat] = drawn(inside.replace("work('a')", 'work(`a:${n}`)'), running, [
      ['a:1', 0, 1, 'failed'],
      ['a:2', 2]
    ])

    expect(repeat?.visits?.map(visit => reading(visit.nodes).taken)).toEqual([[], []])

    const tapped =
      "yield* Effect.ignore(work('a').pipe(Effect.tapError(() => Effect.gen(function* () { yield* work('notify'); if (x) yield* work('page') }))))"

    expect(read(tapped, ['notify', 2, 3])).toEqual(['any failure'])
    expect(read(tapped, ['notify', 2, 3], ['z', 4])).toEqual(['any failure', 'goes on'])

    const tappedBeside =
      "yield* Effect.ignore(work('a').pipe(Effect.tapError(() => Effect.all([Effect.gen(function* () { yield* work('n1'); yield* work('n2') }), work('n3')], { concurrency: 'unbounded' }))))"

    const beside: Happened[] = [
      ['n1', 2, 3],
      ['n3', 2, 3]
    ]

    expect(read(tappedBeside, ...beside)).toEqual(['any failure'])
    expect(read(tappedBeside, ...beside, ['n2', 4, 5])).toEqual(['any failure', 'goes on'])
    expect(
      read(
        "yield* Effect.ignore(Effect.all([work('a').pipe(Effect.catch(() => work('fix'))), work('b')], { concurrency: 'unbounded' }))",
        ['b', 0, 1, 'failed']
      )
    ).toEqual(['goes on'])
  })

  it('leaves a wrapper with the failure a tap inside it went on with', () => {
    const tapped = "work('build').pipe(Effect.tapError(() => work('notify')))"

    const failing =
      "work('build').pipe(Effect.catch(() => Effect.gen(function* () { yield* work('notify'); yield* Effect.fail(new Broke({})) })))"

    const steps: Happened[] = [
      ['build', 0, 1, 'failed'],
      ['notify', 2, 3]
    ]

    for (const wrap of outerWrappers)
      for (const inner of [tapped, failing])
        for (const [before, after] of [
          ['', ''],
          ['for (let n = 0; n < 2; n++) {', '}']
        ]) {
          const body = `${before}\n yield* ${wrap(inner)}\n yield* input.svc()\n ${after}`

          expect([
            body,
            lines(drawn(body, running, [...steps, ['own', 4]])).filter(line => line.includes('svc'))
          ]).toEqual([body, ['decided at run time: input.svc: running']])
        }

    for (const wrap of outerWrappers) {
      const body = `yield* ${wrap(`Effect.gen(function* () { yield* ${tapped}; yield* work('report') })`)}\n yield* work('report')`

      expect([body, lines(drawn(body, running, [...steps, ['report', 4]])).at(-2)]).toEqual([
        body,
        'agent report as implementer: running'
      ])
    }
  })

  it('enters a handler past a kept Step that succeeded only where no other callback is ahead', () => {
    for (const callbacks of [
      "{ onFailure: () => work('report'), onSuccess: () => work('report') }",
      "{ onSuccess: () => work('report'), onFailure: () => work('report') }"
    ])
      for (const [how, taken] of [
        ['failed', 'onFailure'],
        [undefined, 'onSuccess']
      ] as const) {
        const built: Happened = how === undefined ? ['child built', 0, 2] : ['child built', 0, 2, how]

        expect(
          reading(
            drawn(
              `${keeping()}\n yield* call('built', build).pipe(Effect.matchEffect(${callbacks}))`,
              running,
              [['wait approved', 0, 1], built, ['report', 3]],
              [won('gate', 'approved', 1, {}, { built: ['built'] })]
            )
          ).taken
        ).toEqual([taken])
      }
  })

  it('weighs an item or path that failed by what takes it around the list', () => {
    expect(
      lines(
        drawn(
          `yield* Effect.exit(Effect.all([
            Effect.gen(function* () { yield* work('build'); yield* Effect.exit(Effect.gen(function* () { yield* work('s'); yield* work('build') })) }),
            work('report')
          ], { concurrency: 'unbounded' }))`,
          completed(''),
          [
            ['build', 0, 1, 'failed'],
            ['report', 0, 1, 'stopped']
          ]
        )
      ).filter(line => line.startsWith('agent build'))
    ).toEqual(['agent build as implementer: failed', 'agent build as implementer: not taken'])

    expect(
      reading(
        drawn(
          `yield* Effect.forEach(input.ts, t => Effect.gen(function* () {
            if (x) yield* work(\`build:\${t}\`)
            else { yield* work(\`prep:\${t}\`); yield* Effect.exit(work(\`build:\${t}\`)) }
          })).pipe(Effect.catch(() => Effect.void))`,
          completed(''),
          [['build:A', 0, 1, 'failed']]
        )
      ).taken
    ).toEqual(['x', 'any failure'])
  })

  it('reads an earlier item or path, run one after another, by what it skipped', () => {
    const item = (name: string) => `Effect.gen(function* () {
      if (x) { yield* work(${name.replace('NAME', 'a')}); yield* work(${name.replace('NAME', 'deep')}) }
      else yield* work(${name.replace('NAME', 'a')})
    })`

    const listed = `yield* Effect.forEach(input.ts, t => ${item('`NAME:${t}`')})`

    const [list] = drawn(listed, running, [
      ['a:A', 0, 1],
      ['a:B', 2]
    ])

    expect(list?.visits?.map(visit => reading(visit.nodes).taken)).toEqual([['else'], ['x']])
    expect(
      reading(
        drawn(`yield* Effect.all([${item("'NAME'")}, work('b')])`, running, [
          ['a', 0, 1],
          ['b', 2]
        ])
      ).taken
    ).toEqual(['else'])
    expect(
      reading(
        drawn(`yield* Effect.all([${item("'NAME'")}, work('b')], { concurrency: 'unbounded' })`, running, [
          ['a', 0, 1],
          ['b', 2]
        ])
      ).taken
    ).toEqual(['x'])
  })

  it('gets to a path after others by the least they can have skipped', () => {
    expect(
      lines(
        drawn(
          `yield* Effect.all([
            Effect.gen(function* () {
              if (x) { yield* work('a'); yield* work('d1'); yield* work('d2') }
              else yield* work('a')
            }),
            work('b')
          ])
          yield* work('b')`,
          running,
          [
            ['a', 0, 1],
            ['b', 2]
          ]
        )
      ).filter(line => line.startsWith('agent b'))
    ).toEqual(['agent b as implementer: running', 'agent b as implementer: upcoming'])
  })

  it('leaves paths by the failure of one with what each had placed and asked for', () => {
    const tried = (paths: string, options: string, handler: string) =>
      `yield* Effect.all([${paths}]${options}).pipe(Effect.catchTag('StepFailed', () => work('${handler}')))`

    const unbounded = ", { concurrency: 'unbounded' }"

    expect(
      lines(
        drawn(
          tried(
            `Effect.gen(function* () {
              yield* work('q')
              yield* Effect.gen(function* () { yield* work('r'); yield* work('q') }).pipe(Effect.orElseSucceed(() => 1))
            }), work('s')`,
            unbounded,
            'h'
          ),
          running,
          [
            ['q', 0, 1, 'failed'],
            ['s', 0, 1, 'failed'],
            ['h', 2]
          ]
        )
      ).filter(line => /^agent [qs]/u.test(line))
    ).toEqual(['agent q as implementer: failed', 'agent q as implementer: not taken', 'agent s as implementer: failed'])

    expect(
      reading(
        drawn(
          tried(
            "work('p'), Effect.gen(function* () { if (x) { yield* work('r'); yield* work('p') }\n yield* work('r') })",
            '',
            'h'
          ),
          running,
          [
            ['p', 0, 1],
            ['r', 2, 3, 'failed'],
            ['h', 4]
          ]
        )
      ).taken
    ).toEqual(['StepFailed', 'x'].toSorted().toReversed())

    expect(
      lines(
        drawn(
          `${keeping()}
          ${tried("Effect.gen(function* () { yield* work('a'); yield* call('built', build) }), work('b')", unbounded, 'h')}`,
          running,
          [
            ['wait approved', 0, 1],
            ['child built', 0, 2],
            ['a', 3, 4],
            ['b', 3, 6, 'failed'],
            ['h', 7]
          ],
          [won('gate', 'approved', 1, {}, { built: ['built'] })]
        )
      ).filter(line => line.startsWith('call built'))
    ).toEqual(Array(2).fill('call built a Loop decided at run time: succeeded'))
  })

  it('goes from a failed item of a sequential list into the handler around it', () => {
    const twice: Happened[] = [
      ['build', 0, 1, 'failed'],
      ['build', 2]
    ]

    expect(
      reading(
        drawn(
          "yield* Effect.forEach(input.ts, t => work('build')).pipe(Effect.catch(() => work('build')))",
          running,
          twice
        )
      )
    ).toMatchObject({ taken: ['any failure'], counts: [1] })
  })

  it("fills in a list's run-time parts in the item the Run is in", () => {
    const around = (before: string, after: string) =>
      `yield* Effect.forEach(input.ts, t => Effect.gen(function* () {
        ${before}
        yield* work(\`build:\${t}\`)
        ${after}
      }))`

    const parts = (body: string, run: ReturnedRun, ...steps: Happened[]) => {
      const [list] = drawn(body, run, steps)

      return list?.visits?.map(visit => [
        visit.label,
        lines(visit.nodes).filter(line => /^u\d|not in the outline/u.test(line))
      ])
    }

    const plain = around('yield* input.prep(t)', 'yield* input.fin(t)')
    const u1: Happened = ['u1', 0, 1]
    const A: Happened = ['build:A', 2, 3]
    const u2: Happened = ['u2', 4, 5]

    expect(parts(plain, running, u1, A, u2)).toEqual([['A', ['u1: succeeded', 'u2: succeeded']]])
    expect(parts(plain, running, u1, A, ['u2', 4])).toEqual([['A', ['u1: succeeded', 'u2: running']]])

    for (const kind of ['', 'activity ', 'wait '])
      expect(
        parts(
          plain,
          completed(''),
          [`${kind}u1`, 0, 1],
          A,
          [`${kind}u2`, 4, 5],
          [`${kind}u3`, 6, 7],
          ['build:B', 8, 9],
          [`${kind}u4`, 10, 11]
        )
      ).toEqual([
        ['A', ['u1: succeeded', 'u2: succeeded', 'u3: succeeded']],
        ['B', ['u4: succeeded']]
      ])

    const optional = around('if (x) yield* input.prep(t)', 'if (y) yield* input.fin(t)')

    expect(parts(optional, completed(''), A, u2)).toEqual([['A', ['u2: succeeded']]])

    const looped = `yield* Effect.forEach(input.ts, t => Effect.gen(function* () {
        yield* input.prep(t)
        while (x) { yield* work(\`build:\${t}\`); yield* work('check') }
        yield* input.fin(t)
      }))`

    expect(parts(looped, running, u1, A, u2)?.length).toBe(1)

    const concurrent = `yield* Effect.forEach(input.ts, t => Effect.gen(function* () {
        yield* Effect.result(Effect.gen(function* () { yield* input.svc(t); yield* work(\`b:\${t}\`) }))
        yield* input.after(t)
      }), { concurrency: 'unbounded' })`

    expect(
      parts(
        concurrent,
        completed(''),
        ['u1', 0, 1],
        ['u2', 0, 1],
        ['u3', 0, 1],
        ['b:A', 2, 3],
        ['b:B', 2, 3],
        ['b:C', 2, 3],
        ['u4', 4, 5],
        ['u5', 4, 5],
        ['u6', 4, 5]
      )?.length
    ).toBe(3)
  })

  it("tells a list's items apart in a repeat by the earliest part of their names that no loop's round is", () => {
    const visits = (body: string, ...names: string[]) => {
      const [repeat] = drawn(
        body,
        running,
        names.map((name, index) => [name, index * 2, index * 2 + 1] as const)
      )

      return repeat?.visits?.map(visit =>
        visit.nodes.find(node => node.kind === 'many')?.visits?.map(item => item.label)
      )
    }

    const loop = (inside: string) => `while (true) { ${inside} }`
    const mrs = (inside: string) => `yield* Effect.forEach(input.mrs, mr => Effect.gen(function* () { ${inside} }))`

    expect(
      visits(
        loop(mrs('for (let attempt = 1; attempt < 3; attempt++) yield* work(`fix:${mr}:${attempt}`)')),
        'fix:12:1',
        'fix:12:2',
        'fix:13:1',
        'fix:13:2'
      )
    ).toEqual([['12', '13']])
    expect(
      visits(
        loop(mrs('while (true) { attempt++; yield* work(`fix:${mr}:${attempt}`) }')),
        'fix:12:1',
        'fix:12:2',
        'fix:13:1',
        'fix:13:2'
      )
    ).toEqual([['12', '13']])
    expect(
      visits(
        loop(mrs("for (const kind of ['lint', 'test']) yield* work(`check:${mr}:${kind}`)")),
        'check:a:lint',
        'check:a:test',
        'check:b:lint',
        'check:b:test'
      )
    ).toEqual([['a', 'b']])
    expect(
      visits(
        loop(mrs('yield* Effect.forEach(mr.tasks, task => work(`build:${mr}:${task}`))')),
        'build:A:x',
        'build:A:y',
        'build:B:x'
      )
    ).toEqual([['A', 'B']])

    expect(
      visits(
        loop(mrs('for (let attempt = 1; attempt < 3; attempt++) yield* work(`fix:${attempt}:${mr}`)')),
        'fix:1:12',
        'fix:2:12',
        'fix:1:13'
      )
    ).toEqual([['12', '13']])
    expect(
      visits(
        loop(
          'yield* Effect.forEach(wave, task => work(`build:${wave.id}:${task}`))\n for (const task of wave) yield* work(`merge:${task}`)'
        ),
        'build:x:A',
        'build:x:B',
        'merge:A',
        'build:y:A'
      )
    ).toEqual([['A', 'B'], ['A']])

    for (const beside of ['for (const task of wave) yield* work(`merge:${task}`)', 'yield* work(`merge:${task}`)'])
      expect(
        visits(
          loop(`yield* Effect.forEach(wave, task => work(\`build:\${task}\`))\n ${beside}`),
          'build:A',
          'build:B',
          'merge:A'
        )
      ).toEqual([['A', 'B']])

    expect(
      visits(
        loop(mrs('yield* work(`note:${mr.iid}`)\n yield* work(`fix:${mr.iid}:${mr.slug}`)')),
        'note:12',
        'fix:12:x',
        'note:13',
        'fix:13:y'
      )
    ).toEqual([['12', '13']])
  })

  it('reads a name by the winner of its `first` whatever lies between', () => {
    const { steps, record } = passed('commented', 0)
    const test = "if (a._tag === 'approved') yield* work('reply')\n else yield* work('reply')"
    const other = "yield* first('other', { x: wait('x'), y: wait('y') })"

    const read = (body: string, ...more: Happened[]) =>
      reading(drawn(`const ${gate('a')}\n ${body}`, running, [...steps, ...more, ['reply', 9]], [record])).taken

    expect(read(`if (input.q) ${other}\n ${test}`)).toEqual(['else'])
    expect(read(`for (let n = 0; n < 2; n++) { ${test} }`)).toEqual(['else'])
    expect(
      read(`yield* work('build').pipe(Effect.catch(() => Effect.gen(function* () { ${test} })))`, [
        'build',
        3,
        4,
        'failed'
      ])
    ).toEqual(['any failure', 'else'])
    expect(
      read(
        `yield* work('build').pipe(Effect.matchEffect({ onFailure: () => Effect.void, onSuccess: () => Effect.gen(function* () { ${test} }) }))`,
        ['build', 3, 4]
      )
    ).toEqual(['onSuccess', 'else'])
    expect(
      reading(
        drawn(
          `let a
          yield* Effect.gen(function* () { ${gate('a')}\n yield* work('s') }).pipe(
            Effect.catch(() => Effect.gen(function* () { ${test} }))
          )`,
          running,
          [...steps, ['s', 3, 4, 'failed'], ['reply', 9]],
          [record]
        )
      ).taken
    ).toEqual(['any failure', 'else'])
    expect(
      reading(
        drawn(
          `let a
          for (let n = 0; n < 2; n++) { ${gate('a')} }
          ${test}`,
          running,
          [...steps, ['reply', 9]],
          [record]
        )
      ).taken
    ).toEqual(['else'])
    expect(
      reading(
        drawn(
          `let a
          for (let n = 1; n < 3; n++) {
            if (n === 1) ${gate('a')}
            yield* work(\`w:\${n}\`)
          }
          ${test}`,
          running,
          [...steps, ['w:1', 2, 3], ['w:2', 4, 5], ['reply', 9]],
          [record]
        )
      ).taken
    ).toEqual(['else'])
  })

  it('reads a name by the latest `first` it was given, in a branch or a round', () => {
    const a = passed('commented', 0)
    const b = passed('approved', 4, ':2')
    const ends = "if (next._tag === 'commented') return { status: 'done' }\n else return { status: 'done' }"

    expect(
      reading(
        drawn(
          `let ${gate('next')}
          while (next._tag === 'commented') { yield* work('reply'); ${gate('next', ':2')} }
          ${ends}`,
          completed('done'),
          [...a.steps, ['reply', 2, 3], ...b.steps],
          [a.record, b.record]
        )
      ).taken
    ).toEqual(['else'])

    const first = passed('approved', 0)

    for (const body of [
      `let ${gate('next')}\n if (again) { ${gate('next', ':2')} }\n ${ends}`,
      `let next = undefined\n if (go) { ${gate('next')} }\n ${ends}`,
      `const next = go ? yield* first('gate', { approved: wait('approved'), commented: wait('commented') }) : undefined\n ${ends}`
    ])
      expect([
        body,
        reading(drawn(body, completed('done'), first.steps, [first.record])).taken.filter(label => label !== 'go')
      ]).toEqual([body, ['else']])
  })

  it('keeps the winner of a `first` through what runs only when it did not settle', () => {
    const { steps, record } = passed('commented', 0)
    const gated = "first('gate', { approved: wait('approved'), commented: wait('commented') })"
    const late = "Effect.succeed({ _tag: 'late' })"

    const bindings = [
      `const a = yield* ${gated}.pipe(Effect.catchTag('WaitTimedOut', () => ${late}))`,
      `const a = yield* ${gated}.pipe(Effect.catchTags({ WaitTimedOut: () => ${late} }))`,
      `const a = yield* ${gated}.pipe(Effect.catch(() => ${late}))`,
      `const a = yield* ${gated}.pipe(Effect.orElseSucceed(() => ({ _tag: 'late' })))`,
      `const a = (yield* ${gated}) ?? { _tag: 'late' }`,
      `let a\n try { a = yield* ${gated} } catch { a = { _tag: 'late' } }`,
      `const a = yield* ${gated}.pipe(Effect.matchEffect({ onSuccess: won => Effect.succeed(won), onFailure: () => ${late} }))`,
      `const a = yield* ${gated}.pipe(Effect.map(won => ({ ...won, at: 1 })))`
    ]

    for (const binding of bindings) {
      const read = (body: string, ...more: Happened[]) =>
        reading(drawn(`${binding}\n yield* work('s')\n ${body}`, running, [...steps, ['s', 3, 4], ...more], [record]))
          .taken

      expect([
        binding,
        read("if (a._tag === 'approved') yield* work('reply')\n else yield* work('reply')", ['reply', 5])
      ]).toEqual([binding, ['else']])
      expect([
        binding,
        read(
          "switch (a._tag) { case 'approved': yield* work('reply'); break; case 'late': yield* work('reply'); break; default: yield* work('reply') }",
          ['reply', 5]
        )
      ]).toEqual([binding, ['default']])
    }
  })

  it('leaves a fallback of a `first` that failed open', () => {
    const timedOut: Happened[] = [
      ['wait approved', 0, 1, 'failed'],
      ['wait commented', 0, 1, 'stopped']
    ]

    const read = (fallback: string, test: string) =>
      reading(
        drawn(
          `const a = yield* first('gate', { approved: wait('approved'), commented: wait('commented') }).pipe(
            Effect.catchTag('WaitTimedOut', () => ${fallback})
          )
          if (${test}) return { status: 'done' }
          else return { status: 'done' }`,
          completed('done'),
          timedOut,
          [won('gate', 'approved', 1, { commented: ['commented'] })]
        )
      ).taken.filter(label => label !== 'WaitTimedOut')

    expect(read("Effect.succeed({ _tag: 'late' })", "a._tag === 'late'")).toEqual(["a._tag === 'late'"])
    expect(read('Effect.void', "a?._tag === 'approved'")).toEqual(['else'])
  })

  it("wraps the Effect of `run` itself, and a defined Step's, as one it yields", () => {
    const loop = (pipe: string, body: string) => `Effect.gen(function* () { ${body} }).pipe(${pipe})`
    const builds = "yield* work('build')\n yield* work('verify')\n return { status: 'done' }"

    const overlay = (run: string, steps: readonly Happened[]) => [
      reading(drawnAs(run, running, steps)),
      reading(
        drawn(
          'yield* green()',
          running,
          steps.map(([name, from, to, how]): Happened => [`green#1/${name}`, from, to, how]),
          [],
          `const green = step('green', { run: () => ${run} })`
        )
      )
    ]

    for (const callbacks of [
      "{ onFailure: () => Effect.as(work('report'), { status: 'bad' }), onSuccess: () => Effect.as(work('report'), { status: 'good' }) }",
      "{ onSuccess: () => Effect.as(work('report'), { status: 'good' }), onFailure: () => Effect.as(work('report'), { status: 'bad' }) }"
    ]) {
      const run = loop(`Effect.matchEffect(${callbacks})`, builds)

      const went: Happened[] = [
        ['build', 0, 1],
        ['verify', 2, 3],
        ['report', 4]
      ]

      for (const read of overlay(run, went)) expect([run, read.taken]).toEqual([run, ['onSuccess']])

      for (const read of overlay(run, [
        ['build', 0, 1, 'failed'],
        ['report', 2]
      ]))
        expect([run, read.taken]).toEqual([run, ['onFailure']])
    }

    const matched = loop(
      "Effect.matchEffect({ onFailure: () => Effect.gen(function* () { yield* work('report'); return { status: 'bad' } }), onSuccess: () => Effect.gen(function* () { yield* work('report'); return { status: 'good' } }) })",
      builds
    )

    expect(
      reading(
        drawnAs(matched, completed('good'), [
          ['build', 0, 1],
          ['verify', 2, 3],
          ['report', 4, 5]
        ])
      )
    ).toMatchObject({ taken: ['onSuccess'], ends: ['end good'] })
    expect(
      reading(
        drawnAs(matched, completed('bad'), [
          ['build', 0, 1, 'failed'],
          ['report', 4, 5]
        ])
      )
    ).toMatchObject({ taken: ['onFailure'], ends: ['end bad'] })

    expect(
      reading(
        drawnAs(
          loop("Effect.matchEffect({ onFailure: () => work('report'), onSuccess: Effect.succeed })", builds),
          completed('done'),
          [
            ['build', 0, 1],
            ['verify', 2, 3]
          ]
        )
      )
    ).toMatchObject({ taken: [], ends: ['end done'] })
    expect(
      lines(
        drawnAs(
          loop(
            "Effect.matchEffect({ onFailure: input.recover, onSuccess: () => Effect.succeed({ status: 'good' }) })",
            builds
          ),
          completed('bad'),
          [['build', 0, 1, 'failed']]
        )
      )
    ).toContain('end decided at run time: succeeded')

    const early = loop(
      "Effect.matchEffect({ onFailure: () => work('fix'), onSuccess: () => work('ship') })",
      "yield* work('build')\n if (input.q) return { status: 'q' }\n yield* work('test')\n return { status: 'done' }"
    )

    expect(
      reading(
        drawnAs(early, running, [
          ['build', 0, 1, 'failed'],
          ['fix', 2]
        ])
      ).taken
    ).toEqual(['onFailure'])
    expect(lines(drawnAs(early, running, []))).not.toContain('branch: upcoming')

    for (const [pipe, status, label, end] of [
      ["Effect.orElseSucceed(() => ({ status: 'lost' }))", 'lost', 'goes on', 'end lost'],
      [
        "Effect.match({ onFailure: () => ({ status: 'lost' }), onSuccess: () => ({ status: 'won' }) })",
        'lost',
        'onFailure',
        'end lost'
      ],
      ['Effect.ignore', '', 'goes on', 'end']
    ] as const) {
      const run = loop(pipe, builds)

      expect([
        pipe,
        reading(
          drawnAs(run, status === '' ? { status: 'completed', output: null } : completed(status), [
            ['build', 0, 1, 'failed']
          ])
        )
      ]).toMatchObject([pipe, { taken: [label], ends: [end] }])
    }

    expect(
      reading(
        drawnAs(loop("Effect.orElseSucceed(() => ({ status: 'lost' }))", builds), completed('done'), [
          ['build', 0, 1],
          ['verify', 2, 3]
        ])
      )
    ).toMatchObject({ taken: [], ends: ['end done'] })
  })

  it('takes a list or paths for one after another only where the code surely runs them so', () => {
    const body = 'Effect.gen(function* () { yield* work(`b:${t}`); yield* work(`r:${t}`) })'

    const ahead = (text: string, after = '') =>
      lines(
        drawn(
          text,
          running,
          [
            ['b:A', 0],
            ['b:B', 0]
          ],
          [],
          after
        )
      ).filter(line => line.includes('r:${t}') && line.endsWith('not taken'))

    for (const text of [
      `let n = 1\n if (input.x) n = 4\n yield* Effect.forEach(input.ts, t => ${body}, { concurrency: n })`,
      `let opts = { concurrency: 1 }\n if (input.x) opts = { concurrency: 4 }\n yield* Effect.forEach(input.ts, t => ${body}, opts)`,
      `const opts = {}\n opts.concurrency = 4\n yield* Effect.forEach(input.ts, t => ${body}, opts)`,
      `yield* Effect.forEach(input.ts, t => Effect.forkChild(${body}))`,
      `yield* Effect.forEach(input.ts, t => ${body}.pipe(Effect.forkChild))`,
      `yield* Effect.all(input.ts.map(t => Effect.forkChild(${body})))`,
      `yield* Effect.all(yield* Effect.forEach(input.ts, t => ${body}, { concurrency: 'unbounded' }))`,
      // Even where the reader calls it sequential, the journal tells otherwise.
      `yield* Effect.forEach(input.ts, t => ${body})`
    ]) {
      const [list] = drawn(text, running, [
        ['b:A', 0],
        ['b:B', 0]
      ])

      expect([text, ahead(text)]).toEqual([text, []])
      expect([text, list?.visits?.map(visit => visit.nodes.at(-1)?.state)]).toEqual([text, ['upcoming', 'upcoming']])
    }
  })

  it('orders only the list whose items Effect.all runs, not one that runs before it', () => {
    const nodes = drawn(
      `yield* Effect.all((yield* Effect.forEach(input.ts, t => Effect.gen(function* () {
        yield* work(\`plan:\${t}\`)
        yield* work(\`review:\${t}\`)
      }), { concurrency: 'unbounded' })).map(p => work(\`ship:\${p}\`)))`,
      running,
      [
        ['plan:A', 0],
        ['plan:B', 0, 1],
        ['review:B', 2]
      ]
    )

    expect(nodes[0]?.visits?.map(visit => visit.nodes[1]?.state)).toEqual(['upcoming', 'running'])
  })

  const built = won('gate', 'approved', 1, {}, { built: ['built'] })

  it('waits for a kept Step in no `first` that also asks for another', () => {
    const waiting = (entries: string) =>
      lines(
        drawn(
          `${keeping()}\n yield* work('v')\n yield* first('gate:2', { ${entries} }, { keep: ['built'] })`,
          running,
          [
            ['wait approved', 0, 1],
            ['child built', 0],
            ['v', 2, 3]
          ],
          [built]
        )
      ).filter(line => line.startsWith('first gate:2'))

    expect(waiting("approved: wait('approved:2'), built: call('built', build)")).toEqual(['first gate:2: upcoming'])
    expect(waiting("built: call('built', build)")).toEqual(['first gate:2: running'])
  })

  it('asks again on no side that ends the Run, in a round it went on from', () => {
    const [repeat] = drawn(
      `while (true) {
        n++
        const next = yield* first(\`gate:\${n}\`, { approved: wait(\`approved:\${n}\`), built: call(\`built:\${n}\`, build) }, { keep: ['built'] })
        if (next._tag === 'approved') { yield* call(\`built:\${n}\`, build); return { status: 'done' } }
        yield* work(\`rest:\${n}\`)
      }`,
      running,
      [
        ['wait approved:1', 0, 1],
        ['child built:1', 0, 2],
        ['wait approved:2', 4]
      ],
      [won('gate:1', 'approved', 1, {}, { built: ['built:1'] })]
    )

    expect(repeat?.visits?.map(visit => reading(visit.nodes).taken)).toEqual([[], []])
  })

  it('asks again past a `first` only once it settled', () => {
    expect(
      lines(
        drawn(
          `${keeping()}
          yield* first('gate:2', { approved: wait('approved:2'), commented: wait('commented:2') })
          yield* call('built', build)`,
          running,
          [
            ['wait approved', 0, 1],
            ['child built', 0, 2],
            ['wait approved:2', 3],
            ['wait commented:2', 3]
          ],
          [built]
        )
      ).at(-2)
    ).toBe('call built a Loop decided at run time: upcoming')
  })

  it('asks again past a tried part only after what its success runs', () => {
    expect(
      lines(
        drawn(
          `${keeping()}
          yield* Effect.matchEffect(work('a'), { onFailure: () => Effect.void, onSuccess: () => work('ship') })
          yield* call('built', build)`,
          running,
          [
            ['wait approved', 0, 1],
            ['child built', 0, 2],
            ['a', 3, 4]
          ],
          [built]
        )
      ).filter(line => line.startsWith('call built') || line.includes('ship'))
    ).toEqual([
      'call built a Loop decided at run time: succeeded',
      'agent ship as implementer: upcoming',
      'call built a Loop decided at run time: upcoming'
    ])
  })

  it('fails with the Step that failed, not with one that stopped', () => {
    expect(
      reading(
        drawn(
          `yield* Effect.all([
            work('a').pipe(Effect.catchTag('StepFailed', () => Effect.fail(new First({})))),
            work('b').pipe(Effect.catchTag('StepFailed', () => Effect.fail(new Second({}))))
          ], { concurrency: 'unbounded' })`,
          failed,
          [
            ['a', 0, undefined, 'stopped'],
            ['b', 0, 1, 'failed']
          ]
        )
      ).ends
    ).toEqual(['end failing Second'])
  })

  it('reads a name it cannot follow against the `first` right before it, and no Step further on', () => {
    const { steps, record } = passed('commented', 0)
    const test = "if (next._tag === 'approved') yield* work('reply')\n else yield* work('reply')"

    const read = (inside: string, ...more: Happened[]) =>
      reading(
        drawn(
          `yield* first('gate', { approved: wait('approved'), commented: wait('commented') }).pipe(
            Effect.flatMap(next => Effect.gen(function* () { ${inside} }))
          )`,
          running,
          [...steps, ...more, ['reply', 9]],
          [record]
        )
      ).taken

    const s: Happened = ['s', 3, 4]

    expect(read(test)).toEqual(['else'])
    expect(read(`yield* work('s')\n ${test}`, s)).toEqual(["next._tag === 'approved'"])
    expect(read(`if (x) { ${test} }`)).toEqual(['x', 'else'])
    expect(read(`if (x) { yield* work('s')\n ${test} }`, s)).toEqual(['x', "next._tag === 'approved'"])

    const a = passed('approved', 0)
    const b = passed('commented', 3, ':2')

    expect(
      reading(
        drawn(
          `yield* first('gate', { approved: wait('approved'), commented: wait('commented') })
          if (x) yield* first('gate:2', { approved: wait('approved:2'), commented: wait('commented:2') }).pipe(
            Effect.flatMap(next => Effect.gen(function* () { ${test} }))
          )`,
          running,
          [...a.steps, ...b.steps, ['reply', 9]],
          [a.record, b.record]
        )
      ).taken
    ).toEqual(['x', 'else'])
  })

  it('takes a kept Step as asked again only from when it was kept', () => {
    expect(
      reading(
        drawn(
          `if (x) { yield* work('c'); yield* work('a') }
          else { yield* call('built', build); yield* work('a') }
          ${keeping()}`,
          running,
          [
            ['a', 0, 1],
            ['wait approved', 2, 3],
            ['child built', 2]
          ],
          [won('gate', 'approved', 3, {}, { built: ['built'] })]
        )
      ).taken
    ).toEqual(['x'])
  })

  it('reads a name as holding no winner of what then failed', () => {
    const { steps, record } = passed('approved', 0)

    const read = (how: 'failed' | undefined, handler: string, ...more: Happened[]) =>
      reading(
        drawn(
          `const a = yield* Effect.gen(function* () {
            const won = yield* first('gate', { approved: wait('approved'), commented: wait('commented') })
            yield* work('s')
            return won
          }).pipe(Effect.catch(() => ${handler}))
          if (a?._tag === 'approved') yield* work('reply')
          else yield* work('reply')`,
          running,
          [...steps, how === undefined ? ['s', 2, 3] : ['s', 2, 3, how], ...more, ['reply', 6]],
          [record]
        )
      ).taken

    expect(read(undefined, 'Effect.void')).toEqual(["a?._tag === 'approved'"])
    expect(read('failed', 'Effect.void')).toEqual(['any failure', 'else'])
    expect(read('failed', "Effect.asVoid(work('fix'))", ['fix', 4, 5])).toEqual(['any failure', 'else'])
  })

  it('waits past a tried part before in the handler of a failure no Step shows', () => {
    expect(
      lines(
        drawn(
          `${keeping()}
          yield* work('note').pipe(Effect.catch(() => call('built', build)))
          yield* call('built', build)`,
          running,
          [
            ['wait approved', 0, 1],
            ['child built', 0],
            ['note', 2, 3]
          ],
          [built]
        )
      ).filter(line => line.startsWith('call built') || line.startsWith('any failure'))
    ).toEqual([
      'call built a Loop decided at run time: running',
      'any failure:',
      'call built a Loop decided at run time: not taken',
      'call built a Loop decided at run time: running'
    ])
  })

  it('goes on past a wrapper with the failure of the entry that won, not of one that lost', () => {
    const read = (how?: 'failed') =>
      reading(
        drawn(
          `yield* Effect.ignore(first('gate', {
            a: work('a'),
            b: Effect.gen(function* () { yield* work('b1'); yield* work('b2'); yield* work('b3') })
          }))
          yield* work('z')`,
          running,
          [
            how === undefined ? ['a', 0, 5] : ['a', 0, 5, how],
            ['b1', 0, 1],
            ['b2', 2, 3],
            ['b3', 4, 5, 'stopped'],
            ['z', 6]
          ],
          [won('gate', 'a', 5, { b: ['b1', 'b2', 'b3'] })]
        )
      ).taken

    expect(read('failed')).toEqual(['goes on'])
    expect(read()).toEqual([])
  })

  it('takes no handler in silence that must ask for a Step, or that one around it can have taken for it', () => {
    const read = (body: string, run: ReturnedRun, ...steps: Happened[]) =>
      reading(drawn(`${body}\n yield* work('next')`, run, steps)).taken

    const build: Happened = ['build', 0, 1, 'failed']

    for (const wrap of ['Effect.ignore', 'Effect.result', 'Effect.exit', 'Effect.option'])
      for (const handled of [
        "work('build').pipe(Effect.catchTag('QuestionRefused', () => work('fix')))",
        "work('build').pipe(Effect.catchTags({ A: () => work('f1'), B: () => work('f2') }))"
      ]) {
        const body = `yield* ${wrap}(${handled})`

        expect([body, read(body, running, build, ['next', 2])]).toEqual([body, ['goes on']])
        expect([body, read(body, completed('done'), build, ['next', 2, 3])]).toEqual([body, ['goes on']])
      }

    const lone = "yield* work('build').pipe(Effect.catchTag('QuestionRefused', () => work('fix')))"

    expect(read(lone, running, build, ['next', 2])).toEqual([])

    for (const open of [
      "yield* Effect.ignore(work('build').pipe(Effect.catchTag('A', () => Effect.void)))",
      "yield* Effect.ignore(work('build').pipe(Effect.catchTags({ A: () => Effect.void, B: () => work('fix') })))"
    ])
      expect([open, read(open, running, build, ['next', 2])]).toEqual([open, []])

    const s1: Happened = ['s1', 0, 1]
    const failing = "Effect.gen(function* () { yield* work('s1'); return yield* Effect.fail(new Broke({})) })"

    for (const [outer, label] of [
      ['Effect.ignore(INNER)', 'goes on'],
      ['INNER.pipe(Effect.catch(() => Effect.void))', 'any failure'],
      ["INNER.pipe(Effect.catchTag('Broke', () => Effect.void))", 'Broke']
    ] as const) {
      const body = `yield* ${outer.replace('INNER', `${failing}.pipe(Effect.catchTag('StepFailed', () => Effect.void))`)}`

      expect([body, read(body, running, s1, ['next', 2])]).toEqual([body, [label]])
    }

    const broke = "yield* Effect.ignore(work('s1').pipe(Effect.catchTag('Broke', () => work('fix'))))"

    expect(read(broke, running, ['s1', 0, 1, 'failed'], ['next', 2])).toEqual(['goes on'])
  })

  it('takes a handler in silence inside a wrapper once the Run went on past the part that holds it', () => {
    const ignored = (inner: string) => `yield* Effect.ignore(Effect.gen(function* () { ${inner} }))`
    const caught = (name: string) => `yield* work(${name}).pipe(Effect.catchTag('A', () => Effect.void))`

    const branched = ignored(`if (input.x) { ${caught("'build'")} }\n yield* work('s2')`)

    expect(
      reading(
        drawn(branched, running, [
          ['build', 0, 1, 'failed'],
          ['s2', 2]
        ])
      ).taken
    ).toEqual(['input.x', 'A'])

    const visitsOf = (nodes: readonly RunOutlineNode[]): RunOutlineNode['visits'] =>
      nodes.flatMap(node => [node, ...(node.tried ?? [])]).find(node => node.kind === 'repeat' || node.kind === 'many')
        ?.visits

    const repeat = visitsOf(
      drawn(ignored(`for (let n = 1; n < 3; n++) { ${caught('`build:${n}`')} }`), running, [
        ['build:1', 0, 1, 'failed'],
        ['build:2', 2]
      ])
    )

    expect(repeat?.map(visit => reading(visit.nodes).taken)).toEqual([['A'], []])

    const listed = ignored(
      `yield* Effect.forEach(input.ts, t => work(\`build:\${t}\`).pipe(Effect.catchTag('A', () => Effect.void)))`
    )

    const list = visitsOf(
      drawn(listed, running, [
        ['build:A', 0, 1, 'failed'],
        ['build:B', 2]
      ])
    )

    expect(list?.map(visit => reading(visit.nodes).taken)).toEqual([['A'], []])
  })

  it('reads only the side a Run took for a failure that leaves a tried part', () => {
    const read = (body: string, run: ReturnedRun, ...steps: Happened[]) => reading(drawn(body, run, steps)).taken
    const build: Happened = ['build', 0, 1]

    for (const [inner, side] of [
      ["if (input.x) yield* work('build'); else yield* Effect.fail(new Broke({}))", 'input.x'],
      ["yield* (input.x ? work('build') : Effect.fail(new Broke({})))", 'input.x'],
      [
        "switch (input.x) { case 'a': yield* work('build'); break; default: yield* Effect.fail(new Broke({})) }",
        "input.x is 'a'"
      ]
    ] as const)
      for (const outer of [
        (gen: string) => `Effect.ignore(${gen})`,
        (gen: string) => `${gen}.pipe(Effect.catch(() => Effect.void))`,
        (gen: string) => `${gen}.pipe(Effect.catchTag('Broke', () => Effect.void))`,
        (gen: string) => `Effect.result(${gen})`,
        (gen: string) => `Effect.exit(${gen})`
      ]) {
        const body = `yield* ${outer(`Effect.gen(function* () { ${inner} })`)}\n yield* work('z')`

        expect([body, read(body, running, build, ['z', 2])]).toEqual([body, [side]])
        expect([body, read(body, completed('done'), build, ['z', 2, 3])]).toEqual([body, [side]])

        const shipping = `yield* ${outer(`Effect.gen(function* () { ${inner}\n yield* work('ship') })`)}`

        expect([shipping, lines(drawn(shipping, running, [build])).filter(line => line.includes('ship'))]).toEqual([
          shipping,
          ['agent ship as implementer: upcoming']
        ])
      }
  })

  it('takes no failing end past one the Run returned from, nor past Steps that leave another way out', () => {
    const early = (handler: string) =>
      `Effect.gen(function* () {
        const r = yield* work('build')
        if (r.ok) return { status: 'g' }
        return yield* Effect.fail(new Broke({}))
      }).pipe(${handler})`

    for (const handler of [
      "Effect.catchTag('Broke', () => Effect.gen(function* () { yield* work('fix'); return { status: 'f' } }))",
      "Effect.catchTag('Broke', () => Effect.succeed({ status: 'f' }))"
    ]) {
      const read = reading(drawnAs(early(handler), completed('g'), [['build', 0, 1]]))

      expect([handler, read.taken, read.ends]).toEqual([handler, ['r.ok'], ['end g']])
    }

    const helper = `const attempt = () => Effect.gen(function* () {
      for (let n = 1; n < 3; n++) {
        const r = yield* work(\`try:\${n}\`)
        if (r.ok) return r
      }
      return yield* Effect.fail(new NotConverged({}))
    })`

    for (const wrap of [
      (inner: string) => `${inner}.pipe(Effect.catchTag('NotConverged', () => Effect.void))`,
      (inner: string) => `Effect.ignore(${inner})`
    ]) {
      const body = `yield* ${wrap('attempt()')}\n yield* work('next')`

      expect([
        body,
        reading(
          drawn(
            body,
            running,
            [
              ['try:1', 0, 1],
              ['next', 2]
            ],
            [],
            helper
          )
        ).taken
      ]).toEqual([body, []])
    }

    const straight = `const attempt = () => Effect.gen(function* () {
      const r = yield* work('try')
      if (r.ok) return r
      return yield* Effect.fail(new NotConverged({}))
    })`

    const body = "yield* attempt().pipe(Effect.catchTag('NotConverged', () => Effect.void))\n yield* work('next')"

    expect(reading(drawn(body, running, [['try', 0, 1]], [], straight)).taken).toEqual([])
    expect(
      reading(
        drawn(
          body,
          running,
          [
            ['try', 0, 1],
            ['next', 2]
          ],
          [],
          straight
        )
      ).taken
    ).toEqual([])
  })

  it('marks the failing end a handler taken in silence was taken through', () => {
    const body =
      "yield* Effect.ignore(Effect.gen(function* () { yield* work('s1'); return yield* Effect.fail(new Broke({})) }).pipe(Effect.catchTag('Broke', () => Effect.void)))"

    for (const [run, steps] of [
      [
        completed('done'),
        [
          ['s1', 0, 1],
          ['next', 2, 3]
        ]
      ],
      [
        running,
        [
          ['s1', 0, 1],
          ['next', 2]
        ]
      ]
    ] as const) {
      const read = reading(drawn(`${body}\n yield* work('next')`, run, steps))

      expect([read.taken, read.ends.filter(end => end !== 'end')]).toEqual([['Broke'], ['end failing Broke']])
    }
  })

  it('takes a handler in silence that can return before the Steps nested in it', () => {
    for (const rest of [
      "if (input.y) yield* work('a'); else yield* work('b')",
      "yield* Effect.all([work('a'), work('b')])",
      'for (const t of input.ts) yield* work(`a:${t}`)'
    ]) {
      const handled = `work('build').pipe(Effect.catchTag('StepFailed', () => Effect.gen(function* () { if (input.x) return; ${rest} })))`

      // A Step can fail with another tag than StepFailed, which the wrapper can have taken.
      for (const [body, taken] of [
        [`yield* ${handled}`, ['StepFailed']],
        [`yield* Effect.ignore(${handled})`, []]
      ] as const) {
        const read = reading(
          drawn(`${body}\n yield* work('next')`, running, [
            ['build', 0, 1, 'failed'],
            ['next', 2]
          ])
        ).taken

        expect([body, read]).toEqual([body, taken])
      }
    }
  })

  it('reads no return of a defined Step as one out of the tried part that calls it', () => {
    for (const run of [
      "Effect.gen(function* () { yield* work('g1'); return 1 })",
      "Effect.gen(function* () { const r = yield* work('g1'); if (r.ok) return r; return 2 })"
    ])
      for (const [outer, label] of [
        ["INNER.pipe(Effect.catchTag('StepFailed', () => Effect.void))", 'StepFailed'],
        ['INNER.pipe(Effect.catch(() => Effect.void))', 'any failure'],
        ['Effect.ignore(INNER)', 'goes on']
      ] as const) {
        const body = `yield* ${outer.replace('INNER', "Effect.gen(function* () { yield* green(); yield* work('x') })")}\n yield* work('z')`

        const read = reading(
          drawn(
            body,
            running,
            [
              ['green#1/g1', 0, 1],
              ['activity step/green#1', 1, 1],
              ['x', 2, 3, 'failed'],
              ['z', 4]
            ],
            [],
            `const green = step('green', { run: () => ${run} })`
          )
        )

        expect([run, body, read.taken.filter(taken => taken !== 'r.ok')]).toEqual([run, body, [label]])
      }
  })

  it("goes on to onSuccess from an early return of run's own Effect under a wrapper", () => {
    const early = (rest: string, wrapper: string) =>
      `Effect.gen(function* () {
        const r = yield* work('build')
        if (r.ok) return { status: 'g' }
        ${rest}
      }).pipe(${wrapper})`

    const failing = 'return yield* Effect.fail(new Broke({}))'
    const looped = 'for (let n = 1; n < 3; n++) { yield* work(`try:${n}`) }\n return yield* Effect.fail(new Broke({}))'

    for (const rest of [failing, looped])
      for (const wrapper of [
        "Effect.match({ onFailure: () => ({ status: 'bad' }), onSuccess: () => ({ status: 'good' }) })",
        "Effect.matchEffect({ onFailure: () => Effect.succeed({ status: 'bad' }), onSuccess: () => Effect.succeed({ status: 'good' }) })"
      ]) {
        const read = reading(drawnAs(early(rest, wrapper), completed('good'), [['build', 0, 1]]))

        expect([rest, wrapper, read.taken, read.ends]).toEqual([rest, wrapper, ['onSuccess'], ['end good']])
      }

    for (const [callbacks, first] of [
      ["{ onFailure: () => work('report'), onSuccess: () => work('report') }", 'onFailure'],
      ["{ onSuccess: () => work('report'), onFailure: () => work('report') }", 'onSuccess']
    ] as const) {
      const of = early(failing, `Effect.matchEffect(${callbacks})`)

      for (const run of [running, completed('done')])
        expect([
          callbacks,
          reading(
            drawnAs(of, run, [
              ['build', 0, 1],
              ['report', 2, 3]
            ])
          ).taken
        ]).toEqual([callbacks, [first]])
    }

    const guarded = early(
      "if (input.q) return { status: 'q' }\n yield* work('b')",
      "Effect.matchEffect({ onFailure: () => work('report'), onSuccess: () => work('report') })"
    )

    expect(
      reading(
        drawnAs(guarded, running, [
          ['build', 0, 1],
          ['report', 2]
        ])
      ).taken
    ).not.toContain('onFailure')
  })

  it('hands a winner on by name only where nothing since can have given that name nothing', () => {
    const gated =
      "first(`gate:${n}`, { approved: wait(`approved:${n}`), built: call('built', build) }, { keep: ['built'] })"

    const tested = "if (next?._tag === 'approved') yield* call('built', build)"

    const round1: Happened[] = [
      ['wait approved:1', 0, 1],
      ['child built', 0, 2],
      ['fix:1', 3, 4]
    ]

    const record = won('gate:1', 'approved', 1, {}, { built: ['built'] })

    const rounds = (visits: readonly { nodes: readonly RunOutlineNode[] }[] | undefined) =>
      visits?.map(visit => reading(visit.nodes).taken.filter(label => label !== 'input.x'))

    for (const body of [
      `for (let n = 1; n < 3; n++) {
        const next = input.x ? yield* ${gated} : undefined
        ${tested}
        yield* work(\`fix:\${n}\`)
      }`,
      `for (let n = 1; n < 3; n++) {
        const next = input.x && (yield* ${gated})
        ${tested}
        yield* work(\`fix:\${n}\`)
      }`,
      `for (let n = 1; n < 3; n++) {
        let next
        if (input.x) next = yield* ${gated}
        ${tested}
        yield* work(\`fix:\${n}\`)
      }`,
      `let next
      for (let n = 1; n < 3; n++) {
        next = undefined
        if (input.x) next = yield* ${gated}
        ${tested}
        yield* work(\`fix:\${n}\`)
      }`
    ]) {
      const [repeat] = drawn(body, running, [...round1, ['fix:2', 5]], [record])

      expect([body, rounds(repeat?.visits)]).toEqual([body, [["next?._tag === 'approved'"], []]])
    }

    const twice = `let next = yield* first('a', { approved: wait('approved'), commented: wait('commented') })
      next = input.x ? yield* first('b', { approved: wait('approved:b'), commented: wait('commented:b') }) : undefined
      if (next?._tag === 'approved') yield* work('reply')
      yield* work('z')`

    const a = passed('approved', 0)

    expect(reading(drawn(twice, running, [...a.steps, ['z', 3]], [a.record])).taken).toEqual([])

    for (const kept of [
      twice.replace(': undefined', ': next'),
      twice.replace(
        "next = input.x ? yield* first('b', { approved: wait('approved:b'), commented: wait('commented:b') }) : undefined",
        "if (input.x) next = yield* first('b', { approved: wait('approved:b'), commented: wait('commented:b') })"
      )
    ])
      expect([kept, reading(drawn(kept, running, [...a.steps, ['reply', 3]], [a.record])).taken]).toEqual([
        kept,
        ["next?._tag === 'approved'"]
      ])

    const outside = `let next
      for (let n = 1; n < 3; n++) {
        if (n === 1) next = yield* first(\`gate:\${n}\`, { approved: wait(\`approved:\${n}\`), commented: wait(\`commented:\${n}\`) })
        if (next?._tag === 'approved') yield* work(\`reply:\${n}\`)
        yield* work(\`fix:\${n}\`)
      }`

    const kept = won('gate:1', 'approved', 1, { commented: ['commented:1'] })

    const [repeat] = drawn(
      outside,
      running,
      [
        ['wait approved:1', 0, 1],
        ['wait commented:1', 0, 1, 'stopped'],
        ['reply:1', 2, 3],
        ['fix:1', 4, 5],
        ['reply:2', 6]
      ],
      [kept]
    )

    expect(repeat?.visits?.map(visit => reading(visit.nodes).taken)).toEqual([
      ['n === 1', "next?._tag === 'approved'"],
      ["next?._tag === 'approved'"]
    ])
  })

  it('reads a name written in a tried part that then failed by the winner it was given', () => {
    const body = `let next
      yield* Effect.gen(function* () {
        next = yield* first('gate', { approved: wait('approved'), built: call('built', build) }, { keep: ['built'] })
        yield* work('reply')
      }).pipe(Effect.ignore)
      if (next?._tag === 'approved') yield* call('built', build)
      yield* work('ship')`

    const steps: Happened[] = [
      ['wait approved', 0, 1],
      ['child built', 0],
      ['reply', 2, 3, 'failed']
    ]

    const record = won('gate', 'approved', 1, {}, { built: ['built'] })
    const read = reading(drawn(body, running, steps, [record]))

    expect(read.taken).toEqual(['goes on', "next?._tag === 'approved'"])

    const ended = `let next
      yield* Effect.gen(function* () {
        next = yield* first('gate', { approved: wait('approved'), commented: wait('commented') })
        yield* work('reply')
      }).pipe(Effect.ignore)
      if (next?._tag === 'approved') return { status: 'done' }
      else return { status: 'done' }`

    const { steps: gated, record: approved } = passed('approved', 0)

    expect(reading(drawn(ended, completed('done'), [...gated, ['reply', 2, 3, 'failed']], [approved])).taken).toEqual([
      'goes on',
      "next?._tag === 'approved'"
    ])
  })
})
