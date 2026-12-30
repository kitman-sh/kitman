import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import {
  createId,
  getProcessTelemetry,
  LiveEventTypes,
  type PairingRedeem,
  type PairingTarget,
  registerProcessTelemetry,
  Telemetry
} from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { decodeJsonStringSync, encodeJsonStringSync } from '@kitman/core/json'
import { currentDate, toDate, wallClockMillis } from '@kitman/core/time'
import {
  agents as betterAuthAgents,
  auditEvents,
  teams,
  members,
  notifications,
  organizations,
  pairingCodes,
  runners
} from '@kitman/db'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { and, eq } from 'drizzle-orm'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { tmpdir } from 'node:os'
import { createApp } from './app'
import type { ActorContext } from './auth/actor-context'
import { BetterAuthService } from './auth/auth'
import { HttpError, InternalError } from './http-error'
import { AppConfig, AppConfigLive } from './infra/config'
import { Db } from './infra/db'
import { AppLayer } from './layer'
import { LiveEventService } from './services/live-event.service'
import { PairingService, PairingServiceLive } from './services/pairing.service'
import { RunnerService } from './services/runner.service'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `pairing-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const runtime = ManagedRuntime.make(
  Layer.merge(AppLayer, AppConfigLive).pipe(
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          POSTGRES_URL: testPostgresUrl ?? 'postgres://unused',
          BETTER_AUTH_SECRET: testBetterAuthSecret,
          BETTER_AUTH_URL: 'https://api.kitman.test',
          KITMAN_CREDENTIAL_ENCRYPTION_KEY: `${id}-credential-key`,
          KITMAN_ASSET_LOCAL_DIR: `${tmpdir()}/${id}-assets`
        })
      )
    )
  )
)

type Services = ManagedRuntime.ManagedRuntime.Services<typeof runtime>

const inApp = <A, E>(effect: Effect.Effect<A, E, Services>) => Effect.promise(() => runtime.runPromise(effect))

class RecordingTelemetry extends Telemetry {
  readonly logged: { readonly event: string; readonly fields: Parameters<Telemetry['log']>[1] }[] = []

  override log(...line: Parameters<Telemetry['log']>) {
    this.logged.push({ event: line[0], fields: line[1] })
    super.log(...line)
  }
}

const telemetry = new RecordingTelemetry({ serviceName: 'kitman-api' })

// createApp registers its Telemetry as the process's; other files in this worker read the process's own.
const processTelemetry = getProcessTelemetry('kitman-api')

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
    inApp(
      Effect.gen(function* () {
        const context = yield* Effect.context<never>()

        // SAFETY: the stub covers the auth calls the routes under test make.
        return yield* createApp({ context, config: yield* AppConfig, auth: auth as never, telemetry })
      })
    )
  )
)

const call = (path: string, init: RequestInit & { readonly as?: string } = {}) =>
  Effect.gen(function* () {
    const app = yield* started
    const headers = new Headers(init.headers)

    if (init.as !== undefined) headers.set('authorization', `Bearer ${init.as}`)

    const response = yield* Effect.promise(() =>
      app.handle(new Request(`http://localhost/v1${path}`, { ...init, headers }))
    )

    return { status: response.status, body: yield* Effect.promise(() => response.json()) }
  })

const redeemOverHttp = (code: string) =>
  call('/pairing-codes/redeem', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': `${id}-machine` },
    body: encodeJsonStringSync({ code })
  })

const person = (label: string, role?: 'member' | 'admin') =>
  inApp(
    Effect.gen(function* () {
      const { auth } = yield* BetterAuthService
      const context = yield* Effect.promise(() => auth.$context)

      const user = yield* Effect.promise(() =>
        context.internalAdapter.createUser(
          { email: `${label}-${id}@example.com`, name: label, emailVerified: true },
          { method: 'oauth' }
        )
      )

      if (role !== undefined)
        yield* (yield* Db).insert(members).values({
          id: createId(),
          organizationId: workspaceId,
          userId: user.id,
          role,
          createdAt: toDate(wallClockMillis())
        })

      return { actorType: 'human', actorId: user.id, userId: user.id } satisfies ActorContext
    })
  )

const mint = (actor: ActorContext, target?: PairingTarget) =>
  inApp(Effect.flatMap(PairingService, service => service.mint(actor, workspaceId, target)))

const redeem = (input: PairingRedeem) => inApp(Effect.flatMap(PairingService, service => service.redeem(input)))

const reportOverHttp = (body: { readonly code: string; readonly step: string; readonly problem?: typeof noKvm }) =>
  call('/pairing-codes/report', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': `${id}-${createId()}` },
    body: encodeJsonStringSync(body)
  })

const statusOf = (actor: { readonly userId: string }, pairingId: string) =>
  Effect.map(call(`/workspaces/${workspaceId}/pairing-codes/${pairingId}`, { as: actor.userId }), ({ body }) => body)

const noKvm = {
  code: 'no_kvm',
  message: 'This user may not open /dev/kvm',
  fix: 'sudo usermod -aG kvm ada'
}

const refusal = (code: string) =>
  inApp(
    Effect.flatMap(PairingService, service => service.redeem({ code })).pipe(
      Effect.flip,
      Effect.map(error => (error instanceof HttpError ? [error.status, error.code] : [0, error.message]))
    )
  )

const asText = (rows: readonly object[]) =>
  encodeJsonStringSync(
    rows.map(row =>
      Object.fromEntries(
        Object.entries(row).map(([key, value]) => [key, value instanceof Date ? value.toISOString() : value])
      )
    )
  )

const inWorkspace = <Row>(read: (db: Db['Service']) => Effect.Effect<Row>) => inApp(Effect.flatMap(Db, read))

const publicKey = Effect.gen(function* () {
  // SAFETY: Ed25519 generateKey always returns a key pair.
  const pair = (yield* Effect.promise(() =>
    crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])
  )) as CryptoKeyPair

  const { kty = '', crv = '', x = '' } = yield* Effect.promise(() => crypto.subtle.exportKey('jwk', pair.publicKey))

  return { kty, crv, x }
})

const agentStatus = (agentId: string) =>
  inApp(
    Effect.flatMap(Db, db =>
      db.select({ status: betterAuthAgents.status }).from(betterAuthAgents).where(eq(betterAuthAgents.id, agentId))
    )
  ).pipe(Effect.map(([agent]) => agent?.status))

/** Runner `runnerId` and the identity its credential resolves to. */
const credentialOf = (runnerId: string) =>
  inApp(
    Effect.flatMap(Db, db =>
      db
        .select({
          name: runners.name,
          labels: runners.labels,
          scopeKind: runners.scopeKind,
          role: runners.role,
          agentIdentityId: runners.agentIdentityId,
          credentialHostId: runners.credentialHostId,
          agentStatus: betterAuthAgents.status,
          publicKey: betterAuthAgents.publicKey
        })
        .from(runners)
        .innerJoin(betterAuthAgents, eq(betterAuthAgents.id, runners.agentIdentityId))
        .where(eq(runners.id, runnerId))
    )
  ).pipe(
    Effect.flatMap(([row]) =>
      row === undefined
        ? Effect.die(`no Runner ${runnerId}`)
        : Effect.succeed({ ...row, publicKey: decodeJsonStringSync(row.publicKey ?? 'null') })
    )
  )

contract('Pairing Codes', () => {
  beforeAll(() => Effect.runPromise(Effect.asVoid(started)))
  afterAll(() => {
    registerProcessTelemetry(processTelemetry)
  })

  it.live(
    'a member mints a code that redeems once for a working CLI login as them, keeping the code out of logs, audit and notifications',
    () =>
      Effect.gen(function* () {
        yield* inWorkspace(db =>
          db
            .insert(organizations)
            .values({ id: workspaceId, name: 'Pairing', slug: workspaceId, createdAt: toDate(wallClockMillis()) })
            .pipe(Effect.orDie)
        )
        const ada = yield* person('ada', 'member')
        const bea = yield* person('bea', 'member')
        const now = yield* currentDate

        const minted = yield* call(`/workspaces/${workspaceId}/pairing-codes`, { method: 'POST', as: ada.userId })

        expect(minted.status).toBe(200)
        const { id: pairingId, code, command, expiresAt } = minted.body

        expect(command).toBe(`curl -fsSL https://api.kitman.test/v1/pairing/install.sh | sh -s -- ${code}`)
        expect(Date.parse(expiresAt) - now.getTime()).toBeGreaterThan(9 * 60 * 1000)
        expect(Date.parse(expiresAt) - now.getTime()).toBeLessThanOrEqual(11 * 60 * 1000)

        const status = (as: string) => call(`/workspaces/${workspaceId}/pairing-codes/${pairingId}`, { as })

        expect(yield* status(ada.userId)).toEqual({ status: 200, body: { state: 'waiting' } })
        expect((yield* status(bea.userId)).status).toBe(404)

        const stored = () =>
          inWorkspace(db =>
            db.select().from(pairingCodes).where(eq(pairingCodes.id, pairingId)).pipe(Effect.orDie)
          ).pipe(Effect.map(rows => rows[0]))

        expect((yield* stored())?.codeHash).toBe(digestSha256(code, 'base64url'))
        expect(Object.values((yield* stored()) ?? {})).not.toContain(code)

        const credentials = yield* redeemOverHttp(code)

        expect(credentials.status).toBe(200)
        expect(credentials.body).toMatchObject({ workspaceId, userId: ada.userId, expiresIn: expect.any(Number) })
        expect(credentials.body.refreshToken).toEqual(expect.any(String))

        const signedIn = yield* inApp(
          Effect.flatMap(BetterAuthService, ({ auth }) =>
            Effect.promise(() =>
              auth.api.oauth2UserInfo({
                headers: new Headers({ authorization: `Bearer ${credentials.body.accessToken}` })
              })
            )
          )
        )

        expect(signedIn).toMatchObject({ sub: ada.userId })
        expect((yield* stored())?.redeemedAt).toBeInstanceOf(Date)
        expect(yield* status(ada.userId)).toEqual({
          status: 200,
          body: { state: 'redeemed', redeemedAt: (yield* stored())?.redeemedAt?.toISOString() }
        })
        expect(yield* redeemOverHttp(code)).toMatchObject({
          status: 410,
          body: { error: { code: 'pairing_code_redeemed' } }
        })

        const audited = yield* inWorkspace(db =>
          db.select().from(auditEvents).where(eq(auditEvents.workspaceId, workspaceId)).pipe(Effect.orDie)
        )

        expect(audited.map(event => [event.action, event.actorId, event.entityId, event.metadataJson])).toEqual(
          expect.arrayContaining([
            ['pairing_code_issued', ada.userId, pairingId, {}],
            ['machine_paired', ada.userId, pairingId, {}]
          ])
        )
        expect(asText(audited)).not.toContain(code)

        const notified = yield* inWorkspace(db =>
          db.select().from(notifications).where(eq(notifications.workspaceId, workspaceId)).pipe(Effect.orDie)
        )

        expect(asText(notified)).not.toContain(code)
        expect(telemetry.logged.map(line => line.event)).toContain('http.request.completed')
        expect(asText([...telemetry.logged, ...telemetry.snapshot().spans])).not.toContain(code)
      }),
    30_000
  )

  it.live('refuses an expired and an unknown code, and a mint by someone outside the Workspace', () =>
    Effect.gen(function* () {
      const grace = yield* person('grace', 'member')
      const outsider = yield* person('outsider')
      const minted = yield* mint(grace)

      yield* inWorkspace(db =>
        db
          .update(pairingCodes)
          .set({ expiresAt: toDate(wallClockMillis() - 1000) })
          .where(eq(pairingCodes.codeHash, digestSha256(minted.code, 'base64url')))
          .pipe(Effect.orDie)
      )

      expect(yield* refusal(minted.code)).toEqual([410, 'pairing_code_expired'])
      expect(yield* refusal('kp_never-minted')).toEqual([404, 'pairing_code_unknown'])
      expect(
        yield* inApp(Effect.flatMap(PairingService, service => service.status(grace, workspaceId, minted.id)))
      ).toEqual({ state: 'expired' })

      const forbidden = yield* inApp(
        Effect.flatMap(PairingService, service => service.mint(outsider, workspaceId)).pipe(Effect.flip)
      )

      expect(forbidden).toMatchObject({ status: 403 })
    })
  )

  it.live('says why a machine stopped on a code nobody has redeemed, until its next report replaces that', () =>
    Effect.gen(function* () {
      const actor = yield* person('no-kvm', 'member')
      const minted = yield* mint(actor)

      expect(yield* statusOf(actor, minted.id)).toEqual({ state: 'waiting' })

      expect((yield* reportOverHttp({ code: minted.code, step: 'failed', problem: noKvm })).status).toBe(200)
      expect(yield* statusOf(actor, minted.id)).toEqual({
        state: 'waiting',
        progress: { step: 'failed', at: expect.any(String), problem: noKvm }
      })

      expect((yield* reportOverHttp({ code: minted.code, step: 'checking_machine' })).status).toBe(200)
      expect(yield* statusOf(actor, minted.id)).toEqual({
        state: 'waiting',
        progress: { step: 'checking_machine', at: expect.any(String) }
      })
    })
  )

  it.live('says how far a machine is after it redeemed its code', () =>
    Effect.gen(function* () {
      const actor = yield* person('first-check', 'member')
      const minted = yield* mint(actor)

      yield* redeem({ code: minted.code })

      for (const step of ['first_check', 'ready']) {
        expect((yield* reportOverHttp({ code: minted.code, step })).status).toBe(200)
        expect(yield* statusOf(actor, minted.id)).toEqual({
          state: 'redeemed',
          redeemedAt: expect.any(String),
          progress: { step, at: expect.any(String) }
        })
      }

      expect(yield* refusal(minted.code)).toEqual([410, 'pairing_code_redeemed'])
    })
  )

  it.live(
    'refuses a report as redeem does: on an unknown code, an expired one, and one redeemed over 30 minutes ago',
    () =>
      Effect.gen(function* () {
        const actor = yield* person('late', 'member')
        const minutesAgo = (minutes: number) => toDate(wallClockMillis() - minutes * 60_000)

        const mintedWith = (dates: { readonly expiresAt: Date; readonly redeemedAt?: Date }) =>
          Effect.tap(mint(actor), ({ id: pairingId }) =>
            inWorkspace(db =>
              db.update(pairingCodes).set(dates).where(eq(pairingCodes.id, pairingId)).pipe(Effect.orDie)
            )
          )

        const expired = yield* mintedWith({ expiresAt: minutesAgo(1) })
        const recent = yield* mintedWith({ expiresAt: minutesAgo(25), redeemedAt: minutesAgo(29) })
        const old = yield* mintedWith({ expiresAt: minutesAgo(25), redeemedAt: minutesAgo(31) })
        const report = (code: string) => reportOverHttp({ code, step: 'ready' })

        expect(yield* report('kp_never-minted')).toMatchObject({
          status: 404,
          body: { error: { code: 'pairing_code_unknown' } }
        })
        expect(yield* report(expired.code)).toMatchObject({
          status: 410,
          body: { error: { code: 'pairing_code_expired' } }
        })
        expect(yield* report(old.code)).toMatchObject({
          status: 410,
          body: { error: { code: 'pairing_code_redeemed' } }
        })
        expect(yield* statusOf(actor, expired.id)).toEqual({ state: 'expired' })
        expect(yield* statusOf(actor, old.id)).toEqual({ state: 'redeemed', redeemedAt: expect.any(String) })
        expect((yield* report(recent.code)).status).toBe(200)
      })
  )

  it.live('tells only the person who minted the code to read its status again after a report', () =>
    Effect.gen(function* () {
      const actor = yield* person('watcher', 'member')
      const minted = yield* mint(actor)

      const scopes = [
        { kind: 'workspace', workspaceId },
        { kind: 'user', workspaceId, userId: actor.userId }
      ] as const

      const heard = () =>
        Effect.forEach(scopes, scope =>
          inApp(
            Effect.gen(function* () {
              const { replayWeb } = yield* LiveEventService

              if (replayWeb === undefined) return yield* Effect.die('LiveEventService replays web events')

              let page = yield* replayWeb(actor, { scope, limit: 1000 })
              const events = [...page.events]

              // A page scans the events of every Workspace in the database, so this one's may be past the first.
              while (page.hasMore) {
                page = yield* replayWeb(actor, { scope, limit: 1000, afterCursor: page.scannedThrough })
                events.push(...page.events)
              }

              return events.flatMap(event => (event.type === LiveEventTypes.PairingReported ? [event.data] : []))
            })
          )
        )

      expect(yield* heard()).toEqual([[], []])

      yield* reportOverHttp({ code: minted.code, step: 'failed', problem: noKvm })
      yield* reportOverHttp({ code: minted.code, step: 'installing' })

      const reported = { kind: 'pairing', operation: 'step_changed', workspaceId, pairingId: minted.id }

      expect(yield* heard()).toEqual([[], [reported, reported]])
    })
  )

  it.live('redeems a shared-Runner code with a public key for a shared Runner that key holds, and no login', () =>
    Effect.gen(function* () {
      const admin = yield* person('admin', 'admin')
      const key = yield* publicKey

      const minted = yield* mint(admin, { kind: 'shared', name: 'build-server', labels: ['linux'] })

      expect(minted.command).toBe(`curl -fsSL https://api.kitman.test/v1/pairing/install.sh | sh -s -- ${minted.code}`)

      const paired = yield* redeem({ code: minted.code, publicKey: key })

      expect(paired).not.toHaveProperty('accessToken')
      expect(paired).not.toHaveProperty('refreshToken')

      if (!('runnerId' in paired)) return expect.fail('a shared-Runner code redeems for a Runner credential')

      const held = yield* credentialOf(paired.runnerId)

      expect(held).toMatchObject({
        name: 'build-server',
        labels: ['linux'],
        scopeKind: 'workspace',
        agentIdentityId: paired.agentIdentityId,
        credentialHostId: paired.credentialHostId,
        agentStatus: 'active'
      })
      expect(held.publicKey).toEqual(key)
      expect(paired.workspaceId).toBe(workspaceId)
      expect(yield* refusal(minted.code)).toEqual([410, 'pairing_code_redeemed'])
    })
  )

  it.live(
    'leaves a shared-Runner code unspent when pairing fails, and its retry pairs the one Runner it registered',
    () =>
      Effect.gen(function* () {
        const admin = yield* person('retry-admin', 'admin')
        const minted = yield* mint(admin, { kind: 'shared', name: 'flaky-server' })

        const failed = yield* inApp(
          Effect.flatMap(PairingService, service =>
            service.redeem({ code: minted.code, publicKey: { kty: 'RSA', n: 'not-ed25519' } })
          ).pipe(Effect.flip)
        )

        expect(failed).toMatchObject({ status: 400 })

        const paired = yield* redeem({ code: minted.code, publicKey: yield* publicKey })

        const named = yield* inApp(
          Effect.flatMap(Db, db =>
            db
              .select({ id: runners.id })
              .from(runners)
              .where(and(eq(runners.workspaceId, workspaceId), eq(runners.name, 'flaky-server')))
          )
        )

        expect(named).toEqual([{ id: 'runnerId' in paired ? paired.runnerId : undefined }])
      })
  )

  it.live('pairs a shared Runner for selected Teams with the Team and role its code names', () =>
    Effect.gen(function* () {
      const admin = yield* person('grant-admin', 'admin')
      const teamId = `${id}-team`
      const now = yield* currentDate

      yield* inApp(
        Effect.flatMap(Db, db =>
          db.insert(teams).values({ id: teamId, organizationId: workspaceId, name: 'App', createdAt: now })
        )
      )

      const minted = yield* mint(admin, {
        kind: 'shared',
        name: 'app-builder',
        ownership: { kind: 'workspace', teamAccess: 'selected' },
        teamId,
        role: 'deploy'
      })

      const paired = yield* redeem({ code: minted.code, publicKey: yield* publicKey })

      if (!('runnerId' in paired)) return expect.fail('a shared-Runner code redeems for a Runner credential')

      const grants = yield* inApp(
        Effect.flatMap(
          RunnerService,
          service => service.listTeamGrants?.(admin, paired.runnerId) ?? Effect.die('RunnerService lists Team grants')
        )
      )

      expect(grants.items.map(grant => grant.teamId)).toEqual([teamId])
      expect(yield* credentialOf(paired.runnerId)).toMatchObject({ role: 'deploy' })
    })
  )

  it.live('sets a shared Runner to vm as the admin who minted its code, also over a sandbox set before', () =>
    Effect.gen(function* () {
      const admin = yield* person('vm-admin', 'admin')
      const joined = yield* mint(admin, { kind: 'shared', name: 'vm-builder' })
      const paired = yield* redeem({ code: joined.code, publicKey: yield* publicKey, sandbox: 'vm' })

      if (!('runnerId' in paired)) return expect.fail('a shared-Runner code redeems for a Runner credential')

      const { runnerId } = paired

      const sandbox = inApp(
        Effect.flatMap(RunnerService, service => service.get?.(admin, runnerId) ?? Effect.die('RunnerService gets one'))
      ).pipe(Effect.map(({ settings }) => settings?.sandbox))

      expect(yield* sandbox).toBe('vm')

      yield* inApp(
        Effect.flatMap(
          RunnerService,
          service =>
            service.updateSettings?.(admin, runnerId, { sandbox: 'srt' }) ??
            Effect.die('RunnerService updates settings')
        )
      )

      const again = yield* mint(admin, { kind: 'runner', runnerId })
      yield* redeem({ code: again.code, publicKey: yield* publicKey, sandbox: 'vm' })

      expect(yield* sandbox).toBe('vm')
    })
  )

  it.live('gives a new shared Runner the role its machine asks for, and re-pairs none that has another', () =>
    Effect.gen(function* () {
      const admin = yield* person('deploy-admin', 'admin')
      const joined = yield* mint(admin, { kind: 'shared', name: 'fleet-eu' })
      const deployRunner = yield* redeem({ code: joined.code, publicKey: yield* publicKey, role: 'deploy' })

      if (!('runnerId' in deployRunner)) return expect.fail('a shared-Runner code redeems for a Runner credential')

      expect(deployRunner.role).toBe('deploy')
      expect(yield* credentialOf(deployRunner.runnerId)).toMatchObject({ role: 'deploy' })

      const plain = yield* mint(admin, { kind: 'shared', name: 'builder' })
      const builder = yield* redeem({ code: plain.code, publicKey: yield* publicKey })

      if (!('runnerId' in builder)) return expect.fail('a shared-Runner code redeems for a Runner credential')

      expect(builder.role).toBeUndefined()
      const again = yield* mint(admin, { kind: 'runner', runnerId: builder.runnerId })

      const refused = yield* inApp(
        Effect.flatMap(PairingService, service =>
          Effect.flatMap(publicKey, key => service.redeem({ code: again.code, publicKey: key, role: 'deploy' }))
        ).pipe(Effect.flip)
      )

      expect(refused).toMatchObject({ status: 400, message: expect.stringContaining('does not have the role deploy') })
      expect(yield* redeem({ code: again.code, publicKey: yield* publicKey })).toMatchObject({
        runnerId: builder.runnerId
      })
    })
  )

  for (const cleanup of ['succeeds', 'fails'] as const)
    it.live(
      `a retry pairs one Runner after a shared pairing fails having registered it, when removing it ${cleanup}`,
      () =>
        Effect.gen(function* () {
          const admin = yield* person(`provision-admin-${cleanup}`, 'admin')
          const name = `half-paired-${cleanup}`
          const minted = yield* mint(admin, { kind: 'shared', name })
          const key = yield* publicKey

          const failed = yield* inApp(
            Effect.gen(function* () {
              const real = yield* RunnerService

              const unprovisioned = RunnerService.of({
                ...real,
                provisionCredential: () => Effect.fail(new InternalError({ message: 'provisioning failed' })),
                ...(cleanup === 'fails'
                  ? { remove: () => Effect.fail(new InternalError({ message: 'removal failed' })) }
                  : undefined)
              })

              return yield* Effect.flatMap(PairingService, service =>
                service.redeem({ code: minted.code, publicKey: key })
              ).pipe(
                Effect.provide(Layer.fresh(PairingServiceLive)),
                Effect.provideService(RunnerService, unprovisioned),
                Effect.flip
              )
            })
          )

          expect(failed.message).toBe('provisioning failed')

          const paired = yield* redeem({ code: minted.code, publicKey: key })

          const named = yield* inApp(
            Effect.flatMap(Db, db =>
              db
                .select({ id: runners.id })
                .from(runners)
                .where(and(eq(runners.workspaceId, workspaceId), eq(runners.name, name)))
            )
          )

          expect(named).toEqual([{ id: 'runnerId' in paired ? paired.runnerId : undefined }])
        })
    )

  it.live("redeems a re-pair code by revoking the Runner's old key and giving the new one its identity", () =>
    Effect.gen(function* () {
      const owner = yield* person('owner', 'member')
      const oldKey = yield* publicKey
      const newKey = yield* publicKey

      const runner = yield* inApp(
        Effect.gen(function* () {
          const service = yield* RunnerService
          const registered = yield* service.register(owner, workspaceId, { name: 'laptop' })

          return yield* (
            service.provisionCredential?.(owner, registered.runner.id, { publicKey: oldKey }) ??
              Effect.die('provisionCredential is provided')
          )
        })
      )

      const minted = yield* mint(owner, { kind: 'runner', runnerId: runner.id })
      const paired = yield* redeem({ code: minted.code, publicKey: newKey })

      expect(paired).not.toHaveProperty('accessToken')
      expect(paired).toMatchObject({ runnerId: runner.id, workspaceId })

      const held = yield* credentialOf(runner.id)

      expect(held.agentIdentityId).not.toBe(runner.agentIdentityId)
      expect(held).toMatchObject({ agentStatus: 'active', scopeKind: 'personal' })
      expect(held.publicKey).toEqual(newKey)
      expect(yield* agentStatus(runner.agentIdentityId)).toBe('revoked')
    })
  )

  it.live(
    'refuses a shared-Runner code to a member, and a re-pair code for a personal Runner to all but its owner',
    () =>
      Effect.gen(function* () {
        const member = yield* person('member', 'member')
        const admin = yield* person('other-admin', 'admin')
        const owner = yield* person('laptop-owner', 'member')

        const runner = yield* inApp(
          Effect.flatMap(RunnerService, service => service.register(owner, workspaceId, { name: 'desk' }))
        )

        const refused = (actor: ActorContext, target: PairingTarget) =>
          inApp(Effect.flatMap(PairingService, service => service.mint(actor, workspaceId, target)).pipe(Effect.flip))

        expect(yield* refused(member, { kind: 'shared', name: 'ci' })).toMatchObject({ status: 403 })
        expect(yield* refused(admin, { kind: 'runner', runnerId: runner.runner.id })).toMatchObject({ status: 403 })
        expect(yield* refused(member, { kind: 'runner', runnerId: runner.runner.id })).toMatchObject({ status: 403 })
      })
  )
})
