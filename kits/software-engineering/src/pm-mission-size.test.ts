import { journalEntryBytes, journalEntryMaxBytes, journalSuccess } from '@kitman/core/run-journal'
import {
  actionsOfJournal,
  type CaughtUpFailure,
  type MissionWork,
  type MissionWorkTask,
  testLoop
} from '@kitman-sh/sdk/loop'
import { expect, it } from 'bun:test'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import pmMission from './pm-mission'

const missionId = 'mission-1'

const at = '2026-12-10T10:00:00.000Z'

const idOf = (kind: string, index: number) => `${kind}-${String(index).padStart(35 - kind.length, '0')}`

const everyTask = Array.from({ length: 500 }, (_, index) => index)

const taskOf = (index: number): MissionWorkTask => ({
  id: idOf('task', index),
  key: `KIT-${index}`,
  title: 'A long title. '.repeat(30),
  stateCategory: 'backlog',
  delivery: 'released',
  releaseTags: ['1.2.0', '1.3.0', '1.4.0'],
  parked: { note: 'It waits on a licence. '.repeat(20) }
})

const work: MissionWork = { tasks: everyTask.map(taskOf), milestones: [] }

const failedRuns = everyTask.map((index): CaughtUpFailure => ({
  runId: idOf('run', index),
  loop: 'build',
  taskId: idOf('task', index),
  purpose: 'pm:narrowed',
  changeRequestId: idOf('change', index),
  attempt: 2,
  step: 'implemented/implement',
  stepKind: 'call',
  errorClass: 'ChildFailed',
  retriedByRunId: idOf('pm', index),
  failedChildRunId: idOf('child', index),
  failedChildErrorClass: 'ReviewNotConverging',
  failureSummary: 'The review found it again. '.repeat(140),
  occurredAt: at
}))

it('stores every read of a Mission of 500 Tasks within the journal cap, and leaves no Task or failure out', async () => {
  for (const unfitted of [work, { failedRuns, openQuestions: [] }])
    expect(journalEntryBytes(journalSuccess(unfitted))).toBeGreaterThan(journalEntryMaxBytes)

  const moved = everyTask.map(index => ({ taskId: idOf('task', index), stateId: idOf('state', index) }))

  const ran = await Effect.runPromise(
    testLoop(pmMission, {
      input: { missionId },
      recordedEvents: [
        {
          sequence: 900,
          id: 'mission.completed:900',
          type: 'mission.completed',
          occurredAt: at,
          correlation: { missionId },
          data: { missionId }
        }
      ],
      hostSteps: {
        catch_up: { failedRuns, openQuestions: [] },
        'release:1': { released: moved },
        ...Object.fromEntries(
          failedRuns.map(({ runId, attempt }) => [`standing:${runId}:${attempt}`, { needed: false, why: 'task_done' }])
        )
      },
      activities: {
        missionWork: { run: () => Effect.succeed(work) },
        missionStanding: {
          run: () =>
            Effect.succeed({
              at,
              status: 'active',
              openTasks: 500,
              parked: work.tasks.map(({ id }) => ({ id, key: id })),
              leadTimes: {}
            })
        }
      }
    })
  )

  expect(Exit.isSuccess(ran.result)).toBe(true)

  const stored = Object.entries(ran.journal.activities).map(([name, entry]) => ({
    name,
    bytes: journalEntryBytes(entry)
  }))

  expect(stored.filter(({ bytes }) => bytes > journalEntryMaxBytes)).toEqual([])
  expect(stored.map(({ name }) => name)).toEqual(
    expect.arrayContaining([
      expect.stringMatching(/^get_mission\//u),
      expect.stringMatching(/^mission_catch_up\//u),
      expect.stringMatching(/^mission_standing\//u),
      expect.stringMatching(/^mission_work\//u),
      expect.stringMatching(/^release_backlog\//u)
    ])
  )

  const caughtUp = actionsOfJournal(ran.journal.activities).filter(({ entry }) => entry.kind === 'run.failed')

  expect(new Set(caughtUp.map(({ entry }) => entry.subject?.id)).size).toBe(500)
  expect(ran.steps.find(step => step.kind === 'mission_work')).toMatchObject({ result: { tasks: { length: 500 } } })
}, 60_000)

it('starts on a Mission with more waiting on it than one read holds, and says what it left out', async () => {
  const onHosts = failedRuns.map(failed => ({
    ...failed,
    hostCause: 'disk_full',
    runnerId: failed.runId,
    runnerName: 'A Runner with a long name of its own'
  }))

  const openQuestions = Array.from({ length: 1000 }, (_, index) => ({
    runId: idOf('run', index),
    questionId: idOf('question', index),
    humanOnly: false,
    occurredAt: at,
    loop: 'build',
    name: 'implemented/ask',
    pmTurnOpen: false
  }))

  const everyWork = {
    milestones: [],
    tasks: Array.from({ length: 4000 }, (_, index) => taskOf(index))
  }

  const ran = await Effect.runPromise(
    testLoop(pmMission, {
      input: { missionId },
      recordedEvents: [
        {
          sequence: 900,
          id: 'mission.completed:900',
          type: 'mission.completed',
          occurredAt: at,
          correlation: { missionId },
          data: { missionId }
        }
      ],
      hostSteps: {
        catch_up: { failedRuns: onHosts, openQuestions },
        ...Object.fromEntries(
          failedRuns.map(({ runId, attempt }) => [`standing:${runId}:${attempt}`, { needed: false, why: 'task_done' }])
        )
      },
      activities: { missionWork: { run: () => Effect.succeed(everyWork) } }
    })
  )

  expect(Exit.isSuccess(ran.result)).toBe(true)
  expect(
    Object.entries(ran.journal.activities).filter(([, entry]) => journalEntryBytes(entry) > journalEntryMaxBytes)
  ).toEqual([])
  expect(
    actionsOfJournal(ran.journal.activities).find(({ entry }) => entry.kind === 'not_caught_up')?.entry.fact
  ).toEqual({
    kind: 'not_caught_up',
    missionId: 'mission-1',
    failedRuns: expect.any(Number),
    openQuestions: expect.any(Number)
  })
  expect(ran.steps.find(step => step.kind === 'draft_update')).toBeDefined()
}, 60_000)
