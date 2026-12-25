import { describe, expect, it } from 'bun:test'
import {
  actionsOfJournal,
  capabilitiesOf,
  scriptedFailure,
  testLoop,
  type PmMission,
  type RecordedEvent
} from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import plan from './plan'
import pm from './pm'
import pmMission from './pm-mission'

const visionId = 'vision-1'

const mission = (id: string, status: string, fields: Partial<PmMission> = {}): PmMission => ({
  id,
  name: id,
  status,
  gateReady: false,
  ...fields
})

let sequence = 100

const event = (type: string, data: RecordedEvent['data']): RecordedEvent => {
  sequence += 1

  return {
    sequence,
    id: `${type}:${sequence}`,
    type,
    occurredAt: `2026-12-10T10:00:${String(sequence % 60).padStart(2, '0')}.000Z`,
    correlation: Object.fromEntries(
      ['missionId', 'visionId'].flatMap(key =>
        Option.match(Schema.decodeUnknownOption(Schema.String)(data[key]), {
          onNone: () => [],
          onSome: value => [[key, value]]
        })
      )
    ),
    data
  }
}

const statusChanged = (missionId: string, from: string, to: string, vision: string | undefined = visionId) =>
  event('mission.status_changed', { missionId, ...(vision === undefined ? undefined : { visionId: vision }), from, to })

const visionStatus = (from: string, to: string) => event('vision.status_changed', { visionId, from, to })

const listed = (...missions: readonly PmMission[]) => ({ missions: { missions, cursor: 100 } })

const childOf = (missionId: string, name = `mission:${missionId}`) => `test-child/pm-mission/${name}`

const actionKinds = (journal: Parameters<typeof actionsOfJournal>[0]) =>
  actionsOfJournal(journal).map(({ entry }) => `${entry.kind} ${entry.subject.id}`)

const startedSteps = (ran: { readonly steps: readonly { readonly name: string; readonly kind: string }[] }) =>
  ran.steps.filter(step => step.kind === 'start_child').map(step => step.name)

const run = (script: Parameters<typeof testLoop>[1]) => Effect.runPromise(testLoop(pm, script))

describe('pm on a Vision', () => {
  it('starts one Child Run for the active Mission, one when the planned one becomes active, and none twice on replay', async () => {
    const script = {
      input: { visionId },
      hostSteps: listed(mission('active-1', 'active', { visionId }), mission('planned-1', 'planned', { visionId })),
      recordedEvents: [statusChanged('planned-1', 'planned', 'active'), visionStatus('active', 'canceled')]
    }

    const ran = await run(script)

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(ran.result).toEqual(
      Exit.succeed({ status: 'canceled', reason: 'Its Vision was canceled and its Child Runs settled' })
    )
    expect(startedSteps(ran)).toEqual(['mission:active-1', 'mission:planned-1'])
    expect(ran.steps.filter(step => step.kind === 'claim_mission_pm').map(step => step.name)).toEqual([
      'claim:mission:active-1',
      'claim:mission:planned-1'
    ])

    const replayed = await run({ ...script, journal: ran.journal })

    expect(startedSteps(replayed)).toEqual(startedSteps(ran))
    expect(replayed.childRuns).toHaveLength(2)
    expect(replayed.activities).toEqual([])
    expect(replayed.result).toEqual(ran.result)
  })

  it('journals child_started as a v1 action that reads back with its kind, subject and reason', async () => {
    const ran = await run({
      input: { visionId },
      hostSteps: listed(mission('active-1', 'active', { visionId })),
      recordedEvents: [visionStatus('active', 'canceled')]
    })

    const [started] = actionsOfJournal(ran.journal.activities)

    expect(started).toEqual({
      step: 'child_started:mission:active-1',
      entry: {
        v: 1,
        at: expect.any(String),
        kind: 'child_started',
        subject: { type: 'mission', id: 'active-1' },
        reason: 'Mission active-1 is active'
      }
    })
  })

  it("pauses a paused Mission's Child Run while its sibling runs on, resumes the same one, and stops it when canceled", async () => {
    const ran = await run({
      input: { visionId },
      hostSteps: listed(mission('m-1', 'active', { visionId }), mission('m-2', 'active', { visionId })),
      recordedEvents: [
        statusChanged('m-1', 'active', 'paused'),
        statusChanged('m-1', 'paused', 'active'),
        statusChanged('m-1', 'active', 'canceled'),
        visionStatus('active', 'canceled')
      ]
    })

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(startedSteps(ran)).toEqual(['mission:m-1', 'mission:m-2'])

    const pausedOne = ran.steps.find(step => step.kind === 'pause_child')
    const resumedOne = ran.steps.find(step => step.kind === 'resume_child')

    expect(pausedOne).toMatchObject({ status: 'succeeded', result: { runId: childOf('m-1'), paused: true } })
    expect(resumedOne).toMatchObject({ status: 'succeeded', result: { runId: childOf('m-1'), paused: false } })
    expect(ran.steps.filter(step => step.kind === 'pause_child')).toHaveLength(1)
    expect(actionKinds(ran.journal.activities)).toEqual([
      'child_started m-1',
      'child_started m-2',
      'child_paused m-1',
      'child_resumed m-1',
      'child_stopped m-1',
      'child_stopped m-2'
    ])
    expect(ran.steps.filter(step => step.kind === 'release_mission_pm').map(step => step.name)).toEqual([
      `release:m-1:${childOf('m-1')}`,
      `release:m-2:${childOf('m-2')}`
    ])
  })

  it('pauses, resumes and pauses again a Mission whose changes arrive in one read', async () => {
    const ran = await run({
      input: { visionId },
      hostSteps: listed(mission('m-1', 'active', { visionId })),
      recordedEvents: [
        statusChanged('m-1', 'active', 'paused'),
        statusChanged('m-1', 'paused', 'active'),
        statusChanged('m-1', 'active', 'paused'),
        visionStatus('active', 'canceled')
      ]
    })

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(ran.steps.filter(step => step.kind === 'pause_child')).toHaveLength(2)
    expect(actionKinds(ran.journal.activities)).toEqual([
      'child_started m-1',
      'child_paused m-1',
      'child_resumed m-1',
      'child_paused m-1',
      'child_stopped m-1'
    ])
  })

  it("stops a Mission's Child Run when the Mission leaves the Vision, and its sibling keeps running", async () => {
    const ran = await run({
      input: { visionId },
      hostSteps: listed(mission('m-1', 'active', { visionId }), mission('m-2', 'active', { visionId })),
      recordedEvents: [
        event('mission.vision_changed', { missionId: 'm-1', from: visionId }),
        statusChanged('m-1', 'active', 'paused', undefined),
        visionStatus('active', 'canceled')
      ]
    })

    expect(Exit.isSuccess(ran.result)).toBe(true)

    const stopped = ran.steps.filter(step => step.kind === 'stop_child')

    expect(stopped.map(step => step.name)).toEqual([`stop:m-1:${childOf('m-1')}`, `stop:m-2:${childOf('m-2')}`])
    // A Mission that left is no longer the PM's: its later pause pauses nothing.
    expect(ran.steps.filter(step => step.kind === 'pause_child')).toEqual([])
    expect(actionKinds(ran.journal.activities)).toEqual([
      'child_started m-1',
      'child_started m-2',
      'child_stopped m-1',
      'child_stopped m-2'
    ])
  })

  it('starts a Child Run for an active Mission that joins the Vision', async () => {
    const joined = event('mission.vision_changed', { missionId: 'm-3', to: visionId })

    const ran = await run({
      input: { visionId },
      hostSteps: {
        ...listed(),
        [`joined:m-3:${joined.sequence}`]: {
          ...mission('m-3', 'active', { visionId }),
          may: { updateTargetDate: false, moveGateToPickup: false }
        }
      },
      recordedEvents: [joined, visionStatus('active', 'canceled')]
    })

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(startedSteps(ran)).toEqual(['mission:m-3'])
  })

  it("starts a ready gate it may start once the Vision's owner changes, and checks no Mission's gate it does not drive", async () => {
    const owner = event('vision.owner_changed', { visionId, from: 'someone', to: 'pm-owner' })

    const ran = await run({
      input: { visionId },
      hostSteps: {
        ...listed(mission('m-1', 'active', { visionId }), mission('m-2', 'planned', { visionId })),
        [`owner:m-1:${owner.sequence}`]: {
          ...mission('m-1', 'active', { visionId, gateReady: true }),
          may: { updateTargetDate: false, moveGateToPickup: true }
        }
      },
      recordedEvents: [owner, visionStatus('active', 'canceled')]
    })

    expect(ran.steps.filter(step => step.kind === 'start_gate').map(step => step.name)).toEqual([
      `gate:m-1:${owner.sequence}`
    ])
    expect(actionKinds(ran.journal.activities)).toContain('gate_started gate:m-1')
  })

  it('completes once its Vision completed and its Child Runs settled', async () => {
    const ran = await run({
      input: { visionId },
      hostSteps: listed(mission('m-1', 'active', { visionId })),
      recordedEvents: [visionStatus('active', 'completed')],
      childSettlements: {
        'mission:m-1': {
          status: 'completed',
          output: { missionId: 'm-1', status: 'completed', reason: 'Its Mission completed' }
        }
      }
    })

    expect(ran.result).toEqual(expect.objectContaining({ value: expect.objectContaining({ status: 'completed' }) }))
    expect(ran.childRuns.map(child => child.status)).toEqual(['completed'])
  })
})

describe('pm on a standalone Mission', () => {
  it('starts its Child Run when the Mission becomes active, and completes after the Child Run settles', async () => {
    const missionId = 'solo'

    const recordedEvents = [
      statusChanged(missionId, 'planned', 'active', undefined),
      event('mission.completed', { missionId, by: 'auto' })
    ]

    const ran = await run({
      input: { missionId },
      hostSteps: listed(mission(missionId, 'planned')),
      recordedEvents,
      childSettlements: {
        'mission:solo': {
          status: 'completed',
          output: { missionId, status: 'completed', reason: 'Its Mission completed' }
        }
      }
    })

    expect(ran.result).toEqual(expect.objectContaining({ value: expect.objectContaining({ status: 'completed' }) }))
    expect(startedSteps(ran)).toEqual(['mission:solo'])
    expect(ran.childRuns.map(child => child.status)).toEqual(['completed'])

    // pm starts the Child Run after its activation, so it reads mission.completed from the same batch and ends.
    const child = await Effect.runPromise(
      testLoop(pmMission, { input: { missionId, after: recordedEvents[0]?.sequence ?? 0 }, recordedEvents })
    )

    expect(child.result).toEqual(Exit.succeed({ missionId, status: 'completed', reason: 'Its Mission completed' }))
  })

  it('refuses an Input with neither a Vision nor a Mission', async () => {
    const ran = await run({ input: {} })

    expect(Exit.isFailure(ran.result)).toBe(true)
  })
})

describe('pm-mission', () => {
  const missionId = 'solo'

  it('handles mission.completed before it ends, and journals no action for the Events it only reads', async () => {
    const ran = await Effect.runPromise(
      testLoop(pmMission, {
        input: { missionId, after: 100 },
        recordedEvents: [
          event('task.state_changed', { taskId: 'task-1', missionId }),
          event('mission.completed', { missionId, by: 'auto' })
        ]
      })
    )

    expect(ran.result).toEqual(Exit.succeed({ missionId, status: 'completed', reason: 'Its Mission completed' }))
    expect(actionsOfJournal(ran.journal.activities)).toEqual([])
  })

  it('resumed from its checkpoint, handles the Event it had read and not yet handled, and runs nothing twice', async () => {
    const script = {
      input: { missionId, after: 100 },
      recordedEvents: [
        event('release.finished', { missionId, runId: 'r-1', outcome: 'failed', deploys: [] }),
        event('release.finished', { missionId, runId: 'r-2', outcome: 'failed', deploys: [] }),
        event('mission.completed', { missionId, by: 'auto' })
      ]
    }

    const first = await Effect.runPromise(testLoop(pmMission, script))
    const [handled] = actionsOfJournal(first.journal.activities)

    // Held after its read and its first handler: the checkpoint a pause keeps.
    const checkpoint = {
      ...first.journal,
      activities: Object.fromEntries(
        Object.entries(first.journal.activities).filter(
          ([key]) => key.startsWith('next_events/') || key.startsWith(`action/${handled?.step}/`)
        )
      )
    }

    const resumed = await Effect.runPromise(testLoop(pmMission, { ...script, journal: checkpoint }))

    expect(resumed.result).toEqual(Exit.succeed({ missionId, status: 'completed', reason: 'Its Mission completed' }))
    expect(resumed.activities.filter(name => name.startsWith('next_events'))).toEqual([])
    expect(resumed.activities.filter(name => name.startsWith('action/classified:'))).toHaveLength(1)
    expect(actionsOfJournal(resumed.journal.activities).map(({ entry }) => [entry.kind, entry.subject.id])).toEqual([
      ['handed_on', 'r-1'],
      ['asked', 'r-1'],
      ['handed_on', 'r-2'],
      ['asked', 'r-2']
    ])
  })
})

describe('pm-mission classifying a finished Release', () => {
  const missionId = 'solo'

  const released = (data: RecordedEvent['data']) => event('release.finished', { missionId, ...data })

  const classify = (...recorded: readonly RecordedEvent[]) =>
    Effect.runPromise(
      testLoop(pmMission, {
        input: { missionId, after: 100 },
        recordedEvents: [...recorded, event('mission.completed', { missionId, by: 'auto' })]
      })
    )

  const classified = (ran: Awaited<ReturnType<typeof classify>>) =>
    actionsOfJournal(ran.journal.activities)
      .filter(({ step }) => step.startsWith('classified:'))
      .map(({ entry }) => [entry.kind, entry.subject.id, entry.reason])

  const agentSteps = (ran: Awaited<ReturnType<typeof classify>>) =>
    ran.steps.filter(
      step => !['next_events', 'action', 'get_mission', 'mission_catch_up', 'release_backlog'].includes(step.kind)
    )

  it('hands on a failed Release with no tag, and a completed one whose Output is gate_failed, as ReleaseFailed', async () => {
    const ran = await classify(
      released({ runId: 'r-1', outcome: 'failed', deploys: [] }),
      released({ runId: 'r-2', outcome: 'failed', status: 'gate_failed', failure: 'gate_failed', deploys: [] })
    )

    expect(classified(ran)).toEqual([
      ['handed_on', 'r-1', 'ReleaseFailed: it published no tag'],
      ['handed_on', 'r-2', 'ReleaseFailed: it published no tag']
    ])
    expect(agentSteps(ran).map(step => step.kind)).toEqual([
      'failure_standing',
      'run_result',
      'agent_work',
      'open_question',
      'failure_standing',
      'run_result',
      'agent_work',
      'open_question'
    ])
  })

  it('checks a published Release with no Deploys, and one whose Deploys all succeeded', async () => {
    const ran = await classify(
      released({ runId: 'r-1', outcome: 'published', tag: '1.2.3', deploys: [] }),
      released({
        runId: 'r-2',
        outcome: 'published',
        tag: '1.2.4',
        deploys: [{ runId: 'd-1', deployIds: ['dep-1'], status: 'succeeded' }]
      })
    )

    expect(classified(ran)).toEqual([
      ['release_checked', 'r-1', 'Released 1.2.3; no deploys'],
      ['release_checked', 'r-2', 'Released 1.2.4; every deploy succeeded']
    ])
    expect(agentSteps(ran)).toEqual([])
  })

  it('hands on a published Release with a failed Deploy as DeployFailed with its tag', async () => {
    const ran = await classify(
      released({
        runId: 'r-1',
        outcome: 'published',
        tag: '1.2.3',
        failure: 'deploy_failed',
        deploys: [
          { runId: 'd-1', deployIds: ['dep-1'], status: 'failed' },
          { runId: 'd-2', deployIds: ['dep-2'], status: 'succeeded' }
        ]
      })
    )

    expect(classified(ran)).toEqual([['handed_on', 'r-1', 'DeployFailed: 1.2.3 deploys dep-1 failed or were canceled']])
    expect(agentSteps(ran).map(step => step.kind)).toEqual([
      'failure_standing',
      'run_result',
      'agent_work',
      'open_question'
    ])
  })

  it("waits on a pending Deploy's deploy.finished before it classifies", async () => {
    const pendingRelease = released({
      runId: 'r-1',
      outcome: 'published',
      tag: '1.2.3',
      deploys: [{ runId: 'd-1', deployIds: [], status: 'pending' }]
    })

    const deployFinished = event('mission.deploy_finished', {
      missionId,
      runId: 'r-1',
      deployRunId: 'd-1',
      deployIds: ['dep-1'],
      status: 'canceled'
    })

    const ran = await classify(pendingRelease, deployFinished)

    expect(actionsOfJournal(ran.journal.activities).map(({ step }) => step)).toEqual([
      `classified:${deployFinished.sequence}`,
      `asked:${deployFinished.sequence}`
    ])
    expect(classified(ran)).toEqual([['handed_on', 'r-1', 'DeployFailed: 1.2.3 deploys dep-1 failed or were canceled']])
    expect(agentSteps(ran).map(step => step.kind)).toEqual([
      'failure_standing',
      'run_result',
      'agent_work',
      'open_question'
    ])
  })
})

describe('pm planning an accepted Mission', () => {
  const accepted = (missionId = 'm-1') =>
    event('vision.mission_accepted', { visionId, missionId, proposalId: 'p-1', revision: 2, teamId: 'team-1' })

  const acceptance = accepted()

  const planSettles = (status: string) =>
    event('run.settled', { runId: 'plan-run-1', startedByRunId: 'earlier-pm', loop: 'plan', status })

  const planSettlement = planSettles('completed')

  const revision = {
    proposalId: 'p-1',
    visionId,
    status: 'applied',
    revision: 2,
    missionId: 'm-1',
    mission: {
      name: 'Carts',
      promise: 'A buyer can save a cart.',
      scope: { in: ['saved carts'], out: ['wishlists'] },
      rationale: 'Buyers asked.',
      measureIds: [],
      rank: 1,
      teamId: 'team-1'
    }
  }

  const filed = { status: 'completed' as const, output: { tasks: [{ key: 'a', taskId: 'task-1' }] } }

  const read = (missionId: string, fields: Partial<PmMission> = {}) => ({
    ...mission(missionId, 'planned', { visionId, ...fields }),
    may: { updateTargetDate: false, moveGateToPickup: false }
  })

  /** The Mission as the PM reads it on acceptance: planned, with no Plan Run yet. */
  const onAcceptance = { [`accepted:m-1:${acceptance.sequence}`]: read('m-1') }

  const withGate = (runId: string, gateTaskId: string | null = 'gate-1') => ({
    [`planned:${runId}`]: read('m-1', gateTaskId === null ? {} : { gateTaskId })
  })

  /** Ends the PM on its `round`th read of Events, as its Vision is canceled then. */
  const endingAt = (round: number) => ({
    [`events:${round}`]: { events: [visionStatus('active', 'canceled')], cursor: 10_000 }
  })

  const planRunId = 'test-started/plan/key:plan%3Am-1'

  const starts = (ran: { readonly steps: readonly { readonly kind: string }[] }) =>
    ran.steps.filter(step => step.kind === 'start_run')

  const activations = (ran: { readonly steps: readonly { readonly kind: string; readonly name: string }[] }) =>
    ran.steps.filter(step => step.kind === 'activate_mission').map(step => step.name)

  const asks = (ran: {
    readonly openedQuestions: readonly { readonly request: { readonly pm?: unknown; readonly options?: unknown } }[]
  }) => ran.openedQuestions.map(question => ({ pm: question.request.pm, options: question.request.options }))

  const askedToPlanAgain = (recommendation: string) => ({
    pm: { kind: 'mission_scope', recommendation, reason: expect.any(String), missionId: 'm-1' },
    options: ['Plan again', 'I will plan it']
  })

  it("starts one Plan Run in file mode in the accepted revision's Team, and sets the Mission active once it filed Tasks and a gate", async () => {
    const script = {
      input: { visionId },
      attended: true,
      hostSteps: {
        ...listed(),
        ...onAcceptance,
        'proposal:m-1#1': revision,
        ...withGate(planRunId),
        ...endingAt(3)
      },
      childSettlements: { 'plan:m-1#1': filed },
      recordedEvents: [acceptance]
    }

    const ran = await run(script)

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(starts(ran)).toHaveLength(1)
    expect(ran.startedRuns.map(started => started.request)).toEqual([
      {
        loop: 'plan',
        byId: true,
        input: {
          mode: 'file',
          missionId: 'm-1',
          goal: 'A buyer can save a cart.',
          scope: { in: ['saved carts'], out: ['wishlists'] },
          teamId: 'team-1'
        },
        purpose: 'pm:plan',
        idempotencyKey: 'plan:m-1',
        teamId: 'team-1',
        defaultRepository: true,
        missionId: 'm-1'
      }
    ])
    expect(activations(ran)).toEqual([`activate:m-1:${planRunId}`])
    expect(actionKinds(ran.journal.activities)).toContain('mission_activated m-1')
    expect(startedSteps(ran)).toEqual(['mission:m-1'])

    const replayed = await run({ ...script, journal: ran.journal })

    expect(starts(replayed)).toHaveLength(1)
    expect(replayed.activities).toEqual([])
  })

  it('starts no second Plan Run when the acceptance is read again', async () => {
    const ran = await run({
      input: { visionId },
      attended: true,
      hostSteps: { ...listed(), ...onAcceptance, 'proposal:m-1#1': revision, ...withGate(planRunId), ...endingAt(3) },
      childSettlements: { 'plan:m-1#1': filed },
      recordedEvents: [acceptance, accepted()]
    })

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(starts(ran)).toHaveLength(1)
    expect(activations(ran)).toHaveLength(1)
  })

  it('lends what Plan and the Loops it calls need, so Kitman admits the Plan Run it starts by id', () => {
    expect(capabilitiesOf(pm)).toEqual(expect.arrayContaining([...capabilitiesOf(plan)]))
  })

  it.each([
    ['failed', { status: 'failed' as const }, withGate(planRunId)],
    ['completed with no gate', filed, withGate(planRunId, null)],
    [
      'completed having filed only its gate Task',
      { status: 'completed' as const, output: { tasks: [{ key: 'gate', taskId: 'gate-1' }] } },
      withGate(planRunId)
    ]
  ])('leaves the Mission planned and asks the lead when its Plan Run %s', async (_, settlement, gate) => {
    const ran = await run({
      input: { visionId },
      attended: true,
      hostSteps: { ...listed(), ...onAcceptance, 'proposal:m-1#1': revision, ...gate, ...endingAt(3) },
      childSettlements: { 'plan:m-1#1': settlement },
      recordedEvents: [acceptance]
    })

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(activations(ran)).toEqual([])
    expect(asks(ran)).toEqual([askedToPlanAgain('Plan again')])
  })

  it("tells the lead the failed Plan Run's failure code, never its summary, which only the Plan's readers may see", async () => {
    const ran = await run({
      input: { visionId },
      attended: true,
      hostSteps: { ...listed(), ...onAcceptance, 'proposal:m-1#1': revision, ...withGate(planRunId), ...endingAt(3) },
      childSettlements: {
        'plan:m-1#1': { status: 'failed', failure: { summary: 'The repository could not be read', code: 'clone' } }
      },
      recordedEvents: [acceptance]
    })

    const failedActions = actionsOfJournal(ran.journal.activities).filter(({ entry }) => entry.kind === 'plan_failed')

    const published = [
      ...ran.openedQuestions.map(question => question.request.prompt),
      ...failedActions.map(({ entry }) => entry.reason)
    ]

    expect(published).toEqual([
      expect.stringContaining(`its Plan Run ${planRunId} failed (clone)`),
      `its Plan Run ${planRunId} failed (clone)`
    ])
    expect(published.join('\n')).not.toContain('The repository could not be read')
  })

  it('asks nobody about a failed Plan Run of a Mission no longer planned', async () => {
    const ran = await run({
      input: { visionId },
      attended: true,
      hostSteps: {
        ...listed(),
        ...onAcceptance,
        'proposal:m-1#1': revision,
        [`planned:${planRunId}`]: read('m-1', { status: 'canceled' }),
        ...endingAt(3)
      },
      childSettlements: { 'plan:m-1#1': { status: 'failed' } },
      recordedEvents: [acceptance]
    })

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(asks(ran)).toEqual([])
  })

  const refusingActivation = (code: string) =>
    run({
      input: { visionId },
      attended: true,
      hostSteps: {
        ...listed(),
        ...onAcceptance,
        'proposal:m-1#1': revision,
        ...withGate(planRunId),
        [`activate:m-1:${planRunId}`]: scriptedFailure('Kitman refused it', code),
        ...endingAt(3)
      },
      childSettlements: { 'plan:m-1#1': filed },
      recordedEvents: [acceptance]
    })

  it('asks the lead, saying its Plan Run filed its Tasks, when Kitman refuses to set the planned Mission active', async () => {
    const ran = await refusingActivation('conflict')

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(startedSteps(ran)).toEqual([])
    expect(asks(ran)).toEqual([askedToPlanAgain('I will plan it')])
    expect(ran.openedQuestions.map(question => question.request.pm?.reason)).toEqual([
      expect.stringContaining('Plan Run filed its Tasks')
    ])
  })

  it.each(['not_the_pm', 'not_found'])(
    'asks nobody when setting the Mission active is refused with %s, as it is no longer this PM’s',
    async code => {
      const ran = await refusingActivation(code)

      expect(Exit.isSuccess(ran.result)).toBe(true)
      expect(startedSteps(ran)).toEqual([])
      expect(asks(ran)).toEqual([])
    }
  )

  it('takes an Output too large to carry as filed when the Mission has its gate Task', async () => {
    const ran = await run({
      input: { visionId },
      attended: true,
      hostSteps: { ...listed(), ...onAcceptance, 'proposal:m-1#1': revision, ...withGate(planRunId), ...endingAt(3) },
      childSettlements: { 'plan:m-1#1': { status: 'completed', outputTooLarge: true } },
      recordedEvents: [acceptance]
    })

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(activations(ran)).toEqual([`activate:m-1:${planRunId}`])
  })

  it('leaves the Mission planned and asks the lead when Kitman refuses the Plan Run', async () => {
    const ran = await run({
      input: { visionId },
      attended: true,
      hostSteps: {
        ...listed(),
        ...onAcceptance,
        'proposal:m-1#1': revision,
        'plan:m-1#1': scriptedFailure('Team team-1 has no active default RepoBinding', 'repo_binding_not_found'),
        ...endingAt(2)
      },
      recordedEvents: [acceptance]
    })

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(activations(ran)).toEqual([])
    expect(asks(ran)).toEqual([askedToPlanAgain('I will plan it')])
    expect(ran.openedQuestions.map(question => question.request.prompt)).toEqual([
      expect.stringContaining('Kitman refused to start its Plan Run (repo_binding_not_found)')
    ])
  })

  it("asks the lead, and goes on driving its other Missions, when it cannot read a Mission's accepted Proposal", async () => {
    const ran = await run({
      input: { visionId },
      attended: true,
      hostSteps: {
        missions: { missions: [plannedFromProposal(), mission('m-2', 'active', { visionId })], cursor: 0 },
        'proposal:m-1#1': scriptedFailure('Proposal p-1 not found', 'not_found'),
        ...endingAt(1)
      }
    })

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(starts(ran)).toEqual([])
    expect(startedSteps(ran)).toEqual(['mission:m-2'])
    expect(asks(ran)).toEqual([askedToPlanAgain('I will plan it')])
    expect(ran.openedQuestions.map(question => question.request.prompt)).toEqual([
      expect.stringContaining('Kitman could not read its accepted Proposal (not_found)')
    ])
  })

  it('asks the lead when the Plan Run it follows can no longer be read once it settles', async () => {
    const ran = await run({
      input: { visionId },
      attended: true,
      hostSteps: {
        ...listed(plannedFromProposal({ planRunId: 'plan-run-1' })),
        'plan_run:plan-run-1': planResult('running'),
        [`plan_result:plan-run-1:${planSettlement.sequence}`]: scriptedFailure('Run plan-run-1 not found', 'not_found'),
        'gone:plan-run-1': read('m-1'),
        ...endingAt(2)
      },
      recordedEvents: [planSettlement]
    })

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(activations(ran)).toEqual([])
    expect(asks(ran)).toEqual([askedToPlanAgain('Plan again')])
  })

  it('journals that it asked nobody, and goes on, when Kitman refuses its Question about a failed Plan', async () => {
    const ran = await run({
      input: { visionId },
      attended: true,
      hostSteps: {
        ...listed(plannedFromProposal({ planRunId: 'plan-run-1' })),
        'plan_run:plan-run-1': planResult('failed'),
        ...withGate('plan-run-1'),
        'plan_again:m-1:plan-run-1': scriptedFailure('Nobody can be asked', 'question_refused'),
        ...endingAt(1)
      }
    })

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(asks(ran)).toEqual([])
    expect(actionKinds(ran.journal.activities)).toEqual(expect.arrayContaining(['plan_failed m-1', 'not_asked m-1']))
  })

  it('starts one more Plan Run with a new key when the lead answers Plan again, and activates the Mission once it filed', async () => {
    const retryRunId = 'test-started/plan/key:plan%3Am-1%3Atest-question%2Fplan_again%3Am-1%231'

    const ran = await run({
      input: { visionId },
      attended: true,
      hostSteps: {
        ...listed(),
        ...onAcceptance,
        'proposal:m-1#1': revision,
        'plan:m-1#1': scriptedFailure('The Team is busy', 'refused'),
        'replan:test-question/plan_again:m-1#1': read('m-1'),
        'proposal:m-1#2': revision,
        ...withGate(retryRunId),
        ...endingAt(4)
      },
      answers: { 'plan_again:m-1#1': 'Plan again' },
      childSettlements: { 'plan:m-1#2': filed },
      recordedEvents: [acceptance]
    })

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(ran.startedRuns.map(started => started.runId)).toEqual([retryRunId])
    expect(activations(ran)).toEqual([`activate:m-1:${retryRunId}`])
  })

  it('plans nothing for an acceptance of a Mission no longer planned, however often it is read', async () => {
    const again = accepted()

    const ran = await run({
      input: { visionId },
      attended: true,
      hostSteps: {
        ...listed(),
        [`accepted:m-1:${acceptance.sequence}`]: read('m-1', { status: 'canceled' }),
        [`accepted:m-1:${again.sequence}`]: read('m-1', { status: 'canceled' }),
        ...endingAt(3)
      },
      recordedEvents: [acceptance, again]
    })

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(starts(ran)).toEqual([])
  })

  it('activates no Mission that left the Vision while its Plan Run ran', async () => {
    const ran = await run({
      input: { visionId },
      attended: true,
      hostSteps: { ...listed(), ...onAcceptance, 'proposal:m-1#1': revision, ...withGate(planRunId), ...endingAt(3) },
      childSettlements: { 'plan:m-1#1': filed },
      recordedEvents: [
        acceptance,
        event('mission.vision_changed', { missionId: 'm-1', from: visionId, to: 'vision-2' })
      ]
    })

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(activations(ran)).toEqual([])
    expect(asks(ran)).toEqual([])
  })

  it('ends with its Vision without waiting on a Plan Run, and leaves the Mission planned', async () => {
    const ran = await run({
      input: { visionId },
      attended: true,
      hostSteps: { ...listed(), ...onAcceptance, 'proposal:m-1#1': revision, ...withGate(planRunId) },
      recordedEvents: [acceptance, visionStatus('active', 'completed')]
    })

    expect(ran.result).toEqual(
      Exit.succeed({ status: 'completed', reason: 'Its Vision was completed and its Child Runs settled' })
    )
    expect(starts(ran)).toHaveLength(1)
    expect(activations(ran)).toEqual([])
  })

  const plannedFromProposal = (fields: Partial<PmMission> = {}) =>
    mission('m-1', 'planned', { visionId, proposalId: 'p-1', proposalRevision: 2, ...fields })

  const planResult = (status: string, output?: typeof filed.output) => ({
    runId: 'plan-run-1',
    loop: 'plan',
    status,
    startedByRunId: 'earlier-pm',
    ...(output === undefined ? undefined : { output })
  })

  it('follows the Plan Run an earlier PM started, still running, by its id and activates the Mission when it succeeds', async () => {
    const ran = await run({
      input: { visionId },
      attended: true,
      hostSteps: {
        ...listed(plannedFromProposal({ planRunId: 'plan-run-1' })),
        'plan_run:plan-run-1': planResult('running'),
        [`plan_result:plan-run-1:${planSettlement.sequence}`]: planResult('completed', filed.output),
        ...withGate('plan-run-1'),
        ...endingAt(2)
      },
      recordedEvents: [planSettlement]
    })

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(starts(ran)).toEqual([])
    expect(activations(ran)).toEqual(['activate:m-1:plan-run-1'])
  })

  it('goes on following a failed Plan Run resumed before its settlement was read, until it settles again', async () => {
    const failed = planSettles('failed')
    const completed = planSettles('completed')

    const ran = await run({
      input: { visionId },
      attended: true,
      hostSteps: {
        ...listed(plannedFromProposal({ planRunId: 'plan-run-1' })),
        'plan_run:plan-run-1': planResult('running'),
        [`plan_result:plan-run-1:${failed.sequence}`]: planResult('running'),
        [`plan_result:plan-run-1:${completed.sequence}`]: planResult('completed', filed.output),
        ...withGate('plan-run-1'),
        ...endingAt(2)
      },
      recordedEvents: [failed, completed]
    })

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(asks(ran)).toEqual([])
    expect(activations(ran)).toEqual(['activate:m-1:plan-run-1'])
  })

  it('journals no activation of its own when a person set the Mission active first, and still drives it', async () => {
    const ran = await run({
      input: { visionId },
      attended: true,
      hostSteps: {
        ...listed(plannedFromProposal({ planRunId: 'plan-run-1' })),
        'plan_run:plan-run-1': planResult('completed', filed.output),
        ...withGate('plan-run-1'),
        'activate:m-1:plan-run-1': { missionId: 'm-1', activated: false },
        ...endingAt(1)
      }
    })

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(startedSteps(ran)).toEqual(['mission:m-1'])
    expect(actionKinds(ran.journal.activities)).not.toContain('mission_activated m-1')
  })

  it("acts at start on an earlier PM's Plan Run that already succeeded", async () => {
    const ran = await run({
      input: { visionId },
      attended: true,
      hostSteps: {
        ...listed(plannedFromProposal({ planRunId: 'plan-run-1' })),
        'plan_run:plan-run-1': planResult('completed', filed.output),
        ...withGate('plan-run-1'),
        ...endingAt(1)
      }
    })

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(starts(ran)).toEqual([])
    expect(activations(ran)).toEqual(['activate:m-1:plan-run-1'])
  })

  it("asks the lead again at start about an earlier PM's Plan Run that failed", async () => {
    const ran = await run({
      input: { visionId },
      attended: true,
      hostSteps: {
        ...listed(plannedFromProposal({ planRunId: 'plan-run-1' })),
        'plan_run:plan-run-1': planResult('failed'),
        ...withGate('plan-run-1'),
        ...endingAt(1)
      }
    })

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(starts(ran)).toEqual([])
    expect(asks(ran)).toEqual([askedToPlanAgain('Plan again')])
  })

  it.each(['running', 'completed'])(
    'asks the lead and activates nothing when the %s Run it finds is of another Loop than Plan',
    async status => {
      const ran = await run({
        input: { visionId },
        attended: true,
        hostSteps: {
          ...listed(plannedFromProposal({ planRunId: 'plan-run-1' })),
          'plan_run:plan-run-1': { ...planResult(status, filed.output), loop: 'dev' },
          ...withGate('plan-run-1'),
          ...endingAt(1)
        }
      })

      expect(Exit.isSuccess(ran.result)).toBe(true)
      expect(activations(ran)).toEqual([])
      expect(asks(ran)).toEqual([askedToPlanAgain('Plan again')])
    }
  )

  it('starts at start the Plan Run of a Mission accepted while no PM was on', async () => {
    const ran = await run({
      input: { visionId },
      attended: true,
      hostSteps: {
        missions: { missions: [plannedFromProposal()], cursor: 0 },
        'proposal:m-1#1': revision,
        ...withGate(planRunId),
        ...endingAt(2)
      },
      childSettlements: { 'plan:m-1#1': filed }
    })

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(starts(ran)).toHaveLength(1)
    expect(actionKinds(ran.journal.activities)).toContain('mission_activated m-1')
  })
})

describe('pm steered while it waits on Events', () => {
  it("reads the steer, then decides each of its Missions' Questions it has the turn on, with the steer in the prompt", async () => {
    const ran = await run({
      input: { visionId },
      hostSteps: {
        ...listed(mission('active-1', 'active', { visionId })),
        'events:1': { events: [], cursor: 100, steered: true },
        'steered_questions:1:active-1': {
          failedRuns: [],
          openQuestions: [
            {
              runId: 'build-1',
              questionId: 'question-1',
              humanOnly: false,
              occurredAt: '2026-12-16T01:00:00.000Z',
              loop: 'build',
              name: 'standing/unsettled',
              pmTurnOpen: true
            }
          ]
        },
        'grounds:question-1': {
          question: { id: 'question-1', prompt: 'Build again?', options: ['Taken over', 'Build again'] },
          run: { id: 'build-1', loop: 'build', steps: [] },
          mission: { id: 'active-1', name: 'Builds that finish' }
        }
      },
      recordedEvents: [visionStatus('active', 'canceled')],
      outputs: {
        'steered:1': { steer: 'Take both Builds over.', reply: 'I hand each on.' },
        'answer:question-1': { decision: { _tag: 'Answer', value: 'Taken over', reason: 'The person steered it' } }
      }
    })

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(ran.agentLaunches.map(launch => launch.step)).toEqual(['steered:1', 'answer:question-1'])
    expect(ran.agentLaunches[1]?.prompt).toContain('Take both Builds over.')
    expect(ran.steps.filter(step => step.kind === 'pm_answer').map(step => step.name)).toEqual(['decide:question-1'])
    expect(actionKinds(ran.journal.activities)).toContain('steered vision-1')
  })
})
