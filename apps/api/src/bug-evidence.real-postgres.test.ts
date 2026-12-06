import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb } from '@kitman/application'
import { createId } from '@kitman/core'
import { BugEvidenceRefused } from '@kitman/core/bug-evidence'
import { JournalStepFailed, journalFailure } from '@kitman/core/run-journal'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  kitBundles,
  kits,
  kitVersions,
  members,
  organizations,
  runJournalActivities,
  runJournalDeferreds,
  runs,
  stepAttempts,
  users
} from '@kitman/db'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { KitmanEffectClient } from '@kitman-sh/sdk/effect'
import { sql } from 'drizzle-orm'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { tmpdir } from 'node:os'
import { createApp } from './app'
import type { ActorContext } from './auth/actor-context'
import { AppConfig, AppConfigLive } from './infra/config'
import { AppLayer } from './layer'
import { senderBugEvidence } from './services/bug-evidence'

const scenario = testPostgresUrl === undefined ? describe.skip : describe

const id = `bug-evidence-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const elsewhere = `${id}-elsewhere`

const ada = `${id}-ada`

const cy = `${id}-cy`

const secret = 'sk-live-0123456789abcdef0123'

const runtime = ManagedRuntime.make(
  Layer.merge(AppLayer, AppConfigLive).pipe(
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          POSTGRES_URL: testPostgresUrl ?? 'postgres://unused',
          BETTER_AUTH_SECRET: testBetterAuthSecret,
          BETTER_AUTH_URL: 'http://localhost:3000',
          KITMAN_CREDENTIAL_ENCRYPTION_KEY: `${id}-credential-key`,
          KITMAN_ASSET_LOCAL_DIR: `${tmpdir()}/${id}-assets`,
          KITMAN_VERSION: '0.12.3'
        })
      )
    )
  )
)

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

const as = (userId: string) =>
  new KitmanEffectClient({
    baseUrl: 'http://kitman.test',
    headers: { authorization: `Bearer ${userId}` },
    fetch: Object.assign(
      (input: RequestInfo | URL, init?: RequestInit) =>
        Effect.runPromise(started).then(api => api.handle(new Request(input, init))),
      { preconnect: () => {} }
    )
  })

const human = (userId: string): ActorContext => ({ actorType: 'human', actorId: userId, userId })

const evidence = (actor: ActorContext, runIds: readonly string[]) =>
  Effect.promise(() => runtime.runPromise(Effect.exit(senderBugEvidence(actor, { workspaceId, runIds }))))

/** The refusal's reason and message; `undefined` for evidence or any other failure. */
const refusal = (exit: Exit.Exit<unknown, unknown>) =>
  Option.match(Exit.findErrorOption(exit), {
    onNone: () => undefined,
    onSome: error =>
      Schema.is(BugEvidenceRefused)(error) ? { reason: error.reason, message: error.message } : undefined
  })

const kitVersionId = `${id}-kit-version`

const lent = (step: string, name: string) => ({ kind: 'step', step, names: [name], at: 'src/loop.ts:1' })

/** The Kit version the Runs ran, whose Loop takes these lent Steps and none named `read-cache`. */
const deployKit = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())
  const digest = 'e'.repeat(64)

  yield* db
    .insert(kitBundles)
    .values({ digest, bundle: Buffer.from([1]) })
    .onConflictDoNothing()
  yield* db
    .insert(kits)
    .values({ id: `${id}-kit`, workspaceId, name: `${id}-kit`, layer: 'workspace', source: 'deploy' })
  yield* db.insert(kitVersions).values({
    id: kitVersionId,
    kitId: `${id}-kit`,
    number: 1,
    bundleDigest: digest,
    declarationsJson: {
      loops: [
        {
          id: 'secret-loop-name',
          outline: [
            lent('agentWork', 'fix'),
            lent('ask', 'approve'),
            lent('verify', 'checks'),
            lent('compare', 'revisions')
          ]
        }
      ]
    },
    protocolVersion: 1,
    clean: true,
    deployedByActorType: 'human',
    deployedByActorId: ada,
    deployedAt: now,
    status: 'current'
  })
})

const run = (values: {
  readonly status: 'failed' | 'expired' | 'completed'
  readonly teamId?: string
  readonly workspaceId?: string
}) => {
  const runId = createId()
  const now = toDate(wallClockMillis())

  return Effect.gen(function* () {
    const db = yield* KitmanDb

    yield* db.insert(runs).values({
      id: runId,
      workspaceId: values.workspaceId ?? workspaceId,
      teamId: values.teamId ?? null,
      loopId: 'secret-loop-name',
      loopVersion: '9.9.9',
      kitVersionId,
      resourceVersion: 1,
      claimable: false,
      status: values.status,
      failureSummary: `Admission refused at /srv/private/${secret}`,
      outputJson: { prompt: secret },
      // SAFETY: nothing here reads the Run's trigger.
      triggerJson: {} as never,
      // SAFETY: nor its state.
      stateJson: {} as never,
      createdAt: now,
      updatedAt: now
    })

    return runId
  })
}

/** A failed agent Step whose first attempt was claimed on Claude and its retry on Codex. */
const failAgentStep = (runId: string, teamId: string) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const now = toDate(wallClockMillis())
    const deferredName = 'agent_work/fix'

    for (const [attempt, harness] of [
      [1, 'claude'],
      [2, 'codex']
    ] as const)
      yield* db.insert(stepAttempts).values({
        id: createId(),
        workspaceId,
        teamId,
        runId,
        stepKey: 'fix',
        sequence: 0,
        required: true,
        outputRejections: 0,
        reviewEvidenceJson: [],
        attempt,
        status: 'failed',
        inputManifestJson: { manifestVersion: 1, assembledAt: now.toISOString(), entries: [] },
        executionJson: { agent: { id: 'builder' }, metadata: { role: 'build' } },
        deferredName,
        failureSummary: `apps/api/src/private.ts leaked ${secret}`,
        launchJson: {
          role: 'build',
          agentId: 'builder',
          harness,
          model: 'private-model',
          prompt: `Fix it with ${secret}`,
          outputSchema: {}
        },
        startedAt: now
      })

    yield* db.insert(runJournalDeferreds).values({
      runId,
      name: deferredName,
      exitJson: journalFailure(JournalStepFailed.make({ step: 'fix', reason: `const leaked = '${secret}'` }))
    })
  })

/** A failed Run whose newest failed Step, a verify, is a microsecond after an ask and was recorded first. */
const newestFailsWithinAMillisecond = Effect.gen(function* () {
  const db = yield* KitmanDb
  const runId = yield* run({ status: 'failed' })

  for (const [name, at] of [
    ['verify/checks', '2026-01-01 00:00:00.000002+00'],
    ['ask/approve', '2026-01-01 00:00:00.000001+00']
  ] as const)
    yield* db.insert(runJournalDeferreds).values({
      runId,
      name,
      exitJson: journalFailure(JournalStepFailed.make({ step: name, reason: 'failed' })),
      createdAt: sql`${at}::timestamptz`
    })

  return runId
})

/** A failed Run whose journal failed these Activities, in this order. */
const failedActivities = (names: readonly string[]) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const runId = yield* run({ status: 'failed' })

    for (const [index, name] of names.entries())
      yield* db.insert(runJournalActivities).values({
        runId,
        name,
        attempt: 1,
        exitJson: journalFailure(JournalStepFailed.make({ step: name, reason: 'failed' })),
        createdAt: sql`${`2026-01-01 00:00:0${index}+00`}::timestamptz`
      })

    return runId
  })

scenario('Bug evidence from stored Runs on Postgres', () => {
  const ids = { failed: '', expired: '', completed: '', other: '', teamId: '' }

  beforeAll(() =>
    runtime.runPromise(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const now = toDate(wallClockMillis())

        for (const workspace of [workspaceId, elsewhere])
          yield* db.insert(organizations).values({ id: workspace, name: workspace, slug: workspace, createdAt: now })

        for (const person of [ada, cy]) {
          yield* db.insert(users).values({ id: person, name: person, email: `${person}@example.test` })
          yield* db.insert(members).values({
            id: `${person}-member`,
            organizationId: workspaceId,
            userId: person,
            role: 'owner',
            createdAt: now
          })
        }

        yield* db
          .insert(members)
          .values({ id: `${ada}-elsewhere`, organizationId: elsewhere, userId: ada, role: 'owner', createdAt: now })

        yield* deployKit

        const team = yield* as(ada).createTeam(workspaceId, { name: 'Stealth', key: 'STL' })
        yield* as(ada).updateTeam(workspaceId, team.id, { visibility: 'private' })

        ids.teamId = team.id
        ids.failed = yield* run({ status: 'failed', teamId: team.id })
        yield* failAgentStep(ids.failed, team.id)
        ids.expired = yield* run({ status: 'expired' })
        ids.completed = yield* run({ status: 'completed' })
        ids.other = yield* run({ status: 'failed', workspaceId: elsewhere })
      })
    )
  )

  afterAll(() => runtime.dispose())

  it.live(
    "builds a member's evidence from a failed agent Step and a Run expired before any Step, with no free text",
    () =>
      Effect.gen(function* () {
        const exit = yield* evidence(human(ada), [ids.failed, ids.expired])

        expect(exit).toStrictEqual(
          Exit.succeed({
            kitmanVersion: '0.12.3',
            failures: [
              { runId: ids.failed, stepKind: 'agent', harnessKind: 'codex', errorClass: 'StepFailed' },
              { runId: ids.expired, stepKind: 'none', harnessKind: 'none', errorClass: 'unknown' }
            ]
          })
        )

        const shown = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(exit)

        for (const leak of [
          secret,
          'secret-loop-name',
          '9.9.9',
          'private-model',
          'apps/api',
          '/srv/private',
          'Admission'
        ])
          expect(shown).not.toContain(leak)
      })
  )

  it.live('takes the newest failed Step when two failed within the same millisecond', () =>
    Effect.gen(function* () {
      const runId = yield* Effect.promise(() => runtime.runPromise(newestFailsWithinAMillisecond))
      const exit = yield* evidence(human(ada), [runId])

      expect(Exit.map(exit, ({ failures }) => failures[0]?.stepKind)).toStrictEqual(Exit.succeed('verify'))
    })
  )

  it.live("takes a Step kind from the Loop's Steps, never from an author's Activity named like a lent Step", () =>
    Effect.gen(function* () {
      const stepKindOf = (names: readonly string[]) =>
        Effect.gen(function* () {
          const runId = yield* Effect.promise(() => runtime.runPromise(failedActivities(names)))

          return Exit.map(yield* evidence(human(ada), [runId]), ({ failures }) => failures[0]?.stepKind)
        })

      expect(yield* stepKindOf(['compare/read-cache'])).toStrictEqual(Exit.succeed('none'))
      expect(yield* stepKindOf(['verify/checks', 'compare/read-cache'])).toStrictEqual(Exit.succeed('verify'))
      expect(yield* stepKindOf(['ask/approve', 'compare/revisions'])).toStrictEqual(Exit.succeed('verify'))
    })
  )

  it.live("builds a delegated agent's evidence as its person's, and a standalone agent's in its Workspace", () =>
    Effect.gen(function* () {
      const delegated: ActorContext = {
        actorType: 'delegated_agent',
        actorId: `${id}-tool`,
        delegatedByUserId: ada,
        toolName: 'claude-code',
        workspaceId
      }

      expect(Exit.isSuccess(yield* evidence(delegated, [ids.failed]))).toBe(true)

      const agent: ActorContext = { actorType: 'agent', actorId: `${id}-agent`, agentId: `${id}-agent`, workspaceId }
      expect(Exit.isSuccess(yield* evidence(agent, [ids.expired]))).toBe(true)

      const outsider: ActorContext = { ...agent, workspaceId: elsewhere }
      expect(refusal(yield* evidence(outsider, [ids.expired]))?.message).toBe(
        `Run ${ids.expired} is not one the sender can see`
      )
    })
  )

  it.live('refuses, naming why, a Run in a private Team the sender is not in, then takes it once they join', () =>
    Effect.gen(function* () {
      expect(refusal(yield* evidence(human(cy), [ids.expired, ids.failed]))).toEqual({
        reason: 'not_visible',
        message: `Run ${ids.failed} is not one the sender can see`
      })

      yield* as(ada).addTeamMember(workspaceId, ids.teamId, { userId: cy })

      expect(Exit.isSuccess(yield* evidence(human(cy), [ids.failed]))).toBe(true)
    })
  )

  it.live("refuses another Workspace's Run, one that did not end failed or expired, an unknown Run and none", () =>
    Effect.gen(function* () {
      const unknown = createId()

      expect(refusal(yield* evidence(human(ada), [ids.other]))?.message).toBe(
        `Run ${ids.other} is not in the sender's Workspace`
      )
      expect(refusal(yield* evidence(human(ada), [ids.completed]))?.message).toBe(
        `Run ${ids.completed} did not end failed or expired`
      )
      expect(refusal(yield* evidence(human(ada), [unknown]))?.message).toBe(
        `Run ${unknown} is not one the sender can see`
      )
      expect(refusal(yield* evidence(human(ada), []))?.message).toBe('Bug evidence needs at least one Run')
    })
  )
})
