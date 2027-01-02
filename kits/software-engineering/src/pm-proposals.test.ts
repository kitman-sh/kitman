import { describe, expect, it } from 'bun:test'
import {
  actionsOfJournal,
  scriptedFailure,
  testLoop,
  type RecordedEvent,
  type ProposalGrounds
} from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import pm from './pm'

const visionId = 'vision-1'

let sequence = 500

const event = (type: string, data: RecordedEvent['data']): RecordedEvent => {
  sequence += 1

  return {
    sequence,
    id: `${type}:${sequence}`,
    type,
    occurredAt: '2026-12-11T10:00:00.000Z',
    correlation: { visionId },
    data
  }
}

const measure = {
  id: 'measure-1',
  name: 'Build finish rate',
  unit: '%',
  direction: 'up' as const,
  target: 95,
  values: [{ value: 80, at: '2026-12-10T10:00:00.000Z' }]
}

const mission = (name: string, rank: number) => ({
  name,
  promise: `${name} holds.`,
  scope: { in: [name], out: [] },
  rationale: `Serves Build finish rate (${name}).`,
  measureIds: ['measure-1'],
  rank,
  teamId: 'team-1'
})

const groundsOf = (proposals: ProposalGrounds['proposals'] = [], status = 'active'): ProposalGrounds => ({
  vision: { id: visionId, name: 'Calm delivery', status },
  measures: [measure],
  missions: [{ id: 'm-1', name: 'Stable API', status: 'active', promise: 'The API stays stable.' }],
  proposals,
  teams: [{ id: 'team-1', name: 'Kitman' }],
  at: '2026-12-11T09:00:00.000Z'
})

const listed = {
  missions: {
    missions: [{ id: 'm-1', name: 'Stable API', status: 'planned', visionId, gateReady: false }],
    cursor: 100
  }
}

const ended = () => event('vision.status_changed', { visionId, from: 'active', to: 'canceled' })

const proposalRounds = (ran: { readonly agentLaunches: readonly { readonly step: string }[] }) =>
  ran.agentLaunches.map(launch => launch.step).filter(step => step.startsWith('shape:'))

const scripted = (events: readonly RecordedEvent[], start = 'planned') => ({
  hostSteps: {
    ...listed,
    'shape_context:start': groundsOf([], start),
    ...Object.fromEntries(events.map(recorded => [`shape_context:${recorded.sequence}`, groundsOf()]))
  },
  outputs: Object.fromEntries(
    ['start', ...events.map(recorded => String(recorded.sequence))].map(key => [`shape:${key}`, { entries: [] }])
  )
})

const run = (script: Parameters<typeof testLoop>[1]) => Effect.runPromise(testLoop(pm, script))

describe('pm shaping its Vision', () => {
  it('shapes on each trigger, first on a PM started for an already active Vision, and on no other Event', async () => {
    const activated = event('vision.status_changed', { visionId, from: 'paused', to: 'active' })
    const completed = event('mission.completed', { missionId: 'm-1', visionId, by: 'auto' })
    const away = event('vision.measure_moved', { visionId, measureId: 'measure-1', moved: 'away', onTarget: false })
    const asked = event('vision.shape_requested', { visionId, requestedBy: 'owner' })

    const others = [
      event('vision.measure_moved', { visionId, measureId: 'measure-1', moved: 'toward', onTarget: false }),
      event('vision.measure_moved', { visionId, measureId: 'measure-1', moved: 'away', onTarget: true }),
      event('vision.shape_requested', { visionId: 'vision-2', requestedBy: 'owner' }),
      event('vision.status_changed', { visionId, from: 'active', to: 'paused' }),
      event('mission.completed', { missionId: 'elsewhere', by: 'auto' }),
      event('mission.status_changed', { missionId: 'm-1', visionId, from: 'planned', to: 'paused' })
    ]

    const recordedEvents = [activated, completed, away, asked, ...others, ended()]

    const ran = await run({ input: { visionId }, recordedEvents, ...scripted(recordedEvents, 'active') })

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(proposalRounds(ran)).toEqual([
      'shape:start',
      `shape:${activated.sequence}`,
      `shape:${completed.sequence}`,
      `shape:${away.sequence}`,
      `shape:${asked.sequence}`
    ])
    // The start shape follows the snapshot its Event reads start from.
    expect(ran.steps[0]?.name).toBe('missions')
    expect(ran.steps.findIndex(step => step.name === 'shape_context:start')).toBeGreaterThan(0)
  })

  it('starts the Child Runs of the Missions its snapshot shows active before its start shape', async () => {
    const recordedEvents = [ended()]
    const script = scripted(recordedEvents, 'active')

    const ran = await run({
      input: { visionId },
      recordedEvents,
      ...script,
      hostSteps: {
        ...script.hostSteps,
        missions: {
          ...listed.missions,
          missions: [{ id: 'm-1', name: 'Stable API', status: 'active', visionId, gateReady: false }]
        }
      }
    })

    const names = ran.steps.map(step => step.name)

    expect(names.indexOf('mission:m-1')).toBeGreaterThan(0)
    expect(names.indexOf('mission:m-1')).toBeLessThan(names.indexOf('shape_context:start'))
  })

  it('does not shape at start a Vision that is not active', async () => {
    const recordedEvents = [ended()]

    const ran = await run({ input: { visionId }, recordedEvents, ...scripted(recordedEvents) })

    expect(proposalRounds(ran)).toEqual([])
  })

  it('carries the Vision measures, its Missions and Proposals, and its standing orders, into the shape prompt', async () => {
    const recordedEvents = [ended()]

    const ran = await run({ input: { visionId }, recordedEvents, ...scripted(recordedEvents, 'active') })
    const prompt = ran.agentLaunches.find(launch => launch.step === 'shape:start')?.prompt ?? ''

    expect(prompt).toContain(
      '- Build finish rate (measure-1): target 95 %, higher is better; newest values 80 at 2026-12-10T10:00:00.000Z'
    )
    expect(prompt).toContain('- Stable API (m-1), active: The API stays stable.')
    expect(prompt).toContain('- Kitman (team-1)')
    expect(prompt).toContain('Follow the standing orders in your brief.')
    expect(prompt).toContain('its Runs and Builds so far')
  })

  const promptOf = async (grounds: ProposalGrounds) => {
    const ran = await run({
      input: { visionId },
      recordedEvents: [ended()],
      hostSteps: { ...listed, 'shape_context:start': grounds },
      outputs: { 'shape:start': { entries: [] } }
    })

    return ran.agentLaunches.find(launch => launch.step === 'shape:start')?.prompt ?? ''
  }

  const activeSince = '2026-12-11T08:59:30.000Z'

  it("carries the Vision's description, when it became active, and why each measure without a value has none", async () => {
    const valueless = (id: string, noValue: 'no_change' | 'overdue') => ({ ...measure, id, values: [], noValue })

    const prompt = await promptOf({
      ...groundsOf(),
      vision: { ...groundsOf().vision, description: 'Kitman builds itself.', activeSince },
      measures: [valueless('measure-new', 'no_change'), valueless('measure-late', 'overdue')]
    })

    const line = (id: string) => prompt.split('\n').find(text => text.includes(`(${id})`))

    expect(prompt).toContain('Kitman builds itself.')
    expect(prompt).toContain(`became active at ${activeSince}`)
    expect(line('measure-new')).toContain('none yet, as no change it counts has happened; it is not broken')
    expect(line('measure-late')).toContain('Kitman should have recorded one')
  })

  it('says what a catalog measure counts, and the fact that makes one without a value overdue', async () => {
    const counts = "Open Bug Tasks in this Vision's visible Missions (ignores window)."
    const overdueReason = 'Kitman handled a change or Schedule fire for this measure, but recorded no value.'

    const prompt = await promptOf({
      ...groundsOf(),
      measures: [{ ...measure, id: 'measure-late', values: [], counts, noValue: 'overdue', overdueReason }]
    })

    expect(prompt.split('\n').find(text => text.includes('(measure-late)'))).toMatch(
      new RegExp(
        `newest values none, and it is overdue: ${RegExp.escape(overdueReason)} It counts: ${RegExp.escape(counts)}$`,
        'u'
      )
    )
  })

  it("says what the Vision's record holds, for the agent to choose what to read", async () => {
    const prompt = await promptOf({
      ...groundsOf(),
      record: {
        runs: {
          outcomes: { running: 1, succeeded: 4000, partial: 3, failed: 250, stopped: 2 },
          spend: { tokens: { input: '900', output: '80', cached: '7' }, unreportedAttempts: 1 }
        },
        bugTasks: 12,
        firewatchRuns: 6,
        releases: 5,
        unplannedTasks: 40
      }
    })

    expect(prompt).toContain('4000 succeeded, 3 partial, 250 failed')
    expect(prompt).toContain('at least 900 input')
    expect(prompt).toContain('12 Bug Tasks, 40 Tasks in no Mission')
  })

  it('stays within a tenth of a 200,000-token context however much the Vision holds, and says how to read the rest', async () => {
    const many = <Item>(item: (index: number) => Item) => Array.from({ length: 3_000 }, (_, index) => item(index))

    const prompt = await promptOf({
      ...groundsOf(
        many(index => ({
          proposalId: `p-${index}`,
          revision: 1,
          status: 'proposed',
          ours: index === 2_999,
          mission: { ...mission(`Mission ${index}`, index + 1), rationale: 'because '.repeat(100) }
        }))
      ),
      vision: {
        id: visionId,
        name: 'Calm delivery',
        status: 'active',
        description: 'd'.repeat(50_000),
        activeSince
      },
      measures: many(index => ({ ...measure, id: `measure-${index}` })),
      missions: many(index => ({ id: `m-${index}`, name: 'n', status: 'active', promise: 'p'.repeat(10_000) })),
      teams: many(index => ({ id: `team-${index}`, name: 'Team' }))
    })

    // At 3 characters a token.
    expect(prompt.length).toBeLessThanOrEqual(60_000)
    expect(prompt).toContain('Withdraw one of ours')
    // The Proposal it may revise comes first.
    expect(prompt).toContain('"proposalId": "p-2999"')

    for (const read of ['description', 'measures', 'missions', 'proposals', 'teams'])
      expect(prompt).toContain(`with vision_record, read ${read}.`)
  })

  it('cuts a long line between whole characters and says how to read that item whole', async () => {
    // The two Promises start one code unit apart, so one of the cuts would fall inside an emoji.
    const prompt = await promptOf({
      ...groundsOf(),
      missions: ['', 'x'].map((lead, index) => ({
        id: `m-${index}`,
        name: 'Long',
        status: 'active',
        promise: `${lead}${'😀'.repeat(1_900)}`
      }))
    })

    // Half a character, which Postgres refuses in JSON.
    expect(prompt).not.toMatch(/\p{Surrogate}/u)

    for (const id of ['m-0', 'm-1']) {
      const line = prompt.split('\n').find(text => text.startsWith(`- Long (${id})`)) ?? ''

      expect(line).toEndWith(`… [cut: read it whole with vision_record, read missions, id ${id}]`)
      expect(line.length).toBeLessThanOrEqual(2_000)
    }
  })

  it('names each open Proposal it has no room to show, and shows the others whole', async () => {
    const open = (proposalId: string, ours: boolean, scope: readonly string[] = []) => ({
      proposalId,
      revision: 1,
      status: 'proposed',
      ours,
      mission: { ...mission(`Mission ${proposalId}`, 1), scope: { in: scope, out: [] } }
    })

    const prompt = await promptOf(
      groundsOf([
        open(
          'p-huge',
          true,
          Array.from({ length: 100 }, () => 's'.repeat(4_000))
        ),
        open('p-small', true),
        open(
          'p-theirs',
          false,
          Array.from({ length: 5 }, () => 't'.repeat(4_000))
        )
      ])
    )

    expect(prompt).toContain('"proposalId": "p-small"')
    expect(prompt).toContain('- Mission p-huge (p-huge), ours')
    expect(prompt).toContain('- Mission p-theirs (p-theirs), not ours')
    expect(prompt).toContain('with vision_record, read proposals')
  })

  it('files a New entry once, and a resumed or replayed PM adds no Proposal', async () => {
    const recordedEvents = [ended()]

    const script = {
      input: { visionId },
      recordedEvents,
      ...scripted(recordedEvents, 'active'),
      outputs: { 'shape:start': { entries: [{ _tag: 'New', ...mission('Faster builds', 1) }] } }
    }

    const first = await run(script)
    const proposed = first.steps.filter(step => step.kind === 'propose_mission').map(step => step.name)

    expect(proposed).toEqual(['propose:start:1:Faster builds'])

    // Held right after its initial shape: the checkpoint a pause or a restart keeps.
    const checkpoint = {
      ...first.journal,
      activities: Object.fromEntries(
        Object.entries(first.journal.activities).filter(
          ([key]) => key.includes(':start') || key.startsWith('action/proposed:start')
        )
      )
    }

    const resumed = await run({ ...script, journal: checkpoint })
    const replayed = await run({ ...script, journal: first.journal })

    expect(resumed.activities.filter(name => name.startsWith('propose_mission'))).toEqual([])
    expect(resumed.agentLaunches.filter(launch => launch.step === 'shape:start')).toEqual([])
    expect(replayed.activities).toEqual([])
    expect(replayed.steps.filter(step => step.kind === 'propose_mission').map(step => step.name)).toEqual(proposed)
  })

  it('revises an open Proposal by id and by name, withdraws one, and files each New entry with its rank and rationale', async () => {
    const ours = (proposalId: string, name: string, rank: number) => ({
      proposalId,
      revision: 1,
      status: 'proposed',
      ours: true,
      mission: mission(name, rank)
    })

    const recordedEvents = [ended()]

    const ran = await run({
      input: { visionId },
      recordedEvents,
      hostSteps: {
        ...listed,
        'shape_context:start': groundsOf([
          ours('p-by-id', 'Faster builds', 4),
          ours('p-by-name', 'Fewer bugs', 5),
          ours('p-stale', 'Old idea', 6)
        ])
      },
      outputs: {
        'shape:start': {
          entries: [
            { _tag: 'New', ...mission('Fresh start', 3) },
            { _tag: 'Revise', proposalId: 'p-by-id', ...mission('Faster builds', 1) },
            { _tag: 'New', ...mission('Fewer bugs', 2) },
            { _tag: 'Withdraw', proposalId: 'p-stale', reason: 'No longer serves a measure off target' }
          ]
        }
      }
    })

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(ran.steps.filter(step => step.kind === 'revise_mission_proposal').map(step => step.name)).toEqual([
      'revise:start:p-by-id',
      'revise:start:p-by-name'
    ])
    expect(ran.steps.filter(step => step.kind === 'propose_mission').map(step => step.name)).toEqual([
      'propose:start:3:Fresh start'
    ])
    expect(ran.steps.filter(step => step.kind === 'withdraw_mission_proposal').map(step => step.name)).toEqual([
      'withdraw:start:p-stale'
    ])
    expect(
      actionsOfJournal(ran.journal.activities)
        .filter(({ entry }) => entry.subject.type === 'proposal')
        .map(({ entry }) => [entry.fact, entry.reason])
    ).toEqual([
      [{ kind: 'withdrawn', proposalId: 'p-stale' }, 'No longer serves a measure off target'],
      [
        { kind: 'revised', proposalId: 'p-by-id', name: 'Faster builds', rank: 1 },
        'Serves Build finish rate (Faster builds).'
      ],
      [
        { kind: 'revised', proposalId: 'p-by-name', name: 'Fewer bugs', rank: 2 },
        'Serves Build finish rate (Fewer bugs).'
      ],
      [
        { kind: 'proposed', proposalId: 'proposal:Fresh start', name: 'Fresh start', rank: 3 },
        'Serves Build finish rate (Fresh start).'
      ]
    ])
  })

  it('journals a New entry Kitman refuses, and a shape that fails, and goes on driving its Missions', async () => {
    const asked = event('vision.shape_requested', { visionId, requestedBy: 'owner' })
    const recordedEvents = [asked, ended()]

    const ran = await run({
      input: { visionId },
      recordedEvents,
      hostSteps: {
        ...listed,
        'shape_context:start': groundsOf(),
        [`shape_context:${asked.sequence}`]: groundsOf(),
        'propose:start:1:Guessed team': scriptedFailure('Team team-guess not found', 'invalid_mission')
      },
      outputs: {
        'shape:start': { entries: [{ _tag: 'New', ...mission('Guessed team', 1) }] },
        [`shape:${asked.sequence}`]: scriptedFailure('the agent gave up')
      }
    })

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(actionsOfJournal(ran.journal.activities).map(({ entry }) => [entry.kind, entry.subject.type])).toEqual([
      ['refused', 'vision'],
      ['shape_failed', 'vision']
    ])
    // Only the shape that finished is recorded, so the next shape reads the failed one's window too.
    expect(ran.steps.filter(step => step.kind === 'record_proposal_round').map(step => step.name)).toEqual([
      'shaped:start'
    ])
  })

  it('journals a shape Kitman refuses its grounds, asks no agent, and goes on driving its Missions', async () => {
    const asked = event('vision.shape_requested', { visionId, requestedBy: 'owner' })
    const refusal = scriptedFailure('Its Delivery Owner cannot see the Vision', 'not_the_pm')

    const notProposed = {
      kind: 'proposals_failed',
      visionId,
      cause: { kind: 'step-failed', detail: 'Its Delivery Owner cannot see the Vision' }
    } as const

    const ran = await run({
      input: { visionId },
      recordedEvents: [asked, ended()],
      hostSteps: { ...listed, 'shape_context:start': refusal, [`shape_context:${asked.sequence}`]: refusal }
    })

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(proposalRounds(ran)).toEqual([])
    expect(actionsOfJournal(ran.journal.activities).map(({ entry }) => [entry.kind, entry.fact])).toEqual([
      ['shape_failed', notProposed],
      ['shape_failed', notProposed]
    ])
    expect(ran.steps.filter(step => step.kind === 'record_proposal_round')).toEqual([])
  })

  it('acts once on each Proposal when several entries of one shape name it', async () => {
    const recordedEvents = [ended()]

    const ran = await run({
      input: { visionId },
      recordedEvents,
      hostSteps: {
        ...listed,
        'shape_context:start': groundsOf([
          { proposalId: 'p1', revision: 1, status: 'proposed', ours: true, mission: mission('Faster builds', 3) },
          { proposalId: 'p2', revision: 1, status: 'proposed', ours: true, mission: mission('Old idea', 6) }
        ]),
        'propose:start:2:Lost': scriptedFailure('Team team-1 not found', 'invalid_mission')
      },
      outputs: {
        'shape:start': {
          entries: [
            { _tag: 'Revise', proposalId: 'p1', ...mission('Faster builds', 1) },
            { _tag: 'New', ...mission('Faster builds', 1) },
            { _tag: 'Revise', proposalId: 'p1', ...mission('Faster builds', 4) },
            { _tag: 'Withdraw', proposalId: 'p2', reason: 'Not ranked' },
            { _tag: 'Withdraw', proposalId: 'p2', reason: 'Still not ranked' },
            { _tag: 'New', ...mission('Lost', 2) },
            { _tag: 'New', ...mission('Lost', 2) },
            { _tag: 'New', ...mission('Fresh', 5) },
            { _tag: 'New', ...mission('Fresh', 5) }
          ]
        }
      }
    })

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(
      ran.steps
        .filter(step => step.kind.endsWith('mission') || step.kind.endsWith('mission_proposal'))
        .map(step => step.name)
    ).toEqual(['withdraw:start:p2', 'revise:start:p1', 'propose:start:2:Lost', 'propose:start:5:Fresh'])
  })

  it('journals a Revise Kitman refuses, such as NotYourProposal, and goes on', async () => {
    const recordedEvents = [ended()]

    const ran = await run({
      input: { visionId },
      recordedEvents,
      hostSteps: {
        ...listed,
        'shape_context:start': groundsOf(),
        'revise:start:p-person': scriptedFailure(
          "Proposal p-person was not filed by this Vision's PM",
          'NotYourProposal'
        )
      },
      outputs: { 'shape:start': { entries: [{ _tag: 'Revise', proposalId: 'p-person', ...mission('Theirs', 1) }] } }
    })

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(actionsOfJournal(ran.journal.activities).map(({ entry }) => [entry.kind, entry.subject.id])).toEqual([
      ['refused', 'p-person']
    ])
  })
})

describe('pm shaping a Vision it cannot or need not change', () => {
  const visionActions = (ran: { readonly journal: { readonly activities: Parameters<typeof actionsOfJournal>[0] } }) =>
    actionsOfJournal(ran.journal.activities)
      .map(({ entry }) => entry)
      .filter(entry => entry.subject.type === 'vision' && entry.subject.id === visionId)

  it('runs no shape agent for a Vision with no measures and journals a shape_skipped that names them', async () => {
    const asked = event('vision.shape_requested', { visionId, requestedBy: 'owner' })
    const recordedEvents = [asked, ended()]
    const script = scripted(recordedEvents, 'active')
    const unmeasured = (grounds: ProposalGrounds): ProposalGrounds => ({ ...grounds, measures: [] })

    const ran = await run({
      input: { visionId },
      recordedEvents,
      ...script,
      hostSteps: {
        ...script.hostSteps,
        'shape_context:start': unmeasured(groundsOf([], 'active')),
        [`shape_context:${asked.sequence}`]: unmeasured(groundsOf())
      }
    })

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(proposalRounds(ran)).toEqual([])

    const skipped = visionActions(ran).filter(entry => entry.kind === 'shape_skipped')

    expect(skipped.length).toBeGreaterThan(0)

    for (const entry of skipped) expect(entry.fact).toMatchObject({ cause: { kind: 'no-measures' } })
  })

  it('journals that a shape of a measured Vision proposed nothing', async () => {
    const recordedEvents = [ended()]

    const ran = await run({ input: { visionId }, recordedEvents, ...scripted(recordedEvents, 'active') })

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(proposalRounds(ran)).toEqual(['shape:start'])
    expect(visionActions(ran).length).toBeGreaterThan(0)
  })
})
