import { beforeAll, describe, expect, it } from '@effect/vitest'
import * as BunServices from '@effect/platform-bun/BunServices'
import {
  disposeStorage,
  KitmanDb,
  makeLocalObjectStorage,
  workspaceDataRules,
  workspaceFencedColumns
} from '@kitman/application'
import { newTestKey } from '@kitman/application/secret-keyring-fixture'
import { canonicalSha256, createId } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  auditEvents,
  lifecycleCases,
  lifecycleHolds,
  lifecycleTombstones,
  lifecycleTransitions,
  members,
  organizations,
  runners,
  runs,
  sessions,
  stepAttempts,
  storageDisposals,
  transcriptEntries,
  users,
  workspaceStorage
} from '@kitman/db'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { KitmanEffectClient } from '@kitman-sh/sdk/effect'
import { and, eq, sql } from 'drizzle-orm'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Path from 'effect/Path'
import { tmpdir } from 'node:os'
import { createApp } from './app'
import { AppConfig, AppConfigLive } from './infra/config'
import { AppLayer } from './layer'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `workspace-deletion-${process.pid}-${wallClockMillis()}-${createId()}`

const doomed = `${id}-doomed`

const kept = `${id}-kept`

const ada = `${id}-ada`

const bob = `${id}-bob`

const assetDir = `${tmpdir()}/${id}-assets`

const runtime = ManagedRuntime.make(
  Layer.merge(AppLayer, AppConfigLive).pipe(
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          POSTGRES_URL: testPostgresUrl ?? 'postgres://unused',
          BETTER_AUTH_SECRET: testBetterAuthSecret,
          BETTER_AUTH_URL: 'http://localhost:3000',
          KITMAN_CREDENTIAL_ENCRYPTION_KEY: `${id}-credential-key`,
          KITMAN_ASSET_LOCAL_DIR: assetDir,
          KITMAN_SECRET_KEYRING: newTestKey
        })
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

const app = Effect.gen(function* () {
  const context = yield* Effect.context<never>()

  // SAFETY: the stub covers the auth calls the routes under test make.
  return yield* createApp({ context, config: yield* AppConfig, auth: auth as never })
})

const started = Effect.runSync(Effect.cached(Effect.promise(() => runtime.runPromise(app))))

const handle = (request: Request) => Effect.runPromise(started).then(api => api.handle(request))

const as = (userId: string) =>
  new KitmanEffectClient({
    baseUrl: 'http://kitman.test',
    headers: { authorization: `Bearer ${userId}` },
    fetch: Object.assign((input: RequestInfo | URL, init?: RequestInit) => handle(new Request(input, init)), {
      preconnect: () => {}
    })
  })

const deleteWorkspace = (userId: string, workspaceId: string, confirmation: string) =>
  Effect.gen(function* () {
    const response = yield* Effect.promise(() =>
      handle(
        new Request(`http://kitman.test/v1/workspaces/${workspaceId}`, {
          method: 'DELETE',
          headers: { authorization: `Bearer ${userId}`, 'content-type': 'application/json' },
          body: encodeJsonStringSync({ confirmation })
        })
      )
    )

    const body: unknown = yield* Effect.promise(() => response.json())

    return { status: response.status, body }
  })

const inDb = <A, E>(work: (db: KitmanDb['Service']) => Effect.Effect<A, E>) => inApp(Effect.flatMap(KitmanDb, work))

const now = toDate(wallClockMillis())

/** A Workspace Ada owns, and Bob administers, with a Team, a Task and its asset, a secret, a Run and a Runner. */
const seed = (workspaceId: string, name: string) =>
  Effect.gen(function* () {
    yield* inDb(db =>
      Effect.gen(function* () {
        yield* db.insert(organizations).values({ id: workspaceId, name, slug: workspaceId, createdAt: now })
        yield* db.insert(members).values([
          { id: `${workspaceId}-ada`, organizationId: workspaceId, userId: ada, role: 'owner', createdAt: now },
          { id: `${workspaceId}-bob`, organizationId: workspaceId, userId: bob, role: 'admin', createdAt: now }
        ])
      })
    )

    const team = yield* as(ada).createTeam(workspaceId, { name: 'Platform', key: 'PLA' })
    const task = yield* as(ada).createTeamTask(workspaceId, { teamId: team.id, title: 'Ship deletion' })
    yield* as(ada).createTaskThreadEntry(task.id, { kind: 'note', content: 'On it' })

    const { asset, upload } = yield* as(ada).createTaskAssetUpload(task.id, {
      filename: 'notes.txt',
      contentType: 'text/plain',
      byteSize: 5,
      checksumSha256: digestSha256('hello', 'hex')
    })

    yield* Effect.promise(() =>
      handle(
        new Request(upload.url, {
          method: 'PUT',
          headers: { ...upload.headers, authorization: `Bearer ${ada}` },
          body: 'hello'
        })
      )
    )
    yield* as(ada).completeTaskAssetUpload(asset.id)
    yield* as(ada).setSecret(workspaceId, 'DEPLOY_TOKEN', { value: 'shh' })

    yield* inDb(db =>
      Effect.gen(function* () {
        const runId = `${workspaceId}-run`
        const attemptId = `${workspaceId}-attempt`
        const hostId = `${workspaceId}-host`

        yield* db.insert(runs).values({
          id: runId,
          workspaceId,
          teamId: team.id,
          taskId: task.id,
          loopId: 'build',
          resourceVersion: 1,
          status: 'running',
          claimable: false,
          triggerJson: {
            event: 'manual.requested',
            eventId: `${runId}-event`,
            occurredAt: now.toISOString(),
            metadata: {}
          },
          stateJson: { stepStates: [], resultMetadata: {} },
          createdAt: now,
          updatedAt: now
        })
        yield* db.insert(runs).values({
          id: `${runId}-child`,
          workspaceId,
          teamId: team.id,
          taskId: task.id,
          parentRunId: runId,
          loopId: 'review',
          resourceVersion: 1,
          status: 'running',
          claimable: false,
          triggerJson: {
            event: 'manual.requested',
            eventId: `${runId}-child-event`,
            occurredAt: now.toISOString(),
            metadata: {}
          },
          stateJson: { stepStates: [], resultMetadata: {} },
          createdAt: now,
          updatedAt: now
        })
        yield* db.insert(stepAttempts).values({
          id: attemptId,
          workspaceId,
          teamId: team.id,
          taskId: task.id,
          runId,
          stepKey: 'write',
          sequence: 0,
          required: false,
          outputRejections: 0,
          reviewEvidenceJson: [],
          attempt: 1,
          status: 'running',
          inputManifestJson: { manifestVersion: 1, assembledAt: now.toISOString(), entries: [] },
          executionJson: { agent: { id: 'writer' }, metadata: {} },
          deferredName: 'write-1',
          checkout: 'none',
          createdAt: now,
          updatedAt: now
        })
        yield* db.insert(transcriptEntries).values({
          stepAttemptId: attemptId,
          sequence: 1,
          runId,
          workspaceId,
          eventJson: { kind: 'message', role: 'assistant', text: 'working' },
          createdAt: now
        })
        yield* db
          .insert(agentHosts)
          .values({ id: hostId, userId: ada, status: 'active', createdAt: now, updatedAt: now })
        yield* db.insert(agents).values({
          id: `${workspaceId}-agent`,
          name: 'runner',
          hostId,
          status: 'active',
          mode: 'autonomous',
          publicKey: '{}',
          createdAt: now,
          updatedAt: now
        })
        yield* db.insert(runners).values({
          id: `${workspaceId}-runner`,
          workspaceId,
          agentIdentityId: `${workspaceId}-agent`,
          credentialHostId: hostId,
          scopeKind: 'workspace',
          teamAccessMode: 'all',
          name: 'laptop',
          status: 'active',
          capabilitiesJson: {
            harnesses: ['claude'],
            configWriters: [],
            sandboxBackends: [],
            deliveryTools: [],
            bun: { available: true },
            secretProviderTypes: []
          },
          createdAt: now,
          updatedAt: now
        })
        yield* db.insert(auditEvents).values({
          id: createId(),
          workspaceId,
          actorType: 'human',
          actorId: ada,
          action: 'task_created',
          entityType: 'task',
          entityId: task.id,
          createdAt: now
        })

        // A Team's earlier erasure record, kept when its Team goes.
        yield* db.insert(lifecycleCases).values({
          id: `${workspaceId}-team-case`,
          subjectKind: 'team',
          subjectId: team.id,
          workspaceId,
          teamId: team.id,
          requestedDisposition: 'retain',
          policyDigest: canonicalSha256({ policy: 'retain' }),
          reasonClass: 'review',
          state: 'requested',
          ownerActorType: 'human',
          ownerActorId: ada,
          requestIdempotencyKey: `${workspaceId}-team-case`,
          requestDigest: canonicalSha256({ workspaceId, team: team.id }),
          createdAt: now,
          updatedAt: now
        })
        yield* db.insert(sessions).values({
          id: `${workspaceId}-session`,
          token: `${workspaceId}-session`,
          userId: ada,
          activeOrganizationId: workspaceId,
          expiresAt: toDate(now.getTime() + 3_600_000),
          createdAt: now,
          updatedAt: now
        })
      })
    )
  })

/** How many rows each table holds for the Workspace, by its `workspace_id` or `organization_id`. */
const rowsOf = (workspaceId: string) =>
  inDb(db =>
    Effect.gen(function* () {
      const columns = yield* db.execute<{ table_name: string; column_name: string }>(
        sql`select table_name, column_name from information_schema.columns where table_schema = 'public' and column_name in ('workspace_id', 'organization_id') order by table_name`
      )

      const counts: Record<string, number> = {}

      for (const { table_name, column_name } of columns.rows) {
        const counted = yield* db.execute<{ rows: number }>(
          sql`select count(*)::int as rows from ${sql.identifier(table_name)} where ${sql.identifier(column_name)} = ${workspaceId}`
        )

        const rows = counted.rows[0]?.rows ?? 0

        if (rows > 0) counts[table_name] = rows
      }

      const [workspace] = yield* db
        .select({ id: organizations.id })
        .from(organizations)
        .where(eq(organizations.id, workspaceId))

      if (workspace !== undefined) counts.organizations = 1

      return counts
    })
  )

contract('Deleting a Workspace on real PostgreSQL', () => {
  beforeAll(() => Effect.runPromise(Effect.asVoid(started)))

  it.live(
    'erases every row of the Workspace but its audit and lifecycle record, and leaves other Workspaces alone',
    () =>
      Effect.gen(function* () {
        yield* inDb(db =>
          db.insert(users).values([
            { id: ada, name: 'Ada', email: `${ada}@example.test` },
            { id: bob, name: 'Bob', email: `${bob}@example.test` }
          ])
        )
        yield* seed(doomed, 'Doomed')
        yield* seed(kept, 'Kept')

        const keptBefore = yield* rowsOf(kept)
        const doomedBefore = yield* rowsOf(doomed)

        expect(Object.keys(doomedBefore).length).toBeGreaterThan(15)

        expect((yield* deleteWorkspace(bob, doomed, 'Doomed')).status).toBe(403)
        expect((yield* deleteWorkspace(ada, doomed, 'doomed')).status).toBe(400)
        expect(yield* rowsOf(doomed)).toEqual(doomedBefore)

        const deleted = yield* deleteWorkspace(ada, doomed, 'Doomed')

        expect(deleted).toEqual({ status: 200, body: { deleted: true, lifecycleCaseId: expect.any(String) } })

        const left = yield* rowsOf(doomed)

        expect(Object.keys(left).filter(table => !(table in workspaceDataRules.retained))).toEqual([])
        expect(Object.keys(left).sort()).toEqual([
          'audit_events',
          'lifecycle_cases',
          'lifecycle_tombstones',
          'storage_disposals'
        ])
        expect(yield* rowsOf(kept)).toEqual(keptBefore)

        const record = yield* inDb(db =>
          Effect.gen(function* () {
            const cases = yield* db
              .select({
                subjectKind: lifecycleCases.subjectKind,
                state: lifecycleCases.state,
                teamId: lifecycleCases.teamId
              })
              .from(lifecycleCases)
              .where(eq(lifecycleCases.workspaceId, doomed))
              .orderBy(lifecycleCases.subjectKind)

            const tombstones = yield* db
              .select({ subjectKind: lifecycleTombstones.subjectKind, subjectId: lifecycleTombstones.subjectId })
              .from(lifecycleTombstones)
              .where(eq(lifecycleTombstones.workspaceId, doomed))

            const audited = yield* db
              .select({ action: auditEvents.action })
              .from(auditEvents)
              .where(and(eq(auditEvents.workspaceId, doomed), eq(auditEvents.action, 'lifecycle_erased')))

            const queued = yield* db
              .select({ objectKey: storageDisposals.objectKey })
              .from(storageDisposals)
              .where(eq(storageDisposals.workspaceId, doomed))

            const identity = yield* db
              .select({ status: agents.status })
              .from(agents)
              .where(eq(agents.id, `${doomed}-agent`))

            const host = yield* db
              .select({ status: agentHosts.status })
              .from(agentHosts)
              .where(eq(agentHosts.id, `${doomed}-host`))

            const session = yield* db
              .select({ active: sessions.activeOrganizationId })
              .from(sessions)
              .where(eq(sessions.id, `${doomed}-session`))

            return { cases, tombstones, audited, queued, identity, host, session }
          })
        )

        expect(record.cases).toEqual([
          { subjectKind: 'team', state: 'requested', teamId: null },
          { subjectKind: 'workspace', state: 'erased', teamId: null }
        ])
        expect(record.tombstones).toEqual([{ subjectKind: 'workspace', subjectId: doomed }])
        expect(record.audited).toEqual([{ action: 'lifecycle_erased' }])
        expect(record.queued.map(entry => entry.objectKey)).toEqual(
          expect.arrayContaining([`workspaces/${doomed}/`, `step-checkpoints/${doomed}/`])
        )
        expect(record.identity).toEqual([{ status: 'revoked' }])
        expect(record.host).toEqual([{ status: 'revoked' }])
        expect(record.session).toEqual([{ active: null }])

        expect((yield* deleteWorkspace(ada, doomed, 'Doomed')).status).toBe(404)

        const [{ caseId } = { caseId: '' }] = yield* inDb(db =>
          db
            .select({ caseId: lifecycleCases.id })
            .from(lifecycleCases)
            .where(and(eq(lifecycleCases.workspaceId, doomed), eq(lifecycleCases.subjectKind, 'workspace')))
        )

        expect(
          yield* inDb(db =>
            db
              .select({
                fromState: lifecycleTransitions.fromState,
                toState: lifecycleTransitions.toState,
                before: lifecycleTransitions.resourceVersionBefore,
                after: lifecycleTransitions.resourceVersionAfter
              })
              .from(lifecycleTransitions)
              .where(eq(lifecycleTransitions.caseId, caseId))
          )
        ).toEqual([{ fromState: null, toState: 'erased', before: 0, after: 1 }])

        const residue = inDb(db =>
          Effect.gen(function* () {
            const [deletion] = yield* db
              .select({
                residueUnknown: lifecycleCases.residueUnknown,
                resourceVersion: lifecycleCases.resourceVersion
              })
              .from(lifecycleCases)
              .where(eq(lifecycleCases.id, caseId))

            const [tombstone] = yield* db
              .select({ residue: lifecycleTombstones.residueDisposition })
              .from(lifecycleTombstones)
              .where(eq(lifecycleTombstones.caseId, caseId))

            return { ...deletion, ...tombstone }
          })
        )

        expect(yield* residue).toEqual({ residueUnknown: true, resourceVersion: 1, residue: 'unknown' })

        yield* inApp(
          Effect.gen(function* () {
            const objects = makeLocalObjectStorage(yield* FileSystem.FileSystem, yield* Path.Path, {
              baseUrl: 'http://localhost:3000',
              rootDir: assetDir,
              maxBytes: 1024
            })

            yield* KitmanDb.use(db =>
              disposeStorage(db, objects, { now: toDate(now.getTime() + 60_000), workspaceId: doomed })
            )
          }).pipe(Effect.provide(BunServices.layer))
        )

        expect(yield* residue).toEqual({ residueUnknown: false, resourceVersion: 1, residue: 'deleted' })
        expect(Object.keys(yield* rowsOf(doomed)).sort()).toEqual([
          'audit_events',
          'lifecycle_cases',
          'lifecycle_tombstones'
        ])

        // A write that comes after the deletion, such as an upload completing, finds the Workspace gone.
        const lateWrite = (workspaceId: string) =>
          Effect.exit(
            inDb(db => db.insert(workspaceStorage).values({ workspaceId, updatedAt: now }).onConflictDoNothing())
          )

        expect(Exit.isFailure(yield* lateWrite(doomed))).toBe(true)
        expect(Exit.isSuccess(yield* lateWrite(kept))).toBe(true)
        expect((yield* rowsOf(doomed)).workspace_storage).toBeUndefined()

        const fenced = yield* inDb(db =>
          db.execute<{ table_name: string }>(
            sql`select c.relname as table_name from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_proc p on p.oid = t.tgfoid where p.proname = 'kitman_fence_erased_workspace' and t.tgparentid = 0 order by c.relname`
          )
        )

        expect(fenced.rows.map(row => row.table_name)).toEqual(workspaceFencedColumns.map(fence => fence.table))

        yield* inDb(db =>
          db.insert(lifecycleHolds).values({
            id: `${kept}-hold`,
            caseId: `${kept}-team-case`,
            scopeKind: 'workspace',
            scopeRef: kept,
            categoriesJson: ['tasks'],
            authorityRef: 'counsel',
            reasonClass: 'litigation',
            openedAt: now,
            reviewAt: toDate(now.getTime() + 86_400_000),
            policyDigest: canonicalSha256({ policy: 'hold' }),
            actorType: 'human',
            actorId: ada,
            requestDigest: canonicalSha256({ hold: kept })
          })
        )

        expect((yield* deleteWorkspace(ada, kept, 'Kept')).status).toBe(409)
        expect(yield* rowsOf(kept)).toEqual(keptBefore)

        yield* inDb(db =>
          db
            .update(lifecycleHolds)
            .set({ status: 'released', releasedAt: now })
            .where(eq(lifecycleHolds.id, `${kept}-hold`))
        )

        // A hold opened while the deletion runs: the deletion waits for the hold's case and then sees it.
        const [, racing] = yield* Effect.all(
          [
            inDb(db =>
              db.transaction(tx =>
                Effect.gen(function* () {
                  yield* tx
                    .select({ id: lifecycleCases.id })
                    .from(lifecycleCases)
                    .where(eq(lifecycleCases.id, `${kept}-team-case`))
                    .for('update')
                  yield* tx.insert(lifecycleHolds).values({
                    id: `${kept}-racing-hold`,
                    caseId: `${kept}-team-case`,
                    scopeKind: 'workspace',
                    scopeRef: kept,
                    categoriesJson: ['tasks'],
                    authorityRef: 'counsel',
                    reasonClass: 'litigation',
                    openedAt: now,
                    reviewAt: toDate(now.getTime() + 86_400_000),
                    policyDigest: canonicalSha256({ policy: 'hold' }),
                    actorType: 'human',
                    actorId: ada,
                    requestDigest: canonicalSha256({ hold: kept, racing: true })
                  })
                  yield* Effect.sleep('500 millis')
                })
              )
            ),
            Effect.andThen(Effect.sleep('150 millis'), deleteWorkspace(ada, kept, 'Kept'))
          ],
          { concurrency: 'unbounded' }
        )

        expect(racing.status).toBe(409)
        expect(yield* rowsOf(kept)).toEqual({ ...keptBefore, workspace_storage: 1 })

        yield* inDb(db =>
          db
            .update(lifecycleHolds)
            .set({ status: 'released', releasedAt: now })
            .where(eq(lifecycleHolds.id, `${kept}-racing-hold`))
        )

        expect((yield* deleteWorkspace(ada, kept, 'Kept')).status).toBe(200)
        expect(Object.keys(yield* rowsOf(kept)).filter(table => !(table in workspaceDataRules.retained))).toEqual([])

        yield* Effect.promise(() => runtime.dispose())
      })
  )
})
