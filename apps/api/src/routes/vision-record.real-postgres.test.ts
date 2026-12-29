import * as BunServices from '@effect/platform-bun/BunServices'
import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb } from '@kitman/application'
import {
  createId,
  mintStepCredential,
  VisionRecordKinds,
  type VisionRecordKind,
  type VisionRecordRun
} from '@kitman/core'
import { decodeJsonStringSync, encodeJsonStringSync } from '@kitman/core/json'
import type { JsonObject } from '@kitman/core/runtime-type'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  members,
  notifications,
  organizations,
  releases,
  repoBindings,
  runners,
  runs,
  stepAttempts,
  taskReleases,
  tasks,
  taskTypes,
  users,
  visions,
  workUnits
} from '@kitman/db'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { MissionCommands, TaskCommands, TeamCommands, VisionCommands, VisionMeasures } from '@kitman/tasks/application'
import { UserId, type Actor } from '@kitman/tasks/domain'
import { and, eq } from 'drizzle-orm'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { tmpdir } from 'node:os'
import { createApp } from '../app'
import { BetterAuthService } from '../auth/auth'
import { AppConfig, AppConfigLive } from '../infra/config'
import { AppLayer } from '../layer'
import { stepCredentialSecret } from '../services/runner.service'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `vision-record-${createId()}`

const apiUrl = 'http://localhost:3000'

const runtime = ManagedRuntime.make(
  Layer.mergeAll(AppLayer, AppConfigLive, BunServices.layer).pipe(
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          POSTGRES_URL: testPostgresUrl ?? 'postgres://unused',
          BETTER_AUTH_SECRET: testBetterAuthSecret,
          BETTER_AUTH_URL: apiUrl,
          KITMAN_CREDENTIAL_ENCRYPTION_KEY: `${id}-credential-key`,
          KITMAN_ASSET_LOCAL_DIR: `${tmpdir()}/${id}-assets`
        })
      )
    )
  )
)

type Services = ManagedRuntime.ManagedRuntime.Services<typeof runtime>

const inApp = <A, E>(effect: Effect.Effect<A, E, Services>) => Effect.promise(() => runtime.runPromise(effect))

const app = Effect.runSync(
  Effect.cached(
    inApp(
      Effect.gen(function* () {
        const { auth } = yield* BetterAuthService

        return yield* createApp({ context: yield* Effect.context<never>(), config: yield* AppConfig, auth })
      })
    )
  )
)

const workspaceId = id

/** Owns the Vision, the private Team and the private Mission. */
const olga = UserId.make(`${id}-olga`)

/** The PM Run's Delivery Owner, who is in neither. */
const dana = UserId.make(`${id}-dana`)

const actor: Actor = { type: 'human', id: olga }

const at = (minute: number) => toDate(Date.UTC(2026, 11, 1, 10, minute))

const person = (userId: string) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb

    yield* db.insert(users).values({ id: userId, name: userId, email: `${userId}@example.test` })
    yield* db.insert(members).values({
      id: `${userId}-member`,
      organizationId: workspaceId,
      userId,
      role: 'member',
      createdAt: toDate(wallClockMillis())
    })
  })

const runRow = (runId: string, set: Partial<typeof runs.$inferInsert>): typeof runs.$inferInsert => ({
  id: runId,
  workspaceId,
  loopId: 'build',
  // SAFETY: the reads here take only the Run's Delivery Owner from its trigger, and nothing from its state.
  triggerJson: { event: 'manual.requested', metadata: { requestedByUserId: dana } } as never,
  // SAFETY: as above.
  stateJson: {} as never,
  resourceVersion: 1,
  claimable: false,
  ...set
})

/** An agent Step's attempt that ran and reported its tokens. */
const attemptRow = (
  runId: string,
  stepKey: string,
  set: Partial<typeof stepAttempts.$inferInsert> = {}
): typeof stepAttempts.$inferInsert => ({
  id: `${runId}-${stepKey}`,
  workspaceId,
  runId,
  stepKey,
  sequence: 1,
  required: true,
  attempt: 1,
  // SAFETY: a program Step's attempt; nothing here reads its manifest.
  inputManifestJson: {} as never,
  // SAFETY: nor its execution.
  executionJson: {} as never,
  status: 'completed',
  deferredName: `step/${stepKey}`,
  tokensReported: true,
  inputTokens: 100,
  outputTokens: 10,
  cachedTokens: 1,
  startedAt: at(0),
  ...set
})

/** The Runner that holds every lease here. */
const runner = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())
  const runnerId = `${id}-runner`

  yield* db.insert(agentHosts).values({ id: `${runnerId}-host`, createdAt: now, updatedAt: now })
  yield* db.insert(agents).values({
    id: `${runnerId}-identity`,
    name: 'runner',
    hostId: `${runnerId}-host`,
    status: 'active',
    mode: 'autonomous',
    publicKey: '{}',
    metadata: '{}',
    createdAt: now,
    updatedAt: now
  })
  yield* db.insert(runners).values({
    id: runnerId,
    workspaceId,
    agentIdentityId: `${runnerId}-identity`,
    scopeKind: 'workspace',
    teamAccessMode: 'all',
    name: 'Shared runner',
    status: 'active',
    capabilitiesJson: {
      harnesses: [],
      configWriters: [],
      sandboxBackends: ['host'],
      deliveryTools: [],
      bun: { available: true },
      secretProviderTypes: [],
      resourceLimits: {}
    },
    lastHeartbeatAt: now,
    credentialProvisionedAt: now,
    createdAt: now,
    updatedAt: now
  })
})

/** The agent of a Step of the Run, by the credential its Runner was given. */
const agentOf = (runId: string) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const attemptId = `${runId}-shape`
    const lease = { leaseId: `${attemptId}-lease`, fencingToken: '1' }

    yield* db.insert(stepAttempts).values(
      attemptRow(runId, 'shape', {
        status: 'waiting',
        tokensReported: null,
        inputTokens: null,
        outputTokens: null,
        cachedTokens: null
      })
    )
    yield* db.insert(workUnits).values({
      id: attemptId,
      workspaceId,
      runId,
      kind: 'agent_step',
      leaseOwnerId: `${id}-runner`,
      leaseExpiresAt: toDate(wallClockMillis() + 600_000),
      ...lease
    })

    return {
      attemptId,
      credential: mintStepCredential(yield* stepCredentialSecret, { stepAttemptId: attemptId, ...lease })
    }
  })

type Agent = Effect.Success<ReturnType<typeof agentOf>>

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb

  yield* db
    .insert(organizations)
    .values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: toDate(wallClockMillis()) })
  yield* person(olga)
  yield* person(dana)
  yield* runner

  const teams = yield* TeamCommands
  const open = yield* teams.createFirstTeam({ workspaceId, name: 'Builders', member: olga, actor })
  const hidden = yield* teams.create({ workspaceId, name: 'Hidden', creator: olga, actor })

  yield* teams.setVisibility({ workspaceId, teamId: hidden.id, visibility: 'private', actor })

  const allVisions = yield* VisionCommands
  const missions = yield* MissionCommands
  const vision = yield* allVisions.create({ workspaceId, name: 'Calm delivery', status: 'active', actor })
  const mission = yield* missions.create({ workspaceId, name: 'Stable API', actor })
  const secret = yield* missions.create({ workspaceId, name: 'Secret mission', actor })

  yield* missions.update({ workspaceId, projectId: secret.id, visibility: 'private', actor })

  for (const { id: projectId } of [mission, secret])
    yield* allVisions.linkProject({ workspaceId, visionId: vision.id, projectId, actor })

  yield* (yield* VisionMeasures).add({
    workspaceId,
    visionId: vision.id,
    actor,
    name: 'Build finish rate',
    target: 90,
    source: 'build_finish_rate'
  })

  const [bug] = yield* db
    .select({ id: taskTypes.id })
    .from(taskTypes)
    .where(and(eq(taskTypes.workspaceId, workspaceId), eq(taskTypes.outcome, 'bug')))

  const [feature] = yield* db
    .select({ id: taskTypes.id })
    .from(taskTypes)
    .where(and(eq(taskTypes.workspaceId, workspaceId), eq(taskTypes.outcome, 'feature')))

  if (bug === undefined || feature === undefined) return yield* Effect.die('no Task types')

  const task = (title: string, set: { teamId?: string; projectId?: typeof mission.id; typeId?: string } = {}) =>
    Effect.gen(function* () {
      const made = yield* (yield* TaskCommands).create({
        workspaceId,
        teamId: open.id,
        title,
        origin: { kind: 'manual' },
        actor,
        ...(set.teamId === undefined ? undefined : { teamId: hidden.id }),
        ...(set.projectId === undefined ? undefined : { projectId: set.projectId })
      })

      yield* db
        .update(tasks)
        .set({ typeId: set.typeId ?? feature.id })
        .where(eq(tasks.id, made.id))

      return made.id
    })

  const work = yield* task('Open work', { projectId: mission.id })
  const hiddenWork = yield* task('Hidden work', { projectId: mission.id, teamId: hidden.id })
  const secretWork = yield* task('Secret work', { projectId: secret.id })
  yield* task('Open bug', { typeId: bug.id, projectId: secret.id })
  yield* task('Hidden bug', { typeId: bug.id, teamId: hidden.id })
  const closedBug = yield* task('Closed bug', { typeId: bug.id })
  yield* db.update(tasks).set({ stateCategory: 'completed' }).where(eq(tasks.id, closedBug))
  yield* task('Loose work')
  yield* task('Hidden loose work', { teamId: hidden.id })

  const pm = `${id}-pm`
  const other = `${id}-other`
  const failed = `${id}-failed`

  yield* db.insert(runs).values([
    runRow(pm, { loopId: 'pm', status: 'running' }),
    runRow(other, { loopId: 'pm', status: 'running' }),
    runRow(failed, {
      taskId: work,
      teamId: open.id,
      status: 'failed',
      failureSummary: 'The checks failed',
      createdAt: at(2),
      completedAt: at(3)
    }),
    runRow(`${id}-passed`, {
      taskId: work,
      teamId: open.id,
      status: 'completed',
      outputJson: {},
      createdAt: at(1),
      completedAt: at(2)
    }),
    runRow(`${id}-hidden`, { taskId: hiddenWork, teamId: hidden.id, status: 'failed', failureSummary: 'Hidden' }),
    runRow(`${id}-secret`, { taskId: secretWork, teamId: open.id, status: 'failed', failureSummary: 'Secret' }),
    runRow(`${id}-firewatch`, {
      loopId: 'firewatch',
      teamId: open.id,
      status: 'completed',
      inputJson: { alert: { title: 'Disk full' } },
      outputJson: { fix: 'started' },
      completedAt: at(4)
    }),
    runRow(`${id}-firewatch-hidden`, {
      loopId: 'firewatch',
      teamId: hidden.id,
      status: 'completed',
      inputJson: { alert: { title: 'Hidden alert' } },
      outputJson: {}
    })
  ])
  yield* db
    .insert(runs)
    .values(runRow(`${failed}-review`, { loopId: 'review', teamId: open.id, parentRunId: failed, status: 'completed' }))
  yield* db
    .insert(stepAttempts)
    .values([
      attemptRow(failed, 'implement', { status: 'failed', failureSummary: 'The agent gave up' }),
      ...Array.from({ length: 7 }, (_, index) =>
        attemptRow(`${id}-firewatch`, `look-${index}`, { status: 'failed', failureSummary: 'It gave up' })
      ),
      attemptRow(`${failed}-review`, 'review')
    ])
  yield* db
    .update(visions)
    .set({ pmRunId: pm, description: `${'Deliver calmly. '.repeat(800)}The end.` })
    .where(eq(visions.id, vision.id))

  for (const [name, teamId] of [
    ['open', open.id],
    ['hidden', hidden.id]
  ] as const) {
    const repoBindingId = `${id}-repo-${name}`
    const releaseId = `${id}-release-${name}`

    yield* db.insert(repoBindings).values({
      id: repoBindingId,
      workspaceId,
      teamId,
      provider: 'gitlab',
      host: 'gitlab.example.com',
      owner: 'acme',
      name,
      defaultTargetBranch: 'main'
    })
    yield* db.insert(releases).values({
      id: releaseId,
      workspaceId,
      teamId,
      repoBindingId,
      tag: `v1.0.0-${name}`,
      version: '1.0.0',
      prerelease: false,
      source: 'forge',
      publishedAt: at(5)
    })
  }

  for (const [taskId, missionId] of [
    [work, mission.id],
    [secretWork, secret.id]
  ] as const)
    yield* db.insert(taskReleases).values({
      id: createId(),
      workspaceId,
      taskId,
      missionId,
      visionId: vision.id,
      releaseId: `${id}-release-open`,
      releaseTag: 'v1.0.0-open',
      releasedAt: at(5),
      createdAt: at(5)
    })

  yield* db.delete(notifications).where(eq(notifications.workspaceId, workspaceId))
  yield* db.insert(notifications).values(
    (
      [
        [dana, work, 'Open work'],
        [dana, hiddenWork, 'Hidden work'],
        [olga, secretWork, 'Secret work']
      ] as const
    ).map(([recipientUserId, subjectId, taskTitle]) => ({
      id: createId(),
      recipientUserId,
      workspaceId,
      kind: 'assigned' as const,
      subjectKind: 'task' as const,
      subjectId,
      cause: createId(),
      payloadJson: { taskTitle }
    }))
  )

  return { work, pm: yield* agentOf(pm), other: yield* agentOf(other) }
})

const seeded = Effect.runSync(Effect.cached(inApp(seed)))

const call = (agent: Agent, query: Record<string, string>, method = 'GET') =>
  Effect.gen(function* () {
    const handled = yield* app
    const url = new URL(`/v1/step-attempts/${agent.attemptId}/vision-record`, apiUrl)

    url.search = new URLSearchParams(query).toString()

    const response = yield* Effect.promise(() =>
      handled.handle(
        new Request(url, {
          method,
          headers: { 'content-type': 'application/json', 'x-kitman-step-credential': agent.credential },
          ...(method === 'GET' ? undefined : { body: '{}' })
        })
      )
    )

    return { status: response.status, text: yield* Effect.promise(() => response.text()) }
  })

type Page<Item> = { readonly total: number; readonly items: readonly Item[]; readonly next?: string }

const readAs = <Item = JsonObject>(agent: Agent, read: VisionRecordKind, query: Record<string, string> = {}) =>
  Effect.gen(function* () {
    const { status, text } = yield* call(agent, { read, ...query })

    expect(text).not.toMatch(/"error"/u)
    expect(status).toBe(200)

    // SAFETY: the shape the route's response schema declares.
    return decodeJsonStringSync(text) as Page<Item>
  })

const read = <Item = JsonObject>(kind: VisionRecordKind, query: Record<string, string> = {}) =>
  Effect.flatMap(seeded, ({ pm }) => readAs<Item>(pm, kind, query))

afterAll(() => runtime.dispose())

contract("What the agent of a Vision's PM reads", () => {
  beforeAll(() => Effect.runPromise(Effect.all([app, seeded], { discard: true })))

  it.live(
    "is the Vision's Runs and Builds with their failures and what they and the Runs below them spent",
    () =>
      Effect.gen(function* () {
        const found = yield* read('runs')

        expect(found.items).toEqual([
          expect.objectContaining({
            id: `${id}-failed`,
            loop: 'build',
            outcome: 'failed',
            failure: 'The checks failed',
            failedSteps: [{ step: 'implement', failure: 'The agent gave up' }],
            mission: { id: expect.any(String), name: 'Stable API' },
            task: { key: expect.any(String), title: 'Open work' },
            spend: { tokens: { input: '200', output: '20', cached: '2' }, unreportedAttempts: 0 }
          }),
          expect.objectContaining({ id: `${id}-passed`, outcome: 'succeeded' })
        ])
        expect(found.total).toBe(2)
        expect((yield* read('runs', { outcome: 'succeeded' })).items.map(run => run.id)).toEqual([`${id}-passed`])
        expect((yield* read('runs', { since: at(3).toISOString() })).items.map(run => run.id)).toEqual([`${id}-failed`])
      }),
    60_000
  )

  it.live('is the open Bug Tasks, Tasks in no Mission, Firewatch Runs and Releases of the Workspace', () =>
    Effect.gen(function* () {
      // Its Mission is private to others, and the reader learns only that it has one.
      expect((yield* read('bug_tasks')).items).toEqual([
        expect.objectContaining({ title: 'Open bug', mission: { hidden: true } })
      ])
      expect((yield* read('unplanned_tasks')).items.map(task => task.title)).toEqual(['Loose work'])
      expect((yield* read('firewatch_runs')).items).toEqual([
        expect.objectContaining({ id: `${id}-firewatch`, alert: 'Disk full', fix: 'started' })
      ])

      const { items } = yield* read('releases')

      expect(items).toEqual([
        expect.objectContaining({ tag: 'v1.0.0-open', repository: 'acme/open', visionTasks: [expect.any(String)] })
      ])
    })
  )

  it.live('counts the failed Steps a listed Run leaves out, which reading it by its id gives', () =>
    Effect.gen(function* () {
      const [listed] = (yield* read<VisionRecordRun>('firewatch_runs')).items
      const [whole] = (yield* read<VisionRecordRun>('firewatch_runs', { id: `${id}-firewatch` })).items

      expect(listed?.failedSteps).toHaveLength(5)
      expect(listed?.moreFailedSteps).toBe(2)
      expect(whole?.failedSteps).toHaveLength(7)
      expect(whole).not.toHaveProperty('moreFailedSteps')
    })
  )

  it.live("is the Delivery Owner's own open Inbox items", () =>
    Effect.gen(function* () {
      const { work } = yield* seeded

      expect((yield* read('inbox')).items.map(item => item.subject)).toEqual([{ kind: 'task', id: work }])
    })
  )

  it.live('is the whole of a long description, in parts', () =>
    Effect.gen(function* () {
      const { items } = yield* read<string>('description')

      expect(items.length).toBeGreaterThan(1)
      expect(items.join('')).toBe(`${'Deliver calmly. '.repeat(800)}The end.`)
    })
  )

  it.live('says why a measure has no value yet', () =>
    Effect.gen(function* () {
      expect((yield* read('measures')).items).toEqual([
        expect.objectContaining({ name: 'Build finish rate', values: [], noValue: 'no_change' })
      ])
    })
  )

  it.live('holds nothing of a private Team or Mission its Delivery Owner is not in', () =>
    Effect.gen(function* () {
      const { pm } = yield* seeded

      for (const kind of VisionRecordKinds) {
        const { status, text } = yield* call(pm, { read: kind })

        expect([kind, status]).toEqual([kind, 200])
        expect(text).not.toMatch(/hidden (?:work|bug|loose|alert)|"Hidden"(?!:true)|secret|-hidden/iu)
      }
    })
  )

  it.live("is refused to another Run's agent, and to a credential that is not the attempt's", () =>
    Effect.gen(function* () {
      const { pm, other } = yield* seeded
      const refused = yield* call(other, { read: 'runs' })

      expect(refused.status).toBeGreaterThanOrEqual(400)
      expect(refused.text).toContain('not_the_pm')
      expect((yield* call({ ...pm, credential: other.credential }, { read: 'runs' })).status).toBe(403)
    })
  )

  it.live('takes no write, and refuses a kind it does not know and a cursor it did not give', () =>
    Effect.gen(function* () {
      const { pm } = yield* seeded
      const before = yield* read('bug_tasks')

      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'])
        expect([method, (yield* call(pm, { read: 'bug_tasks' }, method)).status]).toEqual([method, 404])

      expect(yield* read('bug_tasks')).toEqual(before)
      expect((yield* call(pm, { read: 'secrets' })).status).toBeGreaterThanOrEqual(400)

      for (const kind of ['runs', 'teams'])
        expect((yield* call(pm, { read: kind, cursor: 'elsewhere' })).text).toContain('invalid_cursor')
    })
  )

  it.live(
    'reads thousands of Runs a page at a time, each once',
    () =>
      Effect.gen(function* () {
        const { work } = yield* seeded
        const many = 2_500

        yield* inApp(
          Effect.flatMap(KitmanDb, db =>
            Effect.forEach([0, 1, 2, 3, 4], part =>
              db.insert(runs).values(
                Array.from({ length: many / 5 }, (_, index) =>
                  runRow(`${id}-many-${part}-${index}`, {
                    taskId: work,
                    status: 'failed',
                    failureSummary: 'The checks failed again. '.repeat(100),
                    createdAt: at(10),
                    completedAt: at(11)
                  })
                )
              )
            )
          )
        )

        const seen: unknown[] = []
        let cursor: string | undefined

        do {
          const page: Page<JsonObject> = yield* read('runs', {
            limit: '100',
            ...(cursor === undefined ? undefined : { cursor })
          })

          expect(page.total).toBe(many + 2)
          expect(encodeJsonStringSync(page).length).toBeLessThan(50_000)
          seen.push(...page.items.map(run => run.id))
          cursor = page.next
        } while (cursor !== undefined)

        expect(seen).toHaveLength(many + 2)
        expect(new Set(seen).size).toBe(many + 2)

        const [whole] = (yield* read<{ readonly failure: string }>('runs', { id: `${id}-many-0-0` })).items

        expect(whole?.failure.length).toBeGreaterThan(500)
      }),
    120_000
  )
})
