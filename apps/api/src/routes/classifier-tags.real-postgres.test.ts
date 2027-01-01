import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb } from '@kitman/application'
import { Classifier, ClassifierCorrectionResult, TaskClassifierTagsResponse, createId } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import { currentDate, wallClockMillis } from '@kitman/core/time'
import {
  kitBundles,
  kits,
  kitVersions,
  members,
  organizations,
  runClassifications,
  runs,
  teamMembers,
  teams,
  users
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { seedTask, seedTeam } from '@kitman/db/test-tasks'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import * as Schema from 'effect/Schema'
import { Elysia } from 'elysia'
import { type ActorContext } from '../auth/actor-context'
import { errorStatus } from '../error-status'
import { ForbiddenError, NotFoundError } from '../http-error'
import { Db, DbLive } from '../infra/db'
import { ForgeContentAccess } from '../services/forge-content-access.service'
import { TeamService } from '../services/team-context.service'
import { WorkspaceAccessService } from '../services/workspace-access.service'
import { ClassifierRoutes } from './classifiers'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const prefix = `ctag-${wallClockMillis().toString(36)}-${createId().slice(0, 6)}`

const workspaceA = `${prefix}-ws`

const teamOpen = `${prefix}-open`

const teamPrivate = `${prefix}-priv`

const ownerUser = `${prefix}-owner`

const outsiderUser = `${prefix}-outsider`

const dbLayer = DbLive.pipe(
  Layer.provide(kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') }))
)

const kitmanDbLayer = Layer.effect(
  KitmanDb,
  Effect.map(Db, db => db)
).pipe(Layer.provideMerge(dbLayer))

const accessLayer = Layer.succeed(
  WorkspaceAccessService,
  // SAFETY: test double for ClassifierRoutes.
  {
    requireWorkspaceMember: (actor: ActorContext, workspaceId: string) => {
      if (workspaceId !== workspaceA) return Effect.fail(new ForbiddenError('Workspace access denied'))
      const userId = actor.actorType === 'human' ? actor.userId : ''

      if (userId !== ownerUser && userId !== outsiderUser)
        return Effect.fail(new ForbiddenError('Workspace access denied'))

      const role = userId === ownerUser ? ('owner' as const) : ('member' as const)

      return Effect.succeed({
        workspaceRole: role,
        hiddenTeamIds: role === 'owner' ? new Set<string>() : new Set<string>([teamPrivate])
      })
    }
  } as never
)

const teamLayer = Layer.succeed(
  TeamService,
  // SAFETY: test double for ClassifierRoutes.
  {
    get: (teamId: string, workspaceId: string) => {
      if (workspaceId !== workspaceA) return Effect.fail(new NotFoundError('Team not found'))

      if (teamId === teamOpen || teamId === teamPrivate) return Effect.succeed({ id: teamId, workspaceId })

      return Effect.fail(new NotFoundError('Team not found'))
    }
  } as never
)

type RouteServices = KitmanDb | TeamService | WorkspaceAccessService | ForgeContentAccess

const makeAppLayer = (forgeReadable: boolean) =>
  Layer.mergeAll(
    kitmanDbLayer,
    accessLayer,
    teamLayer,
    Layer.succeed(ForgeContentAccess, {
      readable: () => Effect.succeed(forgeReadable)
    })
  )

const actorOf = (userId: string): ActorContext => ({ actorType: 'human', actorId: userId, userId })

const makeApp = (actor: ActorContext, runtime: ManagedRuntime.ManagedRuntime<RouteServices, unknown>) =>
  new Elysia()
    .onError(({ error, set }) => {
      set.status = errorStatus(error)

      return {
        error: {
          message: error instanceof Error ? error.message : 'Request failed'
        }
      }
    })
    .derive(() => ({
      actor,
      run: <A, E>(effect: Effect.Effect<A, E, RouteServices>) => runtime.runPromise(effect)
    }))
    .use(ClassifierRoutes)

const decodeClassifier = Schema.decodeUnknownEffect(Classifier)

const decodeCorrection = Schema.decodeUnknownEffect(ClassifierCorrectionResult)

const decodeTags = Schema.decodeUnknownEffect(TaskClassifierTagsResponse)

const fetchJson = (app: ReturnType<typeof makeApp>, request: Request) =>
  Effect.promise(() => app.handle(request)).pipe(
    Effect.flatMap(response =>
      Effect.promise(() => response.json()).pipe(Effect.map(body => ({ status: response.status, body })))
    )
  )

contract('classifier tags & corrections API real-postgres contract (KIT-830)', () => {
  const runtimeWithForge = ManagedRuntime.make(makeAppLayer(true))
  const runtimeWithoutForge = ManagedRuntime.make(makeAppLayer(false))

  const openTaskId = createId()
  const privateTaskId = createId()

  beforeAll(() =>
    Effect.runPromise(
      Effect.gen(function* () {
        const now = yield* currentDate

        yield* Effect.promise(() =>
          runtimeWithForge.runPromise(
            KitmanDb.use(db =>
              Effect.gen(function* () {
                yield* db
                  .insert(organizations)
                  .values({ id: workspaceA, name: workspaceA, slug: workspaceA, createdAt: now })
                yield* db.insert(users).values([
                  {
                    id: ownerUser,
                    name: 'Ada',
                    email: `${ownerUser}@example.test`,
                    emailVerified: true,
                    createdAt: now,
                    updatedAt: now
                  },
                  {
                    id: outsiderUser,
                    name: 'Bo',
                    email: `${outsiderUser}@example.test`,
                    emailVerified: true,
                    createdAt: now,
                    updatedAt: now
                  }
                ])
                yield* db.insert(members).values([
                  { id: createId(), organizationId: workspaceA, userId: ownerUser, role: 'owner', createdAt: now },
                  { id: createId(), organizationId: workspaceA, userId: outsiderUser, role: 'member', createdAt: now }
                ])
                yield* seedTeam(db, { workspaceId: workspaceA, teamId: teamOpen, key: 'OPN', name: 'Open Team' })
                yield* seedTeam(db, { workspaceId: workspaceA, teamId: teamPrivate, key: 'PRV', name: 'Private Team' })
                yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, teamPrivate))
                yield* db
                  .insert(teamMembers)
                  .values({ id: createId(), teamId: teamPrivate, userId: ownerUser, createdAt: now })

                yield* seedTask(db, {
                  id: openTaskId,
                  workspaceId: workspaceA,
                  teamId: teamOpen,
                  number: 1,
                  key: 'OPN',
                  title: 'Open Task'
                })
                yield* seedTask(db, {
                  id: privateTaskId,
                  workspaceId: workspaceA,
                  teamId: teamPrivate,
                  number: 1,
                  key: 'PRV',
                  title: 'Private Task'
                })
              })
            )
          )
        )
      })
    )
  )

  afterAll(() =>
    Effect.runPromise(
      Effect.all([
        Effect.promise(() => runtimeWithForge.dispose()),
        Effect.promise(() => runtimeWithoutForge.dispose())
      ])
    )
  )

  it.live(
    'enforces private Team 404, validates corrections, round-trips by key, and redacts excerpt fields without ForgeContentAccess',
    () =>
      Effect.gen(function* () {
        const ownerApp = makeApp(actorOf(ownerUser), runtimeWithForge)
        const outsiderApp = makeApp(actorOf(outsiderUser), runtimeWithoutForge)

        // Create Workspace Classifier `area`.
        const createdRes = yield* fetchJson(
          ownerApp,
          new Request(`http://test/workspaces/${workspaceA}/classifiers`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeUnknownJsonStringSync({
              name: 'area',
              description: 'Engineering area',
              cardinality: 'one',
              tags: [
                { name: 'frontend', description: 'Web UI' },
                { name: 'design', description: 'Design' }
              ],
              stages: [{ kind: 'human' }, { kind: 'model', mode: 'live', inputs: ['task.title', 'work.diff.excerpt'] }]
            })
          })
        )

        expect(createdRes.status).toBe(200)
        const created = yield* decodeClassifier(createdRes.body)

        // Private Team Task is 404 for outsider on both GET and POST.
        const privGet = yield* fetchJson(
          outsiderApp,
          new Request(`http://test/workspaces/${workspaceA}/tasks/PRV-1/tags`)
        )

        expect(privGet.status).toBe(404)

        const privPost = yield* fetchJson(
          outsiderApp,
          new Request(`http://test/workspaces/${workspaceA}/tasks/PRV-1/tags`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeUnknownJsonStringSync({ classifier: 'area', tags: ['design'] })
          })
        )

        expect(privPost.status).toBe(404)

        // Seed an excerpt-included model result on openTaskId.
        const now = yield* currentDate
        const runId = `${prefix}-run-1`
        const kitVersionId = `${prefix}-kv-1`

        yield* Effect.promise(() =>
          runtimeWithForge.runPromise(
            KitmanDb.use(db =>
              Effect.gen(function* () {
                const kitId = `${prefix}-kit`
                const digest = digestSha256(kitId, 'hex')

                yield* db.insert(kitBundles).values({ digest, bundle: Buffer.from('fixture-bundle') })
                yield* db.insert(kits).values({ id: kitId, workspaceId: workspaceA, layer: 'workspace', name: kitId })
                yield* db.insert(kitVersions).values({
                  id: kitVersionId,
                  kitId,
                  number: 1,
                  bundleDigest: digest,
                  declarationsJson: { loops: [], agents: {} },
                  protocolVersion: 1,
                  clean: true,
                  deployedByActorType: 'human',
                  deployedByActorId: ownerUser,
                  deployedAt: now,
                  status: 'current'
                })
                yield* db.insert(runs).values({
                  id: runId,
                  workspaceId: workspaceA,
                  teamId: teamOpen,
                  taskId: openTaskId,
                  loopId: `${prefix}-loop`,
                  kitVersionId,
                  kitBundleDigest: digest,
                  headRevision: 'dddddddddddddddddddddddddddddddddddddddd',
                  resourceVersion: 1,
                  claimable: false,
                  resumeRequested: false,
                  attempt: 1,
                  subscriptionsBlocked: false,
                  status: 'running',
                  inputJson: {},
                  stateJson: { stepStates: [], resultMetadata: {} },
                  triggerJson: {
                    event: 'manual',
                    eventId: runId,
                    occurredAt: now.toISOString(),
                    metadata: { requestedByUserId: ownerUser }
                  },
                  createdAt: now,
                  updatedAt: now
                })
                yield* db.insert(runClassifications).values({
                  id: createId(),
                  workspaceId: workspaceA,
                  runId,
                  classifierId: created.id,
                  classifierName: 'area',
                  classifierRevision: 1,
                  inputHash: 'hash-1',
                  headSha: 'dddddddddddddddddddddddddddddddddddddddd',
                  excerpt: 'included',
                  mode: 'live',
                  status: 'unknown',
                  unknownReason: 'unsure',
                  reason: 'Contains excerpt secret snippet',
                  tentativeTagsJson: ['frontend'],
                  model: 'claude/haiku',
                  at: now,
                  createdAt: now,
                  updatedAt: now
                })
              })
            )
          )
        )

        // Without ForgeContentAccess, excerpt-derived fields are redacted.
        const redactedRes = yield* fetchJson(
          outsiderApp,
          new Request(`http://test/workspaces/${workspaceA}/tasks/OPN-1/tags`)
        )

        expect(redactedRes.status).toBe(200)
        const redactedBody = yield* decodeTags(redactedRes.body)

        expect(redactedBody.items[0]?.model?.redacted).toBe(true)
        expect(redactedBody.items[0]?.model?.reason).toBeUndefined()
        expect(redactedBody.items[0]?.model?.tentativeTags).toBeUndefined()
        expect(encodeUnknownJsonStringSync(redactedBody)).not.toContain('Contains excerpt secret snippet')

        // Invalid correction (outside set / 2 tags for one) refused with 400.
        const badTagRes = yield* fetchJson(
          ownerApp,
          new Request(`http://test/workspaces/${workspaceA}/tasks/OPN-1/tags`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeUnknownJsonStringSync({ classifier: 'area', tags: ['nope'] })
          })
        )

        expect(badTagRes.status).toBe(400)

        const twoTagRes = yield* fetchJson(
          ownerApp,
          new Request(`http://test/workspaces/${workspaceA}/tasks/OPN-1/tags`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeUnknownJsonStringSync({ classifier: 'area', tags: ['frontend', 'design'] })
          })
        )

        expect(twoTagRes.status).toBe(400)

        // Valid correction round-trips by key.
        const setRes = yield* fetchJson(
          ownerApp,
          new Request(`http://test/workspaces/${workspaceA}/tasks/OPN-1/tags`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeUnknownJsonStringSync({ classifier: 'area', tags: ['design'] })
          })
        )

        expect(setRes.status).toBe(200)
        const setBody = yield* decodeCorrection(setRes.body)

        expect(setBody.taskId).toBe(openTaskId)
        expect(setBody.tags).toEqual(['design'])

        const afterRes = yield* fetchJson(
          ownerApp,
          new Request(`http://test/workspaces/${workspaceA}/tasks/${openTaskId}/tags`)
        )

        expect(afterRes.status).toBe(200)
        const afterBody = yield* decodeTags(afterRes.body)

        expect(afterBody.items[0]?.stage).toBe('human')
        expect(afterBody.items[0]?.tags).toEqual(['design'])
        expect(afterBody.items[0]?.model?.reason).toBe('Contains excerpt secret snippet')
        expect(privateTaskId).not.toBe('')
      })
  )
})
