import { describe, expect, it } from 'bun:test'
import { actionsOfJournal, scriptedFailure, testLoop, type RecordedEvent } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import pmMission, { DiagnosisNeeded, diagnosisNeededOf } from './pm-mission'

const missionId = 'mission-1'

let sequence = 200

const event = (type: string, data: RecordedEvent['data']): RecordedEvent => {
  sequence += 1

  return {
    sequence,
    id: `${type}:${sequence}`,
    type,
    occurredAt: '2026-12-10T10:00:00.000Z',
    correlation: { missionId },
    data
  }
}

const buildFailed = (fields: RecordedEvent['data'] = {}) =>
  event('run.failed', {
    runId: 'build-1',
    loop: 'build',
    taskId: 'task-1',
    attempt: 1,
    step: 'implement',
    stepKind: 'agent',
    errorClass: 'AgentBackendRefusal',
    missionId,
    ...fields
  })

const completed = () => event('mission.completed', { missionId })

const run = (script: Omit<Parameters<typeof testLoop>[1], 'input'>) =>
  Effect.runPromise(testLoop(pmMission, { input: { missionId }, ...script }))

const actions = (journal: Parameters<typeof actionsOfJournal>[0]) =>
  actionsOfJournal(journal)
    .filter(({ entry }) => !entry.kind.includes('.'))
    .map(({ entry }) => ({ kind: entry.kind, subject: entry.subject, reason: entry.reason }))

const retries = (ran: { readonly steps: readonly { readonly name: string; readonly kind: string }[] }) =>
  ran.steps.filter(step => step.kind === 'retry_run').map(step => step.name)

describe('pm-mission and a failed Build', () => {
  it("retries a failed Build once, and on its retry's failure hands the Task to diagnosis instead", async () => {
    const script = {
      recordedEvents: [
        buildFailed(),
        buildFailed({ attempt: 2, retriedByRunId: 'pm-child-1', errorClass: 'Unknown' }),
        completed()
      ],
      hostSteps: { 'pm_run:build-1:2': { pm: true } }
    }

    const ran = await run(script)

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(retries(ran)).toEqual(['retry:build-1:1'])
    expect(actions(ran.journal.activities)).toEqual([
      {
        kind: 'retried',
        subject: { type: 'run', id: 'build-1' },
        reason: 'Retried once after AgentBackendRefusal in implement'
      },
      {
        kind: 'handed_on',
        subject: { type: 'task', id: 'task-1' },
        reason: 'Build build-1 failed again after its retry, so its Task needs diagnosis'
      }
    ])

    const replayed = await run({ ...script, journal: ran.journal })

    expect(retries(replayed)).toEqual(retries(ran))
    expect(replayed.activities).toEqual([])
  })

  it("reads, after a PM restart, a failure retried by an earlier PM Run's Child Run as DiagnosisNeeded", async () => {
    const ran = await run({
      recordedEvents: [buildFailed({ attempt: 2, retriedByRunId: 'earlier-pm-child' }), completed()],
      hostSteps: { 'pm_run:build-1:2': { pm: true } }
    })

    expect(retries(ran)).toEqual([])
    expect(ran.steps.filter(step => step.kind === 'pm_run_of').map(step => step.name)).toEqual(['pm_run:build-1:2'])
    expect(actions(ran.journal.activities).map(action => action.kind)).toEqual(['handed_on'])
  })

  it('retries in one PM Run, and a PM Run started after a restart hands the retried failure on', async () => {
    const first = await run({ recordedEvents: [buildFailed(), completed()] })

    expect(retries(first)).toEqual(['retry:build-1:1'])

    const restarted = await run({
      recordedEvents: [buildFailed({ attempt: 2, retriedByRunId: 'first-pm-child' }), completed()],
      hostSteps: { 'pm_run:build-1:2': { pm: true } }
    })

    expect(retries(restarted)).toEqual([])
    expect(actions(restarted.journal.activities).map(action => action.kind)).toEqual(['handed_on'])
  })

  it('journals a retry Kitman refuses as not retried, and goes on driving its Mission', async () => {
    const ran = await run({
      recordedEvents: [buildFailed(), completed()],
      hostSteps: { 'retry:build-1:1': scriptedFailure('run_not_resumable: A running Run cannot be resumed') }
    })

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(actions(ran.journal.activities)).toEqual([
      {
        kind: 'not_retried',
        subject: { type: 'run', id: 'build-1' },
        reason: 'Not retried: Kitman refused its retry: run_not_resumable: A running Run cannot be resumed'
      }
    ])
  })

  it('retries a Build a person retried before, since no PM Run did', async () => {
    const ran = await run({
      recordedEvents: [buildFailed({ attempt: 2, retriedByRunId: 'someone-else' }), completed()],
      hostSteps: { 'pm_run:build-1:2': { pm: false } }
    })

    expect(retries(ran)).toEqual(['retry:build-1:2'])
  })

  it('does not retry a Build that failed on a refused approval', async () => {
    const ran = await run({
      recordedEvents: [buildFailed({ errorClass: 'ApprovalRefused', step: 'approve' }), completed()]
    })

    expect(retries(ran)).toEqual([])
    expect(actions(ran.journal.activities)).toEqual([
      {
        kind: 'not_retried',
        subject: { type: 'run', id: 'build-1' },
        reason: 'Not retried: ApprovalRefused in approve is for a person to resolve'
      }
    ])
  })

  it('leaves a failed Run of another Loop alone', async () => {
    const ran = await run({ recordedEvents: [buildFailed({ loop: 'review' }), completed()] })

    expect(retries(ran)).toEqual([])
    expect(actions(ran.journal.activities)).toEqual([])
  })

  it('names the Task and its Build Runs in DiagnosisNeeded', () => {
    expect(diagnosisNeededOf({ taskId: 'task-1', runId: 'build-1' })).toEqual(
      new DiagnosisNeeded({ taskId: 'task-1', runIds: ['build-1'] })
    )
  })
})
