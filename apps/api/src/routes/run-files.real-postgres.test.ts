import * as BunServices from '@effect/platform-bun/BunServices'
import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb } from '@kitman/application'
import { createId } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  auditEvents,
  members,
  organizations,
  runFiles,
  runners,
  runs,
  storageDisposals,
  teams
} from '@kitman/db'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { RunnerHeaders, RunnerRpcProtocolVersion } from '@kitman/live/rpc/runner'
import { createAgentAuthBearerToken } from '@kitman/mcp/agent-auth'
import { and, eq } from 'drizzle-orm'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { tmpdir } from 'node:os'
import { createApp } from '../app'
import { BetterAuthService } from '../auth/auth'
import { AppConfig, AppConfigLive } from '../infra/config'
import { AppLayer } from '../layer'
import { ForgeContentAccess } from '../services/forge-content-access.service'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `run-files-${createId()}`

const apiUrl = 'http://localhost:3000'

const storageHost = 'storage.kitman.test'

const runtime = ManagedRuntime.make(
  Layer.mergeAll(AppLayer, AppConfigLive, BunServices.layer).pipe(
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          POSTGRES_URL: testPostgresUrl ?? 'postgres://unused',
          BETTER_AUTH_SECRET: testBetterAuthSecret,
          BETTER_AUTH_URL: apiUrl,
          KITMAN_CREDENTIAL_ENCRYPTION_KEY: `${id}-credential-key`,
          KITMAN_ASSET_LOCAL_DIR: `${tmpdir()}/${id}-assets`,
          KITMAN_ASSET_S3_ENDPOINT: `https://${storageHost}`,
          KITMAN_ASSET_S3_BUCKET: 'kitman',
          KITMAN_ASSET_S3_ACCESS_KEY_ID: 'access-key',
          KITMAN_ASSET_S3_SECRET_ACCESS_KEY: 'secret-key'
        })
      )
    )
  )
)

type Services = ManagedRuntime.ManagedRuntime.Services<typeof runtime>

const inApp = <A, E>(effect: Effect.Effect<A, E, Services>) => Effect.promise(() => runtime.runPromise(effect))

const appWith = (contentReadable: boolean) =>
  Effect.runSync(
    Effect.cached(
      inApp(
        Effect.gen(function* () {
          const { auth } = yield* BetterAuthService
          const context = yield* Effect.context<never>()

          const refusing = Context.add(
            context,
            ForgeContentAccess,
            ForgeContentAccess.of({ readable: () => Effect.succeed(false) })
          )

          return yield* createApp({ context: contentReadable ? context : refusing, config: yield* AppConfig, auth })
        })
      )
    )
  )

const app = appWith(true)

const appWithoutContentAccess = appWith(false)

type Api = typeof app

/** Every object key seeded here; no response names one outside a presigned URL, whose path is the key. */
const objectKeys: string[] = []

const call = (
  api: Api,
  path: string,
  init: {
    readonly headers: { readonly [name: string]: string }
    readonly body?: JsonValue
    readonly method?: 'DELETE'
  }
) =>
  Effect.gen(function* () {
    const handled = yield* api

    const response = yield* Effect.promise(() =>
      handled.handle(
        new Request(new URL(path, apiUrl), {
          method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
          headers: { 'content-type': 'application/json', ...init.headers },
          ...(init.body === undefined ? undefined : { body: encodeJsonStringSync(init.body) })
        })
      )
    )

    const text = yield* Effect.promise(() => response.text())

    const outsideUrls = text.replace(/"url":"[^"]*"/gu, '"url":""')

    for (const key of objectKeys) expect(outsideUrls).not.toContain(key)

    return { status: response.status, text }
  })

const json = <A>(text: string): A =>
  // SAFETY: each caller names the shape its route's response schema declares.
  JSON.parse(text) as A

const signUp = (name: string) =>
  inApp(
    Effect.gen(function* () {
      const { auth } = yield* BetterAuthService

      const signedUp = yield* Effect.promise(() =>
        auth.api.signUpEmail({
          body: { email: `${name}-${createId()}@example.test`, password: 'correct-horse-battery', name },
          returnHeaders: true
        })
      )

      const cookie = signedUp.headers
        .getSetCookie()
        .map(value => value.split(';')[0])
        .join('; ')

      return { userId: signedUp.response.user.id, name: signedUp.response.user.name, cookie }
    })
  )

const exportJwk = (key: CryptoKey) =>
  Effect.map(
    Effect.promise(() => crypto.subtle.exportKey('jwk', key)),
    ({ kty = '', crv = '', x = '', d }): JsonObject => ({ kty, crv, x, ...(d === undefined ? undefined : { d }) })
  )

/** A host and an autonomous agent identity, as the Agent Auth plugin stores them, with its signing key. */
const registerAgent = (userId: string) =>
  Effect.gen(function* () {
    // SAFETY: Ed25519 generateKey always returns a key pair.
    const pair = (yield* Effect.promise(() =>
      crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])
    )) as CryptoKeyPair

    const keys = { privateKeyJwk: yield* exportJwk(pair.privateKey), publicKeyJwk: yield* exportJwk(pair.publicKey) }
    const hostId = createId()
    const agentId = createId()
    const now = toDate(wallClockMillis())
    const publicKey = encodeJsonStringSync(keys.publicKeyJwk)

    yield* inApp(
      Effect.gen(function* () {
        const db = yield* KitmanDb

        yield* db.insert(agentHosts).values({
          id: hostId,
          name: 'host',
          userId,
          publicKey,
          status: 'active',
          activatedAt: now,
          createdAt: now,
          updatedAt: now
        })
        yield* db.insert(agents).values({
          id: agentId,
          name: 'agent',
          userId,
          hostId,
          status: 'active',
          mode: 'autonomous',
          publicKey,
          metadata: '{}',
          activatedAt: now,
          createdAt: now,
          updatedAt: now
        })
      })
    )

    return { agentId, hostId, ...keys }
  })

type Credential = Effect.Success<ReturnType<typeof registerAgent>>

const bearer = (credential: Credential) =>
  createAgentAuthBearerToken({ credential, audience: apiUrl, capabilities: ['kitman_api'] }).pipe(
    Effect.provide(BunServices.layer),
    Effect.map(token => ({
      authorization: `Bearer ${token}`,
      [RunnerHeaders.protocolVersion]: String(RunnerRpcProtocolVersion)
    }))
  )

type FileSeed = {
  readonly name: string
  readonly status: 'available' | 'removed' | 'refused'
  readonly purpose?: 'evidence' | 'checkpoint'
  readonly reason?: string
}

/**
 * A Workspace with its owner, a Team, the Runner whose identity its Loops call with, and one Run keeping
 * `kept`, `removed` and `refused` files and a checkpoint session.
 */
const seedWorkspace = (label: string) =>
  Effect.gen(function* () {
    const workspaceId = `${id}-${label}`
    const teamId = `${workspaceId}-team`
    const runId = `${workspaceId}-run`
    const now = toDate(wallClockMillis())
    const owner = yield* signUp(`owner-${label}-${createId().slice(-8)}`)
    const identity = yield* registerAgent(owner.userId)

    const seeds: readonly FileSeed[] = [
      { name: 'kept', status: 'available' },
      { name: 'removed', status: 'removed' },
      { name: 'refused', status: 'refused', reason: 'too_large' },
      { name: 'session', status: 'available', purpose: 'checkpoint' }
    ]

    const files = new Map(seeds.map(seed => [seed.name, createId()]))

    yield* inApp(
      Effect.gen(function* () {
        const db = yield* KitmanDb

        yield* db
          .insert(organizations)
          .values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
        yield* db
          .insert(members)
          .values({ id: createId(), organizationId: workspaceId, userId: owner.userId, role: 'owner', createdAt: now })
        yield* db.insert(teams).values({
          id: teamId,
          organizationId: workspaceId,
          name: teamId,
          createdAt: now,
          updatedAt: now
        })
        yield* db.insert(runners).values({
          id: `${workspaceId}-runner`,
          workspaceId,
          agentIdentityId: identity.agentId,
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
            resourceLimits: { ioConcurrency: 1, computeConcurrency: 1, maxRunSeconds: 3_600 }
          },
          lastHeartbeatAt: now,
          credentialProvisionedAt: now,
          createdAt: now,
          updatedAt: now
        })
        yield* db.insert(runs).values({
          id: runId,
          workspaceId,
          teamId,
          loopId: 'run-files',
          // SAFETY: the routes read neither the Run's trigger nor its state.
          triggerJson: { event: 'manual.requested', eventId: `${runId}-event`, occurredAt: now.toISOString() } as never,
          // SAFETY: as above.
          stateJson: { stepStates: [], resultMetadata: {} } as never,
          resourceVersion: 1,
          claimable: false
        })

        for (const seed of seeds) {
          const objectKey = `workspaces/${workspaceId}/runs/${runId}/files/${files.get(seed.name)}`
          objectKeys.push(objectKey)

          yield* db.insert(runFiles).values({
            id: files.get(seed.name) ?? '',
            workspaceId,
            teamId,
            runId,
            step: 'screenshots',
            madeBy: 'program',
            purpose: seed.purpose ?? 'evidence',
            name: `${seed.name}.png`,
            contentType: 'image/png',
            kind: 'image',
            byteSize: 11,
            sha256: 'a'.repeat(64),
            status: seed.status,
            ...(seed.reason === undefined ? undefined : { reason: seed.reason }),
            ...(seed.status === 'removed' ? { removedBy: owner.userId, removedAt: now } : undefined),
            objectKey,
            slotExpiresAt: now
          })
        }
      })
    )

    return { workspaceId, runId, owner, identity, files }
  })

const fileId = (workspace: Effect.Success<ReturnType<typeof seedWorkspace>>, name: string) =>
  workspace.files.get(name) ?? ''

const seeded = Effect.runSync(Effect.cached(Effect.all([seedWorkspace('a'), seedWorkspace('b')])))

type FileList = {
  readonly files?: readonly { readonly name: string; readonly status: string; readonly reason?: string }[]
  readonly count?: number
}

type Urls = { readonly urls: readonly { readonly id: string; readonly url: string; readonly expiresAt: string }[] }

contract('Run Files read through the API', () => {
  beforeAll(() => Effect.runPromise(Effect.asVoid(seeded)))
  afterAll(() => runtime.dispose())

  it.live(
    "lists A's Run's files to A's member, and answers B's member with the unknown Run's 404",
    () =>
      Effect.gen(function* () {
        const [a, b] = yield* seeded
        const asA = { origin: apiUrl, cookie: a.owner.cookie }
        const asB = { origin: apiUrl, cookie: b.owner.cookie }

        const listed = yield* call(app, `/v1/runs/${a.runId}/files`, { headers: asA })

        expect(listed.status).toBe(200)
        expect(
          json<FileList>(listed.text).files?.map(({ name, status, reason }) => ({ name, status, reason }))
        ).toEqual([
          { name: 'kept.png', status: 'available', reason: undefined },
          { name: 'removed.png', status: 'removed', reason: undefined },
          { name: 'refused.png', status: 'refused', reason: 'too_large' }
        ])

        const unknown = yield* call(app, `/v1/runs/${id}-nobody/files`, { headers: asB })

        expect(unknown.status).toBe(404)

        const refusals = [
          yield* call(app, `/v1/runs/${a.runId}/files`, { headers: asB }),
          yield* call(app, `/v1/runs/${a.runId}/files/urls`, {
            headers: asB,
            body: { ids: [fileId(a, 'kept')], use: 'view' }
          }),
          yield* call(app, `/v1/runs/${b.runId}/files/urls`, {
            headers: asB,
            body: { ids: [fileId(a, 'kept')], use: 'view' }
          })
        ]

        expect(refusals).toEqual(refusals.map(() => unknown))
        expect(unknown.text).not.toContain(a.workspaceId)
      }),
    60_000
  )

  it.live(
    'presigns an attachment GET on the public storage host, and audits the call with the actor and every id',
    () =>
      Effect.gen(function* () {
        const [a] = yield* seeded

        const issued = yield* call(app, `/v1/runs/${a.runId}/files/urls`, {
          headers: { origin: apiUrl, cookie: a.owner.cookie },
          body: { ids: [fileId(a, 'kept')], use: 'download' }
        })

        expect(issued.status).toBe(200)

        const [presigned] = json<Urls>(issued.text).urls
        const url = new URL(presigned?.url ?? '')

        expect(presigned?.id).toBe(fileId(a, 'kept'))
        expect(url.host).toBe(storageHost)
        expect(url.searchParams.get('response-content-disposition')).toContain('attachment')

        const audited = yield* inApp(
          Effect.flatMap(KitmanDb, db =>
            db
              .select({
                actorType: auditEvents.actorType,
                entityId: auditEvents.entityId,
                metadata: auditEvents.metadataJson
              })
              .from(auditEvents)
              .where(and(eq(auditEvents.workspaceId, a.workspaceId), eq(auditEvents.action, 'run_file_urls_issued')))
          )
        )

        expect(audited).toEqual([
          {
            actorType: 'human',
            entityId: a.runId,
            metadata: { fileIds: [fileId(a, 'kept')], use: 'download' }
          }
        ])
      }),
    60_000
  )

  it.live(
    "answers a checkpoint session's, a removed file's or a refused file's id with the unknown id's 404",
    () =>
      Effect.gen(function* () {
        const [a] = yield* seeded
        const asA = { origin: apiUrl, cookie: a.owner.cookie }

        const urls = (ids: readonly string[]) =>
          call(app, `/v1/runs/${a.runId}/files/urls`, { headers: asA, body: { ids, use: 'view' } })

        expect((yield* urls([fileId(a, 'kept')])).status).toBe(200)

        const unknown = yield* urls([`${id}-nothing`])

        expect(unknown.status).toBe(404)
        expect([
          yield* urls([fileId(a, 'session')]),
          yield* urls([fileId(a, 'removed')]),
          yield* urls([fileId(a, 'kept'), fileId(a, 'refused')])
        ]).toEqual([unknown, unknown, unknown])
      }),
    60_000
  )

  it.live(
    "gives A's member without access to the Run's repositories only the count, and 404 from urls",
    () =>
      Effect.gen(function* () {
        const [a] = yield* seeded
        const asA = { origin: apiUrl, cookie: a.owner.cookie }

        const listed = yield* call(appWithoutContentAccess, `/v1/runs/${a.runId}/files`, { headers: asA })

        expect(listed.status).toBe(200)
        expect(json<FileList>(listed.text)).toEqual({ count: 3 })

        const issued = yield* call(appWithoutContentAccess, `/v1/runs/${a.runId}/files/urls`, {
          headers: asA,
          body: { ids: [fileId(a, 'kept')], use: 'view' }
        })

        expect(issued.status).toBe(404)
      }),
    60_000
  )

  it.live(
    "issues URLs to a Loop calling with A's Agent Auth, and 404s it on B's Run",
    () =>
      Effect.gen(function* () {
        const [a, b] = yield* seeded
        // A token is good for one request.
        const asLoop = bearer(a.identity)

        const issued = yield* call(app, `/v1/runs/${a.runId}/files/urls`, {
          headers: yield* asLoop,
          body: { ids: [fileId(a, 'kept')], use: 'view' }
        })

        expect(issued.status).toBe(200)
        expect(json<Urls>(issued.text).urls.map(url => url.id)).toEqual([fileId(a, 'kept')])

        const elsewhere = yield* call(app, `/v1/runs/${b.runId}/files/urls`, {
          headers: yield* asLoop,
          body: { ids: [fileId(b, 'kept')], use: 'view' }
        })

        expect(elsewhere.status).toBe(404)
        expect(elsewhere.text).toBe((yield* call(app, `/v1/runs/${id}-nobody/files`, { headers: yield* asLoop })).text)
      }),
    60_000
  )

  it.live(
    "removes a file for a member who can see it, noting who and when and queueing its object; 404s B's member and a member without access to the Run's repositories",
    () =>
      Effect.gen(function* () {
        const [, b] = yield* seeded
        // Its own Workspace, so the files the other cases read stay kept.
        const c = yield* seedWorkspace('c')
        const asC = { origin: apiUrl, cookie: c.owner.cookie }
        const kept = `/v1/runs/${c.runId}/files/${fileId(c, 'kept')}`

        const remove = (api: Api, path: string, headers: { readonly origin: string; readonly cookie: string }) =>
          call(api, path, { method: 'DELETE', headers, body: { note: 'Shows an API token' } })

        const unknown = yield* remove(app, `/v1/runs/${c.runId}/files/${id}-nothing`, asC)

        expect(unknown.status).toBe(404)
        expect([
          yield* remove(app, kept, { origin: apiUrl, cookie: b.owner.cookie }),
          yield* remove(appWithoutContentAccess, kept, asC)
        ]).toEqual([unknown, unknown])

        const removed = yield* remove(app, kept, asC)

        expect(removed.status).toBe(200)
        expect(json<JsonObject>(removed.text)).toMatchObject({
          id: fileId(c, 'kept'),
          status: 'removing',
          removedBy: c.owner.name,
          removedAt: expect.any(String),
          reason: 'Shows an API token'
        })

        const recorded = yield* inApp(
          Effect.flatMap(KitmanDb, db =>
            Effect.all({
              file: db
                .select({ removedBy: runFiles.removedBy, removedAt: runFiles.removedAt, objectKey: runFiles.objectKey })
                .from(runFiles)
                .where(eq(runFiles.id, fileId(c, 'kept'))),
              audited: db
                .select({ entityId: auditEvents.entityId, metadata: auditEvents.metadataJson })
                .from(auditEvents)
                .where(and(eq(auditEvents.workspaceId, c.workspaceId), eq(auditEvents.action, 'run_file_removed')))
            })
          )
        )

        expect(recorded.file).toEqual([
          { removedBy: c.owner.userId, removedAt: expect.any(Date), objectKey: expect.any(String) }
        ])
        expect(recorded.audited).toEqual([{ entityId: c.runId, metadata: { fileId: fileId(c, 'kept') } }])

        const queued = yield* inApp(
          Effect.flatMap(KitmanDb, db =>
            db
              .select({ workspaceId: storageDisposals.workspaceId })
              .from(storageDisposals)
              .where(eq(storageDisposals.objectKey, recorded.file[0]?.objectKey ?? ''))
          )
        )

        expect(queued).toEqual([{ workspaceId: c.workspaceId }])
        expect((yield* remove(app, kept, asC)).status).toBe(404)
      }),
    60_000
  )

  it.live(
    "reads a text file to a member and a Loop and audits it; refuses a file that is not text, and 404s B's member and a member without access to the Run's repositories",
    () =>
      Effect.gen(function* () {
        const [, b] = yield* seeded
        const d = yield* seedWorkspace('d')
        const asD = { origin: apiUrl, cookie: d.owner.cookie }
        const logId = createId()
        const objectKey = `workspaces/${d.workspaceId}/runs/${d.runId}/files/${logId}`
        objectKeys.push(objectKey)

        // Empty, so the read needs no object store.
        yield* inApp(
          Effect.flatMap(KitmanDb, db =>
            db.insert(runFiles).values({
              id: logId,
              workspaceId: d.workspaceId,
              teamId: `${d.workspaceId}-team`,
              runId: d.runId,
              step: 'verify',
              madeBy: 'program',
              purpose: 'evidence',
              name: 'head-test.log',
              contentType: 'text/x-log',
              kind: 'text',
              byteSize: 0,
              sha256: 'a'.repeat(64),
              status: 'available',
              objectKey,
              slotExpiresAt: toDate(wallClockMillis())
            })
          )
        )

        const log = `/v1/runs/${d.runId}/files/${logId}/text`
        const read = yield* call(app, `${log}?offset=0&length=4096`, { headers: asD })

        expect(read.status).toBe(200)
        expect(json<JsonObject>(read.text)).toMatchObject({
          file: { id: logId, name: 'head-test.log', byteSize: 0 },
          offset: 0,
          end: 0,
          text: ''
        })
        expect((yield* call(app, log, { headers: yield* bearer(d.identity) })).status).toBe(200)

        const audited = yield* inApp(
          Effect.flatMap(KitmanDb, db =>
            db
              .select({ actorType: auditEvents.actorType, metadata: auditEvents.metadataJson })
              .from(auditEvents)
              .where(and(eq(auditEvents.workspaceId, d.workspaceId), eq(auditEvents.action, 'run_file_read')))
          )
        )

        expect(audited).toHaveLength(2)
        expect(audited).toContainEqual({ actorType: 'human', metadata: { fileId: logId, offset: 0, end: 0 } })

        const image = yield* call(app, `/v1/runs/${d.runId}/files/${fileId(d, 'kept')}/text`, { headers: asD })

        expect(image.status).toBe(400)
        expect(image.text).toContain('run_file_not_text')

        const unknown = yield* call(app, `/v1/runs/${d.runId}/files/${id}-nothing/text`, { headers: asD })

        expect(unknown.status).toBe(404)
        expect([
          yield* call(app, log, { headers: { origin: apiUrl, cookie: b.owner.cookie } }),
          yield* call(appWithoutContentAccess, log, { headers: asD })
        ]).toEqual([unknown, unknown])
        expect((yield* call(app, `${log}?length=0`, { headers: asD })).status).toBe(400)
      }),
    60_000
  )

  it.live(
    'audits a search across Runs as a read, and refuses an invalid pattern',
    () =>
      Effect.gen(function* () {
        const e = yield* seedWorkspace('e')
        const asE = { origin: apiUrl, cookie: e.owner.cookie }
        const logId = createId()
        const objectKey = `workspaces/${e.workspaceId}/runs/${e.runId}/files/${logId}`
        objectKeys.push(objectKey)

        // Empty, so the search needs no object store.
        yield* inApp(
          Effect.flatMap(KitmanDb, db =>
            db.insert(runFiles).values({
              id: logId,
              workspaceId: e.workspaceId,
              teamId: `${e.workspaceId}-team`,
              runId: e.runId,
              step: 'verify',
              madeBy: 'check',
              purpose: 'evidence',
              name: 'test.log',
              contentType: 'text/x-log',
              kind: 'text',
              byteSize: 0,
              sha256: 'a'.repeat(64),
              status: 'available',
              objectKey,
              slotExpiresAt: toDate(wallClockMillis())
            })
          )
        )

        const search = `/v1/workspaces/${e.workspaceId}/run-files/search`
        const found = yield* call(app, `${search}?q=FAIL`, { headers: asE })

        expect(found.status).toBe(200)
        expect(json<JsonObject>(found.text)).toMatchObject({ matches: [], filesScanned: 1, hasMore: false })

        const audited = yield* inApp(
          Effect.flatMap(KitmanDb, db =>
            db
              .select({ entityType: auditEvents.entityType, metadata: auditEvents.metadataJson })
              .from(auditEvents)
              .where(and(eq(auditEvents.workspaceId, e.workspaceId), eq(auditEvents.action, 'run_file_read')))
          )
        )

        expect(audited).toEqual([
          { entityType: 'workspace', metadata: { search: true, fileIds: [], runIds: [], filesScanned: 1 } }
        ])

        const invalid = yield* call(app, `${search}?q=${encodeURIComponent('[unclosed')}&mode=regex`, { headers: asE })

        expect(invalid.status).toBe(400)
      }),
    60_000
  )
})
