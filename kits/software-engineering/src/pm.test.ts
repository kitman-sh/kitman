import { describe, expect, it, spyOn } from 'bun:test'
import {
  actionsOfJournal,
  type ArtifactRequest,
  capabilitiesOf,
  type RunArtifactRead,
  RunArtifactStep,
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
import plan from './plan'
import pm from './pm'
import { hostFixed, leaveFailed } from './pm-host-outage'
import pmMission from './pm-mission'
import { workActionsOf, workStepsOf, workLaunchesOf } from './pm-update.test-support'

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

const actionKinds = (journal: Parameters<typeof workActionsOf>[0]) =>
  workActionsOf(journal).map(({ entry }) => `${entry.kind} ${entry.subject.id}`)

const factsOf = (journal: Parameters<typeof workActionsOf>[0], kind: string) =>
  workActionsOf(journal).flatMap(({ entry }) => (entry.kind === kind ? [entry.fact] : []))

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

  it('journals child_started as a v1 action that reads back with its kind, subject and fact', async () => {
    const ran = await run({
      input: { visionId },
      hostSteps: listed(mission('active-1', 'active', { visionId })),
      recordedEvents: [visionStatus('active', 'canceled')]
    })

    const [started] = workActionsOf(ran.journal.activities)

    expect(started).toEqual({
      step: 'child_started:mission:active-1',
      entry: {
        v: 1,
        at: expect.any(String),
        kind: 'child_started',
        subject: { type: 'mission', id: 'active-1' },
        reason: '',
        fact: {
          kind: 'child_started',
          missionId: 'active-1',
          childRunId: expect.any(String),
          cause: { kind: 'mission-active' }
        }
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

  it('starts a new Child Run for an active Mission whose Child Run failed, and claims the Mission for it', async () => {
    const end = visionStatus('active', 'canceled')

    const ran = await run({
      input: { visionId },
      hostSteps: {
        missions: { missions: [mission('m-1', 'active', { visionId })], cursor: 0 },
        'events:2': { events: [end], cursor: end.sequence }
      },
      childSettlements: {
        'mission:m-1': { status: 'failed', failure: { summary: 'Its program crashed', code: 'ProgramCrashed' } }
      }
    })

    const requested = (kind: string) =>
      ran.hostRequests.filter(asked => asked.kind === kind).map(({ request }) => request)

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(ran.childRuns.map(child => child.status)).toEqual(['failed', 'canceled'])
    expect(requested('start_child')).toEqual([
      expect.objectContaining({ loop: 'pm-mission', input: expect.objectContaining({ missionId: 'm-1' }) }),
      expect.objectContaining({ loop: 'pm-mission', input: expect.objectContaining({ missionId: 'm-1' }) })
    ])
    expect(requested('claim_mission_pm')).toEqual(
      ran.childRuns.map(child => ({ missionId: 'm-1', childRunId: child.runId }))
    )
  })

  const crashed = (settlement: { readonly handledThrough?: number; readonly newerVersion?: string } = {}) => ({
    status: 'failed' as const,
    failure: { summary: 'Its program crashed 5 times: a Step was too large to keep' },
    ...settlement
  })

  const startsOf = (ran: Awaited<ReturnType<typeof run>>) =>
    ran.hostRequests.filter(asked => asked.kind === 'start_child').map(({ request }) => request)

  const drivenFrom = (after: number) =>
    expect.objectContaining({ loop: 'pm-mission', input: { missionId: 'm-1', after } })

  const questionsOf = (ran: Awaited<ReturnType<typeof run>>) => ran.steps.filter(step => step.kind === 'open_question')

  /** A read that hands the PM the settlement of its Child Run, as its own Event does. */
  const settledEvent = (step: string, status: string, failure?: { readonly summary: string }) =>
    event('run.settled', {
      runId: childOf('m-1', step),
      parentRunId: 'test-run',
      loop: 'pm-mission',
      status,
      ...(failure === undefined ? undefined : { failure })
    })

  const active = { missions: [mission('m-1', 'active', { visionId })], cursor: 0 }

  it('starts the new Child Run after the last Event the failed one dealt with, and records the failure and the start', async () => {
    const end = visionStatus('active', 'canceled')

    const ran = await run({
      input: { visionId },
      hostSteps: { missions: active, 'events:2': { events: [end], cursor: end.sequence } },
      childSettlements: { 'mission:m-1': crashed({ handledThrough: 42 }) }
    })

    expect(startsOf(ran)).toEqual([drivenFrom(0), drivenFrom(42)])

    const actions = workActionsOf(ran.journal.activities).map(({ entry }) => entry)

    expect(actions.map(({ kind }) => kind)).toEqual(['child_started', 'child_failed', 'child_started', 'child_stopped'])
    expect(actions[1]).toMatchObject({
      subject: { type: 'mission', id: 'm-1' },
      failure: { runId: childOf('m-1'), summary: 'Its program crashed 5 times: a Step was too large to keep' }
    })
    expect(actions[2]?.fact).toMatchObject({
      kind: 'child_started',
      missionId: 'm-1',
      cause: {
        kind: 'child-failed',
        runId: childOf('m-1'),
        detail: 'Its program crashed 5 times: a Step was too large to keep'
      }
    })
  })

  it('starts a Child Run each time the failed one got further than the one before', async () => {
    const end = visionStatus('active', 'canceled')

    const ran = await run({
      input: { visionId },
      hostSteps: { missions: active, 'events:3': { events: [end], cursor: end.sequence } },
      childSettlements: {
        'mission:m-1': crashed({ handledThrough: 42 }),
        'mission:m-1#2': crashed({ handledThrough: 43 })
      }
    })

    expect(startsOf(ran)).toEqual([drivenFrom(0), drivenFrom(42), drivenFrom(43)])
    expect(questionsOf(ran)).toEqual([])
  })

  it('starts no third Child Run when the second got no further, and tells its person once, with the cause', async () => {
    const end = visionStatus('active', 'canceled')

    const ran = await run({
      input: { visionId },
      hostSteps: { missions: active, 'events:6': { events: [end], cursor: end.sequence } },
      childSettlements: {
        'mission:m-1': crashed({ handledThrough: 42 }),
        'mission:m-1#2': crashed({ handledThrough: 42 })
      }
    })

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(startsOf(ran)).toEqual([drivenFrom(0), drivenFrom(42)])
    expect(questionsOf(ran)).toHaveLength(1)

    const asked = ran.hostRequests.filter(({ kind }) => kind === 'open_question').map(({ request }) => request)

    expect(asked).toEqual([
      expect.objectContaining({
        prompt: expect.stringContaining('Its program crashed 5 times: a Step was too large to keep'),
        recommended: 'Wait for a new version'
      })
    ])
    expect(actionKinds(ran.journal.activities)).toContain('child_given_up m-1')
  })

  it('starts a Child Run it gave up on again once its Loop has a newer version, though no Event wakes it', async () => {
    const end = visionStatus('active', 'canceled')
    const given = childOf('m-1', 'mission:m-1#2')

    const ran = await run({
      input: { visionId },
      hostSteps: {
        missions: active,
        [`child_version:${given}:2:3`]: {
          runId: given,
          loop: 'pm-mission',
          status: 'failed',
          newerVersion: '1.1.0'
        },
        'events:4': { events: [end], cursor: end.sequence }
      },
      childSettlements: {
        'mission:m-1': crashed({ handledThrough: 42 }),
        'mission:m-1#2': crashed({ handledThrough: 42 })
      }
    })

    expect(startsOf(ran)).toEqual([drivenFrom(0), drivenFrom(42), drivenFrom(42)])
    expect(ran.childRuns.map(child => child.status)).toEqual(['failed', 'failed', 'canceled'])
    expect(
      workActionsOf(ran.journal.activities).flatMap(({ entry: { fact } }) =>
        fact?.kind === 'child_started' ? [fact.cause] : []
      )
    ).toContainEqual({ kind: 'newer-version', version: '1.1.0' })

    const waited = ran.hostRequests.filter(({ kind }) => kind === 'next_events').map(({ request }) => request)

    expect(waited[2]).toEqual(expect.objectContaining({ until: expect.any(String) }))
  })

  it('follows the same Child Runs when a version move has it read every Event again at once', async () => {
    const onNewer = 'mission:m-1:after:2:1.1.0'
    const givenUpOn = childOf('m-1', 'mission:m-1#2')
    const end = { ...visionStatus('active', 'canceled'), sequence: 5 }

    const script = {
      input: { visionId },
      hostSteps: {
        missions: active,
        [`child_version:${givenUpOn}:2:3`]: {
          runId: givenUpOn,
          loop: 'pm-mission',
          status: 'failed',
          newerVersion: '1.1.0'
        }
      }
    }

    const ran = await run({
      ...script,
      hostSteps: { ...script.hostSteps, 'events:6': { events: [end], cursor: end.sequence } },
      childSettlements: { 'mission:m-1': crashed(), 'mission:m-1#2': crashed(), [onNewer]: crashed() }
    })

    expect(startedSteps(ran)).toEqual(['mission:m-1', 'mission:m-1#2', onNewer])
    expect(questionsOf(ran)).toHaveLength(2)

    const moved = {
      ...ran.journal,
      activities: Object.fromEntries(
        Object.entries(ran.journal.activities).filter(([name]) => !name.startsWith('next_events'))
      )
    }

    // As the first Run recorded them; between the last two it withdrew its first Question.
    const history = [
      ['mission:m-1', 1],
      ['mission:m-1#2', 2],
      [onNewer, 4]
    ] as const

    const settled = history.map(([step, at]) => ({ ...settledEvent(step, 'failed'), sequence: at }))

    const replayed = await run({ ...script, journal: moved, recordedEvents: [...settled, end] })

    expect(replayed.result).toEqual(ran.result)
    expect(startedSteps(replayed)).toEqual(startedSteps(ran))
    expect(questionsOf(replayed).map(({ name }) => name)).toEqual(questionsOf(ran).map(({ name }) => name))
    expect(replayed.steps.filter(({ kind }) => kind === 'stop_child')).toEqual([])
  })

  it('withdraws its Question once the Child Run is started again, and as its Mission is canceled', async () => {
    const given = childOf('m-1', 'mission:m-1#2')
    const twiceFailed = { 'mission:m-1': crashed(), 'mission:m-1#2': crashed() }

    const withdrawn = (ran: Awaited<ReturnType<typeof run>>) =>
      ran.steps.filter(step => step.kind === 'withdraw_question').map(step => step.name)

    const released = await run({
      input: { visionId },
      hostSteps: {
        missions: active,
        [`child_version:${given}:2:3`]: { runId: given, loop: 'pm-mission', status: 'failed', newerVersion: '1.1.0' },
        'events:5': { events: [visionStatus('active', 'canceled')], cursor: sequence }
      },
      childSettlements: twiceFailed
    })

    expect(withdrawn(released)).toEqual([`withdraw:test-question/ask_child_failed:${given}`])

    const canceled = await run({
      input: { visionId },
      hostSteps: {
        missions: active,
        'events:3': { events: [statusChanged('m-1', 'active', 'canceled')], cursor: sequence },
        'events:4': { events: [visionStatus('active', 'canceled')], cursor: sequence }
      },
      childSettlements: twiceFailed
    })

    expect(withdrawn(canceled)).toEqual([`withdraw:test-question/ask_child_failed:${given}`])
  })

  it('tries a newer version Kitman refuses once, and records why', async () => {
    const end = visionStatus('active', 'canceled')
    const given = childOf('m-1', 'mission:m-1#2')
    const newer = { runId: given, loop: 'pm-mission', status: 'failed', newerVersion: '1.1.0' }

    const ran = await run({
      input: { visionId },
      hostSteps: {
        missions: active,
        [`child_version:${given}:2:3`]: newer,
        [`child_version:${given}:2:4`]: newer,
        'mission:m-1:after:2:1.1.0': scriptedFailure('It needs a secret that is not set'),
        'events:6': { events: [end], cursor: end.sequence }
      },
      childSettlements: { 'mission:m-1': crashed(), 'mission:m-1#2': crashed() }
    })

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(startedSteps(ran).filter(step => step.includes(':after:'))).toHaveLength(1)
    expect(
      workActionsOf(ran.journal.activities)
        .map(({ entry }) => entry)
        .filter(({ kind }) => kind === 'child_not_started')
    ).toEqual([
      expect.objectContaining({
        fact: expect.objectContaining({
          kind: 'child_not_started',
          cause: { kind: 'refused', detail: expect.stringContaining('It needs a secret that is not set') }
        })
      })
    ])
  })

  it('looks for a newer version no more than every 30 minutes, also after a long pause', async () => {
    const end = visionStatus('active', 'canceled')

    const ran = await run({
      input: { visionId },
      hostSteps: { missions: active, 'events:5': { events: [end], cursor: end.sequence } },
      childSettlements: { 'mission:m-1': crashed(), 'mission:m-1#2': crashed() }
    })

    const untils = ran.hostRequests
      .filter(({ kind }) => kind === 'next_events')
      .flatMap(({ request }) =>
        Option.toArray(Schema.decodeUnknownOption(Schema.Struct({ until: Schema.String }))(request))
      )
      .map(({ until }) => Date.parse(until))

    expect(untils.length).toBeGreaterThan(1)
    expect(untils.every(until => until > Date.now() + 25 * 60 * 1000)).toBe(true)
  })

  it('starts a Child Run again after one that failed another way, but not after the same way or a third', async () => {
    const failing = (code: string) => ({ status: 'failed' as const, failure: { code } })

    const failingAs = (...codes: readonly string[]) =>
      run({
        input: { visionId },
        hostSteps: {
          missions: active,
          'events:8': { events: [visionStatus('active', 'canceled')], cursor: sequence }
        },
        childSettlements: Object.fromEntries(
          codes.map((code, index) => [index === 0 ? 'mission:m-1' : `mission:m-1#${index + 1}`, failing(code)])
        )
      })

    const outage = await failingAs('RunnerStopped', 'RunnerUpdated')

    expect(startsOf(outage)).toHaveLength(3)
    expect(questionsOf(outage)).toEqual([])

    const stopped = await failingAs('RunnerStopped', 'RunnerStopped')

    expect(startsOf(stopped)).toHaveLength(2)
    expect(questionsOf(stopped)).toHaveLength(1)

    const ever = await failingAs('RunnerStopped', 'RunnerUpdated', 'ProgramCrashed')

    expect(startsOf(ever)).toHaveLength(3)
    expect(questionsOf(ever)).toHaveLength(1)
  })

  it('counts a start after its Mission was paused and resumed as one more in place of the failed one', async () => {
    const ran = await run({
      input: { visionId },
      hostSteps: {
        missions: active,
        'events:3': { events: [statusChanged('m-1', 'active', 'paused')], cursor: 2 },
        'events:4': { events: [statusChanged('m-1', 'paused', 'active')], cursor: 2 },
        'events:8': { events: [visionStatus('active', 'canceled')], cursor: sequence }
      },
      childSettlements: { 'mission:m-1': crashed(), 'mission:m-1#2': crashed(), 'mission:m-1#3': crashed() }
    })

    expect(startedSteps(ran)).toEqual(['mission:m-1', 'mission:m-1#2', 'mission:m-1#3'])
    expect(questionsOf(ran)).toHaveLength(2)
    expect(ran.steps.filter(step => step.kind === 'withdraw_question')).toHaveLength(1)
  })

  it('tells its person when Kitman refuses to read the Mission of a failed Child Run', async () => {
    const ran = await run({
      input: { visionId },
      hostSteps: {
        missions: active,
        [`failed_mission:${childOf('m-1')}:1`]: scriptedFailure('The Mission is not readable now'),
        'events:3': { events: [visionStatus('active', 'canceled')], cursor: sequence }
      },
      childSettlements: { 'mission:m-1': crashed() }
    })

    expect(startedSteps(ran)).toEqual(['mission:m-1'])
    expect(actionKinds(ran.journal.activities)).toContain('child_given_up m-1')
    expect(questionsOf(ran)).toHaveLength(1)
  })

  it('stops a failed Child Run a person resumed when its Mission has another PM by then', async () => {
    const failed = settledEvent('mission:m-1', 'failed')
    const key = `${childOf('m-1')}:${failed.sequence}`

    const ran = await run({
      input: { visionId },
      hostSteps: {
        missions: active,
        [`child_result:${key}`]: { runId: childOf('m-1'), loop: 'pm-mission', status: 'running' },
        [`claim:${key}`]: scriptedFailure('Another PM drives it', 'not_the_pm')
      },
      recordedEvents: [failed, visionStatus('active', 'canceled')]
    })

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(ran.steps.filter(step => step.kind === 'stop_child').map(step => step.name)).toEqual([`stop:${key}`])
  })

  it('starts a Child Run it gave up on again when its person says so', async () => {
    const end = visionStatus('active', 'canceled')

    const ran = await run({
      input: { visionId },
      hostSteps: { missions: active, 'events:4': { events: [end], cursor: end.sequence } },
      childSettlements: { 'mission:m-1': crashed(), 'mission:m-1#2': crashed() },
      answers: { [`ask_child_failed:${childOf('m-1', 'mission:m-1#2')}`]: 'Start it again now' }
    })

    expect(startsOf(ran)).toEqual([drivenFrom(0), drivenFrom(0), drivenFrom(0)])
    expect(ran.childRuns.map(child => child.status)).toEqual(['failed', 'failed', 'canceled'])
  })

  it("starts a Child Run for a Mission whose Child Run failed on an earlier version, at the PM's next turn", async () => {
    const before = await run({
      input: { visionId },
      hostSteps: { missions: active },
      recordedEvents: [visionStatus('active', 'canceled')]
    })

    // What that version journaled up to the failure; moving to this one takes its Event reads out.
    const kept = Object.entries(before.journal.activities).filter(([name]) =>
      /^(list_missions|start_child|claim_mission_pm|mission_catch_up|action\/child_started)/.test(name)
    )

    const failed = settledEvent('mission:m-1', 'failed', { summary: 'Its program crashed' })

    const ran = await run({
      input: { visionId },
      journal: { ...before.journal, activities: Object.fromEntries(kept), deferreds: {} },
      hostSteps: {
        [`child_result:${childOf('m-1')}:${failed.sequence}`]: {
          runId: childOf('m-1'),
          loop: 'pm-mission',
          status: 'failed',
          handledThrough: 77
        }
      },
      recordedEvents: [failed, visionStatus('active', 'canceled')]
    })

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(startsOf(ran)).toEqual([drivenFrom(77)])
    expect(ran.steps.filter(step => step.kind === 'claim_mission_pm').map(step => step.name)).toContain(
      'claim:mission:m-1#2'
    )
  })

  it('starts no Child Run again when it was canceled, or its Mission completed', async () => {
    const canceled = await run({
      input: { visionId },
      hostSteps: { missions: active },
      recordedEvents: [settledEvent('mission:m-1', 'canceled'), visionStatus('active', 'canceled')]
    })

    expect(startedSteps(canceled)).toEqual(['mission:m-1'])
    expect(actionKinds(canceled.journal.activities)).toEqual(['child_started m-1'])

    const completed = await run({
      input: { visionId },
      hostSteps: { missions: active },
      recordedEvents: [settledEvent('mission:m-1', 'completed'), visionStatus('active', 'canceled')]
    })

    expect(startedSteps(completed)).toEqual(['mission:m-1'])

    const failed = settledEvent('mission:m-1', 'failed')

    const failedAfterwards = await run({
      input: { visionId },
      hostSteps: {
        missions: active,
        [`child_result:${childOf('m-1')}:${failed.sequence}`]: {
          runId: childOf('m-1'),
          loop: 'pm-mission',
          status: 'failed'
        },
        [`failed_mission:${childOf('m-1')}:${failed.sequence}`]: {
          ...mission('m-1', 'completed', { visionId }),
          may: { updateTargetDate: false, moveGateToPickup: false }
        }
      },
      recordedEvents: [failed, visionStatus('active', 'canceled')]
    })

    expect(startedSteps(failedAfterwards)).toEqual(['mission:m-1'])
  })

  it('drives on with a failed Child Run a person resumed, and starts no other', async () => {
    const failed = settledEvent('mission:m-1', 'failed')

    const ran = await run({
      input: { visionId },
      hostSteps: {
        missions: active,
        [`child_result:${childOf('m-1')}:${failed.sequence}`]: {
          runId: childOf('m-1'),
          loop: 'pm-mission',
          status: 'running'
        }
      },
      recordedEvents: [failed, visionStatus('active', 'canceled')]
    })

    expect(startedSteps(ran)).toEqual(['mission:m-1'])
    expect(ran.steps.filter(step => step.kind === 'claim_mission_pm')).toHaveLength(2)
    expect(ran.childRuns.map(child => child.status)).toEqual(['canceled'])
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
    expect(workActionsOf(ran.journal.activities)).toEqual([])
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
    const [handled] = workActionsOf(first.journal.activities)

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
    expect(workActionsOf(resumed.journal.activities).map(({ entry }) => [entry.kind, entry.subject.id])).toEqual([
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
    workActionsOf(ran.journal.activities)
      .filter(({ step }) => step.startsWith('classified:'))
      .map(({ entry }) => entry.fact)

  const deployFailed = {
    kind: 'handed_on' as const,
    to: 'diagnosis' as const,
    runId: 'r-1',
    tag: '1.2.3',
    cause: { kind: 'deploy-failed' as const, deployIds: ['dep-1'] }
  }

  const agentSteps = (ran: Awaited<ReturnType<typeof classify>>) =>
    workStepsOf(ran.steps).filter(
      step => !['next_events', 'action', 'get_mission', 'mission_catch_up', 'release_backlog'].includes(step.kind)
    )

  it('hands on a failed Release with no tag, and a completed one whose Output is gate_failed, as ReleaseFailed', async () => {
    const ran = await classify(
      released({ runId: 'r-1', outcome: 'failed', deploys: [] }),
      released({ runId: 'r-2', outcome: 'failed', status: 'gate_failed', failure: 'gate_failed', deploys: [] })
    )

    expect(classified(ran)).toEqual(
      ['r-1', 'r-2'].map(runId => ({ kind: 'handed_on', to: 'diagnosis', runId, cause: { kind: 'release-failed' } }))
    )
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
      { kind: 'release_checked', runId: 'r-1', tag: '1.2.3', deploys: 0 },
      { kind: 'release_checked', runId: 'r-2', tag: '1.2.4', deploys: 1 }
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

    expect(classified(ran)).toEqual([deployFailed])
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

    expect(workActionsOf(ran.journal.activities).map(({ step }) => step)).toEqual([
      `classified:${deployFinished.sequence}`,
      `asked:${deployFinished.sequence}`
    ])
    expect(classified(ran)).toEqual([deployFailed])
    expect(agentSteps(ran).map(step => step.kind)).toEqual([
      'failure_standing',
      'run_result',
      'agent_work',
      'open_question'
    ])
  })
})

describe('pm and Runs that fail on a Runner host', () => {
  const diskFull = { hostCause: 'disk_full', runnerId: 'runner-1', runnerName: 'build-box' }

  const hostFailed = (runId: string, missionId: string, fields: RecordedEvent['data'] = {}) =>
    event('run.failed', { runId, loop: 'build', attempt: 1, missionId, visionId, ...diskFull, ...fields })

  const hostPartial = (runId: string, missionId: string, fields: RecordedEvent['data'] = {}) => ({
    ...hostFailed(runId, missionId, { loop: 'land', reason: 'pipeline failed', ...fields }),
    type: 'run.partial'
  })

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
    expect(prompts(ran)[0]).toContain('Runner build-box failed 3 Runs on its host: its disk is full')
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

  it('asks one Question about an outage however far apart, and in whatever order, its failures were read', async () => {
    const first = at(hostFailed('build-1', 'm-1'), '2026-12-10T10:00:00.000Z')
    const second = at(hostFailed('build-2', 'm-2'), '2026-12-10T15:00:00.000Z')
    const later = at(hostFailed('build-3', 'm-1'), '2026-12-10T10:10:00.000Z')

    const ran = await run({
      input: { visionId },
      hostSteps: { ...twoMissions, ...thenRead() },
      recordedEvents: [first, second, later]
    })

    expect(ran.openedQuestions.map(opened => opened.step)).toEqual([askedAbout(first)])
    expect(prompts(ran)[0]).toContain('build-1, build-2, build-3')
  })

  it('asks one Question about an outage that goes on, and retries every Run it stopped before the answer', async () => {
    const first = at(hostFailed('build-1', 'm-1'), '2026-12-10T10:00:00.000Z')
    const third = at(hostFailed('build-3', 'm-1'), '2026-12-10T10:05:00.000Z')
    const fourth = at(hostFailed('build-4', 'm-2'), '2026-12-10T12:00:00.000Z')
    const settled = answered(askedAbout(first), hostFixed)
    const end = visionStatus('active', 'canceled')

    const ran = await run({
      input: { visionId },
      hostSteps: {
        ...twoMissions,
        'events:2': { events: [third], cursor: third.sequence },
        'events:3': { events: [fourth], cursor: fourth.sequence },
        'events:4': { events: [settled, end], cursor: end.sequence }
      },
      recordedEvents: [first, at(hostFailed('build-2', 'm-2'), '2026-12-10T10:01:00.000Z')]
    })

    expect(ran.openedQuestions.map(opened => opened.step)).toEqual([askedAbout(first)])
    expect(retried(ran).map(([name]) => name)).toEqual([
      'retry:build-1:1',
      'retry:build-2:1',
      'retry:build-3:1',
      'retry:build-4:1'
    ])
    expect(workActionsOf(ran.journal.activities).map(({ step }) => step)).toEqual(
      expect.arrayContaining(['host_joined:build-3:1', 'host_joined:build-4:1'])
    )
  })

  it('asks anew about an outage that starts after its Question settled', async () => {
    const first = hostFailed('build-1', 'm-1')
    const next = hostFailed('build-3', 'm-1')

    const ran = await run({
      input: { visionId },
      hostSteps: {
        ...twoMissions,
        ...thenRead(answered(askedAbout(first), hostFixed)),
        'events:2': {
          events: [answered(askedAbout(first), hostFixed), next, hostFailed('build-4', 'm-2')],
          cursor: next.sequence + 1
        },
        'events:3': { events: [visionStatus('active', 'canceled')], cursor: next.sequence + 2 }
      },
      recordedEvents: [first, hostFailed('build-2', 'm-2')]
    })

    expect(ran.openedQuestions.map(opened => opened.step)).toEqual([askedAbout(first), askedAbout(next)])
  })

  it('starts one Conductor on the ChangeRequest a partial Run left open once a person says the host is fixed', async () => {
    const first = hostFailed('build-1', 'm-1', { changeRequestId: 'cr-1' })

    const failures = [
      first,
      hostPartial('land-1', 'm-1', { changeRequestId: 'cr-1' }),
      hostPartial('land-2', 'm-2', { changeRequestId: 'cr-2', taskId: 'task-2' }),
      hostPartial('shepherd-2', 'm-2', { changeRequestId: 'cr-2', taskId: 'task-2' }),
      hostPartial('errand-1', 'm-2')
    ]

    const ran = await run({
      input: { visionId },
      hostSteps: { ...twoMissions, ...thenRead(answered(askedAbout(first), hostFixed)) },
      recordedEvents: failures
    })

    expect(prompts(ran)[0]).toContain('build-1, land-1 (ended partial), land-2 (ended partial)')
    expect(retried(ran).map(([name]) => name)).toEqual(['retry:build-1:1'])
    expect(ran.steps.filter(step => step.kind === 'start_run').map(step => step.name)).toEqual([
      'conductor_host:land-2:1'
    ])
    expect(actionKinds(ran.journal.activities).filter(kind => kind.startsWith('not_retried'))).toEqual([
      'not_retried land-1',
      'not_retried shepherd-2',
      'not_retried errand-1'
    ])
  })

  it('leaves the Task of a partial Run to the unsettled Run it has when Kitman refuses its Conductor', async () => {
    const first = hostFailed('build-1', 'm-1')

    const ran = await run({
      input: { visionId },
      hostSteps: {
        ...twoMissions,
        'conductor_host:land-2:1': scriptedFailure('TSK-2 already has Run build-9', 'task_run_unsettled'),
        ...thenRead(answered(askedAbout(first), hostFixed))
      },
      recordedEvents: [first, hostPartial('land-2', 'm-2', { changeRequestId: 'cr-2', taskId: 'task-2' })]
    })

    expect(actionKinds(ran.journal.activities)).toContain('not_needed land-2')
    expect(actionKinds(ran.journal.activities)).not.toContain('not_retried land-2')
  })

  it('names no Child Run: its parent reports the host cause as its own', async () => {
    const ran = await run({
      input: { visionId },
      hostSteps: { ...twoMissions, ...thenRead() },
      recordedEvents: [hostFailed('review-1', 'm-1', { parentRunId: 'build-1' }), hostFailed('build-1', 'm-1')]
    })

    expect(ran.openedQuestions).toEqual([])
  })

  it('asks about Runs a host failed before the PM was turned on, that still need it', async () => {
    const caughtUp = (runId: string) => ({
      runId,
      loop: 'build',
      attempt: 1,
      stepKind: 'agent',
      errorClass: 'StepFailed',
      occurredAt: '2026-12-10T09:00:00.000Z',
      ...diskFull
    })

    const ran = await run({
      input: { visionId },
      hostSteps: {
        ...twoMissions,
        'host_catch_up:mission:m-1': { failedRuns: [caughtUp('build-1'), caughtUp('build-3')], openQuestions: [] },
        'host_catch_up:mission:m-2': { failedRuns: [caughtUp('build-2')], openQuestions: [] },
        'host_caught_up:mission:m-1:build-3:1': { needed: false, why: 'task_done' }
      },
      recordedEvents: [hostFailed('build-1', 'm-1'), visionStatus('active', 'canceled')]
    })

    expect(prompts(ran)).toHaveLength(1)
    expect(prompts(ran)[0]).toContain('failed 2 Runs on its host: its disk is full')
    expect(prompts(ran)[0]).toContain('build-1, build-2')
  })

  it('says how many failed Runs it did not catch up on when one read does not hold them all', async () => {
    const ran = await run({
      input: { visionId },
      hostSteps: {
        ...twoMissions,
        'host_catch_up:mission:m-1': {
          failedRuns: [],
          openQuestions: [],
          omitted: { failedRuns: 7, openQuestions: 0 }
        },
        'host_catch_up:mission:m-2': {
          failedRuns: [],
          openQuestions: [],
          omitted: { failedRuns: 0, openQuestions: 3 }
        }
      },
      recordedEvents: [visionStatus('active', 'canceled')]
    })

    expect(
      workActionsOf(ran.journal.activities).flatMap(({ entry }) =>
        entry.kind === 'not_caught_up' ? [[entry.subject?.id, entry.fact]] : []
      )
    ).toEqual([['m-1', { kind: 'not_caught_up', missionId: 'm-1', failedRuns: 7, openQuestions: 0 }]])
  })

  it('retries once, from the attempt that failed, each Run its Question named after a person says the host is fixed', async () => {
    const first = hostFailed('build-1', 'm-1')
    const failures = [first, hostFailed('build-2', 'm-2')]
    const asked = askedAbout(first)

    const ran = await run({
      input: { visionId },
      hostSteps: { ...twoMissions, ...thenRead(answered(asked, hostFixed)) },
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

  it('records, and does not retry, a Run Kitman refuses because it was retried since the Question', async () => {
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
        ...thenRead(answered(askedAbout(first), hostFixed))
      },
      recordedEvents: failures
    })

    expect(retried(ran).map(([name]) => name)).toEqual(['retry:build-2:1'])
    expect(workActionsOf(ran.journal.activities).map(({ step }) => step)).toContain('not_retried_after_fix:build-1:1')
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

  it('waits for another before it asks about a single failure, and about those of Runners that share a name', async () => {
    const ran = await run({
      input: { visionId },
      hostSteps: { ...twoMissions, ...thenRead() },
      recordedEvents: [hostFailed('build-1', 'm-1'), hostFailed('build-2', 'm-2', { runnerId: 'runner-2' })]
    })

    expect(ran.openedQuestions).toEqual([])
  })

  it('asks about a lone failure once its window passed with no other', async () => {
    const lone = at(hostFailed('build-1', 'm-1'), '2026-12-10T10:00:00.000Z')
    const end = visionStatus('active', 'canceled')

    const ran = await run({
      input: { visionId },
      hostSteps: { ...twoMissions, 'events:3': { events: [end], cursor: end.sequence } },
      recordedEvents: [lone]
    })

    expect(prompts(ran)).toHaveLength(1)
    expect(prompts(ran)[0]).toContain('failed a Run on its host: its disk is full')
  })

  describe('whose Task is Done or canceled', () => {
    const review = (runId: string, missionId: string) =>
      hostPartial(runId, missionId, { loop: 'review', hostCause: 'credentials', taskId: `task-${runId}` })

    const done = { needed: false, why: 'task_done' }

    const asking = (runId: string, timesDue = 1) => `host_asking:${runId}:1:${timesDue}`

    const notNeeded = (ran: Awaited<ReturnType<typeof run>>) =>
      actionsOfJournal(ran.journal.activities).flatMap(({ entry }) =>
        entry.kind === 'not_needed' ? [[entry.subject.id, entry.fact]] : []
      )

    const becauseOf = (runId: string, cause: 'task-done' | 'task-canceled' = 'task-done') => ({
      kind: 'not_needed' as const,
      runId,
      taskId: `task-${runId}`,
      cause: { kind: cause }
    })

    it.each([
      ['Done', 'task_done', 'task-done' as const],
      ['canceled', 'task_canceled', 'task-canceled' as const]
    ])('asks nothing about a lone partial Review once its window passed, its Task %s', async (_, why, cause) => {
      const end = visionStatus('active', 'canceled')

      const ran = await run({
        input: { visionId },
        hostSteps: {
          ...twoMissions,
          [asking('review-1')]: { needed: false, why },
          'events:3': { events: [end], cursor: end.sequence }
        },
        recordedEvents: [review('review-1', 'm-1')]
      })

      expect(Exit.isSuccess(ran.result)).toBe(true)
      expect(ran.openedQuestions).toEqual([])
      expect(ran.steps.filter(step => step.kind === 'park_task')).toEqual([])
      expect(notNeeded(ran)).toEqual([['review-1', becauseOf('review-1', cause)]])
    })

    it('still asks about a partial Review a later Run took on while its Task is open', async () => {
      const ran = await run({
        input: { visionId },
        hostSteps: {
          ...twoMissions,
          [asking('review-1')]: { needed: false, why: 'superseded', byRunId: 'review-3' },
          ...thenRead()
        },
        recordedEvents: [review('review-1', 'm-1'), review('review-2', 'm-2')]
      })

      expect(prompts(ran)).toHaveLength(1)
      expect(prompts(ran)[0]).toContain('review-1 (ended partial), review-2 (ended partial)')
      expect(notNeeded(ran)).toEqual([])
    })

    it('leaves it out of the Question about the others', async () => {
      const ran = await run({
        input: { visionId },
        hostSteps: { ...twoMissions, [asking('review-1')]: done, ...thenRead() },
        recordedEvents: [review('review-1', 'm-1'), review('review-2', 'm-2'), review('review-3', 'm-2')]
      })

      expect(prompts(ran)).toHaveLength(1)
      expect(prompts(ran)[0]).toContain('failed 2 Runs on its host')
      expect(prompts(ran)[0]).not.toContain('review-1')
      expect(notNeeded(ran)).toEqual([['review-1', becauseOf('review-1')]])
      expect(factsOf(ran.journal.activities, 'asked')).toEqual([
        {
          kind: 'host_asked',
          runnerId: 'runner-1',
          hostCause: 'credentials',
          runIds: ['review-2', 'review-3'],
          unnamedRuns: [],
          questionId: expect.any(String)
        }
      ])
    })

    it('has the one left wait out its window, and reads its Task again before it asks', async () => {
      const failures = [
        at(review('review-1', 'm-1'), '2026-12-10T10:00:00.000Z'),
        at(review('review-2', 'm-2'), '2026-12-10T10:10:00.000Z')
      ]

      const end = visionStatus('active', 'canceled')

      const script = (hostSteps: NonNullable<Parameters<typeof testLoop>[1]['hostSteps']>) => ({
        input: { visionId },
        hostSteps: {
          ...twoMissions,
          [asking('review-1')]: done,
          'events:3': { events: [end], cursor: end.sequence },
          ...hostSteps
        },
        recordedEvents: failures
      })

      const beforeWindow = await run(script(thenRead()))
      const open = await run(script({}))
      const closed = await run(script({ [asking('review-2', 2)]: done }))

      expect(beforeWindow.openedQuestions).toEqual([])
      expect(prompts(open)).toHaveLength(1)
      expect(prompts(open)[0]).toContain('failed a Run on its host')
      expect(closed.openedQuestions).toEqual([])
      expect(notNeeded(closed).map(([id]) => id)).toEqual(['review-1', 'review-2'])
    })

    it('joins it to no open Question', async () => {
      const first = review('review-1', 'm-1')
      const later = review('review-3', 'm-1')

      const ran = await run({
        input: { visionId },
        hostSteps: { ...twoMissions, 'host_joining:review-3:1': done, ...thenRead(later) },
        recordedEvents: [first, review('review-2', 'm-2')]
      })

      expect(prompts(ran)).toHaveLength(1)
      expect(notNeeded(ran)).toEqual([['review-3', becauseOf('review-3')]])
      expect(actionsOfJournal(ran.journal.activities).map(({ step }) => step)).not.toContain('host_joined:review-3:1')
    })

    it('records nothing more of one an earlier Loop version joined to it', async () => {
      const later = review('review-3', 'm-1')

      const script = {
        input: { visionId },
        hostSteps: { ...twoMissions, ...thenRead(later) },
        recordedEvents: [review('review-1', 'm-1'), review('review-2', 'm-2')]
      }

      const before = await run(script)
      const { 'failure_standing/host_joining:review-3:1/1': added, ...activities } = before.journal.activities

      expect(added).toEqual({ _tag: 'Success', value: { needed: true } })

      const moved = await run({
        ...script,
        hostSteps: { ...script.hostSteps, 'host_joining:review-3:1': done },
        journal: { ...before.journal, activities }
      })

      expect(moved.activities).toEqual(['failure_standing/host_joining:review-3:1'])
      expect(notNeeded(moved)).toEqual([])
    })

    it('names no restricted one in what it records', async () => {
      const hidden = hostFailed('hidden-1', 'm-2', { restricted: true })

      const ran = await run({
        input: { visionId },
        hostSteps: { ...twoMissions, [`host_asking:unnamed:${hidden.sequence}:1`]: done, ...thenRead() },
        recordedEvents: [hostFailed('build-1', 'm-1'), hidden]
      })

      expect(ran.openedQuestions).toEqual([])
      expect(notNeeded(ran).map(([id]) => id)).toEqual(['m-2'])
      expect(JSON.stringify(actionsOfJournal(ran.journal.activities))).not.toContain('hidden')
    })
  })

  /** Two Missions' host failures, asked about together; `missionId` is paused before the `answer`, and resumed after. */
  const resumedAfter = async (missionId: string, answer: string) => {
    const first = hostFailed('build-1', 'm-1')
    const paused = statusChanged(missionId, 'active', 'paused')
    const settled = answered(askedAbout(first), answer)
    const resumed = at(statusChanged(missionId, 'paused', 'active'), '2099-01-01T00:00:00.000Z')
    const end = visionStatus('active', 'canceled')

    const script = {
      input: { visionId },
      hostSteps: {
        ...twoMissions,
        'events:2': { events: [paused, settled], cursor: settled.sequence },
        'events:3': { events: [end], cursor: end.sequence }
      },
      recordedEvents: [first, hostFailed('build-2', 'm-2')]
    }

    const whilePaused = await run(script)

    const ran = await run({
      ...script,
      hostSteps: {
        ...script.hostSteps,
        'events:3': { events: [resumed], cursor: resumed.sequence },
        'events:4': { events: [end], cursor: end.sequence }
      }
    })

    return { whilePaused, ran }
  }

  it.each([
    ['m-1', 'build-1', 'build-2'],
    ['m-2', 'build-2', 'build-1']
  ])(
    'retries the Run of %s, paused when a person says the host is fixed, once it resumes, and asks nothing again',
    async (missionId, itsRun, otherRun) => {
      const { whilePaused, ran } = await resumedAfter(missionId, hostFixed)

      expect(retried(whilePaused).map(([name]) => name)).toEqual([`retry:${otherRun}:1`])
      expect(Exit.isSuccess(ran.result)).toBe(true)
      expect(retried(ran).map(([name]) => name)).toEqual([`retry:${otherRun}:1`, `retry:${itsRun}:1`])
      expect(prompts(ran)).toHaveLength(1)
    }
  )

  it('leaves the Run of a paused Mission failed once it resumes, when a person chose so meanwhile', async () => {
    const { ran } = await resumedAfter('m-1', leaveFailed)

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(retried(ran)).toEqual([])
    expect(prompts(ran)).toHaveLength(1)
    expect(workActionsOf(ran.journal.activities).map(({ step }) => step)).toEqual(
      expect.arrayContaining(['host_left:build-2:1', 'host_left:build-1:1'])
    )
  })

  it('catches up again on a Mission that left and rejoined with the same Run still failed, and takes it up once', async () => {
    const failedRuns = [
      { runId: 'build-1', loop: 'build', attempt: 1, stepKind: 'agent', errorClass: 'StepFailed', ...diskFull }
    ].map(failed => ({ ...failed, occurredAt: '2026-12-10T09:00:00.000Z' }))

    const other = hostFailed('build-2', 'm-2')
    const left = event('mission.vision_changed', { missionId: 'm-1', from: visionId })
    const settled = answered('host_outage:runner-1:disk_full:build-1:1', hostFixed)
    const rejoined = event('mission.vision_changed', { missionId: 'm-1', to: visionId })

    const ran = await run({
      input: { visionId },
      hostSteps: {
        ...twoMissions,
        'host_catch_up:mission:m-1': { failedRuns, openQuestions: [] },
        'host_catch_up:mission:m-1#2': { failedRuns, openQuestions: [] },
        [`joined:m-1:${rejoined.sequence}`]: {
          ...mission('m-1', 'active', { visionId }),
          may: { updateTargetDate: false, moveGateToPickup: false }
        },
        ...thenRead(left, settled, rejoined)
      },
      recordedEvents: [other]
    })

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(startedSteps(ran)).toEqual(['mission:m-1', 'mission:m-2', 'mission:m-1#2'])
    expect(prompts(ran)).toHaveLength(1)
    expect(retried(ran).map(([name]) => name)).toEqual(['retry:build-2:1', 'retry:build-1:1'])
  })

  it('goes on driving its Missions when Kitman refuses its Question', async () => {
    const first = hostFailed('build-1', 'm-1')

    const ran = await run({
      input: { visionId },
      hostSteps: {
        ...twoMissions,
        [askedAbout(first)]: scriptedFailure('Nobody may answer it', 'question_refused'),
        ...thenRead()
      },
      recordedEvents: [first, hostFailed('build-2', 'm-2')]
    })

    expect(ran.steps.find(step => step.name === 'events:2')?.status).toBe('succeeded')
    expect(actionKinds(ran.journal.activities)).toContain(`not_asked ${visionId}`)
  })

  it('retries no Run whose work needs nothing any more once the host is fixed', async () => {
    const first = hostFailed('build-1', 'm-1')

    const ran = await run({
      input: { visionId },
      hostSteps: {
        ...twoMissions,
        'host_standing:build-1:1': { needed: false, why: 'task_canceled' },
        ...thenRead(answered(askedAbout(first), hostFixed))
      },
      recordedEvents: [first, hostFailed('build-2', 'm-2')]
    })

    expect(retried(ran).map(([name]) => name)).toEqual(['retry:build-2:1'])
  })

  it("leaves a Release to its own Question, and a PM's Run to its next PM", async () => {
    const ran = await run({
      input: { visionId },
      hostSteps: { ...twoMissions, ...thenRead() },
      recordedEvents: [
        hostFailed('build-1', 'm-1'),
        hostFailed('release-1', 'm-1', { loop: 'release' }),
        hostFailed('pm-1', 'm-1', { loop: 'pm' })
      ]
    })

    expect(ran.openedQuestions).toEqual([])
  })

  it('asks about, and retries, a Run some reader of its own may not read, and names it nowhere', async () => {
    const first = hostFailed('build-1', 'm-1')
    const hidden = hostFailed('hidden-1', 'm-2', { restricted: true })
    const hiddenPartial = hostPartial('hidden-2', 'm-2', { restricted: true, changeRequestId: 'cr-hidden' })

    const caughtUp = {
      runId: 'hidden-3',
      loop: 'build',
      attempt: 1,
      stepKind: 'agent',
      errorClass: 'StepFailed',
      occurredAt: '2026-12-10T09:00:00.000Z',
      restricted: true,
      ...diskFull
    }

    const asked = 'host_outage:runner-1:disk_full:unnamed:mission:m-2:0'

    const ran = await run({
      input: { visionId },
      hostSteps: {
        ...twoMissions,
        'host_catch_up:mission:m-2': { failedRuns: [caughtUp], openQuestions: [] },
        [`retry:unnamed:${hidden.sequence}`]: scriptedFailure('Run hidden-1 is running', 'run_not_resumable'),
        ...thenRead(answered(asked, hostFixed))
      },
      recordedEvents: [first, hidden, hiddenPartial]
    })

    expect(ran.openedQuestions.map(opened => opened.step)).toEqual([asked])
    expect(prompts(ran)[0]).toContain('failed 4 Runs on its host: its disk is full')
    expect(prompts(ran)[0]).toContain('build-1, 3 Runs of Mission m-2 that not every reader here may open')
    expect(retried(ran).map(([, result]) => result)).toEqual([
      { runId: 'hidden-3', attempt: 2 },
      { runId: 'build-1', attempt: 2 }
    ])
    expect(ran.steps.filter(step => step.kind === 'start_run').map(step => step.name)).toEqual([
      `conductor_host:unnamed:${hiddenPartial.sequence}`
    ])

    const shown = JSON.stringify([
      prompts(ran),
      ran.steps.map(step => step.name),
      workActionsOf(ran.journal.activities)
    ])

    expect(shown).not.toContain('hidden')
  })

  it('names the partial Runs a person starts again, as they left no open ChangeRequest', async () => {
    const ran = await run({
      input: { visionId },
      hostSteps: { ...twoMissions, ...thenRead() },
      recordedEvents: [
        hostPartial('land-1', 'm-1', { changeRequestId: 'cr-1' }),
        hostPartial('errand-1', 'm-2'),
        hostPartial('errand-2', 'm-2')
      ]
    })

    expect(prompts(ran)[0]).toContain('No open ChangeRequest is left by errand-1, errand-2')
    expect(prompts(ran)[0]).toContain('start that work again yourself')
  })

  it('asks about no Run that failed on no host cause it knows, nor one of a Mission it does not drive', async () => {
    const ran = await run({
      input: { visionId },
      hostSteps: { ...twoMissions, ...thenRead() },
      recordedEvents: [
        hostFailed('build-1', 'm-1'),
        hostFailed('build-2', 'm-2', { hostCause: 'unknown' }),
        hostFailed('build-4', 'm-9')
      ]
    })

    expect(ran.openedQuestions).toEqual([])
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
    expect(factsOf(ran.journal.activities, 'mission_activated')).toEqual([
      { kind: 'mission_activated', missionId: 'm-1', runId: planRunId }
    ])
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

    const failedActions = workActionsOf(ran.journal.activities).filter(({ entry }) => entry.kind === 'plan_failed')

    const published = [
      ...ran.openedQuestions.map(question => question.request.prompt),
      ...failedActions.map(({ entry }) => JSON.stringify(entry))
    ]

    expect(published).toEqual([
      expect.stringContaining(`its Plan Run ${planRunId} failed (clone)`),
      expect.stringContaining('"code":"clone"')
    ])
    expect(failedActions.map(({ entry }) => entry.fact)).toEqual([
      {
        kind: 'plan_failed',
        missionId: 'm-1',
        failure: { kind: 'run-ended', runId: planRunId, status: 'failed', code: 'clone' }
      }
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
    expect(factsOf(ran.journal.activities, 'not_asked')).toEqual([
      expect.objectContaining({ kind: 'plan_not_asked', missionId: 'm-1', detail: expect.any(String) })
    ])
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

  const openConcern = 'api bundles two domains'

  /** A PM whose Plan Run fails with `code`, its lead then answering Plan again. */
  const replannedAfter = (code: string, hostSteps: NonNullable<Parameters<typeof testLoop>[1]['hostSteps']> = {}) => {
    const question = `plan_again:m-1:${planRunId}`

    return run({
      input: { visionId },
      attended: true,
      hostSteps: {
        ...listed(),
        ...onAcceptance,
        'proposal:m-1#1': revision,
        ...withGate(planRunId, null),
        [`replan:test-question/${question}`]: read('m-1'),
        'proposal:m-1#2': revision,
        ...endingAt(5),
        ...hostSteps
      },
      answers: { [question]: 'Plan again' },
      childSettlements: {
        'plan:m-1#1': { status: 'failed', failure: { summary: `${code}: Still raised: ${openConcern}`, code } }
      },
      recordedEvents: [acceptance]
    })
  }

  const planInputs = (ran: Awaited<ReturnType<typeof run>>) =>
    ran.startedRuns.map(
      ({ request }) =>
        Schema.decodeUnknownSync(Schema.Struct({ input: Schema.Record(Schema.String, Schema.Json) }))(request).input
    )

  /** How a Plan Run failed; `open` is how many concerns its kept plan leaves, none when it kept no plan. */
  type FailedPlan = { readonly code: string; readonly open?: number }

  const runnerStopped: FailedPlan = { code: 'RunnerStopped' }

  const notConverging = (open?: number): FailedPlan => ({
    code: 'ReviewNotConverging',
    ...(open === undefined ? undefined : { open })
  })

  const keptPlanWith = (open: number) => ({
    artifact: {
      artifactId: 'kept',
      title: 'In plan review: Carts',
      text: openConcern,
      data: {
        missionId: 'm-1',
        asked: 'A buyer can save a cart.',
        plan: {
          title: 'Carts',
          spec: 'Buyers save a cart.',
          tickets: [
            {
              key: 'api',
              title: 'Save carts',
              body: 'Store them.',
              promise: 'A cart is kept',
              outOfScope: [],
              acceptanceCriteria: ['A saved cart is there on the next visit'],
              blockedBy: []
            }
          ],
          uiWork: { level: 'none', reason: 'Only the API changes' },
          outOfScope: [],
          afterMerge: []
        },
        concerns: Array.from({ length: open }, (_, index) => ({
          id: `c${index + 1}`,
          ticket: 'api',
          concern: openConcern
        }))
      }
    }
  })

  const keptPlan = keptPlanWith(1)

  const keptPlanStep = (runId: string) => `keptPlanRead[${runId}]/kept-plan`

  const reasonsGiven = (ran: Awaited<ReturnType<typeof run>>) =>
    ran.openedQuestions.map(question => question.request.pm?.reason)

  const goesOn = 'A new Plan Run goes on from the last plan kept and any concerns still open on it.'

  const startsOver = 'A new Plan Run starts over from the accepted Proposal.'

  /** A PM whose nth Plan Run, `plan-run-n`, fails as the nth of `failures` says; one more runs on until the PM ends. */
  const failingPlans = (
    failures: readonly FailedPlan[],
    script: Partial<Parameters<typeof testLoop>[1]> = {},
    endsAt = failures.length + 2
  ) => {
    const runs = [...failures, undefined].map((failed, index) => ({
      failed,
      n: index + 1,
      runId: `plan-run-${index + 1}`
    }))

    return run({
      input: { visionId },
      attended: true,
      recordedEvents: [acceptance],
      ...script,
      hostSteps: {
        ...listed(),
        ...onAcceptance,
        ...Object.assign(
          {},
          ...runs.map(({ failed, n, runId }) => ({
            [`proposal:m-1#${n}`]: revision,
            [`plan:m-1#${n}`]: { runId, status: 'running' },
            ...withGate(runId, null),
            ...(failed?.open === undefined ? undefined : { [keptPlanStep(runId)]: keptPlanWith(failed.open) })
          }))
        ),
        ...endingAt(endsAt),
        ...script.hostSteps
      },
      childSettlements: Object.fromEntries(
        failures.map(({ code }, index) => [
          `plan:m-1#${index + 1}`,
          { status: 'failed' as const, failure: { summary: `${code}: Still raised: ${openConcern}`, code } }
        ])
      )
    })
  }

  const prompted = (ran: Awaited<ReturnType<typeof run>>) => ran.openedQuestions.map(({ request }) => request.prompt)

  const plannedFrom = (ran: Awaited<ReturnType<typeof run>>) => planInputs(ran).map(input => input.fromPlanRunId)

  it('plans again from the last revised plan, without a Question, when plan review did not converge', async () => {
    const ran = await failingPlans([notConverging(3)])
    const [first, again] = planInputs(ran)

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(asks(ran)).toEqual([])
    expect(planInputs(ran)).toHaveLength(2)
    expect(first).not.toHaveProperty('fromPlanRunId')
    expect(again).toEqual({ ...first, fromPlanRunId: 'plan-run-1' })
  })

  it('plans again from the plan a Plan Run kept before its Runner stopped, without a Question', async () => {
    const ran = await failingPlans([{ ...runnerStopped, open: 1 }])

    expect(asks(ran)).toEqual([])
    expect(plannedFrom(ran)).toEqual([undefined, 'plan-run-1'])
    expect(plannedAgain(ran).map(({ fact }) => fact)).toEqual([
      expect.objectContaining({ kind: 'planned_again', goesOn: true })
    ])
  })

  it('goes on planning again while each revision leaves fewer concerns open', async () => {
    const ran = await failingPlans([notConverging(3), notConverging(2), notConverging(1)])

    expect(asks(ran)).toEqual([])
    expect(plannedFrom(ran)).toEqual([undefined, 'plan-run-1', 'plan-run-2', 'plan-run-3'])
  })

  it.each([
    ['as many concerns', 2, 2],
    ['more concerns', 2, 3],
    ['no plan the PM can read, twice', undefined, undefined]
  ])('asks the lead, with the cause in words, when a second plan review leaves %s', async (_, before, now) => {
    const ran = await failingPlans([notConverging(before), notConverging(now)])

    expect(planInputs(ran)).toHaveLength(2)
    expect(asks(ran)).toEqual([askedToPlanAgain('I will plan it')])
    expect(prompted(ran)).toEqual([
      'Planning Mission m-1 failed again: its Plan Run plan-run-2 failed: its plan review did not converge, so the reviewer still held concerns about the last revised plan, and nothing shows it came closer than the Plan before it that failed so. It stays planned. Plan it again, or will you plan it?'
    ])

    expect(ran.openedQuestions[0]?.request.pm?.reason).toBe(
      `Plan review did not converge again, and no plan the PM could read left fewer concerns open, so a new Plan Run would likely end the same. ${now === undefined ? startsOver : goesOn}`
    )

    const shown = JSON.stringify([
      ran.openedQuestions.map(question => question.request),
      workActionsOf(ran.journal.activities)
    ])

    expect(shown).not.toContain(openConcern)
    expect(shown).not.toContain('Still raised')
  })

  it('asks the lead, with the cause in words, when the Runner of a second Plan Run stops', async () => {
    const ran = await failingPlans([runnerStopped, runnerStopped])

    expect(planInputs(ran)).toHaveLength(2)
    expect(asks(ran)).toEqual([askedToPlanAgain('Plan again')])
    expect(ran.openedQuestions[0]?.request.pm?.reason).toContain('check the Runners first')
    expect(prompted(ran)).toEqual([
      expect.stringContaining('failed again: its Plan Run plan-run-2 failed: its Runner stopped responding')
    ])
  })

  it('goes on from the last revised plan the lead has it plan again from, and asks again when that comes no closer', async () => {
    const ran = await failingPlans(
      [notConverging(2), notConverging(2), notConverging(2)],
      {
        answers: { 'plan_again:m-1:plan-run-2': 'Plan again' },
        hostSteps: { 'replan:test-question/plan_again:m-1:plan-run-2': read('m-1') }
      },
      6
    )

    expect(plannedFrom(ran)).toEqual([undefined, 'plan-run-1', 'plan-run-2'])
    expect(ran.openedQuestions.map(({ step }) => step)).toEqual([
      'plan_again:m-1:plan-run-2',
      'plan_again:m-1:plan-run-3'
    ])
  })

  it('goes on from the revised plan a stopped Plan Run was itself going on from', async () => {
    const question = 'plan_again:m-1:plan-run-1'

    const ran = await run({
      input: { visionId },
      attended: true,
      hostSteps: {
        missions: { missions: [plannedFromProposal({ planRunId: 'plan-run-1' })], cursor: 0 },
        'plan_run:plan-run-1': {
          ...planResult('failed'),
          failure: { code: 'RunnerStopped' }
        },
        [keptPlanStep('plan-run-1')]: {},
        [`${keptPlanStep('plan-run-1')}-run`]: { ...planResult('failed'), input: { fromPlanRunId: 'plan-run-0' } },
        [keptPlanStep('plan-run-0')]: keptPlan,
        ...withGate('plan-run-1'),
        [`replan:test-question/${question}`]: read('m-1'),
        'proposal:m-1#2': revision,
        ...endingAt(3)
      },
      answers: { [question]: 'Plan again' }
    })

    expect(plannedFrom(ran)).toEqual(['plan-run-0'])
    expect(plannedAgain(ran).map(({ reason }) => reason)).toEqual([expect.not.stringContaining('goes on from')])
  })

  it.each(['PlanInputRefused', 'InputInvalid'])(
    'asks the lead at once when Plan refuses its Input with %s',
    async code => {
      const ran = await failingPlans([{ code }])

      expect(planInputs(ran)).toHaveLength(1)
      expect(asks(ran)).toEqual([askedToPlanAgain('I will plan it')])
      expect(ran.openedQuestions[0]?.request.pm?.reason).toContain('would refuse it again')
      expect(prompted(ran)).toEqual([expect.stringContaining('Plan refused the Input it was given')])
    }
  )

  it('asks the lead about a canceled Plan Run, whatever its failure code', async () => {
    const ran = await run({
      input: { visionId },
      attended: true,
      hostSteps: {
        ...listed(plannedFromProposal({ planRunId: 'plan-run-1' })),
        'plan_run:plan-run-1': { ...planResult('canceled'), failure: { code: 'RunnerStopped' } },
        ...withGate('plan-run-1'),
        ...endingAt(1)
      }
    })

    expect(starts(ran)).toEqual([])
    expect(asks(ran)).toEqual([askedToPlanAgain('Plan again')])
  })

  const plannedAgain = (ran: Awaited<ReturnType<typeof run>>) =>
    workActionsOf(ran.journal.activities)
      .map(({ entry }) => entry)
      .filter(({ kind }) => kind === 'planned_again')

  it('records each new Plan in its actions with the failure it answers, and starts none twice on replay', async () => {
    const ran = await failingPlans([notConverging(1), runnerStopped])

    const about = {
      v: 1 as const,
      at: expect.any(String),
      kind: 'planned_again',
      subject: { type: 'mission' as const, id: 'm-1' }
    }

    expect(plannedAgain(ran)).toMatchObject([
      {
        ...about,
        fact: {
          kind: 'planned_again',
          missionId: 'm-1',
          startedRunId: 'plan-run-2',
          goesOn: true,
          failure: { kind: 'run-ended', runId: 'plan-run-1', status: 'failed', code: 'ReviewNotConverging' }
        }
      },
      {
        ...about,
        fact: {
          kind: 'planned_again',
          missionId: 'm-1',
          startedRunId: 'plan-run-3',
          failure: { kind: 'run-ended', runId: 'plan-run-2', status: 'failed', code: 'RunnerStopped' }
        }
      }
    ])

    const replayed = await failingPlans([notConverging(1), runnerStopped], { journal: ran.journal })

    expect(replayed.activities).toEqual([])
    expect(replayed.result).toEqual(ran.result)
  })

  it('records the Plan the lead had it start again too', async () => {
    const ran = await replannedAfter('NeedsDecision')

    expect(plannedAgain(ran)).toMatchObject([
      {
        fact: {
          kind: 'planned_again',
          missionId: 'm-1',
          failure: { kind: 'run-ended', runId: planRunId, status: 'failed', code: 'NeedsDecision' }
        }
      }
    ])
  })

  it('keeps the Question an earlier Loop version asked about a failed Plan, and starts none beside it', async () => {
    const ran = await failingPlans([runnerStopped], {
      hostSteps: { 'plan_standing:m-1:plan-run-1': { needed: false, why: 'before_version' } }
    })

    expect(planInputs(ran)).toHaveLength(1)
    expect(asks(ran)).toEqual([askedToPlanAgain('Plan again')])
  })

  it('ends every sequence of failing Plans in a Question', async () => {
    const outcomes = [
      runnerStopped,
      notConverging(),
      notConverging(1),
      notConverging(2),
      { code: 'PlanInputRefused' },
      { code: 'unknown' }
    ]

    const longest = 7
    let unasked: (readonly FailedPlan[])[] = [[]]

    for (let length = 1; unasked.length > 0; length++) {
      expect(length).toBeLessThanOrEqual(longest)

      const longer = unasked.flatMap(failures => outcomes.map(failed => [...failures, failed]))
      const asked = await Promise.all(longer.map(async failures => asks(await failingPlans(failures)).length))

      unasked = longer.filter((_, index) => asked[index] === 0)
    }
  }, 30_000)

  it('plans again from the last revision and its open concerns after a Plan Run failed in its recheck', async () => {
    const drafted = {
      title: 'Carts',
      spec: 'Buyers save a cart in their browser.',
      tickets: [
        {
          key: 'api',
          title: 'Save carts',
          body: 'Store them.',
          promise: 'A cart is kept',
          outOfScope: ['Sharing carts'],
          acceptanceCriteria: ['A saved cart is there on the next visit'],
          blockedBy: []
        }
      ],
      uiWork: { level: 'none', reason: 'Only the API changes' },
      outOfScope: ['wishlists'],
      afterMerge: []
    }

    const revised = { ...drafted, spec: 'Buyers save a cart to their account.' }
    const kept = new Map<string, (typeof ArtifactRequest.Type)[]>()

    const planRun = (runId: string, input: Schema.Json, outputs: Parameters<typeof testLoop>[1]['outputs'] = {}) =>
      Effect.runPromise(
        testLoop(plan, {
          context: { task: undefined },
          input,
          fullAuto: true,
          outputs,
          activities: {
            artifact: {
              run: request =>
                Effect.sync(() => {
                  kept.set(runId, [...(kept.get(runId) ?? []), request])

                  return { artifactId: `${runId}:${request.kind}` }
                })
            }
          }
        })
      )

    using _ = spyOn(RunArtifactStep, 'double').mockImplementation(() => ({ runId, kind }) => {
      const newest = kept.get(runId)?.findLast(artifact => artifact.kind === kind)

      const read: RunArtifactRead =
        newest === undefined
          ? {}
          : {
              artifact: {
                artifactId: `${runId}:${kind}`,
                title: newest.title,
                text: newest.text,
                ...(newest.data === undefined ? undefined : { data: newest.data })
              }
            }

      return Effect.succeed(read)
    })

    const input = {
      mode: 'file',
      missionId: 'm-1',
      goal: revision.mission.promise,
      scope: revision.mission.scope,
      teamId: revision.mission.teamId
    }

    const failed = await planRun(planRunId, input, {
      plan: drafted,
      'plan-review': { concerns: [{ ticket: 'api', concern: openConcern }] },
      'reviewRevised[1]/plan-review:revise': { ...revised, declined: [] },
      'reviewRevised[1]/plan-review:recheck': scriptedFailure('git could not read the repository')
    })

    expect(Exit.isFailure(failed.result)).toBe(true)
    expect(failed.agentLaunches.at(-1)?.step).toBe('reviewRevised[1]/plan-review:recheck')

    const [first, again] = planInputs(await replannedAfter('StepFailed'))

    expect(first).toEqual(input)

    const next = await planRun('plan-run-2', again ?? {})
    const [resumed] = next.agentLaunches

    expect(resumed?.step).not.toBe('plan')
    expect(resumed?.prompt).toContain(revised.spec)
    expect(resumed?.prompt).toContain(openConcern)
  })

  it.each(['StepFailed', 'unknown'])(
    'goes on from the plan a Plan Run kept before it failed with %s, and says so',
    async code => {
      const ran = await replannedAfter(code, { [keptPlanStep(planRunId)]: keptPlan })
      const [first, again] = planInputs(ran)

      expect(again).toEqual({ ...first, fromPlanRunId: planRunId })
      expect(reasonsGiven(ran)).toEqual([expect.stringContaining(goesOn)])
    }
  )

  it('goes on from the plan a failed Plan Run had taken over when it failed before it kept one', async () => {
    const secondRunId = `test-started/plan/key:${encodeURIComponent(`plan:m-1:test-question/plan_again:m-1:${planRunId}`)}`

    const [first, second] = [planRunId, secondRunId].map(runId => `plan_again:m-1:${runId}`)
    const failed = { status: 'failed' as const, failure: { summary: 'git failed', code: 'StepFailed' } }

    const ran = await run({
      input: { visionId },
      attended: true,
      hostSteps: {
        ...listed(),
        ...onAcceptance,
        'proposal:m-1#1': revision,
        'proposal:m-1#2': revision,
        'proposal:m-1#3': revision,
        ...withGate(planRunId, null),
        ...withGate(secondRunId, null),
        [`replan:test-question/${first}`]: read('m-1'),
        [`replan:test-question/${second}`]: read('m-1'),
        [keptPlanStep(planRunId)]: keptPlan,
        [`keptPlanRead[${planRunId}]#2/kept-plan`]: keptPlan,
        [keptPlanStep(secondRunId)]: {},
        [`keptPlanRead[${secondRunId}]/kept-plan-run`]: {
          runId: secondRunId,
          loop: 'plan',
          status: 'failed',
          input: { fromPlanRunId: planRunId }
        },
        ...endingAt(8)
      },
      answers: { [first ?? '']: 'Plan again', [second ?? '']: 'Plan again' },
      childSettlements: { 'plan:m-1#1': failed, 'plan:m-1#2': failed },
      recordedEvents: [acceptance]
    })

    expect(planInputs(ran).map(input => input.fromPlanRunId)).toEqual([undefined, planRunId, planRunId])
    expect(reasonsGiven(ran)).toEqual([expect.stringContaining(goesOn), expect.stringContaining(goesOn)])
  })

  it('hands on a Plan Run whose kept plan it may not read, and says that it cannot tell', async () => {
    const ran = await replannedAfter('StepFailed', {
      [keptPlanStep(planRunId)]: scriptedFailure(`Run ${planRunId} not found`, 'not_found')
    })

    expect(planInputs(ran)[1]).toMatchObject({ fromPlanRunId: planRunId })
    expect(reasonsGiven(ran)).toEqual([
      expect.stringMatching(/goes on from the last plan kept.*or starts over.*may not read which/)
    ])
  })

  it.each(['PlanInputRefused', 'NeedsDecision', 'unknown'])(
    'plans again from the accepted Proposal alone after a Plan Run failed with %s before it kept a plan, and says so',
    async code => {
      const ran = await replannedAfter(code)
      const [first, again] = planInputs(ran)

      expect(first).toMatchObject({ mode: 'file', goal: 'A buyer can save a cart.' })
      expect(again).toEqual(first)
      expect(reasonsGiven(ran)).toEqual([expect.stringContaining(startsOver)])
    }
  )

  it("plans again without a Question when the Plan Run's Runner stopped", async () => {
    const ran = await run({
      input: { visionId },
      attended: true,
      hostSteps: {
        ...listed(),
        ...onAcceptance,
        'proposal:m-1#1': revision,
        ...withGate(planRunId, null),
        'proposal:m-1#2': revision,
        ...endingAt(3)
      },
      childSettlements: {
        'plan:m-1#1': { status: 'failed', failure: { summary: 'Its Runner stopped', code: 'RunnerStopped' } }
      },
      recordedEvents: [acceptance]
    })

    const fromProposal = {
      mode: 'file',
      missionId: 'm-1',
      goal: 'A buyer can save a cart.',
      scope: { in: ['saved carts'], out: ['wishlists'] },
      teamId: 'team-1'
    }

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect({ questions: asks(ran), planned: planInputs(ran) }).toEqual({
      questions: [],
      planned: [fromProposal, fromProposal]
    })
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

  describe.each([
    ['RunnerStopped', 'at start', []],
    ['ReviewNotConverging', 'at start', []],
    ['RunnerStopped', 'while it follows it', [planSettles('failed')]],
    ['ReviewNotConverging', 'while it follows it', [planSettles('failed')]]
  ])("an earlier PM's Plan Run that failed with %s %s", (code, _, settlements) => {
    const failedPlan = { ...planResult('failed'), failure: { code } }
    const question = 'plan_again:m-1:plan-run-1'

    /** A PM turned on again, which cannot tell what the lead told the earlier one. */
    const turnedOnAgain = (script: Partial<Parameters<typeof testLoop>[1]> = {}, endsAt = 3) =>
      run({
        input: { visionId },
        attended: true,
        recordedEvents: settlements,
        ...script,
        hostSteps: {
          missions: { missions: [plannedFromProposal({ planRunId: 'plan-run-1' })], cursor: 0 },
          'plan_run:plan-run-1': settlements.length === 0 ? failedPlan : planResult('running'),
          ...Object.fromEntries(settlements.map(settled => [`plan_result:plan-run-1:${settled.sequence}`, failedPlan])),
          ...withGate('plan-run-1', null),
          [keptPlanStep('plan-run-1')]: keptPlanWith(2),
          ...endingAt(endsAt),
          ...script.hostSteps
        }
      })

    it.each([undefined, 'I will plan it'])(
      'is asked about and not planned again when the lead answers %s',
      async answer => {
        const ran = await turnedOnAgain(answer === undefined ? {} : { answers: { [question]: answer } })

        expect(Exit.isSuccess(ran.result)).toBe(true)
        expect(starts(ran)).toEqual([])
        expect(asks(ran)).toEqual([askedToPlanAgain('Plan again')])
        expect(prompted(ran)).toEqual([expect.stringContaining('An earlier PM started that Plan Run')])
        expect(reasonsGiven(ran)).toEqual([expect.stringContaining(goesOn)])
      }
    )

    it('counts, so the Plan the lead then has it start is asked about when it fails so and comes no closer', async () => {
      const ran = await turnedOnAgain(
        {
          answers: { [question]: 'Plan again' },
          hostSteps: {
            [`replan:test-question/${question}`]: read('m-1'),
            'proposal:m-1#2': revision,
            'plan:m-1#2': { runId: 'plan-run-2', status: 'running' },
            ...withGate('plan-run-2', null),
            [keptPlanStep('plan-run-2')]: keptPlanWith(2)
          },
          childSettlements: { 'plan:m-1#2': { status: 'failed', failure: { summary: code, code } } }
        },
        settlements.length + 3
      )

      expect(starts(ran)).toHaveLength(1)
      expect(ran.openedQuestions.map(({ step }) => step)).toEqual([question, 'plan_again:m-1:plan-run-2'])
      expect(prompted(ran)[1]).toContain('failed again')
      expect(prompted(ran)[1]).not.toContain('An earlier PM')
    })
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
        'answer:question-1': {
          decision: {
            _tag: 'Answer',
            value: 'Taken over',
            reason: 'The person steered it',
            kind: 'routine',
            precedent: { mission: { missionId: 'mission-1', part: 'promise' } }
          }
        }
      }
    })

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(workLaunchesOf(ran.agentLaunches).map(launch => launch.step)).toEqual(['steered:1', 'answer:question-1'])
    expect(workLaunchesOf(ran.agentLaunches)[1]?.prompt).toContain('Take both Builds over.')
    expect(ran.steps.filter(step => step.kind === 'pm_answer').map(step => step.name)).toEqual(['decide:question-1'])
    expect(actionKinds(ran.journal.activities)).toContain('steered vision-1')
  })

  it('wakes on a Mission PM hand-on, reads Vision Decisions and prior reason, and hands a direction question on to a person with both reasons', async () => {
    const missionReason = 'This changes the long-term product direction beyond the Mission.'
    const visionReason = 'Direction decisions always go to a person.'

    const handedOnEvent = event('run.question_asked', {
      runId: 'work-run-1',
      loop: 'build',
      questionId: 'q-direction-1',
      name: 'ask/direction',
      humanOnly: false,
      missionId: 'active-1',
      visionId,
      handedOnTo: 'vision'
    })

    const ran = await run({
      input: { visionId },
      hostSteps: {
        ...listed(mission('active-1', 'active', { visionId })),
        [`grounds:q-direction-1:${handedOnEvent.sequence}`]: {
          question: {
            id: 'q-direction-1',
            prompt: 'Should we pivot the product from teams to solo builders?',
            options: ['Pivot', 'Stay the course'],
            recommended: 'Stay the course',
            recommendationReason: 'Current Promise targets teams.'
          },
          run: { id: 'work-run-1', loop: 'build', steps: [] },
          mission: { id: 'active-1', name: 'Builds that finish', promise: 'Help teams ship safely.' },
          vision: { id: visionId, name: 'Calm delivery', description: 'Reliable software delivery for teams.' },
          visionDecisions: [
            {
              id: 'vd-1',
              title: 'Focus on teams',
              decision: 'Serve engineering teams first.',
              kind: 'direction'
            }
          ],
          handedOn: [
            {
              level: 'mission',
              kind: 'direction',
              recommendation: 'Stay the course',
              reason: missionReason
            }
          ]
        }
      },
      recordedEvents: [handedOnEvent, visionStatus('active', 'canceled')],
      outputs: {
        [`answer:q-direction-1:${handedOnEvent.sequence}`]: {
          decision: {
            _tag: 'HandOn',
            kind: 'direction',
            recommendation: 'Stay the course',
            reason: visionReason
          }
        }
      }
    })

    expect(Exit.isSuccess(ran.result)).toBe(true)

    const [launch] = workLaunchesOf(ran.agentLaunches)

    expect(launch?.prompt).toContain('## Vision')
    expect(launch?.prompt).toContain('Calm delivery')
    expect(launch?.prompt).toContain('## Vision Decisions')
    expect(launch?.prompt).toContain('vd-1')
    expect(launch?.prompt).toContain('## Handed On')
    expect(launch?.prompt).toContain(missionReason)
    expect(launch?.prompt).toContain('Stay the course')

    const handOnSteps = ran.steps.filter(step => step.kind === 'hand_on')

    expect(handOnSteps.map(step => step.name)).toEqual([`decide:q-direction-1:${handedOnEvent.sequence}`])

    const handedActions = workActionsOf(ran.journal.activities).filter(({ entry }) => entry.kind === 'handed_on')

    expect(handedActions).toHaveLength(1)
    expect(handedActions[0]?.entry.reason).toBe(visionReason)
    expect(handedActions[0]?.entry.fact).toMatchObject({
      kind: 'handed_on',
      to: 'person',
      questionId: 'q-direction-1',
      decision: 'direction',
      recommendation: 'Stay the course'
    })
  })
})
