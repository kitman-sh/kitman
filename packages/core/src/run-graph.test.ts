import { describe, expect, test } from 'vitest'
import type { RunGraph, RunGraphNode } from './loop'
import { runGraph, runMiniGraph, runStepStates, type RunGraphStep } from './run-graph'
import { runGraphLayout, type RunVisit } from './run-tickets'

const at = (minute: number) => new Date(Date.UTC(2026, 9, 9, 10, minute)).toISOString()

type Step<Kind extends RunGraphStep['kind']> = Extract<RunGraphStep, { kind: Kind }>

const ended = (from: number, to: number | undefined, ok = true) => ({
  startedAt: at(from),
  ...(to === undefined ? undefined : { resolved: { at: at(to), ok } })
})

const agent = (
  name: string,
  from: number,
  to?: number,
  statuses: readonly ('waiting' | 'completed' | 'failed')[] = [to === undefined ? 'waiting' : 'completed']
): Step<'agent'> => ({
  kind: 'agent',
  id: `agent_work/${name}`,
  name,
  ...ended(from, to),
  attempts: statuses.map((status, index) => ({
    id: `${name}-${index + 1}`,
    attempt: index + 1,
    status,
    leased: true,
    ...(status === 'failed' ? { failureSummary: 'crashed' } : undefined)
  }))
})

const check = (name: string, from: number, to: number): Step<'check'> => ({
  kind: 'check',
  id: `verify/${name}`,
  name,
  ...ended(from, to),
  passed: true,
  verification: { id: `verification-${name}`, attempt: 1, status: 'completed', leased: true }
})

const child = (
  name: string,
  from: number,
  ended?: { readonly at: number; readonly state: 'succeeded' | 'failed' }
): Step<'child'> => ({
  kind: 'child',
  id: `call/${name}`,
  name,
  startedAt: at(from),
  ...(ended === undefined ? undefined : { resolved: { at: at(ended.at), ok: ended.state === 'succeeded' } }),
  child: { runId: `run-${name}`, loopTitle: 'Build', display: { state: ended?.state ?? 'running', retried: false } }
})

const activity = (name: string, minute: number, outcome?: string): RunGraphStep => ({
  kind: 'activity',
  id: name,
  name,
  recordedAt: at(minute),
  ok: true,
  ...(outcome === undefined ? undefined : { outcome })
})

const running = { status: 'running', output: null } as const

const names = (graph: RunGraph) => graph.columns.map(column => column.map(node => node.name))

const visit = (name: string, minute: number, outcome: string, more: Partial<RunVisit> = {}): RunVisit => ({
  name,
  at: at(minute),
  payload: {},
  outcome,
  ...more
})

const question = (name: string, from: number, to?: number): Step<'question'> => ({
  kind: 'question',
  id: `ask/${name}`,
  name,
  ...ended(from, to),
  question: to === undefined ? 'open' : 'answered'
})

const ticket = (key: string, blockedBy: readonly string[] = []) => ({
  key,
  title: `Build ${key}`,
  body: '',
  acceptanceCriteria: [],
  blockedBy: [...blockedBy]
})

/** The journal of a Plan Run that implements these tickets, up to its first wave. */
const implementing = (...tickets: readonly ReturnType<typeof ticket>[]) => [
  visit('chosen', 3, 'FileAsTasks'),
  visit('filed', 3, 'Filed', { payload: { tickets: [ticket('dropped')], revision: 1 } }),
  visit('chosen#2', 4, 'ImplementNow', { payload: { filed: false } }),
  visit('filed#2', 4, 'Filed', { payload: { tickets: [...tickets], revision: 2 } })
]

const buildOf = (key: string) => `ticketBuilt[${key}]/buildTried/build`

const states = (graph: RunGraph) =>
  graph.waves?.map(wave => wave.map(entry => [entry.key, entry.status, entry.outcome ?? 'open']))

describe('a Plan Run’s tickets', () => {
  test('are one entry each in their wave: merged, waiting on a person, building and not reached', () => {
    const graph = runGraph(
      running,
      [
        activity('integration_branch/integrated[default]/head', 5),
        child(buildOf('api'), 6, { at: 10, state: 'succeeded' }),
        child(buildOf('cli'), 6, { at: 11, state: 'succeeded' }),
        child(buildOf('docs'), 6),
        activity('merge_change_request/ticketBuilt[api]/mergeTried/merge', 11),
        activity('merge_change_request/ticketBuilt[cli]/mergeTried/merge', 12),
        question('ticketBuilt[cli]/mergeTried/conflict', 12)
      ],
      [],
      [
        ...implementing(ticket('api'), ticket('cli'), ticket('docs'), ticket('web', ['api'])),
        visit('ticketBuilt[api]', 12, 'Merged')
      ]
    )

    expect(states(graph)).toEqual([
      [
        ['api', 'succeeded', 'merged'],
        ['cli', 'needs_you', 'open'],
        ['docs', 'running', 'open']
      ],
      [['web', 'queued', 'open']]
    ])
    expect(graph.waves?.[0]?.[1]).toMatchObject({
      title: 'Build cli',
      startedAt: at(6),
      steps: [
        'call/ticketBuilt[cli]/buildTried/build',
        'merge_change_request/ticketBuilt[cli]/mergeTried/merge',
        'ask/ticketBuilt[cli]/mergeTried/conflict'
      ]
    })
  })

  test('show one that waits for its blockers as reached, with that wait among its Steps', () => {
    const graph = runGraph(
      running,
      [activity('blockers_in_base/ticketBased[api]/blockersAwaited/baseLooked/read', 6)],
      [],
      implementing(ticket('api'), ticket('cli'))
    )

    expect(states(graph)).toEqual([
      [
        ['api', 'running', 'open'],
        ['cli', 'queued', 'open']
      ]
    ])
    expect(graph.waves?.[0]?.[0]?.steps).toEqual(['blockers_in_base/ticketBased[api]/blockersAwaited/baseLooked/read'])
  })

  test('keep one entry through a rebuild and a retry, in the wave’s one column', () => {
    const steps = [
      activity('integration_branch/integrated[default]/head', 5),
      child(buildOf('api'), 6, { at: 10, state: 'succeeded' }),
      child(buildOf('cli'), 6, { at: 7, state: 'failed' }),
      question('ticketBuilt[api]/mergeTried/conflict', 11, 12),
      activity('integration_branch/ticketBuilt[api]/integrated[default]/head', 13),
      child('ticketBuilt[api]/buildTried#2/build', 14, { at: 20, state: 'succeeded' }),
      activity('step/ticketBuilt[api]', 21),
      question('retried[cli]/failureAnswered/failed', 22)
    ]

    const visits = [
      ...implementing(ticket('api'), ticket('cli'), ticket('web', ['cli'])),
      visit('ticketBuilt[cli]/buildTried', 7, 'Failed'),
      visit('ticketBuilt[cli]', 7, 'Failed'),
      visit('ticketBuilt[api]', 21, 'Merged')
    ]

    const asked = runGraph(running, steps, [], visits)

    expect(states(asked)).toEqual([
      [
        ['api', 'succeeded', 'merged'],
        ['cli', 'needs_you', 'open']
      ],
      [['web', 'queued', 'open']]
    ])
    expect(
      runGraphLayout(asked).map(column =>
        column.kind === 'wave' ? column.tickets.map(entry => entry.key) : column.nodes.map(node => node.name)
      )
    ).toEqual([['integration_branch/integrated[default]/head'], ['api', 'cli'], ['web']])
    expect(runMiniGraph(asked)).toEqual(['succeeded', 'needs_you', 'queued'])

    const skipped = runGraph(
      running,
      steps,
      [],
      [...visits, visit('retried[cli]', 23, 'Skipped', { result: { _tag: 'Skipped', failed: true } })]
    )

    expect(states(skipped)).toEqual([
      [
        ['api', 'succeeded', 'merged'],
        ['cli', 'failed', 'failed']
      ],
      [['web', 'stopped', 'skipped']]
    ])
  })

  test('show one whose retry waits for its integration branch to be caught up as going on, with those it blocks', () => {
    const visits = [
      ...implementing(ticket('cli'), ticket('web', ['cli'])),
      visit('ticketBuilt[cli]', 7, 'Failed'),
      visit('retried[cli]', 9, 'RetryBehind')
    ]

    const answered = question('retried[cli]/failureAnswered/failed', 8, 9)

    const statesAfter = (steps: readonly RunGraphStep[], ...more: readonly RunVisit[]) =>
      states(runGraph(running, [answered, ...steps], [], [...visits, ...more]))

    expect(statesAfter([])).toEqual([[['cli', 'running', 'open']], [['web', 'queued', 'open']]])
    expect(statesAfter([child('retried[cli]#2/ticketBuilt[cli]/buildTried/build', 10)])).toEqual([
      [['cli', 'running', 'open']],
      [['web', 'queued', 'open']]
    ])
    expect(statesAfter([], visit('retried[cli]#2', 12, 'Merged'))).toEqual([
      [['cli', 'succeeded', 'merged']],
      [['web', 'queued', 'open']]
    ])
  })

  test('show a failed ticket as failed, a skipped one as skipped with those it blocks, and all that is left once stopped', () => {
    const visits = [
      ...implementing(ticket('api'), ticket('cli'), ticket('docs'), ticket('web', ['docs']), ticket('e2e', ['web'])),
      visit('ticketBuilt[api]', 7, 'Merged'),
      visit('ticketBuilt[cli]', 8, 'Failed'),
      visit('ticketBuilt[docs]', 9, 'Skipped', { result: { _tag: 'Skipped' } })
    ]

    expect(states(runGraph(running, [], [], visits))).toEqual([
      [
        ['api', 'succeeded', 'merged'],
        ['cli', 'failed', 'failed'],
        ['docs', 'stopped', 'skipped']
      ],
      [['web', 'stopped', 'skipped']],
      [['e2e', 'stopped', 'skipped']]
    ])

    const stopped = [
      ...implementing(ticket('cli'), ticket('web'), ticket('e2e', ['web'])),
      visit('ticketBuilt[cli]', 7, 'Failed'),
      visit('ticketBuilt[web]', 7, 'Merged'),
      visit('retried[cli]', 8, 'Stopped')
    ]

    expect(states(runGraph(running, [], [], stopped))).toEqual([
      [
        ['cli', 'failed', 'failed'],
        ['web', 'succeeded', 'merged']
      ],
      [['e2e', 'stopped', 'skipped']]
    ])
  })

  test('stop with a Run that settled before it ended them', () => {
    const graph = runGraph(
      { status: 'canceled', output: null },
      [child(buildOf('api'), 6)],
      [],
      implementing(ticket('api'), ticket('web', ['api']))
    )

    expect(states(graph)).toEqual([[['api', 'stopped', 'open']], [['web', 'stopped', 'open']]])
  })

  test('are read when the planner gave one no repository', () => {
    const graph = runGraph(
      running,
      [],
      [],
      [
        visit('chosen', 3, 'ImplementNow', { payload: { filed: false } }),
        visit('filed', 4, 'Filed', {
          payload: {
            tickets: [
              { ...ticket('api'), repoBindingId: 'repo-b' },
              { ...ticket('cli'), repoBindingId: null }
            ]
          }
        })
      ]
    )

    expect(states(graph)).toEqual([
      [
        ['cli', 'queued', 'open'],
        ['api', 'queued', 'open']
      ]
    ])
  })

  test('are those of the revision it implements, filed already or once it is', () => {
    const filedAs = (name: string, key: string) => visit(name, 4, 'Filed', { payload: { tickets: [ticket(key)] } })

    const implemented = (filed: boolean) => [
      visit('chosen', 3, 'FileAsTasks', { payload: { filed: false } }),
      filedAs('filed', 'first'),
      visit('chosen#2', 5, 'ImplementNow', { payload: { filed } })
    ]

    expect(states(runGraph(running, [], [], implemented(true)))).toEqual([[['first', 'queued', 'open']]])
    expect(runGraph(running, [], [], implemented(false))).not.toHaveProperty('waves')
    expect(states(runGraph(running, [], [], [...implemented(false), filedAs('filed#2', 'second')]))).toEqual([
      [['second', 'queued', 'open']]
    ])
  })

  test('end with their last Step, though a resume writes their visits again', () => {
    const resumedAt = 1400

    const graph = runGraph(
      running,
      [
        child(buildOf('api'), 6, { at: 10, state: 'succeeded' }),
        activity('merge_change_request/ticketBuilt[api]/mergeTried/merge', 12),
        activity('step/ticketBuilt[api]/mergeTried', resumedAt),
        activity('step/ticketBuilt[api]', resumedAt)
      ],
      [],
      [
        ...implementing(ticket('api'), ticket('docs')),
        visit('ticketBuilt[api]', resumedAt, 'Merged'),
        visit('ticketBuilt[docs]', 9, 'Merged')
      ]
    )

    expect(graph.waves?.flat().map(({ startedAt, endedAt }) => [startedAt, endedAt])).toEqual([
      [at(6), at(12)],
      [at(9), at(9)]
    ])
  })

  test('show only once the Run implements them, and in no Run of another Loop', () => {
    const filed = visit('filed', 3, 'Filed', { payload: { tickets: [ticket('api')], revision: 1 } })

    expect(runGraph(running, [], [], [visit('chosen', 3, 'FileAsTasks'), filed])).not.toHaveProperty('waves')
    expect(runGraph(running, [child('build', 1)], [], [visit('green', 2, 'Green')])).not.toHaveProperty('waves')
  })

  test('read left to right with the Steps around them, each wave after the one before it', () => {
    const graph = runGraph(
      running,
      [
        agent('drafted/plan', 0, 3),
        activity('integration_branch/integrated[default]/head', 5),
        child(buildOf('api'), 6, { at: 10, state: 'succeeded' }),
        activity('integration_branch/integrated[default]#2/head', 12),
        child(buildOf('web'), 13, { at: 20, state: 'succeeded' }),
        activity('change_request/delivered/deliver:repo-a', 22)
      ],
      [],
      [
        ...implementing(ticket('api'), ticket('web', ['api']), ticket('e2e', ['web'])),
        visit('ticketBuilt[api]', 11, 'Merged'),
        visit('ticketBuilt[web]', 21, 'Skipped')
      ]
    )

    expect(
      runGraphLayout(graph).map(column =>
        column.kind === 'wave' ? `wave ${column.wave}` : column.nodes.map(node => node.name).join()
      )
    ).toEqual([
      'drafted/plan',
      'integration_branch/integrated[default]/head',
      'wave 1',
      'integration_branch/integrated[default]#2/head',
      'wave 2',
      'wave 3',
      'change_request/delivered/deliver:repo-a'
    ])

    const starting = runGraph(
      running,
      [agent('drafted/plan', 0, 3)],
      [],
      implementing(ticket('api'), ticket('web', ['api']))
    )

    expect(runGraphLayout(starting).map(column => column.kind)).toEqual(['steps', 'wave', 'wave'])
  })
})

describe('runGraph', () => {
  test('stacks parallel review seats in one column and reads rounds left to right', () => {
    const graph = runGraph({ status: 'completed', output: null }, [
      agent('implement', 0, 10),
      check('verify:1', 11, 12),
      agent('review:correctness:1', 13, 20),
      agent('review:security:1', 13, 18),
      agent('fix:1', 21, 30),
      check('verify:2', 31, 32),
      agent('review:correctness:2', 33, 38),
      agent('review:security:2', 34, 40),
      activity('change_request/change-request', 41)
    ])

    expect(names(graph)).toEqual([
      ['implement'],
      ['verify:1'],
      ['review:correctness:1', 'review:security:1'],
      ['fix:1'],
      ['verify:2'],
      ['review:correctness:2', 'review:security:2'],
      ['change_request/change-request']
    ])
  })

  test('stacks a Plan Run’s Child Runs called at once in one column, each with its display state', () => {
    const graph = runGraph(running, [
      agent('plan', 0, 5),
      child('build:KIT-1', 6),
      child('build:KIT-2', 6),
      child('build:KIT-3', 7)
    ])

    expect(names(graph)).toEqual([['plan'], ['build:KIT-1', 'build:KIT-2', 'build:KIT-3']])
    expect(graph.columns[1]?.[0]).toMatchObject({
      kind: 'child',
      status: 'running',
      child: { runId: 'run-build:KIT-1', loopTitle: 'Build', display: { state: 'running' } }
    })
  })

  test('shows a running Child Run that waits only for a Runner slot as queued, but not one that waits on a person', () => {
    const queued = { ...child('review', 1), waitsOnlyForSlot: true }

    const asking: RunGraphStep = {
      ...child('judge', 1),
      child: { runId: 'run-judge', loopTitle: 'Judge', display: { state: 'needs_you', retried: false } },
      waitsOnlyForSlot: true
    }

    const graph = runGraph(running, [queued, child('build', 1), asking])

    expect(graph.columns[0]?.map(node => node.status)).toEqual(['queued', 'running', 'needs_you'])
    expect(runMiniGraph(runGraph(running, [queued]))).toEqual(['queued'])
  })

  test('keeps a still-running Step’s column open, so a Step starting after it joins it', () => {
    const graph = runGraph(running, [
      agent('implement', 0, 10),
      agent('review:correctness:1', 11),
      agent('review:security:1', 11, 14),
      agent('notes', 15)
    ])

    expect(names(graph)).toEqual([['implement'], ['review:correctness:1', 'review:security:1', 'notes']])
    expect(graph.columns[1]?.[0]).not.toHaveProperty('endedAt')
    expect(graph.columns[1]?.[0]?.status).toBe('running')
  })

  test('puts an Activity recorded while an agent Step runs in that Step’s column', () => {
    const graph = runGraph(running, [
      agent('implement', 0, 10),
      activity('note/progress', 4),
      agent('fix:1', 11, 12),
      activity('started-at', 13)
    ])

    expect(names(graph)).toEqual([['implement', 'note/progress'], ['fix:1'], ['started-at']])
  })

  test('ends a Step an Activity launched when its deferred resolves, as it resolved', () => {
    const deploy = (launched: NonNullable<Step<'activity'>['launched']>, status: 'running' | 'canceled' = 'running') =>
      runGraph({ status, output: null }, [
        { kind: 'activity', id: 'deploy/prod', name: 'deploy/prod', recordedAt: at(0), ok: true, launched }
      ]).columns[0]?.[0]

    const verification = { id: 'verification-prod', attempt: 1, status: 'waiting', leased: true } as const

    expect(deploy({ verification })).toMatchObject({ kind: 'activity', status: 'running', startedAt: at(0) })
    expect(deploy({ verification })).not.toHaveProperty('endedAt')
    expect(deploy({ verification: { ...verification, leased: false } })?.status).toBe('queued')
    expect(deploy({ verification: { ...verification, status: 'canceled' } }, 'canceled')?.status).toBe('stopped')
    expect(deploy({})?.status).toBe('running')
    expect(deploy({}, 'canceled')?.status).toBe('stopped')
    expect(deploy({ resolved: { at: at(5), ok: true } })).toMatchObject({ status: 'succeeded', endedAt: at(5) })
    expect(deploy({ verification, resolved: { at: at(5), ok: false } })).toMatchObject({
      status: 'failed',
      endedAt: at(5)
    })
  })

  test('ends a launch no earlier than it was recorded', () => {
    const [node] = runGraph(running, [
      {
        kind: 'activity',
        id: 'claim/turn',
        name: 'claim/turn',
        recordedAt: at(2),
        ok: true,
        launched: { resolved: { at: at(1), ok: true } }
      }
    ]).columns.flat()

    expect(node).toMatchObject({ status: 'succeeded', startedAt: at(2), endedAt: at(2) })
  })

  test('ends a claim or a wait a `first` stopped when it did, so later Steps start new columns', () => {
    const graph = runGraph({ status: 'completed', output: null }, [
      {
        kind: 'activity',
        id: 'claim/turn',
        name: 'claim/turn',
        recordedAt: at(0),
        ok: true,
        launched: { stoppedAt: at(2) }
      },
      { kind: 'wait', id: 'wait_for/event', name: 'event', startedAt: at(0), stoppedAt: at(2) },
      agent('build', 3, 4),
      agent('test', 5, 6)
    ])

    expect(names(graph)).toEqual([['claim/turn', 'event'], ['build'], ['test']])
    expect(graph.columns[0]).toMatchObject([
      { status: 'stopped', endedAt: at(2) },
      { status: 'stopped', endedAt: at(2) }
    ])
  })

  test('ends a Step of any kind a `first` stopped when it did, and keeps the end of one that came before', () => {
    const stoppedAt = at(3)

    const kinds: readonly RunGraphStep[] = [
      { ...agent('work', 1), stoppedAt },
      { kind: 'check', id: 'verify/checks', name: 'checks', startedAt: at(1), stoppedAt },
      { ...child('build', 1), stoppedAt },
      { kind: 'question', id: 'ask/merge', name: 'merge', startedAt: at(1), question: 'open', stoppedAt }
    ]

    for (const step of kinds) {
      const graph = runGraph(running, [step, agent('next', 4)])

      expect(graph.columns.map(column => column.map(node => [node.status, node.endedAt]))).toEqual([
        [['stopped', stoppedAt]],
        [['running', undefined]]
      ])
    }

    const [before, after] = [agent('work', 1, 2), agent('work', 1, 4)].map(
      step => runGraph(running, [{ ...step, stoppedAt }]).columns[0]?.[0]
    )

    expect(before).toMatchObject({ status: 'succeeded', endedAt: at(2) })
    expect(after).toMatchObject({ status: 'stopped', endedAt: at(3) })
  })

  test('keeps a Step retried after a failure as one node with both attempts', () => {
    const graph = runGraph(running, [agent('implement', 0, 20, ['failed', 'completed']), check('verify:1', 21, 22)])

    expect(names(graph)).toEqual([['implement'], ['verify:1']])
    expect(graph.columns[0]?.[0]).toMatchObject({
      status: 'succeeded',
      startedAt: at(0),
      endedAt: at(20),
      attempts: [
        { id: 'implement-1', attempt: 1, status: 'failed', failureSummary: 'crashed' },
        { id: 'implement-2', attempt: 2, status: 'succeeded' }
      ]
    })
  })

  test('shows each node in the display vocabulary', () => {
    const graph = runGraph({ status: 'canceled', output: null }, [
      { kind: 'question', id: 'ask/scope', name: 'scope', startedAt: at(0), question: 'open' },
      { ...agent('queued', 1), attempts: [{ id: 'q-1', attempt: 1, status: 'waiting', leased: false }] },
      { ...agent('broke', 2), resolved: { at: at(3), ok: false } },
      { kind: 'wait', id: 'DurableClock/nap', name: 'nap', startedAt: at(4) },
      { ...check('verify:1', 5, 6), passed: false }
    ])

    expect(graph.columns.flat().map(node => [node.name, node.status])).toEqual([
      ['scope', 'needs_you'],
      ['queued', 'queued'],
      ['broke', 'failed'],
      ['nap', 'stopped'],
      ['verify:1', 'failed']
    ])
  })

  test('shows an interrupted command as stopped with outcome interrupted, followed by its succeeded rerun', () => {
    const graph = runGraph(running, [
      {
        kind: 'activity',
        id: 'command/run/command',
        name: 'command/run/command',
        recordedAt: at(0),
        ok: true,
        outcome: 'interrupted',
        launched: {
          interrupted: true,
          resolved: { at: at(2), ok: true },
          verification: { id: 'ver-1', attempt: 1, status: 'completed', leased: false }
        }
      },
      {
        kind: 'activity',
        id: 'command/run/command:2',
        name: 'command/run/command:2',
        recordedAt: at(3),
        ok: true,
        launched: {
          resolved: { at: at(5), ok: true },
          verification: { id: 'ver-2', attempt: 1, status: 'completed', leased: false }
        }
      }
    ])

    expect(graph.columns.flat().map(node => ({ id: node.id, status: node.status, outcome: node.outcome }))).toEqual([
      { id: 'command/run/command', status: 'stopped', outcome: 'interrupted' },
      { id: 'command/run/command:2', status: 'succeeded', outcome: undefined }
    ])
  })
})

const node = (name: string, status: RunGraphNode['status']): RunGraphNode => ({
  id: name,
  name,
  kind: 'agent',
  status,
  startedAt: at(0),
  attempts: []
})

describe('a defined Step’s visit', () => {
  test('is a node with how it ended', () => {
    const { columns } = runGraph(running, [
      activity('step/climbed', 2, 'Kept'),
      activity('step/climbed#2', 4, 'Reverted'),
      activity('artifact/report', 5)
    ])

    expect(columns.flat().map(({ name, outcome }) => [name, outcome])).toEqual([
      ['step/climbed', 'Kept'],
      ['step/climbed#2', 'Reverted'],
      ['artifact/report', undefined]
    ])
  })
})

describe('runMiniGraph', () => {
  test('gives each column its worst node, so a failed seat beside a succeeded one shows failed', () => {
    const graph = runGraph({ status: 'failed', output: null }, [
      agent('review:correctness', 0, 5),
      { ...agent('review:standards', 0), resolved: { at: at(6), ok: false } },
      check('verify:1', 7, 8)
    ])

    expect(runMiniGraph(graph)).toEqual(['failed', 'succeeded'])
  })

  test('shows a running column, then an open Question column as needs you', () => {
    expect(runMiniGraph({ columns: [[node('implement', 'running')], [node('scope', 'needs_you')]] })).toEqual([
      'running',
      'needs_you'
    ])
  })

  test('ranks failed, needs you, blocked, stopped, partial, running, queued, then succeeded', () => {
    const order = ['failed', 'needs_you', 'blocked', 'stopped', 'partial', 'running', 'queued', 'succeeded'] as const

    expect(
      order.map(
        (_state, index) =>
          runMiniGraph({
            columns: [
              order
                .slice(index)
                .reverse()
                .map(state => node(state, state))
            ]
          })[0]
      )
    ).toEqual(order)
  })
})

describe('runStepStates', () => {
  test('gives every Step its own status, so Steps side by side in one column are each counted', () => {
    const graph = runGraph({ status: 'failed', output: null }, [
      agent('review:correctness', 0, 5),
      { ...agent('review:standards', 0), resolved: { at: at(6), ok: false } },
      { ...agent('review:security', 0), resolved: { at: at(6), ok: false } },
      check('verify:1', 7, 8)
    ])

    expect(runMiniGraph(graph)).toEqual(['failed', 'succeeded'])
    expect(runStepStates(graph).toSorted()).toEqual(['failed', 'failed', 'succeeded', 'succeeded'])
  })
})
