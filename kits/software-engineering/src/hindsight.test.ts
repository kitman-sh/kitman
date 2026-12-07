import { describe, expect, it } from 'bun:test'
import { scriptedFailure, StepFailed, testLoop, type ProposeRequest, type TranscriptsResult } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import hindsight from './hindsight'

type ReadRun = TranscriptsResult['runs'][number]

type TranscriptsRequest = {
  readonly days: number
  readonly teamId?: string
  readonly missionId?: string
  readonly fileIntoMissionId?: string
}

const failed = (runId: string, text: string, place: Partial<ReadRun> = { teamId: 'app' }): ReadRun => ({
  runId,
  loopId: 'build',
  rootRunId: runId,
  status: 'failed',
  ...place,
  failure: 'verify failed',
  entries: [
    { stepAttemptId: `${runId}-implement`, sequence: 1, kind: 'message', text: 'The tests fail on Postgres.' },
    { stepAttemptId: `${runId}-implement`, sequence: 2, kind: 'tool_result', text }
  ]
})

const flaky = 'bun test: cannot connect to Postgres at localhost:5432'

/** The same Postgres failure in two Runs, and a type error seen once. */
const week: TranscriptsResult = {
  runs: [
    failed('run-1', flaky),
    failed('run-2', flaky),
    failed('run-3', "TS2345: Argument of type 'string' is not assignable")
  ],
  artifactId: 'artifact-read',
  findings: []
}

const point = (runId: string, sequence = 2) => ({ runId, stepAttemptId: `${runId}-implement`, sequence })

type Matching = { readonly [key: string]: { readonly id: string; readonly active: boolean } | null }

/**
 * Records each read the host was asked for and each proposal it was handed. A key in `matching` matches earlier work:
 * an open Task, or with `null` a proposal still waiting.
 */
const host = (read: TranscriptsResult = week, matching: Matching = {}) => {
  const proposed: ProposeRequest[] = []
  const asked: TranscriptsRequest[] = []

  return {
    proposed,
    asked,
    activities: {
      transcripts: {
        run: (request: TranscriptsRequest, step: string) =>
          Effect.suspend(() => {
            asked.push(request)

            return request.missionId === 'hidden' || request.fileIntoMissionId === 'hidden'
              ? Effect.fail(new StepFailed({ step, reason: 'Project not found' }))
              : Effect.succeed(read)
          })
      },
      propose: {
        run: (request: ProposeRequest) =>
          Effect.sync(() => {
            proposed.push(request)
            const key = request.kind === 'task' ? request.key : undefined
            const match = key === undefined ? undefined : matching[key]

            return {
              kind: request.kind,
              id: `${request.kind}-${proposed.length}`,
              ...(match === undefined ? undefined : { matched: true }),
              ...(match === undefined || match === null ? undefined : { task: match })
            }
          })
      }
    }
  }
}

const lesson = 'Start Postgres with `bun run db:up` before `bun test`; the suite does not start it.'

const postgres = {
  key: 'test-database-not-started',
  category: 'checks',
  kind: 'task',
  lesson: 'Start the test database with the suite',
  detail: 'Two Builds failed because Postgres was down.',
  citations: [point('run-1'), point('run-2')] as const
}

const value = <A>(result: Exit.Exit<A, unknown>) => {
  if (!Exit.isSuccess(result)) throw new Error(`Hindsight failed: ${String(result.cause)}`)

  return result.value
}

describe('hindsight', () => {
  it('offers a weekly Schedule, Monday 09:00 UTC, that is off until a Workspace turns it on', () => {
    expect(hindsight.schedule).toEqual({
      rule: { frequency: 'weekly', daysOfWeek: [1], hour: 9, minute: 0 },
      timezone: 'UTC'
    })
    expect(hindsight.checkout).toBe('none')
    expect(hindsight.version).toBe('2.1.0')
  })

  it('proposes a Memory with its category and key for a failure seen twice, and leaves one seen once out with why', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { proposed, asked, activities } = host()

        const run = yield* testLoop(hindsight, {
          input: {},
          outputs: {
            'found/find': {
              findings: [
                {
                  key: 'postgres-not-started',
                  category: 'checks',
                  kind: 'memory',
                  lesson,
                  citations: [point('run-1'), point('run-2')]
                },
                {
                  key: 'argument-types',
                  category: 'standards',
                  kind: 'memory',
                  lesson: 'Check argument types.',
                  citations: [point('run-3')]
                }
              ]
            }
          },
          activities
        })

        expect(asked).toEqual([{ days: 7 }])
        expect(proposed).toEqual([
          { kind: 'memory', teamId: 'app', content: lesson, citations: [point('run-1'), point('run-2')] }
        ])
        expect(value(run.result)).toMatchObject({
          proposals: [
            {
              key: 'postgres-not-started',
              category: 'checks',
              kind: 'memory',
              id: 'memory-1',
              matched: false,
              runIds: ['run-1', 'run-2'],
              recurrence: 2
            }
          ],
          leftOut: [{ key: 'argument-types', reason: expect.stringContaining('one Run only') }],
          improvements: []
        })
      })
    ))

  it("reads one Project's Runs and files its Tasks into the Project it is told, else the Project read", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const told = host()

        yield* testLoop(hindsight, {
          input: { missionId: 'release', fileIntoMissionId: 'stability' },
          outputs: { 'found/find': { findings: [postgres] } },
          activities: told.activities
        })

        expect(told.asked).toEqual([{ days: 7, missionId: 'release', fileIntoMissionId: 'stability' }])
        expect(told.proposed).toMatchObject([{ kind: 'task', key: postgres.key, missionId: 'stability' }])

        const read = host()

        yield* testLoop(hindsight, {
          input: { missionId: 'release' },
          outputs: { 'found/find': { findings: [postgres] } },
          activities: read.activities
        })

        expect(read.asked).toEqual([{ days: 7, missionId: 'release' }])
        expect(read.proposed).toMatchObject([{ kind: 'task', missionId: 'release' }])
      })
    ))

  it('fails without investigating when the person cannot read the Project to file into', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { asked, proposed, activities } = host()

        const run = yield* testLoop(hindsight, {
          input: { fileIntoMissionId: 'hidden' },
          outputs: { 'found/find': { findings: [postgres] } },
          activities
        })

        expect(Exit.isFailure(run.result)).toBe(true)
        expect(asked).toEqual([{ days: 7, fileIntoMissionId: 'hidden' }])
        expect(run.agentLaunches).toEqual([])
        expect(proposed).toEqual([])
      })
    ))

  it('gives the investigator a compact digest, not the read as JSON, and points at no artifact it cannot open', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* testLoop(hindsight, {
          input: {},
          outputs: { 'found/find': { findings: [] } },
          activities: host().activities
        })

        const prompt = run.agentLaunches[0]?.prompt ?? ''

        expect(prompt).toContain('Run run-1 · build · failed · team app · failure: verify failed')
        expect(prompt).toContain('  attempt run-1-implement\n')
        expect(prompt).toContain(`    2 tool_result: ${flaky}`)
        expect(prompt).not.toContain('artifact-read')
        expect(prompt).not.toContain('"stepAttemptId"')
      })
    ))

  it('counts a Build and its Child Runs as one: a problem in a Build and its own Review is not recurring', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { proposed, activities } = host({
          runs: [
            failed('build-1', flaky),
            failed('review-1', flaky, { teamId: 'app', loopId: 'review', rootRunId: 'build-1' }),
            failed('build-2', flaky),
            failed('fix-2', flaky, { teamId: 'app', rootRunId: 'build-2' })
          ],
          findings: []
        })

        const run = yield* testLoop(hindsight, {
          input: {},
          outputs: {
            'found/find': {
              findings: [
                { ...postgres, key: 'one-build', citations: [point('build-1'), point('review-1')] },
                {
                  ...postgres,
                  key: 'two-builds',
                  citations: [point('build-1'), point('review-1'), point('fix-2')]
                }
              ]
            }
          },
          activities
        })

        expect(proposed.map(request => (request.kind === 'task' ? request.key : undefined))).toEqual(['two-builds'])
        expect(value(run.result)).toMatchObject({
          proposals: [{ key: 'two-builds', runIds: ['build-1', 'review-1', 'fix-2'], recurrence: 2 }],
          leftOut: [{ key: 'one-build', reason: expect.stringContaining('one Run only') }]
        })
        expect(run.agentLaunches[0]?.prompt).toContain('Run review-1 · review · failed · part of build-1')
      })
    ))

  it('asks no agent when every Run read is part of one top-level Run', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* testLoop(hindsight, {
          input: {},
          activities: host({
            runs: [failed('build-1', flaky), failed('review-1', flaky, { teamId: 'app', rootRunId: 'build-1' })],
            findings: []
          }).activities
        })

        expect(run.agentLaunches).toEqual([])
        expect(value(run.result).summary).toBe('Nothing recurred: one Run settled in the last 7 days.')
      })
    ))

  it('leaves out a finding that cites only an agent’s own words, with the reason', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { proposed, activities } = host()

        const run = yield* testLoop(hindsight, {
          input: {},
          outputs: { 'found/find': { findings: [{ ...postgres, citations: [point('run-1', 1), point('run-2', 1)] }] } },
          activities
        })

        expect(proposed).toEqual([])
        expect(value(run.result).leftOut).toEqual([
          { key: postgres.key, reason: expect.stringContaining('not evidence') }
        ])
      })
    ))

  it('counts Runs, not points, and drops citations of points it did not read', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { proposed, activities } = host()

        yield* testLoop(hindsight, {
          input: {},
          outputs: {
            'found/find': {
              findings: [
                { ...postgres, key: 'one-run', citations: [point('run-1'), point('run-1', 1)] },
                { ...postgres, key: 'made-up', citations: [point('run-1'), point('run-unread')] }
              ]
            }
          },
          activities
        })

        expect(proposed).toEqual([])
      })
    ))

  it('proposes a Task with its key, and reports a key that matched an open Task as added to it, not a duplicate', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { proposed, activities } = host(week, { [postgres.key]: { id: 'task-1', active: false } })

        const run = yield* testLoop(hindsight, {
          input: {},
          outputs: { 'found/find': { findings: [postgres] } },
          activities
        })

        expect(proposed).toEqual([
          {
            kind: 'task',
            title: postgres.lesson,
            description: postgres.detail,
            teamId: 'app',
            key: postgres.key,
            citations: postgres.citations
          }
        ])
        expect(value(run.result)).toMatchObject({
          proposals: [{ key: postgres.key, matched: true }],
          summary: '1 recurring problem: 0 proposed, 1 added to earlier work.'
        })
      })
    ))

  it('shows the investigator earlier open findings’ keys to reuse, and a recurring problem files under its key', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { proposed, activities } = host(
          {
            ...week,
            findings: [
              { key: postgres.key, title: 'Start the test database', taskId: 'task-1', taskKey: 'KIT-9' },
              { key: 'push-rejected', title: 'Retry a rejected push' }
            ]
          },
          { [postgres.key]: { id: 'task-1', active: false } }
        )

        const run = yield* testLoop(hindsight, {
          input: {},
          outputs: { 'found/find': { findings: [postgres] } },
          activities
        })

        const prompt = run.agentLaunches[0]?.prompt ?? ''

        expect(prompt).toContain(`- ${postgres.key}: Start the test database (open Task KIT-9)`)
        expect(prompt).toContain('- push-rejected: Retry a rejected push (proposal waiting for a decision)')
        expect(proposed).toMatchObject([{ key: postgres.key }])
        expect(value(run.result).proposals).toMatchObject([{ key: postgres.key, matched: true }])
      })
    ))

  it('gives a Task from Runs in several Teams the Team read, so no proposal goes out without one', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { proposed, activities } = host({
          runs: [failed('run-1', flaky, { teamId: 'app' }), failed('run-2', flaky, { teamId: 'web' })],
          findings: []
        })

        yield* testLoop(hindsight, {
          input: { teamId: 'kit' },
          outputs: { 'found/find': { findings: [{ ...postgres, kind: 'memory' }] } },
          activities
        })

        expect(proposed).toMatchObject([{ kind: 'task', teamId: 'kit' }])
      })
    ))

  it('reports Kitman misbehaving under its own category', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const stalled = 'Run parked: the Runner lost its lease and nothing resumed it'
        const { activities } = host({ runs: [failed('run-1', stalled), failed('run-2', stalled)], findings: [] })

        const run = yield* testLoop(hindsight, {
          input: {},
          outputs: {
            'found/find': {
              findings: [
                { ...postgres, key: 'lease-lost-not-resumed', category: 'kitman', lesson: 'Resume lost leases' }
              ]
            }
          },
          activities
        })

        expect(value(run.result).proposals).toMatchObject([{ key: 'lease-lost-not-resumed', category: 'kitman' }])
        expect(run.agentLaunches[0]?.prompt).toContain('Use kitman when Kitman itself misbehaved')
      })
    ))

  it('starts no Errand or Build by default', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const quiet = yield* testLoop(hindsight, {
          input: {},
          outputs: {
            'found/find': {
              findings: [{ ...postgres, fix: { size: 'errand', words: 'Start Postgres in the test setup' } }]
            }
          },
          activities: host(week, { [postgres.key]: { id: 'task-1', active: false } }).activities
        })

        expect(quiet.childLaunches).toEqual([])
        expect(value(quiet.result)).toMatchObject({ improvements: [], notStarted: [] })
      })
    ))

  it('starts an improvement on its matched Task, most recurring first, and skips a Task a Run works on or one still proposed', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const read: TranscriptsResult = {
          runs: [failed('run-1', flaky), failed('run-2', flaky), failed('run-3', flaky)],
          findings: []
        }

        const findings = [
          {
            ...postgres,
            key: 'twice',
            citations: [point('run-1'), point('run-2')],
            fix: { size: 'build', words: 'Retry a rejected push' }
          },
          {
            ...postgres,
            key: 'thrice',
            citations: [point('run-1'), point('run-2'), point('run-3')],
            fix: { size: 'errand', words: 'Start Postgres in the test setup' }
          },
          { ...postgres, key: 'busy', fix: { size: 'errand', words: 'Busy already' } },
          { ...postgres, key: 'waiting', fix: { size: 'errand', words: 'Waits for approval' } },
          { ...postgres, key: 'known', kind: 'memory', fix: { size: 'errand', words: 'A lesson to know' } }
        ]

        const eager = yield* testLoop(hindsight, {
          input: { improvements: 1 },
          outputs: { 'found/find': { findings } },
          children: { 'improved[thrice]/improve': { status: 'opened', summary: 'Done' } },
          activities: host(read, {
            twice: { id: 'task-twice', active: false },
            thrice: { id: 'task-thrice', active: false },
            busy: { id: 'task-busy', active: true }
          }).activities
        })

        expect(eager.childLaunches).toEqual([
          {
            step: 'improved[thrice]/improve',
            loop: 'errand',
            input: { words: 'Start Postgres in the test setup', taskId: 'task-thrice' }
          }
        ])
        expect(value(eager.result)).toMatchObject({
          improvements: [{ key: 'thrice', loop: 'errand', outcome: 'opened' }],
          notStarted: [
            { key: 'twice', reason: expect.stringContaining('Only 1 improvement was asked for') },
            { key: 'busy', reason: 'A Run is already working on its Task' },
            { key: 'waiting', reason: expect.stringContaining('accept the proposal') },
            { key: 'known', reason: expect.stringContaining('Memory') }
          ]
        })
        expect(eager.visits.filter(visit => visit.step === 'improved').map(visit => visit.name)).toEqual([
          'improved[thrice]'
        ])
      })
    ))

  it('starts each chosen finding’s fix as its own entry, keyed by the finding', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const read: TranscriptsResult = { runs: [failed('run-1', flaky), failed('run-2', flaky)], findings: [] }

        const findings = [
          { ...postgres, key: 'postgres-down', fix: { size: 'errand', words: 'Start Postgres in the test setup' } },
          { ...postgres, key: 'push-rejected', fix: { size: 'build', words: 'Retry a rejected push' } }
        ]

        const run = yield* testLoop(hindsight, {
          input: { improvements: 2 },
          outputs: { 'found/find': { findings } },
          children: {
            'improved[postgres-down]/improve': { status: 'opened', summary: 'Done' },
            'improved[push-rejected]/improve': scriptedFailure('The Build failed')
          },
          activities: host(read, {
            'postgres-down': { id: 'task-postgres', active: false },
            'push-rejected': { id: 'task-push', active: false }
          }).activities
        })

        expect(run.visits.filter(visit => visit.step === 'improved').map(visit => visit.name)).toEqual([
          'improved[postgres-down]',
          'improved[push-rejected]'
        ])
        expect(run.visits.filter(visit => visit.step === 'proposed').map(visit => visit.name)).toEqual([
          'proposed[postgres-down]',
          'proposed[push-rejected]'
        ])
        expect(value(run.result).improvements).toEqual([
          { key: 'postgres-down', loop: 'errand', outcome: 'opened' },
          { key: 'push-rejected', loop: 'build', outcome: expect.stringContaining('failed:') }
        ])
      })
    ))

  it('records a Build that found nothing to change as nothing_to_do', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const read: TranscriptsResult = { runs: [failed('run-1', flaky), failed('run-2', flaky)], findings: [] }

        const run = yield* testLoop(hindsight, {
          input: { improvements: 1 },
          outputs: {
            'found/find': {
              findings: [{ ...postgres, key: 'push-rejected', fix: { size: 'build', words: 'Retry a rejected push' } }]
            }
          },
          children: {
            'improved[push-rejected]/improve': {
              status: 'nothing_to_do',
              summary: 'Already fixed on the branch',
              claims: [],
              criteria: [],
              revision: 'r0',
              tree: 'tree-r0'
            }
          },
          activities: host(read, { 'push-rejected': { id: 'task-push', active: false } }).activities
        })

        expect(value(run.result).improvements).toEqual([
          { key: 'push-rejected', loop: 'build', outcome: 'nothing_to_do' }
        ])
      })
    ))

  it('names the ChangeRequest a Build that found nothing to change left open', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const read: TranscriptsResult = { runs: [failed('run-1', flaky), failed('run-2', flaky)], findings: [] }

        const run = yield* testLoop(hindsight, {
          input: { improvements: 1 },
          outputs: {
            'found/find': {
              findings: [{ ...postgres, key: 'push-rejected', fix: { size: 'build', words: 'Retry a rejected push' } }]
            }
          },
          children: {
            'improved[push-rejected]/improve': {
              status: 'nothing_to_do',
              summary: 'Already on the target',
              claims: [],
              criteria: [],
              revision: 'r0',
              tree: 'tree-r0',
              changeRequest: { id: 'cr-9', number: '9', url: 'https://code.example/pull/9' }
            }
          },
          activities: host(read, { 'push-rejected': { id: 'task-push', active: false } }).activities
        })

        expect(value(run.result).improvements).toEqual([
          { key: 'push-rejected', loop: 'build', outcome: 'nothing_to_do: close https://code.example/pull/9' }
        ])
      })
    ))

  it('reads one Team’s Runs when given a Team, asking the host for that Team over the days asked for', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { asked, activities } = host({
          runs: [failed('run-1', flaky, { teamId: 'team-platform' })],
          findings: []
        })

        const run = yield* testLoop(hindsight, { input: { days: 14, teamId: 'team-platform' }, activities })

        expect(asked).toEqual([{ days: 14, teamId: 'team-platform' }])
        expect(run.agentLaunches).toEqual([])
        expect(value(run.result).summary).toBe('Nothing recurred: one Run settled in the last 14 days.')
      })
    ))

  it('proposes nothing and asks no agent for an empty window, saying so in one line', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { proposed, activities } = host({ runs: [], findings: [] })

        const run = yield* testLoop(hindsight, { input: {}, activities })

        expect(run.result).toEqual(
          Exit.succeed({
            summary: 'Nothing recurred: no Run settled in the last 7 days.',
            proposals: [],
            leftOut: [],
            improvements: [],
            notStarted: []
          })
        )
        expect(run.agentLaunches).toEqual([])
        expect(proposed).toEqual([])
      })
    ))
})
