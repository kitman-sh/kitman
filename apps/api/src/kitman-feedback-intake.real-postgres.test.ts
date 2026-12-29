import { beforeAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb } from '@kitman/application'
import { createId } from '@kitman/core'
import { wallClockMillis, toDate } from '@kitman/core/time'
import { kitmanFeedback, members, organizations, taskThreadEntries, teamMembers, users } from '@kitman/db'
import { seedTeam } from '@kitman/db/test-tasks'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { and, desc, eq } from 'drizzle-orm'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import type * as Schema from 'effect/Schema'
import { tmpdir } from 'node:os'
import { HttpError } from './http-error'
import { AppConfigLive } from './infra/config'
import { AppLayer } from './layer'
import { KitmanFeedbackService } from './services/kitman-feedback.service'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `kitman-feedback-intake-${process.pid}-${wallClockMillis()}-${createId()}`

const kitmanWorkspace = `${id}-kitman`

const kitmanTeam = `${id}-kitman-team`

const tess = `${id}-tess`

const runtimeOf = (settings: Record<string, string>) =>
  ManagedRuntime.make(
    Layer.merge(AppLayer, AppConfigLive).pipe(
      Layer.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            POSTGRES_URL: testPostgresUrl ?? 'postgres://unused',
            BETTER_AUTH_SECRET: testBetterAuthSecret,
            BETTER_AUTH_URL: 'http://localhost:3000',
            KITMAN_HOSTING: 'cloud',
            KITMAN_VERSION: '0.12.3',
            KITMAN_CREDENTIAL_ENCRYPTION_KEY: `${id}-credential-key`,
            KITMAN_ASSET_LOCAL_DIR: `${tmpdir()}/${id}-assets`,
            NPM_CONFIG_REGISTRY: 'http://127.0.0.1:9',
            KITMAN_FEEDBACK_WORKSPACE_ID: kitmanWorkspace,
            KITMAN_FEEDBACK_TEAM_ID: kitmanTeam,
            ...settings
          })
        )
      )
    )
  )

const auto = runtimeOf({})

const limited = runtimeOf({ KITMAN_FEEDBACK_INTAKE_RATE_LIMIT: '2' })

type Runtime = typeof auto

type Services = ManagedRuntime.ManagedRuntime.Services<Runtime>

const inApp = <A, E>(effect: Effect.Effect<A, E, Services>, runtime: Runtime = auto) =>
  Effect.promise(() => runtime.runPromise(effect))

const db = <A, E>(change: (db: KitmanDb['Service']) => Effect.Effect<A, E>) => inApp(Effect.flatMap(KitmanDb, change))

const intake = (body: Schema.Json, source = '203.0.113.1', runtime: Runtime = auto) =>
  inApp(
    Effect.flatMap(KitmanFeedbackService, feedback => feedback.intake(body, source)),
    runtime
  )

const httpStatusOf = (error: Error) => (error instanceof HttpError ? error.status : undefined)

const refusal = (body: Schema.Json, source = '203.0.113.1', runtime: Runtime = auto) =>
  Effect.promise(() =>
    runtime.runPromise(
      Effect.flip(Effect.flatMap(KitmanFeedbackService, feedback => feedback.intake(body, source))).pipe(
        Effect.map(error => ({ status: httpStatusOf(error), message: error.message }))
      )
    )
  )

const statusOf = (receiptId: string, token: string, after?: string) =>
  inApp(Effect.flatMap(KitmanFeedbackService, feedback => feedback.intakeStatus(receiptId, token, after)))

const key = () => `key-${createId().replaceAll('-', '')}`

const runId = () => createId()

const evidence = (errorClass = 'CheckFailed', stepKind = 'verify') => ({
  kitmanVersion: '0.12.3',
  failures: [{ runId: runId(), stepKind, harnessKind: 'none', errorClass }]
})

const personFeedback = (overrides: Readonly<Record<string, Schema.Json>> = {}) => ({
  submissionId: key(),
  senderKey: key(),
  kind: 'idea',
  text: 'Let me pin a Loop',
  kitmanVersion: '0.12.3',
  hosting: 'self_hosted',
  ...overrides
})

const agentBug = (overrides: Readonly<Record<string, Schema.Json>> = {}) => ({
  submissionId: key(),
  senderKey: key(),
  evidence: evidence(),
  kitmanVersion: '0.12.3',
  hosting: 'self_hosted',
  ...overrides
})

const rowsFrom = (senderKey: string) =>
  db(d => d.select().from(kitmanFeedback).where(eq(kitmanFeedback.senderKey, senderKey)))

const notesOn = (taskId: string | null | undefined) =>
  db(d =>
    d
      .select({ content: taskThreadEntries.content, metadata: taskThreadEntries.metadataJson })
      .from(taskThreadEntries)
      .where(and(eq(taskThreadEntries.taskId, taskId ?? ''), eq(taskThreadEntries.actorId, 'kitman_feedback')))
      .orderBy(desc(taskThreadEntries.createdAt))
  )

const seeded = Effect.runSync(
  Effect.cached(
    db(d =>
      Effect.gen(function* () {
        const now = toDate(wallClockMillis())

        yield* d
          .insert(organizations)
          .values({ id: kitmanWorkspace, name: 'Kitman', slug: kitmanWorkspace, createdAt: now })
        yield* d.insert(users).values({ id: tess, name: tess, email: `${tess}@example.test` })
        yield* d.insert(members).values({
          id: `${tess}-member`,
          organizationId: kitmanWorkspace,
          userId: tess,
          role: 'member',
          createdAt: now
        })
        yield* seedTeam(d, { workspaceId: kitmanWorkspace, teamId: kitmanTeam, key: 'KFI' })
        yield* d.insert(teamMembers).values({ id: `${tess}-team`, teamId: kitmanTeam, userId: tess, createdAt: now })
      })
    )
  )
)

contract("Kitman Feedback's public intake on real PostgreSQL", () => {
  beforeAll(() => Effect.runPromise(Effect.asVoid(seeded)))

  it.effect('accepts a well-formed PersonFeedback and AgentBug, each filed as a Task in Kitman’s Workspace', () =>
    Effect.gen(function* () {
      yield* seeded

      const person = personFeedback()
      const agent = agentBug({ evidence: evidence('CheckFailed', 'command') })
      const personReceipt = yield* intake(person)
      const agentReceipt = yield* intake(agent)

      expect(personReceipt).toEqual({ receiptId: expect.any(String), statusToken: expect.any(String) })

      const [personRow] = yield* rowsFrom(person.senderKey)
      const [agentRow] = yield* rowsFrom(agent.senderKey)

      expect(personRow).toMatchObject({
        id: personReceipt.receiptId,
        senderType: 'person',
        senderWorkspaceId: null,
        payload: { kind: 'idea', text: 'Let me pin a Loop', kitmanVersion: '0.12.3', hosting: 'self_hosted' }
      })
      expect(personRow?.taskId).not.toBeNull()
      expect(agentRow).toMatchObject({
        id: agentReceipt.receiptId,
        senderType: 'agent',
        payload: { kind: 'bug', evidence: agent.evidence }
      })
      expect(agentRow?.payload).not.toHaveProperty('text')
      expect(agentRow?.taskId).not.toBeNull()
    })
  )

  it.effect('rejects any other field and text on an AgentBug with 422 naming it, writing nothing', () =>
    Effect.gen(function* () {
      yield* seeded

      const extra = personFeedback({ workspaceName: 'Acme' })
      const agentText = agentBug({ text: 'it broke' })
      const nested = agentBug({ evidence: { ...evidence(), stepName: 'verify/checks' } })

      expect(yield* refusal(extra)).toEqual({
        status: 422,
        message: 'Field workspaceName is not part of a Kitman Feedback intake'
      })
      expect(yield* refusal(agentText)).toEqual({
        status: 422,
        message: "Field text is not allowed: an agent's bug carries evidence only, never text"
      })
      expect((yield* refusal(nested)).message).toBe('Field evidence.stepName is not part of a Kitman Feedback intake')
      expect(yield* rowsFrom(extra.senderKey)).toEqual([])
      expect(yield* rowsFrom(agentText.senderKey)).toEqual([])
      expect(yield* rowsFrom(nested.senderKey)).toEqual([])
    })
  )

  it.effect('stores an errorClass outside the kitman_error_classes catalog as unknown', () =>
    Effect.gen(function* () {
      yield* seeded

      const bug = agentBug({ evidence: evidence('SomethingKitmanNeverRaised') })

      yield* intake(bug)

      const [row] = yield* rowsFrom(bug.senderKey)

      expect(row?.payload).toMatchObject({ evidence: { failures: [{ errorClass: 'unknown' }] } })
    })
  )

  it.effect('rejects a well-formed intake whose text holds a credential-shaped string, writing nothing', () =>
    Effect.gen(function* () {
      yield* seeded

      const value = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'
      const leaky = personFeedback({ kind: 'bug', text: `Sync fails.\nMy token is ${value}` })
      const refused = yield* refusal(leaky)

      expect(refused.status).toBe(422)
      expect(refused.message).toContain('Field text')
      expect(refused.message).not.toContain(value)
      expect(yield* rowsFrom(leaky.senderKey)).toEqual([])
    })
  )

  it.effect('applies no per-address limit in auto, and limits a source address once a rate is set', () =>
    Effect.gen(function* () {
      yield* seeded

      for (let i = 0; i < 12; i++) yield* intake(personFeedback(), '198.51.100.7')

      yield* intake(personFeedback(), '198.51.100.8', limited)
      yield* intake(personFeedback(), '198.51.100.8', limited)

      const third = personFeedback()

      expect((yield* refusal(third, '198.51.100.8', limited)).status).toBe(429)
      expect(yield* rowsFrom(third.senderKey)).toEqual([])
      // Another address keeps its own allowance.
      yield* intake(personFeedback(), '198.51.100.9', limited)
    })
  )

  it.effect(
    "returns the same receipt for a retried submissionId, and refuses a status asked with another receipt's token",
    () =>
      Effect.gen(function* () {
        yield* seeded

        const first = personFeedback()
        const receipt = yield* intake(first)

        expect(yield* intake(first)).toEqual(receipt)
        expect(yield* rowsFrom(first.senderKey)).toHaveLength(1)

        // The same submissionId from another sender is its own submission.
        const other = yield* intake({ ...first, senderKey: key() })

        expect(other.receiptId).not.toBe(receipt.receiptId)

        expect(yield* statusOf(receipt.receiptId, receipt.statusToken)).toMatchObject({ status: 'received' })

        const refused = yield* inApp(
          Effect.flip(
            Effect.flatMap(KitmanFeedbackService, feedback =>
              feedback.intakeStatus(receipt.receiptId, other.statusToken)
            )
          )
        )

        expect(httpStatusOf(refused)).toBe(403)
      })
  )

  it.live('answers a status request waiting with after once a resolution is published', () =>
    Effect.gen(function* () {
      yield* seeded

      const receipt = yield* intake(personFeedback({ kind: 'bug', text: 'Sync hangs' }))
      const before = yield* statusOf(receipt.receiptId, receipt.statusToken)
      const waiting = yield* Effect.forkChild(statusOf(receipt.receiptId, receipt.statusToken, before.statusVersion))

      yield* Effect.sleep('300 millis')
      expect(waiting.pollUnsafe()).toBeUndefined()

      const [row] = yield* db(d =>
        d.select({ taskId: kitmanFeedback.taskId }).from(kitmanFeedback).where(eq(kitmanFeedback.id, receipt.receiptId))
      )

      yield* inApp(
        Effect.flatMap(KitmanFeedbackService, feedback =>
          feedback.resolve({ actorType: 'human', actorId: tess, userId: tess }, row?.taskId ?? '', {
            resolution: 'Fixed in the sync worker',
            fixReleaseTag: '0.12.4'
          })
        )
      )

      const changed = yield* Fiber.join(waiting).pipe(Effect.timeout('10 seconds'))

      expect(changed).toMatchObject({ resolution: 'Fixed in the sync worker', fixReleaseTag: '0.12.4' })
      expect(changed.statusVersion).not.toBe(before.statusVersion)
    })
  )

  it.effect('folds intakes from two senderKeys into one Bug Task showing two reported senders; a retry keeps two', () =>
    Effect.gen(function* () {
      yield* seeded

      // A fingerprint no other test sends, so only these fold together.
      const failure = () => evidence('ClaudeTrustNotRecorded', 'waitFor')
      const one = agentBug({ evidence: failure() })
      const two = agentBug({ evidence: failure() })

      const first = yield* intake(one)
      yield* intake(two)

      const [oneRow] = yield* rowsFrom(one.senderKey)
      const [twoRow] = yield* rowsFrom(two.senderKey)

      expect(twoRow?.taskId).toBe(oneRow?.taskId)

      const notes = yield* notesOn(oneRow?.taskId)

      expect(notes).toHaveLength(1)
      expect(notes[0]?.content).toContain('Reported by 2 senders.')
      expect(notes[0]?.content).not.toContain('Workspaces hit')
      expect(notes[0]?.metadata).toMatchObject({ workspacesHit: 2, sendersReported: 2 })

      expect(yield* intake(one)).toEqual(first)
      expect(yield* notesOn(oneRow?.taskId)).toHaveLength(1)

      // A new bug from a sender already counted still shows two.
      yield* intake(agentBug({ senderKey: one.senderKey, evidence: failure() }))

      const after = yield* notesOn(oneRow?.taskId)

      expect(after).toHaveLength(2)
      expect(after[0]?.content).toContain('Reported by 2 senders.')
    })
  )
})
