import { describe, expect, it } from 'bun:test'
import {
  actionsOfJournal,
  scriptedFailure,
  type StepRecord,
  testLoop,
  type PmMission,
  type RecordedEvent
} from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import pm from './pm'
import { hostFixed, leaveFailed } from './pm-host-outage'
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

  it('journals each Event of its Mission as an action, and handles mission.completed before it ends', async () => {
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
    expect(actionsOfJournal(ran.journal.activities).map(({ entry }) => [entry.kind, entry.subject])).toEqual([
      ['task.state_changed', { type: 'mission', id: missionId }],
      ['mission.completed', { type: 'mission', id: missionId }]
    ])
  })

  it('resumed from its checkpoint, handles the Event it had read and not yet handled, and runs nothing twice', async () => {
    const script = {
      input: { missionId, after: 100 },
      recordedEvents: [
        event('task.state_changed', { taskId: 'task-1', missionId }),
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
    expect(resumed.activities.filter(name => name.startsWith('action/'))).toHaveLength(1)
    expect(actionsOfJournal(resumed.journal.activities).map(({ entry }) => entry.kind)).toEqual([
      'task.state_changed',
      'mission.completed'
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
    expect(agentSteps(ran)).toEqual([])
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
    expect(agentSteps(ran)).toEqual([])
  })

  it("waits on a pending Deploy's deploy.finished before it classifies", async () => {
    const ran = await classify(
      released({
        runId: 'r-1',
        outcome: 'published',
        tag: '1.2.3',
        deploys: [{ runId: 'd-1', deployIds: [], status: 'pending' }]
      }),
      event('mission.deploy_finished', {
        missionId,
        runId: 'r-1',
        deployRunId: 'd-1',
        deployIds: ['dep-1'],
        status: 'canceled'
      })
    )

    const actions = actionsOfJournal(ran.journal.activities).map(({ step }) => step)
    const handedOn = actions.findIndex(step => step.startsWith('classified:'))

    expect(handedOn).toBeGreaterThan(actions.findIndex(step => step.startsWith('event:') && step !== actions[0]))
    expect(classified(ran)).toEqual([['handed_on', 'r-1', 'DeployFailed: 1.2.3 deploys dep-1 failed or were canceled']])
    expect(agentSteps(ran)).toEqual([])
  })
})

describe('pm and Runs that fail on a Runner host', () => {
  const diskFull = { hostCause: 'disk_full', runnerId: 'runner-1', runnerName: 'mk-desktop' }

  const hostFailed = (runId: string, missionId: string, fields: RecordedEvent['data'] = {}) =>
    event('run.host_failed', { runId, loop: 'build', attempt: 1, missionId, visionId, ...diskFull, ...fields })

  const at = (failure: RecordedEvent, occurredAt: string): RecordedEvent => ({ ...failure, occurredAt })

  const twoMissions = listed(mission('m-1', 'active', { visionId }), mission('m-2', 'active', { visionId }))

  const prompts = (ran: { readonly openedQuestions: readonly { readonly request: { readonly prompt: string } }[] }) =>
    ran.openedQuestions.map(opened => opened.request.prompt)

  const retried = (ran: { readonly steps: readonly StepRecord[] }) =>
    ran.steps.flatMap(step =>
      step.kind === 'retry_run' && step.status === 'succeeded' ? [[step.name, step.result] as const] : []
    )

  const askedAbout = (first: RecordedEvent) => `host_outage:runner-1:disk_full:${first.sequence}`

  const answered = (step: string, answer: string) =>
    event('question.settled', {
      questionId: `test-question/${step}`,
      runId: 'test-parent',
      name: step,
      status: 'answered',
      answer,
      by: 'person'
    })

  /** A second read of `events`, then the Vision's end. */
  const thenRead = (...events: readonly RecordedEvent[]) => {
    const end = visionStatus('active', 'canceled')

    return { 'events:2': { events: [...events, end], cursor: end.sequence } }
  }

  it("asks one human-only Question naming the Runner, the cause and each Run, across its Missions' Loops", async () => {
    const failures = [
      hostFailed('build-1', 'm-1'),
      hostFailed('conductor-1', 'm-2', { loop: 'conductor' }),
      hostFailed('land-1', 'm-2', { loop: 'land' })
    ]

    const ran = await run({
      input: { visionId },
      hostSteps: { ...twoMissions, ...thenRead() },
      recordedEvents: failures
    })

    expect(ran.openedQuestions).toHaveLength(1)
    expect(ran.openedQuestions[0]?.request).toMatchObject({ humanOnly: true, recommended: hostFixed })
    expect(prompts(ran)[0]).toContain('Runner mk-desktop failed 3 Runs on its host: its disk is full')
    expect(prompts(ran)[0]).toContain('build-1, conductor-1, land-1')
    expect(retried(ran)).toEqual([])
  })

  it('asks once about a Run whose Steps failed on its host more than once in one attempt', async () => {
    const failures = [hostFailed('build-1', 'm-1'), hostFailed('build-1', 'm-1'), hostFailed('build-2', 'm-2')]

    const ran = await run({
      input: { visionId },
      hostSteps: { ...twoMissions, ...thenRead() },
      recordedEvents: failures
    })

    expect(prompts(ran)[0]).toContain('failed 2 Runs')
  })

  it('asks about an outage however its Events were read, though a later failure falls outside its window', async () => {
    const first = at(hostFailed('build-1', 'm-1'), '2026-12-10T10:00:00.000Z')
    const second = at(hostFailed('build-2', 'm-2'), '2026-12-10T10:01:00.000Z')
    const later = at(hostFailed('build-3', 'm-1'), '2026-12-10T12:00:00.000Z')

    const ran = await run({
      input: { visionId },
      hostSteps: { ...twoMissions, ...thenRead() },
      recordedEvents: [first, second, later]
    })

    expect(ran.openedQuestions.map(opened => opened.step)).toEqual([askedAbout(first)])
    expect(prompts(ran)[0]).toContain('build-1, build-2')
    expect(prompts(ran)[0]).not.toContain('build-3')
  })

  it('asks about a later outage of the same Runner and cause while the Question about an earlier one is open', async () => {
    const first = at(hostFailed('build-1', 'm-1'), '2026-12-10T10:00:00.000Z')
    const third = at(hostFailed('build-3', 'm-1'), '2026-12-10T12:00:00.000Z')

    const fourth = at(hostFailed('build-4', 'm-2'), '2026-12-10T12:01:00.000Z')
    const end = visionStatus('active', 'canceled')

    const ran = await run({
      input: { visionId },
      hostSteps: {
        ...twoMissions,
        'events:2': { events: [third, fourth], cursor: fourth.sequence },
        'events:3': { events: [end], cursor: end.sequence }
      },
      recordedEvents: [first, at(hostFailed('build-2', 'm-2'), '2026-12-10T10:01:00.000Z')]
    })

    expect(ran.openedQuestions.map(opened => opened.step)).toEqual([askedAbout(first), askedAbout(third)])
    expect(prompts(ran)[1]).toContain('build-3, build-4')
  })

  it('retries once, from the attempt that failed, each Run its Question named after a person says the host is fixed', async () => {
    const first = hostFailed('build-1', 'm-1')
    const failures = [first, hostFailed('build-2', 'm-2')]
    const asked = askedAbout(first)

    const ran = await run({
      input: { visionId },
      hostSteps: { ...twoMissions, ...thenRead(hostFailed('build-3', 'm-1'), answered(asked, hostFixed)) },
      recordedEvents: failures
    })

    expect(prompts(ran)).toHaveLength(1)
    expect(retried(ran)).toEqual([
      ['retry:build-1:1', { runId: 'build-1', attempt: 2 }],
      ['retry:build-2:1', { runId: 'build-2', attempt: 2 }]
    ])
    expect(actionKinds(ran.journal.activities).filter(kind => kind.startsWith('retried'))).toEqual([
      'retried build-1',
      'retried build-2'
    ])
  })

  it('records, and does not retry, a Run Kitman refuses because it failed again since the Question', async () => {
    const first = hostFailed('build-1', 'm-1')
    const failures = [first, hostFailed('build-2', 'm-2')]

    const ran = await run({
      input: { visionId },
      hostSteps: {
        ...twoMissions,
        'retry:build-1:1': scriptedFailure(
          'Its attempt 1 is no longer the one that failed: the Run is failed on attempt 2',
          'run_not_resumable'
        ),
        ...thenRead(hostFailed('build-1', 'm-1', { attempt: 2 }), answered(askedAbout(first), hostFixed))
      },
      recordedEvents: failures
    })

    expect(retried(ran).map(([name]) => name)).toEqual(['retry:build-2:1'])
    expect(actionsOfJournal(ran.journal.activities).map(({ step }) => step)).toContain(
      'not_retried_after_fix:build-1:1'
    )
  })

  it('retries none when a person leaves them failed', async () => {
    const first = hostFailed('build-1', 'm-1')
    const failures = [first, hostFailed('build-2', 'm-2')]

    const ran = await run({
      input: { visionId },
      hostSteps: { ...twoMissions, ...thenRead(answered(askedAbout(first), leaveFailed)) },
      recordedEvents: failures
    })

    expect(retried(ran)).toEqual([])
    expect(actionKinds(ran.journal.activities).filter(kind => kind.startsWith('not_retried'))).toEqual([
      'not_retried build-1',
      'not_retried build-2'
    ])
  })

  it('retries no Run of a Mission that left the Vision before the person answered', async () => {
    const first = hostFailed('build-1', 'm-1')
    const failures = [first, hostFailed('build-2', 'm-2')]
    const left = event('mission.vision_changed', { missionId: 'm-1', from: visionId, to: 'vision-2' })

    const ran = await run({
      input: { visionId },
      hostSteps: {
        ...twoMissions,
        ...thenRead(left, answered(askedAbout(first), hostFixed))
      },
      recordedEvents: failures
    })

    expect(retried(ran).map(([name]) => name)).toEqual(['retry:build-2:1'])
  })

  it('asks about no Run of a Mission that left the Vision in the read that would have asked', async () => {
    const left = event('mission.vision_changed', { missionId: 'm-1', from: visionId, to: 'vision-2' })

    const ran = await run({
      input: { visionId },
      hostSteps: { ...twoMissions, ...thenRead() },
      recordedEvents: [hostFailed('build-1', 'm-1'), hostFailed('build-2', 'm-2'), left]
    })

    expect(ran.openedQuestions).toEqual([])
  })

  it('asks about no single failure, nor failures of distinct Runners that share a name', async () => {
    const ran = await run({
      input: { visionId },
      hostSteps: { ...twoMissions, ...thenRead() },
      recordedEvents: [hostFailed('build-1', 'm-1'), hostFailed('build-2', 'm-2', { runnerId: 'runner-2' })]
    })

    expect(ran.openedQuestions).toEqual([])
  })

  it('asks about no two failures further apart than its window', async () => {
    const ran = await run({
      input: { visionId },
      hostSteps: { ...twoMissions, ...thenRead() },
      recordedEvents: [
        at(hostFailed('build-1', 'm-1'), '2026-12-10T10:00:00.000Z'),
        at(hostFailed('build-2', 'm-2'), '2026-12-10T12:00:00.000Z')
      ]
    })

    expect(ran.openedQuestions).toEqual([])
  })

  it('names, and asks about, no Run some Workspace member may not read, nor one of a Mission it does not drive', async () => {
    const ran = await run({
      input: { visionId },
      hostSteps: { ...twoMissions, ...thenRead() },
      recordedEvents: [
        hostFailed('build-1', 'm-1'),
        hostFailed('build-2', 'm-2', { hostCause: 'unknown' }),
        hostFailed('build-3', 'm-2', { restricted: true }),
        hostFailed('build-4', 'm-9')
      ]
    })

    expect(ran.openedQuestions).toEqual([])
    expect(JSON.stringify(actionsOfJournal(ran.journal.activities))).not.toContain('build-3')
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
