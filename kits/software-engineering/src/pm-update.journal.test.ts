import * as BunServices from '@effect/platform-bun/BunServices'
import type { ProgramWorkUnit } from '@kitman/core'
import { journalEntryBytes, journalSuccess } from '@kitman/core/run-journal'
import type {
  AnyHostStep,
  LoopDefinition,
  MissionStanding,
  ProjectActivityResult,
  RecordedEvent
} from '@kitman-sh/sdk/loop'
import {
  hostSteps,
  runProgram,
  type HostStepPayload,
  type ProgramCapabilities,
  type ProgramJournal
} from '@kitman-sh/sdk/program'
import { describe, expect, it } from 'bun:test'
import * as Effect from 'effect/Effect'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import * as Layer from 'effect/Layer'
import * as Schema from 'effect/Schema'
import missionUpdate from './mission-update'
import pmMission from './pm-mission'

const missionId = 'mission-1'

const leadChanged = (sequence: number) =>
  ({
    sequence,
    id: `mission.lead_changed:${sequence}`,
    type: 'mission.lead_changed',
    occurredAt: '2026-12-10T10:00:00.000Z',
    correlation: { missionId },
    data: { missionId, to: 'user-2' }
  }) satisfies RecordedEvent

/** A parked Task moves the health to at risk, so the first Event has the PM write an Update. */
const standing = {
  at: '2026-12-10T10:00:00.000Z',
  status: 'active',
  openTasks: 2,
  parked: [{ id: 'task-1', key: 'KIT-1' }],
  leadTimes: {},
  reported: { updateId: 'update-0', health: 'on_track' }
} satisfies MissionStanding

/** As much as Kitman reads of a busy Mission: 50 Runs, each with its newest 200 Transcript entries. */
const busyActivity = {
  mission: { id: missionId, name: 'Launch' },
  health: 'on_track',
  since: '2026-12-01T10:00:00.000Z',
  newestFirst: true,
  runs: Array.from({ length: 50 }, (_run, run) => ({
    runId: `run-${run}`,
    loopId: 'build',
    status: 'completed',
    taskKey: `KIT-${run}`,
    taskTitle: `Title of KIT-${run}`,
    entries: Array.from({ length: 200 }, (_entry, entry) => ({
      stepAttemptId: `run-${run}-implement`,
      sequence: entry + 1,
      kind: 'tool_result',
      text: 'x'.repeat(300)
    }))
  })),
  taskChanges: []
} satisfies ProjectActivityResult

/** Kitman's side of a Mission's Run, in memory: the program runs on the engine a Runner runs it on. */
const controlPlane = <Input, Output, Failure>(
  program: LoopDefinition<Input, Output, Failure>,
  events: readonly ReturnType<typeof leadChanged>[] = []
) => {
  const activities: Record<string, Schema.Json> = {}
  const deferreds: Record<string, Schema.Json> = {}
  const readAfter: number[] = []
  const endings: string[] = []
  const drafts: Schema.Json[] = []
  const shared = new Map<unknown, unknown>()
  let written = false

  const readEvents = (request: Schema.Json) => {
    const { after } = Schema.decodeUnknownSync(Schema.Struct({ after: Schema.Int }))(request)
    const next = events.find(event => event.sequence > after)

    readAfter.push(after)

    return next === undefined ? { events: [], cursor: after, waiting: true } : { events: [next], cursor: next.sequence }
  }

  const answers = new Map<string, (request: Schema.Json) => Schema.Json>([
    ['missionStanding', () => standing],
    ['projectActivity', () => busyActivity],
    [
      'draftUpdate',
      request => {
        drafts.push(request)

        return { id: 'update-1' }
      }
    ],
    ['nextEvents', readEvents]
  ])

  const runHostStep = ({ step, hostStep, request }: HostStepPayload) =>
    Effect.gen(function* () {
      const definition: AnyHostStep | undefined = hostSteps.find(({ id }) => id === hostStep)

      if (definition === undefined) return yield* Effect.die(`No host Step ${hostStep}`)

      const answer = answers.get(hostStep)

      const result =
        answer === undefined
          ? yield* definition.double(make => {
              if (!shared.has(make)) shared.set(make, make())

              // SAFETY: the state under `make` is what `make` made.
              return shared.get(make) as ReturnType<typeof make>
            })(yield* Schema.decodeEffect(Schema.toCodecJson(definition.request))(request), step)
          : answer(request)

      return yield* Schema.decodeUnknownEffect(Schema.Json)(result)
    }).pipe(Effect.orDie)

  const unexpected = (launch: { readonly step?: string }) => Effect.die(`Unexpected launch ${launch.step ?? ''}`)

  const capabilities: ProgramCapabilities = {
    runHostStep,
    startAgentStep: ({ deferredName }) =>
      Effect.sync(() => {
        deferreds[deferredName] = journalSuccess({ note: 'KIT-1 waits on a licence.' })
        written = true

        return { stepAttemptId: 'attempt-1' }
      }),
    startCapture: unexpected,
    putQuestion: unexpected,
    putDecisionQuestion: unexpected,
    startVerification: unexpected,
    awaitEvent: unexpected,
    claimResource: unexpected,
    admitChild: unexpected,
    stopLaunches: unexpected,
    createRunFile: unexpected,
    runFileParts: () => unexpected({}),
    completeRunFile: () => unexpected({})
  }

  const journal: ProgramJournal = {
    recordActivity: ({ name, attempt, exit }) =>
      Effect.sync(() => {
        activities[`${name}/${attempt}`] = exit
      }),
    deferredDone: ({ name, exit }) =>
      Effect.sync(() => {
        deferreds[name] = exit
      }),
    scheduleClock: () => Effect.void,
    suspend: Effect.void,
    finish: outcome =>
      Effect.sync(() => {
        endings.push(outcome.status === 'failed' ? outcome.failureSummary : outcome.status)
      })
  }

  const workUnit = (): ProgramWorkUnit => ({
    kind: 'orchestration',
    id: 'work-1',
    teamId: 'team-1',
    runId: 'run-pm',
    loopDigest: 'a'.repeat(64),
    input: { missionId },
    granted: [...program.capabilities],
    lease: {
      leaseOwnerId: 'runner-1',
      runnerReplicaId: 'replica-1',
      leaseId: 'lease-1',
      attempt: 1,
      fencingToken: '1',
      capacitySlot: 'slot-1',
      leaseExpiresAt: '2999-01-01T00:00:00.000Z',
      lastHeartbeatAt: '2999-01-01T00:00:00.000Z'
    },
    journal: { activities: { ...activities }, deferreds: { ...deferreds } }
  })

  /** Runs the program a lease at a time, until it waits for an Event or ends. */
  const drive = Effect.gen(function* () {
    let state = yield* runProgram(program, workUnit(), { journal, capabilities })

    while (state === 'suspended' && written) {
      written = false
      state = yield* runProgram(program, workUnit(), { journal, capabilities })
    }

    return state
  }).pipe(Effect.provide(Layer.merge(BunServices.layer, FetchHttpClient.layer)))

  return { drive, endings, readAfter, drafts }
}

describe('a Mission Update as a Runner journals it', () => {
  it('leaves the PM running when its Mission has over 3 MB of activity', async () => {
    expect(journalEntryBytes(journalSuccess(busyActivity))).toBeGreaterThan(3_000_000)

    const plane = controlPlane(pmMission, [leadChanged(101), leadChanged(102)])
    const state = await Effect.runPromise(plane.drive)

    expect(plane.endings).toEqual([])
    expect(state).toBe('suspended')
    expect(plane.readAfter).toEqual([0, 101, 102])
    expect(plane.drafts[0]).toMatchObject({ missionId, note: expect.stringContaining('KIT-1 waits on a licence.') })
  })

  it('completes the mission-update Loop when its Mission has over 3 MB of activity', async () => {
    const plane = controlPlane(missionUpdate)
    const state = await Effect.runPromise(plane.drive)

    expect(plane.endings).toEqual(['completed'])
    expect(state).not.toBe('suspended')
    expect(plane.drafts).toMatchObject([{ missionId, note: expect.stringContaining('KIT-1 waits on a licence.') }])
  })
})
