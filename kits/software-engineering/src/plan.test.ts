import { describe, expect, it } from 'bun:test'
import {
  OutputInvalid,
  QuestionRefused,
  scriptedFailure,
  testLoop,
  type ChangeRequestResult,
  type CreateTasksRequest,
  type IntegrationBranchRequest,
  type MergeChangeRequestRequest,
  type MergeResult,
  PlanApproval,
  UnattendedPlanApproval,
  planReviewAnswer,
  type TestLoopScript
} from '@kitman-sh/sdk/loop'
import { planQuotePlace } from '@kitman/core/plan-review'
import * as RuntimeType from '@kitman/core/runtime-type'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import plan from './plan'

const ticket = (key: string, blockedBy: readonly string[] = [], repoBindingId?: string) => ({
  key,
  title: `Build ${key}`,
  body: `What ${key} needs`,
  promise: `${key} is built`,
  outOfScope: [`Everything but ${key}`],
  acceptanceCriteria: [`${key} works`],
  blockedBy,
  ...(repoBindingId === undefined ? undefined : { repoBindingId })
})

const drafted = (tickets: readonly ReturnType<typeof ticket>[], title = 'Single sign-on') => ({
  title,
  spec: `# ${title}\n\nAdmins sign in with SSO.`,
  tickets,
  outOfScope: ['SAML', 'Self-service sign-up'],
  afterMerge: []
})

const noneMet = { alreadyMet: [] }

const noConcerns = { concerns: [] }

/** Plan reviews that find nothing, and a base that meets none of the first revision's criteria. */
const planned = {
  ...Object.fromEntries(Array.from({ length: 8 }, (_, index) => [`plan-review:${index + 1}`, noConcerns])),
  'criteria-check:1': noneMet
}

const built = (key: string): ChangeRequestResult => ({
  id: `cr-${key}`,
  number: key,
  url: `https://code.example/acme/app/pull/${key}`
})

const buildOutput = (key: string) => ({
  changeRequest: built(key),
  revision: `r-${key}`,
  tree: `tree-${key}`,
  settled: true,
  unsettled: [],
  rounds: 1,
  stopped: 'settled',
  criteria: [],
  next: { changeRequestId: `cr-${key}` }
})

/**
 * Kitman's side of Implement now: integration heads that move as ChangeRequests merge, and the delivered ones. A
 * ChangeRequest in `conflicts` conflicts once, and one in `held` is held back by the forge once.
 */
const host = (conflicts: readonly string[] = [], held: readonly string[] = []) => {
  let merges = 0
  const opened: { readonly title: string; readonly body: string; readonly integration?: string | undefined }[] = []
  const created: (readonly string[])[] = []
  const projects: (string | undefined)[] = []
  const building: ('builds' | 'releases' | undefined)[] = []
  const planReviewed: boolean[] = []
  const merging: (typeof MergeChangeRequestRequest.Type)[] = []
  const conflicting = new Set(conflicts)
  const holding = new Set(held)

  return {
    opened,
    created,
    projects,
    building,
    planReviewed,
    merging,
    activities: {
      createTasks: {
        run: (request: typeof CreateTasksRequest.Type) =>
          Effect.sync(() => {
            created.push(request.tickets.map(entry => entry.key))
            projects.push(request.projectId)
            planReviewed.push(request.planReviewed === true)
            building.push(request.builds === true ? 'builds' : request.releases === true ? 'releases' : undefined)

            return { tasks: request.tickets.map(entry => ({ key: entry.key, taskId: `task-${entry.key}` })) }
          })
      },
      integrationBranch: {
        run: (request: typeof IntegrationBranchRequest.Type) =>
          Effect.succeed({
            repoBindingId: request.repoBindingId ?? 'repo-a',
            branch: 'kitman/PLAN-1/integration',
            revision: `head-${merges}`
          })
      },
      mergeChangeRequest: {
        run: (request: typeof MergeChangeRequestRequest.Type) =>
          Effect.sync((): MergeResult => {
            merging.push(request)

            if (conflicting.delete(request.changeRequestId)) return { status: 'conflict', reason: 'conflicts' }

            if (holding.delete(request.changeRequestId)) return { status: 'conflict', reason: 'not_ready' }
            merges += 1

            return { status: 'merged', revision: `head-${merges}` }
          })
      },
      changeRequest: {
        run: (request: (typeof opened)[number]) =>
          Effect.sync(() => {
            opened.push(request)

            return built(`final-${opened.length}`)
          })
      }
    }
  }
}

/** Each revision a Plan Run can reach, approved. */
const approvals = Object.fromEntries(Array.from({ length: 8 }, (_, index) => [`review:${index + 1}`, PlanApproval]))

/** A Plan Run whose every revision a person approves, unless the script answers its review itself. */
const planLoop = (script: TestLoopScript) => testLoop(plan, { ...script, answers: { ...approvals, ...script.answers } })

const builds = (run: { readonly childLaunches: readonly { readonly step: string; readonly input: unknown }[] }) =>
  run.childLaunches.map(launch => [launch.step, RuntimeType.toJsonValue(launch.input)] as const)

describe('plan', () => {
  it('carries the plan’s out-of-scope list in its Output and its stored spec', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const stored: { readonly kind: string; readonly data?: unknown }[] = []

        const run = yield* planLoop({
          input: { words: 'add SSO to the admin app' },
          outputs: { ...planned, plan: drafted([ticket('api')]) },
          answers: { 'next:1': 'Finish' },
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

        expect(Exit.isSuccess(run.result) && run.result.value.outOfScope).toEqual(['SAML', 'Self-service sign-up'])
        expect(stored.find(entry => entry.kind === 'plan_spec')?.data).toEqual({
          outOfScope: ['SAML', 'Self-service sign-up']
        })
      })
    ))

  it('grills, stores the spec and tickets, and builds the tickets in waves when told to implement', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, created, building, activities } = host()
        const tickets = [ticket('api'), ticket('web', ['api']), ticket('docs', [], 'repo-b')]

        const script = {
          input: { words: 'add SSO to the admin app' },
          outputs: { ...planned, plan: drafted(tickets) },
          answers: { 'next:1': 'Implement now' },
          children: {
            'build:api': buildOutput('api'),
            'build:web': buildOutput('web'),
            'build:docs': buildOutput('docs')
          },
          activities
        }

        const run = yield* planLoop(script)

        expect(Exit.isSuccess(run.result)).toBe(true)
        expect(run.agentLaunches.map(({ step, agent }) => ({ step, agent }))).toEqual([
          { step: 'plan', agent: 'planner' },
          { step: 'plan-review:1', agent: 'plan-reviewer' },
          { step: 'criteria-check:1', agent: 'reviewer' }
        ])
        expect(run.steps.filter(step => step.kind === 'artifact').map(step => step.name)).toEqual([
          'spec',
          'tickets',
          'document'
        ])
        expect(created).toEqual([['api', 'web', 'docs']])
        // Plan builds them itself, so pickup leaves them alone.
        expect(building).toEqual(['builds'])
        // Wave 1 starts both repositories' Builds from their integration heads at once; web waits for api's merge.
        expect(builds(run)).toEqual([
          [
            'build:api',
            {
              taskId: 'task-api',
              repoBindingId: 'repo-a',
              branch: 'kitman/PLAN-1/integration',
              revision: 'head-0',
              land: false
            }
          ],
          [
            'build:docs',
            {
              taskId: 'task-docs',
              repoBindingId: 'repo-b',
              branch: 'kitman/PLAN-1/integration',
              revision: 'head-0',
              land: false
            }
          ],
          [
            'build:web',
            {
              taskId: 'task-web',
              repoBindingId: 'repo-a',
              branch: 'kitman/PLAN-1/integration',
              revision: 'head-2',
              land: false
            }
          ]
        ])
        expect(opened.map(entry => entry.integration)).toEqual(['repo-a', 'repo-b'])
        expect(opened[0]?.body).toContain('[Build api](https://code.example/acme/app/pull/api)')
        expect(opened[0]?.body).toContain('[Build web](https://code.example/acme/app/pull/web)')
        expect(Exit.isSuccess(run.result) && run.result.value.tickets.map(entry => entry.status)).toEqual([
          'merged',
          'merged',
          'merged'
        ])

        const replayed = yield* planLoop({ ...script, journal: run.journal })

        expect(replayed.activities).toEqual([])
        expect(opened).toHaveLength(2)
      })
    ))

  it('offers no tracker to offload the tickets to', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* planLoop({
          input: { words: 'add SSO to the admin app' },
          outputs: { ...planned, plan: drafted([ticket('api')]) },
          answers: { 'next:1': 'Offload to tracker' }
        })

        expect(Exit.isFailure(run.result) && Exit.findErrorOption(run.result)).toMatchObject({
          value: expect.any(QuestionRefused)
        })
        expect(plan.capabilities).not.toContain('file_issues')
      })
    ))

  it('files the tickets as Tasks with their blockers, then finishes by default without building them', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { created, building, activities } = host()

        const run = yield* planLoop({
          input: { words: 'add SSO to the admin app' },
          outputs: { ...planned, plan: drafted([ticket('api'), ticket('web', ['api'])]) },
          answers: { 'next:1': 'File as Tasks' },
          activities
        })

        // Filed Tasks wait while the Plan could still build them, then are left for pickup to start.
        expect(created).toEqual([
          ['api', 'web'],
          ['api', 'web']
        ])
        expect(building).toEqual(['builds', 'releases'])
        expect(run.steps.map(step => step.name).filter(name => name.endsWith('-tasks'))).toEqual(['release-tasks'])
        expect(run.result).toEqual(
          Exit.succeed({
            title: 'Single sign-on',
            outOfScope: ['SAML', 'Self-service sign-up'],
            afterMerge: [],
            rejected: [],
            implemented: false,
            tickets: [],
            deliveries: [],
            tasks: [
              { key: 'api', taskId: 'task-api' },
              { key: 'web', taskId: 'task-web' }
            ]
          })
        )
        expect(run.childLaunches).toEqual([])
      })
    ))

  it('refines the plan from the words given, and finishes without building', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { activities } = host()
        const stored: { readonly kind: string; readonly text: string }[] = []

        const artifact = {
          run: (request: (typeof stored)[number]) =>
            Effect.sync(() => {
              stored.push(request)

              return { artifactId: `artifact-${stored.length}` }
            })
        }

        const run = yield* planLoop({
          input: { words: 'add SSO to the admin app' },
          outputs: {
            ...planned,
            plan: drafted([ticket('api')]),
            'refine-plan:1': drafted([ticket('login'), ticket('logout', ['login'])], 'Single sign-on, split'),
            'criteria-check:2': noneMet
          },
          answers: {
            'next:1': 'Refine',
            'refine:1': 'Split the API ticket into login and logout',
            'next:2': 'Finish'
          },
          activities: { ...activities, artifact }
        })

        expect(run.result).toEqual(
          Exit.succeed({
            title: 'Single sign-on, split',
            outOfScope: ['SAML', 'Self-service sign-up'],
            afterMerge: [],
            rejected: [],
            implemented: false,
            tickets: [],
            deliveries: []
          })
        )
        expect(run.agentLaunches.map(launch => [launch.step, launch.agent])).toEqual([
          ['plan', 'planner'],
          ['plan-review:1', 'plan-reviewer'],
          ['criteria-check:1', 'reviewer'],
          ['refine-plan:1', 'planner'],
          ['plan-review:2', 'plan-reviewer'],
          ['criteria-check:2', 'reviewer']
        ])
        expect(run.steps.filter(step => step.kind === 'artifact').map(step => step.name)).toEqual([
          'spec',
          'tickets',
          'document',
          'spec:1',
          'tickets:1',
          'document:1',
          'changes:1'
        ])
        expect(stored.find(entry => entry.kind === 'plan_changes')?.text).toBe(
          [
            'Asked: Split the API ticket into login and logout',
            '- Added login: Build login',
            '- Added logout: Build logout',
            '- Removed api: Build api',
            '- Changed the spec',
            '- Renamed the plan from "Single sign-on"'
          ].join('\n')
        )
        expect(run.childLaunches).toEqual([])
      })
    ))

  it('revises a plan with concerns once and checks it again before a person is asked', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const stored: { readonly kind: string; readonly text: string }[] = []

        const run = yield* planLoop({
          input: { words: 'add SSO to the admin app' },
          outputs: {
            ...planned,
            plan: drafted([ticket('api')]),
            'plan-review:1': {
              concerns: [
                { ticket: 'api', concern: 'Login and logout are two promises' },
                { concern: 'No ticket says which provider to use' }
              ]
            },
            'plan-review:1:revise': { ...drafted([ticket('login'), ticket('logout', ['login'])]), declined: [] },
            'plan-review:1:recheck': noConcerns
          },
          answers: { 'next:1': 'Finish' },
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

        expect(Exit.isSuccess(run.result)).toBe(true)
        expect(run.agentLaunches.map(launch => [launch.step, launch.agent])).toEqual([
          ['plan', 'planner'],
          ['plan-review:1', 'plan-reviewer'],
          ['plan-review:1:revise', 'planner'],
          ['plan-review:1:recheck', 'plan-reviewer'],
          ['criteria-check:1', 'reviewer']
        ])

        const prompt = (step: string) => run.agentLaunches.find(launch => launch.step === step)?.prompt

        expect(prompt('plan-review:1')).toContain('### api: Build api')
        expect(prompt('plan-review:1')).toContain('200k')
        expect(prompt('plan-review:1:revise')).toContain('c1, on api: Login and logout are two promises')
        expect(prompt('plan-review:1:revise')).toContain('c2: No ticket says which provider to use')
        expect(prompt('plan-review:1:revise')).toContain('add SSO to the admin app')
        expect(prompt('plan-review:1:recheck')).toContain('### logout: Build logout')
        expect(prompt('plan-review:1:recheck')).toContain('c1, on api: Login and logout are two promises')

        const names = run.steps.map(step => step.name)

        expect(names.indexOf('plan-review:1:recheck')).toBeLessThan(names.indexOf('document'))
        expect(names.indexOf('document')).toBeLessThan(names.indexOf('review:1'))

        // The person sees the revised plan, as its first revision, with nothing left in dispute.
        const documents = stored.filter(entry => entry.kind === 'plan_document')

        expect(documents).toHaveLength(1)
        expect(documents[0]?.text).toContain('### login: Build login')
        expect(documents[0]?.text).not.toContain('Still disputed')
        expect(run.questions[0]).toEqual({ step: 'review:1', prompt: expect.not.stringContaining('disputes') })
      })
    ))

  it('asks a person about a plan with no concerns after one check', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* planLoop({
          input: { words: 'add SSO' },
          outputs: { ...planned, plan: drafted([ticket('api')]) },
          answers: { 'next:1': 'Finish' }
        })

        expect(Exit.isSuccess(run.result)).toBe(true)
        expect(run.agentLaunches.map(launch => launch.step)).toEqual(['plan', 'plan-review:1', 'criteria-check:1'])
        expect(run.questions.map(question => question.step)).toEqual(['review:1', 'next:1'])
      })
    ))

  it('shows what the reviewer still disputes with the plan, and why the planner did not act on it', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const stored: { readonly kind: string; readonly text: string }[] = []

        const run = yield* testLoop(plan, {
          input: { words: 'add SSO' },
          outputs: {
            ...planned,
            plan: drafted([ticket('api'), ticket('web', ['api'])]),
            'plan-review:1': { concerns: [{ ticket: 'api', concern: 'It does not fit one session' }] },
            'plan-review:1:revise': {
              ...drafted([ticket('api'), ticket('web', ['api'])]),
              declined: [{ concern: 'c1', why: 'It is one endpoint' }]
            },
            'plan-review:1:recheck': {
              concerns: [
                { ticket: 'api', concern: 'It is about 300k tokens', earlier: 'c1' },
                { ticket: 'web', concern: 'It does not need api' }
              ]
            },
            'revise-plan:1': { ...drafted([ticket('api')]), addressed: [], declined: [] },
            'criteria-check:2': noneMet
          },
          answers: { 'review:1': 'Drop web', 'review:2': PlanApproval, 'next:1': 'Finish' },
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

        expect(Exit.isSuccess(run.result)).toBe(true)
        expect(run.agentLaunches.find(launch => launch.step === 'plan-review:1:recheck')?.prompt).toContain(
          'c1, on api: It does not fit one session\nThe planner did not act on it: It is one endpoint'
        )
        expect(run.questions[0]).toEqual({
          step: 'review:1',
          prompt: expect.stringContaining('The plan reviewer still disputes 2 points, listed at the end of the plan.')
        })

        const [first, second] = stored.filter(entry => entry.kind === 'plan_document')

        const disputed = [
          '## Still disputed',
          '',
          '- api: It is about 300k tokens',
          '  - The planner did not act on it: It is one endpoint',
          '- web: It does not need api'
        ]

        expect(first?.text.endsWith(`\n\n${disputed.join('\n')}`)).toBe(true)
        // The planner sees the dispute a person's review may be about, and a later revision is reviewed afresh.
        expect(run.agentLaunches.find(launch => launch.step === 'revise-plan:1')?.prompt).toContain(
          'It is about 300k tokens'
        )
        expect(second?.text).not.toContain('Still disputed')
      })
    ))

  it('reviews each revision a person asks for, holding it to what they asked', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* testLoop(plan, {
          input: { words: 'add SSO' },
          outputs: {
            ...planned,
            plan: drafted([ticket('api')]),
            'revise-plan:1': { ...drafted([ticket('api'), ticket('web')]), addressed: [], declined: [] },
            'plan-review:2': { concerns: [{ ticket: 'web', concern: 'It needs api' }] },
            'plan-review:2:revise': {
              ...drafted([ticket('api'), ticket('web', ['api'])]),
              declined: [],
              comments: { addressed: [], declined: [] }
            },
            'plan-review:2:recheck': noConcerns,
            'criteria-check:2': noneMet,
            'refine-plan:1': drafted([ticket('web')]),
            'criteria-check:3': noneMet
          },
          answers: {
            'review:1': 'Add a web ticket',
            'review:2': PlanApproval,
            'next:1': 'Refine',
            'refine:1': 'Drop the API',
            'review:3': PlanApproval,
            'next:2': 'Finish'
          }
        })

        expect(Exit.isSuccess(run.result)).toBe(true)

        const prompt = (step: string) => run.agentLaunches.find(launch => launch.step === step)?.prompt

        expect(run.agentLaunches.map(launch => launch.step)).toEqual([
          'plan',
          'plan-review:1',
          'criteria-check:1',
          'revise-plan:1',
          'plan-review:2',
          'plan-review:2:revise',
          'plan-review:2:recheck',
          'criteria-check:2',
          'refine-plan:1',
          'plan-review:3',
          'criteria-check:3'
        ])

        for (const step of ['plan-review:2', 'plan-review:2:revise', 'plan-review:2:recheck'])
          expect(prompt(step)).toContain('Add a web ticket')

        // Everything asked so far holds, not only the last words.
        for (const words of ['add SSO', 'Add a web ticket', 'Drop the API'])
          expect(prompt('plan-review:3')).toContain(words)
      })
    ))

  it('shows every ticket’s repository and outcome to each Step that reads or rewrites the plan', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const web = { ...ticket('web', [], 'repo-web'), outcome: 'bug' as const }
        const draft = drafted([web])

        const run = yield* testLoop(plan, {
          input: { words: 'add SSO' },
          outputs: {
            ...planned,
            plan: draft,
            'plan-review:1': { concerns: [{ concern: 'The spec names no provider' }] },
            'plan-review:1:revise': { ...draft, declined: [] },
            'plan-review:1:recheck': noConcerns,
            'revise-plan:1': { ...draft, addressed: [], declined: [] },
            'criteria-check:2': noneMet,
            'refine-plan:1': draft,
            'criteria-check:3': noneMet
          },
          answers: {
            'review:1': 'Name the provider',
            'review:2': PlanApproval,
            'next:1': 'Refine',
            'refine:1': 'Say why',
            'review:3': PlanApproval,
            'next:2': 'Finish'
          }
        })

        expect(Exit.isSuccess(run.result)).toBe(true)

        for (const step of [
          'plan-review:1',
          'plan-review:1:revise',
          'plan-review:1:recheck',
          'revise-plan:1',
          'refine-plan:1'
        ]) {
          const prompt = run.agentLaunches.find(launch => launch.step === step)?.prompt

          expect(prompt).toContain('Repository (repoBindingId): repo-web')
          expect(prompt).toContain('Outcome: bug')
        }
      })
    ))

  it('offers the plan review’s revision no docs ChangeRequest, and tells it to change no files', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, activities } = host()
        const draft = drafted([ticket('api')])
        const docs = { title: 'Record the SSO provider decision', summary: 'ADR-0012 picks Okta.' }

        const run = yield* planLoop({
          input: { words: 'add SSO' },
          outputs: {
            ...planned,
            plan: { ...draft, docs },
            'plan-review:1': { concerns: [{ concern: 'The spec names no provider' }] },
            'plan-review:1:revise': { ...draft, declined: [] },
            'plan-review:1:recheck': noConcerns
          },
          answers: { 'next:1': 'Finish' },
          activities
        })

        expect(Exit.isSuccess(run.result)).toBe(true)
        expect(opened).toEqual([{ title: docs.title, body: docs.summary }])

        const launch = (step: string) => run.agentLaunches.find(entry => entry.step === step)

        expect(JSON.stringify(launch('plan')?.output)).toContain('"docs":')
        expect(JSON.stringify(launch('plan-review:1:revise')?.output)).not.toContain('"docs":')
        expect(launch('plan-review:1:revise')?.prompt).toContain('Change no files')
      })
    ))

  it('shows what the plan review’s revision did about each comment, not what the draft before it did', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const stored: { readonly kind: string; readonly data?: unknown }[] = []

        const run = yield* testLoop(plan, {
          input: { words: 'add SSO' },
          outputs: {
            ...planned,
            plan: drafted([ticket('api')]),
            'revise-plan:1': {
              ...drafted([ticket('login'), ticket('logout')]),
              addressed: [{ comment: 'one', how: 'Split into login and logout' }],
              declined: [{ comment: 'two', why: 'Logout needs no audit' }]
            },
            'plan-review:2': { concerns: [{ ticket: 'logout', concern: 'It needs a ticket of login' }] },
            'plan-review:2:revise': {
              ...drafted([ticket('session')]),
              declined: [{ concern: 'c1', why: 'One ticket now' }],
              comments: {
                addressed: [{ comment: 'two', how: 'Session audits both' }],
                declined: [{ comment: 'one', why: 'One session covers both' }]
              }
            },
            'plan-review:2:recheck': { concerns: [{ ticket: 'session', concern: 'Still two', earlier: 'c1' }] },
            'criteria-check:2': noneMet
          },
          answers: {
            'review:1': planReviewAnswer({
              revision: 1,
              comments: [
                { id: 'one', body: 'Split the ticket' },
                { id: 'two', body: 'Audit logout' }
              ]
            }),
            'review:2': PlanApproval,
            'next:1': 'Finish'
          },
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

        expect(Exit.isSuccess(run.result)).toBe(true)

        const revise = run.agentLaunches.find(launch => launch.step === 'plan-review:2:revise')

        expect(revise?.prompt).toContain('Comment one, addressed: Split into login and logout')
        expect(revise?.prompt).toContain('Comment two, declined: Logout needs no audit')

        const documents = stored.filter(entry => entry.kind === 'plan_document')

        expect(documents[1]).toMatchObject({
          text: expect.stringContaining('- session: Still two\n  - The planner did not act on it: One ticket now'),
          data: {
            revision: 2,
            addressed: [{ comment: 'two', how: 'Session audits both' }],
            declined: [{ comment: 'one', why: 'One session covers both' }]
          }
        })
      })
    ))

  it('gives the planner what is still disputed: quoted in a review of it, and in a Refine', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const stored: { readonly kind: string; readonly text: string }[] = []
        const draft = drafted([ticket('api')])

        const script = {
          input: { words: 'add SSO' },
          outputs: {
            ...planned,
            plan: draft,
            'plan-review:1': { concerns: [{ ticket: 'api', concern: 'Too big' }] },
            'plan-review:1:revise': { ...draft, declined: [] },
            'plan-review:1:recheck': { concerns: [{ ticket: 'api', concern: 'About 300k tokens', earlier: 'c1' }] },
            'revise-plan:1': { ...draft, addressed: [], declined: [] },
            'refine-plan:1': draft,
            'criteria-check:2': noneMet
          },
          activities: {
            artifact: {
              run: (request: (typeof stored)[number] & { readonly title: string }) =>
                Effect.sync(() => {
                  stored.push(request)

                  return { artifactId: request.title }
                })
            }
          }
        }

        const refined = yield* planLoop({
          ...script,
          answers: { 'next:1': 'Refine', 'refine:1': 'Split api', 'next:2': 'Finish' }
        })

        expect(Exit.isSuccess(refined.result)).toBe(true)
        expect(refined.agentLaunches.find(launch => launch.step === 'refine-plan:1')?.prompt).toContain(
          '- api: About 300k tokens'
        )

        const shown = stored.find(entry => entry.kind === 'plan_document')?.text ?? ''
        const line = shown.split('\n').indexOf('- api: About 300k tokens') + 1
        const place = planQuotePlace(shown, '300k tokens', line)

        expect(place).toBeDefined()

        const reviewed = yield* planLoop({
          ...script,
          answers: {
            'review:1': planReviewAnswer({ revision: 1, comments: [{ id: 'one', body: 'Split it', ...place }] }),
            'next:1': 'Finish'
          }
        })

        expect(Exit.isSuccess(reviewed.result)).toBe(true)
        expect(reviewed.agentLaunches.find(launch => launch.step === 'revise-plan:1')?.prompt).toContain(
          `one, on line ${line}: "300k tokens"\nSplit it`
        )
      })
    ))

  it('drops a dispute over a ticket the base already does', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* planLoop({
          input: { words: 'add SSO' },
          outputs: {
            ...planned,
            plan: drafted([ticket('api'), ticket('done')]),
            'plan-review:1': { concerns: [{ ticket: 'done', concern: 'Too big' }] },
            'plan-review:1:revise': { ...drafted([ticket('api'), ticket('done')]), declined: [] },
            'plan-review:1:recheck': { concerns: [{ ticket: 'done', concern: 'Still too big', earlier: 'c1' }] },
            'criteria-check:1': { alreadyMet: [{ key: 'done', criterion: 'done works' }] }
          },
          answers: { 'next:1': 'Finish' }
        })

        expect(Exit.isSuccess(run.result)).toBe(true)
        expect(run.agentLaunches.map(launch => launch.step)).toContain('plan-review:1:recheck')
        expect(run.questions[0]?.prompt).not.toContain('disputes')
      })
    ))

  it.each([
    ['Promise', 'promise'],
    ['Out of scope list', 'outOfScope']
  ] as const)('sends a plan with a ticket without a %s back once, then fails', (_, field) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { [field]: _left, ...unscoped } = ticket('api')

        const run = yield* planLoop({
          input: { words: 'add SSO' },
          outputs: {
            ...planned,
            plan: { ...drafted([]), tickets: [unscoped] },
            'plan:again': { ...drafted([]), tickets: [unscoped] }
          }
        })

        expect(Exit.isFailure(run.result) && Exit.findErrorOption(run.result)).toMatchObject({
          value: expect.any(OutputInvalid)
        })
        expect(run.agentLaunches.map(launch => launch.step)).toEqual(['plan', 'plan:again'])
        expect(run.agentLaunches[1]?.prompt).toContain(field)
      })
    )
  )

  it('refuses a ticket whose Promise is blank', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const blank = drafted([{ ...ticket('api'), promise: ' ' }])

        const run = yield* planLoop({
          input: { words: 'add SSO' },
          outputs: { ...planned, plan: blank, 'plan:again': blank }
        })

        expect(Exit.isFailure(run.result) && Exit.findErrorOption(run.result)).toMatchObject({
          value: expect.any(OutputInvalid)
        })
      })
    ))

  it('lets the forge rebase a ticket behind the integration branch onto it, and merges only the head its Build verified', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { merging, activities } = host()

        yield* planLoop({
          input: { words: 'add SSO' },
          outputs: { ...planned, plan: drafted([ticket('api')]) },
          answers: { 'next:1': 'Implement now' },
          children: { 'build:api': buildOutput('api') },
          activities
        })

        expect(merging).toEqual([{ changeRequestId: 'cr-api', head: 'r-api', rebase: true }])
      })
    ))

  it('rebuilds a ticket whose ChangeRequest conflicted from the integration head, when told to', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { activities } = host(['cr-web'])

        const run = yield* planLoop({
          input: { words: 'add SSO' },
          outputs: { ...planned, plan: drafted([ticket('api'), ticket('web')]) },
          answers: { 'next:1': 'Implement now', 'conflict:web': 'Rebuild on the integration branch' },
          children: {
            'build:api': buildOutput('api'),
            'build:web': buildOutput('web'),
            'build:web:2': buildOutput('web')
          },
          activities
        })

        expect(
          builds(run).map(([step, input]) => [step, RuntimeType.isJsonObject(input) ? input.revision : undefined])
        ).toEqual([
          ['build:api', 'head-0'],
          ['build:web', 'head-0'],
          ['build:web:2', 'head-1']
        ])
        expect(Exit.isSuccess(run.result) && run.result.value.tickets.map(entry => entry.status)).toEqual([
          'merged',
          'merged'
        ])
      })
    ))

  it('merges a ticket the forge held back again when told to, without rebuilding it', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { merging, activities } = host([], ['cr-api'])

        const run = yield* planLoop({
          input: { words: 'add SSO' },
          outputs: { ...planned, plan: drafted([ticket('api')]) },
          answers: { 'next:1': 'Implement now', 'conflict:api': 'Merge again' },
          children: { 'build:api': buildOutput('api') },
          activities
        })

        expect(builds(run).map(([step]) => step)).toEqual(['build:api'])
        expect(merging).toHaveLength(2)
        expect(run.steps.map(step => step.name)).toContain('merge:api:again:1')
        expect(Exit.isSuccess(run.result) && run.result.value.tickets.map(entry => entry.status)).toEqual(['merged'])
      })
    ))

  it('records a ticket the forge held back as held, not conflicting, when told to skip it', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { activities } = host([], ['cr-api'])

        const run = yield* planLoop({
          input: { words: 'add SSO' },
          outputs: { ...planned, plan: drafted([ticket('api')]) },
          answers: { 'next:1': 'Implement now', 'conflict:api': 'Skip' },
          children: { 'build:api': buildOutput('api') },
          activities
        })

        expect(
          Exit.isSuccess(run.result) && run.result.value.tickets.map(entry => [entry.status, entry.reason])
        ).toEqual([['failed', 'The forge held it back from kitman/PLAN-1/integration']])
      })
    ))

  it('treats a conflicting ticket as failed when told to skip it, and skips its dependents', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, activities } = host(['cr-api'])

        const run = yield* planLoop({
          input: { words: 'add SSO' },
          outputs: { ...planned, plan: drafted([ticket('api'), ticket('web', ['api']), ticket('cli')]) },
          answers: { 'next:1': 'Implement now', 'conflict:api': 'Skip' },
          children: { 'build:api': buildOutput('api'), 'build:cli': buildOutput('cli') },
          activities
        })

        expect(Exit.isSuccess(run.result) && run.result.value.tickets.map(entry => [entry.key, entry.status])).toEqual([
          ['api', 'failed'],
          ['web', 'skipped'],
          ['cli', 'merged']
        ])
        expect(builds(run).map(([step]) => step)).toEqual(['build:api', 'build:cli'])
        expect(opened).toHaveLength(1)
      })
    ))

  it('skips the transitive dependents of a failed Build, finishes the rest, and lists both', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, activities } = host()

        const run = yield* planLoop({
          input: { words: 'add SSO' },
          outputs: {
            ...planned,
            plan: drafted([ticket('api'), ticket('web', ['api']), ticket('e2e', ['web']), ticket('cli')])
          },
          answers: { 'next:1': 'Implement now' },
          children: { 'build:api': scriptedFailure('the tests never passed'), 'build:cli': buildOutput('cli') },
          activities
        })

        expect(Exit.isSuccess(run.result) && run.result.value.tickets.map(entry => [entry.key, entry.status])).toEqual([
          ['api', 'failed'],
          ['web', 'skipped'],
          ['e2e', 'skipped'],
          ['cli', 'merged']
        ])
        expect(opened).toHaveLength(1)
        expect(opened[0]?.body).toContain('- **api** Build api: the tests never passed')
        expect(opened[0]?.body).toContain('- **web** Build web: blocked by api, which was not merged')
        expect(opened[0]?.body).toContain('- **e2e** Build e2e: blocked by web, which was not merged')
      })
    ))

  it('merges a Build whose tests verify never ran only when a person says to', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const notRun = ['test skipped 1 new test on the tree t, so verify never ran them: docker.test.ts > waits']
        const unattended = host()

        const skipped = yield* planLoop({
          input: { words: 'add SSO' },
          outputs: { ...planned, plan: drafted([ticket('api'), ticket('web', ['api'])]) },
          answers: { 'next:1': 'Implement now' },
          children: { 'build:api': { ...buildOutput('api'), notRun } },
          activities: unattended.activities
        })

        expect(
          Exit.isSuccess(skipped.result) && skipped.result.value.tickets.map(entry => [entry.key, entry.status])
        ).toEqual([
          ['api', 'skipped'],
          ['web', 'skipped']
        ])
        expect(skipped.steps.find(step => step.name === 'unverified:api')).toMatchObject({ result: 'Skip' })

        const told = host()

        const merged = yield* planLoop({
          input: { words: 'add SSO' },
          outputs: { ...planned, plan: drafted([ticket('api')]) },
          answers: { 'next:1': 'Implement now', 'unverified:api': 'Merge' },
          children: { 'build:api': { ...buildOutput('api'), notRun } },
          activities: told.activities
        })

        expect(Exit.isSuccess(merged.result) && merged.result.value.tickets.map(entry => entry.status)).toEqual([
          'merged'
        ])
      })
    ))

  it('sends a plan whose tickets block each other back once with why, and shows the menu only once it is repaired', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const kitman = host()

        const run = yield* planLoop({
          input: { words: 'add SSO' },
          outputs: {
            ...planned,
            plan: drafted([ticket('api', ['web']), ticket('web', ['api'])]),
            'plan:again': drafted([ticket('api'), ticket('web', ['api'])])
          },
          answers: { 'next:1': 'Finish' },
          activities: kitman.activities
        })

        expect(Exit.isSuccess(run.result)).toBe(true)
        expect(run.agentLaunches.find(launch => launch.step === 'plan:again')?.prompt).toContain(
          'These tickets block each other in a cycle'
        )
        expect(run.steps.map(step => step.name).indexOf('plan:again')).toBeLessThan(
          run.steps.map(step => step.name).indexOf('next:1')
        )
      })
    ))

  it('fails, making no Tasks, when the repaired plan still names a blocker that is no ticket', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const kitman = host()

        const run = yield* planLoop({
          input: { words: 'add SSO' },
          outputs: {
            ...planned,
            plan: drafted([ticket('web', ['api'])]),
            'plan:again': drafted([ticket('web', ['api'])])
          },
          activities: kitman.activities
        })

        expect(Exit.isFailure(run.result) && Exit.findErrorOption(run.result)).toMatchObject({
          value: expect.any(OutputInvalid)
        })
        expect(kitman.created).toEqual([])
      })
    ))

  it('asks nothing before the plan when the goal is clear', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* planLoop({
          input: { words: 'add SSO' },
          outputs: { ...planned, plan: drafted([ticket('api')]) },
          answers: { 'next:1': 'Finish' }
        })

        expect(run.steps.filter(step => step.kind === 'ask').map(step => step.name)).toEqual(['review:1', 'next:1'])
      })
    ))

  it('grills through the planner’s own questions in one Step, with no clarify Step or Loop question before the plan', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* planLoop({
          input: { words: 'add SSO' },
          outputs: { ...planned, plan: drafted([ticket('api')]) },
          answers: { 'next:1': 'Finish' }
        })

        expect(Exit.isSuccess(run.result)).toBe(true)
        const [planning] = run.agentLaunches

        expect(planning).toMatchObject({ step: 'plan', agent: 'planner', skill: 'grill-with-docs' })
        expect(planning?.prompt).toContain('Interview the person with the Kitman MCP ask tool, one question at a time')
        expect(planning?.prompt).toContain('Write the ADR and glossary changes the grilling settles in the checkout')
        expect(run.steps.filter(step => step.kind === 'ask').map(step => step.name)).toEqual(['review:1', 'next:1'])
      })
    ))

  it('opens a docs ChangeRequest when the planner leaves ADR or glossary changes, and none when it leaves none', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const docs = { title: 'Record the SSO provider decision', summary: 'ADR-0012 picks Okta.' }
        const withDocs = host()

        const documented = yield* planLoop({
          input: { words: 'add SSO' },
          outputs: { ...planned, plan: { ...drafted([ticket('api')]), docs } },
          answers: { 'next:1': 'File as Tasks', 'next:2': 'Finish' },
          activities: withDocs.activities
        })

        expect(withDocs.opened).toEqual([{ title: docs.title, body: docs.summary }])
        expect(withDocs.created[0]).toEqual(['api'])
        expect(Exit.isSuccess(documented.result) ? documented.result.value : undefined).toMatchObject({
          docs: built('final-1')
        })

        const without = host()

        yield* planLoop({
          input: { words: 'add SSO' },
          outputs: { ...planned, plan: drafted([ticket('api')]) },
          answers: { 'next:1': 'Finish' },
          activities: without.activities
        })

        expect(without.opened).toEqual([])
      })
    ))

  it('labels criteria the base already meets as guards, and rejects a ticket with nothing left to do', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { created, activities } = host()

        const run = yield* planLoop({
          input: { words: 'add SSO' },
          outputs: {
            ...planned,
            plan: drafted([
              { ...ticket('api'), acceptanceCriteria: ['Admins log in', 'Logins are audited'] },
              ticket('done'),
              ticket('web', ['done'])
            ]),
            'criteria-check:1': {
              alreadyMet: [
                { key: 'api', criterion: 'Logins are audited' },
                { key: 'done', criterion: 'done works' }
              ]
            }
          },
          answers: { 'next:1': 'File as Tasks', 'next:2': 'Finish' },
          activities: {
            ...activities,
            createTasks: {
              run: (request: typeof CreateTasksRequest.Type) =>
                Effect.sync(() => {
                  created.push(
                    request.tickets.flatMap(entry => [entry.key, ...entry.acceptanceCriteria, ...entry.blockedBy])
                  )

                  return { tasks: request.tickets.map(entry => ({ key: entry.key, taskId: `task-${entry.key}` })) }
                })
            }
          }
        })

        expect(Exit.isSuccess(run.result) && run.result.value.rejected).toEqual([
          { key: 'done', reason: 'The base branch already meets every one of its criteria' }
        ])
        expect(created[0]).toEqual([
          'api',
          'Admins log in',
          'Logins are audited (guard: the base already does this)',
          'web',
          'web works'
        ])
      })
    ))

  it("files a ticket's Promise and Out of scope list, and shows them in the plan a person reviews", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { activities } = host()
        const filed: (typeof CreateTasksRequest.Type)['tickets'][] = []
        const scoped = { ...ticket('api'), promise: 'Admins log in with SSO.', outOfScope: ['SCIM'] }

        const run = yield* planLoop({
          input: { words: 'add SSO' },
          outputs: { ...planned, plan: drafted([scoped, ticket('web')]) },
          answers: { 'next:1': 'File as Tasks', 'next:2': 'Finish' },
          activities: {
            ...activities,
            createTasks: {
              run: (request: typeof CreateTasksRequest.Type) =>
                Effect.sync(() => {
                  filed.push(request.tickets)

                  return { tasks: request.tickets.map(entry => ({ key: entry.key, taskId: `task-${entry.key}` })) }
                })
            }
          }
        })

        expect(Exit.isSuccess(run.result)).toBe(true)
        expect(filed[0]).toEqual([scoped, ticket('web')])

        const check = run.agentLaunches.find(launch => launch.step === 'criteria-check:1')

        expect(check?.prompt).toContain('Promise: Admins log in with SSO.')
        expect(check?.prompt).toContain('Out of scope:\n\n- SCIM')
      })
    ))

  it('stops after six menu rounds, files the tickets as Tasks and says why', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { building, activities } = host()

        const run = yield* planLoop({
          input: { words: 'add SSO' },
          outputs: {
            ...planned,
            plan: drafted([ticket('api')]),
            'refine-plan:1': drafted([ticket('api')]),
            'criteria-check:5': noneMet,
            'refine-plan:2': drafted([ticket('api')]),
            'criteria-check:6': noneMet,
            'refine-plan:4': drafted([ticket('api')]),
            'criteria-check:2': noneMet,
            'refine-plan:5': drafted([ticket('api')]),
            'criteria-check:3': noneMet,
            'refine-plan:6': drafted([ticket('api')]),
            'criteria-check:4': noneMet
          },
          answers: {
            'next:1': 'Refine',
            'refine:1': 'Small',
            'next:2': 'Refine',
            'refine:2': 'Small again',
            'next:3': 'File as Tasks',
            'next:4': 'Refine',
            'refine:4': 'Smaller',
            'next:5': 'Refine',
            'refine:5': 'Smaller still',
            'next:6': 'Refine',
            'refine:6': 'Smallest'
          },
          activities
        })

        expect(Exit.isSuccess(run.result) && run.result.value.stopped).toBe(
          'No decision after 6 rounds, so the tickets are filed as Tasks for a person to pick up'
        )
        expect(
          run.steps.map(step => step.name).filter(name => name.endsWith('-tasks') || name.startsWith('file-tasks'))
        ).toEqual(['file-tasks:3', 'file-tasks:last', 'release-tasks'])
        expect(building).toEqual(['builds', 'builds', 'releases'])
      })
    ))

  it('offers no second opinion in its menu', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* planLoop({
          input: { words: 'add SSO' },
          outputs: { ...planned, plan: drafted([ticket('api')]) },
          answers: { 'next:1': 'Second opinion' }
        })

        expect(Exit.isFailure(run.result) && Exit.findErrorOption(run.result)).toMatchObject({
          value: expect.any(QuestionRefused)
        })
      })
    ))

  it('files the plan as Tasks in its Project when nobody answers, or implements it when started to', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const filing = host()

        const filed = yield* planLoop({
          input: { words: 'add SSO', projectId: 'project-1' },
          outputs: { ...planned, plan: drafted([ticket('api')]) },
          activities: filing.activities
        })

        expect(Exit.isSuccess(filed.result) && filed.result.value).toMatchObject({
          implemented: false,
          tasks: [{ key: 'api', taskId: 'task-api' }]
        })
        expect(filing.projects).toEqual(['project-1', 'project-1'])

        const implementing = host()

        const implemented = yield* planLoop({
          input: { words: 'add SSO', implement: true },
          outputs: { ...planned, plan: drafted([ticket('api')]) },
          children: { 'build:api': buildOutput('api') },
          activities: implementing.activities
        })

        expect(Exit.isSuccess(implemented.result) && implemented.result.value.implemented).toBe(true)
      })
    ))

  it('implements the Tasks File as Tasks made instead of making them again', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { created, building, activities } = host()

        const run = yield* planLoop({
          input: { words: 'add SSO' },
          outputs: { ...planned, plan: drafted([ticket('api')]) },
          answers: { 'next:1': 'File as Tasks', 'next:2': 'Implement now' },
          children: { 'build:api': buildOutput('api') },
          activities
        })

        expect(Exit.isSuccess(run.result) && run.result.value.implemented).toBe(true)
        // Held from pickup, so the Plan's Build is the Task's only Run.
        expect(created).toEqual([['api']])
        expect(building).toEqual(['builds'])
        expect(builds(run)).toMatchObject([['build:api', { taskId: 'task-api' }]])
      })
    ))

  it('after a Refine, builds the refiled tickets itself and leaves only the dropped one for pickup', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { created, building, activities } = host()

        const run = yield* planLoop({
          input: { words: 'add SSO' },
          outputs: {
            ...planned,
            plan: drafted([ticket('api'), ticket('web', ['api'])]),
            'refine-plan:2': drafted([ticket('api')]),
            'criteria-check:2': noneMet
          },
          answers: { 'next:1': 'File as Tasks', 'next:2': 'Refine', 'refine:2': 'No web', 'next:3': 'Implement now' },
          children: { 'build:api': buildOutput('api') },
          activities
        })

        expect(Exit.isSuccess(run.result) && run.result.value.implemented).toBe(true)
        expect(created).toEqual([['api', 'web'], ['web'], ['api']])
        expect(building).toEqual(['builds', 'releases', 'builds'])
        expect(builds(run)).toMatchObject([['build:api', { taskId: 'task-api' }]])
      })
    ))

  it('leaves the filed Tasks for pickup when the Run fails before building them', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { created, building, activities } = host()

        const run = yield* planLoop({
          input: { words: 'add SSO' },
          outputs: { ...planned, plan: drafted([ticket('api')]) },
          answers: { 'next:1': 'File as Tasks', 'next:2': 'Refine', 'refine:2': 'Smaller' },
          activities
        })

        expect(Exit.isFailure(run.result)).toBe(true)
        expect(created).toEqual([['api'], ['api']])
        expect(building).toEqual(['builds', 'releases'])
      })
    ))

  it('starts no second Run on a filed Task pickup started while the Plan waited, and says why', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { activities } = host()
        const reason = 'KIT-2 already has Run r-1, which has not settled; wait for it, or stop it first'

        const run = yield* planLoop({
          input: { words: 'add SSO' },
          outputs: { ...planned, plan: drafted([ticket('api'), ticket('web', ['api'])]) },
          answers: {
            'next:1': 'File as Tasks',
            'next:2': 'Implement now',
            'failed:web:1': 'Skip it and its dependents'
          },
          children: { 'build:api': buildOutput('api') },
          refusedChildren: { 'build:web': { code: 'task_run_unsettled', reason } },
          activities
        })

        expect(Exit.isSuccess(run.result) && run.result.value.tickets).toMatchObject([
          { key: 'api', status: 'merged' },
          { key: 'web', status: 'failed', reason }
        ])
      })
    ))

  it("retries a failed ticket with a person's steer", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { activities } = host()

        const run = yield* planLoop({
          input: { words: 'add SSO' },
          outputs: { ...planned, plan: drafted([ticket('api'), ticket('web', ['api'])]) },
          answers: {
            'next:1': 'Implement now',
            'failed:api:1': 'Retry with a steer',
            'steer:api:1': 'Use the v2 endpoint'
          },
          children: {
            'build:api': scriptedFailure('the tests never passed'),
            'build:api:retry-1': buildOutput('api'),
            'build:web': buildOutput('web')
          },
          activities
        })

        expect(Exit.isSuccess(run.result) && run.result.value.tickets.map(entry => entry.status)).toEqual([
          'merged',
          'merged'
        ])
        expect(builds(run).find(([step]) => step === 'build:api:retry-1')?.[1]).toMatchObject({
          words: expect.stringContaining('An earlier Build of this failed. Use the v2 endpoint'),
          taskId: 'task-api'
        })
      })
    ))

  it('stops building when told to after a failed ticket, and says so for the rest', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { activities } = host()

        const run = yield* planLoop({
          input: { words: 'add SSO' },
          outputs: { ...planned, plan: drafted([ticket('api'), ticket('cli', ['api']), ticket('docs', ['cli'])]) },
          answers: { 'next:1': 'Implement now', 'failed:api:1': 'Stop here' },
          children: { 'build:api': scriptedFailure('the tests never passed') },
          activities
        })

        expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({
          stopped: 'Stopped after api failed',
          tickets: [
            { key: 'api', status: 'failed' },
            { key: 'cli', status: 'skipped', reason: 'Stopped after api failed' },
            { key: 'docs', status: 'skipped', reason: 'Stopped after api failed' }
          ]
        })
      })
    ))

  it('sends every review comment to the planner with its quote and position, and stores the next revision with what it addressed', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const stored: {
          readonly name: string
          readonly kind: string
          readonly text: string
          readonly data?: unknown
        }[] = []

        const shown = [
          '# Single sign-on',
          '# Single sign-on',
          'Admins sign in with SSO.',
          '## Out of scope',
          '- SAML\n- Self-service sign-up',
          '## Tickets',
          '### api: Build api',
          'What api needs',
          'Promise: api is built',
          '- [ ] api works',
          'Out of scope:',
          '- Everything but api'
        ].join('\n\n')

        const placed = (id: string, quote: string, line: number, body: string) => ({
          id,
          body,
          ...planQuotePlace(shown, quote, line)
        })

        const review = {
          revision: 1,
          comments: [
            placed('c1', 'Admins', 5, 'Members sign in too.'),
            placed('c2', 'Build api', 14, 'Name what the API does.'),
            { id: 'c3', quote: 'gone', body: 'Not in the plan.', line: 2 }
          ]
        }

        const revised = { ...drafted([ticket('api')]), spec: '# Single sign-on\n\nEveryone signs in with SSO.' }

        const run = yield* testLoop(plan, {
          input: { words: 'add SSO to the admin app' },
          outputs: {
            ...planned,
            plan: drafted([ticket('api')]),
            'revise-plan:1': {
              ...revised,
              addressed: [{ comment: 'c1', how: 'Everyone signs in now' }],
              declined: [{ comment: 'c2', why: 'The ticket already names it' }]
            },
            'criteria-check:2': noneMet
          },
          answers: { 'review:1': planReviewAnswer(review), 'review:2': PlanApproval, 'next:1': 'Finish' },
          activities: {
            artifact: {
              run: request =>
                Effect.sync(() => {
                  stored.push({ name: request.title, ...request })

                  return { artifactId: `artifact-${stored.length}` }
                })
            }
          }
        })

        expect(Exit.isSuccess(run.result)).toBe(true)
        expect(run.questions.map(question => question.step)).toEqual(['review:1', 'review:2', 'next:1'])

        const revise = run.agentLaunches.find(launch => launch.step === 'revise-plan:1')

        expect(revise?.agent).toBe('planner')
        expect(revise?.prompt).toContain('c1, on line 5: "Admins"\nMembers sign in too.')
        expect(revise?.prompt).toContain('c2, on line 14: "Build api"\nName what the API does.')
        expect(revise?.prompt).toContain('c3, on line 2: "gone"\nNot in the plan.')
        expect(revise?.prompt).toContain('Admins sign in with SSO.')

        const documents = stored.filter(entry => entry.kind === 'plan_document')

        expect(documents.map(entry => entry.data)).toEqual([
          { revision: 1 },
          {
            revision: 2,
            review: {
              revision: 1,
              comments: [
                { ...review.comments[0], quote: 'Admins', line: 5 },
                { ...review.comments[1], quote: 'Build api', line: 14 },
                review.comments[2]
              ]
            },
            addressed: [{ comment: 'c1', how: 'Everyone signs in now' }],
            declined: [{ comment: 'c2', why: 'The ticket already names it' }]
          }
        ])
        expect(stored.find(entry => entry.kind === 'plan_changes')?.text).toContain('Asked: 3 review comments')
        expect(documents[1]?.text).toContain('Everyone signs in with SSO.')
      })
    ))

  it('takes words typed in place of a review as one comment on the whole revision', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* testLoop(plan, {
          input: { words: 'add SSO' },
          outputs: {
            ...planned,
            plan: drafted([ticket('api')]),
            'revise-plan:1': { ...drafted([ticket('api'), ticket('web')]), addressed: [], declined: [] },
            'criteria-check:2': noneMet
          },
          answers: { 'review:1': 'Add a web ticket', 'review:2': PlanApproval, 'next:1': 'Finish' }
        })

        expect(Exit.isSuccess(run.result)).toBe(true)
        expect(run.agentLaunches.find(launch => launch.step === 'revise-plan:1')?.prompt).toContain(
          'words, on the whole plan\nAdd a web ticket'
        )
      })
    ))

  it('asks a person to approve each revision a Refine makes before it offers the menu again', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* testLoop(plan, {
          input: { words: 'add SSO' },
          outputs: {
            ...planned,
            plan: drafted([ticket('api')]),
            'refine-plan:1': drafted([ticket('api'), ticket('web')]),
            'criteria-check:2': noneMet
          },
          answers: {
            'review:1': PlanApproval,
            'next:1': 'Refine',
            'refine:1': 'Add a web ticket',
            'review:2': PlanApproval,
            'next:2': 'Finish'
          }
        })

        expect(Exit.isSuccess(run.result)).toBe(true)
        expect(run.questions.map(question => question.step)).toEqual([
          'review:1',
          'next:1',
          'refine:1',
          'review:2',
          'next:2'
        ])
      })
    ))

  describe('what it records on the Tasks about the plan review', () => {
    const disputing = {
      ...planned,
      plan: drafted([ticket('api')]),
      'plan-review:1': { concerns: [{ ticket: 'api', concern: 'It does not fit one session' }] },
      'plan-review:1:revise': { ...drafted([ticket('api')]), declined: [] },
      'plan-review:1:recheck': { concerns: [{ ticket: 'api', concern: 'It is about 300k tokens' }] }
    }

    const recorded = (script: TestLoopScript) =>
      Effect.gen(function* () {
        const { planReviewed, building, activities } = host()

        const run = yield* testLoop(plan, { ...script, children: { 'build:api': buildOutput('api') }, activities })

        expect(Exit.isSuccess(run.result)).toBe(true)

        return planReviewed.filter((_, index) => building[index] !== 'releases')
      })

    for (const choice of ['File as Tasks', 'Implement now'])
      it(`records that the plan passed it when the reviewer disputes nothing: ${choice}`, () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const outputs = { ...planned, plan: drafted([ticket('api')]) }
            const answers = { 'next:1': choice, 'next:2': 'Finish' }

            expect(
              yield* recorded({
                input: { words: 'add SSO' },
                outputs,
                answers: { ...answers, 'review:1': PlanApproval }
              })
            ).toEqual([true])
            expect(yield* recorded({ input: { words: 'add SSO', implement: true }, outputs, answers })).toEqual([true])
          })
        ))

    for (const choice of ['File as Tasks', 'Implement now'])
      it(`records a disputed plan as passed only when a person approved it: ${choice}`, () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const answers = { 'next:1': choice, 'next:2': 'Finish' }

            expect(
              yield* recorded({
                input: { words: 'add SSO' },
                outputs: disputing,
                answers: { ...answers, 'review:1': PlanApproval }
              })
            ).toEqual([true])

            // Nobody answered within the hour, or full auto answered for nobody.
            expect(
              yield* recorded({ input: { words: 'add SSO', implement: true }, outputs: disputing, answers })
            ).toEqual([false])
            expect(
              yield* recorded({ input: { words: 'add SSO' }, outputs: disputing, answers, fullAuto: true })
            ).toEqual([false])
          })
        ))

    it('goes by the approval of the revision it files', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          expect(
            yield* recorded({
              input: { words: 'add SSO', implement: true },
              outputs: {
                ...disputing,
                'refine-plan:1': drafted([ticket('web')]),
                'plan-review:2': { concerns: [] },
                'criteria-check:2': noneMet
              },
              answers: {
                'next:1': 'Refine',
                'refine:1': 'Build web instead',
                'next:2': 'File as Tasks',
                'next:3': 'Finish'
              }
            })
          ).toEqual([true])
        })
      ))
  })

  it('waits for a person to approve the plan before anything else, unless it was started to implement it', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const waiting = yield* testLoop(plan, {
          input: { words: 'add SSO' },
          outputs: { ...planned, plan: drafted([ticket('api')]) }
        })

        expect(Exit.isFailure(waiting.result)).toBe(true)
        expect(waiting.questions.map(question => question.step)).toEqual(['review:1'])

        const implementing = host()

        const implemented = yield* testLoop(plan, {
          input: { words: 'add SSO', implement: true },
          outputs: { ...planned, plan: drafted([ticket('api')]) },
          children: { 'build:api': buildOutput('api') },
          activities: implementing.activities
        })

        expect(implemented.answers.find(answer => answer.step === 'review:1')?.value).toBe(UnattendedPlanApproval)
        expect(Exit.isSuccess(implemented.result) && implemented.result.value.implemented).toBe(true)
      })
    ))
})
