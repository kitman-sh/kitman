import { runActorId } from '@kitman/core'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import { toDate } from '@kitman/core/time'
import { TasksDb } from '@kitman/tasks/infrastructure'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import {
  activeMission,
  busyRunner,
  heldLease,
  id,
  missionId,
  owner,
  platform,
  quiet,
  runId,
  runnerId,
  taskId,
  visionId,
  workspaceId
} from './qa-fixtures'
import {
  askingBuild,
  buildOutput,
  failedBuild,
  implementingBuild,
  openedBuild,
  recorded,
  revisionOf,
  reviewingBuild,
  shepherded,
  type AttemptFixture,
  type BuildFixture,
  type OpenedChangeRequest,
  type StepFixture
} from './qa-journal'
import type { QaKit } from './qa-kit'
import {
  changeRequests,
  changeRequestTasks,
  questions,
  runJournalActivities,
  runJournalDeferreds,
  runs,
  runVerifications,
  stepAttempts,
  tasks,
  workUnits
} from './schema'

const minute = 60_000

type RunStatus = (typeof runs.$inferInsert)['status'] & ('running' | 'completed' | 'failed' | 'canceled')

type RunFixture = {
  readonly name: string
  readonly loop: string
  readonly status: RunStatus
  /** How long ago it was admitted. */
  readonly minutesAgo: number
  /** In no Team when null. */
  readonly teamId?: string | null
  readonly task?: number
  readonly input: JsonObject
  readonly output?: JsonValue
  readonly failure?: string
  readonly steps: readonly StepFixture[]
  /** Admitted, with no Runner having claimed its program yet. */
  readonly unclaimed?: true
  /** A Runner runs its program now. */
  readonly orchestrated?: true
  readonly parent?: { readonly name: string; readonly deferredName: string }
  readonly set?: Partial<typeof runs.$inferInsert>
}

const repository = { repoBindingId: id('repo/search'), baseBranch: 'main', baseBranchLayer: 'default' } as const

/** A Work Unit's row, at the state its Run left it in. */
const workUnit = (
  run: { readonly id: string; readonly teamId: string | null; readonly createdAt: Date },
  unit: {
    readonly id: string
    readonly kind: 'orchestration' | 'agent_step' | 'verification'
    readonly status: 'active' | 'suspended' | 'completed' | 'failed' | 'canceled'
    readonly claimed: boolean
    readonly leased?: boolean
    readonly createdAt: Date
    readonly settledAt?: Date | undefined
  },
  now: Date
) => ({
  id: unit.id,
  workspaceId,
  teamId: run.teamId,
  runId: run.id,
  kind: unit.kind,
  status: unit.status,
  leaseAttempt: unit.claimed ? 1 : 0,
  rootRunCreatedAt: run.createdAt,
  createdAt: unit.createdAt,
  updatedAt: unit.settledAt ?? unit.createdAt,
  ...(unit.claimed ? { leaseOwnerId: runnerId(busyRunner), fencingToken: '1' } : undefined),
  ...(unit.leased === true ? heldLease(unit.id, now) : undefined),
  ...(unit.settledAt === undefined ? undefined : { settledAt: unit.settledAt })
})

const minutesOf = (steps: readonly StepFixture[]) => steps.reduce((total, step) => total + step.minutes, 0)

/** When the Step at `sequence` started and ended, a second after the one before it so the journal keeps its order. */
const placed = (steps: readonly StepFixture[], createdAt: Date, sequence: number) => {
  const stepAt = createdAt.getTime() + minutesOf(steps.slice(0, sequence)) * minute + (sequence + 1) * 1000

  return { stepAt: toDate(stepAt), stepEndedAt: toDate(stepAt + (steps[sequence]?.minutes ?? 0) * minute) }
}

const settledKinds = { completed: 'succeeded', canceled: 'stopped', failed: 'failed' } as const

/** The display kind of the Run's own state, and when it entered it, as every write of a Run records them. */
const displayOf = (
  { status, set, steps, unclaimed }: RunFixture,
  createdAt: Date,
  endedAt: Date
): Pick<typeof runs.$inferInsert, 'displaySinceKind' | 'displaySince'> => {
  if (status !== 'running') return { displaySinceKind: settledKinds[status], displaySince: set?.completedAt ?? endedAt }

  if (set?.pausedAt) return { displaySinceKind: 'paused', displaySince: set.pausedAt }
  const asking = steps.findIndex(step => step.question !== undefined)

  if (asking >= 0) return { displaySinceKind: 'needs_you', displaySince: placed(steps, createdAt, asking).stepAt }

  return { displaySinceKind: unclaimed === true ? 'queued' : 'running', displaySince: createdAt }
}

const insertRun = (fixture: RunFixture, kit: QaKit, now: Date) =>
  Effect.gen(function* () {
    const db = yield* TasksDb
    const { name, status } = fixture
    const createdAt = toDate(now.getTime() - fixture.minutesAgo * minute)
    const checkout = fixture.loop === 'pm' || fixture.loop === 'pm-mission' ? undefined : repository
    const task = fixture.task === undefined ? null : taskId(fixture.task)

    const run = {
      id: runId(name),
      teamId: fixture.teamId === undefined ? platform : fixture.teamId,
      createdAt
    }

    const endedAt = toDate(createdAt.getTime() + (minutesOf(fixture.steps) + 1) * minute)
    const settled = status === 'running' ? undefined : endedAt

    yield* db.insert(runs).values({
      ...run,
      ...(yield* kit.loop(fixture.loop)),
      ...checkout,
      workspaceId,
      taskId: task,
      resourceVersion: settled === undefined ? 1 : 2,
      claimable: false,
      status,
      triggerJson: {
        event: 'manual.requested',
        eventId: id('run/' + name + '/trigger'),
        occurredAt: createdAt.toISOString(),
        metadata: { requestedByUserId: owner }
      },
      stateJson: { stepStates: [], resultMetadata: {} },
      inputJson: fixture.input,
      ...(checkout === undefined ? undefined : { branch: 'qa/' + name }),
      ...(fixture.output === undefined ? undefined : { outputJson: fixture.output }),
      ...(fixture.failure === undefined ? undefined : { failureSummary: fixture.failure }),
      ...(fixture.parent === undefined
        ? undefined
        : { parentRunId: runId(fixture.parent.name), parentDeferredName: fixture.parent.deferredName }),
      admittedAt: createdAt,
      startedAt: createdAt,
      completedAt: settled ?? null,
      updatedAt: settled ?? createdAt,
      ...displayOf(fixture, createdAt, endedAt),
      ...fixture.set
    })
    yield* db.insert(workUnits).values(
      workUnit(
        run,
        {
          id: id('run/' + name + '/orchestration'),
          kind: 'orchestration',
          status:
            fixture.unclaimed === true || fixture.orchestrated === true
              ? 'active'
              : status === 'running'
                ? 'suspended'
                : status,
          claimed: fixture.unclaimed !== true,
          leased: fixture.orchestrated === true,
          createdAt,
          settledAt: settled
        },
        now
      )
    )

    for (const [sequence, step] of fixture.steps.entries())
      yield* insertStep(
        fixture,
        run,
        task,
        { ...step, sequence, ...placed(fixture.steps, createdAt, sequence) },
        kit,
        now
      )
  })

type PlacedStep = StepFixture & { readonly sequence: number; readonly stepAt: Date; readonly stepEndedAt: Date }

const insertStep = (
  fixture: RunFixture,
  run: { readonly id: string; readonly teamId: string | null; readonly createdAt: Date },
  task: string | null,
  step: PlacedStep,
  kit: QaKit,
  now: Date
): Effect.Effect<void, Error, TasksDb> =>
  Effect.gen(function* () {
    const db = yield* TasksDb
    const { name, sequence, stepAt, stepEndedAt } = step
    const stepKey = name.slice(name.indexOf('/') + 1)
    const key = 'run/' + fixture.name + '/' + name
    const scope = { workspaceId, teamId: run.teamId, runId: run.id }

    yield* db
      .insert(runJournalActivities)
      .values({ runId: run.id, name, attempt: 1, exitJson: step.exit, createdAt: stepAt })

    if (step.resolved !== undefined)
      yield* db
        .insert(runJournalDeferreds)
        .values({ runId: run.id, name, exitJson: step.resolved, createdAt: stepEndedAt })

    for (const [index, { status, failure, leased }] of (step.attempts ?? []).entries()) {
      const attempts = step.attempts?.length ?? 1
      const share = (stepEndedAt.getTime() - stepAt.getTime()) / attempts
      const startedAt = toDate(stepAt.getTime() + index * share)
      const completedAt = status === 'waiting' ? undefined : toDate(startedAt.getTime() + share)
      const attemptId = id(key + '/attempt/' + (index + 1))

      yield* db.insert(stepAttempts).values({
        ...scope,
        id: attemptId,
        taskId: task,
        stepKey,
        sequence,
        attempt: index + 1,
        required: true,
        deferredName: name,
        checkout: 'write',
        repoBindingId: repository.repoBindingId,
        branch: 'qa/' + fixture.name,
        baseRevision: revisionOf('main'),
        launchJson: {
          role: 'implementer',
          agentId: 'implementer',
          harness: 'claude-code',
          prompt: 'Build the Task your brief describes.',
          outputSchema: { type: 'object' }
        },
        ...(index === 0 ? undefined : { retryOfAttemptId: id(key + '/attempt/' + index) }),
        status,
        inputManifestJson: { manifestVersion: 1, assembledAt: startedAt.toISOString(), entries: [] },
        executionJson: { agent: { id: 'implementer' }, metadata: {} },
        ...(failure === undefined ? undefined : { failureSummary: failure }),
        ...(completedAt === undefined
          ? undefined
          : {
              completedAt,
              tokensReported: true,
              inputTokens: 18_400 + 1_000 * sequence,
              outputTokens: 5_200,
              cachedTokens: 240_000
            }),
        ...(status === 'waiting' && leased !== true ? undefined : { startedAt }),
        createdAt: startedAt,
        updatedAt: completedAt ?? startedAt
      })
      yield* db.insert(workUnits).values(
        workUnit(
          run,
          {
            id: attemptId,
            kind: 'agent_step',
            status: status === 'waiting' ? 'active' : status,
            claimed: status !== 'waiting' || leased === true,
            leased: leased === true,
            createdAt: startedAt,
            settledAt: completedAt
          },
          now
        )
      )
    }

    if (step.verification !== undefined) {
      const { status, leased } = step.verification
      const settledAt = status === 'completed' ? stepEndedAt : undefined

      yield* db.insert(runVerifications).values({
        ...scope,
        id: id(key),
        repoBindingId: repository.repoBindingId,
        step: stepKey,
        deferredName: name,
        revision: revisionOf(run.id),
        checksJson: [],
        status,
        completedAt: settledAt ?? null,
        createdAt: stepAt,
        updatedAt: settledAt ?? stepAt
      })
      yield* db.insert(workUnits).values(
        workUnit(
          run,
          {
            id: id(key),
            kind: 'verification',
            status: status === 'completed' ? 'completed' : 'active',
            claimed: true,
            leased: leased === true,
            createdAt: stepAt,
            settledAt
          },
          now
        )
      )
    }

    if (step.question !== undefined)
      yield* db.insert(questions).values({
        ...scope,
        id: questionId(fixture.name),
        taskId: task,
        stepKey,
        waitId: questionWait(fixture.name),
        deferredName: name,
        prompt: step.question.prompt,
        options: [...step.question.options],
        recommended: step.question.recommended,
        recommendationReason: 'The rest of the change is reviewed and passes its checks.',
        responderPolicyJson: { eligibleMemberIds: [owner], allowWorkspaceAdmins: true },
        createdAt: stepAt,
        updatedAt: stepAt
      })

    if (step.calls !== undefined)
      yield* insertRun(
        {
          name: fixture.name + '/' + step.calls.loop,
          loop: step.calls.loop,
          minutesAgo: (now.getTime() - stepAt.getTime()) / minute,
          teamId: run.teamId,
          ...(fixture.task === undefined ? undefined : { task: fixture.task }),
          input: {},
          steps: [],
          parent: { name: fixture.name, deferredName: name },
          ...(step.calls.output === undefined
            ? { status: 'running', unclaimed: true }
            : {
                status: 'completed',
                output: step.calls.output,
                set: { completedAt: stepEndedAt, updatedAt: stepEndedAt }
              })
        },
        kit,
        now
      )
  })

export const questionId = (run: string) => id('run/' + run + '/question')

export const questionWait = (run: string) => runId(run) + ':ask/standing/unsettled'

export const questionPrompt =
  'The cold-cache search still takes 1.8 seconds, over the 1 second the Task asks for. Open the ChangeRequest anyway?'

export const failureReason = 'The agent could not reproduce the slow query on its Runner'

const completed: AttemptFixture = { status: 'completed' }

const lostThenCompleted: readonly AttemptFixture[] = [
  { status: 'failed', failure: 'The Runner stopped responding' },
  completed
]

/** The Tasks whose Builds opened a ChangeRequest that waits for review. */
const openedTasks = { succeeded: 1006, partial: 1048 } as const

export const unsettledFinding = 'Highlighting still blocks the page for 300 ms on a repository of 40,000 files'

/** The Task a File Tasks Run filed with screenshots as its evidence. */
export const evidenceTask = 1049

const changeRequestOf = (task: number): OpenedChangeRequest => ({
  id: id('change/search/' + task),
  number: String(task),
  url: 'https://github.com/kitman-qa/search/pull/' + task
})

/** One Run per display state, the Runs around them, and the ChangeRequests they opened. */
export const seedRuns = (now: Date, kit: QaKit) =>
  Effect.gen(function* () {
    const db = yield* TasksDb

    const titles = new Map(
      (yield* db
        .select({ number: tasks.number, title: tasks.title })
        .from(tasks)
        .where(eq(tasks.workspaceId, workspaceId))).map(task => [task.number, task.title])
    )

    const buildOf = (task: number, summary: string): BuildFixture => ({ words: titles.get(task) ?? '', summary })

    const build = (fixture: Omit<RunFixture, 'loop' | 'input'>): RunFixture => ({
      ...fixture,
      loop: 'build',
      input: {
        outcome: 'feature',
        ...(fixture.task === undefined ? { words: 'Tidy the Team pages' } : { taskId: taskId(fixture.task) })
      }
    })

    const opened = (
      task: number,
      summary: string,
      attempts: readonly AttemptFixture[],
      unsettled: readonly string[]
    ) => {
      const words = buildOf(task, summary)
      const changeRequest = changeRequestOf(task)

      return {
        steps: openedBuild(words, changeRequest, attempts, unsettled),
        output: buildOutput(words, changeRequest, unsettled)
      }
    }

    const shepherdedRequest = changeRequestOf(openedTasks.succeeded)

    const fixtures: readonly RunFixture[] = [
      build({
        name: 'running',
        status: 'running',
        minutesAgo: 32,
        task: 1011,
        steps: reviewingBuild(buildOf(1011, 'Ranks matches in comments by age and author.')),
        orchestrated: true
      }),
      build({
        name: 'implementing',
        status: 'running',
        minutesAgo: 14,
        task: 1018,
        steps: implementingBuild(buildOf(1018, ''), { status: 'waiting', leased: true })
      }),
      build({ name: 'queued', status: 'running', minutesAgo: 6, task: 1019, steps: [], unclaimed: true }),
      build({
        name: 'paused',
        status: 'running',
        minutesAgo: 190,
        task: 1025,
        steps: implementingBuild(buildOf(1025, ''), { status: 'waiting' }),
        set: {
          pausedAt: toDate(now.getTime() - 170 * minute),
          pausedByJson: { actorType: 'human', actorId: owner }
        }
      }),
      build({
        name: 'needs-you',
        status: 'running',
        minutesAgo: 95,
        task: 1000,
        steps: askingBuild(
          buildOf(1000, 'Shows the whole title and the Team beside a long repository name.'),
          'A cold cache takes 1.8 seconds, over the 1 second the Task asks for',
          { prompt: questionPrompt, options: ['Open it', 'Stop here'], recommended: 'Open it' }
        )
      }),
      build({
        name: 'blocked',
        status: 'running',
        minutesAgo: 240,
        teamId: quiet,
        steps: implementingBuild({ words: 'Tidy the Team pages', summary: '' }, { status: 'waiting' })
      }),
      build({
        name: 'failed',
        status: 'failed',
        minutesAgo: 420,
        task: 1014,
        failure: failureReason,
        steps: failedBuild(buildOf(1014, ''), failureReason)
      }),
      build({
        name: 'stopped',
        status: 'canceled',
        minutesAgo: 600,
        task: 1002,
        steps: implementingBuild(buildOf(1002, ''), { status: 'canceled' })
      }),
      build({
        name: 'succeeded',
        status: 'completed',
        minutesAgo: 1500,
        task: openedTasks.succeeded,
        ...opened(openedTasks.succeeded, 'Adds priorities to the search index.', lostThenCompleted, [])
      }),
      build({
        name: 'partial',
        status: 'completed',
        minutesAgo: 1100,
        task: openedTasks.partial,
        ...opened(openedTasks.partial, 'Highlights each match in the results.', [completed], [unsettledFinding])
      }),
      {
        name: 'shepherd',
        loop: 'shepherd',
        status: 'completed',
        minutesAgo: 1300,
        task: openedTasks.succeeded,
        input: { changeRequestId: shepherdedRequest.id, taskId: taskId(openedTasks.succeeded), merge: false },
        output: { status: 'ready', reason: 'Its pipeline is green and its threads are answered' },
        steps: shepherded(shepherdedRequest, revisionOf(titles.get(openedTasks.succeeded) ?? '')),
        set: { attempt: 2, resourceVersion: 4 }
      },
      {
        name: 'file-tasks',
        loop: 'file-tasks',
        status: 'completed',
        minutesAgo: 2000,
        input: { tickets: [] },
        output: { tasks: [{ key: 'cut-off-results', taskId: taskId(evidenceTask) }], concerns: [] },
        steps: [recorded('create_tasks/tasks', { tasks: [{ key: 'cut-off-results', taskId: taskId(evidenceTask) }] })]
      },
      {
        name: 'pm',
        loop: 'pm',
        status: 'running',
        minutesAgo: 5 * 1440,
        teamId: null,
        input: { visionId },
        steps: []
      },
      {
        name: 'pm-mission',
        loop: 'pm-mission',
        status: 'running',
        minutesAgo: 5 * 1440 - 1,
        teamId: null,
        input: { missionId: missionId(activeMission), after: 0 },
        steps: [],
        parent: { name: 'pm', deferredName: 'start_child/mission:' + missionId(activeMission) }
      }
    ]

    for (const fixture of fixtures) yield* insertRun(fixture, kit, now)

    for (const [run, task] of Object.entries(openedTasks)) {
      const changeRequest = changeRequestOf(task)
      const title = titles.get(task) ?? ''
      const openedAt = toDate(now.getTime() - (run === 'succeeded' ? 1440 : 1040) * minute)

      yield* db.insert(changeRequests).values({
        id: changeRequest.id,
        workspaceId,
        teamId: platform,
        provider: 'github',
        host: 'github.com',
        owner: 'kitman-qa',
        repoBindingId: repository.repoBindingId,
        repositoryName: 'search',
        providerRepositoryId: 'kitman-qa/search',
        url: changeRequest.url,
        externalId: changeRequest.number,
        title: 'PLAT-' + task + ' ' + title,
        sourceBranch: 'qa/' + run,
        targetBranch: 'main',
        status: 'open',
        providerMetadataJson: { headCommitSha: revisionOf(title) },
        lastObservedAt: openedAt,
        createdAt: openedAt,
        updatedAt: openedAt,
        createdByActorType: 'agent',
        createdByActorId: runActorId(runId(run))
      })
      yield* db.insert(changeRequestTasks).values({
        changeRequestId: changeRequest.id,
        taskId: taskId(task),
        workspaceId,
        linkedByActorType: 'agent',
        linkedByActorId: runActorId(runId(run))
      })
    }
  })
