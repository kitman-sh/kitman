import { describe, expect, it } from 'bun:test'
import { testLoop } from '@kitman-sh/sdk/loop'
import * as RuntimeType from '@kitman/core/runtime-type'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import { BuildInput } from './build'
import fileTasks, { FileTasksInput } from './file-tasks'
import research from './research'

const report = {
  title: 'Which queue should replace the cron poller?',
  summary: 'Postgres LISTEN/NOTIFY covers our volume; a broker adds an operation we do not need.',
  findings: [
    {
      finding: 'NOTIFY payloads are capped at 8000 bytes, so events carry ids, not bodies.',
      basis: 'read',
      sources: ['https://www.postgresql.org/docs/current/sql-notify.html']
    },
    {
      finding: 'The poller wakes every 30s and reads 40 rows on average.',
      basis: 'observed',
      sources: ['apps/worker/src/poller.ts:12']
    }
  ],
  sources: ['https://www.postgresql.org/docs/current/sql-notify.html', 'apps/worker/src/poller.ts:12'],
  unreached: [],
  openQuestions: ['Does the outbox need ordering across Workspaces?'],
  nextSteps: ['Replace the poller with a LISTEN loop behind the outbox.']
}

const supported = { supported: true, gaps: [] }

/** Records what the host was asked to store and post. */
const host = () => {
  const stored: { readonly kind: string; readonly title: string; readonly text: string; readonly data?: unknown }[] = []
  const notes: { readonly text: string; readonly artifactId?: string | undefined }[] = []

  return {
    stored,
    notes,
    activities: {
      artifact: {
        run: (request: (typeof stored)[number]) =>
          Effect.sync(() => {
            stored.push(request)

            return { artifactId: `artifact-${stored.length}` }
          })
      },
      note: { run: (request: (typeof notes)[number]) => Effect.sync(() => void notes.push(request)) }
    }
  }
}

const value = <A>(result: Exit.Exit<A, unknown>) => {
  if (!Exit.isSuccess(result)) throw new Error(`Research failed: ${String(result.cause)}`)

  return result.value
}

describe('research', () => {
  it('investigates with the investigation Outcome, reading the repository when there is one', () => {
    expect(research.outcome).toBe('investigation')
    expect(research.checkout).toBe('read')
    expect(research.when).toBeUndefined()
  })

  it('attaches a reviewed report that marks each finding observed, read or inferred, and posts its summary', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { stored, notes, activities } = host()

        const run = yield* testLoop(research, {
          input: { taskId: 'task-1' },
          outputs: { 'researched/research': report, 'researchReviewed/review': supported },
          activities
        })

        expect(run.result).toEqual(Exit.succeed({ reportArtifactId: 'artifact-1', gaps: [], unreached: [] }))
        expect(run.steps.map(step => step.name)).toEqual([
          'researched/research',
          'researchReviewed/review',
          'report',
          'summary'
        ])
        expect(run.agentLaunches.map(launch => [launch.step, launch.agent])).toEqual([
          ['researched/research', 'researcher'],
          ['researchReviewed/review', 'reviewer']
        ])
        expect(run.agentLaunches[0]?.prompt).toContain('`research` skill')
        expect(run.agentLaunches[0]?.prompt).toContain('You may run things to reproduce behaviour')
        expect(stored).toEqual([
          { kind: 'research_report', title: report.title, text: expect.any(String), data: report }
        ])
        expect(stored[0]?.text).toContain('(read)\n  - https://www.postgresql.org/docs/current/sql-notify.html')
        expect(stored[0]?.text).toContain('(observed)\n  - apps/worker/src/poller.ts:12')
        expect(stored[0]?.text).not.toContain('## Gaps')
        expect(notes).toEqual([{ text: report.summary, artifactId: 'artifact-1' }])
      })
    ))

  it('runs from words alone', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { notes, activities } = host()

        const run = yield* testLoop(research, {
          input: { words: 'Which queue should replace the cron poller?' },
          outputs: { 'researched/research': report, 'researchReviewed/review': supported },
          activities
        })

        expect(value(run.result)).toMatchObject({ reportArtifactId: 'artifact-1' })
        // With no Task there is no thread to post to: the report is the result.
        expect(notes).toEqual([])
        expect(run.agentLaunches[0]?.prompt).toContain('Which queue should replace the cron poller?')
        expect(run.agentLaunches[0]?.prompt).not.toContain('this Task asks')
      })
    ))

  it('refuses a Run with neither words nor a Task', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* testLoop(research, { input: {}, activities: host().activities })

        expect(Exit.isFailure(run.result)).toBe(true)
        expect(run.steps).toEqual([])
      })
    ))

  it('refuses a finding without a basis, and a report that cites no sources', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { stored, activities } = host()
        const unmarked = report.findings.map(({ finding, sources }) => ({ finding, sources }))

        for (const bad of [
          { ...report, sources: [] },
          { ...report, findings: unmarked }
        ]) {
          const run = yield* testLoop(research, {
            input: { taskId: 'task-1' },
            outputs: { 'researched/research': bad },
            activities
          })

          expect(Exit.isFailure(run.result)).toBe(true)
          expect(run.steps.map(step => step.name)).toEqual(['researched/research'])
        }

        expect(stored).toEqual([])
      })
    ))

  it('sends an unsupported conclusion back once with its gaps, and accepts the second pass', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { stored, activities } = host()
        const gap = 'The 40 rows average comes from one run'

        const run = yield* testLoop(research, {
          input: { taskId: 'task-1' },
          outputs: {
            'researched/research': report,
            'researchReviewed/review': { supported: false, gaps: [gap] },
            'researched#2/research': report,
            'researchReviewed#2/review': supported
          },
          activities
        })

        expect(value(run.result)).toMatchObject({ gaps: [] })
        expect(run.steps.map(step => step.name)).toEqual([
          'researched/research',
          'researchReviewed/review',
          'researched#2/research',
          'researchReviewed#2/review',
          'report',
          'summary'
        ])
        expect(run.agentLaunches.find(launch => launch.step === 'researched#2/research')?.prompt).toContain(`- ${gap}`)
        expect(stored[0]?.text).not.toContain('## Gaps')
      })
    ))

  it('ships a conclusion still unsupported after one more pass with its gaps stated', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { stored, activities } = host()
        const unsupported = { supported: false, gaps: ['The 40 rows average comes from one run'] }

        const run = yield* testLoop(research, {
          input: { taskId: 'task-1' },
          outputs: {
            'researched/research': report,
            'researchReviewed/review': unsupported,
            'researched#2/research': report,
            'researchReviewed#2/review': unsupported
          },
          activities
        })

        expect(value(run.result)).toMatchObject({ gaps: unsupported.gaps })
        expect(run.steps.filter(step => step.name.startsWith('researched'))).toHaveLength(2)
        expect(stored[0]?.text).toContain('## Gaps')
        expect(stored[0]?.text).toContain('- The 40 rows average comes from one run')
      })
    ))

  it('offers filing the next steps as Tasks and building a proposed fix, from the settled Output', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const tickets = [
          {
            key: 'listen',
            title: 'Replace the poller',
            body: 'A LISTEN loop',
            promise: 'The worker wakes on NOTIFY',
            outOfScope: ['The outbox'],
            acceptanceCriteria: [],
            blockedBy: []
          }
        ]

        const fix = { words: 'Wake the worker on NOTIFY instead of every 30s', outcome: 'bug' }

        const run = yield* testLoop(research, {
          input: { taskId: 'task-1' },
          outputs: {
            'researched/research': { ...report, fix, nextStepTasks: { tickets } },
            'researchReviewed/review': supported
          },
          activities: host().activities
        })

        const settled = value(run.result)

        expect(settled).toMatchObject({ fix, nextStepTasks: { tickets } })
        expect(research.offers).toEqual([
          { id: 'file-next-steps', title: 'File next steps as Tasks', loop: 'file-tasks', from: 'nextStepTasks' },
          { id: 'build-fix', title: 'Build the fix', loop: 'build', from: 'fix' }
        ])
        // A taken offer gives the offered Loop the fields of that Output object it declares.
        expect(FileTasksInput.fields).toHaveProperty('tickets')
        expect(FileTasksInput.fields).toHaveProperty('repoBindingId')
        expect(BuildInput.fields).toHaveProperty('words')
        expect(BuildInput.fields).toHaveProperty('outcome')

        const filedFor: (string | undefined)[] = []

        const filed = yield* testLoop(fileTasks, {
          // The offer carries the Research Run's repository.
          input: RuntimeType.toJsonValue({ ...settled.nextStepTasks, repoBindingId: 'repo-1' }),
          outputs: { 'plan-review': { concerns: [] } },
          activities: {
            createTasks: {
              run: request =>
                Effect.sync(() => {
                  filedFor.push(...request.tickets.map(({ repoBindingId }) => repoBindingId))

                  return { tasks: request.tickets.map(({ key }) => ({ key, taskId: `task-${key}` })) }
                })
            }
          }
        })

        expect(value(filed.result).tasks).toEqual([{ key: 'listen', taskId: 'task-listen' }])
        expect(filedFor).toEqual(['repo-1'])
      })
    ))

  it('refuses next steps without the scope File Tasks requires, and asks the researcher for it', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const tickets = [
          { key: 'listen', title: 'Replace the poller', body: 'A LISTEN loop', acceptanceCriteria: [], blockedBy: [] }
        ]

        const run = yield* testLoop(research, {
          input: { taskId: 'task-1' },
          outputs: {
            'researched/research': { ...report, nextStepTasks: { tickets } },
            'researchReviewed/review': supported
          },
          activities: host().activities
        })

        expect(Exit.isFailure(run.result)).toBe(true)
        expect(run.agentLaunches[0]?.prompt).toContain('`promise`')
        expect(run.agentLaunches[0]?.prompt).toContain('`outOfScope`')
      })
    ))

  it('tells the researcher to extend an earlier report on the same question', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* testLoop(research, {
          input: { taskId: 'task-1' },
          outputs: { 'researched/research': report, 'researchReviewed/review': supported },
          activities: host().activities
        })

        // The brief carries the Task's earlier Runs' artifacts (taskArtifacts); the prompt says to build on them.
        expect(run.agentLaunches[0]?.prompt).toContain('extend it')
      })
    ))

  it('states each source it could not reach in the report and the Output', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { stored, activities } = host()
        const unreached = [{ source: 'Grafana dashboards', tried: 'No token on the Runner' }]

        const run = yield* testLoop(research, {
          input: { taskId: 'task-1' },
          outputs: { 'researched/research': { ...report, unreached }, 'researchReviewed/review': supported },
          activities
        })

        expect(value(run.result)).toMatchObject({ unreached: ['Grafana dashboards'] })
        expect(stored[0]?.text).toContain('## Out of reach\n\n- Grafana dashboards: No token on the Runner')
      })
    ))
})
