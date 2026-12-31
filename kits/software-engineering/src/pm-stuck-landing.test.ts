import { describe, expect, it } from 'bun:test'
import {
  type DiagnosisGrounds,
  type LandingGrounds,
  type RecordedEvent,
  scriptedFailure,
  testLoop
} from '@kitman-sh/sdk/loop'
import { PmFact, type PmRunEnding } from '@kitman/core'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import pmMission from './pm-mission'
import { LandingDecision } from './pm-stuck-landing'
import { workActionsOf, workLaunchesOf } from './pm-update.test-support'

const missionId = 'mission-1'

let sequence = 0

const event = (type: string, data: RecordedEvent['data']): RecordedEvent => {
  sequence += 1

  return {
    sequence,
    id: `${type}:${sequence}`,
    type,
    occurredAt: '2026-12-24T16:39:00.000Z',
    correlation: { missionId },
    data: { missionId, ...data }
  }
}

const timedOut = 'Step "ci-fix" ran past its 45 minutes budget and pushed nothing'

/** The PM's own Conductor ended partial, which it once asked a person about. */
const partial = (data: RecordedEvent['data'] = {}) =>
  event('run.partial', {
    runId: 'conductor-1',
    loop: 'conductor',
    purpose: 'pm:conductor',
    taskId: 'task-1',
    attempt: 1,
    changeRequestId: 'cr-1',
    reason: timedOut,
    ...data
  })

const failed = (data: RecordedEvent['data'] = {}) =>
  event('run.failed', {
    runId: 'conductor-1',
    loop: 'conductor',
    purpose: 'pm:conductor',
    taskId: 'task-1',
    attempt: 1,
    changeRequestId: 'cr-1',
    step: 'ci-fix',
    stepKind: 'agent',
    errorClass: 'OutputInvalid',
    ...data
  })

const completed = () => event('mission.completed', {})

const taskMoved = (taskId: string, stateCategory: string) => event('task.state_changed', { taskId, stateCategory })

const landing = 'landing:partial:conductor-1:1'

const decided = (cause: LandingDecision['cause'], move: LandingDecision['move']) =>
  Schema.encodeSync(Schema.toCodecJson(LandingDecision))({ cause, move })

const ranOut = { kind: 'time_budget', words: 'The fix Step ran out of its 45 minutes' } as const

const unknownKey = { kind: 'runner_kitman', words: '"previews" is not a key the Runner\'s Kitman knows' } as const

const again = decided(ranOut, { _tag: 'Again', steer: 'Push after each fixed job.' })

/** The next move is a merge the PM may not make. */
const askToMerge = {
  _tag: 'Ask',
  because: 'cannot_be_undone',
  decision: 'Merge ChangeRequest 123 into master',
  agreed: { _tag: 'Merge' },
  recommendation: 'agree',
  reason: 'Every check passed'
} as const

const settled = (step: string, answer?: string) =>
  event('question.settled', {
    questionId: `test-question/${step}`,
    runId: 'pm-run',
    name: step,
    ...(answer === undefined
      ? { status: 'no_longer_needed', closedBecause: 'withdrawn' }
      : { status: 'answered', answer, by: 'person' })
  })

const waitForRunner = decided(unknownKey, { _tag: 'Wait', on: 'runner_update' })

const head = 'a'.repeat(40)

const online = (oldest: string, newest = oldest) => ({ oldest, newest })

const facts = (fields: Partial<LandingGrounds> = {}): LandingGrounds => ({
  readAt: '2026-12-24T16:40:00.000Z',
  head,
  baseHead: 'b'.repeat(40),
  behind: false,
  runnerVersions: { oldest: '0.186.0', newest: '0.186.0' },
  ...fields
})

const grounds = (
  task: Partial<DiagnosisGrounds['task']> = {},
  rest: Partial<Omit<DiagnosisGrounds, 'task'>> = {}
): DiagnosisGrounds => ({
  task: {
    id: 'task-1',
    key: 'KIT-951',
    title: 'Export the report',
    acceptanceCriteria: ['Exports a CSV'],
    labels: [],
    requestedByPerson: false,
    closed: false,
    parked: false,
    ...task
  },
  mission: { id: missionId, name: 'Launch', outOfScope: [] },
  runs: [],
  ...rest
})

type Script = Omit<Parameters<typeof testLoop>[1], 'input'>

const run = async (script: Script) => {
  const ran = await Effect.runPromise(testLoop(pmMission, { input: { missionId }, ...script }))

  expect(ran.result).toEqual(Exit.succeed({ missionId, status: 'completed', reason: 'Its Mission completed' }))

  return ran
}

type Ran = Awaited<ReturnType<typeof run>>

const endedText = (ended: PmRunEnding) =>
  ended.kind === 'partial'
    ? ended.summary
    : `${ended.errorClass}${ended.step === undefined ? '' : ` in ${ended.step}`}${ended.summary === undefined ? '' : ` ${ended.summary}`}`

const decodeFact = Schema.decodeUnknownOption(PmFact)

const factText = (parsed: PmFact | undefined): string => {
  if (parsed === undefined) return ''

  const parts: (string | undefined)[] = []

  if ('detail' in parsed) parts.push(parsed.detail)

  if ('cause' in parsed) {
    if ('detail' in parsed.cause) parts.push(parsed.cause.detail)

    if ('byRunId' in parsed.cause) parts.push(parsed.cause.byRunId)
  }

  if ('ended' in parsed && parsed.ended !== undefined) parts.push(endedText(parsed.ended))

  return parts.filter(part => part !== undefined).join(' ')
}

const actions = (ran: Ran) =>
  workActionsOf(ran.journal.activities).flatMap(({ entry }) =>
    entry.kind.includes('.')
      ? []
      : [
          {
            kind: entry.kind,
            fact: entry.fact,
            reason:
              entry.reason !== undefined && entry.reason !== ''
                ? entry.reason
                : factText(Option.getOrUndefined(decodeFact(entry.fact)))
          }
        ]
  )

const kinds = (ran: Ran) => actions(ran).map(({ kind }) => kind)

const requestsOf = (ran: Ran, kind: string) =>
  ran.hostRequests.filter(request => request.kind === kind).map(({ request }) => request)

const StartedUnder = Schema.Struct({ idempotencyKey: Schema.String })

const conductors = (ran: Ran) => requestsOf(ran, 'start_run')

/** What the PM does on one stopped landing once it read why. */
const onStop = (decision: LandingDecision['cause'], move: LandingDecision['move'], script: Script = {}) =>
  run({
    recordedEvents: [partial(), completed()],
    ...script,
    outputs: { ...script.outputs, [`landing_move:${landing}`]: decided(decision, move) },
    hostSteps: { [`landing_grounds:${landing}`]: facts(), ...script.hostSteps }
  })

describe('pm-mission and a stopped landing', () => {
  describe('replays each cause it once asked a person about, asking nobody', () => {
    it('tries again, steered, after the fix Step ran out of its time', async () => {
      const ran = await onStop(ranOut, { _tag: 'Again', steer: 'Push after each fixed job.' })

      expect(ran.openedDecisions).toEqual([])
      expect(conductors(ran)).toEqual([
        expect.objectContaining({
          loop: 'conductor',
          input: { changeRequestId: 'cr-1', taskId: 'task-1' },
          purpose: 'pm:conductor',
          steer: 'Push after each fixed job.'
        })
      ])
      expect(kinds(ran)).toEqual(['conductor_started'])
      expect(actions(ran)[0]?.reason).toContain(timedOut)
      expect(actions(ran)[0]?.fact).toMatchObject({ kind: 'run_started', loop: 'conductor' })
    })

    it("waits for the Runner's update after a config key it does not know", async () => {
      const ran = await onStop(unknownKey, { _tag: 'Wait', on: 'runner_update' })

      expect(ran.openedDecisions).toEqual([])
      expect(conductors(ran)).toEqual([])
      expect(kinds(ran)).toEqual(['waiting'])
      expect(actions(ran)[0]?.reason).toContain(unknownKey.words)
      expect(actions(ran)[0]?.reason).toContain('0.186.0')
    })

    it('steers the next Conductor to sign off after the DCO check failed', async () => {
      const cause = { kind: 'commit_sign_off', words: 'Commit 5dd1d266 has no Signed-off-by line' } as const
      const ran = await onStop(cause, { _tag: 'Again', steer: 'Only sign off 5dd1d266; change no code.' })

      expect(ran.openedDecisions).toEqual([])
      expect(conductors(ran)).toEqual([expect.objectContaining({ steer: 'Only sign off 5dd1d266; change no code.' })])
      expect(actions(ran)[0]?.fact).toMatchObject({ kind: 'run_started', loop: 'conductor' })
    })

    it('goes on from a fresh merge of the base, or rebuilds once, after a conflict with another change', async () => {
      const cause = { kind: 'merge_conflict', words: 'Master settled the same lease code another way' } as const

      const merged = await onStop(
        cause,
        { _tag: 'FreshMerge', steer: "Take master's lease code." },
        { hostSteps: { [`landing_grounds:${landing}`]: facts({ behind: true }) } }
      )

      expect(merged.openedQuestions).toEqual([])
      expect(conductors(merged)).toEqual([
        expect.objectContaining({
          input: { changeRequestId: 'cr-1', taskId: 'task-1', freshMerge: true },
          steer: "Take master's lease code."
        })
      ])
      expect(actions(merged)[0]?.fact).toMatchObject({ kind: 'run_started', loop: 'conductor' })

      const rebuilt = await onStop(cause, { _tag: 'Rebuild', steer: "Build on master's lease code." })

      expect(rebuilt.openedQuestions).toEqual([])
      expect(conductors(rebuilt)).toEqual([
        expect.objectContaining({ loop: 'build', purpose: 'pm:narrowed', idempotencyKey: 'pm:narrowed:task-1' })
      ])
      expect(kinds(rebuilt)).toEqual(['narrowed'])
      expect(actions(rebuilt)[0]?.reason).toContain(cause.words)
    })

    it.each([
      ['Done', 'task_done'],
      ['canceled', 'task_canceled']
    ])('asks and starts nothing for a Task that is %s', async (_state, why) => {
      const ran = await run({
        recordedEvents: [partial(), failed({ runId: 'conductor-2' }), completed()],
        hostSteps: {
          'standing_partial:conductor-1:1': { needed: false, why },
          'standing:conductor-2:1': { needed: false, why }
        }
      })

      expect(ran.openedDecisions).toEqual([])
      expect(conductors(ran)).toEqual([])
      expect(requestsOf(ran, 'park_task')).toEqual([])
      expect(kinds(ran)).toEqual(['not_needed', 'not_needed'])
    })

    it('asks and starts nothing for a Task closed since Kitman read how its Run stands', async () => {
      const ran = await onStop(
        ranOut,
        { _tag: 'Again' },
        { hostSteps: { [`diagnosis_grounds:${landing}`]: grounds({ closed: true }) } }
      )

      expect(ran.openedDecisions).toEqual([])
      expect(conductors(ran)).toEqual([])
      expect(kinds(ran)).toEqual(['not_needed'])
    })
  })

  it('decides on a failed Conductor of its own as on a partial one', async () => {
    const ran = await run({
      recordedEvents: [failed(), completed()],
      outputs: { 'landing_move:landing:failed:conductor-1:1': again }
    })

    expect(ran.openedDecisions).toEqual([])
    expect(kinds(ran)).toEqual(['conductor_started'])
    expect(actions(ran)[0]?.reason).toContain('OutputInvalid in ci-fix')
  })

  describe('a cause it tried before', () => {
    const second = 'landing:partial:conductor-2:1'
    const stoppedAgain = () => partial({ runId: 'conductor-2', reason: 'The ci-fix Step was stopped after 45 minutes' })

    const stops = (then: { readonly output: Schema.Json; readonly facts?: LandingGrounds }) => ({
      recordedEvents: [partial()],
      hostSteps: {
        [`landing_grounds:${landing}`]: facts(),
        [`landing_grounds:${second}`]: then.facts ?? facts(),
        [`conductor:${second}`]: { runId: 'conductor-2', status: 'completed' },
        'events:2': { events: [stoppedAgain(), completed()], cursor: 10_000 }
      },
      outputs: { [`landing_move:${landing}`]: again, [`landing_move:${second}`]: then.output }
    })

    it('parks the Task, saying what is needed, rather than try it again on the same head and base', async () => {
      const ran = await run(stops({ output: again }))
      const keys = conductors(ran).map(request => Schema.decodeUnknownSync(StartedUnder)(request).idempotencyKey)

      // Kitman returns the settled Conductor it started under the key, and starts none.
      expect(keys).toEqual([expect.stringContaining(head.slice(0, 12)), keys[0]])
      expect(kinds(ran)).toEqual(['conductor_started', 'parked'])
      expect(actions(ran)[1]?.reason).toContain('Needed: ')
      expect(actions(ran)[1]?.reason).toContain(ranOut.words)
      expect(ran.openedDecisions).toEqual([])
    })

    it('takes another move on the same head and base when the PM picks one', async () => {
      const ran = await run(stops({ output: decided(ranOut, { _tag: 'Rebuild', steer: 'Split the fix.' }) }))

      expect(kinds(ran)).toEqual(['conductor_started', 'narrowed'])
    })

    it('tries it again once the head moved', async () => {
      const script = stops({ output: again, facts: facts({ head: 'c'.repeat(40) }) })
      const { [`conductor:${second}`]: _, ...hostSteps } = script.hostSteps
      const ran = await run({ ...script, hostSteps })

      expect(kinds(ran)).toEqual(['conductor_started', 'conductor_started'])
    })

    it('counts the same words as the same cause, whatever kind the PM reads in them', async () => {
      const script = stops({ output: decided({ ...ranOut, kind: 'other' }, { _tag: 'Again' }) })

      const ran = await run({
        ...script,
        hostSteps: {
          ...script.hostSteps,
          'events:2': { events: [partial({ runId: 'conductor-2' }), completed()], cursor: 10_000 }
        }
      })

      const keys = conductors(ran).map(request => Schema.decodeUnknownSync(StartedUnder)(request).idempotencyKey)

      expect(keys).toEqual([expect.stringContaining(ranOut.kind), keys[0]])
      expect(kinds(ran)).toEqual(['conductor_started', 'parked'])
    })

    describe('counts a fresh merge as another move only when it has something to merge in', () => {
      const freshMerge = decided(ranOut, { _tag: 'FreshMerge' })

      it('so one of a branch that is not behind is the same as trying again', async () => {
        const ran = await run(stops({ output: freshMerge }))

        expect(kinds(ran)).toEqual(['conductor_started', 'parked'])
      })

      it('nor when the forge cannot tell', async () => {
        const { behind: _, ...untold } = facts()
        const ran = await run(stops({ output: freshMerge, facts: untold }))

        expect(kinds(ran)).toEqual(['conductor_started', 'parked'])
      })

      it('and merges the base in first when the branch is behind', async () => {
        const script = stops({ output: freshMerge, facts: facts({ behind: true }) })
        const { [`conductor:${second}`]: _, ...hostSteps } = script.hostSteps
        const ran = await run({ ...script, hostSteps })

        expect(kinds(ran)).toEqual(['conductor_started', 'conductor_started'])
        expect(conductors(ran)[1]).toMatchObject({ input: { freshMerge: true } })
        expect(actions(ran)[1]?.fact).toMatchObject({ kind: 'run_started', loop: 'conductor' })
      })
    })

    it('starts its own Conductor for a landing whose head or base it cannot read', async () => {
      const keyOf = async (runId: string) => {
        const ran = await run({
          recordedEvents: [partial({ runId }), completed()],
          outputs: { [`landing_move:landing:partial:${runId}:1`]: again },
          hostSteps: { [`landing_grounds:landing:partial:${runId}:1`]: { readAt: facts().readAt } }
        })

        return Schema.decodeUnknownSync(StartedUnder)(conductors(ran)[0]).idempotencyKey
      }

      expect(await keyOf('conductor-1')).not.toBe(await keyOf('conductor-2'))
    })

    it('tells the PM what it tried, on which head', async () => {
      const ran = await run(stops({ output: again }))
      const prompt = ran.agentLaunches.find(launch => launch.step === `landing_move:${second}`)?.prompt

      expect(prompt).toContain('Again')
      expect(prompt).toContain(head)
    })
  })

  describe('a cause outside its own code', () => {
    const wait = (n: number) => `landing_wait:${landing}:${n}`

    const waiting = (checks: { readonly [step: string]: Schema.Json }): Script => ({
      recordedEvents: [partial()],
      outputs: { [`landing_move:${landing}`]: waitForRunner },
      hostSteps: {
        [`landing_grounds:${landing}`]: facts(),
        'events:2': { events: [], cursor: 5000 },
        'events:3': { events: [], cursor: 5000 },
        'events:4': { events: [completed()], cursor: 10_000 },
        ...checks
      }
    })

    it('is tried again once the Runner was updated, and not before', async () => {
      const script = waiting({ [wait(1)]: facts(), [wait(2)]: facts({ runnerVersions: online('0.187.0') }) })
      const ran = await run(script)
      const steps = ran.steps.map(({ name }) => name)

      expect(ran.openedDecisions).toEqual([])
      expect(conductors(ran)).toHaveLength(1)
      expect(steps.indexOf(`conductor:${landing}:2`)).toBeGreaterThan(steps.indexOf(wait(2)))
      expect(kinds(ran)).toEqual(['waiting', 'conductor_started'])
      expect(actions(ran)[0]?.reason).toContain(unknownKey.words)
      expect(actions(ran)[1]?.fact).toMatchObject({ kind: 'run_started', loop: 'conductor' })

      const replayed = await run({ ...script, journal: ran.journal })

      expect(replayed.activities).toEqual([])
    })

    it('reads Events until the next check, an hour on', async () => {
      const ran = await run(waiting({ [wait(1)]: facts(), [wait(2)]: facts() }))

      expect(requestsOf(ran, 'next_events')[2]).toMatchObject({ until: '2026-12-24T17:40:00.000Z' })
      expect(conductors(ran)).toEqual([])
    })

    it.each([
      ['an older Runner came online', '0.99.0'],
      ['no Runner is online', undefined]
    ])('is not tried again when %s', async (_what, runnerVersion) => {
      const { runnerVersions: _, ...unread } = facts()
      const now = runnerVersion === undefined ? unread : facts({ runnerVersions: online(runnerVersion) })
      const ran = await run(waiting({ [wait(1)]: now, [wait(2)]: now }))

      expect(kinds(ran)).toEqual(['waiting'])
    })

    describe('with Runners on more than one Kitman', () => {
      const mixed = facts({ runnerVersions: online('0.186.0', '0.187.0') })
      const named = decided(unknownKey, { _tag: 'Wait', on: 'runner_update', version: '0.188.0' })

      const waitingOn = (move: Schema.Json, began: LandingGrounds, then: LandingGrounds): Script => ({
        ...waiting({ [`landing_grounds:${landing}`]: began, [wait(1)]: then, [wait(2)]: then }),
        outputs: { [`landing_move:${landing}`]: move }
      })

      it('is not tried again when only the oldest went away or was updated to one that is no newer', async () => {
        const then = facts({ runnerVersions: online('0.187.0') })

        for (const move of [waitForRunner, named])
          expect(kinds(await run(waitingOn(move, mixed, then)))).toEqual(['waiting'])
      })

      it('is not tried again on a release candidate of the version that knows the key', async () => {
        const then = facts({ runnerVersions: online('0.188.0-rc.1') })

        expect(kinds(await run(waitingOn(named, mixed, then)))).toEqual(['waiting'])
      })

      it('is tried again once every one runs a version that knows the key', async () => {
        const then = facts({ runnerVersions: online('0.188.0', '0.189.0') })
        const ran = await run(waitingOn(named, mixed, then))

        expect(kinds(ran)).toEqual(['waiting', 'conductor_started'])
        expect(actions(ran)[0]?.reason).toContain('0.188.0')
      })

      it('is tried at once when they were updated to it before the PM looked', async () => {
        const updated = facts({ runnerVersions: online('0.188.0') })

        expect(kinds(await run(waitingOn(named, updated, updated)))).toEqual(['conductor_started'])
      })
    })

    describe('while no Runner is online as it begins', () => {
      const { runnerVersions: _, ...offline } = facts()

      const begun = (version: string | undefined) => {
        const script = waiting({
          [`landing_grounds:${landing}`]: offline,
          [wait(1)]: facts({ runnerVersions: online('0.188.0') })
        })

        const move = {
          _tag: 'Wait',
          on: 'runner_update',
          ...(version === undefined ? undefined : { version })
        } as const

        return run({ ...script, outputs: { [`landing_move:${landing}`]: decided(unknownKey, move) } })
      }

      it('is tried again once they come back on the version that knows the key', async () => {
        expect(kinds(await begun('0.188.0'))).toEqual(['waiting', 'conductor_started'])
      })

      it('parks the Task when the PM cannot say which version that is', async () => {
        expect(kinds(await begun(undefined))).toEqual(['parked'])
      })
    })

    describe('on its base branch', () => {
      const cause = { kind: 'red_base', words: 'Master fails the quality job' } as const
      const output = { [`landing_move:${landing}`]: decided(cause, { _tag: 'Wait', on: 'base' }) }

      it('merges it in first once it moved', async () => {
        const moved = facts({ baseHead: 'c'.repeat(40), behind: true })
        const ran = await run({ ...waiting({ [wait(1)]: facts(), [wait(2)]: moved }), outputs: output })

        expect(kinds(ran)).toEqual(['waiting', 'conductor_started'])
        expect(conductors(ran)[0]).toMatchObject({ input: { freshMerge: true } })
      })

      it('parks the Task when the PM cannot read its head', async () => {
        const { baseHead: _, ...headless } = facts()
        const ran = await run({ ...waiting({ [`landing_grounds:${landing}`]: headless }), outputs: output })

        expect(kinds(ran)).toEqual(['parked'])
      })

      it('parks the Task when a week did not move it', async () => {
        const later = facts({ readAt: '2026-12-31T16:40:00.000Z' })
        const ran = await run({ ...waiting({ [wait(1)]: later }), outputs: output })

        expect(kinds(ran)).toEqual(['waiting', 'parked'])
        expect(actions(ran)[1]?.reason).toContain('its base branch to move on')
      })
    })

    it('goes on with the later Run when one stopped on the same head while it waited', async () => {
      const second = 'landing:partial:conductor-2:1'
      const superseded = { needed: false, why: 'superseded', byRunId: 'conductor-2' }

      const ran = await run({
        recordedEvents: [partial()],
        outputs: { [`landing_move:${landing}`]: waitForRunner },
        hostSteps: {
          [`landing_grounds:${landing}`]: facts(),
          [`landing_grounds:${second}`]: facts(),
          [`landing_standing:${landing}:1`]: superseded,
          'events:2': { events: [partial({ runId: 'conductor-2' })], cursor: 5000 },
          'events:3': { events: [], cursor: 5000 },
          'events:4': { events: [completed()], cursor: 10_000 },
          [`landing_wait:${second}:1`]: facts({ runnerVersions: online('0.187.0') })
        }
      })

      expect(kinds(ran)).toEqual(['waiting', 'not_needed', 'conductor_started'])
    })

    it('is not tried again when its Task was Done or parked meanwhile', async () => {
      const updated = { [wait(1)]: facts({ runnerVersions: online('0.187.0') }) }

      const done = await run(
        waiting({ ...updated, [`landing_standing:${landing}:1`]: { needed: false, why: 'task_done' } })
      )

      const parked = await run(waiting({ ...updated, [`diagnosis_grounds:${landing}:1`]: grounds({ parked: true }) }))

      for (const ran of [done, parked]) {
        expect(conductors(ran)).toEqual([])
        expect(kinds(ran)).toEqual(['waiting', 'not_needed'])
      }
    })

    it('goes on waiting after the PM moved to a later Loop version', async () => {
      const ran = await run(
        waiting({
          [wait(1)]: facts(),
          [wait(2)]: facts({ runnerVersions: online('0.187.0') }),
          [`landing_standing:${landing}:1`]: { needed: false, why: 'before_version' },
          [`landing_standing:${landing}:2`]: { needed: false, why: 'before_version' }
        })
      )

      expect(kinds(ran)).toEqual(['waiting', 'conductor_started'])
    })

    it('waits rather than tries again when the PM reads that the Runner does not know the config', async () => {
      const ran = await onStop(unknownKey, { _tag: 'Again' })

      expect(kinds(ran)).toEqual(['waiting'])
    })

    it('is tried again once the Task it waits for is Done', async () => {
      const cause = { kind: 'red_base', words: 'Master fails the quality job, which KIT-725 fixes' } as const
      const blocker = { taskId: 'task-2', done: false, closed: false, parked: false }

      const ran = await run({
        recordedEvents: [partial()],
        outputs: { [`landing_move:${landing}`]: decided(cause, { _tag: 'Wait', on: 'task', task: 'KIT-725' }) },
        hostSteps: {
          [`landing_grounds:${landing}`]: facts(),
          [`landing_blocker:${landing}`]: facts({ blocker }),
          'events:2': { events: [taskMoved('task-3', 'completed')], cursor: 5000 },
          'events:3': { events: [taskMoved('task-2', 'completed'), completed()], cursor: 10_000 },
          [wait(1)]: facts({ behind: true, blocker: { ...blocker, done: true, closed: true } })
        }
      })

      expect(kinds(ran)).toEqual(['waiting', 'conductor_started'])
      expect(requestsOf(ran, 'landing_grounds')).toHaveLength(3)
      expect(conductors(ran)[0]).toMatchObject({ input: { freshMerge: true } })
    })

    it.each([
      ['was parked itself', { taskId: 'task-2', done: false, closed: false, parked: true }],
      ['is its own Task', { taskId: 'task-1', done: false, closed: false, parked: false }]
    ])('parks the Task when the one it waits for %s', async (_what, blocker) => {
      const ran = await onStop(
        { kind: 'red_base', words: 'Master fails the quality job' },
        { _tag: 'Wait', on: 'task', task: 'KIT-725' },
        { hostSteps: { [`landing_blocker:${landing}`]: facts({ blocker }) } }
      )

      expect(kinds(ran)).toEqual(['parked'])
    })

    it('parks the Task once the one it waits for can no longer be read', async () => {
      const blocker = { taskId: 'task-2', done: false, closed: false, parked: false }

      const ran = await run({
        ...waiting({ [`landing_blocker:${landing}`]: facts({ blocker }), [wait(1)]: facts() }),
        outputs: {
          [`landing_move:${landing}`]: decided(
            { kind: 'red_base', words: 'Master fails the quality job' },
            { _tag: 'Wait', on: 'task', task: 'KIT-725' }
          )
        }
      })

      expect(kinds(ran)).toEqual(['waiting', 'parked'])
    })

    it('parks the Task when the one it waits for is canceled or cannot be read', async () => {
      const cause = { kind: 'red_base', words: 'Master fails the quality job' } as const
      const move = { _tag: 'Wait', on: 'task', task: 'KIT-725' } as const
      const step = `landing_blocker:${landing}`

      const canceled = await onStop(cause, move, {
        hostSteps: { [step]: facts({ blocker: { taskId: 'task-2', done: false, closed: true, parked: false } }) }
      })

      const unread = await onStop(cause, move, { hostSteps: { [step]: facts() } })

      for (const ran of [canceled, unread]) {
        expect(kinds(ran)).toEqual(['parked'])
        expect(actions(ran)[0]?.reason).toContain('KIT-725')
      }
    })

    it('parks the Task when Kitman cannot tell what its Runners run', async () => {
      const ran = await onStop(
        unknownKey,
        { _tag: 'Wait', on: 'runner_update' },
        {
          hostSteps: { [`landing_grounds:${landing}`]: scriptedFailure('Unknown host Step', 'host_step_unknown') }
        }
      )

      expect(kinds(ran)).toEqual(['parked'])
    })
  })

  describe('several partial Runs of one Task', () => {
    it('handles those it reads together as one, by the latest', async () => {
      const ran = await run({
        recordedEvents: [
          partial({ runId: 'build-1', loop: 'build', purpose: 'build' }),
          partial(),
          failed({ runId: 'conductor-2' }),
          completed()
        ],
        outputs: { 'landing_move:landing:failed:conductor-2:1': again }
      })

      expect(kinds(ran)).toEqual(['not_needed', 'not_needed', 'conductor_started'])
      expect(actions(ran)[0]?.reason).toContain('conductor-2')
      expect(conductors(ran)).toHaveLength(1)
      expect(ran.openedDecisions).toEqual([])
    })

    it('follows the earlier Run when the later one was followed before', async () => {
      const again = () => failed({ runId: 'conductor-2' })

      const ran = await run({
        recordedEvents: [again()],
        hostSteps: {
          'events:2': { events: [partial({ changeRequestId: 'cr-2' }), again(), completed()], cursor: 10_000 }
        }
      })

      expect(kinds(ran)).toEqual(['conductor_started', 'conductor_started'])
    })

    it('keeps the Runs of different Tasks apart', async () => {
      const ran = await run({
        recordedEvents: [
          partial(),
          partial({ runId: 'conductor-2', taskId: 'task-2', changeRequestId: 'cr-2' }),
          completed()
        ]
      })

      expect(kinds(ran)).toEqual(['conductor_started', 'conductor_started'])
    })

    it('does nothing about one read while its Task waits, its landing unchanged', async () => {
      const ran = await run({
        recordedEvents: [partial()],
        outputs: { [`landing_move:${landing}`]: waitForRunner },
        hostSteps: { 'events:2': { events: [partial({ runId: 'conductor-2' }), completed()], cursor: 10_000 } }
      })

      expect(kinds(ran)).toEqual(['waiting', 'not_needed'])
    })

    it('does nothing about one read while a Question about its Task is open', async () => {
      const ran = await run({
        recordedEvents: [partial()],
        outputs: {
          [`landing_move:${landing}`]: decided(
            { kind: 'approval', words: 'Only a maintainer may merge it' },
            askToMerge
          )
        },
        hostSteps: { 'events:2': { events: [partial({ runId: 'conductor-2' }), completed()], cursor: 10_000 } }
      })

      expect(ran.openedDecisions).toHaveLength(1)
      expect(kinds(ran)).toEqual(['asked', 'waiting'])
    })
  })

  describe('asks a person', () => {
    const approval = {
      kind: 'approval',
      words: 'The ChangeRequest is green, and only a maintainer may merge it'
    } as const

    const question = 'ask_partial:conductor-1:1'
    const answerKey = `answer:test-question/${question}`

    const criteria = ['Exports a CSV', 'Exports a PDF']

    const askToDrop = {
      _tag: 'Ask',
      because: 'changes_scope',
      decision: 'Leave the PDF export out',
      agreed: { _tag: 'DropCriteria', criteria: ['Exports a PDF'], steer: 'Remove the PDF code.' },
      recommendation: 'agree',
      reason: 'Its library has no licence we may use'
    } as const

    const askToSpend = {
      _tag: 'Ask',
      because: 'spends_beyond',
      decision: 'Run it on the paid Runner',
      agreed: { _tag: 'GoOn', steer: 'Use the paid Runner.' },
      recommendation: 'agree',
      reason: 'No other Runner has the memory'
    } as const

    /** The PM asks, and a person gives `answer`, or it is canceled. */
    const answeredWith = (
      move: LandingDecision['move'],
      answer: string | undefined,
      { hostSteps, meanwhile = [], ...script }: Script & { readonly meanwhile?: readonly RecordedEvent[] } = {}
    ) =>
      onStop(approval, move, {
        ...script,
        recordedEvents: [partial(), ...meanwhile],
        hostSteps: {
          [`diagnosis_grounds:${landing}`]: grounds({ acceptanceCriteria: criteria }),
          [`diagnosis_grounds:${answerKey}`]: grounds({ acceptanceCriteria: criteria }),
          'events:2': { events: [settled(question, answer), completed()], cursor: 10_000 },
          ...hostSteps
        }
      })

    it.each([
      ['a merge it may not make', askToMerge, 'irreversible', true, 'merge'],
      ["a change of the Task's scope", askToDrop, 'mission_scope', true, 'drop_criteria'],
      ['spend beyond what it may', askToSpend, 'person_approval', undefined, 'go_on']
    ] as const)('when the next move is %s', async (_what, move, kind, humanOnly, recommended) => {
      const ran = await onStop(approval, move, {
        hostSteps: { [`diagnosis_grounds:${landing}`]: grounds({ acceptanceCriteria: criteria }) }
      })

      expect(conductors(ran)).toEqual([])
      expect(ran.openedDecisions).toHaveLength(1)

      const asked = ran.openedDecisions[0]

      expect(asked?.prompt).toContain(move.decision)
      expect(asked?.prompt).not.toContain('How should its work go on?')
      expect(asked?.decision.options?.map(option => option.id)).toEqual([recommended, 'park'])
      expect(asked?.decision.recommendation).toMatchObject({ option: recommended })
      expect(asked?.decision.holds).toEqual(['task-1'])
      expect(asked?.pm?.kind).toBe(kind)
      expect(asked?.humanOnly).toBe(humanOnly)
      expect(kinds(ran)).toEqual(['asked'])
      expect(actions(ran)[0]?.reason).toContain(approval.words)
    })

    it('and has Conductor merge the head they were asked about once they agree', async () => {
      const ran = await answeredWith(askToMerge, 'merge')

      expect(conductors(ran)).toEqual([
        expect.objectContaining({ input: { changeRequestId: 'cr-1', taskId: 'task-1', merge: true, head } })
      ])
      expect(kinds(ran)).toEqual(['asked', 'conductor_started'])
      expect(actions(ran)[1]?.fact).toMatchObject({ kind: 'run_started', loop: 'conductor' })
    })

    it('and drops the criteria they agree to drop before its landing goes on', async () => {
      const ran = await answeredWith(askToDrop, 'drop_criteria')

      expect(requestsOf(ran, 'narrow_task')).toEqual([
        {
          taskId: 'task-1',
          missionId,
          keep: ['Exports a CSV'],
          dropped: ['Exports a PDF'],
          approvedByQuestionId: `test-question/${question}`
        }
      ])
      expect(conductors(ran)).toEqual([
        expect.objectContaining({ steer: 'A person agreed: Leave the PDF export out\n\nRemove the PDF code.' })
      ])
      expect(kinds(ran)).toEqual(['asked', 'conductor_started'])
    })

    it('and goes on as they agreed', async () => {
      const ran = await answeredWith(askToSpend, 'go_on')

      expect(conductors(ran)).toEqual([
        expect.objectContaining({
          input: { changeRequestId: 'cr-1', taskId: 'task-1' },
          steer: 'A person agreed: Run it on the paid Runner\n\nUse the paid Runner.'
        })
      ])
    })

    it.each([
      ['they choose to', 'park'],
      ['nobody answers', undefined]
    ])('and parks the Task when %s', async (_what, answer) => {
      const ran = await answeredWith(askToMerge, answer)

      expect(conductors(ran)).toEqual([])
      expect(kinds(ran)).toEqual(['asked', 'parked'])
      expect(actions(ran)[1]?.reason).toContain(askToMerge.decision)
    })

    it('and parks the Task when Kitman refuses to drop the criteria', async () => {
      const ran = await answeredWith(askToDrop, 'drop_criteria', {
        hostSteps: { [`narrow:${answerKey}`]: scriptedFailure('No person approved it', 'narrow_not_approved') }
      })

      expect(conductors(ran)).toEqual([])
      expect(kinds(ran)).toEqual(['asked', 'parked'])
      expect(actions(ran)[1]?.reason).toContain('No person approved it')
    })

    it('and does nothing on the answer once the Task is Done', async () => {
      const ran = await answeredWith(askToMerge, 'merge', {
        hostSteps: { [`landing_standing:${answerKey}`]: { needed: false, why: 'task_done' } }
      })

      expect(conductors(ran)).toEqual([])
      expect(kinds(ran)).toEqual(['asked', 'not_needed'])
    })

    it('but not again for what they agreed to on the same head and base', async () => {
      const second = 'landing:partial:conductor-2:1'

      const ran = await onStop(approval, askToMerge, {
        recordedEvents: [partial()],
        hostSteps: {
          [`landing_grounds:${answerKey}`]: facts(),
          [`landing_grounds:${second}`]: facts(),
          'events:2': { events: [settled(question, 'merge'), partial({ runId: 'conductor-2' })], cursor: 5000 },
          'events:3': { events: [completed()], cursor: 10_000 }
        },
        outputs: { [`landing_move:${second}`]: decided(approval, askToMerge) }
      })

      expect(ran.openedDecisions).toHaveLength(1)
      expect(kinds(ran)).toEqual(['asked', 'conductor_started', 'parked'])
    })

    it('never for a move it could not make on their answer', async () => {
      const unlisted = { ...askToDrop, agreed: { _tag: 'DropCriteria', criteria: ['Exports an XLS'] } } as const
      const ran = await onStop(approval, unlisted)

      expect(ran.openedDecisions).toEqual([])
      expect(kinds(ran)).toEqual(['parked'])
      expect(actions(ran)[0]?.reason).toContain(unlisted.decision)
    })

    describe('and a Run that stopped while the Question was open', () => {
      const later = partial({ runId: 'conductor-2', reason: 'The lint check failed' })
      const resumed = 'landing:partial:conductor-2:1:resumed'

      const ask = (answer: string | undefined, stopped = later) =>
        onStop(approval, askToMerge, {
          recordedEvents: [partial()],
          hostSteps: {
            'events:2': { events: [stopped], cursor: 5000 },
            'events:3': { events: [settled(question, answer), completed()], cursor: 10_000 }
          },
          outputs: { [`landing_move:${resumed}`]: again }
        })

      it('is followed once the Question is canceled', async () => {
        const ran = await ask(undefined)

        expect(kinds(ran)).toEqual(['asked', 'waiting', 'conductor_started'])
        expect(actions(ran)[2]?.reason).toContain('The lint check failed')
      })

      it('is what their answer is carried out on', async () => {
        const ran = await ask('merge')

        expect(kinds(ran)).toEqual(['asked', 'waiting', 'conductor_started'])
        expect(conductors(ran)).toHaveLength(1)
        expect(conductors(ran)[0]).toMatchObject({ input: { merge: true, head } })
      })

      it.each([
        ['another', { changeRequestId: 'cr-2' }],
        ['none', { changeRequestId: null }]
      ])('merges the ChangeRequest they were shown when that Run left %s', async (_what, left) => {
        const ran = await ask('merge', partial({ runId: 'conductor-2', ...left }))

        expect(conductors(ran)).toEqual([
          expect.objectContaining({ input: { changeRequestId: 'cr-1', taskId: 'task-1', merge: true, head } })
        ])
      })
    })

    it('but for no merge while it cannot read the head they would agree to', async () => {
      const { head: _, ...headless } = facts()
      const ran = await onStop(approval, askToMerge, { hostSteps: { [`landing_grounds:${landing}`]: headless } })

      expect(ran.openedDecisions).toEqual([])
      expect(conductors(ran)).toEqual([])
      expect(kinds(ran)).toEqual(['parked'])
      expect(actions(ran)[0]?.reason).toContain('whose head the PM cannot read')
    })

    it('and follows a later Run of the Task after a Question it asked is canceled', async () => {
      const second = 'landing:partial:conductor-2:1'

      const ran = await run({
        recordedEvents: [partial()],
        outputs: {
          [`landing_move:${landing}`]: decided(ranOut, { _tag: 'Park', needed: 'A larger Runner' }),
          [`landing_move:${second}`]: again
        },
        hostSteps: {
          [`park:${landing}`]: scriptedFailure('Its Team has no Backlog state', 'no_backlog_state'),
          'events:2': { events: [settled(question), partial({ runId: 'conductor-2' }), completed()], cursor: 10_000 }
        }
      })

      expect(kinds(ran)).toEqual(['not_parked', 'asked', 'conductor_started'])
    })

    it('when Kitman refuses to park the Task, as it has no move left', async () => {
      const ran = await onStop(
        ranOut,
        { _tag: 'Park', needed: 'A larger Runner' },
        {
          hostSteps: { [`park:${landing}`]: scriptedFailure('Its Team has no Backlog state', 'no_backlog_state') }
        }
      )

      expect(kinds(ran)).toEqual(['not_parked', 'asked'])
    })
  })

  it('parks the Task with what is needed', async () => {
    const ran = await onStop(ranOut, { _tag: 'Park', needed: 'A Runner with 32 GB of memory' })

    expect(requestsOf(ran, 'park_task')).toEqual([
      expect.objectContaining({ note: expect.stringContaining('A Runner with 32 GB of memory') })
    ])
    expect(actions(ran)[0]?.reason).toContain(ranOut.words)
  })

  it.each([
    ['takes over a Task a person asked for', true, undefined, 'took_over'],
    ['parks a Task no person asked for', false, undefined, 'parked'],
    ['parks a Task it took over before', true, { runId: 'takeover-1', status: 'completed' as const }, 'parked']
  ])('%s once its rebuild was used', async (_what, requestedByPerson, takeover, kind) => {
    const ran = await onStop(
      ranOut,
      { _tag: 'TakeOver', steer: 'Fix the flaky lease test first.' },
      {
        hostSteps: {
          [`diagnosis_grounds:${landing}`]: grounds(
            { requestedByPerson },
            {
              narrowed: { runId: 'rebuild-1', status: 'completed' },
              ...(takeover === undefined ? undefined : { takeover })
            }
          )
        }
      }
    )

    expect(ran.openedDecisions).toEqual([])
    expect(kinds(ran)).toEqual([kind])
    expect(actions(ran)[0]?.reason).toContain(ranOut.words)
  })

  describe('when Kitman refuses its rebuild or take-over', () => {
    const noBacklog = { [`park:${landing}`]: scriptedFailure('Its Team has no Backlog state', 'no_backlog_state') }
    const noRepository = scriptedFailure('Its repository is gone', 'repo_binding_not_found')

    const refused = {
      Rebuild: { [`rebuild:${landing}`]: noRepository },
      TakeOver: {
        [`take_over:${landing}`]: noRepository,
        [`diagnosis_grounds:${landing}`]: grounds(
          { requestedByPerson: true },
          { narrowed: { runId: 'rebuild-1', status: 'completed' } }
        )
      }
    }

    it.each(['Rebuild', 'TakeOver'] as const)('parks the Task with the cause after a refused %s', async move => {
      const ran = await onStop(ranOut, { _tag: move }, { hostSteps: refused[move] })

      expect(kinds(ran)).toEqual(['parked'])
      expect(actions(ran)[0]?.reason).toContain('Its repository is gone')
      expect(actions(ran)[0]?.reason).toContain(ranOut.words)
    })

    it.each(['Rebuild', 'TakeOver'] as const)('asks when it may not park it either after a %s', async move => {
      const ran = await onStop(ranOut, { _tag: move }, { hostSteps: { ...refused[move], ...noBacklog } })

      expect(ran.openedDecisions).toHaveLength(1)
      expect(kinds(ran)).toEqual(['not_parked', 'asked'])

      expect(actions(ran)[0]?.reason).toContain(ranOut.words)
      expect(ran.openedDecisions[0]?.prompt).toContain(ranOut.words)
    })
  })

  it('leaves a Task its rebuild or take-over works on alone', async () => {
    const ran = await onStop(
      ranOut,
      { _tag: 'Again' },
      {
        hostSteps: {
          [`diagnosis_grounds:${landing}`]: grounds({}, { narrowed: { runId: 'rebuild-1', status: 'running' } })
        }
      }
    )

    expect(kinds(ran)).toEqual(['not_needed'])
  })

  it('shows no agent a withheld Task, and tells nothing of why its landing stopped', async () => {
    const ran = await run({
      recordedEvents: [partial(), completed()],
      hostSteps: { [`diagnosis_grounds:${landing}`]: grounds({ withheld: true }) }
    })

    expect(workLaunchesOf(ran.agentLaunches)).toEqual([])
    expect(kinds(ran)).toEqual(['conductor_started'])
    expect(actions(ran)[0]?.reason).not.toContain(timedOut)
  })

  it('leaves a landing another Run took on alone, though Kitman refused its own Conductor', async () => {
    const ran = await run({
      recordedEvents: [failed({ errorClass: 'ForgeUnreachable' }), completed()],
      hostSteps: {
        'conductor_failed:conductor-1:1': scriptedFailure('Run build-2 has not settled', 'task_run_unsettled'),
        'landing_standing:landing:failed:conductor-1:1': { needed: false, why: 'superseded', byRunId: 'build-2' },
        'landing_dealt_with:landing:failed:conductor-1:1': { needed: false, why: 'superseded', byRunId: 'build-2' }
      }
    })

    expect(ran.openedDecisions).toEqual([])
    expect(kinds(ran)).toEqual(['not_needed'])
  })

  it('keeps the words and keys it gives Kitman as short as Kitman takes them', async () => {
    const longest = 'x'.repeat(200)
    const cause = { kind: 'approval', words: longest } as const

    const asking = await onStop(cause, {
      _tag: 'Ask',
      because: 'cannot_be_undone',
      decision: 'y'.repeat(500),
      agreed: { _tag: 'Merge' },
      recommendation: 'agree',
      reason: 'z'.repeat(500)
    })

    expect(asking.openedDecisions[0]?.decision.recommendation.why.length).toBeLessThanOrEqual(500)

    const trying = await onStop(
      { ...cause, kind: 'commit_sign_off' },
      { _tag: 'FreshMerge' },
      {
        hostSteps: {
          [`landing_grounds:${landing}`]: facts({ head: 'a'.repeat(64), baseHead: 'b'.repeat(64) })
        }
      }
    )

    expect(kinds(trying)).toEqual(['conductor_started'])
    expect(actions(trying)[0]?.reason.length).toBeLessThanOrEqual(500)
  })

  it('goes on as the Loop version before did on a Run that version read', async () => {
    const ran = await run({
      recordedEvents: [partial(), completed()],
      hostSteps: { [`landing_standing:${landing}`]: { needed: false, why: 'before_version' } }
    })

    expect(ran.openedDecisions.map(({ step }) => step)).toEqual(['ask_partial:conductor-1:1'])
  })
})
