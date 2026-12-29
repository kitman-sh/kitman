import { describe, expect, it } from 'bun:test'
import { scriptedFailure, testLoop, type RecordedEvent, type ProposalGrounds } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import pm from './pm'
import { pmActionsOf } from './pm-update.test-support'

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
      pmActionsOf(ran.journal.activities)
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
    expect(pmActionsOf(ran.journal.activities).map(({ entry }) => [entry.kind, entry.subject.type])).toEqual([
      ['refused', 'vision'],
      ['shape_failed', 'vision']
    ])
    // Only the shape that finished is recorded, so the next shape reads the failed one's window too.
    expect(ran.steps.filter(step => step.kind === 'record_proposal_round').map(step => step.name)).toEqual([
      'shaped:start'
    ])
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
    expect(pmActionsOf(ran.journal.activities).map(({ entry }) => [entry.kind, entry.subject.id])).toEqual([
      ['refused', 'p-person']
    ])
  })
})

describe('pm shaping a Vision it cannot or need not change', () => {
  const visionActions = (ran: { readonly journal: { readonly activities: Parameters<typeof pmActionsOf>[0] } }) =>
    pmActionsOf(ran.journal.activities)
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
