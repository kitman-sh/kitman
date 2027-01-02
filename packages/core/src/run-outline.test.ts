import { describe, expect, test } from 'vitest'
import { goesOn, type LoopOutline, type OutlineNode } from './loop-outline'
import { runGraph, type RunGraphStep } from './run-graph'
import {
  runOutline,
  runOutlineInTurns,
  runOutlineText,
  type ReturnedRun,
  type RunOutlineNode,
  type SettledFirst
} from './run-outline'

const at = (minute: number) => new Date(Date.UTC(2026, 10, 23, 10, minute)).toISOString()

const agent = (name: string, from: number, to?: number, ok = true): RunGraphStep => ({
  kind: 'agent',
  id: `agent_work/${name}`,
  name,
  startedAt: at(from),
  ...(to === undefined ? undefined : { resolved: { at: at(to), ok } }),
  attempts: [
    { id: `${name}-1`, attempt: 1, status: to === undefined ? 'running' : ok ? 'completed' : 'failed', leased: true }
  ]
})

const question = (name: string, from: number): Extract<RunGraphStep, { kind: 'question' }> => ({
  kind: 'question',
  id: `ask/${name}`,
  name,
  startedAt: at(from),
  question: 'open'
})

const activity = (name: string, minute: number, ok = true): RunGraphStep => ({
  kind: 'activity',
  id: name,
  name,
  recordedAt: at(minute),
  ok
})

const launchedClaim = (name: string, minute: number): Extract<RunGraphStep, { kind: 'activity' }> => ({
  kind: 'activity',
  id: `claim/${name}`,
  name: `claim/${name}`,
  recordedAt: at(minute),
  ok: true,
  launched: {}
})

const syncing = (kind: 'agent' | 'activity'): RunGraphStep =>
  kind === 'agent' ? { ...agent('sync:1', 0), id: 'sync/sync:1' } : activity('sync/sync:1', 0, false)

const child = (name: string, from: number): Extract<RunGraphStep, { kind: 'child' }> => ({
  kind: 'child',
  id: `call/${name}`,
  name,
  startedAt: at(from),
  child: { runId: `run-${name}`, loopTitle: 'Review', display: { state: 'running', retried: false } }
})

const step = (fn: string, name: string, more: Partial<Extract<OutlineNode, { kind: 'step' }>> = {}): OutlineNode => ({
  kind: 'step',
  step: fn,
  names: [name],
  at: 'src/loop.ts:1',
  ...more
})

const work = (name: string) => step('agentWork', name, { agent: 'implementer' })

const outlineOf = (
  run: ReturnedRun,
  steps: readonly RunGraphStep[],
  outline: LoopOutline,
  firsts: readonly SettledFirst[] = []
) => {
  const drawn = runGraph(run, steps, [], [], outline, firsts).outline

  if (drawn === undefined) throw new Error('no outline drawn')

  return drawn
}

/** A `first` that settled, with the Steps each entry it stopped or kept had taken. */
const settledFirst = (
  winner: string,
  minute: number,
  stopped: Readonly<Record<string, readonly string[]>>,
  kept: Readonly<Record<string, readonly string[]>> = {},
  name = 'either'
): SettledFirst => {
  const entriesOf = (taken: typeof stopped) => Object.entries(taken).map(([entry, names]) => ({ entry, names }))

  return { name, winner, stopped: entriesOf(stopped), kept: entriesOf(kept), at: at(minute) }
}

/** `step` stopped by a `first` at `minute`. */
const stoppedAt = (step: RunGraphStep, minute: number): RunGraphStep =>
  step.kind === 'activity'
    ? { ...step, launched: { ...step.launched, stoppedAt: at(minute) } }
    : { ...step, stoppedAt: at(minute) }

const waiting = (name: string, from: number, to?: number): RunGraphStep => ({
  kind: 'wait',
  id: `wait_for/${name}`,
  name,
  startedAt: at(from),
  ...(to === undefined ? undefined : { resolved: { at: at(to), ok: true } })
})

const either = (paths: Readonly<Record<string, readonly OutlineNode[]>>, name = 'either'): OutlineNode => ({
  kind: 'first',
  names: [name],
  paths: Object.entries(paths).map(([label, nodes]) => ({ label, nodes })),
  at: 'src/loop.ts:3'
})

/** Each node as `label: state`, its children beneath it. */
type Drawn = string | readonly [string, ...Drawn[]]

const drawn = (nodes: readonly RunOutlineNode[]): Drawn[] =>
  nodes.map(node => {
    const line = `${node.label}: ${node.state}`

    const children = [
      ...(node.tried ?? []).flatMap(inner => drawn([inner])),
      ...(node.paths ?? []).map((path): Drawn => [
        `${path.label}${path.taken ? ' (taken)' : ''}`,
        ...drawn(path.nodes)
      ]),
      ...drawn(node.nodes ?? [])
    ]

    return children.length === 0 ? line : [line, ...children]
  })

const running = { status: 'running', output: null } as const

/** CPU time, as wall time would count other processes' work too. */
const cpuTimeOf = (work: () => void) => {
  const started = process.cpuUsage()

  work()

  const { user, system } = process.cpuUsage(started)

  return user + system
}

/** Expects a Run 8 times as long to cost less than 16 times as much; work growing with its square costs up to 64 times. */
const expectNoSquareGrowth = (drawingOf: (rounds: number) => () => void) => {
  const short = drawingOf(100)
  const long = drawingOf(800)
  const mostGoes = 6
  let shortTime = Number.POSITIVE_INFINITY
  let longTime = Number.POSITIVE_INFINITY

  // Compiles the code, whose cost would hide the growth.
  long()

  // A busy machine only ever adds to a time, so the least of several goes is the nearest to the work itself.
  for (let go = 0; go < mostGoes && !(longTime / shortTime < 16); go += 1) {
    longTime = Math.min(longTime, cpuTimeOf(long))
    shortTime = Math.min(shortTime, cpuTimeOf(short), cpuTimeOf(short), cpuTimeOf(short))
  }

  expect(longTime / shortTime).toBeLessThan(16)
}

describe('runOutline', () => {
  test('a Run that has just started shows every Step ahead, the first running and the rest upcoming', () => {
    const outline = outlineOf(
      running,
      [agent('implement', 0)],
      [work('implement'), step('verify', 'checks'), step('ask', 'approve')]
    )

    expect(drawn(outline)).toEqual([
      'agentWork implement as implementer: running',
      'verify checks: upcoming',
      'ask approve: upcoming'
    ])
    expect(outline[0]?.steps).toEqual(['agent_work/implement'])
  })

  test('a base sync is its agent Step, and its launch when that failed', () => {
    const stateOf = (kind: 'agent' | 'activity') =>
      outlineOf(running, [syncing(kind)], [step('syncBase', 'sync:${round}', { agent: 'implementer' })]).map(
        node => node.state
      )

    expect(stateOf('agent')).toEqual(['running'])
    expect(stateOf('activity')).toEqual(['failed'])
  })

  test('an applied change is its agent Step, and its launch when that failed', () => {
    const stateOf = (kind: 'agent' | 'activity') =>
      outlineOf(
        running,
        [kind === 'agent' ? { ...agent('backport', 0), id: 'apply/backport' } : activity('apply/backport', 0, false)],
        [step('applyChange', 'backport', { agent: 'implementer' })]
      ).map(node => node.state)

    expect(stateOf('agent')).toEqual(['running'])
    expect(stateOf('activity')).toEqual(['failed'])
  })

  test('a branch shows its condition, the side taken apart from the side not taken', () => {
    const outline = outlineOf(
      running,
      [agent('review', 0, 5), agent('fix', 6)],
      [
        work('review'),
        {
          kind: 'branch',
          paths: [
            { label: 'review.blocking', nodes: [work('fix')] },
            { label: 'else', nodes: [step('ask', 'merge')] }
          ],
          at: 'src/loop.ts:3'
        }
      ]
    )

    expect(drawn(outline)).toEqual([
      'agentWork review as implementer: succeeded',
      [
        'branch: running',
        ['review.blocking (taken)', 'agentWork fix as implementer: running'],
        ['else', 'ask merge: not_taken']
      ]
    ])
  })

  test('a repeat shows how many times it ran, and each visit holds its own Steps', () => {
    const outline = outlineOf(
      running,
      [agent('redraft:1', 0, 4), activity('command/check:1', 5), agent('redraft:2', 6)],
      [
        {
          kind: 'repeat',
          label: 'for (let round = 1; ; round++)',
          nodes: [work('redraft:${round}'), step('command', 'check:${round}')],
          at: 'src/loop.ts:2'
        }
      ]
    )

    const [repeat] = outline

    expect(repeat?.visits?.map(visit => [visit.label, visit.state, drawn(visit.nodes)])).toEqual([
      [
        'Visit 1',
        'succeeded',
        ['agentWork redraft:${round} as implementer: succeeded', 'command check:${round}: succeeded']
      ],
      ['Visit 2', 'running', ['agentWork redraft:${round} as implementer: running', 'command check:${round}: upcoming']]
    ])
    expect(repeat?.state).toBe('running')
    expect(runOutlineText(outline)).toBe(
      [
        '- repeat for (let round = 1; ; round++), ran 2 times: running',
        '  - agentWork redraft:${round} as implementer: running',
        '  - command check:${round}: upcoming'
      ].join('\n')
    )
  })

  test('a defined Step opens to its Steps, named under its visit', () => {
    const green = step('green', 'green', {
      defined: true,
      outline: [step('pipelineStatus', 'pipeline'), step('verify', 'runner')]
    })

    const upcoming = runOutline([green])

    expect(drawn(upcoming)).toEqual([
      ['step green: upcoming', 'pipelineStatus pipeline: upcoming', 'verify runner: upcoming']
    ])

    const outline = outlineOf(
      running,
      [activity('pipeline_status/green/pipeline', 0), activity('step/green', 1)],
      [green, work('merge')]
    )

    expect(drawn(outline)).toEqual([
      ['step green: succeeded', 'pipelineStatus pipeline: succeeded', 'verify runner: not_taken'],
      'agentWork merge as implementer: upcoming'
    ])
  })

  test('a defined Step whose visit failed reads failed, and its record opens from its node', () => {
    const green = step('green', 'green', { defined: true, outline: [work('implement'), work('review')] })

    const outline = outlineOf(
      { status: 'failed', output: null },
      [agent('green/implement', 0, 2, false), activity('step/green', 3, false)],
      [green, work('merge')]
    )

    expect(drawn(outline)).toEqual([
      [
        'step green: failed',
        'agentWork implement as implementer: failed',
        'agentWork review as implementer: not_taken'
      ],
      'agentWork merge as implementer: not_taken'
    ])
    expect(outline[0]?.steps).toEqual(['step/green'])
  })

  test('a call is upcoming until its Child Run starts, then reads as the Child Run does', () => {
    const call: OutlineNode = { kind: 'call', names: ['review'], loop: 'review', at: 'src/loop.ts:4' }

    expect(outlineOf(running, [], [call])[0]).toMatchObject({ state: 'upcoming', loop: 'review' })
    expect(outlineOf(running, [child('review', 0)], [call])[0]).toMatchObject({
      state: 'running',
      loop: 'review',
      steps: ['call/review']
    })
  })

  test('a list fills in with one visit for each item it ran over', () => {
    const outline = outlineOf(
      running,
      [child('build:KIT-1', 0), child('build:KIT-2', 0)],
      [
        {
          kind: 'many',
          label: 'tasks',
          nodes: [{ kind: 'call', names: ['build:${task.key}'], loop: 'build', at: 'src/plan.ts:9' }],
          at: 'src/plan.ts:8'
        }
      ]
    )

    expect(outline[0]?.visits?.map(visit => [visit.label, visit.state])).toEqual([
      ['KIT-1', 'running'],
      ['KIT-2', 'running']
    ])
  })

  test('a part decided at run time fills in with the Steps the Run took there', () => {
    const outline = outlineOf(
      running,
      [agent('plan', 0, 2), agent('surprise', 3, 4), agent('ship', 5)],
      [work('plan'), { kind: 'runtime', label: 'steps(plan)', at: 'src/loop.ts:5' }, work('ship')]
    )

    expect(drawn(outline)).toEqual([
      'agentWork plan as implementer: succeeded',
      ['decided at run time: steps(plan): succeeded', 'surprise: succeeded'],
      'agentWork ship as implementer: running'
    ])
  })

  test('a Step the outline lacks is drawn where the journal puts it and marked', () => {
    const outline = outlineOf(running, [agent('first', 0, 2), agent('stray', 3)], [work('first'), work('last')])

    expect(outline.map(node => [node.label, node.state, node.unlisted ?? false])).toEqual([
      ['agentWork first as implementer', 'succeeded', false],
      ['stray', 'running', true],
      ['agentWork last as implementer', 'upcoming', false]
    ])
  })

  test('a name written in two places goes to the place beside the Steps already placed', () => {
    const outline = outlineOf(
      running,
      [question('unapproved', 0), agent('approve', 1)],
      [
        {
          kind: 'branch',
          paths: [
            { label: 'unreviewed !== undefined', nodes: [work('approve')] },
            { label: 'else', nodes: [step('ask', 'unapproved'), work('approve')] }
          ],
          at: 'src/approved.ts:95'
        }
      ]
    )

    expect(drawn(outline)).toEqual([
      [
        'branch: needs_you',
        ['unreviewed !== undefined', 'agentWork approve as implementer: not_taken'],
        ['else (taken)', 'ask unapproved: needs_you', 'agentWork approve as implementer: running']
      ]
    ])
  })

  test('once a Run settles, what it did not reach is not taken, and the end it reached is', () => {
    const outline = outlineOf(
      { status: 'completed', output: { status: 'done' } },
      [agent('implement', 0, 5)],
      [work('implement'), { kind: 'end', statuses: ['done'], at: 'src/loop.ts:9' }, work('never')]
    )

    expect(drawn(outline)).toEqual([
      'agentWork implement as implementer: succeeded',
      'end done: succeeded',
      'agentWork never as implementer: not_taken'
    ])
  })

  test('an end a branch side returns early with reads as reached, and that side as taken', () => {
    const outline = outlineOf(
      { status: 'completed', output: { status: 'done' } },
      [agent('review', 0, 5)],
      [
        work('review'),
        {
          kind: 'branch',
          paths: [
            { label: 'review.ok', nodes: [{ kind: 'end', statuses: ['done'], at: 'src/loop.ts:4' }] },
            { label: 'else', nodes: [work('fix'), { kind: 'end', statuses: ['fixed'], at: 'src/loop.ts:6' }] }
          ],
          at: 'src/loop.ts:3'
        }
      ]
    )

    expect(drawn(outline)).toEqual([
      'agentWork review as implementer: succeeded',
      [
        'branch: succeeded',
        ['review.ok (taken)', 'end done: succeeded'],
        ['else', 'agentWork fix as implementer: not_taken', 'end fixed: not_taken']
      ]
    ])
  })

  test('an end only a round with Steps of its own gets to is in no round the journal has none of', () => {
    const [repeat] = outlineOf(
      { status: 'completed', output: { status: 'done' } },
      [agent('a:1', 0, 1), agent('b:1', 2, 3)],
      [
        {
          kind: 'repeat',
          label: 'while (true)',
          nodes: [
            work('a:${n}'),
            {
              kind: 'branch',
              paths: [{ label: 'x', nodes: [{ kind: 'end', statuses: ['done'], at: 'src/loop.ts:9' }] }],
              at: 'src/loop.ts:5'
            },
            work('b:${n}')
          ],
          at: 'src/loop.ts:2'
        }
      ]
    )

    expect(repeat?.visits).toHaveLength(1)
  })

  test('an early end inside a repeat reads as reached, not the end after the repeat', () => {
    const outline = outlineOf(
      { status: 'completed', output: { status: 'done' } },
      [agent('fix:1', 0, 5)],
      [
        {
          kind: 'repeat',
          label: 'for (let round = 1; round <= 3; round++)',
          nodes: [
            work('fix:${round}'),
            {
              kind: 'branch',
              paths: [{ label: 'ok', nodes: [{ kind: 'end', statuses: ['done'], at: 'src/loop.ts:4' }] }],
              at: 'src/loop.ts:3'
            }
          ],
          at: 'src/loop.ts:2'
        },
        { kind: 'end', statuses: ['gave_up'], at: 'src/loop.ts:8' }
      ]
    )

    expect(drawn(outline)).toEqual([
      [
        'repeat for (let round = 1; round <= 3; round++): succeeded',
        'agentWork fix:${round} as implementer: succeeded',
        ['branch: succeeded', ['ok (taken)', 'end done: succeeded']]
      ],
      'end gave_up: not_taken'
    ])
  })

  test('the end a completed Run returned is the one reached, not an earlier return it passed', () => {
    const outline = outlineOf(
      { status: 'completed', output: { status: 'fixed' } },
      [agent('review', 0, 5)],
      [
        work('review'),
        {
          kind: 'branch',
          paths: [{ label: 'review.ok', nodes: [{ kind: 'end', statuses: ['done'], at: 'src/loop.ts:4' }] }],
          at: 'src/loop.ts:3'
        },
        { kind: 'end', statuses: ['fixed'], at: 'src/loop.ts:6' }
      ]
    )

    expect(drawn(outline)).toEqual([
      'agentWork review as implementer: succeeded',
      ['branch: not_taken', ['review.ok', 'end done: not_taken']],
      'end fixed: succeeded'
    ])
  })

  test('a repeat that runs out of rounds reaches the end after it, as the Run returned', () => {
    const outline = outlineOf(
      { status: 'completed', output: { status: 'gave_up' } },
      [agent('fix:1', 0, 1), agent('fix:2', 2, 3)],
      [
        {
          kind: 'repeat',
          label: 'for (let round = 1; round <= 2; round++)',
          nodes: [
            work('fix:${round}'),
            {
              kind: 'branch',
              paths: [{ label: 'ok', nodes: [{ kind: 'end', statuses: ['done'], at: 'src/loop.ts:4' }] }],
              at: 'src/loop.ts:3'
            }
          ],
          at: 'src/loop.ts:2'
        },
        { kind: 'end', statuses: ['gave_up'], at: 'src/loop.ts:8' }
      ]
    )

    expect(drawn(outline)).toEqual([
      [
        'repeat for (let round = 1; round <= 2; round++): succeeded',
        'agentWork fix:${round} as implementer: succeeded',
        ['branch: not_taken', ['ok', 'end done: not_taken']]
      ],
      'end gave_up: succeeded'
    ])
  })

  test('a Run that returned no status reached the end that says none, not an earlier one that does', () => {
    const outline = outlineOf(
      { status: 'completed', output: null },
      [agent('review', 0, 5)],
      [
        work('review'),
        {
          kind: 'branch',
          paths: [{ label: 'review.ok', nodes: [{ kind: 'end', statuses: ['done'], at: 'src/loop.ts:4' }] }],
          at: 'src/loop.ts:3'
        },
        { kind: 'end', at: 'src/loop.ts:6' }
      ]
    )

    expect(drawn(outline)).toEqual([
      'agentWork review as implementer: succeeded',
      ['branch: not_taken', ['review.ok', 'end done: not_taken']],
      'end: succeeded'
    ])
  })

  test('an end that writes the status the Run returned is reached before one that only may give it', () => {
    const review = work('review')

    const ending = (more: Partial<Extract<OutlineNode, { kind: 'end' }>>): OutlineNode => ({
      kind: 'end',
      at: 'src/loop.ts:5',
      ...more
    })

    const reachedOf = (
      nodes: readonly OutlineNode[],
      status: string | undefined,
      steps: readonly RunGraphStep[] = [agent('review', 0, 5)]
    ) => {
      const outline = outlineOf({ status: 'completed', output: status === undefined ? {} : { status } }, steps, [
        review,
        ...nodes
      ])

      const ends = (within: readonly RunOutlineNode[]): string[] =>
        within.flatMap(node => [
          ...(node.kind === 'end' && node.state === 'succeeded' ? [node.label] : []),
          ...(node.paths ?? []).flatMap(path => ends(path.nodes)),
          ...ends(node.nodes ?? [])
        ])

      return {
        ends: ends(outline),
        taken: outline.flatMap(node => (node.paths ?? []).flatMap(path => (path.taken ? [path.label] : [])))
      }
    }

    const early = (end: OutlineNode): OutlineNode => ({
      kind: 'branch',
      paths: [{ label: 'input.y', nodes: [end] }],
      at: 'src/loop.ts:4'
    })

    for (const loose of [
      ending({ statuses: ['a', 'b'], runtime: true }),
      ending({ runtime: true }),
      ending({ statuses: ['${found.status}'] }),
      ending({ statuses: ['${kind}_c'] }),
      ending({})
    ]) {
      expect(reachedOf([early(loose), ending({ statuses: ['c'] })], 'c')).toEqual({ ends: ['end c'], taken: [] })
      expect(reachedOf([early(loose), ending({ statuses: ['d'] })], 'x_c').taken).toEqual(['input.y'])
    }

    expect(reachedOf([early(ending({ statuses: ['a'], runtime: true })), ending({ statuses: ['c'] })], 'a')).toEqual({
      ends: ['end a or decided at run time'],
      taken: ['input.y']
    })
    expect(reachedOf([early(ending({ statuses: ['a'], runtime: true })), ending({})], undefined)).toEqual({
      ends: ['end'],
      taken: []
    })

    const inRepeat = reachedOf(
      [
        {
          kind: 'repeat',
          label: 'while (round < 3)',
          nodes: [work('fix:${round}'), early(ending({ statuses: ['a'], runtime: true }))],
          at: 'src/loop.ts:3'
        },
        ending({ statuses: ['c'] })
      ],
      'c',
      [agent('review', 0, 5), agent('fix:1', 6, 7)]
    )

    expect(inRepeat.ends).toEqual(['end c'])
  })

  test('an end is named by what the Run returned under `status` or `_tag`, as the source writes it', () => {
    const reachedBy = (output: { readonly [key: string]: string | boolean }, side: string, after: string) =>
      outlineOf(
        { status: 'completed', output },
        [agent('review', 0, 5)],
        [
          work('review'),
          {
            kind: 'branch',
            paths: [{ label: 'review.ok', nodes: [{ kind: 'end', statuses: [side], at: 'src/loop.ts:4' }] }],
            at: 'src/loop.ts:3'
          },
          { kind: 'end', statuses: [after], at: 'src/loop.ts:6' }
        ]
      )
        .slice(1)
        .map(node => node.state)

    expect(reachedBy({ _tag: 'Green' }, 'Green', 'Red')).toEqual(['succeeded', 'not_taken'])
    expect(reachedBy({ _tag: 'Red' }, 'Green', 'Red')).toEqual(['not_taken', 'succeeded'])
    expect(reachedBy({ status: 'ok', _tag: 'Red' }, 'Green', 'Red')).toEqual(['not_taken', 'succeeded'])
    expect(reachedBy({ status: 'failed:lint' }, 'done', 'failed:${input.x}')).toEqual(['not_taken', 'succeeded'])
    expect(reachedBy({ status: 'done' }, 'failed:${input.x}', 'done')).toEqual(['not_taken', 'succeeded'])
    expect(reachedBy({ done: true }, 'Green', 'Red')).toEqual(['not_taken', 'not_taken'])
  })

  test('a list item that ended before a later one started reads what it skipped as not taken', () => {
    const outline = outlineOf(
      running,
      [agent('build:KIT-1', 0, 2), agent('build:KIT-2', 3)],
      [
        {
          kind: 'many',
          label: 'Effect.forEach(tasks)',
          nodes: [
            work('build:${task.key}'),
            {
              kind: 'branch',
              paths: [{ label: 'ok', nodes: [step('ask', 'merge:${task.key}')] }],
              at: 'src/plan.ts:10'
            }
          ],
          at: 'src/plan.ts:8'
        }
      ]
    )

    expect(outline[0]?.visits?.map(visit => [visit.label, drawn(visit.nodes)])).toEqual([
      ['KIT-1', ['agentWork build:${task.key} as implementer: succeeded', 'branch: not_taken']],
      [
        'KIT-2',
        [
          'agentWork build:${task.key} as implementer: running',
          ['branch: upcoming', ['ok', 'ask merge:${task.key}: upcoming']]
        ]
      ]
    ])
  })

  test('list items that run side by side each hold what they can still reach', () => {
    const reviewed = step('reviewed', 'reviewed', { defined: true, outline: [work('review')] })

    const items = (steps: readonly RunGraphStep[]) =>
      outlineOf(running, steps, [
        {
          kind: 'many',
          label: 'Effect.forEach(tasks, { concurrency: 2 })',
          nodes: [work('build:${task.key}'), branchOf({ ok: [step('ask', 'merge:${task.key}')] }), reviewed],
          at: 'src/plan.ts:8'
        }
      ])[0]?.visits?.map(visit => [visit.label, drawn(visit.nodes)])

    const ahead = (build: string) => [
      `agentWork build:\${task.key} as implementer: ${build}`,
      ['branch: upcoming', ['ok', 'ask merge:${task.key}: upcoming']],
      ['step reviewed: upcoming', 'agentWork review as implementer: upcoming']
    ]

    expect(items([agent('build:KIT-1', 0), agent('build:KIT-2', 1)])).toEqual([
      ['KIT-1', ahead('running')],
      ['KIT-2', ahead('running')]
    ])
    expect(items([agent('build:KIT-1', 0, 2), agent('build:KIT-2', 0), agent('build:KIT-3', 3)])).toEqual([
      [
        'KIT-1',
        ['agentWork build:${task.key} as implementer: succeeded', 'branch: not_taken', 'step reviewed: not_taken']
      ],
      ['KIT-2', ahead('running')],
      ['KIT-3', ahead('running')]
    ])
  })

  test('a defined Step still running in an earlier round holds what it can still reach', () => {
    const asking = branchOf({ blocked: [step('ask', 'unblock')] })
    const reviewed = step('reviewed', 'reviewed', { defined: true, outline: [work('review'), asking] })

    const [repeat] = outlineOf(
      running,
      [agent('fix:1', 0, 1), agent('reviewed#1/review', 2), agent('fix:2', 3)],
      [repeatOf('while (true)', [work('fix:${n}'), reviewed])]
    )

    expect(drawn(repeat?.visits?.[0]?.nodes.slice(1) ?? [])).toEqual([
      [
        'step reviewed: running',
        'agentWork review as implementer: running',
        ['branch: upcoming', ['blocked', 'ask unblock: upcoming']]
      ]
    ])
  })

  test('a path a `first` kept in an earlier round holds what it can still reach', () => {
    const asking = branchOf({ blocked: [step('ask', 'unblock:${n}')] })
    const race = either({ msg: [step('waitFor', 'msg:${n}')], built: [work('build:${n}'), asking] }, 'race:${n}')

    const firstRound = (run: ReturnedRun, built?: number) => {
      const [repeat] = outlineOf(
        run,
        [waiting('msg:1', 0, 1), agent('build:1', 0, built), waiting('msg:2', 2)],
        [repeatOf('while (true)', [race, asking])],
        [settledFirst('msg', 1, {}, { built: ['build:1'] }, 'race:1')]
      )

      return drawn(repeat?.visits?.[0]?.nodes ?? [])
    }

    const drawnWith = (build: string, ahead: Drawn) => [
      [
        'first race:${n}: succeeded',
        ['msg (taken)', 'waitFor msg:${n}: succeeded'],
        ['built (taken)', `agentWork build:\${n} as implementer: ${build}`, ahead]
      ],
      'branch: not_taken'
    ]

    const whole: Drawn = ['branch: not_taken', ['blocked', 'ask unblock:${n}: not_taken']]

    expect(firstRound(running)).toEqual(drawnWith('running', whole))
    expect(firstRound(running, 3)).toEqual(drawnWith('succeeded', whole))
    expect(firstRound({ status: 'completed', output: null }, 3)).toEqual(drawnWith('succeeded', 'branch: not_taken'))
  })

  test('a defined Step is laid a turn at a time, however much of the journal is in one visit of it', () => {
    const count = 50
    const builds = Array.from({ length: count }, (_, index) => agent(`green/fix:${index}`, index, index + 1))

    const { columns } = runGraph(running, builds)

    const turns = runOutlineInTurns(
      [step('green', 'green', { defined: true, outline: [repeatOf('while (true)', [work('fix:${n}')])] })],
      columns.flat(),
      running
    )

    let taken = 0

    while (turns.next().done !== true) taken += 1

    expect(taken).toBeGreaterThan(count)
  })

  test('Steps the outline lacks stay in the order they started, after the Step before them', () => {
    const outline = outlineOf(
      running,
      [activity('own/a', 0), agent('build', 1, 2), activity('own/b', 3), activity('own/c', 4), agent('review', 5)],
      [work('build'), work('review')]
    )

    expect(outline.map(node => node.label)).toEqual([
      'own/a',
      'agentWork build as implementer',
      'own/b',
      'own/c',
      'agentWork review as implementer'
    ])
  })

  test('only the latest visit holds what is inside a part the Run reached no Step in', () => {
    const asking = branchOf({ blocked: [step('ask', 'unblock:${n}')] })

    const reviewed = step('reviewed', 'reviewed', {
      defined: true,
      outline: [work('review'), asking]
    })

    const [repeat] = outlineOf(
      running,
      [agent('fix:1', 0, 1), question('unblock:1', 2), agent('fix:2', 3, 4), agent('fix:3', 5)],
      [repeatOf('while (true)', [work('fix:${n}'), asking, reviewed])]
    )

    const inside = [
      'agentWork fix:${n} as implementer: running',
      ['branch: upcoming', ['blocked', 'ask unblock:${n}: upcoming']],
      [
        'step reviewed: upcoming',
        'agentWork review as implementer: upcoming',
        ['branch: upcoming', ['blocked', 'ask unblock:${n}: upcoming']]
      ]
    ]

    expect(repeat?.visits?.map(visit => drawn(visit.nodes))).toEqual([
      [
        'agentWork fix:${n} as implementer: succeeded',
        ['branch: needs_you', ['blocked (taken)', 'ask unblock:${n}: needs_you']],
        'step reviewed: not_taken'
      ],
      ['agentWork fix:${n} as implementer: succeeded', 'branch: not_taken', 'step reviewed: not_taken'],
      inside
    ])
    expect(drawn(repeat?.nodes ?? [])).toEqual(inside)
  })

  test('a list item is not over because a later one took the slot another item freed', () => {
    const skipped = (builds: readonly RunGraphStep[]) =>
      outlineOf(running, builds, [
        {
          kind: 'many',
          label: 'Effect.forEach(tasks, { concurrency: 2 })',
          nodes: [work('build:${task.key}'), step('ask', 'merge:${task.key}')],
          at: 'src/plan.ts:8'
        }
      ])[0]?.visits?.map(visit => [visit.label, visit.nodes[1]?.state])

    expect(skipped([agent('build:A', 0, 2), agent('build:B', 0, 3), agent('build:C', 3)])).toEqual([
      ['A', 'upcoming'],
      ['B', 'upcoming'],
      ['C', 'upcoming']
    ])
    expect(skipped([agent('build:A', 0, 2), agent('build:B', 0), agent('build:C', 3)])).toEqual([
      ['A', 'not_taken'],
      ['B', 'upcoming'],
      ['C', 'upcoming']
    ])
    expect(
      skipped([
        agent('build:A', 0, 2),
        agent('build:B', 0, 3),
        agent('build:C', 3, 4),
        agent('build:D', 4),
        agent('build:E', 5)
      ])
    ).toEqual([
      ['A', 'not_taken'],
      ['B', 'not_taken'],
      ['C', 'not_taken'],
      ['D', 'upcoming'],
      ['E', 'upcoming']
    ])
  })

  test('a list item is not over because of an Activity, journaled only once done', () => {
    const skipped = (steps: readonly RunGraphStep[]) =>
      outlineOf(running, steps, [
        {
          kind: 'many',
          label: 'Effect.forEach(tasks)',
          nodes: [
            step('Activity.make', 'prep/${task.key}'),
            work('build:${task.key}'),
            step('ask', 'merge:${task.key}')
          ],
          at: 'src/plan.ts:8'
        }
      ])[0]?.visits?.map(visit => [visit.label, visit.nodes[2]?.state])

    const upcoming = ['A', 'B'].map(key => [key, 'upcoming'])

    expect(skipped([activity('prep/A', 1), activity('prep/B', 2)])).toEqual(upcoming)
    expect(skipped([activity('prep/A', 1), activity('prep/B', 1)])).toEqual(upcoming)
    expect(skipped([activity('prep/A', 1), agent('build:A', 1, 3), activity('prep/B', 5)])).toEqual(upcoming)
    expect(skipped([activity('prep/A', 1), agent('build:A', 1, 3), agent('build:B', 4)])).toEqual([
      ['A', 'not_taken'],
      ['B', 'upcoming']
    ])
  })

  test('a list item is not over because of claims that settled in their own calls', () => {
    const claimed = (key: string, recorded: number, resolved: number): RunGraphStep => ({
      ...launchedClaim(`turn:${key}`, recorded),
      launched: { resolved: { at: at(resolved), ok: true } }
    })

    const aheadOf = (steps: readonly RunGraphStep[]) =>
      outlineOf(running, steps, [
        {
          kind: 'many',
          label: 'Effect.forEach(tasks)',
          nodes: [step('claim', 'turn:${task.key}'), work('build:${task.key}'), step('ask', 'merge:${task.key}')],
          at: 'src/plan.ts:8'
        }
      ])[0]?.visits?.map(visit => visit.nodes.slice(1).map(node => node.state))

    expect(aheadOf([claimed('A', 2, 1), claimed('B', 4, 3)])).toEqual([
      ['upcoming', 'upcoming'],
      ['upcoming', 'upcoming']
    ])
    expect(aheadOf([claimed('A', 2, 1), claimed('B', 4, 3), agent('build:B', 5)])).toEqual([
      ['upcoming', 'upcoming'],
      ['running', 'upcoming']
    ])
  })

  test('a `first` reads as the entry that settled, and what it stopped as not taken', () => {
    const answered: RunGraphStep = { ...question('merge', 0), question: 'answered' }
    const stopped = stoppedAt(launchedClaim('turn', 1), 2)

    const firstOf = (
      entries: readonly { readonly label: string; readonly nodes: readonly OutlineNode[] }[]
    ): LoopOutline => [
      { kind: 'first', names: ['either'], paths: entries, at: 'src/loop.ts:3' },
      work('build'),
      { kind: 'end', statuses: ['done'], at: 'src/loop.ts:6' }
    ]

    const asks = { label: 'asked', nodes: [step('ask', 'merge')] }
    const claims = { label: 'turn', nodes: [step('claim', 'turn')] }

    for (const entries of [
      [asks, claims],
      [claims, asks]
    ])
      expect(
        outlineOf(running, [answered, stopped, agent('build', 3)], firstOf(entries), [
          settledFirst('asked', 2, { turn: ['turn'] })
        ]).map(node => [node.state, node.paths?.map(path => [path.label, path.taken, path.nodes[0]?.state]).toSorted()])
      ).toEqual([
        [
          'succeeded',
          [
            ['asked', true, 'succeeded'],
            ['turn', false, 'not_taken']
          ]
        ],
        ['running', undefined],
        ['upcoming', undefined]
      ])

    expect(
      outlineOf(
        { status: 'completed', output: { status: 'done' } },
        [answered, stopped],
        [
          { kind: 'first', names: ['either'], paths: [asks, claims], at: 'src/loop.ts:3' },
          { kind: 'end', statuses: ['done'], at: 'src/loop.ts:6' }
        ],
        [settledFirst('asked', 2, { turn: ['turn'] })]
      ).map(node => node.state)
    ).toEqual(['succeeded', 'succeeded'])

    const green = step('green', 'green', { defined: true, outline: [step('claim', 'turn'), work('build')] })

    const [nested] = outlineOf(
      running,
      [answered, stoppedAt(launchedClaim('green/turn', 1), 2)],
      [{ kind: 'first', names: ['either'], paths: [asks, { label: 'green', nodes: [green] }], at: 'src/loop.ts:3' }],
      [settledFirst('asked', 2, { green: ['green', 'green/turn'] })]
    )

    expect(nested?.state).toBe('succeeded')
    expect(nested?.paths?.[1]).toMatchObject({
      taken: false,
      nodes: [{ state: 'not_taken', nodes: [{ state: 'not_taken' }, { state: 'not_taken' }] }]
    })

    expect(
      outlineOf(
        { status: 'canceled', output: null },
        [
          { ...question('merge', 0), question: 'no_longer_needed' },
          { ...launchedClaim('turn', 1), launched: {} }
        ],
        firstOf([asks, claims])
      )[0]?.paths?.map(path => path.nodes[0]?.state)
    ).toEqual(['failed', 'failed'])
  })

  test('an entry of a `first` that lost after doing a Step is not taken, and what it did keeps its state', () => {
    const green = step('green', 'green', {
      defined: true,
      outline: [work('build'), step('waitFor', 'pipeline'), work('test')]
    })

    const defined = (ok: boolean) =>
      drawn(
        outlineOf(
          running,
          [
            waiting('evt', 0, 8),
            agent('green/build', 1, 3, ok),
            stoppedAt(waiting('green/pipeline', 4), 9),
            agent('ship', 10)
          ],
          [either({ evt: [step('waitFor', 'evt')], green: [green] }), work('ship')],
          [settledFirst('evt', 9, { green: ['green', 'green/build', 'green/pipeline'] })]
        )
      )

    const expected = (build: string) => [
      [
        'first either: succeeded',
        ['evt (taken)', 'waitFor evt: succeeded'],
        [
          'green',
          [
            'step green: not_taken',
            `agentWork build as implementer: ${build}`,
            'waitFor pipeline: not_taken',
            'agentWork test as implementer: not_taken'
          ]
        ]
      ],
      'agentWork ship as implementer: running'
    ]

    expect(defined(true)).toEqual(expected('succeeded'))
    expect(defined(false)).toEqual(expected('failed'))

    const plain = outlineOf(
      running,
      [waiting('evt', 0, 8), agent('build', 1, 3, false), stoppedAt(question('merge', 4), 9), agent('ship', 10)],
      [either({ evt: [step('waitFor', 'evt')], asked: [work('build'), step('ask', 'merge')] }), work('ship')],
      [settledFirst('evt', 9, { asked: ['build', 'merge'] })]
    )

    expect(drawn(plain)[0]).toEqual([
      'first either: succeeded',
      ['evt (taken)', 'waitFor evt: succeeded'],
      ['asked', 'agentWork build as implementer: failed', 'ask merge: not_taken']
    ])

    const between = outlineOf(
      running,
      [waiting('evt', 0, 8), agent('green/build', 1, 3)],
      [either({ evt: [step('waitFor', 'evt')], green: [green] }), work('ship')],
      [settledFirst('evt', 9, { green: ['green', 'green/build'] })]
    )

    expect(between[0]?.paths?.[1]).toMatchObject({
      taken: false,
      nodes: [{ state: 'not_taken', visits: [{ state: 'not_taken' }] }]
    })
  })

  test('every visit of a list, repeat or defined Step in an entry that lost is cleared', () => {
    const evt = waiting('evt', 0, 8)

    const list = (body: OutlineNode): OutlineNode => ({
      kind: 'many',
      label: 'tasks',
      nodes: [body],
      at: 'src/loop.ts:4'
    })

    const listOf = (body: OutlineNode, steps: readonly RunGraphStep[], names: readonly string[]) => {
      const [drawnFirst] = outlineOf(
        running,
        [evt, ...steps, agent('ship', 10)],
        [either({ evt: [step('waitFor', 'evt')], built: [list(body)] }), work('ship')],
        [settledFirst('evt', 9, { built: names })]
      )

      const [, built] = drawnFirst?.paths ?? []
      const [many] = built?.nodes ?? []

      return {
        first: drawnFirst?.state,
        taken: built?.taken,
        list: many?.state,
        visits: many?.visits?.map(visit => [visit.label, visit.state, visit.nodes.map(node => node.state)])
      }
    }

    const build = work('build:${task}')

    expect(
      listOf(build, [stoppedAt(agent('build:A', 1), 9), stoppedAt(agent('build:B', 1), 9)], ['build:A', 'build:B'])
    ).toEqual({
      first: 'succeeded',
      taken: false,
      list: 'not_taken',
      visits: [
        ['A', 'not_taken', ['not_taken']],
        ['B', 'not_taken', ['not_taken']]
      ]
    })
    expect(
      listOf(build, [stoppedAt(agent('build:A', 1), 9), agent('build:B', 1, 4)], ['build:A', 'build:B'])
    ).toMatchObject({
      first: 'succeeded',
      taken: false,
      visits: [
        ['A', 'not_taken', ['not_taken']],
        ['B', 'succeeded', ['succeeded']]
      ]
    })

    const keyed = step('build', 'build', { defined: true, outline: [work('code'), step('ask', 'approve')] })

    const keyedList = outlineOf(
      running,
      [
        evt,
        stoppedAt(agent('build[A]/code', 1), 9),
        agent('build[B]/code', 1, 3),
        stoppedAt(question('build[B]/approve', 4), 9),
        agent('ship', 10)
      ],
      [either({ evt: [step('waitFor', 'evt')], built: [list(keyed)] }), work('ship')],
      [
        settledFirst('evt', 9, {
          built: ['build[A]', 'build[A]/code', 'build[B]', 'build[B]/code', 'build[B]/approve']
        })
      ]
    )

    expect(keyedList[0]).toMatchObject({
      state: 'succeeded',
      paths: [
        { taken: true },
        {
          taken: false,
          nodes: [
            {
              state: 'not_taken',
              visits: [
                { label: 'A', state: 'not_taken', nodes: [{ visits: [{ state: 'not_taken' }] }] },
                {
                  label: 'B',
                  state: 'not_taken',
                  nodes: [{ state: 'not_taken', nodes: [{ state: 'succeeded' }, { state: 'not_taken' }] }]
                }
              ]
            }
          ]
        }
      ]
    })

    const repeated = outlineOf(
      running,
      [evt, agent('poll:1', 1, 2), stoppedAt(agent('poll:2', 3), 9), agent('ship', 10)],
      [
        either({
          evt: [step('waitFor', 'evt')],
          polled: [{ kind: 'repeat', label: 'while (true)', nodes: [work('poll:${round}')], at: 'src/loop.ts:4' }]
        }),
        work('ship')
      ],
      [settledFirst('evt', 9, { polled: ['poll:1', 'poll:2'] })]
    )

    expect(
      repeated[0]?.paths?.[1]?.nodes[0]?.visits?.map(visit => [visit.state, visit.nodes.map(node => node.state)])
    ).toEqual([
      ['succeeded', ['succeeded']],
      ['not_taken', ['not_taken']]
    ])
  })

  test('a `first` reads by its own record, and one that has none has stopped nothing', () => {
    const stoppedChild: RunGraphStep = {
      ...child('build', 0),
      resolved: { at: at(3), ok: false },
      child: { runId: 'run-build', loopTitle: 'Build', display: { state: 'stopped', retried: false } }
    }

    const built: OutlineNode = {
      kind: 'branch',
      on: 'failure',
      nodes: [{ kind: 'call', names: ['build'], loop: 'build', at: 'src/loop.ts:4' }],
      paths: [{ label: 'any failure', nodes: [work('repair')] }],
      at: 'src/loop.ts:4'
    }

    const entries = either({ built: [built, work('check')], asked: [step('ask', 'merge')] })

    expect(drawn(outlineOf(running, [stoppedChild, question('merge', 1), agent('repair', 4)], [entries]))).toEqual([
      [
        'first either: needs_you',
        [
          'built (taken)',
          [
            'on failure: running',
            'call build Loop build: failed',
            ['any failure (taken)', 'agentWork repair as implementer: running']
          ],
          'agentWork check as implementer: upcoming'
        ],
        ['asked (taken)', 'ask merge: needs_you']
      ]
    ])

    const wonByStopped = outlineOf(
      running,
      [stoppedChild, stoppedAt(question('merge', 1), 4), agent('ship', 5)],
      [
        either({
          built: [{ kind: 'call', names: ['build'], loop: 'build', at: 'src/loop.ts:4' }],
          asked: [step('ask', 'merge')]
        }),
        work('ship')
      ],
      [settledFirst('built', 4, { asked: ['merge'] })]
    )

    expect(drawn(wonByStopped)[0]).toEqual([
      'first either: failed',
      ['built (taken)', 'call build Loop build: failed'],
      ['asked', 'ask merge: not_taken']
    ])

    const canceled = { status: 'canceled', output: null } as const

    expect(
      drawn(
        outlineOf(
          canceled,
          [agent('build', 0, 3), waiting('evt', 1)],
          [either({ built: [work('build'), work('check')], evt: [step('waitFor', 'evt')] })]
        )
      )[0]
    ).toEqual([
      'first either: failed',
      ['built (taken)', 'agentWork build as implementer: succeeded', 'agentWork check as implementer: not_taken'],
      ['evt (taken)', 'waitFor evt: failed']
    ])

    expect(
      drawn(
        outlineOf(
          canceled,
          [waiting('commented', 0, 3), waiting('built', 0)],
          [either({ commented: [step('waitFor', 'commented')], built: [step('waitFor', 'built')] })],
          [settledFirst('commented', 4, {}, { built: ['built'] })]
        )
      )[0]
    ).toEqual([
      'first either: succeeded',
      ['commented (taken)', 'waitFor commented: succeeded'],
      ['built (taken)', 'waitFor built: failed']
    ])
  })

  test('each round of a repeat, and each visit of a defined Step, reads its own `first`', () => {
    const body = either(
      { evt: [step('waitFor', 'evt:${round}')], asked: [step('ask', 'merge:${round}')] },
      'race:${round}'
    )

    const rounds: OutlineNode = { kind: 'repeat', label: 'while (true)', nodes: [body], at: 'src/loop.ts:2' }

    const outline = outlineOf(
      running,
      [
        waiting('evt:1', 0, 3),
        stoppedAt(question('merge:1', 1), 4),
        stoppedAt(waiting('evt:2', 5), 9),
        { ...question('merge:2', 6), question: 'answered', resolved: { at: at(8), ok: true } },
        waiting('evt:3', 10)
      ],
      [rounds],
      [
        settledFirst('evt', 4, { asked: ['merge:1'] }, {}, 'race:1'),
        settledFirst('asked', 9, { evt: ['evt:2'] }, {}, 'race:2')
      ]
    )

    expect(
      outline[0]?.visits?.map(visit =>
        visit.nodes[0]?.paths?.map(path => [path.label, path.taken, path.nodes[0]?.state])
      )
    ).toEqual([
      [
        ['evt', true, 'succeeded'],
        ['asked', false, 'not_taken']
      ],
      [
        ['evt', false, 'not_taken'],
        ['asked', true, 'succeeded']
      ],
      [
        ['evt', true, 'running'],
        ['asked', false, 'upcoming']
      ]
    ])

    const green = step('green', 'green', {
      defined: true,
      outline: [either({ evt: [step('waitFor', 'evt')], asked: [step('ask', 'merge')] })]
    })

    const [visited] = outlineOf(
      running,
      [waiting('green/evt', 0, 3), stoppedAt(question('green/merge', 1), 4)],
      [green],
      [settledFirst('evt', 4, { asked: ['green/merge'] }, {}, 'green/either')]
    )

    expect(visited?.nodes?.[0]?.paths?.map(path => [path.taken, path.nodes[0]?.state])).toEqual([
      [true, 'succeeded'],
      [false, 'not_taken']
    ])
  })

  test("a `first`'s own Activity, which stops what lost, is no Step of the Run's", () => {
    expect(
      drawn(
        outlineOf(
          running,
          [waiting('green/evt', 0, 3), stoppedAt(question('green/merge', 1), 4), activity('stop/green/either', 4)],
          [
            step('green', 'green', {
              defined: true,
              outline: [either({ evt: [step('waitFor', 'evt')], asked: [step('ask', 'merge')] })]
            })
          ],
          [settledFirst('evt', 4, { asked: ['green/merge'] }, {}, 'green/either')]
        )
      )
    ).toEqual([
      [
        'step green: running',
        ['first either: succeeded', ['evt (taken)', 'waitFor evt: succeeded'], ['asked', 'ask merge: not_taken']]
      ]
    ])
  })

  test('a `first` whose entries the source does not name reads which were stopped by their Steps', () => {
    expect(
      drawn(
        outlineOf(
          running,
          [waiting('evt', 0, 3), agent('build', 1, 2), stoppedAt(question('merge', 2), 4), agent('ship', 5)],
          [either({ '...': [step('waitFor', 'evt'), step('ask', 'merge')], built: [work('build')] }), work('ship')],
          [settledFirst('arrived', 4, { asked: ['merge'], built: ['build'] })]
        )
      )[0]
    ).toEqual([
      'first either: succeeded',
      ['... (taken)', 'waitFor evt: succeeded', 'ask merge: not_taken'],
      ['built', 'agentWork build as implementer: succeeded']
    ])
  })

  test('a repeat whose rounds reach only Steps side by side counts each round', () => {
    const outline = outlineOf(
      running,
      [agent('a:1', 0, 3), agent('b:1', 0, 2), agent('a:2', 4, 5), agent('b:2', 4)],
      [
        {
          kind: 'repeat',
          label: 'while (true)',
          nodes: [
            {
              kind: 'all',
              paths: [
                { label: '#1', nodes: [work('a:${round}')] },
                { label: '#2', nodes: [work('b:${round}')] }
              ],
              at: 'src/loop.ts:3'
            }
          ],
          at: 'src/loop.ts:2'
        }
      ]
    )

    expect(outline[0]?.visits?.map(visit => [visit.label, visit.state])).toEqual([
      ['Visit 1', 'succeeded'],
      ['Visit 2', 'running']
    ])
  })

  test('a `first` won by an entry with no Steps of its own reads as settled', () => {
    expect(
      drawn(
        outlineOf(
          running,
          [stoppedAt(question('merge', 1), 4), agent('ship', 5)],
          [either({ asked: [step('ask', 'merge')], waited: [] }), work('ship')],
          [settledFirst('waited', 4, { asked: ['merge'] })]
        )
      )
    ).toEqual([
      ['first either: succeeded', ['asked', 'ask merge: not_taken'], ['waited (taken)']],
      'agentWork ship as implementer: running'
    ])
  })

  test('the end a Run reached is read past a `first`, whatever Step of a losing entry started last', () => {
    const entries = either({
      ready: [work('draft'), work('review'), step('ask', 'approve')],
      stop: [step('waitFor', 'stop')]
    })

    const steps = [
      agent('draft', 0, 2),
      waiting('stop', 1, 8),
      agent('review', 3, 5),
      stoppedAt(question('approve', 6), 9)
    ]

    const firsts = [settledFirst('stop', 9, { ready: ['draft', 'review', 'approve'] })]

    expect(
      outlineOf(
        { status: 'completed', output: { status: 'done' } },
        steps,
        [entries, { kind: 'end', statuses: ['done'], at: 'src/loop.ts:6' }],
        firsts
      ).map(node => node.state)
    ).toEqual(['succeeded', 'succeeded'])

    const [, branch] = outlineOf(
      { status: 'completed', output: { status: 'stopped' } },
      steps,
      [
        entries,
        {
          kind: 'branch',
          paths: [{ label: "r._tag === 'stop'", nodes: [{ kind: 'end', statuses: ['stopped'], at: 'src/loop.ts:6' }] }],
          at: 'src/loop.ts:6'
        },
        work('merge'),
        { kind: 'end', statuses: ['done'], at: 'src/loop.ts:8' }
      ],
      firsts
    )

    expect(branch?.paths?.[0]).toMatchObject({ taken: true, nodes: [{ state: 'succeeded' }] })
  })

  test('a status with parts decided at run time is matched whatever text they give', () => {
    const marked = (written: string, status: string) =>
      outlineOf(
        { status: 'completed', output: { status } },
        [agent('review', 0, 5)],
        [work('review'), { kind: 'end', statuses: [written], at: 'src/loop.ts:4' }]
      )[1]?.state === 'succeeded'

    expect(marked('failed:${x}', 'failed:a\nb')).toBe(true)
    expect(marked('failed:${x}', 'failed:')).toBe(true)
    expect(marked('${a}-${b}', '-')).toBe(true)
    expect(marked('${a}${b}', '')).toBe(true)
    expect(marked('${a}-${b}.', 'x-y-z.')).toBe(true)
    expect(marked('a${x}a', 'a')).toBe(false)
    expect(marked('a${x}b', 'ab-')).toBe(false)
    expect(marked('${a}-x-${b}', 'a-x')).toBe(false)
    expect(marked('a.c', 'abc')).toBe(false)
  })

  test('a Step is matched to a name with several parts decided at run time as written, none of them empty', () => {
    const unlisted = (written: string, name: string) =>
      outlineOf(running, [agent(name, 0)], [work(written)]).some(node => node.unlisted === true)

    expect(unlisted('review:${seat}:${round}', 'review:security:2')).toBe(false)
    expect(unlisted('review:${seat}:${round}', 'review:a:b:2')).toBe(false)
    expect(unlisted('review:${seat}:${round}', 'review::2')).toBe(true)
    expect(unlisted('review:${seat}:${round}', 'review:security:')).toBe(true)
    expect(unlisted('${a}:${a}', 'x:')).toBe(true)

    const [list] = outlineOf(
      running,
      [agent('build:KIT-1:2', 0)],
      [{ kind: 'many', label: 'tasks', nodes: [work('build:${task.key}:${round}')], at: 'src/plan.ts:8' }]
    )

    expect(list?.visits?.map(visit => visit.label)).toEqual(['KIT-1'])
  })

  test('a long status or Step name is matched quickly against a name with many parts', () => {
    const dashes = '-'.repeat(50_000)
    const written = '${a}-${b}-${c}-${d}x'

    expect(
      outlineOf(
        { status: 'completed', output: { status: dashes } },
        [agent(dashes, 0, 1)],
        [work(written), { kind: 'end', statuses: [written], at: 'src/loop.ts:4' }]
      ).map(node => node.state)
    ).toEqual(['succeeded', 'not_taken', 'not_taken'])
  }, 1000)

  test('a list reads the same, and quickly, however many items ran side by side', () => {
    const items = Array.from({ length: 1000 }, (_, index) => index)

    const visits = outlineOf(
      running,
      items.map(index => (index < 500 ? agent(`build:${index}`, 0, 1) : agent(`build:${index}`, 1, 2))),
      [
        {
          kind: 'many',
          label: 'Effect.forEach(tasks)',
          nodes: [work('build:${task.key}'), step('ask', 'merge:${task.key}')],
          at: 'src/plan.ts:8'
        }
      ]
    )[0]?.visits

    expect(visits?.filter(visit => visit.nodes[1]?.state === 'not_taken')).toHaveLength(500)
  }, 2000)

  test("a defined Step opens its latest visit's record, none while that visit has not recorded one", () => {
    const green = step('green', 'green', { defined: true, outline: [work('implement')] })

    const outline = outlineOf(
      running,
      [agent('green/implement', 0, 1), activity('step/green', 2), agent('green#2/implement', 3)],
      [green]
    )

    expect(outline[0]?.state).toBe('running')
    expect(outline[0]?.steps).toBeUndefined()
    expect(outline[0]?.visits?.map(visit => [visit.label, visit.state, visit.steps])).toEqual([
      ['green', 'succeeded', ['step/green']],
      ['green#2', 'running', undefined]
    ])
  })

  test("a Step the outline lacks that ran in a repeat's earlier round goes into that round", () => {
    const outline = outlineOf(
      running,
      [agent('a', 0, 1), agent('fix:1', 2, 3), agent('stray', 4, 5), agent('fix:2', 6)],
      [
        work('a'),
        {
          kind: 'repeat',
          label: 'for (;;)',
          nodes: [work('fix:${round}'), step('verify', 'check')],
          at: 'src/loop.ts:2'
        },
        { kind: 'end', statuses: ['done'], at: 'src/loop.ts:9' }
      ]
    )

    expect(outline.map(node => node.label)).toEqual(['agentWork a as implementer', 'repeat for (;;)', 'end done'])
    expect(outline[1]?.visits?.map(visit => drawn(visit.nodes))).toEqual([
      ['agentWork fix:${round} as implementer: succeeded', 'stray: succeeded', 'verify check: not_taken'],
      ['agentWork fix:${round} as implementer: running', 'verify check: upcoming']
    ])
  })

  test("a list's items run side by side, so no item's next Step reads as skipped while another runs", () => {
    const outline = outlineOf(
      running,
      [child('build:KIT-1', 0), child('build:KIT-2', 1)],
      [
        {
          kind: 'many',
          label: 'tasks',
          nodes: [
            { kind: 'call', names: ['build:${task.key}'], loop: 'build', at: 'src/plan.ts:9' },
            step('ask', 'merge:${task.key}')
          ],
          at: 'src/plan.ts:8'
        }
      ]
    )

    expect(outline[0]?.visits?.map(visit => [visit.label, drawn(visit.nodes)])).toEqual([
      ['KIT-1', ['call build:${task.key} Loop build: running', 'ask merge:${task.key}: upcoming']],
      ['KIT-2', ['call build:${task.key} Loop build: running', 'ask merge:${task.key}: upcoming']]
    ])
  })

  test('a Step the outline lacks goes beside the Step before it, inside the branch side it ran on', () => {
    const outline = outlineOf(
      running,
      [agent('a', 0, 1), agent('b', 2, 3), agent('stray', 4)],
      [
        work('a'),
        {
          kind: 'branch',
          paths: [
            { label: 'c', nodes: [work('b'), work('c')] },
            { label: 'else', nodes: [work('d')] }
          ],
          at: 'src/loop.ts:3'
        },
        work('e')
      ]
    )

    expect(drawn(outline)).toEqual([
      'agentWork a as implementer: succeeded',
      [
        'branch: running',
        [
          'c (taken)',
          'agentWork b as implementer: succeeded',
          'stray: running',
          'agentWork c as implementer: upcoming'
        ],
        ['else', 'agentWork d as implementer: not_taken']
      ],
      'agentWork e as implementer: upcoming'
    ])
  })

  test('a Step the outline lacks fills no run-time part on a branch side the Run did not take', () => {
    const outline = outlineOf(
      running,
      [agent('a', 0, 1), agent('stray', 2, 3), agent('c', 4)],
      [
        work('a'),
        {
          kind: 'branch',
          paths: [
            { label: 'x', nodes: [{ kind: 'runtime', label: 'steps(plan)', at: 'src/loop.ts:4' }] },
            { label: 'else', nodes: [work('c')] }
          ],
          at: 'src/loop.ts:3'
        },
        work('d')
      ]
    )

    expect(drawn(outline)).toEqual([
      'agentWork a as implementer: succeeded',
      'stray: succeeded',
      [
        'branch: running',
        ['x', 'decided at run time: steps(plan): not_taken'],
        ['else (taken)', 'agentWork c as implementer: running']
      ],
      'agentWork d as implementer: upcoming'
    ])
  })

  const branchOf = (paths: Readonly<Record<string, readonly OutlineNode[]>>): OutlineNode => ({
    kind: 'branch',
    paths: Object.entries(paths).map(([label, nodes]) => ({ label, nodes })),
    at: 'src/loop.ts:5'
  })

  const repeatOf = (label: string, nodes: readonly OutlineNode[]): OutlineNode => ({
    kind: 'repeat',
    label,
    nodes,
    at: 'src/loop.ts:2'
  })

  const manyOf = (nodes: readonly OutlineNode[]): OutlineNode => ({
    kind: 'many',
    label: 'Effect.forEach(tasks)',
    nodes,
    at: 'src/loop.ts:2'
  })

  const endOf = (status: string): OutlineNode => ({ kind: 'end', statuses: [status], at: 'src/loop.ts:9' })

  const takenIn = (nodes: readonly RunOutlineNode[]): string[] =>
    nodes.flatMap(node => [
      ...(node.paths ?? []).flatMap(path => [...(path.taken ? [path.label] : []), ...takenIn(path.nodes)]),
      ...takenIn(node.tried ?? []),
      ...takenIn(node.nodes ?? [])
    ])

  const completed = (status: string) => ({ status: 'completed', output: { status } }) as const

  test('a name written in two places goes to the place the Run had got to', () => {
    const green = step('green', 'green', { defined: true, outline: [step('pipelineStatus', 'pipeline')] })
    const outline = [green, work('fix'), green, endOf('ok')]

    const fixed = [
      activity('pipeline_status/green/pipeline', 0),
      activity('step/green', 1),
      agent('fix', 2, 3),
      activity('pipeline_status/green#2/pipeline', 4)
    ]

    const visitsOf = (run: ReturnedRun, steps: readonly RunGraphStep[]) =>
      outlineOf(run, steps, outline).map(node => [node.state, node.visits?.map(visit => visit.label)])

    expect(visitsOf(running, fixed)).toEqual([
      ['succeeded', ['green']],
      ['succeeded', undefined],
      ['running', ['green#2']],
      ['upcoming', undefined]
    ])
    expect(visitsOf(completed('ok'), [...fixed, activity('step/green#2', 5)]).map(([state]) => state)).toEqual([
      'succeeded',
      'succeeded',
      'succeeded',
      'succeeded'
    ])
  })

  test('a name written before a repeat and inside it stays where it ran, however far the Run goes', () => {
    const outline = [
      branchOf({ 'input.fast': [], else: [step('waitFor', 'approved'), step('waitFor', 'mergeable')] }),
      work('draft'),
      repeatOf('for (let round = 1; ; round++)', [
        step('mergeChangeRequest', 'merge'),
        step('waitFor', 'approved'),
        step('waitFor', 'mergeable')
      ])
    ]

    const steps = [
      waiting('approved', 0, 1),
      waiting('mergeable', 2, 3),
      agent('draft', 4, 5),
      activity('release/merge', 6)
    ]

    for (const count of [1, 2, 3, 4]) {
      const drawnOutline = outlineOf(running, steps.slice(0, count), outline)

      expect(takenIn(drawnOutline)).toEqual(['else'])
      expect(drawnOutline[2]?.visits?.length).toBe(count === 4 ? 1 : undefined)
    }
  })

  test('a name written on two branch sides goes to the side a Step only it holds ran on, before or after', () => {
    const outline = [
      branchOf({ x: [work('turn'), work('x')], else: [work('turn'), work('y')] }),
      branchOf({ x: [work('x2'), work('last')], else: [work('y2'), work('last')] })
    ]

    expect(
      takenIn(outlineOf(running, [agent('turn', 0, 1), agent('y', 2, 3), agent('y2', 4, 5), agent('last', 6)], outline))
    ).toEqual(['else', 'else'])
  })

  test('visits of one Step side by side each go to their own place, and one still running skips nothing', () => {
    const review = step('review', 'review', { defined: true, outline: [work('read'), work('report')] })

    const all: OutlineNode = {
      kind: 'all',
      paths: [
        { label: '#1', nodes: [review] },
        { label: '#2', nodes: [review] }
      ],
      at: 'src/loop.ts:3'
    }

    expect(drawn(outlineOf(running, [agent('review[a]/read', 0, 2), agent('review[b]/read', 1)], [all]))).toEqual([
      [
        'all: running',
        [
          '#1 (taken)',
          [
            'step review: running',
            'agentWork read as implementer: succeeded',
            'agentWork report as implementer: upcoming'
          ]
        ],
        [
          '#2 (taken)',
          [
            'step review: running',
            'agentWork read as implementer: running',
            'agentWork report as implementer: upcoming'
          ]
        ]
      ]
    ])

    const [both] = outlineOf(running, [agent('review[a]/read', 0, 2), agent('review[b]/read', 1)], [review])

    expect(both?.visits?.map(visit => visit.nodes.map(node => node.state))).toEqual([
      ['succeeded', 'upcoming'],
      ['running', 'upcoming']
    ])
  })

  test("a repeat's rounds are told apart by the part of a name its header counts", () => {
    const outline = [
      repeatOf('for (let round = 1; ; round++)', [
        work('a:${round}'),
        branchOf({ b: [work('b:${round}')] }),
        work('c:${round}')
      ])
    ]

    const visits = (steps: readonly RunGraphStep[]) =>
      outlineOf(running, steps, outline)[0]?.visits?.map(visit => visit.state)

    expect(visits([agent('a:1', 0, 1), agent('b:1', 2, 3), agent('c:1', 4)])).toEqual(['running'])
    expect(visits([agent('a:1', 0, 1), agent('c:2', 2)])).toEqual(['succeeded', 'running'])
  })

  test('a `first` drawn in several places takes its record only where the Run was', () => {
    const gate = (round = '') =>
      either({ evt: [step('waitFor', `evt${round}`)], asked: [step('ask', `merge${round}`)] }, `gate${round}`)

    const settled = [waiting('evt', 0, 3), stoppedAt(question('merge', 1), 4)]
    const record = settledFirst('evt', 4, { asked: ['merge'] }, {}, 'gate')

    const twoSides = outlineOf(
      running,
      [...settled, agent('ship', 5)],
      [branchOf({ 'input.fast': [gate()], else: [gate()] }), work('ship')],
      [record]
    )

    expect(takenIn(twoSides)).toEqual(['input.fast', 'evt'])
    expect(twoSides[0]?.paths?.[1]?.nodes[0]?.state).toBe('not_taken')

    const elseSide = outlineOf(
      running,
      [...settled, agent('y', 5)],
      [branchOf({ 'input.fast': [gate(), work('x')], else: [gate(), work('y')] })],
      [record]
    )

    expect(takenIn(elseSide)).toEqual(['else', 'evt'])

    const inner = step('green', 'green', { defined: true, outline: [gate()] })

    for (const run of [running, completed('done')]) {
      const unreached = outlineOf(run, settled, [gate(), inner], [record])[1]

      expect(unreached?.nodes?.[0]?.state).toBe(run === running ? 'upcoming' : 'not_taken')
      expect(takenIn(unreached?.nodes ?? [])).toEqual([])
    }

    const numbered = either({ evt: [step('waitFor', 'evt')], asked: [step('ask', 'merge')] }, 'g:final')

    const never = repeatOf('for (const r of rounds)', [
      either({ a: [step('waitFor', 'a:${r}')], b: [step('ask', 'b:${r}')] }, 'g:${r}')
    ])

    const final = settledFirst('evt', 4, { asked: ['merge'] }, {}, 'g:final')

    expect(outlineOf(running, settled, [never, numbered], [final]).map(node => node.state)).toEqual([
      'not_taken',
      'succeeded'
    ])
    expect(
      outlineOf(
        running,
        [agent('surprise', 0, 2), agent('ship', 5)],
        [{ kind: 'runtime', label: 'steps(plan)', at: 'src/loop.ts:5' }, work('ship'), never],
        [final]
      ).map(node => node.state)
    ).toEqual(['succeeded', 'running', 'upcoming'])
  })

  test('each round reads its own record of a `first`, in whatever order the journal gives them', () => {
    const outline = [
      repeatOf('while (true)', [
        either({ said: [step('waitFor', 'said:${round}')], built: [step('waitFor', 'built')] }, 'race:${round}')
      ])
    ]

    const firsts = [
      settledFirst('said', 4, {}, { built: ['built'] }, 'race:1'),
      settledFirst('built', 9, { said: ['said:2'] }, {}, 'race:2')
    ]

    for (const given of [firsts, firsts.toReversed()])
      expect(
        outlineOf(
          running,
          [waiting('said:1', 0, 3), waiting('built', 0, 8), stoppedAt(waiting('said:2', 5), 9)],
          outline,
          given
        )[0]?.visits?.map(visit => drawn(visit.nodes))
      ).toEqual([
        [
          [
            'first race:${round}: succeeded',
            ['said (taken)', 'waitFor said:${round}: succeeded'],
            ['built (taken)', 'waitFor built: succeeded']
          ]
        ],
        [
          [
            'first race:${round}: succeeded',
            ['said', 'waitFor said:${round}: not_taken'],
            ['built (taken)', 'waitFor built: succeeded']
          ]
        ]
      ])
  })

  test('a `first` reads no entry as one a later `first` kept', () => {
    const [earlier, later] = outlineOf(
      running,
      [waiting('a', 0, 1), waiting('approved', 2, 3), child('built', 2)],
      [
        either({ a: [step('waitFor', 'a')], built: [call('built')] }, 'earlier'),
        either({ approved: [step('waitFor', 'approved')], built: [call('built')] }, 'later')
      ],
      [settledFirst('a', 1, {}, {}, 'earlier'), settledFirst('approved', 3, {}, { built: ['built'] }, 'later')]
    )

    expect(earlier?.paths?.map(path => path.nodes[0]?.state)).toEqual(['succeeded', 'not_taken'])
    expect(later?.paths?.map(path => path.nodes[0]?.state)).toEqual(['succeeded', 'running'])
  })

  test('a Step a `first` kept reads as that Step where the Run asks for it again', () => {
    const call: OutlineNode = { kind: 'call', names: ['built'], loop: 'build', at: 'src/loop.ts:4' }

    const outline = [
      either(
        { approved: [step('waitFor', 'approved')], commented: [step('waitFor', 'commented')], built: [call] },
        'gate'
      ),
      branchOf({ "next._tag === 'approved'": [call, endOf('landed')] }),
      work('reply'),
      endOf('replied')
    ]

    const steps = (built: RunGraphStep) => [waiting('approved', 0, 3), stoppedAt(waiting('commented', 0), 4), built]
    const firsts = [settledFirst('approved', 4, { commented: ['commented'] }, { built: ['built'] }, 'gate')]

    const ended = (ok: boolean): RunGraphStep => ({
      ...child('built', 0),
      resolved: { at: at(7), ok },
      child: { runId: 'run-built', loopTitle: 'Build', display: { state: ok ? 'succeeded' : 'failed', retried: false } }
    })

    const side = (state: string, taken: boolean, end: string) => [
      `branch: ${state}`,
      [`next._tag === 'approved'${taken ? ' (taken)' : ''}`, `call built Loop build: ${state}`, `end landed: ${end}`]
    ]

    expect(drawn(outlineOf(running, steps(child('built', 0)), outline, firsts))[1]).toEqual(
      side('running', true, 'upcoming')
    )
    expect(drawn(outlineOf(completed('landed'), steps(ended(true)), outline, firsts)).slice(1)).toEqual([
      side('succeeded', true, 'succeeded'),
      'agentWork reply as implementer: not_taken',
      'end replied: not_taken'
    ])
    expect(drawn(outlineOf({ status: 'failed', output: null }, steps(ended(false)), outline, firsts))[1]).toEqual(
      side('failed', true, 'not_taken')
    )
    expect(drawn(outlineOf(running, [...steps(ended(true)), agent('reply', 8)], outline, firsts)).slice(1, 3)).toEqual([
      side('not_taken', false, 'not_taken'),
      'agentWork reply as implementer: running'
    ])

    const commented = [settledFirst('commented', 4, { approved: ['approved'] }, { built: ['built'] }, 'gate')]

    const commentedSteps = (built: RunGraphStep) => [
      stoppedAt(waiting('approved', 0), 4),
      waiting('commented', 0, 3),
      built
    ]

    expect(drawn(outlineOf(running, commentedSteps(child('built', 0)), outline, commented))[1]).toEqual(
      side('upcoming', false, 'upcoming')
    )
    expect(
      takenIn(
        outlineOf(
          completed('landed'),
          commentedSteps(ended(true)),
          [...outline.slice(0, 2), endOf('landed')],
          commented
        ).slice(1)
      )
    ).toEqual([])
    expect(
      drawn(outlineOf({ status: 'canceled', output: null }, steps(child('built', 0)), outline, firsts))[1]
    ).toEqual(side('running', true, 'not_taken'))

    const straight = [
      either({ ci: [step('waitFor', 'ci')], msg: [step('waitFor', 'msg')] }),
      step('waitFor', 'ci'),
      endOf('done')
    ]

    const kept = [settledFirst('msg', 4, {}, { ci: ['ci'] })]
    const waits = [waiting('ci', 0), waiting('msg', 0, 3)]
    const arrived = [waiting('ci', 0, 8), waiting('msg', 0, 3)]

    expect(outlineOf(running, waits, straight, kept).map(node => node.state)).toEqual([
      'succeeded',
      'running',
      'upcoming'
    ])
    expect(outlineOf(completed('done'), arrived, straight, kept).map(node => node.state)).toEqual([
      'succeeded',
      'succeeded',
      'succeeded'
    ])
    expect(
      outlineOf(running, [...arrived, agent('ship', 9)], [...straight.slice(0, 2), work('ship')], kept).map(
        node => node.state
      )
    ).toEqual(['succeeded', 'succeeded', 'running'])
  })

  test('a defined Step a `first` kept reads as its visit where the Run asks for it again', () => {
    const drafted = step('draft', 'draft', { defined: true, outline: [work('write'), step('ask', 'ok')] })

    const outline = [
      either({ drafted: [drafted], stop: [step('waitFor', 'stop')] }),
      work('note'),
      drafted,
      endOf('done')
    ]

    const steps = [agent('draft/write', 0, 6), waiting('stop', 1, 3), agent('note', 5, 6)]
    const firsts = [settledFirst('stop', 4, {}, { drafted: ['draft', 'draft/write'] })]

    expect(drawn(outlineOf(running, [...steps, question('draft/ok', 7)], outline, firsts))[2]).toEqual([
      'step draft: needs_you',
      'agentWork write as implementer: succeeded',
      'ask ok: needs_you'
    ])
    expect(
      outlineOf(
        completed('done'),
        [
          ...steps,
          { ...question('draft/ok', 7), question: 'answered', resolved: { at: at(8), ok: true } },
          activity('step/draft', 8)
        ],
        outline,
        firsts
      ).map(node => node.state)
    ).toEqual(['succeeded', 'succeeded', 'succeeded', 'succeeded'])
  })

  test('a Step raced again after a `first` kept it reads in both rounds, and the end it led to is reached', () => {
    const outline = [
      repeatOf('while (true)', [
        either(
          { commented: [step('waitFor', 'commented:${round}')], built: [step('waitFor', 'built')] },
          'race:${round}'
        ),
        branchOf({ "s._tag === 'built'": [endOf('built')] })
      ])
    ]

    const round1 = [waiting('commented:1', 0, 3), waiting('built', 0)]
    const kept = settledFirst('commented', 4, {}, { built: ['built'] }, 'race:1')
    const racing = outlineOf(running, [...round1, waiting('commented:2', 5)], outline, [kept])

    expect(racing[0]?.visits?.map(visit => visit.nodes[0]?.paths?.map(path => path.nodes[0]?.state))).toEqual([
      ['succeeded', 'running'],
      ['running', 'running']
    ])

    const [won] = outlineOf(
      completed('built'),
      [waiting('commented:1', 0, 3), waiting('built', 0, 8), stoppedAt(waiting('commented:2', 5), 9)],
      outline,
      [kept, settledFirst('built', 9, { commented: ['commented:2'] }, {}, 'race:2')]
    )

    expect(takenIn(won?.nodes ?? [])).toEqual(['built', "s._tag === 'built'"])
    expect(won?.nodes?.[1]?.paths?.[0]?.nodes[0]?.state).toBe('succeeded')
  })

  test('a Step a `first` stopped reads as not taken wherever it is drawn', () => {
    const steps = [waiting('b', 0, 3), stoppedAt(waiting('a', 0), 4), agent('next', 5)]
    const firsts = [settledFirst('b', 4, { a: ['a'] })]
    const runtime: OutlineNode = { kind: 'runtime', label: 'service.wait', at: 'src/loop.ts:3' }

    expect(drawn(outlineOf(running, steps, [runtime, work('next')], firsts))[0]).toEqual([
      'decided at run time: service.wait: succeeded',
      'b: succeeded',
      'a: not_taken'
    ])
    expect(drawn(outlineOf(running, steps, [work('next')], firsts)).slice(0, 2)).toEqual([
      'b: succeeded',
      'a: not_taken'
    ])
    expect(
      drawn(outlineOf(running, steps, [either({ 'entries(input)': [runtime] }), work('next')], firsts))[0]
    ).toEqual([
      'first either: succeeded',
      ['entries(input) (taken)', ['decided at run time: service.wait: succeeded', 'b: succeeded', 'a: not_taken']]
    ])
    expect(
      outlineOf(
        running,
        [...steps, stoppedAt(waiting('unlisted', 1), 4)],
        [either({ 'entries(input)': [step('waitFor', 'a'), step('waitFor', 'b')] }), work('next')],
        [settledFirst('b', 4, { a: ['a'], other: ['unlisted'] })]
      )[0]?.state
    ).toBe('succeeded')
  })

  test("an author's Activity keeps its whole name, inside the visit that made it", () => {
    const green = step('green', 'green', { defined: true, outline: [step('pipelineStatus', 'pipeline')] })

    const steps = [
      activity('pipeline_status/green/pipeline', 0),
      activity('green/count', 1),
      activity('calver-date/tag', 2)
    ]

    expect(drawn(outlineOf(running, steps, [green, step('artifact', 'count'), step('release', 'tag')]))).toEqual([
      ['step green: running', 'pipelineStatus pipeline: succeeded', 'green/count: succeeded'],
      'calver-date/tag: succeeded',
      'artifact count: upcoming',
      'release tag: upcoming'
    ])
  })

  test('a list in a repeat keeps its items apart in each round', () => {
    const [repeat] = outlineOf(
      running,
      [agent('build:A:1', 0, 1), agent('build:B:1', 0, 2), agent('build:A:2', 3, 4), agent('build:B:2', 3)],
      [repeatOf('for (let round = 1; ; round++)', [manyOf([work('build:${task}:${round}')])])]
    )

    expect(repeat?.visits?.map(visit => visit.nodes[0]?.visits?.map(item => [item.label, item.state]))).toEqual([
      [
        ['A', 'succeeded'],
        ['B', 'succeeded']
      ],
      [
        ['A', 'succeeded'],
        ['B', 'running']
      ]
    ])
  })

  const call = (name: string): OutlineNode => ({ kind: 'call', names: [name], loop: 'build', at: 'src/loop.ts:4' })

  const childEnding = (name: string, from: number, to: number, ok = true): RunGraphStep => ({
    ...child(name, from),
    resolved: { at: at(to), ok },
    child: {
      runId: `run-${name}`,
      loopTitle: 'Build',
      display: { state: ok ? 'succeeded' : 'failed', retried: false }
    }
  })

  const endsIn = (nodes: readonly RunOutlineNode[]): string[] =>
    nodes.flatMap(node => [
      ...(node.kind === 'end' && (node.state === 'succeeded' || node.state === 'failed') ? [node.label] : []),
      ...endsIn(node.tried ?? []),
      ...(node.paths ?? []).flatMap(path => endsIn(path.nodes)),
      ...(node.kind === 'step' ? [] : endsIn(node.nodes ?? []))
    ])

  const readEnd = (
    run: ReturnedRun,
    steps: readonly RunGraphStep[],
    outline: LoopOutline,
    firsts: readonly SettledFirst[]
  ) => {
    const read = outlineOf(run, steps, outline, firsts)

    return { taken: takenIn(read).filter(label => label !== 'commented'), ends: endsIn(read) }
  }

  const commentedFirst = either(
    { approved: [step('waitFor', 'approved')], commented: [step('waitFor', 'commented')] },
    'gate'
  )

  const commentedWon = [
    [stoppedAt(waiting('approved', 0), 4), waiting('commented', 0, 3)],
    [settledFirst('commented', 4, { approved: ['approved'] }, {}, 'gate')]
  ] as const

  test("a side that names a `first`'s loser is taken when what it tests is not that `first`'s winner, or not only", () => {
    const [waits, firsts] = commentedWon
    const after = agent('verdict', 5, 6)

    for (const [label, between] of [
      ["verdict.status === 'approved'", [work('verdict')]],
      ["verdict._tag === 'approved'", [work('verdict')]],
      ["input.mode === 'approved'", []],
      ["next._tag === 'approved' || input.force", []],
      ["next._tag is 'approved' or default", []],
      ["next._tag === 'approved'", []]
    ] as const)
      expect([
        label,
        readEnd(
          completed('landed'),
          [...waits, ...(between.length === 0 ? [] : [after])],
          [commentedFirst, ...between, branchOf({ [label]: [endOf('landed')] }), endOf('replied')],
          firsts
        )
      ]).toEqual([label, { taken: [label], ends: ['end landed'] }])
  })

  test("a side that names a `first`'s winner is taken before one that names a loser, whichever is written first", () => {
    const [waits, firsts] = commentedWon

    const sides = [
      { "next._tag === 'approved'": [endOf('done')], "next._tag === 'commented'": [endOf('done')] },
      { "'approved' === next._tag": [endOf('done')], else: [endOf('done')] },
      { "next._tag !== 'commented'": [endOf('done')], else: [endOf('done')] },
      { "!(next._tag === 'commented')": [endOf('done')], else: [endOf('done')] },
      {
        'input.x': [work('never')],
        "(next._tag === 'approved') && input.y": [endOf('done')],
        default: [endOf('done')]
      },
      { "next._tag === 'approved' && input.x": [endOf('done')], else: [endOf('done')] },
      { "next._tag is 'approved'": [endOf('done')], default: [endOf('done')] }
    ]

    for (const paths of sides) {
      const label = Object.keys(paths).at(-1) ?? ''

      expect(readEnd(completed('done'), waits, [commentedFirst, branchOf(paths)], firsts)).toEqual({
        taken: [label],
        ends: ['end done']
      })
    }
  })

  test('a condition is read against the `first` right before it, in its own scope, round and item', () => {
    const [waits, firsts] = commentedWon
    const landed = { taken: ["a._tag === 'approved'"], ends: ['end landed'] }
    const side = branchOf({ "a._tag === 'approved'": [endOf('landed')] })

    const again = either(
      { approved: [step('waitFor', 'approved:2')], commented: [step('waitFor', 'commented:2')] },
      'gate:2'
    )

    const firstApproved = settledFirst('approved', 2, { commented: ['commented'] }, {}, 'gate')

    const thenCommented = [
      waiting('approved', 0, 1),
      stoppedAt(waiting('commented', 0), 2),
      stoppedAt(waiting('approved:2', 3), 5),
      waiting('commented:2', 3, 4)
    ]

    expect(
      readEnd(
        completed('landed'),
        thenCommented,
        [commentedFirst, again, side, endOf('replied')],
        [firstApproved, settledFirst('commented', 5, { approved: ['approved:2'] }, {}, 'gate:2')]
      ).ends
    ).toEqual(['end landed'])

    const green = step('green', 'green', { defined: true, outline: [commentedFirst] })

    expect(
      readEnd(
        completed('landed'),
        [stoppedAt(waiting('green/approved', 0), 4), waiting('green/commented', 0, 3), activity('step/green', 5)],
        [green, side, endOf('replied')],
        [settledFirst('commented', 4, { approved: ['green/approved'] }, {}, 'green/gate')]
      )
    ).toEqual(landed)

    const rounds = repeatOf('while (true)', [
      either({ failed: [step('waitFor', 'failed:${n}')], passed: [step('waitFor', 'passed:${n}')] }, 'race:${n}')
    ])

    expect(
      readEnd(
        completed('red'),
        [stoppedAt(waiting('failed:1', 0), 4), waiting('passed:1', 0, 3), agent('verify', 5, 6)],
        [rounds, work('verify'), branchOf({ "checked._tag === 'failed'": [endOf('red')] }), endOf('green')],
        [settledFirst('passed', 4, { failed: ['failed:1'] }, {}, 'race:1')]
      ).ends
    ).toEqual(['end red'])

    const merged = branchOf({ "merged._tag === 'approved'": [endOf('landed')] })

    expect(
      readEnd(
        completed('landed'),
        [...waits, agent('merge', 5, 6)],
        [commentedFirst, work('merge'), merged, endOf('replied')],
        firsts
      ).ends
    ).toEqual(['end landed'])
  })

  test("a list item's side is read against its own `first`, whichever item's settled last", () => {
    const raced = manyOf([
      either(
        { approved: [step('waitFor', 'approved:${t}')], commented: [step('waitFor', 'commented:${t}')] },
        'gate:${t}'
      ),
      branchOf({ "next._tag === 'approved'": [work('report:${t}')], else: [work('report:${t}')] })
    ])

    const [list] = outlineOf(
      running,
      [
        waiting('approved:A', 0, 3),
        stoppedAt(waiting('commented:A', 0), 4),
        stoppedAt(waiting('approved:B', 0), 6),
        waiting('commented:B', 0, 5),
        agent('report:A', 7),
        agent('report:B', 7)
      ],
      [raced],
      [
        settledFirst('approved', 4, { commented: ['commented:A'] }, {}, 'gate:A'),
        settledFirst('commented', 6, { approved: ['approved:B'] }, {}, 'gate:B')
      ]
    )

    expect(list?.visits?.map(visit => takenIn(visit.nodes))).toEqual([
      ['approved', "next._tag === 'approved'"],
      ['commented', 'else']
    ])
  })

  test('items and paths side by side each go to their own side, however many are in flight', () => {
    const sides = (t: string) =>
      branchOf({
        'input.x': [work(`build:${t}`), work(`quick:${t}`)],
        else: [work(`build:${t}`), work(`review:${t}`)]
      })

    for (const count of [5, 6, 10, 40]) {
      const items = Array.from({ length: count }, (_, index) => `${index}`)

      const steps = [
        ...items.map(item => agent(`build:${item}`, Number(item), 100 + Number(item))),
        ...items.map(item => agent(`review:${item}`, 200 + Number(item), 300))
      ]

      const [list] = outlineOf(completed('done'), steps, [manyOf([sides('${t}')]), endOf('done')])

      expect(list?.visits?.map(visit => takenIn(visit.nodes))).toEqual(items.map(() => ['else']))

      const all: OutlineNode = {
        kind: 'all',
        paths: items.map(item => ({ label: `#${item}`, nodes: [sides(item)] })),
        at: 'src/loop.ts:3'
      }

      expect(takenIn(outlineOf(completed('done'), steps, [all, endOf('done')]))).toEqual(
        items.flatMap(item => [`#${item}`, 'else'])
      )

      const review = step('review', 'review', { defined: true, outline: [work('read')] })

      const [visits] = outlineOf(
        completed('done'),
        [
          ...items.map(item => agent(`review[${item}]/read`, Number(item), 100)),
          ...items.map(item => agent(`late:${item}`, 200, 300))
        ],
        [manyOf([branchOf({ 'input.x': [review, work('quick:${t}')], else: [review, work('late:${t}')] })])]
      )

      expect(visits?.visits?.map(visit => takenIn(visit.nodes))).toEqual(items.map(() => ['else']))
    }
  })

  test('a side that asks again for a kept Step stays taken once the Run goes on past it', () => {
    const built = call('built')

    const gate = either(
      { approved: [step('waitFor', 'approved')], commented: [step('waitFor', 'commented')], built: [built] },
      'gate'
    )

    const waits = [waiting('approved', 0, 3), stoppedAt(waiting('commented', 0), 4)]
    const kept = [settledFirst('approved', 4, { commented: ['commented'] }, { built: ['built'] }, 'gate')]
    const building = [...waits, child('built', 0)]
    const ended = [...waits, childEnding('built', 0, 7)]
    const shipping = [...ended, agent('ship', 8)]
    const shipped = [...ended, agent('ship', 8, 9)]
    const states = { running: 'running', succeeded: 'succeeded' }

    const read = (run: ReturnedRun, steps: readonly RunGraphStep[], outline: LoopOutline) => {
      const [, side] = outlineOf(run, steps, outline, kept)

      return [side?.paths?.map(path => path.taken), side?.paths?.map(path => path.nodes[0]?.state)]
    }

    const asks = [gate, branchOf({ "next._tag === 'approved'": [built] }), work('ship'), endOf('done')]

    expect(read(running, building, asks)).toEqual([[true], [states.running]])
    expect(read(running, ended, asks)).toEqual([[true], [states.succeeded]])
    expect(read(running, shipping, asks)).toEqual([[true], [states.succeeded]])
    expect(read(completed('done'), shipped, asks)).toEqual([[true], [states.succeeded]])

    const picks = [gate, branchOf({ "next._tag === 'built'": [], else: [built] }), work('ship'), endOf('done')]

    for (const [run, steps] of [
      [running, ended],
      [running, shipping],
      [completed('done'), shipped]
    ] as const)
      expect(read(run, steps, picks)).toEqual([
        [false, true],
        [undefined, states.succeeded]
      ])

    const leaves = [
      repeatOf('while (true)', [gate, branchOf({ "n._tag === 'approved'": [built] }), work('reply')]),
      work('ship'),
      endOf('done')
    ]

    for (const [run, steps] of [
      [running, ended],
      [running, shipping],
      [completed('done'), shipped]
    ] as const)
      expect(takenIn(outlineOf(run, steps, leaves, kept))).toContain("n._tag === 'approved'")
  })

  test('a Run goes past no place that asks again for a kept Step still running', () => {
    const built = call('built')
    const gate = either({ approved: [step('waitFor', 'approved')], built: [built] }, 'gate')
    const kept = [settledFirst('approved', 4, {}, { built: ['built'] }, 'gate')]
    const steps = [waiting('approved', 0, 3), child('built', 0), agent('ship', 5)]

    for (const paths of [
      { 'input.x': [built], else: [] },
      { 'input.x': [built], else: [endOf('early')] }
    ])
      expect(drawn(outlineOf(running, steps, [gate, branchOf(paths), work('ship')], kept))[1]).toMatchObject([
        'branch: not_taken',
        ['input.x', 'call built Loop build: not_taken'],
        expect.anything()
      ])
  })

  const triedOf = (
    nodes: readonly OutlineNode[],
    handler: readonly OutlineNode[],
    label = 'any failure'
  ): OutlineNode => ({
    kind: 'branch',
    on: 'failure',
    nodes,
    paths: [{ label, nodes: handler }],
    at: 'src/loop.ts:5'
  })

  const fails: OutlineNode = { kind: 'end', fails: true, at: 'src/loop.ts:9' }

  test('a Run goes on from a Step that failed into the handler around it, not past it', () => {
    const outline = [triedOf([work('build'), work('report'), endOf('done')], [work('report'), fails])]
    const failed = { status: 'failed', output: null } as const

    expect(drawn(outlineOf(failed, [agent('build', 0, 1, false), agent('report', 2, 3)], outline))).toEqual([
      [
        'on failure: failed',
        'agentWork build as implementer: failed',
        'agentWork report as implementer: not_taken',
        'end done: not_taken',
        [
          'any failure (taken)',
          'agentWork report as implementer: succeeded',
          'end failing, decided at run time: failed'
        ]
      ]
    ])
    expect(endsIn(outlineOf(completed('done'), [agent('build', 0, 1), agent('report', 2, 3)], outline))).toEqual([
      'end done'
    ])
    expect(
      takenIn(
        outlineOf(
          running,
          [agent('build', 0, 1, false), agent('report', 2)],
          [triedOf([triedOf([work('build')], [], 'BuildFailed'), work('report')], [work('report')])]
        )
      )
    ).toEqual(['BuildFailed'])
  })

  const check = (name: string, from: number, to: number, passed: boolean): RunGraphStep => ({
    kind: 'check',
    id: `verify/${name}`,
    name,
    startedAt: at(from),
    resolved: { at: at(to), ok: true },
    verification: { id: name, attempt: 1, status: 'completed', leased: false },
    passed
  })

  test('a Run goes on past a check that came out red', () => {
    const verify = step('verify', 'checks')
    const side = branchOf({ '!checked.passed': [endOf('red')] })
    const red = [check('checks', 0, 1, false)]

    expect(drawn(outlineOf(completed('red'), red, [verify, side, endOf('green')]))).toEqual([
      'verify checks: failed',
      ['branch: succeeded', ['!checked.passed (taken)', 'end red: succeeded']],
      'end green: not_taken'
    ])
    expect(endsIn(outlineOf(completed('red'), red, [triedOf([verify, side, endOf('green')], [fails])]))).toEqual([
      'end red'
    ])
    expect(
      takenIn(outlineOf(running, [...red, agent('report', 2)], [triedOf([verify, work('report')], [work('report')])]))
    ).toEqual([])
  })

  test('a Run that left past Steps still ahead marks the end it returned that skips the fewest', () => {
    const left = (outline: LoopOutline, status = 'done') =>
      endsIn(outlineOf(completed(status), [agent('a', 0, 1)], outline))

    expect(left([repeatOf('while (true)', [work('a'), work('b')]), endOf('done')])).toEqual(['end done'])
    expect(left([work('a'), work('b'), endOf('other'), work('c'), endOf('done')])).toEqual([])
    expect(
      left([work('a'), branchOf({ x: [work('b'), work('c'), endOf('done')], y: [work('b'), endOf('done')] })])
    ).toEqual(['end done'])
    expect(
      takenIn(
        outlineOf(
          completed('done'),
          [agent('a', 0, 1)],
          [work('a'), branchOf({ x: [work('b'), work('c'), endOf('done')], y: [work('b'), endOf('done')] })]
        )
      )
    ).toEqual(['y'])
    expect(
      left([
        work('a'),
        branchOf({ x: [work('b'), endOf('done')] }),
        { kind: 'end', runtime: true, at: 'src/loop.ts:9' }
      ])
    ).toEqual(['end decided at run time'])
    expect(left([triedOf([work('a'), work('b'), endOf('ok')], [endOf('done')])])).toEqual(['end done'])

    const unreturned = [work('a'), branchOf({ x: [work('b'), { kind: 'end', at: 'src/loop.ts:9' }] })] as const

    expect(endsIn(outlineOf({ status: 'completed', output: null }, [agent('a', 0, 1)], unreturned))).toEqual([])
    expect(
      endsIn(outlineOf({ status: 'failed', output: null }, [agent('a', 0, 1)], [work('a'), work('b'), fails]))
    ).toEqual([])
  })

  test("a Step whose name holds no key is the sequential list's item around it", () => {
    const green = step('green', 'green', { defined: true, outline: [step('pipelineStatus', 'pipeline')] })

    const visit = (name: string, minute: number) => [
      activity(`pipeline_status/${name}/pipeline`, minute),
      activity(`step/${name}`, minute)
    ]

    const items = (nodes: readonly OutlineNode[], steps: readonly RunGraphStep[]) =>
      outlineOf(running, steps, [manyOf(nodes)])[0]?.visits?.map(item => [
        item.label,
        ...item.nodes.map(node => node.state)
      ])

    expect(
      items(
        [work('build:${t}'), green, work('after:${t}')],
        [
          agent('build:A', 0, 1),
          ...visit('green', 2),
          agent('after:A', 3, 4),
          agent('build:B', 5, 6),
          ...visit('green#2', 7),
          agent('after:B', 8)
        ]
      )
    ).toEqual([
      ['A', 'succeeded', 'succeeded', 'succeeded'],
      ['B', 'succeeded', 'succeeded', 'running']
    ])
    expect(
      items(
        [green, work('build:${t}')],
        [...visit('green', 0), agent('build:A', 1, 2), ...visit('green#2', 3), agent('build:B', 4)]
      )
    ).toEqual([
      ['A', 'succeeded', 'succeeded'],
      ['B', 'succeeded', 'running']
    ])
    expect(
      items([work('build:${t}'), green], [agent('build:A', 0, 3), agent('build:B', 1, 4), ...visit('green', 5)])?.map(
        ([label]) => label
      )
    ).toEqual(['A', 'B', 'Visit 3'])
  })

  test('an Activity under the name of a defined Step Kitman also launches under goes to the one that can have made it', () => {
    const deploy = step('deploy', 'deploy', { defined: true, outline: [step('runDeploy', 'run')] })
    const steps = [activity('deploy/deploy/run', 0), activity('deploy/count', 1)]

    expect(drawn(outlineOf(running, steps, [deploy, step('artifact', 'count')]))).toEqual([
      ['step deploy: running', 'runDeploy run: succeeded', 'deploy/count: succeeded'],
      'artifact count: upcoming'
    ])
    expect(drawn(outlineOf(running, steps, [deploy, step('runDeploy', 'count')]))).toEqual([
      ['step deploy: running', 'runDeploy run: succeeded'],
      'runDeploy count: succeeded'
    ])
  })

  test('a long Run of names written in many places is drawn quickly', () => {
    const places = Array.from({ length: 15 }, (_, index) =>
      branchOf({ [`c${index}`]: [work('turn:${++turns}'), work(`own${index}:\${cycle}`)] })
    )

    const outline = [repeatOf('for (let cycle = 1; ; cycle++)', [work('read:${cycle}'), ...places])]

    const drawingOf = (rounds: number) => {
      const steps = Array.from({ length: rounds }, (_, cycle) => [
        agent(`read:${cycle}`, cycle * 10, cycle * 10 + 1),
        agent(`turn:${cycle}`, cycle * 10 + 2, cycle * 10 + 3),
        agent(`own${cycle % 15}:${cycle}`, cycle * 10 + 4, cycle * 10 + 5)
      ]).flat()

      return () => outlineOf(running, steps, outline)
    }

    const [repeat] = drawingOf(200)()

    expect(repeat?.visits?.map(visit => takenIn(visit.nodes))).toEqual(
      Array.from({ length: 200 }, (_, cycle) => [`c${cycle % 15}`])
    )

    expectNoSquareGrowth(drawingOf)
  }, 120_000)

  /** The named gate, the winner of a `first` over `approved` and `commented`, and what the journal holds of it. */
  const gateWon = (winner: 'approved' | 'commented', round: string, from: number, as?: string) => {
    const name = (entry: string) => `${entry}${round}`
    const loser = winner === 'approved' ? 'commented' : 'approved'

    return {
      node: {
        ...either(
          { approved: [step('waitFor', name('approved'))], commented: [step('waitFor', name('commented'))] },
          name('gate')
        ),
        ...(as === undefined ? undefined : { as: [as] })
      } satisfies OutlineNode,
      steps: [waiting(name(winner), from, from + 1), stoppedAt(waiting(name(loser), from), from + 2)],
      first: settledFirst(winner, from + 2, { [loser]: [name(loser)] }, {}, name('gate'))
    }
  }

  /** `branch`, whose conditions test what holds only the `first` results of each of `names`. */
  const testing = (branch: OutlineNode, ...names: readonly string[]): OutlineNode =>
    branch.kind === 'branch' && names.length > 0
      ? { ...branch, tested: Object.fromEntries(names.map(name => [name, [name]])) }
      : branch

  test('of two `first`s with the same entries, a condition is read against the one it names, else the nearest', () => {
    const reading = (
      names: readonly [string?, string?],
      between: readonly OutlineNode[],
      sides: Readonly<Record<string, readonly OutlineNode[]>>,
      more: readonly RunGraphStep[] = []
    ) => {
      const a = gateWon('approved', '', 0, names[0])
      const b = gateWon('commented', ':2', 3, names[1])

      return readEnd(
        completed('done'),
        [...a.steps, ...b.steps, ...more],
        [
          a.node,
          ...between,
          b.node,
          ...(more.length === 0 ? [] : [work('report')]),
          testing(branchOf(sides), ...names.flatMap(name => name ?? []))
        ],
        [a.first, b.first]
      ).taken.at(-1)
    }

    const sides = (condition: string) => ({ [condition]: [endOf('done')], else: [endOf('done')] })
    const approved = "b._tag === 'approved'"

    for (const between of [
      [],
      [branchOf({ "a._tag === 'commented'": [work('reply')] })],
      [branchOf({ "a._tag === 'commented'": [endOf('left')] })],
      [branchOf({ 'input.fast': [work('quick')] })]
    ])
      expect(reading(['a', 'b'], between, sides(approved))).toBe('else')

    expect(reading(['a', 'b'], [], sides("a._tag === 'approved'"))).toBe("a._tag === 'approved'")
    expect(reading(['next', 'next'], [], sides("next?._tag === 'approved'"))).toBe('else')
    expect(reading(['a', 'b'], [], sides(approved), [agent('report', 6, 7)])).toBe('else')
    expect(reading([], [branchOf({ 'input.fast': [work('quick')] })], sides(approved))).toBe('else')
    expect(reading(['a', 'b'], [], { "b._tag is 'approved'": [endOf('done')], default: [endOf('done')] })).toBe(
      'default'
    )
  })

  test('a Step another round asks for is not the one a `first` kept in this round, asked for again', () => {
    const built: OutlineNode = { kind: 'call', names: ['built:${n}'], loop: 'build', at: 'src/loop.ts:4' }

    const outline = [
      repeatOf('while (true)', [
        either({ built: [built], approved: [step('waitFor', 'approved:${n}')] }, 'gate:${n}'),
        branchOf({ "next._tag === 'approved'": [built] })
      ])
    ]

    const [repeat] = outlineOf(
      running,
      [childEnding('built:1', 0, 5), waiting('approved:1', 0, 2), child('built:2', 6), waiting('approved:2', 7)],
      outline,
      [settledFirst('approved', 3, {}, { built: ['built:1'] }, 'gate:1')]
    )

    const round = (first: string, builtState: string, side: string) => [
      [
        `first gate:\${n}: ${first}`,
        ['built (taken)', `call built:\${n} Loop build: ${builtState}`],
        ['approved (taken)', `waitFor approved:\${n}: ${first}`]
      ],
      [
        `branch: ${side}`,
        [`next._tag === 'approved'${side === 'succeeded' ? ' (taken)' : ''}`, `call built:\${n} Loop build: ${side}`]
      ]
    ]

    expect(repeat?.visits?.map(visit => drawn(visit.nodes))).toEqual([
      round('succeeded', 'succeeded', 'succeeded'),
      round('running', 'running', 'upcoming')
    ])
  })

  test('a Run goes on past a failure the code takes as a value, and past one with no handler when it did', () => {
    const taking = (node: OutlineNode, isTaken: boolean) => (isTaken ? triedOf([node], [], goesOn) : node)
    const build = (isTaken: boolean) => taking(work('build'), isTaken)

    const failed = [agent('build', 0, 1, false)]
    const lost = branchOf({ 'Result.isFailure(r)': [endOf('lost')] })

    for (const caught of [true, false]) {
      expect(readEnd(completed('lost'), failed, [build(caught), lost, endOf('done')], [])).toEqual({
        taken: [...(caught ? [goesOn] : []), 'Result.isFailure(r)'],
        ends: ['end lost']
      })
      expect(
        readEnd(
          completed('lost'),
          [agent('build:A', 0, 1), agent('build:B', 2, 3, false)],
          [taking(manyOf([work('build:${t}')]), caught), lost, endOf('done')],
          []
        ).ends
      ).toEqual(['end lost'])
    }

    const tried = triedOf([build(true), work('report'), endOf('done')], [work('report'), endOf('done')])

    expect(drawn(outlineOf(completed('done'), [...failed, agent('report', 2, 3)], [tried]))).toEqual([
      [
        'on failure: succeeded',
        ['on failure: failed', 'agentWork build as implementer: failed', [`${goesOn} (taken)`]],
        'agentWork report as implementer: succeeded',
        'end done: succeeded',
        ['any failure', 'agentWork report as implementer: not_taken', 'end done: not_taken']
      ]
    ])
    expect(
      takenIn(outlineOf(completed('done'), failed, [triedOf([build(false)], [endOf('done')]), endOf('done')]))
    ).toEqual(['any failure'])

    const blocked: OutlineNode = { kind: 'end', failure: 'Blocked', at: 'src/loop.ts:9' }

    expect(
      endsIn(
        outlineOf(
          { status: 'failed', output: null },
          [agent('tell', 0, 1, false)],
          [triedOf([taking(work('tell'), true), blocked], [work('release'), fails], 'StepFailed')]
        )
      )
    ).toEqual(['end failing Blocked'])
  })

  test("a later Step tells a round's other places from another round, though one place fits at no cost", () => {
    const outline = [
      repeatOf('while (true)', [
        work('next:${++n}'),
        branchOf({ sure: [work('next:${++n}')], '!skip': [work('work:${++n}')] })
      ])
    ]

    const [repeat] = outlineOf(running, [agent('next:1', 0, 1), agent('next:2', 2, 3), agent('work:3', 4)], outline)

    expect(repeat?.visits?.map(visit => takenIn(visit.nodes))).toEqual([[], ['!skip']])
    expect(repeat?.visits?.map(visit => visit.nodes[0]?.state)).toEqual(['succeeded', 'succeeded'])
  })

  test('a Step side by side with one still running is no other round of the repeat around them', () => {
    const outline = [
      repeatOf('while (true)', [
        work('plan:${n}'),
        {
          kind: 'all',
          paths: [
            { label: '#1', nodes: [work('build:${n}'), work('check:${n}')] },
            { label: '#2', nodes: [work('docs:${n}')] }
          ],
          at: 'src/loop.ts:3'
        }
      ])
    ]

    const [repeat] = outlineOf(
      running,
      [
        agent('plan:1', 0, 1),
        agent('build:1', 2, 4),
        agent('docs:1', 2, 6, false),
        agent('check:1', 5, 8),
        agent('plan:2', 9)
      ],
      outline
    )

    expect(
      repeat?.visits?.map(visit => visit.nodes[1]?.paths?.map(path => path.nodes.map(node => node.state)))
    ).toEqual([
      [['succeeded', 'succeeded'], ['failed']],
      [['upcoming', 'upcoming'], ['upcoming']]
    ])
  })

  test('a Run whose own code failed goes into no handler of a Step it did not reach', () => {
    const failed = { status: 'failed', output: null } as const
    const broke: OutlineNode = { kind: 'end', failure: 'Broke', at: 'src/loop.ts:9' }
    const deploy = [work('a'), triedOf([work('deploy')], [broke], 'StepFailed'), endOf('done')]
    const tapped = [work('a'), triedOf([work('b')], [work('tell'), fails]), endOf('done')]

    for (const outline of [deploy, tapped]) {
      const drawnNodes = outlineOf(failed, [agent('a', 0, 1)], outline)

      expect(takenIn(drawnNodes)).toEqual([])
      expect(endsIn(drawnNodes)).toEqual([])
    }

    expect(endsIn(outlineOf(failed, [agent('a', 0, 1), agent('deploy', 2, 3, false)], deploy))).toEqual([
      'end failing Broke'
    ])
    expect(endsIn(outlineOf(failed, [agent('a', 0, 1)], [triedOf([work('a'), work('b')], [broke])]))).toEqual([
      'end failing Broke'
    ])
  })

  test('a Run went through no `first` without its record, nor asked again for a Step another item or round kept', () => {
    const gateOf = (name: string, key: string) =>
      either(
        { approved: [step('waitFor', `approved${name}${key}`)], built: [{ ...call(`built${key}`) }] },
        `gate${name}${key}`
      )

    const raced = (key: string, from: number) => [
      waiting(`approved${key}`, from, from + 1),
      childEnding(`built${key}`, from, from + 4)
    ]

    const recordOf = (key: string, minute: number) =>
      settledFirst('approved', minute, {}, { built: [`built${key}`] }, `gate${key}`)

    const red = branchOf({ 'v.red': [gateOf(':2', '')], else: [] })

    for (const after of [[], [agent('ship', 7, 8)]])
      expect(
        takenIn(
          outlineOf(
            completed('done'),
            [...raced('', 0), check('checks', 2, 5, true), ...after],
            [
              gateOf('', ''),
              step('verify', 'checks'),
              red,
              ...(after.length === 0 ? [] : [work('ship')]),
              endOf('done')
            ],
            [recordOf('', 2)]
          )
        )
      ).toEqual(['approved', 'built'])

    const again = (hole: string) => [
      work(`prep:${hole}`),
      branchOf({ race: [gateOf('', `:${hole}`)] }),
      branchOf({ x: [call(`built:${hole}`)] })
    ]

    for (const [container, key, next] of [
      [manyOf(again('${t}')), 'A', 'B'],
      [repeatOf('for (let n = 1; n < 3; n++)', again('${n}')), '1', '2'],
      [repeatOf('while (true)', again('${n}')), '1', '2']
    ] as const) {
      const [node] = outlineOf(
        completed('done'),
        [agent(`prep:${key}`, 0, 1), ...raced(`:${key}`, 2), agent(`prep:${next}`, 7, 8)],
        [container, endOf('done')],
        [recordOf(`:${key}`, 4)]
      )

      expect(takenIn(node?.visits?.at(1)?.nodes ?? [])).toEqual([])
    }
  })

  test('a Step a `first` kept that failed is where the Run asked again, on through its handler or past it', () => {
    const steps = [waiting('approved', 0, 1), childEnding('built', 0, 5, false), agent('ship', 7, 8)]
    const kept = [settledFirst('approved', 2, {}, { built: ['built'] }, 'gate')]
    const gate = either({ approved: [step('waitFor', 'approved')], built: [call('built')] }, 'gate')

    for (const again of [
      call('built'),
      triedOf([call('built')], []),
      triedOf([call('built')], [], goesOn),
      triedOf([call('built')], [], 'StepFailed')
    ]) {
      const stateOf = (nodes: readonly OutlineNode[], run: ReturnedRun = completed('done')) =>
        outlineOf(run, steps, [gate, ...nodes, work('ship'), endOf('done')], kept)[1]

      expect(stateOf([again])?.state).toBe('failed')
      expect(
        takenIn([stateOf([branchOf({ "next._tag === 'approved'": [again] })])].flatMap(node => node ?? [])).at(0)
      ).toBe("next._tag === 'approved'")
      expect(stateOf([branchOf({ "next._tag === 'built'": [again] })])?.state).toBe('not_taken')
    }

    const handled = outlineOf(
      completed('done'),
      [...steps.slice(0, 2), agent('fix', 6, 7)],
      [gate, triedOf([call('built')], [work('fix')]), endOf('done')],
      kept
    )

    expect(drawn(handled)[1]).toEqual([
      'on failure: succeeded',
      'call built Loop build: failed',
      ['any failure (taken)', 'agentWork fix as implementer: succeeded']
    ])
  })

  test('the winner of a `first` in a tried part is read after it, and by what a side or tried part begins with', () => {
    const { node: gate, steps, first } = gateWon('commented', '', 0, 'next')
    const tried = triedOf([gate], [], 'WaitTimedOut')

    expect(
      readEnd(
        completed('stopped'),
        steps,
        [
          tried,
          branchOf({ 'next === undefined': [endOf('late')] }),
          branchOf({ "next._tag === 'approved'": [endOf('stopped')] }),
          endOf('stopped')
        ],
        [first]
      )
    ).toEqual({ taken: [], ends: ['end stopped'] })

    const inside = (nodes: readonly OutlineNode[]) =>
      branchOf({ "next._tag !== 'built'": [branchOf({ "next._tag === 'approved'": nodes, else: nodes })] })

    const otherwise = ["next._tag !== 'built'", 'else']

    expect(readEnd(completed('done'), steps, [gate, inside([endOf('done')]), endOf('done')], [first]).taken).toEqual(
      otherwise
    )
    expect(
      takenIn(outlineOf(running, [...steps, agent('reply', 4)], [gate, inside([work('reply')])], [first]).slice(1))
    ).toEqual(otherwise)

    const raced = either({ approved: [step('waitFor', 'approved')], built: [call('built')] }, 'gate')
    const kept = [settledFirst('approved', 2, {}, { built: ['built'] }, 'gate')]

    for (const asks of [
      branchOf({ "next._tag === 'built'": [], else: [call('built')] }),
      branchOf({ "next._tag === 'approved'": [call('built')] })
    ])
      for (const ok of [true, false]) {
        const [, part] = outlineOf(
          completed('done'),
          [waiting('approved', 0, 1), childEnding('built', 0, 5, ok), agent('ship', 7, 8)],
          [raced, triedOf([asks], []), work('ship'), endOf('done')],
          kept
        )

        expect(part?.tried?.[0]?.state).toBe(ok ? 'succeeded' : 'failed')
      }
  })

  test('each list item and path side by side asks again for its own kept Step', () => {
    const body = (key: string) => [
      either({ approved: [step('waitFor', `approved:${key}`)], built: [call(`built:${key}`)] }, `gate:${key}`),
      work(`review:${key}`),
      call(`built:${key}`)
    ]

    const all: OutlineNode = {
      kind: 'all',
      paths: ['A', 'B'].map(key => ({ label: key, nodes: body(key) })),
      at: 'src/loop.ts:3'
    }

    const reached = ['A', 'B'].flatMap(key => [waiting(`approved:${key}`, 0, 1), agent(`review:${key}`, 3, 4)])
    const kept = ['A', 'B'].map(key => settledFirst('approved', 2, {}, { built: [`built:${key}`] }, `gate:${key}`))
    const ended = [childEnding('built:A', 0, 5), childEnding('built:B', 0, 6)]

    const statesIn = (run: ReturnedRun, builds: readonly RunGraphStep[], outline: LoopOutline) => {
      const [node] = outlineOf(run, [...reached, ...builds], [...outline, endOf('done')], kept)

      return (node?.visits ?? node?.paths)?.map(({ nodes }) => nodes[2]?.state)
    }

    for (const outline of [[manyOf(body('${t}'))], [all]]) {
      expect(statesIn(running, [child('built:A', 0), child('built:B', 0)], outline)).toEqual(['running', 'running'])
      expect(statesIn(running, [childEnding('built:A', 0, 5), child('built:B', 0)], outline)).toEqual([
        'succeeded',
        'running'
      ])
      expect(statesIn(completed('done'), ended, outline)).toEqual(['succeeded', 'succeeded'])
      expect(statesIn({ status: 'canceled', output: null }, ended, outline)).toEqual(['succeeded', 'succeeded'])
    }

    const stillReviewing = [
      waiting('approved:A', 0, 1),
      agent('review:A', 3, 4),
      waiting('approved:B', 0, 1),
      agent('review:B', 3)
    ]

    expect(
      outlineOf(running, [...stillReviewing, child('built:A', 0), child('built:B', 0)], [all], kept)[0]?.paths?.map(
        ({ nodes }) => nodes[2]?.state
      )
    ).toEqual(['running', 'upcoming'])
  })

  const matching = (
    tried: readonly OutlineNode[],
    onFailure: readonly OutlineNode[],
    onSuccess: readonly OutlineNode[]
  ): OutlineNode => ({
    kind: 'branch',
    on: 'failure',
    nodes: tried,
    paths: [
      { label: 'onFailure', nodes: onFailure },
      { label: 'onSuccess', on: 'success', nodes: onSuccess }
    ],
    at: 'src/loop.ts:5'
  })

  const inSequence = (...paths: readonly (readonly OutlineNode[])[]): OutlineNode => ({
    kind: 'all',
    sequential: true,
    paths: paths.map((nodes, index) => ({ label: `#${index + 1}`, nodes })),
    at: 'src/loop.ts:3'
  })

  const listInSequence = (nodes: readonly OutlineNode[]): OutlineNode => ({
    kind: 'many',
    label: 'Effect.forEach(tasks)',
    sequential: true,
    nodes,
    at: 'src/loop.ts:2'
  })

  const runtimePart: OutlineNode = { kind: 'runtime', label: 'steps()', at: 'src/loop.ts:4' }

  const canceled = { status: 'canceled', output: null } as const

  const tapped = (node: OutlineNode): OutlineNode =>
    triedOf([node], [{ kind: 'end', fails: true, caught: true, at: 'src/loop.ts:9' }])

  test('a Run does not go round a written repeat past a Step that failed, as a retry does', () => {
    const steps = [agent('a:1', 0, 1, false), agent('a:2', 2)]

    const takenOf = (label: string, node: OutlineNode) =>
      takenIn(outlineOf(running, steps, [triedOf([repeatOf(label, [node])], [work('s'), work('a:${m}')])]))

    for (const node of [work('a:${n}'), tapped(work('a:${n}'))]) {
      expect(takenOf('while (true)', node)).toEqual(['any failure'])
      expect(takenOf('Effect.retry(policy)', node)).toEqual([])
    }
  })

  test('a Run goes on past a Step in a tried part only where its callbacks let it', () => {
    const asked = (first: OutlineNode, steps: readonly RunGraphStep[], run: ReturnedRun = running) =>
      takenIn(
        outlineOf(run, steps, [
          branchOf({ x: [first], else: [triedOf([work('a')], [])] }),
          ...(run === running ? [work('c')] : [])
        ])
      ).at(0)

    const aDone = agent('a', 0, 1)
    const aFailed = agent('a', 0, 1, false)

    expect(asked(matching([work('a')], [], [work('b')]), [aDone, agent('c', 2)])).toBe('else')
    expect(asked(matching([work('a')], [], [work('b')]), [aDone], completed(''))).toBe('else')
    expect(asked(matching([work('a')], [work('f')], [branchOf({ y: [work('b')] })]), [aFailed, agent('c', 2)])).toBe(
      'else'
    )
    expect(
      takenIn(
        outlineOf(
          running,
          [aDone, agent('b', 2)],
          [branchOf({ x: [matching([work('a'), work('z')], [], [work('b')])], else: [work('a'), work('b')] })]
        )
      )
    ).toEqual(['else'])
  })

  test("what a tried part had left to do is not taken once its failure's handler runs", () => {
    expect(
      drawn(
        outlineOf(
          running,
          [agent('a', 0, 1, false), agent('tell', 2)],
          [triedOf([work('a'), work('b')], [work('tell')]), work('c')]
        )
      )
    ).toEqual([
      [
        'on failure: running',
        'agentWork a as implementer: failed',
        'agentWork b as implementer: not_taken',
        ['any failure (taken)', 'agentWork tell as implementer: running']
      ],
      'agentWork c as implementer: upcoming'
    ])
  })

  test('a red check is no failure that a handler with nothing to run takes', () => {
    const takenOf = (red: boolean) =>
      takenIn(
        outlineOf(
          running,
          [red ? check('checks', 0, 1, false) : agent('checks', 0, 1, false), agent('ship', 2)],
          [triedOf([red ? step('verify', 'checks') : work('checks')], []), work('ship')]
        )
      )

    expect(takenOf(true)).toEqual([])
    expect(takenOf(false)).toEqual(['any failure'])
  })

  test('a condition is left open between two `first`s beside it that differ, and where one it passed may have run', () => {
    const a = gateWon('approved', '', 0)
    const b = gateWon('commented', ':2', 3)
    const sides = { "_tag === 'approved'": [endOf('done')], else: [endOf('done')] }
    const end = completed('done')

    expect(
      readEnd(end, [...a.steps, ...b.steps], [a.node, b.node, branchOf(sides)], [a.first, b.first]).taken.at(-1)
    ).toBe("_tag === 'approved'")

    const first = gateWon('approved', '', 0, 'next')
    const second = gateWon('commented', ':2', 3, 'next')
    const test = testing(branchOf({ "next._tag === 'commented'": [endOf('done')], else: [endOf('done')] }), 'next')

    expect(
      readEnd(
        end,
        [...first.steps, ...second.steps],
        [first.node, branchOf({ x: [second.node] }), test],
        [first.first, second.first]
      ).taken.at(-1)
    ).toBe("next._tag === 'commented'")
  })

  test('a side after the one the winner sends the Run to is not taken', () => {
    const { node, steps, first } = gateWon('approved', '', 0)

    expect(
      takenIn(
        outlineOf(
          running,
          [...steps, agent('reply', 4)],
          [node, branchOf({ "next._tag === 'approved'": [work('ok')], 'input.x': [work('reply')] }), work('reply')],
          [first]
        ).slice(1)
      )
    ).toEqual([])
  })

  const keeps = (key = '', kept = 'built') =>
    either({ approved: [step('waitFor', `approved${key}`)], [kept]: [call(`${kept}${key}`)] }, `gate${key}`)

  const keptRecord = (key: string, minute: number, kept = 'built') =>
    settledFirst('approved', minute, {}, { [kept]: [`${kept}${key}`] }, `gate${key}`)

  const keptOf = (ok: boolean, to = 5) => [waiting('approved', 0, 1), childEnding('built', 0, to, ok)]

  test('a Step a `first` kept that failed is gone on from into its handler', () => {
    const [, part] = outlineOf(
      running,
      [...keptOf(false), agent('fix', 6)],
      [keeps(), triedOf([call('built'), work('fix')], [work('fix')])],
      [keptRecord('', 2)]
    )

    expect(takenIn(part === undefined ? [] : [part])).toEqual(['any failure'])
  })

  test('a Run that stopped surely asked again for what follows a kept Step only where its failure goes no further', () => {
    const stateOfOther = (part: OutlineNode, ok = false) => {
      const steps = [...keptOf(ok), waiting('approved:2', 2, 3), childEnding('other:2', 2, 5)]

      const outline = outlineOf(
        canceled,
        steps,
        [keeps(), keeps(':2', 'other'), part, call('other:2')],
        [keptRecord('', 1), keptRecord(':2', 3, 'other')]
      )

      return outline.at(-1)?.state
    }

    expect(stateOfOther(call('built'))).toBe('not_taken')
    expect(stateOfOther(call('built'), true)).toBe('succeeded')
    expect(stateOfOther(triedOf([call('built')], [], goesOn))).toBe('succeeded')
    expect(stateOfOther(triedOf([call('built')], [work('fix')]))).toBe('not_taken')
    expect(stateOfOther(matching([call('built')], [], [work('b')]), true)).toBe('not_taken')
    expect(stateOfOther(matching([call('built')], [], []), true)).toBe('succeeded')
  })

  test('no path after one still under way, nor a list item that is over, asks again for a kept Step', () => {
    const [, all] = outlineOf(
      canceled,
      [...keptOf(true), agent('review', 3)],
      [keeps(), inSequence([work('review')], [call('built')])],
      [keptRecord('', 2)]
    )

    expect(all?.paths?.map(path => path.taken)).toEqual([true, false])

    const item = (key: string, from: number) => [
      waiting(`approved:${key}`, from, from + 1),
      child(`built:${key}`, from)
    ]

    const body = [keeps(':${t}'), work('after:${t}'), branchOf({ x: [call('built:${t}')] })]

    const [list] = outlineOf(
      running,
      [...item('A', 0), agent('after:A', 3, 4), ...item('B', 5)],
      [listInSequence(body)],
      [keptRecord(':A', 1), keptRecord(':B', 6)]
    )

    expect(list?.visits?.map(visit => visit.nodes[2]?.state)).toEqual(['not_taken', 'upcoming'])
  })

  test('a path of Effects that run one after another is reached once the one before it is over', () => {
    const paths = inSequence([work('a'), work('c')], [work('b')])
    const started = [agent('a', 0, 1), agent('b', 2, 3)]

    expect(takenIn(outlineOf(running, started, [branchOf({ x: [paths], else: [work('a'), work('b')] })])).at(0)).toBe(
      'else'
    )
    expect(takenIn(outlineOf(running, [agent('b', 2, 3)], [branchOf({ x: [paths], else: [work('b')] })])).at(0)).toBe(
      'else'
    )
    expect(
      takenIn(
        outlineOf(
          running,
          [...started, agent('d', 4)],
          [branchOf({ x: [paths, work('d')], else: [work('a'), work('b'), work('y'), work('z'), work('d')] })]
        )
      ).at(0)
    ).toBe('x')
    expect(outlineOf(running, started, [inSequence([work('b')], [work('a')]), work('b')]).at(-1)?.state).toBe(
      'succeeded'
    )
  })

  test('a list goes on to the next item, and past its last, with what each asked for again', () => {
    const body = [keeps(':${t}'), work('review:${t}'), call('built:${t}')]

    const item = (key: string, from: number) => [
      waiting(`approved:${key}`, from, from + 1),
      childEnding(`built:${key}`, from, from + 4),
      agent(`review:${key}`, from + 2, from + 3)
    ]

    const records = [keptRecord(':A', 1), keptRecord(':B', 11)]

    for (const sequential of [true, false]) {
      const list = sequential ? listInSequence(body) : manyOf(body)

      const states = (steps: readonly RunGraphStep[]) =>
        outlineOf(running, [...item('A', 0), ...steps], [list, work('ship')], records)[0]?.visits?.map(
          visit => visit.nodes[2]?.state
        )

      expect(states([...item('B', 10), agent('ship', 16)])).toEqual(['succeeded', 'succeeded'])

      if (!sequential) continue

      expect(states([waiting('approved:B', 10, 11), agent('review:B', 12)])).toEqual(['succeeded', 'upcoming'])
      expect(states([waiting('approved:B', 10, 11), child('built:B', 10), agent('review:B', 12, 13)])).toEqual([
        'succeeded',
        'running'
      ])
    }
  })

  test('a round asks again for no Step another round kept', () => {
    const [repeat] = outlineOf(
      running,
      [waiting('approved:1', 0, 1), childEnding('built:1', 0, 3), agent('prep:2', 5, 6)],
      [repeatOf('while (true)', [branchOf({ race: [keeps(':${n}')], else: [work('prep:${n}')] }), call('built:${n}')])],
      [keptRecord(':1', 2)]
    )

    expect(repeat?.visits?.map(visit => visit.nodes[1]?.state)).toEqual(['succeeded', 'upcoming'])
  })

  test("a sequential list's items are over once the next starts, whatever is known to run on", () => {
    const green = step('green', 'green', { defined: true, outline: [step('pipelineStatus', 'pipeline')] })

    const visit = (name: string, minute: number) => [
      activity(`pipeline_status/${name}/pipeline`, minute),
      activity(`step/${name}`, minute)
    ]

    const [list] = outlineOf(
      running,
      [
        waiting('approved:A', 0, 1),
        child('built:A', 0),
        ...visit('green', 3),
        waiting('approved:B', 5, 6),
        ...visit('green#2', 8)
      ],
      [listInSequence([keeps(':${t}'), green])],
      [keptRecord(':A', 2), settledFirst('approved', 7, {}, {}, 'gate:B')]
    )

    expect(list?.visits?.map(({ label, nodes }) => [label, nodes[1]?.visits?.map(inner => inner.label)])).toEqual([
      ['A', ['green']],
      ['B', ['green#2']]
    ])

    const [claims] = outlineOf(
      running,
      [launchedClaim('turn:A', 0), launchedClaim('turn:B', 0)],
      [listInSequence([step('claim', 'turn:${t}'), step('ask', 'merge:${t}')])]
    )

    expect(claims?.visits?.map(({ nodes }) => nodes[1]?.state)).toEqual(['not_taken', 'upcoming'])
  })

  test('a Step the outline lacks fills the run-time part it is at, and none past a Step the Run did not ask for', () => {
    const x = agent('x', 2, 3)

    const part = (outline: readonly RunOutlineNode[]) =>
      outline
        .find(node => node.kind === 'runtime')
        ?.nodes?.filter(node => node.unlisted !== true)
        .map(node => node.label)

    const past = outlineOf(
      running,
      [agent('a', 0, 1), x, agent('c', 4)],
      [work('a'), work('b'), runtimePart, work('c')]
    )

    expect([past[1]?.label, past[1]?.unlisted, part(past)]).toEqual(['x', true, []])
    expect(
      part(outlineOf(running, [agent('a', 0, 1), x, agent('y', 4, 5)], [work('a'), runtimePart, work('c')]))
    ).toEqual(['x', 'y'])

    const [repeat] = outlineOf(
      running,
      [agent('a:1', 0, 1), x],
      [repeatOf('while (true)', [runtimePart, work('a:${n}')])]
    )

    expect(repeat?.visits?.map(visit => part(visit.nodes))).toEqual([[], ['x']])

    const [list] = outlineOf(running, [agent('s:A', 0, 1), agent('s:B', 0), x], [manyOf([work('s:${t}'), runtimePart])])

    expect(list?.visits?.map(visit => part(visit.nodes))).toEqual([['x'], []])
  })

  test('a Step the outline lacks that came last tells how its place was left', () => {
    const stray = (ok: boolean) => [agent('a', 0, 1), agent('stray', 2, 3, ok)]
    const broke: OutlineNode = { kind: 'end', failure: 'Broke', at: 'src/loop.ts:9' }
    const failedRun = { status: 'failed', output: null } as const

    expect(
      takenIn(outlineOf(completed('done'), stray(false), [triedOf([work('a'), endOf('done')], [endOf('done')])]))
    ).toEqual(['any failure'])
    expect(
      takenIn(outlineOf(completed('done'), stray(true), [triedOf([work('a'), endOf('done')], [endOf('done')])]))
    ).toEqual([])
    expect(endsIn(outlineOf(failedRun, stray(true), [triedOf([work('a')], [broke]), endOf('done')]))).toEqual([])
    expect(endsIn(outlineOf(failedRun, stray(false), [triedOf([work('a')], [broke]), endOf('done')]))).toEqual([
      'end failing Broke'
    ])
  })

  test("an agent's second try is asked for where its first was, in the same round", () => {
    const [repeat] = outlineOf(
      running,
      [agent('plan:1', 0, 1, false), agent('plan:1:again', 2, 3), agent('plan:2', 4)],
      [repeatOf('while (true)', [step('agentWorkOnce', 'plan:${n}')])]
    )

    expect(repeat?.visits?.map(visit => visit.nodes[0]?.steps?.length)).toEqual([2, 1])
  })

  test("a list in a repeat is told apart by no part of a name that tells the repeat's rounds", () => {
    const labels = (header: string, own: readonly OutlineNode[], steps: readonly string[]) => {
      const [repeat] = outlineOf(
        running,
        steps.map((name, index) => agent(name, index * 2, index * 2 + 1)),
        [repeatOf(header, [...own, manyOf([work('build:${round}:${task}')])])]
      )

      return repeat?.visits?.map(visit => visit.nodes.at(-1)?.visits?.map(item => item.label))
    }

    expect(labels('while (true)', [], ['build:1:A', 'build:2:A'])).toEqual([['A'], ['A']])
    expect(labels('for (let round = first; ; round = next())', [], ['build:x:A', 'build:y:A'])).toEqual([['A'], ['A']])
    expect(labels('while (true)', [work('plan:${round}')], ['plan:x', 'build:x:A', 'plan:y', 'build:y:A'])).toEqual([
      ['A'],
      ['A']
    ])
    expect(labels('while (true)', [], ['build:x:A', 'build:x:B', 'build:y:A'])).toEqual([['A', 'B'], ['A']])
  })

  test('a long Run that keeps a Step in each round is drawn quickly', () => {
    const outline = [
      repeatOf('while (true)', [
        either({ approved: [step('waitFor', 'approved:${n}')], built: [call('built:${n}')] }, 'gate:${n}'),
        branchOf({ "next._tag === 'approved'": [call('built:${n}')] }),
        branchOf({ 'input.x': [work('a:${n}')], else: [work('b:${n}')] })
      ])
    ]

    const roundsOf = (length: number) => Array.from({ length }, (_, index) => index + 1)

    const drawingOf = (length: number) => {
      const rounds = roundsOf(length)

      const steps = rounds.flatMap(n => [
        waiting(`approved:${n}`, n * 10, n * 10 + 1),
        childEnding(`built:${n}`, n * 10, n * 10 + 4),
        agent(`${n % 2 === 0 ? 'a' : 'b'}:${n}`, n * 10 + 5, n * 10 + 6)
      ])

      const firsts = rounds.map(n => settledFirst('approved', n * 10 + 2, {}, { built: [`built:${n}`] }, `gate:${n}`))

      return () => outlineOf(running, steps, outline, firsts)
    }

    const [repeat] = drawingOf(200)()

    expect(repeat?.visits?.map(visit => takenIn(visit.nodes))).toEqual(
      roundsOf(200).map(n => ['approved', 'built', "next._tag === 'approved'", n % 2 === 0 ? 'input.x' : 'else'])
    )

    expectNoSquareGrowth(drawingOf)
  }, 120_000)

  test('a Loop built before outlines draws only its columns', () => {
    expect(runGraph(running, [agent('implement', 0)]).outline).toBeUndefined()
  })
})
