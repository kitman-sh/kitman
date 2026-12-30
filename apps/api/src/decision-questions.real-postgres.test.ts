import * as BunServices from '@effect/platform-bun/BunServices'
import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import {
  ApplicationError,
  heldTasks,
  KitmanDb,
  ProgramRunStore,
  type ClaimedOrchestration,
  type ProgramLease
} from '@kitman/application'
import { deployedLoop } from '@kitman/application/deployed-loop'
import {
  createId,
  journalSuccess,
  ProgramWorkUnit,
  QuestionList,
  type DecisionDeclaration,
  type PmQuestionKind,
  type ReadQuestion
} from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { mintProgramCredential } from '@kitman/core/program-credential'
import { questionSettledEvent, runQuestionAskedEvent } from '@kitman/core/event-reads'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate, toIso, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  changeRequests,
  events,
  members,
  missions,
  notifications,
  organizations,
  pmRuns,
  questions,
  repoBindings,
  runFiles,
  runnerReplicas,
  runners,
  runs,
  taskRelations,
  tasks,
  teamDeliverySettings,
  teamMembers,
  teams,
  users,
  visions
} from '@kitman/db'
import { scratchDatabaseUrl } from '@kitman/db/migration-test-support'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { seededStateId, seedTask, seedTeam } from '@kitman/db/test-tasks'
import { KitmanEffectClient } from '@kitman-sh/sdk/effect'
import { and, eq, inArray, sql } from 'drizzle-orm'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Record from 'effect/Record'
import * as Schema from 'effect/Schema'
import * as Stream from 'effect/Stream'
import * as Tracer from 'effect/Tracer'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { tmpdir } from 'node:os'
import { createApp } from './app'
import { AppConfig, AppConfigLive } from './infra/config'
import { AppLayer } from './layer'
import { stepCredentialSecret } from './services/runner.service'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `decisions-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const otherWorkspaceId = `${id}-other`

const ada = `${id}-ada`

/** The one person in the private Team. */
const bea = `${id}-bea`

const teamId = `${id}-team`

const privateTeamId = `${id}-private`

const visibleTaskId = `${id}-visible-task`

const hiddenTaskId = `${id}-hidden-task`

const runnerId = `${id}-runner`

const loopId = 'decide'

const missionId = `${id}-mission`

const privateMissionId = `${id}-private-mission`

const runtime = ManagedRuntime.make(
  Layer.unwrap(
    Effect.map(scratchDatabaseUrl('decision-questions'), url =>
      Layer.merge(AppLayer, AppConfigLive).pipe(
        Layer.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              POSTGRES_URL: url,
              BETTER_AUTH_SECRET: testBetterAuthSecret,
              BETTER_AUTH_URL: 'http://localhost:3000',
              KITMAN_CREDENTIAL_ENCRYPTION_KEY: `${id}-credential-key`,
              KITMAN_ASSET_LOCAL_DIR: `${tmpdir()}/${id}-assets`
            })
          )
        )
      )
    )
  )
)

type Services = ManagedRuntime.ManagedRuntime.Services<typeof runtime>

const inApp = <A, E>(effect: Effect.Effect<A, E, Services>) => Effect.promise(() => runtime.runPromise(effect))

/** Sign-in stubbed: the bearer token is the person's id. */
const auth = {
  handler: () => new Response('auth'),
  api: {
    oauth2UserInfo: ({ headers }: { readonly headers: Headers }) => {
      const userId = headers.get('authorization')?.replace('Bearer ', '')

      return Promise.resolve(userId === undefined ? null : { sub: userId, name: userId })
    },
    getSession: () => Promise.resolve(null),
    getAgentSession: () => Promise.resolve(null)
  }
}

const started = Effect.runSync(
  Effect.cached(
    Effect.promise(() =>
      runtime.runPromise(
        Effect.gen(function* () {
          const context = yield* Effect.context<never>()

          // SAFETY: the stub covers the auth calls the routes under test make.
          return yield* createApp({ context, config: yield* AppConfig, auth: auth as never })
        })
      )
    )
  )
)

const clientOf = (person: string) =>
  new KitmanEffectClient({
    baseUrl: 'http://kitman.test',
    headers: { authorization: `Bearer ${person}` },
    fetch: Object.assign(
      (input: RequestInfo | URL, init?: RequestInit) =>
        Effect.runPromise(started).then(api => api.handle(new Request(input, init))),
      { preconnect: () => {} }
    )
  })

const asAda = clientOf(ada)

const asBea = clientOf(bea)

const inDb = <A, E>(effect: (db: KitmanDb['Service']) => Effect.Effect<A, E>) => inApp(KitmanDb.use(effect))

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())

  yield* db.insert(organizations).values([
    { id: workspaceId, name: 'Decisions', slug: workspaceId, createdAt: now },
    { id: otherWorkspaceId, name: 'Elsewhere', slug: otherWorkspaceId, createdAt: now }
  ])

  for (const person of [ada, bea]) {
    yield* db.insert(users).values({ id: person, name: person, email: `${person}@example.test` })
    yield* db
      .insert(members)
      .values({ id: `${person}-member`, organizationId: workspaceId, userId: person, role: 'owner', createdAt: now })
  }

  yield* seedTeam(db, { workspaceId, teamId, key: 'DEC' })
  yield* seedTeam(db, { workspaceId, teamId: privateTeamId, key: 'PRV' })
  yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, privateTeamId))
  yield* db.insert(teamMembers).values([
    { id: `${ada}-team`, teamId, userId: ada, createdAt: now },
    { id: `${bea}-team`, teamId, userId: bea, createdAt: now },
    { id: `${bea}-private`, teamId: privateTeamId, userId: bea, createdAt: now }
  ])
  yield* db.insert(missions).values([
    { id: missionId, workspaceId, name: 'Decide faster', status: 'active' },
    { id: privateMissionId, workspaceId, name: 'Quietly', status: 'active', visibility: 'private' }
  ])
  yield* seedTask(db, { id: visibleTaskId, workspaceId, teamId, key: 'DEC', number: 1 })
  yield* seedTask(db, { id: hiddenTaskId, workspaceId, teamId: privateTeamId, key: 'PRV', number: 1 })

  for (const [workspace, repo] of [
    [workspaceId, `${id}-repo`],
    [otherWorkspaceId, `${id}-other-repo`]
  ] as const) {
    yield* db.insert(repoBindings).values({
      id: repo,
      workspaceId: workspace,
      provider: 'github',
      host: 'github.com',
      owner: 'acme',
      name: repo,
      repositoryUrl: `https://github.com/acme/${repo}.git`,
      defaultTargetBranch: 'master',
      createdAt: now,
      updatedAt: now
    })
    yield* db.insert(changeRequests).values({
      id: `${repo}-cr`,
      workspaceId: workspace,
      repoBindingId: repo,
      provider: 'github',
      host: 'github.com',
      owner: 'acme',
      repositoryName: repo,
      providerRepositoryId: `acme/${repo}`,
      url: `https://github.com/acme/${repo}/pull/1`,
      externalId: '1',
      title: 'Ship it',
      sourceBranch: 'feature/DEC-1',
      targetBranch: 'master',
      status: 'open',
      lastObservedAt: now,
      createdByActorType: 'agent',
      createdByActorId: 'run:build',
      createdAt: now,
      updatedAt: now
    })
  }

  yield* db.insert(agentHosts).values({ id: `${id}-host`, createdAt: now, updatedAt: now })
  yield* db.insert(agents).values({
    id: `${runnerId}-agent`,
    name: 'runner',
    hostId: `${id}-host`,
    mode: 'autonomous',
    publicKey: '{}',
    metadata: encodeJsonStringSync({ workspaceId, runnerId }),
    createdAt: now,
    updatedAt: now
  })
  yield* db.insert(runners).values({
    id: runnerId,
    workspaceId,
    agentIdentityId: `${runnerId}-agent`,
    scopeKind: 'workspace',
    teamAccessMode: 'all',
    name: runnerId,
    status: 'active',
    capabilitiesJson: {
      harnesses: ['pi'],
      configWriters: [],
      sandboxBackends: ['host'],
      deliveryTools: [],
      bun: { available: true },
      secretProviderTypes: [],
      resourceLimits: {}
    },
    lastHeartbeatAt: now,
    createdAt: now,
    updatedAt: now
  })
  yield* db.insert(runnerReplicas).values({
    id: `${runnerId}-replica`,
    workspaceId,
    runnerId,
    name: runnerId,
    status: 'active',
    healthStatus: 'healthy',
    drainState: 'accepting',
    capacityJson: {},
    lastHeartbeatAt: now,
    createdAt: now,
    updatedAt: now
  })

  for (const loop of [loopId, 'build'])
    yield* deployedLoop({
      workspaceId,
      digest: digestSha256(`${id}:${loop}`, 'hex'),
      loopSlug: loop,
      manifest: { id: loop, capabilities: ['ask'], checkout: 'none', input: { type: 'object' } },
      bundle: loop
    })
})

const leaseOf = (claimed: ClaimedOrchestration): ProgramLease => ({
  workUnitId: claimed.id,
  leaseOwnerId: claimed.lease.leaseOwnerId,
  runnerReplicaId: claimed.lease.runnerReplicaId,
  leaseId: claimed.lease.leaseId,
  attempt: claimed.lease.attempt,
  fencingToken: claimed.lease.fencingToken,
  capacitySlot: claimed.lease.capacitySlot
})

const claimOf = (runId: string) =>
  Effect.gen(function* () {
    let claimed: ClaimedOrchestration | undefined

    for (let slot = 0; slot < 8 && claimed?.runId !== runId; slot += 1)
      claimed = yield* inApp(
        ProgramRunStore.use(store =>
          store.claimOrchestration({
            workspaceId,
            teamIds: [teamId],
            runnerId,
            runnerReplicaId: `${runnerId}-replica`,
            capacitySlot: `slot-${createId()}`,
            idempotencyKey: createId()
          })
        )
      )

    return claimed?.runId === runId ? claimed : yield* Effect.die('the Run was not claimed')
  })

/** A running Run, a Build when it has a Task, which Ada started unless `unattended`, and the lease it asks with. */
const asking = (
  options: {
    readonly unattended?: boolean
    readonly taskId?: string
    readonly missionId?: string
    readonly input?: { readonly holds: string }
  } = {}
) =>
  Effect.gen(function* () {
    const admitted = yield* inApp(
      ProgramRunStore.use(store =>
        store.admit({
          workspaceId,
          teamId,
          loop: options.taskId === undefined ? loopId : 'build',
          ...(options.taskId === undefined ? undefined : { taskId: options.taskId }),
          input: options.input ?? {},
          actor: { actorType: 'human', actorId: ada },
          requestedByUserId: ada,
          ...(options.missionId === undefined ? undefined : { missionId: options.missionId })
        })
      )
    )

    if (options.unattended === true)
      yield* inDb(db =>
        db
          .update(runs)
          .set({
            triggerJson: {
              event: 'schedule.fired',
              eventId: createId(),
              occurredAt: toIso(wallClockMillis()),
              metadata: { requestedByUserId: ada }
            }
          })
          .where(eq(runs.id, admitted.id))
      )

    const claimed = yield* claimOf(admitted.id)

    return { runId: admitted.id, claimed, lease: leaseOf(claimed) }
  })

/** What the `ask-holding` Kit exits with once its program ran, or replayed, the claimed Run against the served API. */
const programRan = (claimed: ClaimedOrchestration) =>
  Effect.gen(function* () {
    const api = yield* started

    const served = yield* Effect.acquireRelease(
      Effect.sync(() => api.listen({ port: 0, hostname: '127.0.0.1' })),
      listening => Effect.promise(() => Promise.resolve(listening.stop(true)))
    )

    const { kitLoop, ...work } = claimed
    const stdin = yield* Schema.encodeEffect(Schema.fromJsonString(ProgramWorkUnit))(work)
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

    return yield* spawner.exitCode(
      ChildProcess.make('bun', [`${import.meta.dirname}/../../../packages/sdk/fixtures/ask-holding.ts`], {
        env: {
          KITMAN_LOOP_ID: kitLoop,
          KITMAN_API_URL: `http://127.0.0.1:${served.server?.port}`,
          KITMAN_PROGRAM_CREDENTIAL: mintProgramCredential(yield* inApp(stepCredentialSecret), leaseOf(claimed))
        },
        extendEnv: true,
        stdin: Stream.make(stdin).pipe(Stream.encodeText),
        stderr: 'inherit'
      })
    )
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer))

/** A Run File of the Run, made by its program. */
const runFile = (runId: string, contentType: string) =>
  Effect.gen(function* () {
    const fileId = createId()
    const now = toDate(wallClockMillis())

    yield* inDb(db =>
      db.insert(runFiles).values({
        id: fileId,
        workspaceId,
        teamId,
        runId,
        step: 'capture',
        madeBy: 'program',
        name: `${fileId}.${contentType === 'text/html' ? 'html' : 'png'}`,
        contentType,
        kind: contentType === 'text/html' ? 'html' : 'image',
        byteSize: 10,
        sha256: 'a'.repeat(64),
        status: 'available',
        objectKey: `run-files/${fileId}`,
        slotExpiresAt: now,
        createdAt: now,
        updatedAt: now
      })
    )

    return fileId
  })

const merge = {
  options: [
    { id: 'merge', label: 'Merge it', consequence: 'The change lands.', action: 'Merge' },
    { id: 'hold', label: 'Hold it', consequence: 'Nothing lands until you say so.' }
  ],
  recommendation: { option: 'merge', why: 'Review approved it and the checks pass.' }
} satisfies DecisionDeclaration

const ask = (
  lease: ProgramLease,
  decision: DecisionDeclaration,
  extra: { readonly humanOnly?: boolean; readonly step?: string } = {}
) => {
  const step = extra.step ?? `decide-${createId()}`

  return ProgramRunStore.use(store =>
    store.putQuestion(lease, {
      step,
      prompt: 'Merge the change?',
      deferredName: `ask/${step}`,
      decision,
      ...(extra.humanOnly === true ? { humanOnly: true } : undefined)
    })
  )
}

/** The rule a refused open named, and the Questions the Run then has. */
const refusedOpen = (
  lease: ProgramLease,
  runId: string,
  decision: DecisionDeclaration,
  extra: { readonly humanOnly?: boolean } = {}
) =>
  Effect.gen(function* () {
    const error = yield* inApp(Effect.flip(ask(lease, decision, extra)))
    const stored = yield* inDb(db => db.select({ id: questions.id }).from(questions).where(eq(questions.runId, runId)))

    return { rule: error instanceof ApplicationError ? error.code : error.message, stored: stored.length }
  })

const answer = (questionId: string, value: string) =>
  ProgramRunStore.use(store =>
    store.answerQuestion({ questionId, value, answeredByUserId: ada, idempotencyKey: createId() })
  )

const inFullAuto = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    yield* inDb(db =>
      db
        .insert(teamDeliverySettings)
        .values({ teamId, workspaceId, delivery: 'auto' })
        .onConflictDoUpdate({ target: teamDeliverySettings.teamId, set: { delivery: 'auto' } })
    )

    return yield* effect
  }).pipe(Effect.ensuring(inDb(db => db.delete(teamDeliverySettings).where(eq(teamDeliverySettings.teamId, teamId)))))

const askedNobody = (runId: string) =>
  inDb(db =>
    db
      .select({ id: notifications.id })
      .from(notifications)
      .where(and(eq(notifications.subjectId, runId), eq(notifications.kind, 'question_waiting')))
  )

/** A Mission of a Vision whose running PM drives it through its pm-mission Child Run, and that Child Run's lease. */
const drivenMission = Effect.gen(function* () {
  const visionId = `${id}-vision-${createId()}`
  const missionId = `${id}-mission-${createId()}`

  yield* inDb(db =>
    db.insert(visions).values({ id: visionId, workspaceId, name: 'Calm delivery', status: 'active', ownerId: ada })
  )
  yield* inDb(db =>
    db
      .insert(missions)
      .values({ id: missionId, workspaceId, name: 'Checkout', status: 'active', visionId, leadId: ada })
  )

  const pm = yield* asking()
  const child = yield* asking({ missionId })

  yield* inDb(db =>
    db.insert(pmRuns).values({ runId: pm.runId, workspaceId, visionId, startedBy: ada, idempotencyKey: pm.runId })
  )
  yield* inDb(db => db.update(visions).set({ pmRunId: pm.runId }).where(eq(visions.id, visionId)))
  yield* inDb(db =>
    db
      .update(runs)
      .set({ parentRunId: pm.runId, parentDeferredName: 'call/pm-mission' })
      .where(eq(runs.id, child.runId))
  )
  yield* inDb(db => db.update(missions).set({ pmChildRunId: child.runId }).where(eq(missions.id, missionId)))

  return { missionId, pmLease: child.lease }
})

const inMinutes = (minutes: number) => toDate(wallClockMillis() + minutes * 60_000)

/** The worker's sweep of due Questions, run as if it were `now`; how many it settled. */
const sweep = (now: Date) => ProgramRunStore.use(store => store.answerDueDefaults(now))

const storedQuestion = (questionId: string) =>
  inDb(db => db.select().from(questions).where(eq(questions.id, questionId))).pipe(Effect.map(([row]) => row))

/** What each `question.settled` of the Question carries. */
const settlements = (questionId: string) =>
  inDb(db =>
    db
      .select({ data: events.payloadJson })
      .from(events)
      .where(
        and(eq(events.eventType, questionSettledEvent), sql`${events.payloadJson} ->> 'questionId' = ${questionId}`)
      )
  ).pipe(Effect.map(rows => rows.map(row => row.data)))

/** How many of this database's sessions wait on a lock. */
const lockWaiters = inDb(db =>
  db
    .select({
      waiting: sql<number>`(select count(*)::int from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock')`
    })
    .from(organizations)
    .limit(1)
)

let lastTaskNumber = 100

/** An open Task, and its key. */
const newTask = (options: { readonly hidden?: boolean; readonly missionId?: string } = {}) =>
  Effect.gen(function* () {
    const number = (lastTaskNumber += 1)
    const taskId = `${id}-task-${number}`
    const [team, key] = options.hidden === true ? [privateTeamId, 'PRV'] : [teamId, 'DEC']

    yield* inDb(db =>
      Effect.andThen(
        seedTask(db, { id: taskId, workspaceId, teamId: team, key, number }),
        db
          .update(tasks)
          .set({ missionId: options.missionId ?? null })
          .where(eq(tasks.id, taskId))
      )
    )

    return { id: taskId, key: `${key}-${number}` }
  })

type SeededTask = Effect.Success<ReturnType<typeof newTask>>

const blocks = (blocker: SeededTask, blocked: SeededTask) =>
  inDb(db =>
    db.insert(taskRelations).values({
      id: createId(),
      workspaceId,
      kind: 'blocks',
      taskId: blocker.id,
      relatedTaskId: blocked.id,
      createdByActorType: 'human',
      createdByActorId: ada,
      createdAt: toDate(wallClockMillis())
    })
  )

const moveTo = (task: SeededTask, state: 'Done' | 'Canceled') =>
  inDb(db =>
    db
      .update(tasks)
      .set({ stateId: seededStateId(teamId, state), stateCategory: state === 'Done' ? 'completed' : 'canceled' })
      .where(eq(tasks.id, task.id))
  )

const holding = (asked: Pick<ReadQuestion, 'heldTasks' | 'heldCount'> | undefined) => ({
  heldTasks: asked?.heldTasks,
  heldCount: asked?.heldCount
})

/** What the person reads the Run's one Question holds, from the Run's page. */
const heldAs = (client: KitmanEffectClient, runId: string) =>
  Effect.map(Effect.orDie(client.showRun(runId)), ({ questions: [asked] }) => holding(asked))

/** The Run's one Question from every read that returns it, by read. */
const readsOf = (person: string, asking: { readonly runId: string; readonly taskId: string }) =>
  Effect.gen(function* () {
    const client = clientOf(person)
    const ofRun = (asked: ReadQuestion | undefined) => asked?.runId === asking.runId

    const api = yield* started

    const response = yield* Effect.promise(() =>
      api.handle(
        new Request(`http://kitman.test/v1/runs/${asking.runId}/questions`, {
          headers: { authorization: `Bearer ${person}` }
        })
      )
    )

    const runQuestions = yield* Schema.decodeUnknownEffect(QuestionList)(yield* Effect.promise(() => response.json()))

    const shown = yield* client.showRun(asking.runId)
    const waited = yield* client.waitRun(asking.runId)
    const taskRuns = yield* client.listTaskRuns(workspaceId, asking.taskId)
    const taskQuestions = yield* client.listQuestions(asking.taskId)
    const myTeams = yield* client.showMyTeams(workspaceId)
    const queue = yield* client.showReviewQueue(workspaceId)

    return {
      shown: shown.questions[0],
      waited: waited.questions[0],
      taskRuns: taskRuns.items[0]?.questions[0],
      runQuestions: runQuestions.items[0],
      taskQuestions: taskQuestions.items[0],
      myTeams: [...myTeams.needsYou, ...myTeams.waitingOnYou].flatMap(card => card.questions).find(ofRun),
      reviewQueue: queue.items.map(item => item.question).find(ofRun)
    }
  }).pipe(Effect.orDie)

/** What `effect` gives, and how many statements it sent Postgres. */
const countingQueries = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.suspend(() => {
    const spans: Tracer.NativeSpan[] = []

    const tracer = Tracer.make({
      span: options => {
        const span = new Tracer.NativeSpan(options)
        spans.push(span)

        return span
      }
    })

    return effect.pipe(
      Effect.withTracer(tracer),
      Effect.map(result => ({ result, queries: spans.filter(span => span.attributes.has('db.query.text')).length }))
    )
  })

const tomorrow = () => toIso(wallClockMillis() + 86_400_000)

contract('Questions in the decision schema, against Postgres', () => {
  beforeAll(() => runtime.runPromise(seed))

  afterAll(() => runtime.dispose())

  it.live('stores a decision with its options, blocks, kind and named Tasks, and reads it back', () =>
    Effect.gen(function* () {
      const { lease, runId } = yield* asking()
      const report = yield* runFile(runId, 'text/html; charset=utf-8')
      const shot = yield* runFile(runId, 'image/png')

      const asked = yield* inApp(
        ask(lease, {
          ...merge,
          options: [
            {
              id: 'merge',
              label: 'Merge it',
              consequence: 'The change lands.',
              preview: { kind: 'image', runFileId: shot, caption: 'After.' }
            },
            { id: 'hold', label: 'Hold it', consequence: 'Nothing lands until you say so.' }
          ],
          blocks: [
            { kind: 'artifact', runFileId: report, title: 'Coverage' },
            { kind: 'diff', changeRequestId: `${id}-repo-cr` },
            { kind: 'table', columns: ['Check'], rows: [['lint passed']] }
          ],
          kind: 'taste',
          unanswered: { applies: 'hold', on: tomorrow() },
          holds: [visibleTaskId],
          replyAgent: 'replier'
        })
      )

      expect(asked.status).toBe('open')
      expect(asked.options).toBeUndefined()
      expect(asked.decision?.options?.map(option => option.id)).toEqual(['merge', 'hold'])
      expect(asked.decision?.blocks?.map(block => block.kind)).toEqual(['artifact', 'diff', 'table'])
      expect(asked.decision).toMatchObject({ kind: 'taste', holds: [visibleTaskId], replyAgent: 'replier' })

      const [row] = yield* inDb(db => db.select().from(questions).where(eq(questions.id, asked.id)))

      expect(row?.contract).toBe('decision')
    })
  )

  it.live('refuses to open a decision that breaks a rule, naming it and storing nothing', () =>
    Effect.gen(function* () {
      const { lease, runId } = yield* asking()
      const other = yield* asking()
      const othersFile = yield* runFile(other.runId, 'image/png')
      const image = yield* runFile(runId, 'image/png')

      const cases: readonly [DecisionDeclaration, { readonly humanOnly?: boolean }, string][] = [
        [{ ...merge, auto: 'merge' }, { humanOnly: true }, 'decision_auto_on_human_only'],
        [{ ...merge, unattendedAuto: 'hold' }, { humanOnly: true }, 'decision_auto_on_human_only'],
        [
          { ...merge, kind: 'deadline', unanswered: { applies: 'hold', on: tomorrow() } },
          { humanOnly: true },
          'decision_unanswered_on_human_only'
        ],
        [
          { ...merge, kind: 'irreversible', unanswered: { applies: 'hold', on: tomorrow() } },
          {},
          'decision_unanswered_on_kind'
        ],
        [
          { ...merge, blocks: [{ kind: 'image', runFileId: othersFile, caption: 'Theirs.' }] },
          {},
          'decision_run_file_outside_run'
        ],
        [
          { ...merge, blocks: [{ kind: 'artifact', runFileId: image, title: 'Not a page' }] },
          {},
          'decision_artifact_not_html'
        ],
        [
          { ...merge, blocks: [{ kind: 'diff', changeRequestId: `${id}-other-repo-cr` }] },
          {},
          'decision_change_request_outside_workspace'
        ],
        [{ ...merge, holds: [hiddenTaskId] }, {}, 'decision_task_hidden'],
        [{ recommendation: { informationOnly: true, why: 'Only you know it.' } }, {}, 'decision_no_answer']
      ]

      for (const [decision, extra, rule] of cases)
        expect(yield* refusedOpen(lease, runId, decision, extra)).toEqual({ rule, stored: 0 })
    })
  )

  it.live('refuses more options than the Workspace decisionLimits allow, and takes them once the limit is raised', () =>
    Effect.gen(function* () {
      const { lease, runId } = yield* asking()

      const many = {
        options: Array.from({ length: 10 }, (_, index) => ({
          id: `option-${index}`,
          label: `Option ${index}`,
          consequence: 'It is chosen.'
        })),
        recommendation: { option: 'option-0', why: 'It is first.' }
      } satisfies DecisionDeclaration

      const listed = (yield* asAda.listWorkspaces()).items.find(workspace => workspace.id === workspaceId)

      expect(listed?.decisionLimits?.optionsPerQuestion).toBe(9)
      expect(yield* refusedOpen(lease, runId, many)).toEqual({ rule: 'decision_too_many_options', stored: 0 })

      const raised = yield* asAda.updateWorkspace(workspaceId, { decisionLimits: { optionsPerQuestion: 10 } })

      expect(raised.decisionLimits).toMatchObject({ optionsPerQuestion: 10, blocksPerBody: 12, artifactHeight: 480 })

      const asked = yield* inApp(ask(lease, many))

      expect(asked.decision?.options).toHaveLength(10)
    })
  )

  it.live('takes a Run File of a Run below it only when every reader of the asking Run may read that Run', () =>
    Effect.gen(function* () {
      const { lease, runId } = yield* asking()
      const shown = yield* asking()
      const kept = yield* asking()

      yield* inDb(db =>
        db.update(runs).set({ parentRunId: runId, parentDeferredName: 'call/shown' }).where(eq(runs.id, shown.runId))
      )
      yield* inDb(db =>
        db
          .update(runs)
          .set({ parentRunId: runId, parentDeferredName: 'call/kept', teamId: privateTeamId })
          .where(eq(runs.id, kept.runId))
      )

      const shownFile = yield* runFile(shown.runId, 'image/png')
      const keptFile = yield* runFile(kept.runId, 'image/png')

      const asked = yield* inApp(
        ask(lease, { ...merge, blocks: [{ kind: 'image', runFileId: shownFile, caption: 'Below.' }] })
      )

      expect(asked.status).toBe('open')
      expect(
        yield* refusedOpen(lease, runId, {
          ...merge,
          blocks: [{ kind: 'image', runFileId: keptFile, caption: 'Private.' }]
        })
      ).toEqual({ rule: 'decision_run_file_outside_run', stored: 1 })
    })
  )

  it.live('shares lineage files across matching private Visions only when the owner exception is covered', () =>
    Effect.gen(function* () {
      const { lease, runId } = yield* asking()
      const child = yield* asking()
      const visionId = createId()
      yield* inDb(db =>
        db
          .insert(visions)
          .values({ id: visionId, workspaceId, name: 'Private', status: 'active', visibility: 'private' })
      )
      yield* inDb(db =>
        db
          .update(runs)
          .set({
            contextJson: sql`jsonb_set(${runs.contextJson}, '{vision}', jsonb_build_object('id', ${visionId}::text))`
          })
          .where(inArray(runs.id, [runId, child.runId]))
      )
      yield* inDb(db =>
        db.update(runs).set({ parentRunId: runId, parentDeferredName: 'call/child' }).where(eq(runs.id, child.runId))
      )
      const runFileId = yield* runFile(child.runId, 'text/html')

      const decision = {
        ...merge,
        blocks: [{ kind: 'artifact', runFileId, title: 'Preview' }]
      } satisfies DecisionDeclaration

      expect((yield* inApp(ask(lease, decision))).status).toBe('open')
      yield* inDb(db =>
        db
          .update(runs)
          .set({ triggerJson: sql`${runs.triggerJson} #- '{metadata,requestedByUserId}'` })
          .where(eq(runs.id, child.runId))
      )
      expect(yield* refusedOpen(lease, runId, decision)).toEqual({ rule: 'decision_run_file_outside_run', stored: 1 })
    })
  )

  it.live('names only Tasks of Workspace-visible Teams on a Run with no Delivery Owner', () =>
    Effect.gen(function* () {
      const { lease, runId } = yield* asking()

      yield* inDb(db =>
        db
          .update(runs)
          .set({
            triggerJson: {
              event: 'schedule.fired',
              eventId: createId(),
              occurredAt: toIso(wallClockMillis()),
              metadata: {}
            }
          })
          .where(eq(runs.id, runId))
      )

      expect(yield* refusedOpen(lease, runId, { ...merge, holds: [hiddenTaskId] })).toEqual({
        rule: 'decision_task_hidden',
        stored: 0
      })
      expect((yield* inApp(ask(lease, { ...merge, holds: [visibleTaskId] }))).decision?.holds).toEqual([visibleTaskId])
    })
  )

  it.live('replays an addressed decision after access changes but checks the recipient on a new ask', () =>
    Effect.gen(function* () {
      const { lease, runId } = yield* asking()

      const open = (step: string) =>
        ProgramRunStore.use(store => store.openQuestion(lease, step, { prompt: 'Merge?', decision: merge, to: ada }))

      const first = yield* inApp(open('first'))
      yield* inDb(db => db.update(runs).set({ teamId: privateTeamId }).where(eq(runs.id, runId)))

      expect(yield* inApp(open('first'))).toEqual(first)
      expect(yield* inApp(Effect.flip(open('next')))).toMatchObject({ code: 'question_addressee_refused' })
    })
  )

  it.live('returns the stored decision on a replay, though the limits it opened under were lowered since', () =>
    Effect.gen(function* () {
      const { lease } = yield* asking()
      const step = `replayed-${createId()}`
      const decision = { ...merge, auto: 'merge' }
      const opened = yield* inApp(ask(lease, decision, { step }))
      const before = (yield* asAda.listWorkspaces()).items.find(workspace => workspace.id === workspaceId)
      const optionsPerQuestion = before?.decisionLimits?.optionsPerQuestion ?? 9

      const replayed = yield* asAda
        .updateWorkspace(workspaceId, { decisionLimits: { optionsPerQuestion: 1 } })
        .pipe(
          Effect.andThen(inFullAuto(inApp(ask(lease, decision, { step })))),
          Effect.ensuring(Effect.orDie(asAda.updateWorkspace(workspaceId, { decisionLimits: { optionsPerQuestion } })))
        )

      expect(replayed).toMatchObject({ id: opened.id, status: 'open' })
    })
  )

  it.live('settles a decision with an option id, and refuses its label or free words, leaving it open', () =>
    Effect.gen(function* () {
      const { lease } = yield* asking()
      const asked = yield* inApp(ask(lease, merge))

      for (const refused of ['Merge it', 'just merge it please']) {
        const error = yield* inApp(Effect.flip(answer(asked.id, refused)))

        expect(error).toBeInstanceOf(ApplicationError)
        expect(error.message).toBe('This decision is answered with one of the option ids merge, hold')
      }

      const [stillOpen] = yield* inDb(db =>
        db.select({ status: questions.status }).from(questions).where(eq(questions.id, asked.id))
      )

      expect(stillOpen?.status).toBe('open')

      const answered = yield* inApp(answer(asked.id, 'merge'))

      expect(answered.status).toBe('answered')
      expect(answered.answer).toMatchObject({ value: 'merge', answeredByUserId: ada })
    })
  )

  it.live('settles a structured decision with an answer its schema decodes', () =>
    Effect.gen(function* () {
      const { lease } = yield* asking()

      const asked = yield* inApp(
        ask(lease, {
          answerSchema: { type: 'integer', minimum: 1, maximum: 5 },
          recommendation: { value: 2, why: 'Two reviewers is the norm.' }
        })
      )

      expect((yield* inApp(Effect.flip(answer(asked.id, 'two')))).message).toMatch(
        /^This decision is answered with a structured answer its answer schema decodes: /
      )
      expect((yield* inApp(answer(asked.id, '3'))).answer?.value).toBe('3')
    })
  )

  it.live(
    "settles a full-auto Team's decision at once with its auto option id, asking nobody, and never applies its unanswered rule",
    () =>
      Effect.gen(function* () {
        const { lease, runId } = yield* asking()

        const step = createId()

        const decision = {
          ...merge,
          kind: 'taste',
          auto: 'merge',
          unanswered: { applies: 'hold', on: tomorrow() }
        } satisfies DecisionDeclaration

        const asked = yield* inFullAuto(inApp(ask(lease, decision, { step })))
        expect((yield* inApp(ask(lease, decision, { step }))).id).toBe(asked.id)

        expect(asked.status).toBe('answered')
        expect(asked.answer).toMatchObject({ value: 'merge', byAuto: true })
        expect(asked.answer?.answeredByUserId).toBeUndefined()
        expect(yield* askedNobody(runId)).toEqual([])

        // Past the rule's time, the due defaults change nothing it settled.
        yield* inApp(ProgramRunStore.use(store => store.answerDueDefaults(toDate(wallClockMillis() + 2 * 86_400_000))))
        const [after] = yield* inDb(db => db.select().from(questions).where(eq(questions.id, asked.id)))

        expect(after?.answerJson).toMatchObject({ value: 'merge', byAuto: true })
      })
  )

  describe('whose unanswered rule applies an option', () => {
    const holdsIn = (minutes: number) =>
      ({
        ...merge,
        unanswered: { applies: 'hold', on: inMinutes(minutes).toISOString() }
      }) satisfies DecisionDeclaration

    const opened = (lease: ProgramLease, decision: DecisionDeclaration) =>
      ProgramRunStore.use(store => store.openQuestion(lease, 'decide', { prompt: 'Merge the change?', decision }))

    it.live('settles with that option once its time passes, recording one question.settled', () =>
      Effect.gen(function* () {
        const { lease, runId } = yield* asking()
        const { questionId } = yield* inApp(opened(lease, holdsIn(1)))

        expect(yield* inApp(sweep(inMinutes(0)))).toBe(0)
        expect((yield* storedQuestion(questionId))?.status).toBe('open')

        expect(yield* inApp(sweep(inMinutes(2)))).toBe(1)

        const settled = yield* storedQuestion(questionId)

        expect(settled?.status).toBe('answered')
        expect(settled?.answerJson).toMatchObject({ value: 'hold', settledBy: 'unanswered' })
        expect(settled?.answerJson).not.toHaveProperty('answeredByUserId')

        expect(yield* inApp(sweep(inMinutes(3)))).toBe(0)
        expect(yield* settlements(questionId)).toEqual([
          { questionId, runId, name: 'decide', status: 'defaulted', answer: 'hold', by: 'unanswered' }
        ])
        expect((yield* inApp(Effect.flip(answer(questionId, 'merge')))).message).toBe(
          'Nobody answered this decision in time, so its unanswered rule applied "hold", and this answer changes nothing'
        )
      })
    )

    it.live('resumes the Loop awaiting it, whatever zone its time is written in', () =>
      Effect.gen(function* () {
        const { lease, runId } = yield* asking()

        const on = inMinutes(20 * 60 + 1)
          .toISOString()
          .replace('Z', '+20:00')

        const asked = yield* inApp(ask(lease, { ...merge, unanswered: { applies: 'hold', on } }, { step: 'awaited' }))

        expect(asked.status).toBe('open')
        expect(yield* inApp(sweep(inMinutes(2)))).toBe(1)

        const { deferreds } = yield* inApp(ProgramRunStore.use(store => store.journal(runId)))

        expect(deferreds['ask/awaited']).toEqual(journalSuccess('hold'))
        expect(yield* settlements(asked.id)).toEqual([])
      })
    )

    it.live('leaves one a person answered before its time, one its Run ended first, and one that waits', () =>
      Effect.gen(function* () {
        const answering = yield* asking()
        const answered = yield* inApp(opened(answering.lease, holdsIn(1)))
        yield* inApp(answer(answered.questionId, 'merge'))

        const ending = yield* asking()
        const canceled = yield* inApp(opened(ending.lease, holdsIn(1)))
        yield* inDb(db =>
          db
            .update(questions)
            .set({ status: 'no_longer_needed', closedBecause: 'run_ended' })
            .where(eq(questions.id, canceled.questionId))
        )

        const waiting = yield* asking()
        const waits = yield* inApp(opened(waiting.lease, { ...merge, unanswered: { waits: true } }))

        const before = yield* Effect.all([
          storedQuestion(answered.questionId),
          storedQuestion(canceled.questionId),
          storedQuestion(waits.questionId)
        ])

        expect(yield* inApp(sweep(inMinutes(365 * 24 * 60)))).toBe(0)
        expect(
          yield* Effect.all([
            storedQuestion(answered.questionId),
            storedQuestion(canceled.questionId),
            storedQuestion(waits.questionId)
          ])
        ).toEqual(before)
        expect(before.map(row => row?.status)).toEqual(['answered', 'no_longer_needed', 'open'])
        expect(yield* settlements(answered.questionId)).toEqual([
          expect.objectContaining({ status: 'answered', answer: 'merge', by: 'person' })
        ])
        expect(yield* settlements(waits.questionId)).toEqual([])
      })
    )

    it.live('settles once when two workers sweep it at the same time', () =>
      Effect.gen(function* () {
        const { lease, runId } = yield* asking()
        const { questionId } = yield* inApp(opened(lease, holdsIn(1)))
        const now = inMinutes(2)

        // Holding the Run keeps both sweeps from settling until both have found the Question due.
        const sweeps = yield* inDb(db =>
          db.transaction(tx =>
            Effect.gen(function* () {
              yield* tx.select({ id: runs.id }).from(runs).where(eq(runs.id, runId)).for('update')

              const racing = [yield* Effect.forkDetach(inApp(sweep(now))), yield* Effect.forkDetach(inApp(sweep(now)))]

              yield* Effect.sleep('20 millis').pipe(
                Effect.andThen(lockWaiters),
                Effect.repeat({ until: rows => (rows[0]?.waiting ?? 0) >= 2 }),
                Effect.timeout('10 seconds')
              )

              return racing
            })
          )
        )

        const settled = yield* Effect.forEach(sweeps, each => Fiber.join(each))

        expect(settled.toSorted((a, b) => a - b)).toEqual([0, 1])
        expect((yield* storedQuestion(questionId))?.answerJson).toMatchObject({
          value: 'hold',
          settledBy: 'unanswered'
        })
        expect(yield* settlements(questionId)).toHaveLength(1)
      })
    )

    it.live("ends the Mission PM's open turn on it, telling nobody", () =>
      Effect.gen(function* () {
        const { missionId, pmLease } = yield* drivenMission
        const { lease, runId } = yield* asking({ missionId })
        const asked = yield* inApp(ask(lease, holdsIn(1)))

        expect(asked.pmTurn).toEqual({ level: 'mission', state: 'open' })
        // The PM has read it, so its turn also passes its limit by the time the sweep runs.
        yield* inApp(
          ProgramRunStore.use(store =>
            store.readEvents(pmLease, { step: 'events', types: [runQuestionAskedEvent], after: 0 })
          )
        )
        expect((yield* storedQuestion(asked.id))?.pmTurnReadAt).toBeInstanceOf(Date)

        expect(yield* inApp(sweep(inMinutes(60)))).toBe(1)

        const settled = yield* storedQuestion(asked.id)

        expect(settled).toMatchObject({ status: 'answered', pmTurn: 'ended', pmTurnLapsedAt: null })
        expect(settled?.answerJson).toMatchObject({ value: 'hold', settledBy: 'unanswered' })
        expect(yield* askedNobody(runId)).toEqual([])
        expect(
          yield* inApp(
            Effect.flip(
              ProgramRunStore.use(store =>
                store.pmAnswer(pmLease, {
                  questionId: asked.id,
                  value: 'merge',
                  reason: 'It is ready.',
                  kind: 'routine',
                  precedent: { mission: { missionId, part: 'promise' } }
                })
              )
            )
          )
        ).toMatchObject({ code: 'question_not_open' })
      })
    )

    it.live('waits for a person once the PM hands it on as irreversible, and still applies on another kind', () =>
      Effect.gen(function* () {
        const { missionId, pmLease } = yield* drivenMission

        const handedOn = (kind: PmQuestionKind) =>
          Effect.gen(function* () {
            const { lease } = yield* asking({ missionId })
            const asked = yield* inApp(ask(lease, holdsIn(1)))

            return yield* inApp(
              ProgramRunStore.use(store =>
                store.handOn(pmLease, {
                  questionId: asked.id,
                  kind,
                  recommendation: 'hold',
                  reason: 'Not mine to say.'
                })
              )
            )
          })

        const irreversible = yield* handedOn('irreversible')
        const deadline = yield* handedOn('deadline')

        expect(irreversible.decision?.unanswered).toEqual({ waits: true })
        expect(yield* inApp(sweep(inMinutes(2)))).toBe(1)
        expect((yield* storedQuestion(irreversible.id))?.status).toBe('open')
        expect((yield* storedQuestion(deadline.id))?.answerJson).toMatchObject({ settledBy: 'unanswered' })
      })
    )
  })

  it.live('settles a decision by unattendedAuto only while nobody attends the Run', () =>
    Effect.gen(function* () {
      const unattended = yield* asking({ unattended: true })
      const attended = yield* asking()

      const [settled, open] = yield* inFullAuto(
        Effect.all([
          inApp(ask(unattended.lease, { ...merge, unattendedAuto: 'hold' })),
          inApp(ask(attended.lease, { ...merge, unattendedAuto: 'hold' }))
        ])
      )

      expect(settled.answer).toMatchObject({ value: 'hold', byAuto: true })
      expect(yield* askedNobody(unattended.runId)).toEqual([])
      expect(open.status).toBe('open')
      expect(open.answer).toBeUndefined()
    })
  )

  it.live("reads what a Build's decision holds: its Task, the open Tasks it blocks and the ones it names", () =>
    Effect.gen(function* () {
      const building = yield* newTask({ missionId })
      const next = yield* newTask()
      const last = yield* newTask()
      const named = yield* newTask({ missionId: privateMissionId })

      yield* blocks(building, next)
      yield* blocks(next, last)
      // Reached twice, and named too, it is held once.
      yield* blocks(building, last)

      const { lease, runId } = yield* asking({ taskId: building.id })
      yield* inApp(ask(lease, { ...merge, holds: [named.id, last.id] }))

      expect(yield* heldAs(asAda, runId)).toEqual({
        heldTasks: [{ ...building, missionId }, next, last, named],
        heldCount: 4
      })

      yield* moveTo(last, 'Done')

      const afterClosing = { heldTasks: [{ ...building, missionId }, next, named], heldCount: 3 }

      expect(yield* heldAs(asAda, runId)).toEqual(afterClosing)
      expect((yield* Effect.orDie(asAda.waitRun(runId))).questions).toEqual([expect.objectContaining(afterClosing)])
      expect((yield* Effect.orDie(asAda.listTaskRuns(workspaceId, building.id))).items[0]?.questions).toEqual([
        expect.objectContaining(afterClosing)
      ])
    })
  )

  for (const state of ['Done', 'Canceled'] as const)
    it.live(`holds nothing past a blocked Task that is ${state}`, () =>
      Effect.gen(function* () {
        const building = yield* newTask()
        const closed = yield* newTask()
        const beyond = yield* newTask()

        yield* blocks(building, closed)
        yield* blocks(closed, beyond)
        yield* moveTo(closed, state)

        const { lease, runId } = yield* asking({ taskId: building.id })
        yield* inApp(ask(lease, merge))

        expect(yield* heldAs(asAda, runId)).toEqual({ heldTasks: [building], heldCount: 1 })
      })
    )

  it.live('leaves a Task the reader cannot see out of what a decision holds and its count', () =>
    Effect.gen(function* () {
      const building = yield* newTask()
      const hidden = yield* newTask({ hidden: true })
      const beyond = yield* newTask()

      yield* blocks(building, hidden)
      yield* blocks(hidden, beyond)

      const { lease, runId } = yield* asking({ taskId: building.id })
      yield* inApp(ask(lease, merge))

      expect(yield* heldAs(asAda, runId)).toEqual({ heldTasks: [building, beyond], heldCount: 2 })
      expect(yield* heldAs(asBea, runId)).toEqual({ heldTasks: [building, beyond, hidden], heldCount: 3 })
    })
  )

  it.live('gives every read of a decision what its reader sees it holds, and never the ids its asker named', () =>
    Effect.gen(function* () {
      const building = yield* newTask()
      const hidden = yield* newTask({ hidden: true })
      const { lease, runId } = yield* asking({ taskId: building.id })
      const asked = yield* inApp(ask(lease, { ...merge, holds: [building.id] }))

      // Named while its asker saw it, before its Team went private.
      yield* inDb(db =>
        db
          .update(questions)
          .set({ taskId: building.id, holdsTaskIds: [building.id, hidden.id] })
          .where(eq(questions.id, asked.id))
      )

      for (const [person, held] of [
        [ada, [building]],
        [bea, [building, hidden]]
      ] as const) {
        const reads = yield* readsOf(person, { runId, taskId: building.id })

        expect(Record.map(reads, holding)).toEqual(
          Record.map(reads, () => ({ heldTasks: held, heldCount: held.length }))
        )
        expect(
          Record.map(reads, asked => asked?.decision !== undefined && !Object.hasOwn(asked.decision, 'holds'))
        ).toEqual(Record.map(reads, () => true))
      }
    })
  )

  it.live("reads what a Child Run's decision holds from the Run above it", () =>
    Effect.gen(function* () {
      const building = yield* newTask()
      const hidden = yield* newTask({ hidden: true })
      yield* blocks(building, hidden)

      const above = yield* asking()
      const child = yield* asking({ taskId: building.id })
      yield* inDb(db =>
        db
          .update(runs)
          .set({ parentRunId: above.runId, parentDeferredName: 'call/build' })
          .where(eq(runs.id, child.runId))
      )
      yield* inApp(ask(child.lease, merge))

      const below = (client: KitmanEffectClient) =>
        Effect.map(Effect.orDie(client.showRun(above.runId)), shown =>
          shown.questionsBelow?.map(({ question }) => holding(question))
        )

      expect(yield* below(asAda)).toEqual([{ heldTasks: [building], heldCount: 1 }])
      expect(yield* below(asBea)).toEqual([{ heldTasks: [building, hidden], heldCount: 2 }])
    })
  )

  it.live('reads that a decision of a Run with no Task holds only the Tasks it names, until it settles', () =>
    Effect.gen(function* () {
      const named = yield* newTask()
      const blocked = yield* newTask()
      yield* blocks(named, blocked)

      const naming = yield* asking()
      const asked = yield* inApp(ask(naming.lease, { ...merge, holds: [named.id] }))

      expect(yield* heldAs(asAda, naming.runId)).toEqual({ heldTasks: [named], heldCount: 1 })

      const namingNone = yield* asking()
      yield* inApp(ask(namingNone.lease, merge))

      expect(yield* heldAs(asAda, namingNone.runId)).toEqual({ heldTasks: [], heldCount: 0 })

      yield* inApp(answer(asked.id, 'merge'))

      expect(yield* heldAs(asAda, naming.runId)).toEqual({ heldTasks: [], heldCount: 0 })
    })
  )

  it.live(
    "reads the Task a Loop's ask names as held, and gives the Loop the option chosen",
    () =>
      Effect.gen(function* () {
        const named = yield* newTask()
        const { runId, claimed } = yield* asking({ input: { holds: named.id } })

        expect(yield* programRan(claimed)).toBe(0)
        expect(yield* heldAs(asAda, runId)).toEqual({ heldTasks: [named], heldCount: 1 })

        const [asked] = (yield* Effect.orDie(asAda.showRun(runId))).questions
        yield* inApp(answer(asked?.id ?? '', 'wait'))

        expect(yield* programRan(yield* claimOf(runId))).toBe(0)
        expect((yield* Effect.orDie(asAda.showRun(runId))).run).toMatchObject({
          status: 'completed',
          output: { chosen: 'wait' }
        })
      }),
    60_000
  )

  it.live('reads what a page of 20 decisions holds in one query', () =>
    Effect.gen(function* () {
      const building = yield* newTask()
      const next = yield* newTask()
      yield* blocks(building, next)
      const { lease } = yield* asking({ taskId: building.id })

      const page = yield* Effect.forEach(Array.from({ length: 20 }), () =>
        Effect.gen(function* () {
          const named = yield* newTask()
          const asked = yield* inApp(ask(lease, { ...merge, holds: [named.id] }))

          return { questionId: asked.id, named }
        })
      )

      const { result, queries } = yield* inApp(
        countingQueries(
          KitmanDb.use(db =>
            heldTasks(
              db,
              page.map(({ questionId }) => questionId),
              { person: ada }
            )
          )
        )
      )

      expect(queries).toBe(1)
      expect([...result]).toEqual(
        page.map(({ questionId, named }) => [questionId, { heldTasks: [building, next, named], heldCount: 3 }])
      )
    })
  )

  it.live(
    'still settles an old-contract Question with a label, and an old-contract free-text one with free words',
    () =>
      Effect.gen(function* () {
        const { lease } = yield* asking()

        const labelled = yield* inApp(
          ProgramRunStore.use(store =>
            store.putQuestion(lease, {
              step: 'old-options',
              prompt: 'Ship it?',
              options: ['Ship it', 'Wait'],
              recommended: 'Ship it',
              recommendationReason: 'It is ready.',
              deferredName: 'ask/old-options'
            })
          )
        )

        const freeText = yield* inApp(
          ProgramRunStore.use(store =>
            store.putQuestion(lease, {
              step: 'old-free-text',
              prompt: 'What should the release be called?',
              recommended: 'Spring',
              recommendationReason: 'It ships in spring.',
              deferredName: 'ask/old-free-text'
            })
          )
        )

        expect(labelled.decision).toBeUndefined()
        expect(freeText.freeText).toBe(true)
        expect((yield* inApp(answer(labelled.id, 'Ship it'))).answer?.value).toBe('Ship it')
        expect((yield* inApp(answer(freeText.id, 'Call it Spring Cleaning'))).answer?.value).toBe(
          'Call it Spring Cleaning'
        )
      })
  )

  it.live('refuses a decision that also sets a field of the old contract', () =>
    Effect.gen(function* () {
      const { lease } = yield* asking()

      const error = yield* inApp(
        Effect.flip(
          ProgramRunStore.use(store =>
            store.putQuestion(lease, {
              step: 'mixed',
              prompt: 'Merge?',
              deferredName: 'ask/mixed',
              options: ['Merge it'],
              decision: merge
            })
          )
        )
      )

      expect(error instanceof ApplicationError ? error.code : undefined).toBe('question_contracts_mixed')
    })
  )
})
