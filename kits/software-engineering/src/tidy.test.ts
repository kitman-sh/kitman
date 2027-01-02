import { describe, expect, it } from 'bun:test'
import { testLoop, type ChangeRequestResult, type Finding, type VerifyResult } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import { loops } from './index'
import tidy from './tidy'

const check = (name: string, status: 'passed' | 'failed') => ({
  name,
  command: `bun run ${name}`,
  status,
  preExisting: false,
  durationMs: 900,
  evidenceId: `evidence-${name}-${status}`
})

const verified = (revision: string, status: 'passed' | 'failed' = 'passed'): VerifyResult => ({
  revision,
  tree: `tree-${revision}`,
  passed: status === 'passed',
  checks: [check('test', status)]
})

const review = (findings: readonly { readonly severity: Finding['severity']; readonly line: number }[] = []) => ({
  findings: findings.map(({ severity, line }) => ({
    id: `src/orders.ts:${line}`,
    severity,
    file: 'src/orders.ts',
    line,
    detail: `Changed behaviour at ${line}`,
    seats: ['correctness']
  })),
  summary: 'Reviewed.',
  dropped: [],
  followUps: [],
  verdicts: [],
  blocking: findings.some(entry => entry.severity !== 'minor'),
  artifactId: 'findings'
})

/** Records the ChangeRequests the Activity was asked to open. */
const host = () => {
  const opened: { readonly title: string; readonly body: string }[] = []

  return {
    opened,
    activities: {
      changeRequest: {
        run: (request: (typeof opened)[number]) =>
          Effect.sync((): ChangeRequestResult => {
            opened.push(request)

            return {
              id: `cr-${opened.length}`,
              number: String(opened.length),
              url: `https://code.example/acme/app/pull/${opened.length}`
            }
          })
      }
    }
  }
}

const improved = {
  improved: true,
  hint: 'architecture',
  title: 'Move order totals into the Order module',
  summary: 'Totals were computed in three handlers',
  claims: ['Behaviour is unchanged']
}

const candidate = {
  title: 'Move order totals into the Order module',
  words: 'Compute totals in Order, not in the three handlers',
  hint: 'architecture',
  worth: 'Three handlers drift apart on rounding.'
}

const survey = (
  candidates: readonly (typeof candidate)[] = [candidate],
  questions: readonly { question: string; recommended: string; why: string }[] = []
) => ({
  report: '# Tidy report\n\nTotals live in three handlers.',
  candidates,
  questions
})

const value = <A>(result: Exit.Exit<A, unknown>) => {
  if (!Exit.isSuccess(result)) throw new Error(`Tidy failed: ${String(result.cause)}`)

  return result.value
}

describe('tidy', () => {
  it('tidies only a Build’s area, reviews it once for preserved behaviour, and opens one ChangeRequest', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, activities } = host()

        const run = yield* testLoop(tidy, {
          input: { revision: 'build-head', branch: 'main' },
          outputs: { 'tidied/tidy': improved },
          verifications: { 'verify:base': verified('build-head'), verify: verified('r1') },
          children: { review: review([{ severity: 'minor', line: 4 }]) },
          activities
        })

        expect(value(run.result)).toEqual({
          status: 'opened',
          summary: improved.summary,
          changeRequest: { id: 'cr-1', number: '1', url: 'https://code.example/acme/app/pull/1' },
          settled: true,
          unsettled: []
        })
        expect(run.steps.map(step => step.name)).toEqual([
          'tidied/tidy',
          'verify:base',
          'verify',
          'review',
          'opened/change-request',
          'opened/write-back'
        ])
        expect(run.agentLaunches[0]?.prompt).toContain('git diff $(git merge-base origin/main build-head) build-head')
        expect(run.agentLaunches[0]?.prompt).toContain('Hints, not a sequence')
        expect(run.childLaunches).toMatchObject([
          { step: 'review', input: { base: 'build-head', head: 'r1', outcome: 'refactor' } }
        ])
        expect(opened).toHaveLength(1)
      })
    ))

  it('tells its review which tests verify never ran', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { activities } = host()

        const skipping: VerifyResult = {
          ...verified('r1'),
          checks: [{ ...check('test', 'passed'), newNotRun: ['orders.test.ts > rounds totals'] }]
        }

        const run = yield* testLoop(tidy, {
          input: { revision: 'build-head', branch: 'main' },
          outputs: { 'tidied/tidy': improved },
          verifications: { 'verify:base': verified('build-head'), verify: skipping },
          children: { review: review() },
          activities
        })

        expect(run.childLaunches[0]?.input).toMatchObject({
          notRun: [
            'test skipped 1 new test on the tree tree-r1, so verify never ran them: orders.test.ts > rounds totals'
          ]
        })
      })
    ))

  it('ships what the review left unsettled instead of changing code after it', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, activities } = host()

        const run = yield* testLoop(tidy, {
          input: { revision: 'build-head' },
          outputs: { 'tidied/tidy': improved },
          verifications: { 'verify:base': verified('build-head'), verify: verified('r1', 'failed') },
          children: { review: review([{ severity: 'major', line: 9 }]) },
          activities
        })

        expect(value(run.result)).toMatchObject({ status: 'opened', settled: false })
        expect(run.agentLaunches.map(launch => launch.step)).toEqual(['tidied/tidy'])
        expect(opened).toHaveLength(1)
      })
    ))

  it('lists what the review found in an out-of-scope case, settled', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, activities } = host()

        const findings = review([{ severity: 'major', line: 9 }]).findings.map(finding => ({
          ...finding,
          item: 'SAML'
        }))

        const run = yield* testLoop(tidy, {
          input: { revision: 'build-head' },
          outputs: { 'tidied/tidy': improved },
          verifications: { 'verify:base': verified('build-head'), verify: verified('r1') },
          children: { review: { ...review([]), outOfScopeFindings: findings } },
          activities
        })

        expect(value(run.result)).toMatchObject({ status: 'opened', settled: true, unsettled: [] })
        expect(opened[0]?.body).toContain(
          `## Out of scope\n\n- ${findings[0]?.id} (${findings[0]?.severity}): ${findings[0]?.detail} (Out of scope: SAML)`
        )
      })
    ))

  it('ends quietly, with no ChangeRequest and no Question, when nothing is worth changing', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, activities } = host()

        const pass = yield* testLoop(tidy, {
          input: { revision: 'build-head' },
          outputs: { 'tidied/tidy': { improved: false, summary: 'The modules are already deep', claims: [] } },
          activities
        })

        expect(value(pass.result)).toEqual({ status: 'nothing_worth_it', summary: 'The modules are already deep' })
        expect(pass.steps.map(step => step.name)).toEqual(['tidied/tidy'])

        const surveyed = yield* testLoop(tidy, { input: {}, outputs: { 'surveyed/survey': survey([]) }, activities })

        expect(value(surveyed.result)).toMatchObject({ status: 'nothing_worth_it', reportArtifactId: 'Tidy report' })
        expect(surveyed.steps.map(step => step.kind)).not.toContain('ask')
        expect(opened).toEqual([])
      })
    ))

  it('surveys when started by hand, reports, and offers Plan it, Tidy the top one now, or Done', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, activities } = host()

        const run = yield* testLoop(tidy, {
          input: { words: 'src/orders' },
          outputs: { 'surveyed/survey': survey() },
          answers: { chosen: 'done' },
          activities
        })

        expect(value(run.result)).toEqual({
          status: 'reported',
          summary: `Top: ${candidate.title}`,
          reportArtifactId: 'Tidy report'
        })
        expect(run.questions[0]?.decision?.options?.map(option => option.id)).toEqual([
          'plan_it',
          'tidy_top_now',
          'done'
        ])
        expect(run.questions[0]?.decision?.blocks).toHaveLength(1)
        expect(run.steps.map(step => step.name)).toEqual(['surveyed/survey', 'report', 'chosen'])
        expect(run.agentLaunches[0]).toMatchObject({ agent: 'surveyor', skill: 'improve-codebase-architecture' })
        expect(run.agentLaunches[0]?.prompt).toContain('this area: src/orders')
        expect(run.agentLaunches[0]?.prompt).toContain('keep it on the Run with attach_file and cite it as htmlReport')
        expect(opened).toEqual([])
      })
    ))

  it('keeps the HTML report the surveyor attached with the stored report', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const stored: { readonly files?: readonly { readonly id: string }[] | undefined }[] = []

        yield* testLoop(tidy, {
          input: {},
          outputs: { 'surveyed/survey': { ...survey(), htmlReport: { runFile: 'file-report' } } },
          answers: { chosen: 'done' },
          activities: {
            artifact: {
              run: request =>
                Effect.sync(() => {
                  stored.push(request)

                  return { artifactId: request.title }
                })
            }
          }
        })

        expect(stored.map(request => request.files)).toEqual([[{ id: 'file-report' }]])
      })
    ))

  it('asks only what the code cannot tell, then surveys again with the answers', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* testLoop(tidy, {
          input: {},
          outputs: {
            'surveyed/survey': survey(
              [],
              [{ question: 'Is the legacy importer still used?', recommended: 'Yes', why: 'It is still wired in.' }]
            ),
            'surveyed/survey:answered': survey()
          },
          answers: {
            'surveyed/question:1': JSON.stringify({ answer: 'No, it was retired in March' }),
            chosen: 'done'
          },
          activities: host().activities
        })

        expect(value(run.result)).toMatchObject({ status: 'reported' })
        expect(run.questions[0]?.decision?.options?.map(option => option.id)).toEqual(['use_assumed', 'go_by_code'])
        expect(run.agentLaunches[1]?.prompt).toContain('Is the legacy importer still used? No, it was retired in March')
      })
    ))

  it('answers per-finding survey questions by option id, keeping their order and names', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* testLoop(tidy, {
          input: {},
          outputs: {
            'surveyed/survey': survey(
              [],
              [
                { question: 'Is the legacy importer still used?', recommended: 'Yes', why: 'It is still wired in.' },
                { question: 'Keep the v1 endpoint?', recommended: 'No', why: 'Traffic dropped to zero.' }
              ]
            ),
            'surveyed/survey:answered': survey()
          },
          answers: {
            'surveyed/question:1': 'use_assumed',
            'surveyed/question:2': 'go_by_code',
            chosen: 'done'
          },
          activities: host().activities
        })

        expect(run.questions.slice(0, 2).map(question => question.step)).toEqual([
          'surveyed/question:1',
          'surveyed/question:2'
        ])
        expect(run.agentLaunches[1]?.prompt).toContain('Is the legacy importer still used? Yes')
        expect(run.agentLaunches[1]?.prompt).toContain('Keep the v1 endpoint? No answer; go by the code.')
      })
    ))

  it('hands the report to Plan, or tidies the top one now', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const planned = yield* testLoop(tidy, {
          input: {},
          outputs: { 'surveyed/survey': survey() },
          answers: { chosen: 'plan_it' },
          children: {
            plan: {
              title: 'Tidy orders',
              outOfScope: [],
              afterMerge: [],
              rejected: [],
              implemented: false,
              tickets: [],
              deliveries: []
            }
          },
          activities: host().activities
        })

        expect(value(planned.result)).toMatchObject({ status: 'planned' })
        expect(planned.childLaunches).toMatchObject([
          { step: 'plan', loop: 'plan', input: { words: expect.stringContaining(candidate.words) } }
        ])

        const { opened, activities } = host()

        const now = yield* testLoop(tidy, {
          input: {},
          outputs: {
            'surveyed/survey': survey(),
            sync: { status: 'merged', settled: [] },
            'tidied/tidy': improved
          },
          answers: { chosen: 'tidy_top_now' },
          verifications: { verify: verified('r1') },
          children: { review: review() },
          activities
        })

        expect(value(now.result)).toMatchObject({ status: 'opened', reportArtifactId: 'Tidy report' })
        expect(now.agentLaunches.map(launch => launch.step)).toEqual(['surveyed/survey', 'sync', 'tidied/tidy'])
        expect(now.agentLaunches[2]?.prompt).toContain(candidate.words)
        expect(opened).toHaveLength(1)
      })
    ))

  it('is in the default Kit in place of code-quality and code-quality-pass', () => {
    expect(Object.keys(loops)).toContain('tidy')
    expect(Object.keys(loops)).not.toContain('code-quality')
    expect(Object.keys(loops)).not.toContain('code-quality-pass')
  })
})
