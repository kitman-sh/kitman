import * as BunServices from '@effect/platform-bun/BunServices'
import { beforeAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb } from '@kitman/application'
import { createId, mintStepCredential } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import { toDate, toIso, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  members,
  organizations,
  questions,
  runners,
  runs,
  stepAttemptRefusals,
  stepAttempts,
  teams,
  users,
  workUnits
} from '@kitman/db'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { RunnerHeaders, RunnerRpcProtocolVersion } from '@kitman/live/rpc/runner'
import { createAgentAuthBearerToken } from '@kitman/mcp/agent-auth'
import { eq } from 'drizzle-orm'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Schema from 'effect/Schema'
import { tmpdir } from 'node:os'
import { createApp } from '../app'
import { BetterAuthService } from '../auth/auth'
import { AppConfig, AppConfigLive } from '../infra/config'
import { AppLayer } from '../layer'
import { stepCredentialSecret } from '../services/runner.service'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `step-refusals-${createId()}`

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

const post = (path: string, headers: { readonly [name: string]: string }, body: JsonValue) =>
  Effect.gen(function* () {
    const handled = yield* app

    const response = yield* Effect.promise(() =>
      handled.handle(
        new Request(new URL(path, apiUrl), {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            [RunnerHeaders.protocolVersion]: String(RunnerRpcProtocolVersion),
            ...headers
          },
          body: encodeJsonStringSync(body)
        })
      )
    )

    return { status: response.status, text: yield* Effect.promise(() => response.text()) }
  })

const exportJwk = (key: CryptoKey) =>
  Effect.map(
    Effect.promise(() => crypto.subtle.exportKey('jwk', key)),
    ({ kty = '', crv = '', x = '', d }): JsonObject => ({ kty, crv, x, ...(d === undefined ? undefined : { d }) })
  )

/** A Workspace whose Runner's agent identity signs its own bearer, and a Run of it with one leased agent Step. */
const seed = Effect.gen(function* () {
  const workspaceId = `${id}-workspace`
  const teamId = `${workspaceId}-team`
  const runnerId = `${workspaceId}-runner`
  const runId = `${workspaceId}-run`
  const ownerId = `${workspaceId}-owner`
  const hostId = createId()
  const agentId = createId()
  const now = toDate(wallClockMillis())

  // SAFETY: Ed25519 generateKey always returns a key pair.
  const pair = (yield* Effect.promise(() =>
    crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])
  )) as CryptoKeyPair

  const privateKeyJwk = yield* exportJwk(pair.privateKey)
  const publicKey = encodeJsonStringSync(yield* exportJwk(pair.publicKey))

  yield* inApp(
    Effect.gen(function* () {
      const db = yield* KitmanDb

      yield* db.insert(organizations).values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
      yield* db.insert(users).values({ id: ownerId, name: ownerId, email: `${ownerId}@example.test` })
      yield* db
        .insert(members)
        .values({ id: createId(), organizationId: workspaceId, userId: ownerId, role: 'owner', createdAt: now })
      yield* db
        .insert(teams)
        .values({ id: teamId, organizationId: workspaceId, name: teamId, createdAt: now, updatedAt: now })
      yield* db.insert(agentHosts).values({
        id: hostId,
        name: 'host',
        userId: ownerId,
        publicKey,
        status: 'active',
        activatedAt: now,
        createdAt: now,
        updatedAt: now
      })
      yield* db.insert(agents).values({
        id: agentId,
        name: 'runner',
        userId: ownerId,
        hostId,
        status: 'active',
        mode: 'autonomous',
        publicKey,
        metadata: '{}',
        activatedAt: now,
        createdAt: now,
        updatedAt: now
      })
      yield* db.insert(runners).values({
        id: runnerId,
        workspaceId,
        agentIdentityId: agentId,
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
        loopId: 'step-refusals',
        triggerJson: {
          event: 'schedule.fired',
          eventId: createId(),
          occurredAt: toIso(wallClockMillis()),
          metadata: {}
        },
        // SAFETY: nothing here reads the Run's state.
        stateJson: { stepStates: [], resultMetadata: {} } as never,
        resourceVersion: 1,
        claimable: false
      })
    })
  )

  return { workspaceId, runnerId, runId, teamId, credential: { agentId, hostId, privateKeyJwk, publicKeyJwk: {} } }
})

const seeded = Effect.runSync(Effect.cached(seed))

/** A fresh bearer of the Runner's agent identity: Agent Auth takes each one once. */
const authorization = Effect.gen(function* () {
  const { credential } = yield* seeded

  const token = yield* createAgentAuthBearerToken({ credential, audience: apiUrl, capabilities: ['kitman_api'] }).pipe(
    Effect.provide(BunServices.layer)
  )

  return `Bearer ${token}`
})

/** An agent Step of the seeded Run holding a live lease, and the header carrying its credential. */
const leasedStep = (label: string) =>
  Effect.gen(function* () {
    const { workspaceId, teamId, runId, runnerId } = yield* seeded
    const attemptId = `${runId}-${label}`
    const lease = { leaseId: `${attemptId}-lease`, fencingToken: '1' }
    const now = toDate(wallClockMillis())

    yield* inApp(
      Effect.gen(function* () {
        const db = yield* KitmanDb

        yield* db.insert(stepAttempts).values({
          id: attemptId,
          workspaceId,
          teamId,
          runId,
          stepKey: label,
          sequence: 1,
          required: true,
          attempt: 1,
          // SAFETY: a program Step's attempt; nothing here reads its manifest.
          inputManifestJson: {} as never,
          // SAFETY: nor its execution.
          executionJson: {} as never,
          status: 'waiting',
          deferredName: `step/${label}`,
          checkout: 'none',
          createdAt: now,
          updatedAt: now
        })
        yield* db.insert(workUnits).values({
          id: attemptId,
          workspaceId,
          teamId,
          runId,
          kind: 'agent_step',
          leaseOwnerId: runnerId,
          leaseExpiresAt: toDate(wallClockMillis() + 60_000),
          ...lease,
          createdAt: now,
          updatedAt: now
        })
      })
    )

    const credential = mintStepCredential(yield* inApp(stepCredentialSecret), { stepAttemptId: attemptId, ...lease })

    return { attemptId, header: { 'x-kitman-step-credential': credential } }
  })

const ask = (step: { readonly attemptId: string; readonly header: { readonly [name: string]: string } }) =>
  Effect.gen(function* () {
    const asked = yield* post(`/v1/step-attempts/${step.attemptId}/questions`, step.header, {
      prompt: 'May I post the Update?',
      recommended: 'Yes',
      recommendationReason: 'It is drafted.'
    })

    expect(asked.status).toBe(200)

    const question = yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Struct({ id: Schema.String })))(asked.text)

    const [row] = yield* inApp(
      Effect.flatMap(KitmanDb, db =>
        db
          .select({ humanOnly: questions.humanOnly, refusedOperation: questions.refusedOperation })
          .from(questions)
          .where(eq(questions.id, question.id))
      )
    )

    return row
  })

const refusedOperations = (attemptId: string) =>
  inApp(
    Effect.flatMap(KitmanDb, db =>
      db
        .select({ operation: stepAttemptRefusals.operation })
        .from(stepAttemptRefusals)
        .where(eq(stepAttemptRefusals.stepAttemptId, attemptId))
        .pipe(Effect.map(rows => rows.map(row => row.operation)))
    )
  )

contract('The Kitman API records what it refuses a Step attempt', () => {
  beforeAll(() => Effect.runPromise(Effect.all([app, seeded], { discard: true })))

  it.live(
    'makes an MCP ask human-only, naming the operation, after the API refused its Step attempt one with PeopleOnly',
    () =>
      Effect.gen(function* () {
        const { workspaceId } = yield* seeded
        const refusedStep = yield* leasedStep('refused')
        const update = `/v1/workspaces/${workspaceId}/missions/${createId()}/updates`
        const body = { health: 'on_track', note: 'On track.' }

        for (const _ of [1, 2]) {
          const refused = yield* post(update, { authorization: yield* authorization, ...refusedStep.header }, body)

          expect(refused.status).toBe(403)
          expect(refused.text).toContain('PeopleOnly')
        }

        expect(yield* refusedOperations(refusedStep.attemptId)).toEqual([
          'POST /workspaces/:workspaceId/missions/:missionId/updates'
        ])
        expect(yield* ask(refusedStep)).toEqual({
          humanOnly: true,
          refusedOperation: 'POST /workspaces/:workspaceId/missions/:missionId/updates'
        })

        const plainStep = yield* leasedStep('plain')

        expect(yield* ask(plainStep)).toEqual({ humanOnly: false, refusedOperation: null })
      })
  )

  it.live('records nothing for a refusal whose step credential does not hold its Step attempt’s lease', () =>
    Effect.gen(function* () {
      const { workspaceId } = yield* seeded
      const step = yield* leasedStep('forged')
      const forged = { 'x-kitman-step-credential': `${step.header['x-kitman-step-credential']}x` }

      const refused = yield* post(
        `/v1/workspaces/${workspaceId}/missions/${createId()}/updates`,
        { authorization: yield* authorization, ...forged },
        { health: 'on_track', note: 'On track.' }
      )

      expect(refused.status).toBe(403)
      expect(yield* refusedOperations(step.attemptId)).toEqual([])
    })
  )
})
