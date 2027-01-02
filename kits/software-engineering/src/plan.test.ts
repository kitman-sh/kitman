import { describe, expect, it } from 'bun:test'
import * as sdkLoop from '@kitman-sh/sdk/loop'
import {
  call,
  type ChildFailed,
  defineLoop,
  OutputInvalid,
  scriptedAsk,
  scriptedFailure,
  StepFailed,
  testLoop,
  type BranchChangeRequest,
  type BranchChangeRequestRequest,
  type ChangeRequestRequest,
  type ChangeRequestResult,
  type CreateTasksRequest,
  type IntegrationBranchRequest,
  type MergeChangeRequestRequest,
  type MergeResult,
  planReviewNotes,
  planReviewNotesAnswer,
  retriedChildStep,
  testCalledRunId,
  type TestLoopScript
} from '@kitman-sh/sdk/loop'
import { answerValue } from '@kitman/core/question-answer'
import { JournalChildFailed, journalFailure, journalSuccess, retriesFollowed } from '@kitman/core/run-journal'
import { planQuotePlace } from '@kitman/core/plan-review'
import { runGraph } from '@kitman/core/run-graph'
import { isRunTicketsPart, runTickets, RunVisitRecord, withRunTickets } from '@kitman/core/run-tickets'
import * as RuntimeType from '@kitman/core/runtime-type'
import * as Cause from 'effect/Cause'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as Schema from 'effect/Schema'
import { TestClock } from 'effect/testing'
import { Failed, Merged, steps } from '@kitman-sh/software-engineering'
import { durableRun } from './durable-run.test-support'
import { missionWithPromise } from './mission-gate.test-support'
import plan from './plan'

const approved = 'approve'

const commentedOn = (body: string) =>
  JSON.stringify({ decision: 'request_changes', revision: 1, notes: [{ id: 'c1', note: body }] })

const refineWords = (words: string) => JSON.stringify({ words })

const steerWords = (words: string) => JSON.stringify({ words })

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
  uiWork: { level: 'none', reason: 'Only the API changes' },
  outOfScope: ['SAML', 'Self-service sign-up'],
  afterMerge: []
})

const noneMet = { alreadyMet: [] }

const noConcerns = { concerns: [] }

/** The Steps that may make a revision of the plan: the draft, a person's review of a revision, and each Refine. */
const revisions = [
  'drafted',
  ...Array.from({ length: 8 }, (_, index) => `planReviewed[${index + 1}]`),
  'refined',
  ...Array.from({ length: 6 }, (_, index) => `refined#${index + 2}`)
]

/** Plan reviews that find nothing, and a base that meets none of the first revision's criteria. */
const planned = {
  ...Object.fromEntries(revisions.map(made => [`${made}/plan-review`, noConcerns])),
  'drafted/criteria-check': noneMet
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
const host = (
  conflicts: readonly string[] = [],
  held: readonly string[] = [],
  /** What a delivery on a repository finds instead of opening one. */
  delivers: ReadonlyMap<string, BranchChangeRequest> = new Map(),
  /** What the first merge of a ChangeRequest is refused with. */
  refused: ReadonlyMap<string, MergeResult> = new Map()
) => {
  let merges = 0
  const opened: (typeof ChangeRequestRequest.Type | typeof BranchChangeRequestRequest.Type)[] = []
  const created: (readonly string[])[] = []
  const projects: (string | undefined)[] = []
  const building: ('builds' | 'releases' | undefined)[] = []
  const planReviewed: boolean[] = []
  const merging: (typeof MergeChangeRequestRequest.Type)[] = []
  const conflicting = new Set(conflicts)
  const holding = new Set(held)
  const refusing = new Map(refused)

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
            projects.push(request.missionId)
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
            revision: `head-${merges}`,
            created: merges === 0
          })
      },
      mergeChangeRequest: {
        run: (request: typeof MergeChangeRequestRequest.Type) =>
          Effect.sync((): MergeResult => {
            merging.push(request)

            if (conflicting.delete(request.changeRequestId)) return { status: 'conflict', reason: 'conflicts' }

            if (holding.delete(request.changeRequestId)) return { status: 'conflict', reason: 'not_ready' }
            const refusal = refusing.get(request.changeRequestId)

            refusing.delete(request.changeRequestId)

            if (refusal !== undefined) return refusal
            merges += 1

            return { status: 'merged', revision: `head-${merges}` }
          })
      },
      changeRequest: {
        run: (request: typeof ChangeRequestRequest.Type) =>
          Effect.sync(() => {
            opened.push(request)

            return built(`final-${opened.length}`)
          }),
        between: (request: typeof BranchChangeRequestRequest.Type) =>
          Effect.sync((): BranchChangeRequest => {
            opened.push(request)

            return (
              delivers.get(request.repoBindingId ?? '') ?? {
                status: 'open',
                ...built(`final-${opened.length}`),
                opened: true
              }
            )
          })
      }
    }
  }
}

/** Each revision a Plan Run can reach, approved. */
const approvals = Object.fromEntries(
  Array.from({ length: 8 }, (_, index) => [`planReviewed[${index + 1}]/review`, approved])
)

/** The context of a Plan Run on no Task. */
const taskless = { task: undefined }

/** A Plan Run whose every revision a person approves, unless the script answers its review itself. */
const planLoop = (script: TestLoopScript) =>
  testLoop(plan, { context: taskless, ...script, answers: { ...approvals, ...script.answers } })

/** Advances `TestClock` hour by hour until `effect` finishes so `unanswered` rules apply. */
const timed = <A, E>(effect: Effect.Effect<A, E>, hours = 30) =>
  Effect.gen(function* () {
    const running = yield* Effect.forkChild(effect)

    for (let hour = 0; hour < hours && running.pollUnsafe() === undefined; hour++) {
      yield* Effect.provideService(Effect.sleep(1), Clock.Clock, Clock.Clock.defaultValue())
      yield* TestClock.adjust('1 hour')
    }

    const done = running.pollUnsafe()

    if (done !== undefined) return yield* done

    return yield* Fiber.interrupt(running).pipe(
      Effect.andThen(Effect.die(new Error(`Plan test did not settle within ${hours} hours`)))
    )
  }).pipe(Effect.provide(TestClock.layer()))

const planLoopTimed = (script: TestLoopScript, hours = 30) => timed(planLoop(script), hours)

/** Whether `effect` stays open on `unanswered: { waits: true }` after `hours` hours on `TestClock`. */
const stillWaiting = <A, E>(effect: Effect.Effect<A, E>, hours = 10) =>
  Effect.gen(function* () {
    const running = yield* Effect.forkChild(effect)

    for (let hour = 0; hour < hours && running.pollUnsafe() === undefined; hour++) {
      yield* Effect.provideService(Effect.sleep(1), Clock.Clock, Clock.Clock.defaultValue())
      yield* TestClock.adjust('1 hour')
    }

    const waiting = running.pollUnsafe() === undefined

    yield* Fiber.interrupt(running)

    return waiting
  }).pipe(Effect.provide(TestClock.layer()))

const builds = (run: { readonly childLaunches: readonly { readonly step: string; readonly input: unknown }[] }) =>
  run.childLaunches.map(launch => [launch.step, RuntimeType.toJsonValue(launch.input)] as const)

describe('plan', () => {
  it('carries the plan’s out-of-scope list in its Output and its stored spec', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const stored: { readonly kind: string; readonly data?: unknown }[] = []

        const run = yield* planLoop({
          input: { words: 'add SSO to the admin app' },
          outputs: { ...planned, 'drafted/plan': drafted([ticket('api')]) },
          answers: { 'chosen/next': 'finish' },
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
          uiWork: { level: 'none', reason: 'Only the API changes' },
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
          outputs: { ...planned, 'drafted/plan': drafted(tickets) },
          answers: { 'chosen/next': 'implement_now' },
          children: {
            'ticketBuilt[api]/buildTried/build': buildOutput('api'),
            'ticketBuilt[web]/buildTried/build': buildOutput('web'),
            'ticketBuilt[docs]/buildTried/build': buildOutput('docs')
          },
          activities
        }

        const run = yield* planLoop(script)

        expect(Exit.isSuccess(run.result)).toBe(true)
        expect(run.agentLaunches.map(({ step, agent }) => ({ step, agent }))).toEqual([
          { step: 'drafted/plan', agent: 'planner' },
          { step: 'drafted/plan-review', agent: 'plan-reviewer' },
          { step: 'drafted/criteria-check', agent: 'reviewer' }
        ])
        expect(run.steps.filter(step => step.kind === 'artifact').map(step => step.name)).toEqual([
          'drafted/spec',
          'drafted/tickets',
          'drafted/document'
        ])
        expect(created).toEqual([['api', 'web', 'docs']])
        // Plan builds them itself, so pickup leaves them alone.
        expect(building).toEqual(['builds'])
        // Wave 1 starts both repositories' Builds from their integration heads at once; web waits for api's merge.
        expect(builds(run)).toEqual([
          [
            'ticketBuilt[api]/buildTried/build',
            {
              taskId: 'task-api',
              repoBindingId: 'repo-a',
              branch: 'kitman/PLAN-1/integration',
              revision: 'head-0',
              land: false
            }
          ],
          [
            'ticketBuilt[docs]/buildTried/build',
            {
              taskId: 'task-docs',
              repoBindingId: 'repo-b',
              branch: 'kitman/PLAN-1/integration',
              revision: 'head-0',
              land: false
            }
          ],
          [
            'ticketBuilt[web]/buildTried/build',
            {
              taskId: 'task-web',
              repoBindingId: 'repo-a',
              branch: 'kitman/PLAN-1/integration',
              revision: 'head-2',
              land: false
            }
          ]
        ])
        // Naming no target, each delivery goes where Kitman made that repository's integration branch from.
        expect(
          opened.map(entry =>
            'source' in entry
              ? { repoBindingId: entry.repoBindingId, source: entry.source, target: entry.target }
              : entry
          )
        ).toEqual([
          { repoBindingId: 'repo-a', source: 'kitman/PLAN-1/integration', target: undefined },
          { repoBindingId: 'repo-b', source: 'kitman/PLAN-1/integration', target: undefined }
        ])
        expect(run.steps.filter(step => step.kind === 'branch').map(step => step.name)).toEqual([
          'integrated[default]/head',
          'integrated[repo-b]/head',
          'integrated[default]#2/head'
        ])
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

  it.each([
    ['Ops', 'Ops holds the ChangeRequest from kitman/PLAN-1/integration'],
    ['no Team', 'a ChangeRequest in no Team is open from kitman/PLAN-1/integration']
  ])('says why a repository with merged work got no delivery when %s holds it', (team, reason) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { activities } = host([], [], new Map([['repo-b', { status: 'elsewhere', team } as const]]))

        const run = yield* planLoop({
          input: { words: 'add SSO to the admin app' },
          outputs: { ...planned, 'drafted/plan': drafted([ticket('api'), ticket('docs', [], 'repo-b')]) },
          answers: { 'chosen/next': 'implement_now' },
          children: {
            'ticketBuilt[api]/buildTried/build': buildOutput('api'),
            'ticketBuilt[docs]/buildTried/build': buildOutput('docs')
          },
          activities
        })

        expect(Exit.isSuccess(run.result) && run.result.value.deliveries).toHaveLength(1)
        expect(Exit.isSuccess(run.result) && run.result.value.undelivered).toEqual([
          { repoBindingId: 'repo-b', reason }
        ])
      })
    )
  )

  it('offers no tracker to offload the tickets to', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const exit = yield* Effect.exit(
          planLoop({
            input: { words: 'add SSO to the admin app' },
            outputs: { ...planned, 'drafted/plan': drafted([ticket('api')]) },
            answers: { 'chosen/next': 'Offload to tracker' }
          })
        )

        expect(Exit.isFailure(exit)).toBe(true)
        expect(Exit.isFailure(exit) ? String(Cause.squash(exit.cause)) : '').toContain('Offload to tracker')
        expect(plan.capabilities).not.toContain('file_issues')
      })
    ))

  it('files the tickets as Tasks with their blockers, then finishes by default without building them', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { created, building, activities } = host()

        const run = yield* planLoopTimed({
          input: { words: 'add SSO to the admin app' },
          outputs: { ...planned, 'drafted/plan': drafted([ticket('api'), ticket('web', ['api'])]) },
          answers: { 'chosen/next': 'file_as_tasks' },
          activities
        })

        // Filed Tasks wait while the Plan could still build them, then are left for pickup to start.
        expect(created).toEqual([
          ['api', 'web'],
          ['api', 'web']
        ])
        expect(building).toEqual(['builds', 'releases'])
        expect(run.steps.map(step => step.name).filter(name => name.endsWith('leftForPickup/release-tasks'))).toEqual([
          'leftForPickup/release-tasks'
        ])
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
            'drafted/plan': drafted([ticket('api')]),
            'refined/refine-plan': drafted([ticket('login'), ticket('logout', ['login'])], 'Single sign-on, split'),
            'refined/criteria-check': noneMet
          },
          answers: {
            'chosen/next': 'refine',
            'refined/refine': refineWords('Split the API ticket into login and logout'),
            'chosen#2/next': 'finish'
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
          ['drafted/plan', 'planner'],
          ['drafted/plan-review', 'plan-reviewer'],
          ['drafted/criteria-check', 'reviewer'],
          ['refined/refine-plan', 'planner'],
          ['refined/plan-review', 'plan-reviewer'],
          ['refined/criteria-check', 'reviewer']
        ])
        expect(run.steps.filter(step => step.kind === 'artifact').map(step => step.name)).toEqual([
          'drafted/spec',
          'drafted/tickets',
          'drafted/document',
          'refined/spec',
          'refined/tickets',
          'refined/document',
          'refined/changes'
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

  it('lets the forge rebase a ticket behind the integration branch onto it, and merges only the head its Build verified', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { merging, activities } = host()

        const run = yield* planLoop({
          input: { words: 'add SSO' },
          outputs: { ...planned, 'drafted/plan': drafted([ticket('api')]) },
          answers: { 'chosen/next': 'implement_now' },
          children: { 'ticketBuilt[api]/buildTried/build': buildOutput('api') },
          activities
        })

        expect(merging).toEqual([{ changeRequestId: 'cr-api', head: 'r-api', rebase: true }])
        expect(Exit.isSuccess(run.result) && run.result.value.tickets.map(entry => entry.status)).toEqual(['merged'])
        expect(builds(run).map(([step]) => step)).toEqual(['ticketBuilt[api]/buildTried/build'])
        expect(run.questions.filter(question => question.step.endsWith('/conflict'))).toEqual([])
      })
    ))

  it('counts a ticket whose Build found nothing to do as merged, with its reason and no ChangeRequest to merge', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { merging, activities } = host()

        const run = yield* planLoop({
          input: { words: 'add SSO' },
          outputs: { ...planned, 'drafted/plan': drafted([ticket('api')]) },
          answers: { 'chosen/next': 'implement_now' },
          children: {
            'ticketBuilt[api]/buildTried/build': {
              status: 'nothing_to_do',
              summary: 'SSO is already on the branch',
              claims: [],
              criteria: [],
              revision: 'head-0',
              tree: 'tree-0'
            }
          },
          activities
        })

        expect(merging).toEqual([])
        expect(Exit.isSuccess(run.result) && run.result.value.tickets).toEqual([
          expect.objectContaining({
            key: 'api',
            status: 'merged',
            reason: 'Nothing needed changing: SSO is already on the branch'
          })
        ])
      })
    ))

  it('rebuilds a ticket whose ChangeRequest conflicted from the integration head, when told to', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { activities } = host(['cr-web'])

        const run = yield* planLoop({
          input: { words: 'add SSO' },
          outputs: { ...planned, 'drafted/plan': drafted([ticket('api'), ticket('web')]) },
          answers: {
            'chosen/next': 'implement_now',
            'ticketBuilt[web]/mergeTried/conflict': 'rebuild'
          },
          children: {
            'ticketBuilt[api]/buildTried/build': buildOutput('api'),
            'ticketBuilt[web]/buildTried/build': buildOutput('web'),
            'ticketBuilt[web]/buildTried#2/build': buildOutput('web')
          },
          activities
        })

        expect(
          builds(run).map(([step, input]) => [step, RuntimeType.isJsonObject(input) ? input.revision : undefined])
        ).toEqual([
          ['ticketBuilt[api]/buildTried/build', 'head-0'],
          ['ticketBuilt[web]/buildTried/build', 'head-0'],
          ['ticketBuilt[web]/buildTried#2/build', 'head-1']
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
          outputs: { ...planned, 'drafted/plan': drafted([ticket('api')]) },
          answers: { 'chosen/next': 'implement_now', 'ticketBuilt[api]/mergeTried/conflict': 'merge_again' },
          children: { 'ticketBuilt[api]/buildTried/build': buildOutput('api') },
          activities
        })

        expect(builds(run).map(([step]) => step)).toEqual(['ticketBuilt[api]/buildTried/build'])
        expect(merging).toHaveLength(2)
        expect(run.steps.map(step => step.name)).toContain('ticketBuilt[api]/mergeTried#2/merge')
        expect(Exit.isSuccess(run.result) && run.result.value.tickets.map(entry => entry.status)).toEqual(['merged'])
      })
    ))

  it('merges a ticket the forge holds back again three times when nobody answers, then keeps the Question open', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { activities } = host()

        const holdScript = {
          input: { words: 'add SSO' },
          outputs: { ...planned, 'drafted/plan': drafted([ticket('api'), ticket('web', ['api'])]) },
          children: { 'ticketBuilt[api]/buildTried/build': buildOutput('api') },
          activities: {
            ...activities,
            mergeChangeRequest: {
              run: () => Effect.succeed<MergeResult>({ status: 'conflict', reason: 'not_ready' })
            }
          }
        }

        expect(yield* stillWaiting(planLoop({ ...holdScript, answers: { 'chosen/next': 'implement_now' } }))).toBe(true)

        const run = yield* planLoopTimed({
          ...holdScript,
          answers: {
            'chosen/next': 'implement_now',
            'ticketBuilt[api]/mergeTried#4/conflict': 'skip',
            'retried[api]/failureAnswered/failed': 'skip_and_dependents'
          }
        })

        expect(
          run.questions
            .filter(question => question.step.endsWith('/conflict'))
            .map(question =>
              question.decision?.unanswered !== undefined && 'applies' in question.decision.unanswered
                ? question.decision.unanswered.applies
                : undefined
            )
        ).toEqual(['merge_again', 'merge_again', 'merge_again', undefined])
      })
    ))

  it('rebuilds a ticket the forge held back when told to', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { activities } = host([], ['cr-api'])

        const run = yield* planLoop({
          input: { words: 'add SSO' },
          outputs: { ...planned, 'drafted/plan': drafted([ticket('api')]) },
          answers: {
            'chosen/next': 'implement_now',
            'ticketBuilt[api]/mergeTried/conflict': 'rebuild'
          },
          children: {
            'ticketBuilt[api]/buildTried/build': buildOutput('api'),
            'ticketBuilt[api]/buildTried#2/build': buildOutput('api')
          },
          activities
        })

        expect(builds(run).map(([step]) => step)).toEqual([
          'ticketBuilt[api]/buildTried/build',
          'ticketBuilt[api]/buildTried#2/build'
        ])
        expect(Exit.isSuccess(run.result) && run.result.value.tickets.map(entry => entry.status)).toEqual(['merged'])
      })
    ))

  /** Two parallel tickets, where api's merge leaves web's ChangeRequest behind the integration branch. */
  const webLeftBehind = (script: Partial<TestLoopScript> = {}) => {
    const { merging, activities } = host(
      [],
      [],
      new Map(),
      new Map([['cr-web', { status: 'conflict', reason: 'behind' }]])
    )

    return Effect.map(
      planLoop({
        input: { words: 'add SSO' },
        outputs: { ...planned, 'drafted/plan': drafted([ticket('api'), ticket('web'), ticket('e2e', ['web'])]) },
        activities,
        ...script,
        answers: { 'chosen/next': 'implement_now', ...script.answers },
        children: {
          'ticketBuilt[api]/buildTried/build': buildOutput('api'),
          'ticketBuilt[web]/buildTried/build': buildOutput('web'),
          'ticketBuilt[web]/buildTried#2/build': buildOutput('web'),
          'ticketBuilt[e2e]/buildTried/build': buildOutput('e2e'),
          ...script.children
        }
      }),
      run => ({ run, merging })
    )
  }

  const conductorOfWeb = 'ticketBuilt[web]/mergeTried/ticketCaughtUp/conductor'

  const conducted = (status: 'merged' | 'needs_you' | 'handed_back', reason: string) => ({
    status,
    reason,
    fixRounds: 0,
    replies: 0
  })

  const ticketStatuses = (run: Effect.Success<ReturnType<typeof planLoop>>) =>
    Exit.isSuccess(run.result) ? run.result.value.tickets.map(entry => [entry.key, entry.status]) : run.result

  const allMerged = [
    ['api', 'merged'],
    ['web', 'merged'],
    ['e2e', 'merged']
  ]

  it("has Conductor catch up, verify and merge a ticket a sibling's merge left behind, with no Question and no rebuild", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { run, merging } = yield* webLeftBehind({
          children: { [conductorOfWeb]: conducted('merged', 'Merged at head-2') }
        })

        expect(ticketStatuses(run)).toEqual(allMerged)
        expect(run.childLaunches.map(launch => [launch.step, launch.loop])).toEqual([
          ['ticketBuilt[api]/buildTried/build', 'build'],
          ['ticketBuilt[web]/buildTried/build', 'build'],
          [conductorOfWeb, 'conductor'],
          ['ticketBuilt[e2e]/buildTried/build', 'build']
        ])
        expect(run.childLaunches.find(launch => launch.loop === 'conductor')?.input).toEqual({
          changeRequestId: 'cr-web',
          taskId: 'task-web',
          branch: 'kitman/PLAN-1/integration',
          merge: true,
          level: true,
          unattended: true,
          offersBackports: false
        })
        expect(merging.map(request => request.changeRequestId)).toEqual(['cr-api', 'cr-web', 'cr-e2e'])
        expect(run.questions.map(question => question.step)).not.toContain('ticketBuilt[web]/mergeTried/conflict')
      })
    ))

  it("says why it leaves the Mission's target branch", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* planLoop({
          input: {
            words: 'add SSO',
            missionId: 'mission-1',
            branch: 'develop',
            missionBranchUnused: { branch: 'integration/inbox', layer: 'input' }
          },
          outputs: { ...planned, 'drafted/plan': drafted([ticket('web')]) },
          answers: { 'chosen/next': 'finish' },
          activities: host().activities
        })

        expect(run.hostRequests.filter(({ kind }) => kind === 'artifact')).toContainEqual(
          expect.objectContaining({
            request: {
              kind: 'delivery',
              title: "Not delivered to the Mission's branch integration/inbox",
              text: expect.stringContaining('this Run was given a branch of its own')
            }
          })
        )
      })
    ))

  describe('a ticket whose blocker another plan delivered', () => {
    const integration = 'kitman/PLAN-1/integration'
    const elsewhere = 'kitman/OTHER-1/integration'

    const read = (state: 'landed' | 'merged_in' | 'behind' | 'missing', mainAt = 'main-2') => ({
      status: 'read',
      repoBindingId: 'repo-a',
      base: { branch: integration, revision: 'head-0' },
      madeFrom: { branch: 'main', revision: mainAt },
      blockers: [{ key: 'KIT-7', integration: elsewhere, state }],
      readAt: '2026-12-28T10:00:00.000Z'
    })

    const landed = {
      type: 'change_request.closed',
      payload: { merged: true, targetBranch: 'main', repository: 'repo-a' }
    } as const

    const scripted = (hosted: ReturnType<typeof host>, script: Partial<TestLoopScript>): TestLoopScript => ({
      input: { words: 'add SSO to the admin app' },
      outputs: { ...planned, 'drafted/plan': drafted([ticket('web')]) },
      answers: { 'chosen/next': 'implement_now' },
      children: { 'ticketBuilt[web]/buildTried/build': buildOutput('web') },
      activities: hosted.activities,
      ...script
    })

    const based = 'ticketBased[web]'
    const caughtUp = 'integrationCaughtUp[repo-a:main-2]'

    it('waits for the landing, then merges its base into the integration branch before the Build starts', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const hosted = host()

          const run = yield* planLoop(
            scripted(hosted, {
              hostSteps: {
                [`${based}/blockersAwaited/baseLooked/read`]: read('missing'),
                [`${based}/blockersAwaited/baseLooked#2/read`]: read('behind')
              },
              events: { [`${based}/blockersAwaited/baseLooked/landed`]: landed }
            })
          )

          expect(run.waits).toMatchObject([
            {
              event: 'change_request.closed',
              filter: { merged: true, targetBranch: integration, repository: 'repo-a' },
              since: '2026-12-28T10:00:00.000Z',
              or: [
                {
                  event: 'change_request.closed',
                  filter: { merged: true, targetBranch: 'main', repository: 'repo-a' }
                },
                { event: 'run.steered' }
              ]
            }
          ])
          expect(run.hostRequests.find(({ kind }) => kind === 'blockers_in_base')?.request).toEqual({
            ticket: { taskId: 'task-web', repoBindingId: 'repo-a' }
          })
          expect(hosted.opened[0]).toMatchObject({
            source: `${integration}-base/main-2`,
            target: integration,
            repoBindingId: 'repo-a'
          })
          // The catch-up merged first, so the Build starts from the head that has the blocker's change.
          expect(hosted.merging.map(({ changeRequestId }) => changeRequestId)).toEqual(['cr-final-1', 'cr-web'])
          expect(builds(run).map(([, input]) => input)).toMatchObject([{ taskId: 'task-web', revision: 'head-1' }])
          expect(Exit.isSuccess(run.result) && run.result.value.tickets.map(entry => entry.status)).toEqual(['merged'])

          const said = run.hostRequests
            .filter(({ step, kind }) => kind === 'artifact' && step.startsWith(based))
            .map(({ request }) => request)

          expect(said).toMatchObject([
            { title: 'Waiting for KIT-7', text: expect.stringContaining(elsewhere) },
            { title: 'main has KIT-7', text: expect.stringContaining(`merged into \`${integration}\``) }
          ])
        })
      ))

    it('builds at once, saying so, when the integration branch has the change already', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const hosted = host()

          const run = yield* planLoop(
            scripted(hosted, { hostSteps: { [`${based}/blockersAwaited/baseLooked/read`]: read('merged_in') } })
          )

          expect(run.waits).toEqual([])
          expect(hosted.merging.map(({ changeRequestId }) => changeRequestId)).toEqual(['cr-web'])
          expect(
            run.hostRequests.filter(({ step, kind }) => kind === 'artifact' && step.startsWith(based))
          ).toMatchObject([{ request: { text: expect.stringContaining(`merged into \`${integration}\``) } }])
          expect(Exit.isSuccess(run.result) && run.result.value.tickets.map(entry => entry.status)).toEqual(['merged'])
        })
      ))

    it('has Conductor settle a conflict between the two, and builds nothing when it cannot', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const hosted = host(['cr-final-1'])

          const run = yield* planLoop(
            scripted(hosted, {
              hostSteps: { [`${based}/blockersAwaited/baseLooked/read`]: read('behind') },
              children: {
                [`${caughtUp}/ticketCaughtUp/conductor`]: {
                  status: 'needs_you',
                  reason: 'The branches conflict',
                  unsettled: [],
                  fixRounds: 0,
                  replies: 0
                }
              },
              answers: {
                'chosen/next': 'implement_now',
                'retried[web]/failureAnswered/failed': 'skip_and_dependents'
              }
            })
          )

          expect(builds(run).map(([step]) => step)).toEqual([`${caughtUp}/ticketCaughtUp/conductor`])
          expect(Exit.isSuccess(run.result) && run.result.value.tickets).toMatchObject([
            { key: 'web', status: 'failed', reason: expect.stringContaining('main could not be merged into') }
          ])
        })
      ))
  })

  describe('tickets built side by side that need the same catch-up', () => {
    const caughtUp = 'integrationCaughtUp[repo-a:main-2]'

    const both = (conducted: { readonly status: string; readonly reason: string }) => {
      const hosted = host(['cr-final-1'])

      const behind = {
        status: 'read',
        repoBindingId: 'repo-a',
        base: { branch: 'kitman/PLAN-1/integration', revision: 'head-0' },
        madeFrom: { branch: 'main', revision: 'main-2' },
        blockers: [{ key: 'KIT-7', integration: 'kitman/OTHER-1/integration', state: 'behind' }],
        readAt: '2026-12-28T10:00:00.000Z'
      }

      return Effect.map(
        planLoop({
          input: { words: 'add SSO to the admin app' },
          outputs: { ...planned, 'drafted/plan': drafted([ticket('api'), ticket('web')]) },
          answers: {
            'chosen/next': 'implement_now',
            'retried[api]/failureAnswered/failed': 'skip_and_dependents',
            'retried[web]/failureAnswered/failed': 'skip_and_dependents'
          },
          hostSteps: {
            'ticketBased[api]/blockersAwaited/baseLooked/read': behind,
            'ticketBased[web]/blockersAwaited/baseLooked/read': behind
          },
          children: {
            [`${caughtUp}/ticketCaughtUp/conductor`]: { ...conducted, unsettled: [], fixRounds: 0, replies: 0 },
            'ticketBuilt[api]/buildTried/build': buildOutput('api'),
            'ticketBuilt[web]/buildTried/build': buildOutput('web')
          },
          activities: hosted.activities
        }),
        run => ({ run, catchUps: hosted.opened.filter(entry => 'target' in entry && entry.target !== undefined) })
      )
    }

    const conductors = (run: Parameters<typeof builds>[0]) =>
      builds(run).filter(([step]) => step.endsWith('/conductor'))

    it('has one Conductor settle the conflict for them all', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { run, catchUps } = yield* both({ status: 'merged', reason: 'Merged' })

          expect(catchUps).toHaveLength(1)
          expect(conductors(run)).toHaveLength(1)
          expect(Exit.isSuccess(run.result) && run.result.value.tickets.map(entry => entry.status)).toEqual([
            'merged',
            'merged'
          ])
        })
      ))

    it('fails each of them, with the reason, when it cannot be settled', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { run } = yield* both({ status: 'needs_you', reason: 'The branches conflict' })

          expect(conductors(run)).toHaveLength(1)
          expect(Exit.isSuccess(run.result) && run.result.value.tickets).toMatchObject([
            { key: 'api', status: 'failed', reason: expect.stringContaining('The branches conflict') },
            { key: 'web', status: 'failed', reason: expect.stringContaining('The branches conflict') }
          ])
        })
      ))
  })

  describe('a plan for a Task whose blocker another plan delivered', () => {
    const read = (state: 'landed' | 'behind' | 'missing') => ({
      status: 'read',
      repoBindingId: 'repo-a',
      base: { branch: 'main', revision: 'main-1' },
      ...(state === 'behind'
        ? {
            base: { branch: 'kitman/docs', revision: 'docs-1' },
            madeFrom: { branch: 'main', revision: 'main-2' },
            start: 'own_work'
          }
        : undefined),
      blockers: [{ key: 'KIT-7', integration: 'kitman/OTHER-1/integration', state }],
      readAt: '2026-12-28T10:00:00.000Z'
    })

    const task = { id: 'task-1', type: { id: 'feature', name: 'Feature' } }

    const planOfTask = (hostSteps: TestLoopScript['hostSteps']) =>
      planLoop({
        context: { task },
        input: { words: 'add SSO to the admin app' },
        outputs: { ...planned, 'drafted/plan': drafted([ticket('web')]) },
        answers: { 'chosen/next': 'finish' },
        ...(hostSteps === undefined ? undefined : { hostSteps }),
        activities: host().activities
      })

    it('drafts nothing until its base has the change, and says both', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* planOfTask({
            'blockersAwaited/baseLooked/read': read('missing'),
            'blockersAwaited/baseLooked#2/read': read('landed')
          })

          expect(run.steps.map(({ name }) => name).slice(0, 6)).toEqual([
            'blockersAwaited/baseLooked/read',
            'blockersAwaited/baseLooked/waiting',
            'blockersAwaited/baseLooked/landed',
            'blockersAwaited/baseLooked#2/read',
            'blockersAwaited/baseLooked#2/held',
            'drafted/plan'
          ])
          expect(Exit.isSuccess(run.result)).toBe(true)
        })
      ))

    it('goes on from its own older branch once the branch its tickets build on has the change', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* planOfTask({ 'blockersAwaited/baseLooked/read': read('behind') })

          expect(run.waits).toEqual([])
          expect(run.hostRequests.find(({ step }) => step === 'blockers-held')?.request).toMatchObject({
            title: 'main has KIT-7'
          })
          expect(Exit.isSuccess(run.result)).toBe(true)
        })
      ))
  })

  describe('verifying what merged together', () => {
    const checkedAt = (revision: string, status: 'passed' | 'failed') => ({
      revision,
      tree: revision,
      passed: status === 'passed',
      checks: [
        {
          name: 'test',
          command: 'bun run test',
          status,
          preExisting: false,
          durationMs: 1,
          evidenceId: `test-${revision}`,
          ...(status === 'failed' ? { failedTests: ['sso.test.ts > signs in'] } : undefined)
        }
      ]
    })

    /** Three tickets that merge as one batch, then one that builds on them. */
    const batch = (script: Partial<TestLoopScript> = {}) => {
      const { merging, activities } = host()

      return Effect.map(
        planLoop({
          input: { words: 'add SSO' },
          outputs: {
            ...planned,
            'drafted/plan': drafted([ticket('api'), ticket('cli'), ticket('web'), ticket('e2e', ['web'])])
          },
          activities,
          ...script,
          answers: { 'chosen/next': 'implement_now', ...script.answers },
          children: {
            ...Object.fromEntries(
              ['api', 'cli', 'web', 'e2e'].map(key => [`ticketBuilt[${key}]/buildTried/build`, buildOutput(key)])
            ),
            ...script.children
          }
        }),
        run => ({ run, merged: merging.map(request => request.changeRequestId) })
      )
    }

    it('verifies the integration branch once for three tickets that merged, and no head twice', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { run, merged } = yield* batch()

          expect(merged).toEqual(['cr-api', 'cr-cli', 'cr-web', 'cr-e2e'])
          // The last ticket merged alone, onto the verified head its Build started from, so its own checks cover it.
          expect(run.verifyLaunches).toEqual([
            {
              step: 'branchVerified[repo-a]/branchChecked/verify',
              revision: 'head-3',
              repoBindingId: 'repo-a',
              tier: 'inner'
            }
          ])
        })
      ))

    it('names the tickets that broke the branch and has it repaired before a later ticket is built', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const repair = 'branchVerified[repo-a]/branchRepaired/ticketBuilt[repair]/buildTried/build'

          const { run, merged } = yield* batch({
            verifications: {
              'branchVerified[repo-a]/branchChecked/verify': checkedAt('head-3', 'failed'),
              'branchVerified[repo-a]/branchChecked#2/verify': checkedAt('head-4', 'passed')
            },
            children: { [repair]: buildOutput('repair') }
          })

          expect(merged).toEqual(['cr-api', 'cr-cli', 'cr-web', 'cr-repair', 'cr-e2e'])
          const words = JSON.stringify(run.childLaunches.find(launch => launch.step === repair)?.input)

          expect(words).toContain('api, cli, web')
          expect(words).toContain('sso.test.ts > signs in')
          expect(run.verifyLaunches.map(({ revision, rerunFailed }) => [revision, rerunFailed])).toEqual([
            ['head-3', undefined],
            ['head-4', true]
          ])
          expect(Exit.isSuccess(run.result) && run.result.value.tickets.map(entry => entry.key)).toEqual([
            'api',
            'cli',
            'web',
            'e2e'
          ])
        })
      ))

    it('asks after two repairs that did not mend the branch, and builds nothing more when told to stop', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const failed = checkedAt('head', 'failed')

          const { run, merged } = yield* batch({
            verifications: Object.fromEntries(
              ['', '#2', '#3'].map(visit => [`branchVerified[repo-a]/branchChecked${visit}/verify`, failed])
            ),
            children: Object.fromEntries(
              ['', '#2'].map(visit => [
                `branchVerified[repo-a]/branchRepaired${visit}/ticketBuilt[repair]/buildTried/build`,
                buildOutput(`repair${visit}`)
              ])
            ),
            answers: { 'branchVerified[repo-a]/branchRepaired#3/broken': 'stop_here' }
          })

          expect(merged).toEqual(['cr-api', 'cr-cli', 'cr-web', 'cr-repair', 'cr-repair#2'])
          expect(Exit.isSuccess(run.result) && run.result.value.stopped).toBe(
            'Stopped because kitman/PLAN-1/integration fails test since api, cli, web merged'
          )
          expect(ticketStatuses(run)).toContainEqual(['e2e', 'skipped'])
        })
      ))

    it('goes on when the checks cannot run, and verifies those tickets with the next that merges', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { run } = yield* batch({
            verifications: {
              'branchVerified[repo-a]/branchChecked/verify': scriptedFailure('No Runner could check it out')
            }
          })

          expect(run.verifyLaunches.map(launch => launch.revision)).toEqual(['head-3', 'head-4'])
          expect(ticketStatuses(run)).toContainEqual(['e2e', 'merged'])
        })
      ))
  })

  it('tells Conductor which unrun tests a person said to merge without, so the catch-up does not ask again', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const notRun = ['test skipped 1 new test on the tree t, so verify never ran them: docker.test.ts > waits']

        const { run } = yield* webLeftBehind({
          answers: { 'ticketBuilt[web]/buildTried/unverified': 'merge' },
          children: {
            'ticketBuilt[web]/buildTried/build': { ...buildOutput('web'), notRun },
            [conductorOfWeb]: conducted('merged', 'Merged at head-2')
          }
        })

        expect(ticketStatuses(run)).toEqual(allMerged)
        expect(run.childLaunches.find(launch => launch.loop === 'conductor')?.input).toMatchObject({
          unattended: true,
          notRun,
          notRunAccepted: true
        })
      })
    ))

  it.each<[string, Partial<TestLoopScript>]>([
    [
      'stopped short of merging',
      { children: { [conductorOfWeb]: conducted('handed_back', 'Merging it in conflicts on src/sso.ts') } }
    ],
    ['failed', { children: { [conductorOfWeb]: scriptedFailure('Merging it in conflicts on src/sso.ts') } }],
    ['was refused', { refusedChildren: { [conductorOfWeb]: 'Merging it in conflicts on src/sso.ts' } }]
  ])('rebuilds a ticket left behind, saying why, when its catch-up %s and nobody answers', (_ended, script) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { run } = yield* timed(webLeftBehind(script))

        const asked = run.questions.find(question => question.step === 'ticketBuilt[web]/mergeTried/conflict')

        expect(asked?.prompt).toContain('could not be caught up: Merging it in conflicts on src/sso.ts')
        expect(ticketStatuses(run)).toEqual(allMerged)
        expect(builds(run).map(([step]) => step)).toContain('ticketBuilt[web]/buildTried#2/build')
      })
    )
  )

  it('rebuilds a conflicting ticket once when nobody answers, then keeps the Question open rather than skip it', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { activities } = host()

        const conflictScript = {
          input: { words: 'add SSO' },
          outputs: { ...planned, 'drafted/plan': drafted([ticket('api'), ticket('web', ['api'])]) },
          children: {
            'ticketBuilt[api]/buildTried/build': buildOutput('api'),
            'ticketBuilt[api]/buildTried#2/build': buildOutput('api')
          },
          activities: {
            ...activities,
            mergeChangeRequest: {
              run: () => Effect.succeed<MergeResult>({ status: 'conflict', reason: 'conflicts' })
            }
          }
        }

        expect(yield* stillWaiting(planLoop({ ...conflictScript, answers: { 'chosen/next': 'implement_now' } }))).toBe(
          true
        )

        const run = yield* planLoopTimed({
          ...conflictScript,
          answers: {
            'chosen/next': 'implement_now',
            'ticketBuilt[api]/mergeTried#2/conflict': 'skip',
            'retried[api]/failureAnswered/failed': 'skip_and_dependents'
          }
        })

        expect(builds(run).map(([step]) => step)).toEqual([
          'ticketBuilt[api]/buildTried/build',
          'ticketBuilt[api]/buildTried#2/build'
        ])
        expect(
          run.questions
            .filter(question => question.step.endsWith('/conflict'))
            .map(question => [
              question.step,
              question.decision?.unanswered !== undefined && 'applies' in question.decision.unanswered
                ? question.decision.unanswered.applies
                : undefined
            ])
        ).toEqual([
          ['ticketBuilt[api]/mergeTried/conflict', 'rebuild'],
          ['ticketBuilt[api]/mergeTried#2/conflict', undefined]
        ])
      })
    ))

  const refusals: readonly (readonly [string, MergeResult, string, string])[] = [
    ['conflicting', { status: 'conflict', reason: 'conflicts' }, 'conflicts with', 'It conflicted with'],
    ['behind', { status: 'conflict', reason: 'behind' }, 'is behind', 'It stayed behind'],
    ['moved', { status: 'moved', head: 'r-pushed' }, 'changed after it was built', 'It conflicted with']
  ]

  it.each(refusals)(
    'says why a %s ticket did not merge, in its Question and its result',
    (_name, refusal, asked, reason) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { activities } = host([], [], new Map(), new Map([['cr-api', refusal]]))

          const run = yield* planLoopTimed({
            input: { words: 'add SSO' },
            outputs: { ...planned, 'drafted/plan': drafted([ticket('api')]) },
            answers: { 'chosen/next': 'implement_now', 'ticketBuilt[api]/mergeTried/conflict': 'skip' },
            children: { 'ticketBuilt[api]/buildTried/build': buildOutput('api') },
            activities
          })

          expect(
            run.questions.find(question => question.step === 'ticketBuilt[api]/mergeTried/conflict')?.prompt
          ).toContain(`${built('api').url}) ${asked}`)
          expect(
            Exit.isSuccess(run.result) && run.result.value.tickets.map(entry => [entry.status, entry.reason])
          ).toEqual([['failed', `${reason} kitman/PLAN-1/integration`]])
        })
      )
  )

  it('records a ticket the forge held back as held, not conflicting, when told to skip it', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { activities } = host([], ['cr-api'])

        const run = yield* planLoopTimed({
          input: { words: 'add SSO' },
          outputs: { ...planned, 'drafted/plan': drafted([ticket('api')]) },
          answers: { 'chosen/next': 'implement_now', 'ticketBuilt[api]/mergeTried/conflict': 'skip' },
          children: { 'ticketBuilt[api]/buildTried/build': buildOutput('api') },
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

        const run = yield* planLoopTimed({
          input: { words: 'add SSO' },
          outputs: { ...planned, 'drafted/plan': drafted([ticket('api'), ticket('web', ['api']), ticket('cli')]) },
          answers: { 'chosen/next': 'implement_now', 'ticketBuilt[api]/mergeTried/conflict': 'skip' },
          children: {
            'ticketBuilt[api]/buildTried/build': buildOutput('api'),
            'ticketBuilt[cli]/buildTried/build': buildOutput('cli')
          },
          activities
        })

        expect(Exit.isSuccess(run.result) && run.result.value.tickets.map(entry => [entry.key, entry.status])).toEqual([
          ['api', 'failed'],
          ['web', 'skipped'],
          ['cli', 'merged']
        ])
        expect(builds(run).map(([step]) => step)).toEqual([
          'ticketBuilt[api]/buildTried/build',
          'ticketBuilt[cli]/buildTried/build'
        ])
        expect(opened).toHaveLength(1)
      })
    ))

  it('skips the transitive dependents of a failed Build, finishes the rest, and lists both', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, activities } = host()

        const run = yield* planLoopTimed({
          input: { words: 'add SSO' },
          outputs: {
            ...planned,
            'drafted/plan': drafted([ticket('api'), ticket('web', ['api']), ticket('e2e', ['web']), ticket('cli')])
          },
          answers: { 'chosen/next': 'implement_now' },
          children: {
            'ticketBuilt[api]/buildTried/build': scriptedFailure('the tests never passed'),
            'ticketBuilt[cli]/buildTried/build': buildOutput('cli')
          },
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

        const skipped = yield* planLoopTimed({
          input: { words: 'add SSO' },
          outputs: { ...planned, 'drafted/plan': drafted([ticket('api'), ticket('web', ['api'])]) },
          answers: { 'chosen/next': 'implement_now' },
          children: { 'ticketBuilt[api]/buildTried/build': { ...buildOutput('api'), notRun } },
          activities: unattended.activities
        })

        expect(
          Exit.isSuccess(skipped.result) && skipped.result.value.tickets.map(entry => [entry.key, entry.status])
        ).toEqual([
          ['api', 'skipped'],
          ['web', 'skipped']
        ])
        expect(skipped.steps.find(step => step.name === 'ticketBuilt[api]/buildTried/unverified')).toMatchObject({
          result: 'skip'
        })

        const told = host()

        const merged = yield* planLoop({
          input: { words: 'add SSO' },
          outputs: { ...planned, 'drafted/plan': drafted([ticket('api')]) },
          answers: { 'chosen/next': 'implement_now', 'ticketBuilt[api]/buildTried/unverified': 'merge' },
          children: { 'ticketBuilt[api]/buildTried/build': { ...buildOutput('api'), notRun } },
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
            'drafted/plan': drafted([ticket('api', ['web']), ticket('web', ['api'])])
          },
          sentBack: { 'drafted/plan': [drafted([ticket('api'), ticket('web', ['api'])])] },
          answers: { 'chosen/next': 'finish' },
          activities: kitman.activities
        })

        expect(Exit.isSuccess(run.result)).toBe(true)
        expect(run.agentLaunches.filter(launch => launch.step === 'drafted/plan')[1]?.prompt).toContain(
          'These tickets block each other in a cycle'
        )
        expect(run.steps.map(step => step.name).indexOf('drafted/plan')).toBeLessThan(
          run.steps.map(step => step.name).indexOf('chosen/next')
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
            'drafted/plan': drafted([ticket('web', ['api'])])
          },
          sentBack: { 'drafted/plan': [drafted([ticket('web', ['api'])])] },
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
          outputs: { ...planned, 'drafted/plan': drafted([ticket('api')]) },
          answers: { 'chosen/next': 'finish' }
        })

        expect(run.steps.filter(step => step.kind === 'ask').map(step => step.name)).toEqual([
          'planReviewed[1]/review',
          'chosen/next'
        ])
      })
    ))

  it('grills through the planner’s own questions in one Step, with no clarify Step or Loop question before the plan', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* planLoop({
          input: { words: 'add SSO' },
          outputs: { ...planned, 'drafted/plan': drafted([ticket('api')]) },
          answers: { 'chosen/next': 'finish' }
        })

        expect(Exit.isSuccess(run.result)).toBe(true)
        const [planning] = run.agentLaunches

        expect(planning).toMatchObject({ step: 'drafted/plan', agent: 'planner', skill: 'grill-with-docs' })
        expect(planning?.prompt).toContain('Interview the person with the Kitman MCP ask tool, one question at a time')
        expect(planning?.prompt).toContain('Write the ADR and glossary changes the grilling settles in the checkout')
        expect(run.steps.filter(step => step.kind === 'ask').map(step => step.name)).toEqual([
          'planReviewed[1]/review',
          'chosen/next'
        ])
      })
    ))

  it('opens a docs ChangeRequest when the planner leaves ADR or glossary changes, and none when it leaves none', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const docs = { title: 'Record the SSO provider decision', summary: 'ADR-0012 picks Okta.' }
        const withDocs = host()

        const documented = yield* planLoop({
          input: { words: 'add SSO' },
          outputs: { ...planned, 'drafted/plan': { ...drafted([ticket('api')]), docs } },
          answers: { 'chosen/next': 'file_as_tasks', 'chosen#2/next': 'finish' },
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
          outputs: { ...planned, 'drafted/plan': drafted([ticket('api')]) },
          answers: { 'chosen/next': 'finish' },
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
            'drafted/plan': drafted([
              { ...ticket('api'), acceptanceCriteria: ['Admins log in', 'Logins are audited'] },
              ticket('done'),
              ticket('web', ['done'])
            ]),
            'drafted/criteria-check': {
              alreadyMet: [
                { key: 'api', criterion: 'Logins are audited' },
                { key: 'done', criterion: 'done works' }
              ]
            }
          },
          answers: { 'chosen/next': 'file_as_tasks', 'chosen#2/next': 'finish' },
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

  it('stops after six menu rounds, files the tickets as Tasks and says why', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { building, activities } = host()

        const refines = Object.fromEntries(
          ['refined', 'refined#2', 'refined#3', 'refined#4', 'refined#5'].flatMap(made => [
            [`${made}/refine-plan`, drafted([ticket('api')])],
            [`${made}/criteria-check`, noneMet]
          ])
        )

        const run = yield* planLoop({
          input: { words: 'add SSO' },
          outputs: { ...planned, 'drafted/plan': drafted([ticket('api')]), ...refines },
          answers: {
            'chosen/next': 'refine',
            'refined/refine': refineWords('Small'),
            'chosen#2/next': 'refine',
            'refined#2/refine': refineWords('Small again'),
            'chosen#3/next': 'file_as_tasks',
            'chosen#4/next': 'refine',
            'refined#3/refine': refineWords('Smaller'),
            'chosen#5/next': 'refine',
            'refined#4/refine': refineWords('Smaller still'),
            'chosen#6/next': 'refine',
            'refined#5/refine': refineWords('Smallest')
          },
          activities
        })

        expect(Exit.isSuccess(run.result) && run.result.value.stopped).toBe(
          'No decision after 6 rounds, so the tickets are filed as Tasks for a person to pick up'
        )
        expect(run.steps.map(step => step.name).filter(name => name.endsWith('-tasks'))).toEqual([
          'filed/file-tasks',
          'filed#2/file-tasks',
          'leftForPickup/release-tasks'
        ])
        expect(building).toEqual(['builds', 'builds', 'releases'])
      })
    ))

  it('leaves nothing for pickup of the Tasks it builds when it fails while it implements them', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { building, activities } = host()

        const run = yield* planLoop({
          input: { words: 'add SSO' },
          outputs: { ...planned, 'drafted/plan': drafted([ticket('api')]) },
          answers: { 'chosen/next': 'file_as_tasks', 'chosen#2/next': 'implement_now' },
          children: { 'ticketBuilt[api]/buildTried/build': buildOutput('api') },
          activities: {
            ...activities,
            mergeChangeRequest: {
              run: () => Effect.fail(new StepFailed({ step: 'merge', reason: 'The forge is down' }))
            }
          }
        })

        expect(Exit.isFailure(run.result)).toBe(true)
        expect(run.steps.map(step => step.name)).toContain('ticketBuilt[api]/mergeTried/merge')
        expect(building).toEqual(['builds'])
      })
    ))

  it('offers no second opinion in its menu', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const exit = yield* Effect.exit(
          planLoop({
            input: { words: 'add SSO' },
            outputs: { ...planned, 'drafted/plan': drafted([ticket('api')]) },
            answers: { 'chosen/next': 'Second opinion' }
          })
        )

        expect(Exit.isFailure(exit)).toBe(true)
        expect(Exit.isFailure(exit) ? String(Cause.squash(exit.cause)) : '').toContain('Second opinion')
      })
    ))

  it('files the plan as Tasks in its Mission when nobody answers, or implements it when started to', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const filing = host()

        const filed = yield* planLoopTimed({
          input: { words: 'add SSO', missionId: 'project-1' },
          outputs: { ...planned, 'drafted/plan': drafted([ticket('api')]) },
          activities: filing.activities
        })

        expect(Exit.isSuccess(filed.result) && filed.result.value).toMatchObject({
          implemented: false,
          tasks: [{ key: 'api', taskId: 'task-api' }]
        })
        expect(filing.projects).toEqual(['project-1', 'project-1'])

        const implementing = host()

        const implemented = yield* planLoopTimed({
          input: { words: 'add SSO', implement: true },
          outputs: { ...planned, 'drafted/plan': drafted([ticket('api')]) },
          children: { 'ticketBuilt[api]/buildTried/build': buildOutput('api') },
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
          outputs: { ...planned, 'drafted/plan': drafted([ticket('api')]) },
          answers: { 'chosen/next': 'file_as_tasks', 'chosen#2/next': 'implement_now' },
          children: { 'ticketBuilt[api]/buildTried/build': buildOutput('api') },
          activities
        })

        expect(Exit.isSuccess(run.result) && run.result.value.implemented).toBe(true)
        // Held from pickup, so the Plan's Build is the Task's only Run.
        expect(created).toEqual([['api']])
        expect(building).toEqual(['builds'])
        expect(builds(run)).toMatchObject([['ticketBuilt[api]/buildTried/build', { taskId: 'task-api' }]])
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
            'drafted/plan': drafted([ticket('api'), ticket('web', ['api'])]),
            'refined/refine-plan': drafted([ticket('api')]),
            'refined/criteria-check': noneMet
          },
          answers: {
            'chosen/next': 'file_as_tasks',
            'chosen#2/next': 'refine',
            'refined/refine': refineWords('No web'),
            'chosen#3/next': 'implement_now'
          },
          children: { 'ticketBuilt[api]/buildTried/build': buildOutput('api') },
          activities
        })

        expect(Exit.isSuccess(run.result) && run.result.value.implemented).toBe(true)
        expect(created).toEqual([['api', 'web'], ['web'], ['api']])
        expect(building).toEqual(['builds', 'releases', 'builds'])
        expect(builds(run)).toMatchObject([['ticketBuilt[api]/buildTried/build', { taskId: 'task-api' }]])
      })
    ))

  it('leaves the filed Tasks for pickup when the Run fails before building them', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { created, building, activities } = host()

        const run = yield* planLoop({
          input: { words: 'add SSO' },
          outputs: { ...planned, 'drafted/plan': drafted([ticket('api')]) },
          answers: {
            'chosen/next': 'file_as_tasks',
            'chosen#2/next': 'refine',
            'refined/refine': refineWords('Smaller')
          },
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
          outputs: { ...planned, 'drafted/plan': drafted([ticket('api'), ticket('web', ['api'])]) },
          answers: {
            'chosen/next': 'file_as_tasks',
            'chosen#2/next': 'implement_now',
            'retried[web]/failureAnswered/failed': 'skip_and_dependents'
          },
          children: { 'ticketBuilt[api]/buildTried/build': buildOutput('api') },
          refusedChildren: { 'ticketBuilt[web]/buildTried/build': { code: 'task_run_unsettled', reason } },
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
          outputs: { ...planned, 'drafted/plan': drafted([ticket('api'), ticket('web', ['api'])]) },
          answers: {
            'chosen/next': 'implement_now',
            'retried[api]/failureAnswered/failed': 'retry_with_steer',
            'retried[api]/failureAnswered/steer': steerWords('Use the v2 endpoint')
          },
          children: {
            'ticketBuilt[api]/buildTried/build': scriptedFailure('the tests never passed'),
            'retried[api]/ticketBuilt[api]/buildTried/build': buildOutput('api'),
            'ticketBuilt[web]/buildTried/build': buildOutput('web')
          },
          activities
        })

        expect(Exit.isSuccess(run.result) && run.result.value.tickets.map(entry => entry.status)).toEqual([
          'merged',
          'merged'
        ])
        expect(
          builds(run).find(([step]) => step === 'retried[api]/ticketBuilt[api]/buildTried/build')?.[1]
        ).toMatchObject({
          words: expect.stringContaining('An earlier Build of this failed. Use the v2 endpoint'),
          taskId: 'task-api'
        })
        // A retry a person started is canceled, so the steered Build may take the ticket's Task.
        expect(run.stopped.map(stopped => stopped.deferredName)).toContain(
          `call/${retriedChildStep('ticketBuilt[api]/buildTried/build', testCalledRunId('build', 'ticketBuilt[api]/buildTried/build'))}`
        )
      })
    ))

  describe('a retry a person starts of a failed ticket Build', () => {
    const apiBuild = 'ticketBuilt[api]/buildTried/build'
    const workspaceDeleted = 'the Runner deleted its workspace'

    /** The journal entry Kitman writes when the retry it admitted under the Plan Run settles. */
    const retrySettled = (failed: { readonly step: string; readonly runId: string }, exit: Schema.Json) => ({
      activities: {},
      deferreds: { [`call/${retriedChildStep(failed.step, failed.runId)}`]: exit }
    })

    const firstBuild = { step: apiBuild, runId: testCalledRunId('build', apiBuild) }

    it('lands a retry of a Build that failed on an infrastructure error, then builds its dependents', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { merging, activities } = host()

          const run = yield* planLoop({
            input: { words: 'add SSO' },
            outputs: { ...planned, 'drafted/plan': drafted([ticket('api'), ticket('docs'), ticket('web', ['api'])]) },
            answers: { 'chosen/next': 'implement_now' },
            children: {
              [apiBuild]: scriptedFailure(workspaceDeleted),
              'ticketBuilt[docs]/buildTried/build': buildOutput('docs'),
              'ticketBuilt[web]/buildTried/build': buildOutput('web')
            },
            first: { 'retried[api]/failureAnswered/answeredOrRetried': 'retried' },
            journal: retrySettled(firstBuild, journalSuccess(buildOutput('api'))),
            activities
          })

          expect(Exit.isSuccess(run.result) && run.result.value.tickets).toMatchObject([
            { key: 'api', status: 'merged', changeRequest: built('api') },
            { key: 'docs', status: 'merged', changeRequest: built('docs') },
            { key: 'web', status: 'merged', changeRequest: built('web') }
          ])
          expect(merging.map(merge => [merge.changeRequestId, merge.head])).toEqual([
            ['cr-docs', 'r-docs'],
            ['cr-api', 'r-api'],
            ['cr-web', 'r-web']
          ])
          expect(builds(run).map(([step]) => step)).toEqual([
            apiBuild,
            'ticketBuilt[docs]/buildTried/build',
            'ticketBuilt[web]/buildTried/build'
          ])
          // Each ticket's Build follows retries from its start, so one a person starts while its wave builds is the plan's.
          expect(run.activities).toEqual(
            expect.arrayContaining([retriesFollowed(apiBuild), retriesFollowed('ticketBuilt[docs]/buildTried/build')])
          )
          expect(run.stopped).toContainEqual({
            step: 'retried[api]/failureAnswered/failed',
            deferredName: 'ask/retried[api]/failureAnswered/failed'
          })
        })
      ))

    it('asks again when the retry fails too, naming why', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { activities } = host()
          const retry = { step: retriedChildStep(apiBuild, firstBuild.runId), runId: 'retry-1' }

          const run = yield* planLoop({
            input: { words: 'add SSO' },
            outputs: { ...planned, 'drafted/plan': drafted([ticket('api')]) },
            answers: {
              'chosen/next': 'implement_now',
              'retried[api]/failureAnswered#2/failed': 'skip_and_dependents'
            },
            children: { [apiBuild]: scriptedFailure(workspaceDeleted) },
            first: {
              'retried[api]/failureAnswered/answeredOrRetried': 'retried',
              'retried[api]/failureAnswered#2/answeredOrRetried': 'answered'
            },
            journal: retrySettled(
              firstBuild,
              journalFailure(JournalChildFailed.make({ ...retry, loop: 'build', reason: 'the tests never passed' }))
            ),
            activities
          })

          expect(
            run.questions.find(question => question.step === 'retried[api]/failureAnswered#2/failed')?.prompt
          ).toContain('the tests never passed')
          expect(Exit.isSuccess(run.result) && run.result.value.tickets).toMatchObject([
            { key: 'api', status: 'failed', reason: 'the tests never passed' }
          ])
        })
      ))

    it('follows a retry still building when its Question skips the ticket by default', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { activities } = host()

          const run = yield* planLoopTimed({
            input: { words: 'add SSO' },
            outputs: { ...planned, 'drafted/plan': drafted([ticket('api')]) },
            answers: { 'chosen/next': 'implement_now' },
            children: { [apiBuild]: scriptedFailure(workspaceDeleted) },
            first: { 'retried[api]/failureAnswered/answeredOrRetried': 'answered' },
            hostSteps: {
              'retried[api]/failureAnswered/children': {
                children: [
                  {
                    runId: 'retry-1',
                    loop: 'build',
                    step: retriedChildStep(apiBuild, firstBuild.runId),
                    status: 'running',
                    paused: false
                  }
                ]
              }
            },
            journal: retrySettled(firstBuild, journalSuccess(buildOutput('api'))),
            activities
          })

          expect(Exit.isSuccess(run.result) && run.result.value.tickets).toMatchObject([
            { key: 'api', status: 'merged', changeRequest: built('api') }
          ])
        })
      ))

    it('skips the ticket when told to and nobody retried it', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { activities } = host()

          const run = yield* planLoopTimed({
            input: { words: 'add SSO' },
            outputs: { ...planned, 'drafted/plan': drafted([ticket('api')]) },
            answers: { 'chosen/next': 'implement_now' },
            children: { [apiBuild]: scriptedFailure(workspaceDeleted) },
            first: { 'retried[api]/failureAnswered/answeredOrRetried': 'answered' },
            activities
          })

          expect(Exit.isSuccess(run.result) && run.result.value.tickets).toMatchObject([
            { key: 'api', status: 'failed', reason: workspaceDeleted }
          ])
          expect(run.stopped).toContainEqual({
            step: retriedChildStep(apiBuild, firstBuild.runId),
            deferredName: `call/${retriedChildStep(apiBuild, firstBuild.runId)}`
          })
        })
      ))
  })

  describe('starting each ticket once its own blockers are merged', () => {
    const buildStep = (key: string) => `ticketBuilt[${key}]/buildTried/build`

    const settledBuilds = (...keys: readonly string[]) =>
      Object.fromEntries(keys.map(key => [buildStep(key), buildOutput(key)]))

    const branchCheck = (visit = '', repo = 'repo-a') => `branchVerified[${repo}]${visit}/branchChecked/verify`

    const passing = (revision: string) => ({ revision, tree: revision, passed: true, checks: [] })

    const failing = (revision: string) => ({
      revision,
      tree: revision,
      passed: false,
      checks: [
        {
          name: 'test',
          command: 'bun run test',
          status: 'failed',
          preExisting: false,
          durationMs: 1,
          evidenceId: `test-${revision}`
        }
      ]
    })

    /** What has the branch checks fail after both repairs, and a person stop the plan there. */
    const stoppedAsBroken = {
      ...Object.fromEntries(
        ['', '#2', '#3'].map(visit => [`branchVerified[repo-a]/branchChecked${visit}/verify`, failing('broken')])
      ),
      ...Object.fromEntries(
        ['', '#2'].map(visit => [
          `branchVerified[repo-a]/branchRepaired${visit}/ticketBuilt[repair]/buildTried/build`,
          buildOutput('repair')
        ])
      ),
      'branchVerified[repo-a]/branchRepaired#3/broken': 'stop_here'
    }

    const failedQuestion = 'retried[api]/failureAnswered/failed'

    const steerQuestion = 'retried[api]/failureAnswered/steer'

    const steered = { [failedQuestion]: 'retry_with_steer', [steerQuestion]: steerWords('Use the v2 endpoint') }

    const retryBuild = 'retried[api]/ticketBuilt[api]/buildTried/build'

    /**
     * A Plan Run on the Runner's engine that implements these tickets, with every Build still open. `retrying` is the
     * failed Build whose retry a person started, still building. `blockersOf` reads what a ticket's Task waits for of
     * other plans, given whether the integration branch was caught up.
     */
    const implementing = (
      tickets: readonly ReturnType<typeof ticket>[],
      retrying?: string,
      blockersOf: (taskId: string | undefined, caughtUp: boolean) => Schema.Json = () => ({ status: 'none' })
    ) =>
      Effect.gen(function* () {
        const merged: string[] = []

        const run = durableRun(plan, {
          input: { words: 'add SSO' },
          granted: plan.capabilities,
          hostStep: ({ hostStep, request }) => {
            const asked = RuntimeType.isJsonObject(request) ? request : {}
            const repoBindingId = RuntimeType.isString(asked.repoBindingId) ? asked.repoBindingId : 'repo-a'

            switch (hostStep) {
              case 'createTasks':
                return { tasks: tickets.map(({ key }) => ({ key, taskId: `task-${key}` })) }
              case 'integrationBranch':
                return { repoBindingId, branch: 'integration', revision: ['base', ...merged].join('+'), created: false }
              case 'blockersInBase':
                return blockersOf(
                  RuntimeType.isJsonObject(asked.ticket) && RuntimeType.isString(asked.ticket.taskId)
                    ? asked.ticket.taskId
                    : undefined,
                  merged.includes('final')
                )
              case 'branch':
                return { repoBindingId, branch: 'integration-base', revision: 'main-2', created: true }
              case 'mergeChangeRequest':
                if (asked.changeRequestId === 'cr-final') return { status: 'conflict', reason: 'behind' }

                if (RuntimeType.isString(asked.changeRequestId)) merged.push(asked.changeRequestId.slice('cr-'.length))

                return { status: 'merged', revision: 'merged' }
              case 'changeRequestBetween':
                return { status: 'open', ...built('final'), opened: true }
              case 'childRuns':
                return {
                  children:
                    retrying === undefined
                      ? []
                      : [
                          {
                            runId: 'retry-1',
                            loop: 'build',
                            step: retriedChildStep(retrying, `run-${retrying}`),
                            status: 'running',
                            paused: false
                          }
                        ]
                }
              default:
                return { artifactId: 'artifact' }
            }
          }
        })

        yield* run.settle({
          'drafted/plan': drafted(tickets),
          'drafted/plan-review': noConcerns,
          'drafted/criteria-check': noneMet,
          'planReviewed[1]/review': { answer: approved, by: 'person' },
          'chosen/next': 'implement_now'
        })

        return {
          ...run,
          merged,
          /** The integration head the retry of `api` started from, once it did. */
          retriedFrom: () => {
            const input = run.children.find(({ step }) => step === retryBuild)?.input

            return RuntimeType.isJsonObject(input) ? input.revision : undefined
          },
          /** Each ticket whose Build started, with the integration head it started from. */
          started: () =>
            run.children.map(({ step, input }) => [
              step.slice('ticketBuilt['.length, step.indexOf(']')),
              RuntimeType.isJsonObject(input) && RuntimeType.isString(input.revision) ? input.revision : undefined
            ]),
          statuses: () => {
            const output = run.output()

            return RuntimeType.isJsonObject(output) && Array.isArray(output.tickets)
              ? output.tickets.map(entry => (RuntimeType.isJsonObject(entry) ? [entry.key, entry.status] : entry))
              : run.failure()
          }
        }
      })

    it('builds a ticket on its merged blocker while an unrelated ticket is still building', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* implementing([ticket('slow'), ticket('api'), ticket('web', ['api'])])

          expect(run.failure()).toBeUndefined()
          expect(run.started()).toEqual([
            ['slow', 'base'],
            ['api', 'base']
          ])
          expect(yield* run.settle(settledBuilds('api'))).toBe('suspended')
          expect(run.started().slice(2)).toEqual([['web', 'base+api']])
          expect(yield* run.settle(settledBuilds('web'))).toBe('suspended')
          expect(run.merged).toEqual(['api', 'web'])
          expect(yield* run.settle(settledBuilds('slow'))).toBe('suspended')
          // It landed on what merged while it was building, so the merged result is verified before it is delivered.
          expect(run.verifications).toEqual([{ step: branchCheck(), revision: 'base+api+web+slow' }])
          expect(yield* run.settle({ [branchCheck()]: passing('base+api+web+slow') })).toBe('completed')
          expect(run.statuses()).toEqual([
            ['slow', 'merged'],
            ['api', 'merged'],
            ['web', 'merged']
          ])
        })
      ))

    it('builds a ticket only once every one of its blockers is merged, from a head with all of them', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* implementing([ticket('api'), ticket('cli', [], 'repo-b'), ticket('web', ['api', 'cli'])])

          yield* run.settle(settledBuilds('api'))
          expect(run.started().map(([key]) => key)).toEqual(['api', 'cli'])
          yield* run.settle(settledBuilds('cli'))
          expect(run.started().slice(2)).toEqual([['web', 'base+api+cli']])
          expect(run.verifications).toEqual([])
        })
      ))

    it('holds a ticket while the merge of its blocker is verified with others, and builds on the verified head', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* implementing([
            ticket('slow'),
            ticket('api'),
            ticket('cli'),
            ticket('web', ['api']),
            ticket('e2e', ['slow'])
          ])

          yield* run.settle(settledBuilds('api', 'cli'))
          expect(run.verifications).toEqual([{ step: branchCheck(), revision: 'base+api+cli' }])
          expect(run.started()).toHaveLength(3)

          // Its merge is not in the head being verified, so what it blocks waits for the next.
          yield* run.settle(settledBuilds('slow'))
          expect(run.started()).toHaveLength(3)

          yield* run.settle({ [branchCheck()]: passing('base+api+cli') })
          expect(run.started().slice(3)).toEqual([['web', 'base+api+cli']])
          expect(run.verifications.slice(1)).toEqual([{ step: branchCheck('#2'), revision: 'base+api+cli+slow' }])

          yield* run.settle({ [branchCheck('#2')]: passing('base+api+cli+slow') })
          expect(run.started().slice(4)).toEqual([['e2e', 'base+api+cli+slow']])
        })
      ))

    it('skips only the dependents of a failed ticket, while its Question is open and other tickets go on', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* implementing([
            ticket('api'),
            ticket('cli'),
            ticket('web', ['api']),
            ticket('e2e', ['web']),
            ticket('docs', ['cli'])
          ])

          yield* run.fail({ [buildStep('api')]: 'the tests never passed' })
          yield* run.settle(settledBuilds('cli'))
          expect(run.started().slice(2)).toEqual([['docs', 'base+cli']])

          yield* run.settle(settledBuilds('docs'))
          expect(yield* run.settle({ 'retried[api]/failureAnswered/failed': 'skip_and_dependents' })).toBe('completed')
          expect(run.statuses()).toEqual([
            ['api', 'failed'],
            ['cli', 'merged'],
            ['web', 'skipped'],
            ['e2e', 'skipped'],
            ['docs', 'merged']
          ])
        })
      ))

    it('asks about a failed ticket only once what merged beside it is verified, as a retry builds on it', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* implementing([ticket('api'), ticket('cli'), ticket('docs')])
          const asked = 'retried[api]/failureAnswered/failed'

          yield* run.fail({ [buildStep('api')]: 'the tests never passed' })
          expect(run.questions).toContain(asked)

          const beside = yield* implementing([ticket('cli'), ticket('docs'), ticket('api')])

          yield* beside.settle(settledBuilds('cli', 'docs'))
          yield* beside.fail({ [buildStep('api')]: 'the tests never passed' })
          expect(beside.questions).not.toContain(asked)
          yield* beside.settle({ [branchCheck()]: passing('base+cli+docs') })
          expect(beside.questions).toContain(asked)
        })
      ))

    it('starts nothing more once told to stop, asks about no other failed ticket, and lands what is building', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* implementing([
            ticket('api'),
            ticket('cli'),
            ticket('slow'),
            ticket('web', ['api']),
            ticket('e2e', ['slow'])
          ])

          yield* run.fail({ [buildStep('api')]: 'the tests never passed', [buildStep('cli')]: 'no flag parser' })
          expect(run.questions).toContain('retried[api]/failureAnswered/failed')
          expect(yield* run.settle({ 'retried[api]/failureAnswered/failed': 'stop_here' })).toBe('suspended')
          expect(yield* run.settle(settledBuilds('slow'))).toBe('completed')
          expect(run.started()).toHaveLength(3)
          expect(run.questions).not.toContain('retried[cli]/failureAnswered/failed')
          expect(run.statuses()).toEqual([
            ['api', 'failed'],
            ['cli', 'failed'],
            ['slow', 'merged'],
            ['web', 'skipped'],
            ['e2e', 'skipped']
          ])
        })
      ))

    it('withdraws the Question about a failed ticket once told to stop, and starts no retry of it', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* implementing([ticket('api'), ticket('cli'), ticket('docs'), ticket('web', ['api'])])

          yield* run.fail({ [buildStep('api')]: 'the tests never passed' })
          yield* run.settle({ [failedQuestion]: 'retry_with_steer' })
          expect(run.questions).toContain(steerQuestion)
          yield* run.settle(settledBuilds('cli', 'docs'))

          expect(yield* run.settle(stoppedAsBroken)).toBe('completed')
          expect(run.stopped).toContain(`ask/${steerQuestion}`)
          expect(run.retriedFrom()).toBeUndefined()
          expect(run.statuses()).toEqual([
            ['api', 'failed'],
            ['cli', 'merged'],
            ['docs', 'merged'],
            ['web', 'skipped']
          ])
        })
      ))

    it('starts no retry a person asked for that still waited for the checks when the plan was stopped', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* implementing([ticket('api'), ticket('cli'), ticket('docs')])

          yield* run.fail({ [buildStep('api')]: 'the tests never passed' })
          yield* run.settle(settledBuilds('cli', 'docs'))
          yield* run.settle(steered)

          expect(yield* run.settle(stoppedAsBroken)).toBe('completed')
          expect(run.retriedFrom()).toBeUndefined()
          expect(run.statuses()).toContainEqual(['api', 'failed'])
        })
      ))

    it('lands a retry that was building when told to stop, and asks nothing more when it fails', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const stoppedBeside = Effect.gen(function* () {
            const run = yield* implementing([ticket('api'), ticket('cli'), ticket('docs')])

            yield* run.fail({ [buildStep('api')]: 'the tests never passed' })
            yield* run.settle(steered)
            expect(run.retriedFrom()).toBe('base')
            yield* run.settle(settledBuilds('cli', 'docs'))
            expect(yield* run.settle(stoppedAsBroken)).toBe('suspended')

            return run
          })

          const landing = yield* stoppedBeside

          expect(yield* landing.settle({ [retryBuild]: buildOutput('api') })).toBe('completed')
          expect(landing.statuses()).toContainEqual(['api', 'merged'])

          const failingAgain = yield* stoppedBeside

          expect(yield* failingAgain.fail({ [retryBuild]: 'v2 has no login' })).toBe('completed')
          expect(failingAgain.questions).not.toContain('retried[api]/failureAnswered#2/failed')
          expect(failingAgain.statuses()).toContainEqual(['api', 'failed'])
        })
      ))

    it('lands a retry a person started of the failed Build that was still building when told to stop', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* implementing([ticket('api'), ticket('cli'), ticket('docs')], buildStep('api'))

          yield* run.fail({ [buildStep('api')]: 'the Runner deleted its workspace' })
          yield* run.settle(settledBuilds('cli', 'docs'))
          expect(yield* run.settle(stoppedAsBroken)).toBe('suspended')
          expect(run.stopped).toContain(`ask/${failedQuestion}`)

          expect(yield* run.settleRetry(buildStep('api'), buildOutput('api'))).toBe('completed')
          expect(run.statuses()).toContainEqual(['api', 'merged'])
        })
      ))

    it('starts a retry answered while the branch is checked or repaired only from the head that passes', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* implementing([ticket('api'), ticket('cli'), ticket('docs')])

          yield* run.fail({ [buildStep('api')]: 'the tests never passed' })
          yield* run.settle(settledBuilds('cli', 'docs'))
          yield* run.settle(steered)
          expect(run.retriedFrom()).toBeUndefined()

          yield* run.settle({
            [branchCheck()]: failing('base+cli+docs'),
            'branchVerified[repo-a]/branchRepaired/ticketBuilt[repair]/buildTried/build': buildOutput('repair')
          })
          expect(run.retriedFrom()).toBeUndefined()

          yield* run.settle({ 'branchVerified[repo-a]/branchChecked#2/verify': passing('base+cli+docs+repair') })
          expect(run.retriedFrom()).toBe('base+cli+docs+repair')

          // Nothing merged since the head it was built on, so its own checks cover the merged result.
          expect(yield* run.settle({ [retryBuild]: buildOutput('api') })).toBe('completed')
          expect(run.verifications).toHaveLength(2)
        })
      ))

    it('starts a retry from the last verified head while later merges are checked', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* implementing(['cli', 'docs', 'api', 'e2e', 'slow'].map(key => ticket(key)))

          yield* run.settle(settledBuilds('cli', 'docs'))
          yield* run.settle({ [branchCheck()]: passing('base+cli+docs') })
          yield* run.fail({ [buildStep('api')]: 'the tests never passed' })
          yield* run.settle(settledBuilds('e2e'))
          yield* run.settle(steered)
          expect(run.retriedFrom()).toBe('base+cli+docs')

          yield* run.settle({ [branchCheck('#2')]: passing('base+cli+docs+e2e') })
          yield* run.settle({ [retryBuild]: buildOutput('api') })
          expect(run.verifications.slice(2)).toEqual([{ step: branchCheck('#3'), revision: 'base+cli+docs+e2e+api' }])
        })
      ))

    it('verifies a retry a person started of the failed Build with what merged since that Build started', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* implementing([ticket('api'), ticket('cli')])

          yield* run.settle(settledBuilds('cli'))
          yield* run.fail({ [buildStep('api')]: 'the Runner deleted its workspace' })
          yield* run.settleRetry(buildStep('api'), buildOutput('api'))

          expect(run.verifications).toEqual([{ step: branchCheck(), revision: 'base+cli+api' }])
          expect(yield* run.settle({ [branchCheck()]: passing('base+cli+api') })).toBe('completed')
        })
      ))

    it('holds a ticket while the merge of its blocker is verified in another repository', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* implementing([
            ticket('cli', [], 'repo-b'),
            ticket('cli2', [], 'repo-b'),
            ticket('web', ['cli'], 'repo-a')
          ])

          yield* run.settle(settledBuilds('cli', 'cli2'))
          expect(run.verifications).toEqual([{ step: branchCheck('', 'repo-b'), revision: 'base+cli+cli2' }])
          expect(run.started()).toHaveLength(2)

          yield* run.settle({ [branchCheck('', 'repo-b')]: passing('base+cli+cli2') })
          expect(run.started().slice(2)).toEqual([['web', 'base+cli+cli2']])
        })
      ))

    it('starts a ticket with no blocker among the merges its repository first verifies, from the head before them', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* implementing([
            ticket('api', [], 'repo-a'),
            ticket('docs', [], 'repo-a'),
            ticket('cli', [], 'repo-b'),
            ticket('web', ['cli'], 'repo-a')
          ])

          yield* run.settle(settledBuilds('api', 'docs'))
          expect(run.verifications).toHaveLength(1)
          yield* run.settle(settledBuilds('cli'))
          expect(run.started().slice(3)).toEqual([['web', 'base']])
        })
      ))

    it('builds a ticket on what its blockers were built on, though a later batch is still being verified', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* implementing([
            ticket('api'),
            ticket('docs'),
            ticket('cli', ['api']),
            ticket('web', ['cli'])
          ])

          yield* run.settle(settledBuilds('api'))
          // It builds on api's merge, finds nothing to change, and merges no ChangeRequest that the checks would name.
          yield* run.settle(settledBuilds('docs'))
          yield* run.settle({
            [buildStep('cli')]: {
              status: 'nothing_to_do',
              summary: 'api has it',
              claims: [],
              criteria: [],
              revision: 'base+api',
              tree: 'tree'
            }
          })
          expect(run.started()).toHaveLength(3)

          yield* run.settle({ [branchCheck()]: passing('base+api+docs') })
          expect(run.started().slice(3)).toEqual([['web', 'base+api+docs']])
        })
      ))

    it('holds a ticket that names no repository while its blocker is verified in the default one', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* implementing([
            ticket('api', [], 'repo-a'),
            ticket('cli', [], 'repo-a'),
            ticket('web', ['api'])
          ])

          yield* run.settle(settledBuilds('api', 'cli'))
          expect(run.started()).toHaveLength(2)
          yield* run.settle({ [branchCheck()]: passing('base+api+cli') })
          expect(run.started().slice(2)).toEqual([['web', 'base+api+cli']])
        })
      ))

    describe('beside a blocker another plan delivered', () => {
      const read = (state: 'missing' | 'behind' | 'merged_in') => ({
        status: 'read',
        repoBindingId: 'repo-a',
        base: { branch: 'integration', revision: 'base' },
        madeFrom: { branch: 'main', revision: 'main-2' },
        blockers: [{ key: 'KIT-7', integration: 'kitman/OTHER-1/integration', state }],
        readAt: '2026-12-28T10:00:00.000Z'
      })

      const landed = { type: 'change_request.closed', payload: { merged: true } }
      const conductor = 'integrationCaughtUp[repo-a:main-2]/ticketCaughtUp/conductor'
      const conducted = { unsettled: [], fixRounds: 0, replies: 0 }

      const waitOf = (key: string) => `ticketBased[${key}]/blockersAwaited/baseLooked/landed`

      const conductors = (run: { readonly children: readonly { readonly step: string }[] }) =>
        run.children.flatMap(({ step }) => (step.endsWith('/conductor') ? [step] : []))

      it('builds other tickets and their dependents while a ticket waits for it', () =>
        Effect.runPromise(
          Effect.gen(function* () {
            let state: 'missing' | 'merged_in' = 'missing'

            const run = yield* implementing(
              [ticket('held'), ticket('api'), ticket('web', ['api'])],
              undefined,
              taskId => (taskId === 'task-held' ? read(state) : { status: 'none' })
            )

            yield* run.settle(settledBuilds('api'))
            expect(run.started()).toEqual([
              ['api', 'base'],
              ['web', 'base+api']
            ])

            state = 'merged_in'
            yield* run.settle({ [waitOf('held')]: landed })
            expect(run.started().slice(2)).toEqual([['held', 'base+api']])

            expect(yield* run.settle(settledBuilds('web', 'held'))).toBe('suspended')
            expect(yield* run.settle({ [branchCheck()]: passing('base+api+web+held') })).toBe('completed')
          })
        ))

      it('catches the branch up once for every ticket that needs it, however often the Run is resumed', () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const run = yield* implementing(
              [ticket('api'), ticket('web'), ticket('cli'), ticket('docs', ['cli'])],
              undefined,
              (taskId, caughtUp) =>
                taskId === 'task-cli' ? { status: 'none' } : read(caughtUp ? 'merged_in' : 'behind')
            )

            // `docs` starts to need it while it is going.
            yield* run.settle(settledBuilds('cli'))
            expect(conductors(run)).toEqual([conductor])
            expect(run.children).toHaveLength(2)

            run.merged.push('final')
            yield* run.settle({ [conductor]: { status: 'merged', reason: 'Merged', ...conducted } })
            expect(run.children.slice(2).map(({ step }) => step)).toEqual(['api', 'web', 'docs'].map(buildStep))

            for (const key of ['docs', 'web', 'api']) yield* run.settle(settledBuilds(key))
            expect(run.failure()).toBeUndefined()
            expect(conductors(run)).toEqual([conductor])
            expect(run.children).toHaveLength(5)
            expect(yield* run.settle({ [branchCheck()]: passing('all'), [branchCheck('#2')]: passing('all') })).toBe(
              'completed'
            )
            expect(run.statuses()).toEqual(['api', 'web', 'cli', 'docs'].map(key => [key, 'merged']))
          })
        ))

      it('starts no Build of a ticket that still waits for it, or for a catch-up, once told to stop', () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const run = yield* implementing(
              [ticket('api'), ticket('held'), ticket('behind'), ticket('web', ['held'])],
              undefined,
              taskId =>
                taskId === 'task-held'
                  ? read('missing')
                  : taskId === 'task-behind'
                    ? read('behind')
                    : { status: 'none' }
            )

            yield* run.fail({ [buildStep('api')]: 'the tests never passed' })
            expect(yield* run.settle({ [failedQuestion]: 'stop_here' })).toBe('completed')
            expect(run.stopped).toContain(`wait_for/${waitOf('held')}`)
            expect(run.stopped).toContain(`call/${conductor}`)
            expect(run.statuses()).toEqual([
              ['api', 'failed'],
              ['held', 'skipped'],
              ['behind', 'skipped'],
              ['web', 'skipped']
            ])
          })
        ))

      describe('when a retry needs the catch-up too', () => {
        const again = 'integrationCaughtUp[repo-a:main-2]#2/ticketCaughtUp/conductor'
        const needsYou = { status: 'needs_you', reason: 'The branches conflict', ...conducted }
        const resumedBuild = 'retried[api]#2/ticketBuilt[api]/buildTried/build'

        /** `api` failed as the catch-up it needs did, and its steered retry has that catch-up going again. */
        const retrying = (...others: readonly ReturnType<typeof ticket>[]) =>
          Effect.gen(function* () {
            const run = yield* implementing([ticket('api'), ...others], undefined, (taskId, caughtUp) =>
              taskId === 'task-api' || taskId === 'task-later'
                ? read(caughtUp ? 'merged_in' : 'behind')
                : { status: 'none' }
            )

            yield* run.settle({ [conductor]: needsYou })
            yield* run.settle(steered)
            expect(conductors(run)).toEqual([conductor, again])

            return run
          })

        it('shares it with a ticket that becomes ready meanwhile, and builds both on what it merged', () =>
          Effect.runPromise(
            Effect.gen(function* () {
              const run = yield* retrying(ticket('cli'), ticket('later', ['cli']))

              yield* run.settle(settledBuilds('cli'))
              expect(conductors(run)).toEqual([conductor, again])

              run.merged.push('final')
              yield* run.settle({ [again]: { status: 'merged', reason: 'Merged', ...conducted } })
              expect(conductors(run)).toEqual([conductor, again])

              const builds = run.children.filter(({ step }) => [resumedBuild, buildStep('later')].includes(step))

              expect(builds.map(({ input }) => input)).toEqual([
                expect.objectContaining({ revision: 'base+cli+final' }),
                expect.objectContaining({ revision: 'base+cli+final' })
              ])
              expect(JSON.stringify(builds.find(({ step }) => step === resumedBuild)?.input)).toContain(
                'Use the v2 endpoint'
              )

              yield* run.settle({ [resumedBuild]: buildOutput('api'), ...settledBuilds('later') })
              expect(yield* run.settle({ [branchCheck()]: passing('all') })).toBe('completed')
              expect(run.statuses()).toEqual(['api', 'cli', 'later'].map(key => [key, 'merged']))
            })
          ))

        it('asks about the ticket again, and about no other meanwhile, when it fails again', () =>
          Effect.runPromise(
            Effect.gen(function* () {
              const run = yield* retrying(ticket('cli'))

              yield* run.fail({ [buildStep('cli')]: 'no flag parser' })
              expect(run.questions).not.toContain('retried[cli]/failureAnswered/failed')

              yield* run.settle({ [again]: needsYou })
              expect(run.questions).toContain('retried[api]#2/failureAnswered/failed')
              expect(run.questions).not.toContain('retried[cli]/failureAnswered/failed')

              yield* run.settle({ 'retried[api]#2/failureAnswered/failed': 'skip_and_dependents' })
              expect(run.questions).toContain('retried[cli]/failureAnswered/failed')
            })
          ))

        it('stops it and starts no retry once the plan is stopped', () =>
          Effect.runPromise(
            Effect.gen(function* () {
              const run = yield* retrying(ticket('cli'), ticket('docs'), ticket('web', ['api']))

              yield* run.settle(settledBuilds('cli', 'docs'))
              expect(yield* run.settle(stoppedAsBroken)).toBe('completed')
              expect(run.stopped).toContain(`call/${again}`)
              expect(run.children.map(({ step }) => step)).not.toContain(resumedBuild)
              expect(run.statuses()).toEqual([
                ['api', 'failed'],
                ['cli', 'merged'],
                ['docs', 'merged'],
                ['web', 'skipped']
              ])
            })
          ))
      })

      it('verifies a ticket that lands after a catch-up its Build started before', () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const run = yield* implementing([ticket('api'), ticket('web')], undefined, (taskId, caughtUp) =>
              taskId === 'task-api' ? read(caughtUp ? 'merged_in' : 'behind') : { status: 'none' }
            )

            run.merged.push('final')
            yield* run.settle({ [conductor]: { status: 'merged', reason: 'Merged', ...conducted } })
            yield* run.settle(settledBuilds('web'))
            expect(run.verifications).toEqual([{ step: branchCheck(), revision: 'base+final+web' }])
          })
        ))

      it('verifies nothing when the first ticket to land after a catch-up was built on it', () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const run = yield* implementing([ticket('api')], undefined, (_, caughtUp) =>
              read(caughtUp ? 'merged_in' : 'behind')
            )

            run.merged.push('final')
            yield* run.settle({ [conductor]: { status: 'merged', reason: 'Merged', ...conducted } })
            expect(yield* run.settle(settledBuilds('api'))).toBe('completed')
            expect(run.verifications).toEqual([])
          })
        ))

      it('verifies nothing when a ticket that waited lands alone on the head read once its wait ended', () =>
        Effect.runPromise(
          Effect.gen(function* () {
            let state: 'missing' | 'merged_in' = 'missing'

            const run = yield* implementing([ticket('held'), ticket('api')], undefined, taskId =>
              taskId === 'task-held' ? read(state) : { status: 'none' }
            )

            yield* run.settle(settledBuilds('api'))
            state = 'merged_in'
            yield* run.settle({ [waitOf('held')]: landed })
            expect(run.started().slice(1)).toEqual([['held', 'base+api']])
            expect(yield* run.settle(settledBuilds('held'))).toBe('completed')
            expect(run.verifications).toEqual([])
          })
        ))
    })

    it('starts no Build of a ticket whose wait ends as it is told to stop', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          let hasLanded = false
          const landing = 'ticketBased[held]/blockersAwaited/baseLooked/landed'

          const run = yield* implementing([ticket('api'), ticket('held')], undefined, taskId =>
            taskId === 'task-held' && !hasLanded
              ? {
                  status: 'read',
                  repoBindingId: 'repo-a',
                  base: { branch: 'integration', revision: 'base' },
                  blockers: [{ key: 'KIT-7', integration: 'kitman/OTHER-1/integration', state: 'missing' }],
                  readAt: '2026-12-28T10:00:00.000Z'
                }
              : { status: 'none' }
          )

          yield* run.fail({ [buildStep('api')]: 'the tests never passed' })
          hasLanded = true

          const ended = yield* run.settle({
            [failedQuestion]: 'stop_here',
            [landing]: { type: 'change_request.closed', payload: { merged: true } }
          })

          expect(ended).toBe('completed')
          expect(run.started()).toHaveLength(1)
          expect(run.statuses()).toEqual([
            ['api', 'failed'],
            ['held', 'skipped']
          ])
        })
      ))

    it('starts each Build once, whichever order the Builds settle in and however often the Run is resumed', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const tickets = [
            ticket('a'),
            ticket('b'),
            ticket('c'),
            ticket('d', ['c']),
            ticket('e', ['b', 'd']),
            ticket('f', ['a'])
          ]

          const run = yield* implementing(tickets)
          let checks = 0

          for (const key of ['c', 'd', 'b', 'e', 'a', 'f']) {
            yield* run.settle(settledBuilds(key))

            for (; checks < run.verifications.length; checks++) {
              const { step, revision = '' } = run.verifications[checks] ?? { step: '' }

              yield* run.settle({ [step]: passing(revision) })
            }
          }

          expect(run.failure()).toBeUndefined()
          expect(run.statuses()).toEqual(tickets.map(({ key }) => [key, 'merged']))
          expect(run.started().map(([key]) => key)).toEqual(['a', 'b', 'c', 'd', 'e', 'f'])

          for (const [key, revision] of run.started())
            for (const blocker of tickets.find(entry => entry.key === key)?.blockedBy ?? [])
              expect(revision?.split('+')).toContain(blocker)
        })
      ))
  })

  it('stops building when told to after a failed ticket, and says so for the rest', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { activities } = host()

        const run = yield* planLoop({
          input: { words: 'add SSO' },
          outputs: {
            ...planned,
            'drafted/plan': drafted([ticket('api'), ticket('cli', ['api']), ticket('docs', ['cli'])])
          },
          answers: { 'chosen/next': 'implement_now', 'retried[api]/failureAnswered/failed': 'stop_here' },
          children: { 'ticketBuilt[api]/buildTried/build': scriptedFailure('the tests never passed') },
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

  it('asks about no other failed ticket of the wave once told to stop', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { activities } = host()

        const run = yield* planLoop({
          input: { words: 'add SSO' },
          outputs: { ...planned, 'drafted/plan': drafted([ticket('api'), ticket('cli')]) },
          answers: { 'chosen/next': 'implement_now', 'retried[api]/failureAnswered/failed': 'stop_here' },
          children: {
            'ticketBuilt[api]/buildTried/build': scriptedFailure('the tests never passed'),
            'ticketBuilt[cli]/buildTried/build': scriptedFailure('no flag parser')
          },
          activities
        })

        expect(run.questions.map(question => question.step).filter(step => step.startsWith('retried'))).toEqual([
          'retried[api]/failureAnswered/failed'
        ])
        expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({
          stopped: 'Stopped after api failed',
          tickets: [
            { key: 'api', status: 'failed', reason: 'the tests never passed' },
            { key: 'cli', status: 'failed', reason: 'no flag parser' }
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
          '## UI work',
          '`none`: Only the API changes',
          '## Out of scope',
          '- SAML\n- Self-service sign-up',
          '## Tickets',
          '### api: Build api',
          'What api needs',
          '- [ ] api works'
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
            placed('c2', 'Build api', 18, 'Name what the API does.'),
            { id: 'c3', quote: 'gone', body: 'Not in the plan.', line: 2 }
          ]
        }

        const revised = { ...drafted([ticket('api')]), spec: '# Single sign-on\n\nEveryone signs in with SSO.' }

        const run = yield* testLoop(plan, {
          context: taskless,
          input: { words: 'add SSO to the admin app' },
          outputs: {
            ...planned,
            'drafted/plan': drafted([ticket('api')]),
            'planReviewed[1]/revise-plan': {
              ...revised,
              addressed: [{ comment: 'c1', how: 'Everyone signs in now' }],
              declined: [{ comment: 'c2', why: 'The ticket already names it' }]
            },
            'planReviewed[1]/criteria-check': noneMet
          },
          answers: {
            'planReviewed[1]/review': planReviewNotesAnswer(review),
            'planReviewed[2]/review': approved,
            'chosen/next': 'finish'
          },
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
        expect(run.questions.map(question => question.step)).toEqual([
          'planReviewed[1]/review',
          'planReviewed[2]/review',
          'chosen/next'
        ])

        const revise = run.agentLaunches.find(launch => launch.step === 'planReviewed[1]/revise-plan')

        expect(revise?.agent).toBe('planner')
        expect(revise?.prompt).toContain('c1, on line 5: "Admins"\nMembers sign in too.')
        expect(revise?.prompt).toContain('c2, on line 18: "Build api"\nName what the API does.')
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
                { ...review.comments[1], quote: 'Build api', line: 18 },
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

  it('refuses words, a mixed decision, a claimed unattended approval or a review of another revision', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const comments = [{ id: 'c1', body: 'Split it' }]

        for (const words of [
          'lgtm',
          'Approve plan',
          'Add a web ticket',
          JSON.stringify({ approve: true, planReview: { revision: 1, comments } }),
          JSON.stringify({ approve: true, unattended: true }),
          JSON.stringify({ approve: true }),
          JSON.stringify({ decision: 'request_changes', revision: 1, notes: [] }),
          planReviewNotesAnswer({ revision: 2, comments })
        ]) {
          const exit = yield* Effect.exit(
            testLoop(plan, {
              context: taskless,
              input: { words: 'add SSO' },
              outputs: { ...planned, 'drafted/plan': drafted([ticket('api')]) },
              answers: { 'planReviewed[1]/review': words, 'chosen/next': 'finish' }
            })
          )

          expect(Exit.isFailure(exit)).toBe(true)
          expect(Exit.isFailure(exit) ? String(Cause.squash(exit.cause)) : '').toContain('planReviewed[1]/review')
        }
      })
    ))

  it('declares the decision schema its review Question accepts, with approve/request_changes and notes schema', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* planLoop({
          input: { words: 'add SSO' },
          outputs: { ...planned, 'drafted/plan': drafted([ticket('api')]) },
          answers: { 'chosen/next': 'finish' }
        })

        const review = run.questions.find(question => question.step === 'planReviewed[1]/review')

        expect(review?.decision?.options?.map(option => option.id)).toEqual(['approve', 'request_changes'])
        expect(review?.decision?.options?.[0]?.action).toBe('Approve plan')
        expect(review?.decision?.recommendation).toMatchObject({ option: 'approve' })
        expect(review?.decision?.answerSchema?.description).toContain('"decision":"request_changes"')
      })
    ))

  it('carries tickets and concerns tables in review, files on approve, and delivers structured per-ticket notes on request_changes', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        expect('readPlanDecision' in sdkLoop).toBe(false)

        const { created, activities } = host()

        const firstTickets = [
          { ...ticket('api'), domain: 'backend' as const },
          { ...ticket('web', ['api']), domain: 'frontend' as const }
        ]

        const notesPayload = JSON.stringify({
          decision: 'request_changes',
          revision: 1,
          notes: [{ ticket: 'api', note: 'Split login and logout' }]
        })

        expect(answerValue(planReviewNotes(1), notesPayload)?.value).toEqual({
          decision: 'request_changes',
          revision: 1,
          notes: [{ ticket: 'api', note: 'Split login and logout' }]
        })

        const run = yield* testLoop(plan, {
          context: taskless,
          input: { words: 'add SSO' },
          outputs: {
            ...planned,
            'drafted/plan': drafted(firstTickets),
            'drafted/plan-review': { concerns: [{ ticket: 'api', concern: 'Too broad' }] },
            'drafted/plan-review:revise': {
              ...drafted(firstTickets),
              declined: [{ concern: 'c1', why: 'Kept together for now' }]
            },
            'drafted/plan-review:recheck': {
              concerns: [{ ticket: 'api', concern: 'Still too broad', earlier: 'c1' }]
            },
            'planReviewed[1]/revise-plan': {
              ...drafted([ticket('login'), ticket('logout', ['login'])]),
              addressed: [{ comment: 'n1', how: 'Split api' }],
              declined: []
            },
            'planReviewed[1]/criteria-check': noneMet
          },
          answers: {
            'planReviewed[1]/review': notesPayload,
            'planReviewed[2]/review': 'approve',
            'chosen/next': 'file_as_tasks',
            'chosen#2/next': 'finish'
          },
          activities
        })

        expect(Exit.isSuccess(run.result)).toBe(true)

        const firstReview = run.questions.find(question => question.step === 'planReviewed[1]/review')

        expect(firstReview?.humanOnly).toBe(true)
        expect(firstReview?.decision?.unanswered).toEqual({ waits: true })
        expect(firstReview?.decision?.blocks).toEqual([
          {
            kind: 'table',
            columns: ['key', 'title', 'domain', 'blockers'],
            rows: [
              ['api', 'Build api', 'backend', '—'],
              ['web', 'Build web', 'frontend', 'api']
            ]
          },
          {
            kind: 'table',
            columns: ['Ticket', 'Concern', 'Criterion', 'Declined'],
            rows: [['api', 'Still too broad', '—', 'Kept together for now']]
          }
        ])

        const revisePrompt = run.agentLaunches.find(launch => launch.step === 'planReviewed[1]/revise-plan')?.prompt

        expect(revisePrompt).toContain('[api] Split login and logout')
        // Filed once, then released for pickup on Finish.
        expect(created).toEqual([
          ['login', 'logout'],
          ['login', 'logout']
        ])
      })
    ))

  it('supports bare request_changes via review-notes, keep_plan on refine, and address_failure on steer', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { activities } = host()

        const run = yield* testLoop(plan, {
          context: taskless,
          input: { words: 'add SSO' },
          outputs: {
            ...planned,
            'drafted/plan': drafted([ticket('api')]),
            'planReviewed[1]/revise-plan': {
              ...drafted([ticket('api')]),
              addressed: [],
              declined: []
            },
            'planReviewed[1]/criteria-check': noneMet
          },
          answers: {
            'planReviewed[1]/review': 'request_changes',
            'planReviewed[1]/review-notes': JSON.stringify({
              decision: 'request_changes',
              revision: 1,
              notes: [{ ticket: 'api', note: 'Add tests' }]
            }),
            'planReviewed[2]/review': 'approve',
            'chosen/next': 'refine',
            'refined/refine': 'keep_plan',
            'chosen#2/next': 'implement_now',
            'retried[api]/failureAnswered/failed': 'retry_with_steer',
            'retried[api]/failureAnswered/steer': 'address_failure'
          },
          children: {
            'ticketBuilt[api]/buildTried/build': scriptedFailure('timeout on /sso'),
            'retried[api]/ticketBuilt[api]/buildTried/build': buildOutput('api')
          },
          activities
        })

        expect(Exit.isSuccess(run.result)).toBe(true)
        expect(run.agentLaunches.find(launch => launch.step === 'planReviewed[1]/revise-plan')?.prompt).toContain(
          '[api] Add tests'
        )
        expect(run.agentLaunches.find(launch => launch.step === 'refined/refine-plan')).toBeUndefined()

        const retryInput = run.childLaunches.find(
          launch => launch.step === 'retried[api]/ticketBuilt[api]/buildTried/build'
        )?.input

        expect(RuntimeType.isJsonObject(retryInput) ? retryInput.words : undefined).toContain(
          'Address the failure: timeout on /sso'
        )
      })
    ))

  it('asks a person to approve each revision a Refine makes before it offers the menu again', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* testLoop(plan, {
          context: taskless,
          input: { words: 'add SSO' },
          outputs: {
            ...planned,
            'drafted/plan': drafted([ticket('api')]),
            'refined/refine-plan': drafted([ticket('api'), ticket('web')]),
            'refined/criteria-check': noneMet
          },
          answers: {
            'planReviewed[1]/review': approved,
            'chosen/next': 'refine',
            'refined/refine': refineWords('Add a web ticket'),
            'planReviewed[2]/review': approved,
            'chosen#2/next': 'finish'
          }
        })

        expect(Exit.isSuccess(run.result)).toBe(true)
        expect(run.questions.map(question => question.step)).toEqual([
          'planReviewed[1]/review',
          'chosen/next',
          'refined/refine',
          'planReviewed[2]/review',
          'chosen#2/next'
        ])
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
            'drafted/plan': drafted([ticket('api')]),
            'drafted/plan-review': {
              concerns: [
                { ticket: 'api', concern: 'Login and logout are two promises' },
                { concern: 'No ticket says which provider to use' }
              ]
            },
            'drafted/plan-review:revise': { ...drafted([ticket('login'), ticket('logout', ['login'])]), declined: [] },
            'drafted/plan-review:recheck': noConcerns
          },
          answers: { 'chosen/next': 'finish' },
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
          ['drafted/plan', 'planner'],
          ['drafted/plan-review', 'plan-reviewer'],
          ['drafted/plan-review:revise', 'planner'],
          ['drafted/plan-review:recheck', 'plan-reviewer'],
          ['drafted/criteria-check', 'reviewer']
        ])

        const prompt = (step: string) => run.agentLaunches.find(launch => launch.step === step)?.prompt

        expect(prompt('drafted/plan-review')).toContain('### api: Build api')
        expect(prompt('drafted/plan-review')).toContain('200k')
        expect(prompt('drafted/plan-review:revise')).toContain('c1, on api: Login and logout are two promises')
        expect(prompt('drafted/plan-review:revise')).toContain('c2: No ticket says which provider to use')
        expect(prompt('drafted/plan-review:revise')).toContain('add SSO to the admin app')
        expect(prompt('drafted/plan-review:recheck')).toContain('### logout: Build logout')
        expect(prompt('drafted/plan-review:recheck')).toContain('c1, on api: Login and logout are two promises')

        const names = run.steps.map(step => step.name)

        expect(names.indexOf('drafted/plan-review:recheck')).toBeLessThan(names.indexOf('drafted/document'))
        expect(names.indexOf('drafted/document')).toBeLessThan(names.indexOf('planReviewed[1]/review'))

        // The person sees the revised plan, as its first revision, with nothing left in dispute.
        const documents = stored.filter(entry => entry.kind === 'plan_document')

        expect(documents).toHaveLength(1)
        expect(documents[0]?.text).toContain('### login: Build login')
        expect(documents[0]?.text).not.toContain('Still disputed')
        expect(run.questions[0]).toMatchObject({
          step: 'planReviewed[1]/review',
          prompt: expect.not.stringContaining('disputes')
        })
      })
    ))

  it('asks the reviewer to check each criterion against the Promise, and the planner to keep one promise per ticket', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* planLoop({
          input: { words: 'add SSO' },
          outputs: { ...planned, 'drafted/plan': drafted([ticket('api')]) },
          answers: { 'chosen/next': 'finish' }
        })

        expect(run.agentLaunches.find(launch => launch.step === 'drafted/plan-review')?.prompt).toContain(
          "Every acceptance criterion serves the ticket's Promise"
        )
        expect(run.agentLaunches.find(launch => launch.step === 'drafted/plan')?.prompt).toContain(
          "Each acceptance criterion serves its ticket's promise; a criterion for another outcome goes in another ticket."
        )
      })
    ))

  it('asks a person about a plan with no concerns after one check', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* planLoop({
          input: { words: 'add SSO' },
          outputs: { ...planned, 'drafted/plan': drafted([ticket('api')]) },
          answers: { 'chosen/next': 'finish' }
        })

        expect(Exit.isSuccess(run.result)).toBe(true)
        expect(run.agentLaunches.map(launch => launch.step)).toEqual([
          'drafted/plan',
          'drafted/plan-review',
          'drafted/criteria-check'
        ])
        expect(run.questions.map(question => question.step)).toEqual(['planReviewed[1]/review', 'chosen/next'])
      })
    ))

  it('shows what the reviewer still disputes with the plan, and why the planner did not act on it', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const stored: { readonly kind: string; readonly text: string }[] = []

        const run = yield* testLoop(plan, {
          context: taskless,
          input: { words: 'add SSO' },
          outputs: {
            ...planned,
            'drafted/plan': drafted([ticket('api'), ticket('web', ['api'])]),
            'drafted/plan-review': { concerns: [{ ticket: 'api', concern: 'It does not fit one session' }] },
            'drafted/plan-review:revise': {
              ...drafted([ticket('api'), ticket('web', ['api'])]),
              declined: [{ concern: 'c1', why: 'It is one endpoint' }]
            },
            'drafted/plan-review:recheck': {
              concerns: [
                { ticket: 'api', concern: 'It is about 300k tokens', earlier: 'c1' },
                { ticket: 'web', concern: 'It does not need api' }
              ]
            },
            'planReviewed[1]/revise-plan': { ...drafted([ticket('api')]), addressed: [], declined: [] },
            'planReviewed[1]/criteria-check': noneMet
          },
          answers: {
            'planReviewed[1]/review': commentedOn('Drop web'),
            'planReviewed[2]/review': approved,
            'chosen/next': 'finish'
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
        expect(run.agentLaunches.find(launch => launch.step === 'drafted/plan-review:recheck')?.prompt).toContain(
          'c1, on api: It does not fit one session\nThe planner did not act on it: It is one endpoint'
        )
        expect(run.questions[0]).toMatchObject({
          step: 'planReviewed[1]/review',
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
        expect(run.agentLaunches.find(launch => launch.step === 'planReviewed[1]/revise-plan')?.prompt).toContain(
          'It is about 300k tokens'
        )
        expect(second?.text).not.toContain('Still disputed')
      })
    ))

  it('reviews each revision a person asks for, holding it to what they asked', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* testLoop(plan, {
          context: taskless,
          input: { words: 'add SSO' },
          outputs: {
            ...planned,
            'drafted/plan': drafted([ticket('api')]),
            'planReviewed[1]/revise-plan': { ...drafted([ticket('api'), ticket('web')]), addressed: [], declined: [] },
            'planReviewed[1]/plan-review': { concerns: [{ ticket: 'web', concern: 'It needs api' }] },
            'planReviewed[1]/plan-review:revise': {
              ...drafted([ticket('api'), ticket('web', ['api'])]),
              declined: [],
              comments: { addressed: [], declined: [] }
            },
            'planReviewed[1]/plan-review:recheck': noConcerns,
            'planReviewed[1]/criteria-check': noneMet,
            'refined/refine-plan': drafted([ticket('web')]),
            'refined/criteria-check': noneMet
          },
          answers: {
            'planReviewed[1]/review': commentedOn('Add a web ticket'),
            'planReviewed[2]/review': approved,
            'chosen/next': 'refine',
            'refined/refine': refineWords('Drop the API'),
            'planReviewed[3]/review': approved,
            'chosen#2/next': 'finish'
          }
        })

        expect(Exit.isSuccess(run.result)).toBe(true)

        const prompt = (step: string) => run.agentLaunches.find(launch => launch.step === step)?.prompt

        expect(run.agentLaunches.map(launch => launch.step)).toEqual([
          'drafted/plan',
          'drafted/plan-review',
          'drafted/criteria-check',
          'planReviewed[1]/revise-plan',
          'planReviewed[1]/plan-review',
          'planReviewed[1]/plan-review:revise',
          'planReviewed[1]/plan-review:recheck',
          'planReviewed[1]/criteria-check',
          'refined/refine-plan',
          'refined/plan-review',
          'refined/criteria-check'
        ])

        for (const step of [
          'planReviewed[1]/plan-review',
          'planReviewed[1]/plan-review:revise',
          'planReviewed[1]/plan-review:recheck'
        ])
          expect(prompt(step)).toContain('Add a web ticket')

        // Everything asked so far holds, not only the last words.
        for (const words of ['add SSO', 'Add a web ticket', 'Drop the API'])
          expect(prompt('refined/plan-review')).toContain(words)
      })
    ))

  it('shows every ticket’s repository and outcome to each Step that reads or rewrites the plan', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const web = { ...ticket('web', [], 'repo-web'), outcome: 'bug' as const }
        const draft = drafted([web])

        const run = yield* testLoop(plan, {
          context: taskless,
          input: { words: 'add SSO' },
          outputs: {
            ...planned,
            'drafted/plan': draft,
            'drafted/plan-review': { concerns: [{ concern: 'The spec names no provider' }] },
            'drafted/plan-review:revise': { ...draft, declined: [] },
            'drafted/plan-review:recheck': noConcerns,
            'planReviewed[1]/revise-plan': { ...draft, addressed: [], declined: [] },
            'planReviewed[1]/criteria-check': noneMet,
            'refined/refine-plan': draft,
            'refined/criteria-check': noneMet
          },
          answers: {
            'planReviewed[1]/review': commentedOn('Name the provider'),
            'planReviewed[2]/review': approved,
            'chosen/next': 'refine',
            'refined/refine': refineWords('Say why'),
            'planReviewed[3]/review': approved,
            'chosen#2/next': 'finish'
          }
        })

        expect(Exit.isSuccess(run.result)).toBe(true)

        for (const step of [
          'drafted/plan-review',
          'drafted/plan-review:revise',
          'drafted/plan-review:recheck',
          'planReviewed[1]/revise-plan',
          'refined/refine-plan'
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
            'drafted/plan': { ...draft, docs },
            'drafted/plan-review': { concerns: [{ concern: 'The spec names no provider' }] },
            'drafted/plan-review:revise': { ...draft, declined: [] },
            'drafted/plan-review:recheck': noConcerns
          },
          answers: { 'chosen/next': 'finish' },
          activities
        })

        expect(Exit.isSuccess(run.result)).toBe(true)
        expect(opened).toEqual([{ title: docs.title, body: docs.summary }])

        const launch = (step: string) => run.agentLaunches.find(entry => entry.step === step)

        expect(JSON.stringify(launch('drafted/plan')?.output)).toContain('"docs":')
        expect(JSON.stringify(launch('drafted/plan-review:revise')?.output)).not.toContain('"docs":')
        expect(launch('drafted/plan-review:revise')?.prompt).toContain('Change no files')
      })
    ))

  it('shows what the plan review’s revision did about each comment, not what the draft before it did', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const stored: { readonly kind: string; readonly data?: unknown }[] = []

        const run = yield* testLoop(plan, {
          context: taskless,
          input: { words: 'add SSO' },
          outputs: {
            ...planned,
            'drafted/plan': drafted([ticket('api')]),
            'planReviewed[1]/revise-plan': {
              ...drafted([ticket('login'), ticket('logout')]),
              addressed: [{ comment: 'one', how: 'Split into login and logout' }],
              declined: [{ comment: 'two', why: 'Logout needs no audit' }]
            },
            'planReviewed[1]/plan-review': { concerns: [{ ticket: 'logout', concern: 'It needs a ticket of login' }] },
            'planReviewed[1]/plan-review:revise': {
              ...drafted([ticket('session')]),
              declined: [{ concern: 'c1', why: 'One ticket now' }],
              comments: {
                addressed: [{ comment: 'two', how: 'Session audits both' }],
                declined: [{ comment: 'one', why: 'One session covers both' }]
              }
            },
            'planReviewed[1]/plan-review:recheck': {
              concerns: [{ ticket: 'session', concern: 'Still two', earlier: 'c1' }]
            },
            'planReviewed[1]/criteria-check': noneMet
          },
          answers: {
            'planReviewed[1]/review': planReviewNotesAnswer({
              revision: 1,
              comments: [
                { id: 'one', body: 'Split the ticket' },
                { id: 'two', body: 'Audit logout' }
              ]
            }),
            'planReviewed[2]/review': approved,
            'chosen/next': 'finish'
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

        const revise = run.agentLaunches.find(launch => launch.step === 'planReviewed[1]/plan-review:revise')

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
            'drafted/plan': draft,
            'drafted/plan-review': { concerns: [{ ticket: 'api', concern: 'Too big' }] },
            'drafted/plan-review:revise': { ...draft, declined: [] },
            'drafted/plan-review:recheck': {
              concerns: [{ ticket: 'api', concern: 'About 300k tokens', earlier: 'c1' }]
            },
            'planReviewed[1]/revise-plan': { ...draft, addressed: [], declined: [] },
            'refined/refine-plan': draft,
            'refined/criteria-check': noneMet,
            'planReviewed[1]/criteria-check': noneMet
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
          answers: { 'chosen/next': 'refine', 'refined/refine': refineWords('Split api'), 'chosen#2/next': 'finish' }
        })

        expect(Exit.isSuccess(refined.result)).toBe(true)
        expect(refined.agentLaunches.find(launch => launch.step === 'refined/refine-plan')?.prompt).toContain(
          '- api: About 300k tokens'
        )

        const shown = stored.find(entry => entry.kind === 'plan_document')?.text ?? ''
        const line = shown.split('\n').indexOf('- api: About 300k tokens') + 1
        const place = planQuotePlace(shown, '300k tokens', line)

        expect(place).toBeDefined()

        const reviewed = yield* planLoop({
          ...script,
          answers: {
            'planReviewed[1]/review': planReviewNotesAnswer({
              revision: 1,
              comments: [{ id: 'one', body: 'Split it', ...place }]
            }),
            'chosen/next': 'finish'
          }
        })

        expect(Exit.isSuccess(reviewed.result)).toBe(true)
        expect(reviewed.agentLaunches.find(launch => launch.step === 'planReviewed[1]/revise-plan')?.prompt).toContain(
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
            'drafted/plan': drafted([ticket('api'), ticket('done')]),
            'drafted/plan-review': { concerns: [{ ticket: 'done', concern: 'Too big' }] },
            'drafted/plan-review:revise': { ...drafted([ticket('api'), ticket('done')]), declined: [] },
            'drafted/plan-review:recheck': { concerns: [{ ticket: 'done', concern: 'Still too big', earlier: 'c1' }] },
            'drafted/criteria-check': { alreadyMet: [{ key: 'done', criterion: 'done works' }] }
          },
          answers: { 'chosen/next': 'finish' }
        })

        expect(Exit.isSuccess(run.result)).toBe(true)
        expect(run.agentLaunches.map(launch => launch.step)).toContain('drafted/plan-review:recheck')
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
            'drafted/plan': { ...drafted([]), tickets: [unscoped] }
          },
          sentBack: { 'drafted/plan': [{ ...drafted([]), tickets: [unscoped] }] }
        })

        expect(Exit.isFailure(run.result) && Exit.findErrorOption(run.result)).toMatchObject({
          value: expect.any(OutputInvalid)
        })
        expect(run.agentLaunches.map(launch => launch.step)).toEqual(['drafted/plan', 'drafted/plan'])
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
          outputs: { ...planned, 'drafted/plan': blank },
          sentBack: { 'drafted/plan': [blank] }
        })

        expect(Exit.isFailure(run.result) && Exit.findErrorOption(run.result)).toMatchObject({
          value: expect.any(OutputInvalid)
        })
      })
    ))

  describe('UI work', () => {
    const needsDesign = { level: 'needs_design', reason: 'Adds a sign-in screen' }
    const section = '## UI work\n\n`needs_design`: Adds a sign-in screen'

    const definitions = [
      '`needs_design`: a new screen, a new flow, a layout change or a new component pattern.',
      '`minor`: copy, spacing, or reuse of existing components where they already belong.',
      '`none`: nothing a person sees changes.',
      'When unsure, `needs_design`.'
    ]

    const { uiWork: _uiWork, ...unstated } = drafted([ticket('api')])

    const storing = () => {
      const stored: { readonly kind: string; readonly text: string; readonly data?: unknown }[] = []

      return {
        textOf: (kind: string) => stored.findLast(entry => entry.kind === kind)?.text,
        dataOf: (kind: string) => stored.findLast(entry => entry.kind === kind)?.data,
        artifact: {
          run: (request: (typeof stored)[number]) =>
            Effect.sync(() => {
              stored.push(request)

              return { artifactId: `artifact-${stored.length}` }
            })
        }
      }
    }

    const modes = [
      { mode: 'interactively', input: { words: 'add SSO' }, made: 'drafted/' },
      {
        mode: 'in file mode',
        input: {
          mode: 'file',
          missionId: 'mission-1',
          goal: 'add SSO',
          scope: { in: [], out: [] },
          teamId: 'team-1'
        },
        made: ''
      }
    ]

    describe.each(modes)('$mode', ({ input, made }) => {
      it.each([
        ['no uiWork', unstated],
        ['an unknown level', { ...unstated, uiWork: { level: 'major', reason: 'Adds a screen' } }],
        ['an empty reason', { ...unstated, uiWork: { level: 'none', reason: '' } }],
        ['a blank reason', { ...unstated, uiWork: { level: 'none', reason: ' \n' } }]
      ])('refuses a plan with %s', (_, refused) =>
        Effect.runPromise(
          Effect.gen(function* () {
            const run = yield* planLoop({
              input,
              outputs: { [`${made}plan`]: refused },
              sentBack: { [`${made}plan`]: [refused] }
            })

            expect(Exit.isFailure(run.result) && Exit.findErrorOption(run.result)).toMatchObject({
              value: expect.any(OutputInvalid)
            })
            expect(run.agentLaunches[1]?.prompt).toContain('uiWork')
          })
        )
      )

      it('shows the level and reason after the spec, stores them with it, and defines the levels to planner and reviewer', () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const { textOf, dataOf, artifact } = storing()

            const run = yield* planLoop({
              input,
              outputs: {
                [`${made}plan`]: { ...drafted([ticket('api')]), uiWork: needsDesign },
                [`${made}plan-review`]: noConcerns,
                [`${made}criteria-check`]: noneMet
              },
              answers: { 'chosen/next': 'finish' },
              activities: { ...missionWithPromise({ promise: 'People sign in' }).activities, artifact }
            })

            expect(Exit.isSuccess(run.result)).toBe(true)
            expect(textOf('plan_document')).toContain(`Admins sign in with SSO.\n\n${section}\n\n## Out of scope`)
            expect(dataOf('plan_spec')).toMatchObject({ uiWork: needsDesign })

            for (const step of ['plan', 'plan-review']) {
              const prompt = run.agentLaunches.find(launch => launch.step === `${made}${step}`)?.prompt

              for (const definition of definitions) expect(prompt).toContain(definition)
            }

            expect(run.agentLaunches.find(launch => launch.step === `${made}plan-review`)?.prompt).toContain(section)
          })
        ))
    })

    it('revises a level the reviewer holds wrong, and says in the changelog that it changed', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { textOf, dataOf, artifact } = storing()
          const refinedPlan = drafted([ticket('api'), ticket('web')])

          const run = yield* planLoop({
            input: { words: 'add SSO' },
            outputs: {
              ...planned,
              'drafted/plan': drafted([ticket('api')]),
              'refined/refine-plan': refinedPlan,
              'refined/plan-review': { concerns: [{ concern: 'web adds a screen, so its UI work needs a design' }] },
              'refined/plan-review:revise': { ...refinedPlan, uiWork: needsDesign, declined: [] },
              'refined/plan-review:recheck': noConcerns,
              'refined/criteria-check': noneMet
            },
            answers: {
              'chosen/next': 'refine',
              'refined/refine': refineWords('Add a sign-in screen'),
              'chosen#2/next': 'finish'
            },
            activities: { artifact }
          })

          expect(Exit.isSuccess(run.result)).toBe(true)

          const prompt = (step: string) => run.agentLaunches.find(launch => launch.step === step)?.prompt

          expect(prompt('refined/plan-review:revise')).toContain('c1: web adds a screen, so its UI work needs a design')

          for (const step of ['refine-plan', 'plan-review', 'plan-review:revise', 'plan-review:recheck'])
            for (const definition of definitions) expect(prompt(`refined/${step}`)).toContain(definition)

          expect(prompt('refined/plan-review:recheck')).toContain(section)
          expect(textOf('plan_document')).toContain(section)
          expect(dataOf('plan_spec')).toMatchObject({ uiWork: needsDesign })
          expect(textOf('plan_changes')).toBe(
            [
              'Asked: Add a sign-in screen',
              '- Added web: Build web',
              '- Changed the UI work from `none` to `needs_design`: Adds a sign-in screen'
            ].join('\n')
          )
        })
      ))

    it('revises a wrong level in file mode before it files the plan', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { textOf, dataOf, artifact } = storing()
          const mission = missionWithPromise({ promise: 'People sign in' })

          const run = yield* planLoop({
            input: modes[1]?.input ?? {},
            outputs: {
              plan: drafted([ticket('api')]),
              'plan-review': { concerns: [{ concern: 'api adds a screen, so its UI work needs a design' }] },
              'reviewRevised[1]/plan-review:revise': {
                ...drafted([ticket('api')]),
                uiWork: needsDesign,
                declined: []
              },
              'reviewRevised[1]/plan-review:recheck': noConcerns,
              'criteria-check': noneMet
            },
            activities: { ...mission.activities, artifact }
          })

          expect(Exit.isSuccess(run.result)).toBe(true)

          for (const { step, prompt } of run.agentLaunches.filter(launch => launch.step.startsWith('reviewRevised')))
            for (const definition of definitions) expect(prompt, step).toContain(definition)

          expect(textOf('plan_document')).toContain(section)
          expect(dataOf('plan_spec')).toMatchObject({ uiWork: needsDesign })
        })
      ))
  })

  it("files a ticket's Promise and Out of scope list, and shows them in the plan a person reviews", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { activities } = host()
        const filed: (typeof CreateTasksRequest.Type)['tickets'][] = []
        const scoped = { ...ticket('api'), promise: 'Admins log in with SSO.', outOfScope: ['SCIM'] }

        const run = yield* planLoop({
          input: { words: 'add SSO' },
          outputs: { ...planned, 'drafted/plan': drafted([scoped, ticket('web')]) },
          answers: { 'chosen/next': 'file_as_tasks', 'chosen#2/next': 'finish' },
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

        const check = run.agentLaunches.find(launch => launch.step === 'drafted/criteria-check')

        expect(check?.prompt).toContain('Promise: Admins log in with SSO.')
        expect(check?.prompt).toContain('Out of scope:\n\n- SCIM')
      })
    ))

  describe('a revision the reviewer disputes with a criterion of another promise', () => {
    const disputedWith = (recheck: { readonly concerns: readonly Record<string, string>[] }) => ({
      ...planned,
      'drafted/plan': drafted([ticket('api')]),
      'drafted/plan-review': { concerns: [{ ticket: 'api', concern: 'It audits logins too' }] },
      'drafted/plan-review:revise': { ...drafted([ticket('api')]), declined: [] },
      'drafted/plan-review:recheck': recheck
    })

    const otherPromise = disputedWith({
      concerns: [{ ticket: 'api', concern: 'Auditing is its own change', criterion: 'Logins are audited' }]
    })

    const otherConcern = disputedWith({ concerns: [{ ticket: 'api', concern: 'It is about 300k tokens' }] })

    it('waits for a person, with no default and no unattended answer, and files and builds nothing meanwhile', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          for (const [outputs, fullAuto] of [
            [otherPromise, false],
            [otherPromise, true],
            [otherConcern, false],
            [otherConcern, true]
          ] as const) {
            const { created, activities } = host()

            const waiting = yield* stillWaiting(
              testLoop(plan, {
                context: taskless,
                input: { words: 'add SSO', implement: true },
                outputs,
                children: { 'ticketBuilt[api]/buildTried/build': buildOutput('api') },
                fullAuto,
                activities
              })
            )

            expect(waiting).toBe(true)
            expect(created).toEqual([])

            const run = yield* timed(
              testLoop(plan, {
                context: taskless,
                input: { words: 'add SSO', implement: true },
                outputs,
                answers: { 'planReviewed[1]/review': approved, 'chosen/next': 'finish' },
                children: { 'ticketBuilt[api]/buildTried/build': buildOutput('api') },
                fullAuto,
                activities
              })
            )

            expect(run.questions[0]?.step).toBe('planReviewed[1]/review')
            expect(run.questions[0]?.humanOnly).toBe(true)
            expect(run.questions[0]?.decision?.unanswered).toEqual({ waits: true })
            expect(run.questions[0]?.decision?.unattendedAuto).toBeUndefined()
            expect(run.questions[0]?.prompt).toContain(
              outputs === otherPromise
                ? "The plan reviewer holds that 1 ticket(s) have an acceptance criterion of another promise, so nobody's silence approves this revision."
                : "Nobody's silence approves a revision the reviewer disputes."
            )
            expect(run.childLaunches).toEqual([])
          }
        })
      ))

    it('shows the criterion with what is still disputed', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const stored: string[] = []

          yield* timed(
            testLoop(plan, {
              context: taskless,
              input: { words: 'add SSO' },
              outputs: otherPromise,
              answers: { 'planReviewed[1]/review': approved, 'chosen/next': 'finish' },
              activities: {
                artifact: {
                  run: request =>
                    Effect.sync(() => {
                      if (request.kind === 'plan_document') stored.push(request.text)

                      return { artifactId: request.title }
                    })
                }
              }
            })
          )

          expect(stored[0]).toContain(
            '- api: Auditing is its own change\n  - Criterion of another promise: Logins are audited'
          )
        })
      ))

    it('files the tickets once a person approves', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { created, building, planReviewed, activities } = host()

          const run = yield* testLoop(plan, {
            context: taskless,
            input: { words: 'add SSO', implement: true },
            outputs: otherPromise,
            answers: { 'planReviewed[1]/review': approved, 'chosen/next': 'file_as_tasks', 'chosen#2/next': 'finish' },
            activities
          })

          expect(Exit.isSuccess(run.result)).toBe(true)
          const filedForBuilds = (index: number) => building[index] !== 'releases'

          expect(created.filter((_, index) => filedForBuilds(index))).toEqual([['api']])
          expect(planReviewed.filter((_, index) => filedForBuilds(index))).toEqual([true])
        })
      ))

    it('offers Implement now but does not default to it once a person approves a disputed revision', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { created, activities } = host()

          const run = yield* timed(
            testLoop(plan, {
              context: taskless,
              input: { words: 'add SSO', implement: true },
              outputs: otherConcern,
              answers: { 'planReviewed[1]/review': approved },
              activities
            })
          )

          const next = run.questions.find(question => question.step === 'chosen/next')

          expect(next?.decision?.unanswered).toMatchObject({ applies: 'file_as_tasks' })
          expect(run.answers).toContainEqual({ step: 'chosen/next', value: 'file_as_tasks', byUnanswered: true })
          expect(created.length).toBeGreaterThan(0)
          expect(run.childLaunches).toEqual([])
        })
      ))

    it('approves a revision nobody answers when nothing is disputed', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          for (const outputs of [{ ...planned, 'drafted/plan': drafted([ticket('api')]) }]) {
            const run = yield* timed(
              testLoop(plan, {
                context: taskless,
                input: { words: 'add SSO', implement: true },
                outputs,
                answers: { 'chosen/next': 'finish' }
              })
            )

            expect(run.questions[0]?.step).toBe('planReviewed[1]/review')
            expect(run.questions[0]?.decision?.unanswered).toMatchObject({ applies: 'approve' })
            expect(run.questions[0]?.decision?.unattendedAuto).toBe('approve')
            expect(run.questions[0]?.prompt).not.toContain('another promise')
            expect(run.answers[0]).toEqual({ step: 'planReviewed[1]/review', value: 'approve', byUnanswered: true })
          }
        })
      ))
  })

  it('neither approves nor builds a plan the reviewer still disputes when nobody answers past its default time', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { created, activities } = host()

        const disputedScript = {
          context: taskless,
          input: { words: 'add SSO', implement: true },
          outputs: {
            ...planned,
            'drafted/plan': drafted([ticket('api')]),
            'drafted/plan-review': { concerns: [{ ticket: 'api', concern: 'Visitors cannot fetch the VAPID key' }] },
            'drafted/plan-review:revise': { ...drafted([ticket('api')]), declined: [] },
            'drafted/plan-review:recheck': {
              concerns: [{ ticket: 'api', concern: 'Visitors cannot fetch the VAPID key' }]
            }
          },
          children: { 'ticketBuilt[api]/buildTried/build': buildOutput('api') },
          activities
        }

        expect(yield* stillWaiting(testLoop(plan, disputedScript))).toBe(true)
        expect(created).toEqual([])

        const run = yield* timed(
          testLoop(plan, {
            ...disputedScript,
            answers: { 'planReviewed[1]/review': approved }
          })
        )

        const review = run.questions.find(question => question.step === 'planReviewed[1]/review')

        expect(review?.prompt).toContain('The plan reviewer still disputes 1 point')
        expect(review?.humanOnly).toBe(true)
        expect(review?.decision?.unanswered).toEqual({ waits: true })
        expect(
          run.questions
            .filter(question => question.step.startsWith('chosen'))
            .map(question =>
              question.decision?.unanswered !== undefined && 'applies' in question.decision.unanswered
                ? question.decision.unanswered.applies
                : undefined
            )
        ).not.toContain('implement_now')
        expect(run.childLaunches).toEqual([])
      })
    ))

  describe('what it records on the Tasks about the plan review', () => {
    const disputing = {
      ...planned,
      'drafted/plan': drafted([ticket('api')]),
      'drafted/plan-review': { concerns: [{ ticket: 'api', concern: 'It does not fit one session' }] },
      'drafted/plan-review:revise': { ...drafted([ticket('api')]), declined: [] },
      'drafted/plan-review:recheck': { concerns: [{ ticket: 'api', concern: 'It is about 300k tokens' }] }
    }

    const recorded = (script: TestLoopScript) =>
      Effect.gen(function* () {
        const { planReviewed, building, activities } = host()

        const run = yield* timed(
          testLoop(plan, {
            context: taskless,
            ...script,
            children: { 'ticketBuilt[api]/buildTried/build': buildOutput('api') },
            activities
          })
        )

        expect(Exit.isSuccess(run.result)).toBe(true)

        return planReviewed.filter((_, index) => building[index] !== 'releases')
      })

    for (const choice of ['file_as_tasks', 'implement_now'])
      it(`records that the plan passed it when the reviewer disputes nothing: ${choice}`, () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const outputs = { ...planned, 'drafted/plan': drafted([ticket('api')]) }
            const answers = { 'chosen/next': choice, 'chosen#2/next': 'finish' }

            expect(
              yield* recorded({
                input: { words: 'add SSO' },
                outputs,
                answers: { ...answers, 'planReviewed[1]/review': approved }
              })
            ).toEqual([true])
            expect(yield* recorded({ input: { words: 'add SSO', implement: true }, outputs, answers })).toEqual([true])
          })
        ))

    for (const choice of ['file_as_tasks', 'implement_now'])
      it(`records a disputed plan as passed once a person approved it, and files nothing until then: ${choice}`, () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const answers = { 'chosen/next': choice, 'chosen#2/next': 'finish' }

            expect(
              yield* recorded({
                input: { words: 'add SSO' },
                outputs: disputing,
                answers: { ...answers, 'planReviewed[1]/review': approved }
              })
            ).toEqual([true])

            // Neither the hour passing nor full auto approves it for nobody.
            for (const script of [
              { input: { words: 'add SSO', implement: true }, outputs: disputing, answers },
              { input: { words: 'add SSO' }, outputs: disputing, answers, fullAuto: true }
            ]) {
              const { planReviewed, activities } = host()

              expect(yield* stillWaiting(testLoop(plan, { context: taskless, ...script, activities }))).toBe(true)
              expect(planReviewed).toEqual([])
            }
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
                'refined/refine-plan': drafted([ticket('web')]),
                'refined/plan-review': { concerns: [] },
                'refined/criteria-check': noneMet
              },
              answers: {
                'planReviewed[1]/review': approved,
                'chosen/next': 'refine',
                'refined/refine': refineWords('Build web instead'),
                'chosen#2/next': 'file_as_tasks',
                'chosen#3/next': 'finish'
              }
            })
          ).toEqual([true])
        })
      ))
  })

  it('waits for a person to approve the plan before anything else, unless it was started to implement it', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        expect(
          yield* stillWaiting(
            testLoop(plan, {
              context: taskless,
              input: { words: 'add SSO' },
              outputs: { ...planned, 'drafted/plan': drafted([ticket('api')]) }
            })
          )
        ).toBe(true)

        const implementing = host()

        const implemented = yield* timed(
          testLoop(plan, {
            context: taskless,
            input: { words: 'add SSO', implement: true },
            outputs: { ...planned, 'drafted/plan': drafted([ticket('api')]) },
            children: { 'ticketBuilt[api]/buildTried/build': buildOutput('api') },
            activities: implementing.activities
          })
        )

        expect(implemented.answers.find(answer => answer.step === 'planReviewed[1]/review')?.value).toBe('approve')
        expect(Exit.isSuccess(implemented.result) && implemented.result.value.implemented).toBe(true)
      })
    ))

  it('asks what to do again when a retry fails, each Question and Build a visit of its Step', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { activities } = host()

        const run = yield* planLoop({
          input: { words: 'add SSO' },
          outputs: { ...planned, 'drafted/plan': drafted([ticket('api')]) },
          answers: {
            'chosen/next': 'implement_now',
            'retried[api]/failureAnswered/failed': 'retry_with_steer',
            'retried[api]/failureAnswered/steer': steerWords('Use the v2 endpoint'),
            'retried[api]/failureAnswered#2/failed': 'skip_and_dependents'
          },
          children: {
            'ticketBuilt[api]/buildTried/build': scriptedFailure('the tests never passed'),
            'retried[api]/ticketBuilt[api]/buildTried/build': scriptedFailure('v2 has no login')
          },
          activities
        })

        expect(
          run.visits.filter(visit => /ticketBuilt|retried/.test(visit.name)).map(visit => [visit.name, visit.outcome])
        ).toEqual([
          ['ticketBuilt[api]/buildTried', 'Failed'],
          ['ticketBuilt[api]', 'Failed'],
          ['retried[api]/failureAnswered', 'Steer'],
          ['retried[api]/integrated[default]', 'succeeded'],
          ['retried[api]/ticketBased[api]/blockersAwaited/baseLooked', 'NoneElsewhere'],
          ['retried[api]/ticketBased[api]/blockersAwaited', 'NoneElsewhere'],
          ['retried[api]/ticketBased[api]', 'Based'],
          ['retried[api]/ticketBuilt[api]/buildTried', 'Failed'],
          ['retried[api]/ticketBuilt[api]', 'Failed'],
          ['retried[api]/failureAnswered#2', 'SkipIt'],
          ['retried[api]', 'Skipped']
        ])
        expect(Exit.isSuccess(run.result) && run.result.value.tickets).toMatchObject([
          { key: 'api', status: 'failed', reason: 'v2 has no login' }
        ])
      })
    ))

  it('journals each ticket as a visit of its own, which the Run graph shows in its wave with how it ended', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { activities } = host()

        const run = yield* planLoopTimed({
          input: { words: 'add SSO' },
          outputs: {
            ...planned,
            'drafted/plan': {
              ...drafted([]),
              tickets: [
                { ...ticket('api'), repoBindingId: null },
                ticket('cli'),
                ticket('web', ['api']),
                ticket('e2e', ['cli'])
              ]
            }
          },
          answers: { 'chosen/next': 'implement_now' },
          children: {
            'ticketBuilt[api]/buildTried/build': buildOutput('api'),
            'ticketBuilt[cli]/buildTried/build': scriptedFailure('the tests never passed'),
            'ticketBuilt[web]/buildTried/build': buildOutput('web')
          },
          activities
        })

        expect(
          run.visits
            .filter(visit => ['integrated', 'ticketBuilt', 'retried', 'delivered'].includes(visit.step))
            .map(visit => [visit.name, visit.outcome])
        ).toEqual([
          ['integrated[default]', 'succeeded'],
          ['ticketBuilt[api]', 'Merged'],
          ['ticketBuilt[cli]', 'Failed'],
          ['integrated[default]#2', 'succeeded'],
          ['retried[cli]', 'Skipped'],
          ['ticketBuilt[web]', 'Merged'],
          ['delivered', 'Delivered']
        ])

        const at = new Date(0).toISOString()

        const { waves } = runGraph(
          { status: 'completed', output: null },
          [],
          [],
          run.visits.map(visit => ({ ...visit, at }))
        )

        expect(waves?.map(wave => wave.map(({ key, title, outcome }) => [key, title, outcome]))).toEqual([
          [
            ['api', 'Build api', 'merged'],
            ['cli', 'Build cli', 'failed']
          ],
          [
            ['web', 'Build web', 'merged'],
            ['e2e', 'Build e2e', 'skipped']
          ]
        ])
      })
    ))

  it.each([
    { over: 'bodies', length: 120, more: { body: 'b'.repeat(2070) } },
    { over: 'titles', length: 120, more: { title: 't'.repeat(1100), body: 'b'.repeat(970) } },
    {
      over: 'criteria the base already meets, which Plan marks,',
      length: 200,
      more: { acceptanceCriteria: Array.from({ length: 24 }, (_, index) => `${index} ${'c'.repeat(38)}`) }
    }
  ])(
    'is drawn with every ticket in its wave when its $over take the filing over the journal entry cap',
    ({ length, more }) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { activities } = host()
          const half = length / 2

          const tickets = Array.from({ length }, (_, index) => ({
            ...ticket(`t${index}`, index < half ? [] : [`t${index - half}`]),
            ...more
          }))

          const alreadyMet = tickets.flatMap(({ key, acceptanceCriteria }) =>
            acceptanceCriteria.slice(1, 11).map(criterion => ({ key, criterion }))
          )

          const run = yield* planLoop({
            input: { words: 'add SSO to the admin app' },
            outputs: { ...planned, 'drafted/criteria-check': { alreadyMet }, 'drafted/plan': drafted(tickets) },
            answers: {
              'chosen/next': 'implement_now',
              ...Object.fromEntries(
                tickets.map(({ key }) => [`retried[${key}]/failureAnswered/failed`, 'skip_and_dependents'])
              )
            },
            activities
          })

          const parts = new Map(
            Object.entries(run.journal.activities).flatMap(([name, entry]) =>
              isRunTicketsPart(name.slice(0, -'/1'.length))
                ? [
                    [
                      name.slice(0, -'/1'.length),
                      Schema.decodeUnknownSync(Schema.Struct({ value: Schema.String }))(entry).value
                    ] as const
                  ]
                : []
            )
          )

          const visits = Object.entries(run.journal.activities).flatMap(([name, entry]) =>
            /^step\/(?:filed|chosen)\/1$/u.test(name)
              ? [
                  withRunTickets(
                    {
                      ...Schema.decodeUnknownSync(Schema.Struct({ value: RunVisitRecord }))(entry).value,
                      name: name.slice('step/'.length, -'/1'.length),
                      at: new Date(0).toISOString()
                    },
                    parts
                  )
                ]
              : []
          )

          expect(parts.size).toBeGreaterThan(0)
          expect(
            runTickets({ status: 'running' }, [], visits)?.map(wave => wave.map(({ key, title }) => [key, title]))
          ).toEqual(
            [tickets.slice(0, half), tickets.slice(half)].map(wave => wave.map(({ key, title }) => [key, title]))
          )
        })
      )
  )

  it('builds tickets with another Loop in a fork that replaces ticketBuilt, keeping the waves and the delivery', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, activities } = host()

        const spike = defineLoop({
          id: 'spike',
          title: 'Spike',
          input: Schema.Struct({ words: Schema.String, branch: Schema.String, revision: Schema.String }),
          output: Schema.Struct({ changeRequest: Schema.Struct({ id: Schema.String, url: Schema.String }) }),
          agents: {},
          checkout: 'write',
          capabilities: [],
          run: () => Effect.succeed({ changeRequest: { id: 'cr', url: 'https://code.example/acme/app/pull/1' } })
        })

        const fork = defineLoop({
          ...plan,
          calls: () => [spike],
          provide: steps.ticketBuilt.layer(({ ticket, head: { repoBindingId, branch, revision }, steer }) =>
            call('spike', spike, {
              words: [
                ticket.title,
                ticket.body,
                ...ticket.acceptanceCriteria,
                ...(steer === undefined ? [] : [steer])
              ].join('\n\n'),
              branch,
              revision
            }).pipe(
              Effect.map(
                ({ changeRequest }) =>
                  new Merged({ repoBindingId, changeRequest: { ...changeRequest, number: ticket.key } })
              ),
              Effect.catchTag('ChildFailed', ({ reason }: ChildFailed) =>
                Effect.succeed(new Failed({ repoBindingId, reason }))
              )
            )
          )
        })

        const run = yield* testLoop(fork, {
          context: taskless,
          input: { words: 'add SSO' },
          outputs: { ...planned, 'drafted/plan': drafted([ticket('api'), ticket('cli'), ticket('web', ['api'])]) },
          answers: {
            ...approvals,
            'chosen/next': 'implement_now',
            'retried[cli]/failureAnswered/failed': 'retry_with_steer',
            'retried[cli]/failureAnswered/steer': steerWords('Use the v2 endpoint')
          },
          children: {
            'ticketBuilt[api]/spike': { changeRequest: built('api') },
            'ticketBuilt[cli]/spike': scriptedFailure('no flag parser'),
            'retried[cli]/ticketBuilt[cli]/spike': { changeRequest: built('cli') },
            'ticketBuilt[web]/spike': { changeRequest: built('web') }
          },
          activities
        })

        expect(
          builds(run).map(([step, input]) => [step, RuntimeType.isJsonObject(input) ? input.words : undefined])
        ).toEqual([
          ['ticketBuilt[api]/spike', 'Build api\n\nWhat api needs\n\napi works'],
          ['ticketBuilt[cli]/spike', 'Build cli\n\nWhat cli needs\n\ncli works'],
          ['retried[cli]/ticketBuilt[cli]/spike', 'Build cli\n\nWhat cli needs\n\ncli works\n\nUse the v2 endpoint'],
          ['ticketBuilt[web]/spike', 'Build web\n\nWhat web needs\n\nweb works']
        ])
        expect(Exit.isSuccess(run.result) && run.result.value.tickets.map(entry => [entry.key, entry.status])).toEqual([
          ['api', 'merged'],
          ['cli', 'merged'],
          ['web', 'merged']
        ])
        expect(opened).toMatchObject([{ source: 'kitman/PLAN-1/integration', repoBindingId: 'repo-a' }])
      })
    ))

  describe('into a Mission with a Promise', () => {
    const gate = { ...ticket('gate', []), acceptanceCriteria: ['Shown live'] }
    const tickets = [ticket('api'), ticket('web', ['api']), gate]
    const gatedPlan = { ...drafted(tickets), afterMerge: ['Sign-ins are measured'] }

    const kept = ['Shown live', 'Sign-ins are measured', "The Mission's Promise holds: People sign in"]

    it('files one gate Task held in Backlog, blocked by every other ticket, with the afterMerge items and the Promise', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const mission = missionWithPromise({ promise: 'People sign in' })

          const run = yield* planLoopTimed({
            input: { words: 'add SSO', missionId: 'mission-1' },
            outputs: { ...planned, 'drafted/plan': gatedPlan },
            activities: { ...host().activities, ...mission.activities }
          })

          expect(Exit.isSuccess(run.result) && run.result.value.implemented).toBe(false)
          expect(mission.gates().map(each => each.key)).toEqual(['gate'])
          expect(mission.gate()).toMatchObject({ state: 'backlog', criteria: kept })
          expect([...(mission.gate()?.blockedBy ?? [])].sort()).toEqual(['task-api', 'task-web'])
          expect(mission.tasks.get('api')?.state).toBe('pickup')
          expect(mission.tasks.get('web')?.state).toBe('pickup')
          // The gate is kept as the Tasks are filed, so leaving them for pickup cannot be refused.
          expect(
            mission.requests.map(request => [request.builds ?? false, request.tickets.map(each => each.key)])
          ).toEqual([
            [true, ['api', 'web', 'gate']],
            [false, ['api', 'web', 'gate']]
          ])
          expect(mission.requests[0]).toMatchObject({ missionId: 'mission-1', afterMerge: ['Sign-ins are measured'] })
          expect(mission.requests[0]?.tickets.find(each => each.key === 'gate')).toMatchObject({ hold: true })
          expect(mission.requests[1]?.tickets.find(each => each.key === 'gate')).toMatchObject({ hold: true })
        })
      ))

    it('builds every ticket but the gate in its waves, and files the gate held in Backlog with its criteria', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const mission = missionWithPromise({ promise: 'People sign in' })

          const run = yield* planLoopTimed({
            input: { words: 'add SSO', missionId: 'mission-1', implement: true },
            outputs: { ...planned, 'drafted/plan': gatedPlan },
            children: {
              'ticketBuilt[api]/buildTried/build': buildOutput('api'),
              'ticketBuilt[web]/buildTried/build': buildOutput('web')
            },
            activities: { ...host().activities, ...mission.activities }
          })

          expect(Exit.isSuccess(run.result) && run.result.value.implemented).toBe(true)
          expect(builds(run).map(([step]) => step)).toEqual([
            'ticketBuilt[api]/buildTried/build',
            'ticketBuilt[web]/buildTried/build'
          ])
          expect(Exit.isSuccess(run.result) && run.result.value.tickets.map(each => each.key)).toEqual(['api', 'web'])
          expect(
            run.steps.map(step => step.name).filter(name => name.endsWith('-tasks') || name.endsWith('-gate'))
          ).toEqual(['filed/file-tasks'])
          expect(mission.gates().map(each => each.key)).toEqual(['gate'])
          expect(mission.gate()).toMatchObject({ state: 'backlog', criteria: kept })
          expect([...(mission.gate()?.blockedBy ?? [])].sort()).toEqual(['task-api', 'task-web'])
          expect(mission.requests[0]?.tickets.find(each => each.key === 'gate')).toEqual({ ...gate, hold: true })
        })
      ))
  })
  describe('in file mode', () => {
    const tickets = [ticket('api'), ticket('web', ['api'])]
    const reworked = { ...drafted(tickets), afterMerge: ['Sign-ins are measured'] }

    const fileInput = {
      mode: 'file',
      missionId: 'mission-1',
      goal: 'Admins sign in with SSO',
      scope: { in: ['OIDC'], out: ['SAML'] },
      teamId: 'team-1'
    } as const

    const concerns = (...keys: readonly string[]) => ({
      concerns: keys.map(key => ({ ticket: key, concern: `${key} is too big` }))
    })

    const fileLoop = (script: Omit<TestLoopScript, 'input'> & { readonly input?: object }) => {
      const mission = missionWithPromise({ promise: 'People sign in' })

      return Effect.map(
        testLoop(plan, {
          context: taskless,
          fullAuto: true,
          ...script,
          input: { ...fileInput, ...script.input },
          activities: { ...mission.activities, ...script.activities }
        }),
        run => ({ run, mission })
      )
    }

    const failure = (exit: Exit.Exit<unknown, unknown>) => (Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined)

    it('files the reviewed tickets and a gate into the Mission, asking nobody and offering no menu', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { run, mission } = yield* fileLoop({
            outputs: {
              plan: reworked,
              'plan-review': concerns('api', 'web'),
              'reviewRevised[1]/plan-review:revise': { ...reworked, declined: [] },
              'reviewRevised[1]/plan-review:recheck': concerns('web'),
              'reviewRevised[2]/plan-review:revise': { ...reworked, declined: [] },
              'reviewRevised[2]/plan-review:recheck': noConcerns,
              'criteria-check': noneMet
            }
          })

          expect(Exit.isSuccess(run.result)).toBe(true)
          expect(run.questions).toEqual([])
          expect(run.steps.map(step => step.name).filter(name => /chosen|planReviewed|refined/u.test(name))).toEqual([])
          expect(run.agentLaunches.map(launch => [launch.step, launch.questions])).toEqual([
            ['plan', 'refuse'],
            ['plan-review', 'refuse'],
            ['reviewRevised[1]/plan-review:revise', 'refuse'],
            ['reviewRevised[1]/plan-review:recheck', 'refuse'],
            ['reviewRevised[2]/plan-review:revise', 'refuse'],
            ['reviewRevised[2]/plan-review:recheck', 'refuse'],
            ['criteria-check', 'refuse']
          ])
          expect(run.agentLaunches[0]?.prompt).toContain('Admins sign in with SSO')
          expect(run.agentLaunches[0]?.prompt).toContain('settled decisions')
          expect(run.agentLaunches[0]?.prompt).toContain('- SAML')
          expect(mission.requests).toHaveLength(1)
          expect(mission.requests[0]).toMatchObject({
            missionId: 'mission-1',
            teamId: 'team-1',
            afterMerge: ['Sign-ins are measured'],
            planReviewed: true
          })
          expect(mission.requests[0]?.builds).toBeUndefined()
          expect(mission.gates()).toHaveLength(1)
          expect(mission.gate()?.state).toBe('backlog')
          expect(mission.tasks.get('api')?.state).toBe('pickup')
          expect(Exit.isSuccess(run.result) && run.result.value.tasks).toEqual([
            { key: 'api', taskId: 'task-api' },
            { key: 'web', taskId: 'task-web' }
          ])
        })
      ))

    it('fails with NeedsDecision, filing nothing, when the planner asks', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { run, mission } = yield* fileLoop({ outputs: { plan: scriptedAsk('Which identity provider?') } })

          expect(failure(run.result)).toMatchObject({ _tag: 'NeedsDecision', decision: 'Which identity provider?' })
          expect(mission.requests).toEqual([])
          expect(run.questions).toEqual([])
        })
      ))

    it('fails with NeedsDecision, filing nothing, when the plan reviewer asks', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { run, mission } = yield* fileLoop({
            outputs: { plan: reworked, 'plan-review': scriptedAsk('Is SAML really out?') }
          })

          expect(failure(run.result)).toMatchObject({ _tag: 'NeedsDecision', decision: 'Is SAML really out?' })
          expect(mission.requests).toEqual([])
        })
      ))

    it('fails with ReviewNotConverging, filing nothing, when a revision leaves as many concerns as the one before', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { run, mission } = yield* fileLoop({
            outputs: {
              plan: reworked,
              'plan-review': concerns('api', 'web'),
              'reviewRevised[1]/plan-review:revise': { ...reworked, declined: [] },
              'reviewRevised[1]/plan-review:recheck': {
                concerns: [
                  { ticket: 'web', concern: 'web is still too big' },
                  { ticket: 'api', concern: 'api needs a provider' }
                ]
              }
            }
          })

          expect(failure(run.result)).toMatchObject({ _tag: 'ReviewNotConverging', revisions: 1 })
          expect(String(failure(run.result))).toContain('no fewer')
          expect(mission.requests).toEqual([])
          expect(run.agentLaunches.map(launch => launch.step)).not.toContain('reviewRevised[2]/plan-review:revise')
        })
      ))

    it('fails with ReviewNotConverging when a concern is held again on a ticket the revision left as it was', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { run, mission } = yield* fileLoop({
            outputs: {
              plan: reworked,
              'plan-review': concerns('api', 'web'),
              'reviewRevised[1]/plan-review:revise': { ...reworked, declined: [] },
              'reviewRevised[1]/plan-review:recheck': {
                concerns: [{ ticket: 'api', concern: 'api is too big', earlier: 'c1' }]
              }
            }
          })

          expect(failure(run.result)).toMatchObject({ _tag: 'ReviewNotConverging', revisions: 1 })
          expect(String(failure(run.result))).toContain('raised before on api, which the revision left as it was')
          expect(mission.requests).toEqual([])
        })
      ))

    it('fails with ReviewNotConverging when a concern on the whole plan is held again and the plan is as it was', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { run, mission } = yield* fileLoop({
            outputs: {
              plan: reworked,
              'plan-review': { concerns: [{ concern: 'No ticket covers sign-out' }, ...concerns('web').concerns] },
              'reviewRevised[1]/plan-review:revise': { ...reworked, declined: [] },
              'reviewRevised[1]/plan-review:recheck': {
                concerns: [{ concern: 'No ticket covers sign-out', earlier: 'c1' }]
              }
            }
          })

          expect(failure(run.result)).toMatchObject({ _tag: 'ReviewNotConverging', revisions: 1 })
          expect(String(failure(run.result))).toContain('raised before on the whole plan')
          expect(mission.requests).toEqual([])
        })
      ))

    it('fails with ReviewNotConverging when a concern is held again on a ticket the revision only renamed', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { run, mission } = yield* fileLoop({
            outputs: {
              plan: drafted([ticket('api'), ticket('web')]),
              'plan-review': concerns('api', 'web'),
              'reviewRevised[1]/plan-review:revise': {
                ...drafted([{ ...ticket('api'), key: 'sign-in-api', title: 'Build the sign-in API' }, ticket('web')]),
                declined: []
              },
              'reviewRevised[1]/plan-review:recheck': {
                concerns: [{ ticket: 'sign-in-api', concern: 'It is still too big', earlier: 'c1' }]
              }
            }
          })

          expect(failure(run.result)).toMatchObject({ _tag: 'ReviewNotConverging', revisions: 1 })
          expect(String(failure(run.result))).toContain('raised before on sign-in-api (api before)')
          expect(mission.requests).toEqual([])
        })
      ))

    it('follows a concern onto a ticket split from its own, until a revision leaves that ticket as it was', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const split = drafted([ticket('api-login'), ticket('api-logout'), ticket('web')])

          const { run, mission } = yield* fileLoop({
            outputs: {
              plan: drafted([ticket('api'), ticket('web')]),
              'plan-review': {
                concerns: [...concerns('api', 'web').concerns, { ticket: 'web', concern: 'No limits' }]
              },
              'reviewRevised[1]/plan-review:revise': { ...split, declined: [] },
              'reviewRevised[1]/plan-review:recheck': {
                concerns: [
                  { ticket: 'api-logout', concern: 'It is still too big', earlier: 'c1' },
                  { ticket: 'web', concern: 'It names no route' }
                ]
              },
              'reviewRevised[2]/plan-review:revise': {
                ...drafted([ticket('api-login'), ticket('api-logout'), { ...ticket('web'), body: 'Serve /login' }]),
                declined: []
              },
              'reviewRevised[2]/plan-review:recheck': {
                concerns: [{ ticket: 'api-logout', concern: 'It is still too big', earlier: 'c1' }]
              }
            }
          })

          expect(failure(run.result)).toMatchObject({ _tag: 'ReviewNotConverging', revisions: 2 })
          expect(String(failure(run.result))).toContain(
            'raised before on api-logout, which the revision left as it was'
          )
          expect(mission.requests).toEqual([])
        })
      ))

    it('revises again when a revision cuts 18 concerns to 8, one of them raised before on a ticket it changed', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const raised = (count: number, about: string) =>
            Array.from({ length: count }, (_, index) => ({ ticket: 'api', concern: `${about} ${index + 1} is open` }))

          const followRetry = ticket('deploy-job-follow-retry')
          const revisedApi = { ...ticket('api'), body: 'What api needs, with each decision made' }

          const revisedFollowRetry = {
            ...followRetry,
            title: 'Follow a retried deploy job',
            body: 'Follow the job a retry starts, up to its end',
            acceptanceCriteria: ['A retried deploy job is followed to its end']
          }

          const revised = drafted([
            revisedApi,
            revisedFollowRetry,
            ticket('deploy-log-read'),
            ticket('deploy-log-show', ['deploy-log-read']),
            ticket('deploy-state')
          ])

          const settled = drafted([
            { ...revisedApi, body: 'What api needs, with its limits stated' },
            { ...revisedFollowRetry, body: 'Follow the job a retry starts, up to its end or its timeout' },
            ...revised.tickets.slice(2)
          ])

          const { run, mission } = yield* fileLoop({
            outputs: {
              plan: drafted([ticket('api'), followRetry, ticket('deploy-log'), ticket('deploy-status')]),
              'plan-review': {
                concerns: [
                  { ticket: 'deploy-job-follow-retry', concern: 'It does not say when following ends' },
                  { ticket: 'deploy-log', concern: 'It leaves the log format open' },
                  { ticket: 'deploy-status', concern: 'It leaves the state names open' },
                  ...raised(15, 'Decision')
                ]
              },
              'reviewRevised[1]/plan-review:revise': { ...revised, declined: [] },
              'reviewRevised[1]/plan-review:recheck': {
                concerns: [
                  {
                    ticket: 'deploy-job-follow-retry',
                    concern: 'It does not say what happens at a timeout',
                    earlier: 'c1'
                  },
                  { ticket: 'deploy-log-read', concern: 'It leaves the log format open', earlier: 'c2' },
                  { ticket: 'deploy-state', concern: 'It leaves the state names open', earlier: 'c3' },
                  ...raised(5, 'Limit')
                ]
              },
              'reviewRevised[2]/plan-review:revise': { ...settled, declined: [] },
              'reviewRevised[2]/plan-review:recheck': noConcerns,
              'criteria-check': noneMet
            }
          })

          expect(failure(run.result)).toBeUndefined()
          expect(run.agentLaunches.map(launch => launch.step)).toContain('reviewRevised[2]/plan-review:revise')
          expect(mission.requests).toHaveLength(1)
        })
      ))

    it('stops after one revision with reviewRevisions 1, though the review was converging', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { run, mission } = yield* fileLoop({
            input: { reviewRevisions: 1 },
            outputs: {
              plan: reworked,
              'plan-review': concerns('api', 'web'),
              'reviewRevised[1]/plan-review:revise': { ...reworked, declined: [] },
              'reviewRevised[1]/plan-review:recheck': concerns('web')
            }
          })

          expect(failure(run.result)).toMatchObject({ _tag: 'ReviewNotConverging', revisions: 1 })
          expect(run.agentLaunches.filter(launch => launch.step.includes(':revise'))).toHaveLength(1)
          expect(mission.requests).toEqual([])
        })
      ))

    it('ends every sequence of reviews, at the latest after as many revisions as the first review held concerns', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const first = 3
          const counts = [0, 1, 2, 3]
          const sequences = counts.flatMap(one => counts.flatMap(two => counts.map(three => [one, two, three])))

          const held = (count: number) =>
            Array.from({ length: count }, (_, index) => ({ ticket: 'api', concern: `Decision ${index + 1} is open` }))

          const revisedIn = (round: number) => drafted([{ ...ticket('api'), body: `What api needs, take ${round}` }])

          for (const sequence of sequences) {
            const { run, mission } = yield* fileLoop({
              outputs: {
                plan: drafted([ticket('api')]),
                'plan-review': { concerns: held(first) },
                ...Object.fromEntries(
                  sequence.flatMap((count, index) => [
                    [`reviewRevised[${index + 1}]/plan-review:revise`, { ...revisedIn(index + 1), declined: [] }],
                    [
                      `reviewRevised[${index + 1}]/plan-review:recheck`,
                      { concerns: held(count).map((concern, at) => ({ ...concern, earlier: `c${at + 1}` })) }
                    ]
                  ])
                ),
                'criteria-check': noneMet
              }
            })

            const ended = failure(run.result)
            const revised = run.agentLaunches.filter(launch => launch.step.endsWith(':revise')).length

            expect(revised, sequence.join()).toBeLessThanOrEqual(first)

            if (sequence[revised - 1] === 0) {
              expect(ended, sequence.join()).toBeUndefined()
              expect(mission.requests, sequence.join()).toHaveLength(1)
            } else {
              expect(ended, sequence.join()).toMatchObject({ _tag: 'ReviewNotConverging', revisions: revised })
              expect(mission.requests, sequence.join()).toEqual([])
            }
          }
        })
      ))

    describe('from an earlier Plan Run', () => {
      const keptPlanStep = 'keptPlanRead[plan-run-1]/kept-plan'

      const lastRevised = { ...reworked, spec: 'Admins sign in with SSO, through the identity gateway.' }

      const stillRaised = { ticket: 'api', concern: 'api bundles two domains', earlier: 'c1' }

      /** The newest plan a failed Plan Run kept, as Kitman would give it to a later one. */
      const keptBy = (outputs: TestLoopScript['outputs'], input?: { readonly reviewRevisions: number }) =>
        Effect.gen(function* () {
          const kept: {
            readonly kind: string
            readonly title: string
            readonly text: string
            readonly data?: Schema.Json | undefined
          }[] = []

          const { run, mission } = yield* fileLoop({
            ...(input === undefined ? undefined : { input }),
            outputs: outputs ?? {},
            activities: {
              artifact: {
                run: request => Effect.sync(() => (kept.push(request), { artifactId: request.title }))
              }
            }
          })

          expect(Exit.isFailure(run.result)).toBe(true)
          expect(mission.requests).toEqual([])
          expect(new Set(kept.map(({ kind }) => kind))).toEqual(new Set(['plan_unsettled']))

          return kept
            .map(({ title, text, data }) => ({
              artifactId: 'kept',
              title,
              text,
              ...(data === undefined ? undefined : { data })
            }))
            .at(-1)
        })

      const unsettled = keptBy({
        plan: reworked,
        'plan-review': concerns('api'),
        'reviewRevised[1]/plan-review:revise': { ...lastRevised, declined: [] },
        'reviewRevised[1]/plan-review:recheck': { concerns: [stillRaised] }
      })

      const continued = (artifact: Schema.Json | undefined, outputs: TestLoopScript['outputs']) =>
        fileLoop({
          input: { fromPlanRunId: 'plan-run-1' },
          hostSteps: { [keptPlanStep]: artifact === undefined ? {} : { artifact } },
          outputs: outputs ?? {}
        })

      it('revises the last revised plan against its open concerns, and files it only once reviewed again', () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const { run, mission } = yield* continued(yield* unsettled, {
              'reviewRevised[1]/plan-review:revise': { ...lastRevised, declined: [] },
              'reviewRevised[1]/plan-review:recheck': noConcerns,
              'criteria-check': noneMet
            })

            expect(Exit.isSuccess(run.result)).toBe(true)
            expect(run.agentLaunches.map(launch => launch.step)).toEqual([
              'reviewRevised[1]/plan-review:revise',
              'reviewRevised[1]/plan-review:recheck',
              'criteria-check'
            ])
            expect(run.agentLaunches[0]?.prompt).toContain(lastRevised.spec)
            expect(run.agentLaunches[0]?.prompt).toContain(stillRaised.concern)

            const steps = run.steps.map(({ name }) => name)

            expect(steps.indexOf('file-tasks')).toBeGreaterThan(steps.indexOf('reviewRevised[1]/plan-review:recheck'))
            expect(mission.requests).toHaveLength(1)
          })
        ))

      it('files nothing when the reviewer still holds the concern, and keeps the plan for the next Run', () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const { run, mission } = yield* continued(yield* unsettled, {
              'reviewRevised[1]/plan-review:revise': { ...lastRevised, declined: [] },
              'reviewRevised[1]/plan-review:recheck': { concerns: [stillRaised] }
            })

            expect(failure(run.result)).toMatchObject({ _tag: 'ReviewNotConverging', revisions: 1 })
            expect(mission.requests).toEqual([])
            expect(run.steps.map(({ name }) => name)).toContain('reviewRevised[1]/rechecked-plan')
          })
        ))

      it('keeps the plan too when reviewRevisions spent its revisions', () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const kept = yield* keptBy({ plan: reworked, 'plan-review': concerns('api') }, { reviewRevisions: 0 })

            expect(kept?.text).toContain('api is too big')
          })
        ))

      it('reviews a kept plan no review ended on before it files it', () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const kept = yield* keptBy({ plan: lastRevised, 'plan-review': scriptedFailure('git failed') })

            const { run, mission } = yield* continued(kept, { 'plan-review': noConcerns, 'criteria-check': noneMet })

            expect(run.agentLaunches.map(launch => launch.step)).toEqual(['plan-review', 'criteria-check'])
            expect(run.agentLaunches[0]?.prompt).toContain(lastRevised.spec)
            expect(mission.requests).toHaveLength(1)
          })
        ))

      it('goes on past plan review when the kept plan had no concerns left', () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const kept = yield* keptBy({
              plan: reworked,
              'plan-review': concerns('api'),
              'reviewRevised[1]/plan-review:revise': { ...lastRevised, declined: [] },
              'reviewRevised[1]/plan-review:recheck': noConcerns,
              'criteria-check': scriptedFailure('git failed')
            })

            const { run, mission } = yield* continued(kept, { 'criteria-check': noneMet })

            expect(run.agentLaunches.map(launch => launch.step)).toEqual(['criteria-check'])
            expect(run.agentLaunches[0]?.prompt).toContain(lastRevised.spec)
            expect(mission.requests).toHaveLength(1)
          })
        ))

      it('goes on from the plan that Run had taken over when it kept none of its own', () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const artifact = yield* unsettled

            const { run } = yield* fileLoop({
              input: { fromPlanRunId: 'plan-run-2' },
              hostSteps: {
                'keptPlanRead[plan-run-2]/kept-plan': {},
                'keptPlanRead[plan-run-2]/kept-plan-run': {
                  runId: 'plan-run-2',
                  loop: 'plan',
                  status: 'failed',
                  input: { ...fileInput, fromPlanRunId: 'plan-run-1' }
                },
                [keptPlanStep]: artifact === undefined ? {} : { artifact }
              },
              outputs: {
                'reviewRevised[1]/plan-review:revise': { ...lastRevised, declined: [] },
                'reviewRevised[1]/plan-review:recheck': noConcerns,
                'criteria-check': noneMet
              }
            })

            expect(Exit.isSuccess(run.result)).toBe(true)
            expect(run.agentLaunches[0]?.step).toBe('reviewRevised[1]/plan-review:revise')
            expect(run.agentLaunches[0]?.prompt).toContain(stillRaised.concern)
          })
        ))

      const anew = {
        plan: reworked,
        'plan-review': noConcerns,
        'criteria-check': noneMet
      }

      it.each([
        ['Mission', { missionId: 'another-mission' }],
        ['goal', { goal: 'Admins sign in with a passkey' }],
        ['scope', { scope: { in: ['Passkeys'], out: [] } }]
      ])('refuses a Run that planned another %s, planning and filing nothing', (_, input) =>
        Effect.runPromise(
          Effect.gen(function* () {
            const artifact = yield* unsettled

            const { run, mission } = yield* fileLoop({
              input: { fromPlanRunId: 'plan-run-1', ...input },
              hostSteps: { [keptPlanStep]: artifact === undefined ? {} : { artifact } },
              outputs: {}
            })

            expect(failure(run.result)).toMatchObject({ _tag: 'PlanInputRefused' })
            expect(String(failure(run.result))).toContain('plan-run-1 planned another Mission, goal or scope')
            expect(run.agentLaunches).toEqual([])
            expect(mission.requests).toEqual([])
          })
        )
      )

      it.each([
        ['kept none', {}],
        ['kept one this Plan cannot read', { artifact: { artifactId: 'a', title: 'Plan', text: 'Plan', data: {} } }],
        ['may not be read', scriptedFailure('Run plan-run-1 not found', 'not_found')]
      ])('plans anew, and reviews that plan, when the Run it goes on from %s', (_, read) =>
        Effect.runPromise(
          Effect.gen(function* () {
            const { run, mission } = yield* fileLoop({
              input: { fromPlanRunId: 'plan-run-1' },
              hostSteps: { [keptPlanStep]: read },
              outputs: anew
            })

            expect(Exit.isSuccess(run.result)).toBe(true)
            expect(run.agentLaunches.map(launch => launch.step)).toEqual(['plan', 'plan-review', 'criteria-check'])
            expect(mission.requests).toHaveLength(1)
          })
        )
      )
    })

    it('refuses mode file with implement true, planning nothing', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { run, mission } = yield* fileLoop({ input: { implement: true } })

          expect(failure(run.result)).toMatchObject({ _tag: 'PlanInputRefused' })
          expect(String(failure(run.result))).toContain('implement')
          expect(run.agentLaunches).toEqual([])
          expect(mission.requests).toEqual([])
        })
      ))

    it('refuses file mode fields in a Run not in mode file, planning nothing', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* testLoop(plan, {
            context: taskless,
            input: { words: 'Add SSO', goal: 'Admins sign in with SSO' }
          })

          expect(failure(run.result)).toMatchObject({ _tag: 'PlanInputRefused' })
          expect(String(failure(run.result))).toContain('goal only apply in mode file')
          expect(run.agentLaunches).toEqual([])
        })
      ))
  })
})
