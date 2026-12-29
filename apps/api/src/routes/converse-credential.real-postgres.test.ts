import * as BunServices from '@effect/platform-bun/BunServices'
import { beforeAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb } from '@kitman/application'
import { type ConversationGrant, createId, encodeConversationGrant } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { CallToolResult } from '@modelcontextprotocol/server'
import { toDate, toIso, wallClockMillis } from '@kitman/core/time'
import { members, missions, organizations, runConversations, runs, teamMembers, teams, visions } from '@kitman/db'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { createConverseMcpServer } from '@kitman/mcp'
import { and, eq } from 'drizzle-orm'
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

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `converse-credential-${createId()}`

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

/** The app as a fetch, for the converse MCP server to reach Kitman through. */
const appFetch = Effect.map(
  app,
  handled =>
    // SAFETY: the converse MCP server only calls fetch with a request and its init, which handle answers.
    ((input: RequestInfo | URL, init?: RequestInit) => handled.handle(new Request(input, init))) as typeof fetch
)

const post = (path: string, headers: { readonly [name: string]: string }, body: JsonValue) =>
  Effect.gen(function* () {
    const handled = yield* app

    const response = yield* Effect.promise(() =>
      handled.handle(
        new Request(new URL(path, apiUrl), {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...headers },
          body: encodeJsonStringSync(body)
        })
      )
    )

    return { status: response.status, text: yield* Effect.promise(() => response.text()) }
  })

const Claimed = Schema.fromJsonString(
  Schema.Struct({ lease: Schema.String, epoch: Schema.Int, credential: Schema.String })
)

/**
 * A Workspace whose member started its Runs: a Vision with a Mission they see and a private one they do not, and a Run
 * they cannot reach the conversation of.
 */
const seed = Effect.gen(function* () {
  const workspaceId = `${id}-workspace`
  const teamId = `${workspaceId}-team`
  const visionId = `${workspaceId}-vision`
  const missionId = `${workspaceId}-mission`
  const hiddenMissionId = `${workspaceId}-hidden`
  const now = toDate(wallClockMillis())

  const signedUp = yield* inApp(
    Effect.gen(function* () {
      const { auth } = yield* BetterAuthService

      return yield* Effect.promise(() =>
        auth.api.signUpEmail({
          body: { email: `${id}@example.test`, password: 'correct-horse-battery', name: 'Starter' },
          returnHeaders: true
        })
      )
    })
  )

  const cookie = signedUp.headers
    .getSetCookie()
    .map(value => value.split(';')[0])
    .join('; ')

  const starterId = signedUp.response.user.id

  yield* inApp(
    Effect.gen(function* () {
      const db = yield* KitmanDb

      yield* db.insert(organizations).values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
      yield* db
        .insert(members)
        .values({ id: createId(), organizationId: workspaceId, userId: starterId, role: 'member', createdAt: now })
      yield* db
        .insert(teams)
        .values({ id: teamId, organizationId: workspaceId, name: teamId, createdAt: now, updatedAt: now })
      yield* db.insert(teamMembers).values({ id: createId(), teamId, userId: starterId, createdAt: now })
      yield* db
        .insert(visions)
        .values({ id: visionId, workspaceId, name: 'Grow', ownerId: starterId, status: 'active' })
      yield* db.insert(missions).values([
        { id: missionId, workspaceId, name: 'Shaped', visionId, leadId: starterId, status: 'active' },
        { id: hiddenMissionId, workspaceId, name: 'Hidden', status: 'active', visibility: 'private' }
      ])
    })
  )

  return { workspaceId, teamId, visionId, missionId, hiddenMissionId, starterId, cookie }
})

const seeded = Effect.runSync(Effect.cached(seed))

/** A running Run its starter started, waiting on the `talk` conversation with these grants. */
const conversation = (label: string, grants: (run: string) => readonly ConversationGrant[]) =>
  Effect.gen(function* () {
    const { workspaceId, teamId, starterId } = yield* seeded
    const runId = `${id}-${label}`

    yield* inApp(
      Effect.gen(function* () {
        const db = yield* KitmanDb

        yield* db.insert(runs).values({
          id: runId,
          workspaceId,
          teamId,
          loopId: 'pm',
          status: 'running',
          triggerJson: {
            event: 'manual',
            eventId: createId(),
            occurredAt: toIso(wallClockMillis()),
            metadata: { requestedByUserId: starterId }
          },
          // SAFETY: nothing here reads the Run's state.
          stateJson: { stepStates: [], resultMetadata: {} } as never,
          resourceVersion: 1,
          claimable: false
        })
        yield* db.insert(runConversations).values({
          runId,
          deferredName: 'converse/talk',
          step: 'talk',
          role: 'pm',
          agentId: 'pm-agent',
          prompt: 'Shape the next Mission with me.',
          outputSchemaJson: {
            type: 'object',
            properties: { goal: { type: 'string' } },
            required: ['goal'],
            additionalProperties: false
          },
          grants: grants(runId).map(encodeConversationGrant)
        })
      })
    )

    return runId
  })

const claim = (runId: string, takeOver?: boolean) =>
  Effect.gen(function* () {
    const { cookie } = yield* seeded

    const claimed = yield* post(
      `/v1/runs/${runId}/conversation/claim`,
      { origin: apiUrl, cookie },
      {
        step: 'talk',
        ...(takeOver === undefined ? undefined : { takeOver })
      }
    )

    expect(claimed.status).toBe(200)

    return yield* Schema.decodeEffect(Claimed)(claimed.text)
  })

/** The converse session's MCP server, reaching the app with only its converse credential. */
const session = (credential: string) =>
  Effect.gen(function* () {
    const { workspaceId } = yield* seeded

    const server = createConverseMcpServer({
      apiUrl,
      converseCredential: credential,
      workspaceId,
      fetch: yield* appFetch
    })

    const call = (name: string, args: JsonObject) =>
      Effect.gen(function* () {
        // SAFETY: McpServer keeps each registered tool, with its executor, by name.
        const tool = Object.getOwnPropertyDescriptor(server, '_registeredTools')?.value?.[name] as {
          readonly executor: (args: JsonObject, extra: JsonObject) => Promise<CallToolResult>
        }

        return yield* Effect.promise(() => tool.executor(args, {}))
      })

    return {
      submitOutput: (output: JsonValue) => call('submit_output', { output }),
      execute: (code: string) => call('execute', { code, reason: 'Converse session contract test' })
    }
  })

const textOf = (result: CallToolResult) => encodeJsonStringSync(RuntimeType.toJsonValue(result.content))

const settledAt = (runId: string) =>
  inApp(
    Effect.flatMap(KitmanDb, db =>
      db
        .select({ settledAt: runConversations.settledAt })
        .from(runConversations)
        .where(and(eq(runConversations.runId, runId), eq(runConversations.step, 'talk')))
        .pipe(Effect.map(([row]) => row?.settledAt ?? null))
    )
  )

contract('A converse session acts through its lease-bound converse credential', () => {
  beforeAll(() => Effect.runPromise(Effect.all([app, seeded], { discard: true })))

  it.live('submits its Output through submit_output, which completes the Step, until a takeOver revokes it', () =>
    Effect.gen(function* () {
      const runId = yield* conversation('submit', () => [])
      const first = yield* claim(runId)
      const taken = yield* claim(runId, true)

      expect(taken.credential).not.toBe(first.credential)

      const revoked = yield* (yield* session(first.credential)).submitOutput({ goal: 'Too late' })

      expect(revoked.isError).toBe(true)
      expect(textOf(revoked)).toContain('401')
      expect(yield* settledAt(runId)).toBeNull()

      const live = yield* session(taken.credential)
      const invalid = yield* live.submitOutput({ goal: 7 })

      expect(invalid.isError).toBe(true)
      expect(yield* settledAt(runId)).toBeNull()

      const accepted = yield* live.submitOutput({ goal: 'Ship the PM' })

      expect(accepted.isError).toBeUndefined()
      expect(yield* settledAt(runId)).not.toBeNull()

      const again = yield* live.submitOutput({ goal: 'Twice' })

      expect(again.isError).toBe(true)
    })
  )

  it.live('allows a granted memories.create about the granted Mission and refuses other writes with NotGranted', () =>
    Effect.gen(function* () {
      const { missionId, visionId, teamId } = yield* seeded
      const otherRun = yield* conversation('other', () => [])

      const runId = yield* conversation('grants', run => [
        { operation: 'memories.create', subject: { mission: missionId } },
        { operation: 'runs.steer', subject: { run } }
      ])

      const live = yield* session((yield* claim(runId)).credential)

      const remembered = yield* live.execute(
        `return await kitman.memories.create({ input: { missionId: ${encodeJsonStringSync(missionId)}, content: 'Ship the PM first.' } })`
      )

      expect(textOf(remembered)).toContain('"ok\\":true')
      expect(textOf(remembered)).toContain('Ship the PM first.')

      const proposed = yield* live.execute(
        `return await kitman.proposals.proposeMission({ visionId: ${encodeJsonStringSync(visionId)}, input: { name: 'Next', promise: 'It ships.', scope: { in: [], out: [] }, rationale: 'It ships.', measureIds: [], rank: 1, teamId: ${encodeJsonStringSync(teamId)} } })`
      )

      expect(textOf(proposed)).toContain('NotGranted')
      expect(textOf(proposed)).toContain('proposals.proposeMission')

      const steered = yield* live.execute(
        `return await kitman.runs.steer({ runId: ${encodeJsonStringSync(otherRun)}, input: { text: 'Hurry.', idempotencyKey: 'steer-other' } })`
      )

      expect(textOf(steered)).toContain('NotGranted')
      expect(textOf(steered)).toContain('runs.steer')

      const reclaimed = yield* live.execute(
        `return await kitman.runs.converse.claim({ runId: ${encodeJsonStringSync(runId)}, input: { step: 'talk', takeOver: true } })`
      )

      expect(textOf(reclaimed)).toContain('NotGranted')
      expect(textOf(reclaimed)).toContain('runs.converse.claim')

      const otherLease = (yield* claim(otherRun)).lease

      const renewedOther = yield* live.execute(
        `return await kitman.runs.converse.renew({ input: { lease: ${encodeJsonStringSync(otherLease)} } })`
      )

      expect(textOf(renewedOther)).toContain('"ok\\":false')
      expect(textOf(renewedOther)).toContain('renews only its own lease')
    })
  )

  it.live(
    "lets a Mission conversation write Memory about its Mission, and refuses its Vision's Proposals and steering another Mission's PM with NotGranted",
    () =>
      Effect.gen(function* () {
        const { missionId, visionId, teamId } = yield* seeded
        const visionPm = yield* conversation('vision-pm', () => [])
        const otherMissionPm = yield* conversation('other-mission-pm', () => [])

        // As talk-to-pm grants a conversation about a Mission under a Vision.
        const runId = yield* conversation('mission-talk', () => [
          ...['memories.create', 'memories.propose', 'memories.edit', 'memories.deprecate'].map(operation => ({
            operation,
            subject: { mission: missionId }
          })),
          { operation: 'runs.steer', subject: { run: visionPm } }
        ])

        const live = yield* session((yield* claim(runId)).credential)

        const remembered = yield* live.execute(
          `return await kitman.memories.create({ input: { missionId: ${encodeJsonStringSync(missionId)}, content: 'Pin the schema first.' } })`
        )

        expect(textOf(remembered)).toContain('"ok\\":true')
        expect(textOf(remembered)).toContain('Pin the schema first.')

        const proposed = yield* live.execute(
          `return await kitman.proposals.proposeMission({ visionId: ${encodeJsonStringSync(visionId)}, input: { name: 'Next', promise: 'It ships.', scope: { in: [], out: [] }, rationale: 'It ships.', measureIds: [], rank: 1, teamId: ${encodeJsonStringSync(teamId)} } })`
        )

        expect(textOf(proposed)).toContain('NotGranted')
        expect(textOf(proposed)).toContain('proposals.proposeMission')

        const steered = yield* live.execute(
          `return await kitman.runs.steer({ runId: ${encodeJsonStringSync(otherMissionPm)}, input: { text: 'Drop it.', idempotencyKey: 'steer-other-mission' } })`
        )

        expect(textOf(steered)).toContain('NotGranted')
        expect(textOf(steered)).toContain('runs.steer')
      })
  )

  it.live('refuses a granted write the starter may not make, and allows a read the starter may do', () =>
    Effect.gen(function* () {
      const { hiddenMissionId, missionId } = yield* seeded

      const runId = yield* conversation('permissions', () => [
        { operation: 'memories.create', subject: { mission: hiddenMissionId } }
      ])

      const live = yield* session((yield* claim(runId)).credential)

      const refused = yield* live.execute(
        `return await kitman.memories.create({ input: { missionId: ${encodeJsonStringSync(hiddenMissionId)}, content: 'Not mine to say.' } })`
      )

      expect(textOf(refused)).toContain('"ok\\":false')
      expect(textOf(refused)).not.toContain('NotGranted')

      const read = yield* live.execute(
        `return await kitman.memories.list({ options: { missionId: ${encodeJsonStringSync(missionId)} } })`
      )

      expect(textOf(read)).toContain('"ok\\":true')
    })
  )
})
