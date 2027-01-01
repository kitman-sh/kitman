import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { canonicalSha256, createId, type TriggerIngress } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import type { JsonObject } from '@kitman/core/runtime-type'
import { TestFailure } from '@kitman/core/test-failure'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  changeRequests,
  changeRequestTasks,
  events as recordedEvents,
  members,
  missionDeliveryGrantActs,
  missionDeliveryGrants,
  missions,
  organizations,
  questions,
  releaseCommits,
  releases,
  repoBindings,
  runIntegrationBranches,
  runnerReplicas,
  runners,
  runs,
  stepAttempts,
  tasks,
  teamDeliverySettings,
  teams,
  users
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { seedTask, seedTeam } from '@kitman/db/test-tasks'
import type { Notifications } from '@kitman/tasks/application'
import { TasksLive } from '@kitman/tasks/infrastructure'
import { and, eq, inArray, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Option from 'effect/Option'
import * as Redacted from 'effect/Redacted'
import * as Result from 'effect/Result'
import { KitmanDb, KitmanDbLive } from './db'
import { deployedLoop } from './deployed-loop.test-support'
import { DeliveryGrantRequired } from './errors'
import { EventService, EventServiceLive, storeEventIn } from './event.service'
import { ExternalEffectLedgerLive } from './external-effect-ledger'
import {
  type EnqueueOutcome,
  ForgeWrites,
  HostEffects,
  HostEffectsLive,
  type MergeOutcome,
  type RunChangeRequests
} from './host-effect'
import { authorizeDeliveryActIn, settleEnqueuedGrantActOfEventIn } from './mission-delivery-grant'
import { intakeIn, ProgramEventsLive } from './program-events'
import { ProgramRunStore, ProgramRunStoreLive, type ProgramLease } from './program-run.store'
import { ReleaseHistories } from './release-records'
import { runSettledEventIn } from './run-events'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `mission-grant-merge-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const gatedTeam = `${id}-gated`

const autoTeam = `${id}-auto`

const person = `${id}-person`

const runnerId = `${id}-runner`

const replicaId = `${id}-replica`

const repoBindingId = `${id}-repo`

const otherRepoBindingId = `${id}-other-repo`

const head = 'a'.repeat(40)

const laterHead = 'b'.repeat(40)

const latestHead = 'c'.repeat(40)

const loops = ['conductor', 'plan'] as const

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())
  const times = { createdAt: now, updatedAt: now }

  yield* db.insert(organizations).values({ id: workspaceId, name: id, slug: workspaceId, createdAt: now })
  yield* db.insert(users).values({ id: person, name: 'Ada', email: `${person}@example.com` })
  yield* db
    .insert(members)
    .values({ id: `${person}-member`, organizationId: workspaceId, userId: person, createdAt: now })
  yield* seedTeam(db, { workspaceId, teamId: gatedTeam, key: 'GAT' })
  yield* seedTeam(db, { workspaceId, teamId: autoTeam, key: 'AUT' })

  for (const [binding, name] of [
    [repoBindingId, 'platform'],
    [otherRepoBindingId, 'site']
  ] as const)
    yield* db.insert(repoBindings).values({
      id: binding,
      workspaceId,
      provider: 'gitlab',
      host: 'gitlab.com',
      owner: id,
      name,
      defaultTargetBranch: 'main',
      ...times
    })

  for (const [teamId, delivery] of [
    [gatedTeam, 'gated'],
    [autoTeam, 'auto']
  ] as const)
    yield* db
      .insert(teamDeliverySettings)
      .values({ teamId, workspaceId, delivery, defaultRepoBindingId: repoBindingId })
      .onConflictDoUpdate({
        target: teamDeliverySettings.teamId,
        set: { delivery, defaultRepoBindingId: repoBindingId }
      })

  yield* db.insert(agentHosts).values({ id: `${id}-host`, ...times })
  yield* db.insert(agents).values({
    id: `${id}-agent`,
    name: 'runner',
    hostId: `${id}-host`,
    mode: 'autonomous',
    publicKey: '{}',
    metadata: encodeJsonStringSync({ workspaceId, runnerId }),
    ...times
  })
  yield* db.insert(runners).values({
    id: runnerId,
    workspaceId,
    agentIdentityId: `${id}-agent`,
    scopeKind: 'workspace',
    teamAccessMode: 'all',
    name: 'fleet',
    status: 'active',
    capabilitiesJson: {
      harnesses: [],
      configWriters: [],
      sandboxBackends: [],
      deliveryTools: [],
      bun: { available: true },
      secretProviderTypes: [],
      resourceLimits: {}
    },
    lastHeartbeatAt: now,
    ...times
  })
  yield* db.insert(runnerReplicas).values({
    id: replicaId,
    workspaceId,
    runnerId,
    name: replicaId,
    status: 'active',
    healthStatus: 'healthy',
    drainState: 'accepting',
    capacityJson: {},
    lastHeartbeatAt: now,
    ...times
  })

  for (const loop of loops)
    yield* deployedLoop({
      workspaceId,
      digest: digestSha256(`${id}:${loop}`, 'hex'),
      loopSlug: loop,
      manifest: { id: loop, capabilities: ['ask', 'merge_change_request', 'read_change_request'], checkout: 'none' },
      bundle: loop
    })
})

type ForgeBehaviour = {
  merge: MergeOutcome | undefined
  enqueue: EnqueueOutcome
  /** The forge does the write, then the connection closes before it answers. */
  loseResponse: boolean
  /** The connection closes before the write reaches the forge. */
  unreached: boolean
  /** What happens once the forge took an entry into its merge queue, before it answers. */
  onceQueued: Effect.Effect<void>
}

/** A forge that merges and enqueues what it is told to, looking at Kitman's acts as each write reaches it. */
const forge = (seen: Effect.Effect<void, Error>) => {
  const merged = new Map<string, string>()
  const queued = new Set<string>()
  const writes: string[] = []

  const behaviour: ForgeBehaviour = {
    merge: undefined,
    enqueue: { status: 'queued' },
    loseResponse: false,
    unreached: false,
    onceQueued: Effect.void
  }

  const lost = new TestFailure({ message: 'The connection closed before the forge answered' })

  const unused = () => Effect.die(new Error('This test merges and enqueues alone'))

  const requests: RunChangeRequests = {
    adapterVersion: 'gitlab.v1',
    accountScopeDigest: digestSha256(id, 'hex'),
    repositoryId: Effect.succeed('42'),
    merge: ({ number }) =>
      Effect.gen(function* () {
        if (behaviour.unreached) return yield* lost
        yield* seen
        writes.push(`merge ${number}`)

        if (behaviour.merge !== undefined) return behaviour.merge
        const revision = `merged-${number}`

        merged.set(number, revision)

        return behaviour.loseResponse ? yield* lost : { status: 'merged' as const, revision }
      }),
    findMerge: ({ number }) =>
      Effect.sync(() => {
        const revision = merged.get(number)

        return revision === undefined ? null : { revision }
      }),
    enqueue: ({ number }) =>
      Effect.gen(function* () {
        yield* seen
        writes.push(`enqueue ${number}`)

        if (behaviour.enqueue.status === 'queued') queued.add(number)
        yield* behaviour.onceQueued

        return behaviour.loseResponse ? yield* lost : behaviour.enqueue
      }),
    dequeue: ({ number }) => Effect.sync(() => ({ status: queued.delete(number) ? 'dequeued' : 'left' })),
    mergeQueue: ({ number }) => Effect.sync(() => ({ available: true, queued: queued.has(number), draft: false })),
    pipeline: () => Effect.succeed({ head, jobs: [] }),
    parents: () => Effect.succeed([]),
    contains: () => Effect.succeed(false),
    changedFiles: unused,
    diffStat: unused,
    filesAt: unused,
    textAt: unused,
    describe: unused,
    open: unused,
    find: unused,
    rewrite: unused,
    close: unused,
    rerunFailed: unused,
    rerunAt: unused,
    deleteBranch: unused,
    branchHead: unused,
    ensureBranch: unused,
    openBetween: unused,
    includes: unused,
    pipelineAt: unused,
    checksRequired: unused,
    requiredChecks: unused,
    unsignedCommits: unused,
    checksAt: unused,
    reviewThreads: unused,
    openBy: unused
  }

  return {
    merged,
    queued,
    writes,
    behaviour,
    layer: Layer.succeed(ForgeWrites)({
      comments: unused,
      changeRequests: () => Effect.succeed(requests),
      releases: unused,
      configuration: unused
    })
  }
}

contract("a merge in a Mission, held to the Mission's delivery grant", () => {
  /** The outcomes of every act as each forge write saw them, in a transaction of its own. */
  const seenByForge: string[][] = []

  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })
  const database = Layer.merge(KitmanDbLive, TasksLive).pipe(Layer.provide(client))
  const outside = ManagedRuntime.make(database)

  const outcomesNow = Effect.flatMap(KitmanDb, db =>
    db
      .select({ outcome: missionDeliveryGrantActs.outcome, missionId: missionDeliveryGrantActs.missionId })
      .from(missionDeliveryGrantActs)
      .where(
        and(eq(missionDeliveryGrantActs.workspaceId, workspaceId), eq(missionDeliveryGrantActs.outcome, 'started'))
      )
  )

  const host = forge(
    Effect.promise(() => outside.runPromise(outcomesNow)).pipe(
      Effect.map(started => void seenByForge.push(started.map(({ missionId }) => missionId)))
    )
  )

  const events = EventServiceLive.pipe(
    Layer.provide(Layer.mergeAll(ProgramEventsLive.pipe(Layer.provide(database)), database))
  )

  const runtime = ManagedRuntime.make(
    Layer.provideMerge(
      HostEffectsLive,
      Layer.mergeAll(
        Layer.provideMerge(ProgramRunStoreLive, database),
        ExternalEffectLedgerLive.pipe(Layer.provide(database)),
        host.layer,
        events,
        Layer.succeed(ReleaseHistories)({
          of: () => Effect.fail(new TestFailure({ message: 'A merge reads no history' }))
        })
      )
    )
  )

  const run = <A, E>(
    effect: Effect.Effect<A, E, ProgramRunStore | HostEffects | KitmanDb | EventService | Notifications>
  ) => Effect.promise(() => runtime.runPromise(effect))

  const inDb = <A, E>(use: (db: KitmanDb['Service']) => Effect.Effect<A, E>) => run(Effect.flatMap(KitmanDb, use))

  beforeAll(() => runtime.runPromise(seed))

  afterAll(() => Promise.all([runtime.dispose(), outside.dispose()]))

  type RunInsert = typeof runs.$inferInsert

  const missionOf = (values: Partial<typeof missions.$inferInsert> = {}) =>
    Effect.gen(function* () {
      const missionId = createId()

      yield* inDb(db =>
        db.insert(missions).values({
          id: missionId,
          workspaceId,
          name: missionId,
          status: 'active',
          releaseTrigger: 'manual',
          ...values
        })
      )

      return missionId
    })

  const grantOf = (missionId: string, values: Partial<typeof missionDeliveryGrants.$inferInsert> = {}) =>
    Effect.gen(function* () {
      const grantId = createId()

      yield* inDb(db =>
        db.insert(missionDeliveryGrants).values({
          id: grantId,
          workspaceId,
          missionId,
          ceiling: 'merge',
          grantedByUserId: person,
          grantedAt: toDate(wallClockMillis() - 60_000),
          ...values
        })
      )

      return grantId
    })

  const revoke = (grantId: string) =>
    inDb(db =>
      db
        .update(missionDeliveryGrants)
        .set({ revokedAt: toDate(wallClockMillis()), revokedReason: 'Changed my mind' })
        .where(eq(missionDeliveryGrants.id, grantId))
    )

  let numbered = 0

  const changeRequestOf = (values: Partial<typeof changeRequests.$inferInsert> = {}) =>
    Effect.gen(function* () {
      const changeRequestId = createId()
      const number = String(++numbered)
      const now = toDate(wallClockMillis())

      yield* inDb(db =>
        db.insert(changeRequests).values({
          id: changeRequestId,
          workspaceId,
          teamId: gatedTeam,
          repoBindingId,
          provider: 'gitlab',
          host: 'gitlab.com',
          owner: id,
          repositoryName: 'platform',
          providerRepositoryId: '42',
          url: `https://gitlab.com/acme/platform/-/merge_requests/${number}`,
          externalId: number,
          title: 'Fix the cache key',
          sourceBranch: `fix/${number}`,
          targetBranch: 'main',
          status: 'open',
          lastObservedAt: now,
          createdByActorType: 'human',
          createdByActorId: person,
          ...values
        })
      )

      return { changeRequestId, number }
    })

  const runRow = (runId: string) =>
    Effect.map(
      inDb(db => db.select().from(runs).where(eq(runs.id, runId))),
      ([row]) => {
        if (row === undefined) throw new Error(`No Run ${runId}`)

        return row
      }
    )

  /** A Run as admission makes one, of a Mission when given, under a lease of its program. */
  const leased = (
    options: {
      readonly missionId?: string | undefined
      readonly loop?: (typeof loops)[number]
      readonly teamId?: string
      readonly input?: JsonObject
      readonly actorType?: 'human' | 'delegated_agent'
      readonly values?: Partial<RunInsert>
    } = {}
  ) =>
    Effect.gen(function* () {
      const teamId = options.teamId ?? gatedTeam

      const claimed = yield* run(
        Effect.gen(function* () {
          const store = yield* ProgramRunStore

          const admitted = yield* store.admit({
            workspaceId,
            teamId,
            loop: options.loop ?? 'conductor',
            input: options.input ?? {},
            actor: { actorType: options.actorType ?? 'human', actorId: person },
            requestedByUserId: person,
            ...(options.missionId === undefined ? undefined : { missionId: options.missionId })
          })

          for (let tries = 0; tries < 20; tries++) {
            const work = yield* store.claimOrchestration({
              workspaceId,
              teamIds: [teamId],
              runnerId,
              runnerReplicaId: replicaId,
              capacitySlot: createId(),
              idempotencyKey: createId(),
              leaseDurationSeconds: 60
            })

            if (work === undefined) break
            const lease: ProgramLease = { workUnitId: work.id, ...work.lease }

            if (work.runId === admitted.id) return { runId: admitted.id, lease }
            yield* store.suspend(lease)
          }

          return yield* Effect.die(`no orchestration for ${admitted.id}`)
        })
      )

      const { values } = options

      if (values !== undefined) yield* inDb(db => db.update(runs).set(values).where(eq(runs.id, claimed.runId)))

      return claimed
    })

  /** Another Run like `runId`'s, which no Runner works. */
  const runBeside = (runId: string, values: Partial<RunInsert>) =>
    Effect.gen(function* () {
      const besideId = createId()
      const row = yield* runRow(runId)

      yield* inDb(db =>
        db.insert(runs).values({ ...row, id: besideId, startKey: null, status: 'blocked', claimable: false, ...values })
      )

      return besideId
    })

  type Link = { readonly loopId: string; readonly input: JsonObject; readonly values?: Partial<RunInsert> }

  /**
   * Puts a leased Run below the Runs `above`, its parent first. The topmost keeps how it was started, as admission
   * recorded it; those below are Child Runs.
   */
  const below = (runId: string, above: readonly Link[]) =>
    Effect.gen(function* () {
      const started = yield* runRow(runId)
      let childId = runId
      const ancestors: string[] = []

      for (const { loopId, input, values } of above) {
        const parentId = yield* runBeside(runId, {
          loopId,
          inputJson: input,
          parentRunId: null,
          contextJson: started.contextJson,
          ...values
        })

        yield* inDb(db =>
          db
            .update(runs)
            .set({
              parentRunId: parentId,
              startedByRunId: null,
              ...(started.contextJson === null
                ? undefined
                : {
                    contextJson: { ...started.contextJson, startedBy: { kind: 'run', runId: parentId, attended: true } }
                  })
            })
            .where(eq(runs.id, childId))
        )
        ancestors.push(parentId)
        childId = parentId
      }

      return ancestors
    })

  /** Has `runId` started by a PM's Run, as `startRun` admits one: for the person it works for, who gave no Input. */
  const byPm = (runId: string) =>
    Effect.gen(function* () {
      const row = yield* runRow(runId)
      const pmId = yield* runBeside(runId, { loopId: 'pm-mission', inputJson: {}, parentRunId: null })
      const { inputGivenBy: _, ...metadata } = row.triggerJson.metadata

      if (row.contextJson === null) throw new Error('The Run has no context')
      const { contextJson } = row

      yield* inDb(db =>
        db
          .update(runs)
          .set({
            startedByRunId: pmId,
            contextJson: { ...contextJson, startedBy: { kind: 'run', runId: pmId, attended: true } },
            triggerJson: { ...row.triggerJson, metadata: { ...metadata, requestedByUserId: person } }
          })
          .where(eq(runs.id, runId))
      )

      return pmId
    })

  type Approval = {
    readonly step: string
    readonly value: string
    readonly prompt?: string
    readonly head?: string
    readonly by?: Partial<NonNullable<(typeof questions.$inferSelect)['answerJson']>>
  }

  /** A Question of `runId` a signed-in person answered, unless `by` says who did. */
  const answered = (runId: string, { step, value, prompt, head: shown, by }: Approval) =>
    inDb(db =>
      db.insert(questions).values({
        id: createId(),
        workspaceId,
        teamId: gatedTeam,
        runId,
        stepKey: step,
        waitId: createId(),
        prompt: prompt ?? 'Merge now?',
        deferredName: createId(),
        responderPolicyJson: { eligibleMemberIds: [person], allowWorkspaceAdmins: true },
        ...(shown === undefined ? undefined : { evidenceJson: { head: shown } }),
        status: 'answered',
        answerJson: {
          value,
          answeredAt: toDate(wallClockMillis()).toISOString(),
          idempotencyKey: createId(),
          ...(by ?? { answeredByUserId: person })
        }
      })
    )

  /** A base sync Step of `runId` that merged the target into `from` and pushed `pushed`. */
  const synced = (runId: string, step: string, from: string, pushed: string) =>
    inDb(db =>
      db.insert(stepAttempts).values({
        id: createId(),
        workspaceId,
        teamId: gatedTeam,
        runId,
        stepKey: step,
        sequence: 0,
        required: true,
        attempt: 1,
        status: 'completed',
        inputManifestJson: {
          manifestVersion: 1,
          assembledAt: toDate(wallClockMillis()).toISOString(),
          entries: []
        },
        executionJson: { agent: { id: 'implementer' }, metadata: {} },
        deferredName: `sync/${step}`,
        checkout: 'write',
        completedAt: toDate(wallClockMillis()),
        createdAt: toDate(wallClockMillis()),
        updatedAt: toDate(wallClockMillis()),
        submittedOutputJson: {
          status: 'merged',
          settled: [],
          catchUp: { from, head: pushed, conflicted: [], rewritten: [], changed: [], truncated: false }
        }
      })
    )

  type Merge = { readonly changeRequestId: string; readonly head?: string; readonly step?: string }

  const mergeWith = (lease: ProgramLease, { changeRequestId, head: at = head, step = 'landed/merge' }: Merge) =>
    run(
      Effect.result(Effect.flatMap(HostEffects, effects => effects.merge(lease, { step, changeRequestId, head: at })))
    )

  const enqueueWith = (lease: ProgramLease, { changeRequestId, head: at = head, step = 'queued/enqueue' }: Merge) =>
    run(
      Effect.result(Effect.flatMap(HostEffects, effects => effects.enqueue(lease, { step, changeRequestId, head: at })))
    )

  const actsOf = (missionId: string) =>
    inDb(db =>
      db
        .select()
        .from(missionDeliveryGrantActs)
        .where(eq(missionDeliveryGrantActs.missionId, missionId))
        .orderBy(missionDeliveryGrantActs.actedAt)
    )

  const failureOf = <A, E>(result: Result.Result<A, E>) => Option.getOrUndefined(Result.getFailure(result))

  const expectRefused = <A, E>(
    result: Result.Result<A, E>,
    why = "needs a person's approval or a live delivery grant"
  ) => {
    const refused = failureOf(result)

    expect(refused).toBeInstanceOf(DeliveryGrantRequired)
    expect(refused).toMatchObject({ code: 'DeliveryGrantRequired', message: expect.stringContaining(why) })
  }

  /** The merge reached the forge and nothing was recorded of any grant. */
  const expectNoGrantNeeded = (missionId: string, result: Effect.Success<ReturnType<typeof mergeWith>>) =>
    Effect.gen(function* () {
      expect(result).toMatchObject({ success: { status: 'merged' } })
      expect(yield* actsOf(missionId)).toEqual([])
    })

  describe('under a live grant', () => {
    it.effect('records the act before the forge merges, and how it ended', () =>
      Effect.gen(function* () {
        const missionId = yield* missionOf()
        const grantId = yield* grantOf(missionId)
        const { changeRequestId, number } = yield* changeRequestOf()
        const { runId, lease } = yield* leased({ missionId })

        const result = yield* mergeWith(lease, { changeRequestId })

        expect(result).toMatchObject({ success: { status: 'merged', revision: `merged-${number}` } })
        expect(seenByForge.at(-1)).toContain(missionId)
        expect(yield* actsOf(missionId)).toEqual([
          expect.objectContaining({
            grantId,
            runId,
            stepKey: 'landed/merge',
            act: 'merge',
            outcome: 'merged',
            repoBindingId,
            changeRequestId,
            revision: `merged-${number}`
          })
        ])
      })
    )

    it.effect.each([
      [{ status: 'conflict', reason: 'behind' }, 'behind'],
      [{ status: 'moved', head: laterHead }, laterHead]
    ] as const)('records as failed a merge the forge answers with %o', ([outcome, detail]) =>
      Effect.gen(function* () {
        const missionId = yield* missionOf()

        yield* grantOf(missionId)

        const { changeRequestId } = yield* changeRequestOf()
        const { lease } = yield* leased({ missionId })

        host.behaviour.merge = outcome
        yield* mergeWith(lease, { changeRequestId })
        host.behaviour.merge = undefined

        expect(yield* actsOf(missionId)).toMatchObject([
          { outcome: 'failed', revision: null, detail: expect.stringContaining(detail) }
        ])
      })
    )

    it.effect('settles a merge whose answer was lost once the ledger finds it, even with the grant gone by then', () =>
      Effect.gen(function* () {
        const missionId = yield* missionOf()
        const grantId = yield* grantOf(missionId)
        const { changeRequestId, number } = yield* changeRequestOf()
        const { lease } = yield* leased({ missionId })

        host.behaviour.loseResponse = true
        const lost = yield* mergeWith(lease, { changeRequestId })
        host.behaviour.loseResponse = false

        expect(failureOf(lost)).toMatchObject({ code: 'effect_unconfirmed' })
        expect(yield* actsOf(missionId)).toMatchObject([{ outcome: 'started' }])
        yield* revoke(grantId)

        const writes = host.writes.length

        expect(yield* mergeWith(lease, { changeRequestId })).toMatchObject({ success: { status: 'merged' } })
        expect(host.writes.length).toBe(writes)
        expect(yield* actsOf(missionId)).toMatchObject([{ outcome: 'merged', grantId, revision: `merged-${number}` }])
      })
    )

    it.effect('settles a merge whose answer was lost when a person approved its retry', () =>
      Effect.gen(function* () {
        const missionId = yield* missionOf()
        const grantId = yield* grantOf(missionId)
        const { changeRequestId, number } = yield* changeRequestOf()
        const { runId, lease } = yield* leased({ missionId, input: { changeRequestId } })

        host.behaviour.loseResponse = true
        yield* mergeWith(lease, { changeRequestId })
        host.behaviour.loseResponse = false
        yield* revoke(grantId)
        yield* answered(runId, { step: 'merge', value: 'Merge', head })

        expect(yield* mergeWith(lease, { changeRequestId })).toMatchObject({ success: { status: 'merged' } })
        expect(yield* actsOf(missionId)).toMatchObject([{ outcome: 'merged', grantId, revision: `merged-${number}` }])
      })
    )

    it.effect('refuses the retry of a merge that never reached the forge once the grant is gone', () =>
      Effect.gen(function* () {
        const missionId = yield* missionOf()
        const grantId = yield* grantOf(missionId)
        const { changeRequestId } = yield* changeRequestOf()
        const { lease } = yield* leased({ missionId })

        host.behaviour.unreached = true
        yield* mergeWith(lease, { changeRequestId })
        host.behaviour.unreached = false
        yield* revoke(grantId)

        const writes = host.writes.length

        expectRefused(yield* mergeWith(lease, { changeRequestId }), 'revoked')
        expect(host.writes.length).toBe(writes)
        expect(yield* actsOf(missionId)).toMatchObject([{ outcome: 'refused', grantId }])
      })
    )

    it.effect.each([
      [{ status: 'queued' }, { outcome: 'enqueued' }],
      [
        { status: 'moved', head: laterHead },
        { outcome: 'failed', detail: expect.stringContaining(laterHead) }
      ],
      [
        { status: 'refused', reason: 'Checks are pending' },
        { outcome: 'refused', detail: 'Checks are pending' }
      ]
    ] as const)('records an enqueue the forge answers with %o', ([outcome, act]) =>
      Effect.gen(function* () {
        const missionId = yield* missionOf()
        const grantId = yield* grantOf(missionId)
        const { changeRequestId } = yield* changeRequestOf()
        const { lease } = yield* leased({ missionId })

        host.behaviour.enqueue = outcome
        const result = yield* enqueueWith(lease, { changeRequestId })
        host.behaviour.enqueue = { status: 'queued' }

        expect(result).toMatchObject({ success: outcome })
        expect(seenByForge.at(-1)).toContain(missionId)
        expect(yield* actsOf(missionId)).toMatchObject([{ act: 'merge', stepKey: 'queued/enqueue', grantId, ...act }])
      })
    )

    it.effect('lets a refused Step merge once a grant is given', () =>
      Effect.gen(function* () {
        const missionId = yield* missionOf()
        const { changeRequestId } = yield* changeRequestOf()
        const { lease } = yield* leased({ missionId })

        expectRefused(yield* mergeWith(lease, { changeRequestId }))

        const grantId = yield* grantOf(missionId)

        yield* mergeWith(lease, { changeRequestId })
        expect(yield* actsOf(missionId)).toMatchObject([{ outcome: 'merged', grantId, detail: null }])
      })
    )
  })

  describe("another Mission's work, under a live grant", () => {
    const taskOf = (missionId: string | null, teamId = gatedTeam) =>
      Effect.gen(function* () {
        const taskId = createId()
        const number = ++numbered
        const key = teamId === gatedTeam ? 'GAT' : 'AUT'

        yield* inDb(db =>
          Effect.gen(function* () {
            yield* seedTask(db, {
              id: taskId,
              workspaceId,
              teamId,
              key,
              number,
              title: `${key}-${number}`,
              state: 'Done'
            })
            yield* db.update(tasks).set({ missionId }).where(eq(tasks.id, taskId))
          })
        )

        return taskId
      })

    const delivering = (
      taskIds: readonly string[],
      values: Partial<typeof changeRequests.$inferInsert> = {},
      unlinkedAt: Date | null = null
    ) =>
      Effect.gen(function* () {
        const changeRequest = yield* changeRequestOf(values)

        if (taskIds.length > 0)
          yield* inDb(db =>
            db.insert(changeRequestTasks).values(
              taskIds.map(taskId => ({
                changeRequestId: changeRequest.changeRequestId,
                taskId,
                workspaceId,
                linkedByActorType: 'agent' as const,
                linkedByActorId: 'run:build',
                unlinkedAt
              }))
            )
          )

        return changeRequest
      })

    const mergedInto = (
      targetBranch: string,
      minutesAgo: number,
      { taskIds = [], ...values }: Partial<typeof changeRequests.$inferInsert> & { readonly taskIds?: string[] } = {}
    ) =>
      delivering(taskIds, {
        targetBranch,
        status: 'merged',
        mergeRevision: createId(),
        mergedAt: toDate(wallClockMillis() - minutesAgo * 60_000),
        ...values
      })

    const granted = Effect.gen(function* () {
      const missionId = yield* missionOf()

      yield* grantOf(missionId)

      return { missionId, ...(yield* leased({ missionId })) }
    })

    const merges = (lease: ProgramLease, merge: Merge) =>
      Effect.map(mergeWith(lease, merge), result => expect(result).toMatchObject({ success: { status: 'merged' } }))

    it.effect('is refused a merge and an enqueue before the forge, though its own work comes along', () =>
      Effect.gen(function* () {
        const { missionId, lease } = yield* granted
        const theirs = yield* missionOf({ name: 'Billing' })
        const hidden = yield* missionOf({ name: 'Secret', visibility: 'private' })

        const changeRequest = yield* delivering([
          yield* taskOf(missionId),
          yield* taskOf(theirs),
          yield* taskOf(hidden)
        ])

        const writes = host.writes.length
        const refused = yield* mergeWith(lease, changeRequest)

        expectRefused(refused, '1 in the Mission "Billing"')
        expectRefused(refused, '1 in another Mission')
        expect(failureOf(refused)?.message).not.toContain('Secret')
        expectRefused(yield* enqueueWith(lease, changeRequest), '1 in the Mission "Billing"')
        expect(host.writes.length).toBe(writes)
        expect(yield* actsOf(missionId)).toMatchObject([
          { stepKey: 'landed/merge', outcome: 'refused' },
          { stepKey: 'queued/enqueue', outcome: 'refused' }
        ])
      })
    )

    it.effect('merges once a person says so', () =>
      Effect.gen(function* () {
        const { missionId } = yield* granted
        const changeRequest = yield* delivering([yield* taskOf(yield* missionOf())])
        const { runId, lease } = yield* leased({ missionId, input: { changeRequestId: changeRequest.changeRequestId } })

        yield* answered(runId, { step: 'merge-grant-fallback', value: 'Merge', head })
        yield* expectNoGrantNeeded(missionId, yield* mergeWith(lease, changeRequest))
      })
    )

    it.effect("does not hold back the Mission's own Tasks, or one unlinked since", () =>
      Effect.gen(function* () {
        const { missionId, lease } = yield* granted

        yield* merges(lease, yield* delivering([yield* taskOf(missionId)]))
        yield* merges(lease, {
          ...(yield* delivering([yield* taskOf(yield* missionOf())], {}, toDate(wallClockMillis()))),
          step: 'unlinked/merge'
        })
      })
    )

    it.effect("holds a Task in no Mission back unless its Team's own merges wait for nobody", () =>
      Effect.gen(function* () {
        const { lease } = yield* granted

        yield* merges(lease, yield* delivering([yield* taskOf(null, autoTeam)]))
        expectRefused(
          yield* mergeWith(lease, { ...(yield* delivering([yield* taskOf(null)])), step: 'loose/merge' }),
          '1 in no Mission'
        )
      })
    )

    it.effect('is refused when only the branch that lands carries it, directly or through another', () =>
      Effect.gen(function* () {
        const { lease } = yield* granted
        const theirs = yield* missionOf({ name: 'Search' })
        const landing = `mission/${createId()}`
        const epic = `epic/${createId()}`

        yield* mergedInto(epic, 30, { taskIds: [yield* taskOf(theirs)] })
        expectRefused(
          yield* mergeWith(lease, { ...(yield* changeRequestOf({ sourceBranch: epic })), step: 'epic/merge' }),
          '1 in the Mission "Search"'
        )

        yield* mergedInto(landing, 20, { sourceBranch: epic })
        expectRefused(
          yield* mergeWith(lease, yield* changeRequestOf({ sourceBranch: landing })),
          '1 in the Mission "Search"'
        )
      })
    )

    it.effect('does not count what the target branch has already, a revert, a fork or another repository', () =>
      Effect.gen(function* () {
        const { missionId, lease } = yield* granted
        const theirs = yield* taskOf(yield* missionOf())
        const shared = `develop/${createId()}`

        yield* mergedInto(shared, 50, { taskIds: [theirs] })
        yield* mergedInto('main', 40, { sourceBranch: shared })
        yield* mergedInto(shared, 30, { taskIds: [yield* taskOf(missionId)] })
        yield* mergedInto(shared, 20, { taskIds: [theirs], revertedAt: toDate(wallClockMillis()) })
        yield* mergedInto(shared, 20, { taskIds: [theirs], repoBindingId: otherRepoBindingId })
        yield* merges(lease, yield* changeRequestOf({ sourceBranch: shared }))

        const reused = `fix/${createId()}`

        yield* mergedInto(reused, 10, { taskIds: [theirs] })
        yield* merges(lease, {
          ...(yield* changeRequestOf({ sourceBranch: reused, providerMetadataJson: { forked: true } })),
          step: 'fork/merge'
        })
      })
    )
  })

  describe('without a live grant', () => {
    const refusals: readonly (readonly [
      string,
      Partial<typeof missions.$inferInsert>,
      Partial<typeof missionDeliveryGrants.$inferInsert> | undefined
    ])[] = [
      ['has no delivery grant', {}, undefined],
      ['was revoked', {}, { revokedAt: toDate(wallClockMillis() - 1_000) }],
      ['has expired', {}, { expiresAt: toDate(wallClockMillis() - 1_000) }],
      ['is completed', { status: 'completed' }, {}],
      ['is canceled', { status: 'canceled' }, {}]
    ]

    it.effect.each(refusals)('refuses, before the forge, what %s', ([why, mission, grant]) =>
      Effect.gen(function* () {
        const missionId = yield* missionOf(mission)

        if (grant !== undefined) yield* grantOf(missionId, grant)

        const { changeRequestId } = yield* changeRequestOf()
        const { lease } = yield* leased({ missionId })
        const writes = host.writes.length

        expectRefused(yield* mergeWith(lease, { changeRequestId }), why)
        expectRefused(yield* enqueueWith(lease, { changeRequestId }), why)
        expect(host.writes.length).toBe(writes)

        expect(yield* actsOf(missionId)).toMatchObject([
          { stepKey: 'landed/merge', outcome: 'refused', grantId: null, detail: expect.stringContaining(why) },
          { stepKey: 'queued/enqueue', outcome: 'refused', grantId: null }
        ])
      })
    )

    it.effect('names the live grant that goes no further than the act needs', () =>
      Effect.gen(function* () {
        const missionId = yield* missionOf()
        const grantId = yield* grantOf(missionId)
        const { runId } = yield* leased({ missionId })
        const row = yield* runRow(runId)

        const refused = yield* inDb(db =>
          db.transaction(tx =>
            Effect.result(authorizeDeliveryActIn(tx, { run: row, act: 'tag', stepKey: 'publish', tag: 'v1.0.0' }))
          )
        )

        expectRefused(refused, 'goes up to merge, not tag')
        expect(yield* actsOf(missionId)).toMatchObject([{ act: 'tag', tag: 'v1.0.0', outcome: 'refused', grantId }])
      })
    )

    it.effect('merges for a Run in no Mission', () =>
      Effect.gen(function* () {
        const { changeRequestId } = yield* changeRequestOf()
        const { lease } = yield* leased()

        expect(yield* mergeWith(lease, { changeRequestId })).toMatchObject({ success: { status: 'merged' } })
      })
    )

    it.effect('merges for a Team in full auto, under a manual release trigger too', () =>
      Effect.gen(function* () {
        const missionId = yield* missionOf()
        const { changeRequestId } = yield* changeRequestOf({ teamId: autoTeam })
        const { lease } = yield* leased({ missionId, teamId: autoTeam })

        yield* expectNoGrantNeeded(missionId, yield* mergeWith(lease, { changeRequestId }))
      })
    )

    it.effect("merges into the Mission's own branch, and into no other but the default under a manual trigger", () =>
      Effect.gen(function* () {
        const missionId = yield* missionOf({ targetBranch: 'mission/next' })
        const { lease } = yield* leased({ missionId })
        const own = yield* changeRequestOf({ targetBranch: 'mission/next' })
        const other = yield* changeRequestOf({ targetBranch: 'live/1.x' })

        yield* expectNoGrantNeeded(missionId, yield* mergeWith(lease, own))
        expectRefused(yield* mergeWith(lease, { ...other, step: 'other/merge' }))
      })
    )

    it.effect('holds a merge into the default branch to a grant though the Mission names it as its own', () =>
      Effect.gen(function* () {
        const missionId = yield* missionOf({ targetBranch: 'main' })
        const { lease } = yield* leased({ missionId })

        expectRefused(yield* mergeWith(lease, yield* changeRequestOf()))
      })
    )

    it.effect('merges into any branch but the default when releases are not manual', () =>
      Effect.gen(function* () {
        const missionId = yield* missionOf({ releaseTrigger: 'mission' })
        const { lease } = yield* leased({ missionId })

        yield* expectNoGrantNeeded(
          missionId,
          yield* mergeWith(lease, yield* changeRequestOf({ targetBranch: 'live/1.x' }))
        )
        expectRefused(yield* mergeWith(lease, { ...(yield* changeRequestOf()), step: 'default/merge' }))
      })
    )

    const integrates = (runId: string, branch: string, binding = repoBindingId) =>
      inDb(db =>
        db
          .insert(runIntegrationBranches)
          .values({ id: createId(), workspaceId, runId, repoBindingId: binding, branch, baseBranch: 'main' })
      )

    it.effect("merges into a plan's integration branch for the plan and its Conductor, on that repository alone", () =>
      Effect.gen(function* () {
        const missionId = yield* missionOf()
        const branch = `plan/${createId()}`
        const plan = yield* leased({ missionId, loop: 'plan' })

        yield* integrates(plan.runId, branch)
        yield* expectNoGrantNeeded(
          missionId,
          yield* mergeWith(plan.lease, yield* changeRequestOf({ targetBranch: branch }))
        )

        const conductor = yield* leased({ missionId, input: { merge: true } })
        const [parent] = yield* below(conductor.runId, [{ loopId: 'plan', input: {} }])
        const childBranch = `plan/${createId()}`

        yield* integrates(parent ?? '', childBranch)
        yield* expectNoGrantNeeded(
          missionId,
          yield* mergeWith(conductor.lease, yield* changeRequestOf({ targetBranch: childBranch }))
        )

        const elsewhere = yield* changeRequestOf({ targetBranch: childBranch, repoBindingId: otherRepoBindingId })
        const unrelated = yield* changeRequestOf({ targetBranch: branch })

        expectRefused(yield* mergeWith(conductor.lease, { ...elsewhere, step: 'elsewhere/merge' }))
        expectRefused(yield* mergeWith(conductor.lease, { ...unrelated, step: 'unrelated/merge' }))
      })
    )
  })

  describe('told to merge', () => {
    const told = { merge: true }

    const chains: readonly (readonly [string, readonly string[], string])[] = [
      ['Conductor', [], 'main'],
      ['Land, then Conductor', ['land'], 'main'],
      ['Land epic, then Conductor', ['land-epic'], 'main'],
      ['Backport, then Conductor', ['backport'], 'live/1.x'],
      ['Conductor, then Backport, then Conductor', ['backport', 'conductor'], 'live/1.x'],
      ['Land, then Conductor, then Backport, then Conductor', ['backport', 'conductor', 'land'], 'live/1.x']
    ]

    const chained = (above: readonly string[], actorType: 'human' | 'delegated_agent', starts?: 'pm') =>
      Effect.gen(function* () {
        const missionId = yield* missionOf()
        const conductor = yield* leased({ missionId, input: told, actorType })

        const ancestors = yield* below(
          conductor.runId,
          above.map(loopId => ({ loopId, input: told }))
        )

        const root = ancestors.at(-1) ?? conductor.runId

        if (starts === 'pm') yield* byPm(root)

        return { missionId, ...conductor, root: yield* runRow(root) }
      })

    it.effect.each(chains)('merges for a person who started %s', ([, above, targetBranch]) =>
      Effect.gen(function* () {
        const { missionId, lease, root } = yield* chained(above, 'human')

        expect(root.triggerJson.metadata).toMatchObject({ inputGivenBy: person })
        yield* expectNoGrantNeeded(missionId, yield* mergeWith(lease, yield* changeRequestOf({ targetBranch })))
      })
    )

    it.effect.each(chains)('holds a PM that started %s to the grant', ([, above, targetBranch]) =>
      Effect.gen(function* () {
        const { lease, root } = yield* chained(above, 'human', 'pm')

        expect(root.triggerJson.metadata).toMatchObject({ requestedByUserId: person })
        expectRefused(yield* mergeWith(lease, yield* changeRequestOf({ targetBranch })))
      })
    )

    it.effect.each(chains)("holds a person's agent that started %s to the grant", ([, above, targetBranch]) =>
      Effect.gen(function* () {
        const { lease, root } = yield* chained(above, 'delegated_agent')

        expect(root.contextJson?.startedBy).toMatchObject({ kind: 'person', userId: person })
        expect(root.triggerJson.metadata).toMatchObject({ requestedByUserId: person })
        expect(root.triggerJson.metadata).not.toHaveProperty('inputGivenBy')
        expectRefused(yield* mergeWith(lease, yield* changeRequestOf({ targetBranch })))
      })
    )

    it.effect('holds to the grant a chain with a Run in it that was not told to merge, or of another Loop', () =>
      Effect.gen(function* () {
        for (const above of [
          { loopId: 'land', input: {} },
          { loopId: 'plan', input: told }
        ]) {
          const missionId = yield* missionOf()
          const conductor = yield* leased({ missionId, input: told })

          yield* below(conductor.runId, [above])
          expectRefused(yield* mergeWith(conductor.lease, yield* changeRequestOf()))
        }
      })
    )
  })

  describe("on a person's answer", () => {
    /** A Conductor of a PM's, so nothing but the answer lets it merge. */
    const asking = (input: JsonObject = {}) =>
      Effect.gen(function* () {
        const missionId = yield* missionOf()
        const { changeRequestId } = yield* changeRequestOf()
        const conductor = yield* leased({ missionId, input: { changeRequestId, ...input } })
        const pmId = yield* byPm(conductor.runId)

        return { missionId, changeRequestId, pmId, ...conductor }
      })

    it.effect('keeps the head any Question shows, and merges it for the person who answered, not for their agent', () =>
      Effect.gen(function* () {
        for (const [byAgent, merges] of [
          [undefined, true],
          [true, false]
        ] as const) {
          const { lease, changeRequestId, missionId } = yield* asking()

          const asked = yield* run(
            Effect.flatMap(ProgramRunStore, store =>
              store.putQuestion(lease, {
                step: 'looked/merge',
                deferredName: 'ask/looked/merge',
                prompt: 'Merge now?',
                options: ['Merge', 'Wait'],
                evidence: { head }
              })
            )
          )

          const [stored] = yield* inDb(db =>
            db.select({ evidence: questions.evidenceJson }).from(questions).where(eq(questions.id, asked.id))
          )

          expect(stored).toEqual({ evidence: { head } })

          yield* run(
            Effect.flatMap(ProgramRunStore, store =>
              store.answerQuestion({
                questionId: asked.id,
                value: 'Merge',
                answeredByUserId: person,
                idempotencyKey: createId(),
                ...(byAgent === undefined ? undefined : { byAgent })
              })
            )
          )

          const result = yield* mergeWith(lease, { changeRequestId })

          if (merges) yield* expectNoGrantNeeded(missionId, result)
          else expectRefused(result)
        }
      })
    )

    it.effect.each(['merge', 'looked#2/merge#2', 'merge-grant-fallback', 'landed/merge-grant-fallback#2'])(
      'merges the head a person approved on %s, and no later one',
      step =>
        Effect.gen(function* () {
          const { missionId, runId, lease, changeRequestId } = yield* asking()

          yield* answered(runId, { step, value: 'Merge', head: head.toUpperCase() })
          expectRefused(yield* mergeWith(lease, { changeRequestId, head: laterHead, step: 'later/merge' }))
          expect(yield* mergeWith(lease, { changeRequestId })).toMatchObject({ success: { status: 'merged' } })
          expect(yield* actsOf(missionId)).toMatchObject([{ stepKey: 'later/merge', outcome: 'refused' }])
        })
    )

    it.effect('takes no other answer, Question, answerer or ChangeRequest for an approval', () =>
      Effect.gen(function* () {
        const { runId, lease, changeRequestId } = yield* asking()

        const approvals: readonly Approval[] = [
          { step: 'merge', value: 'Wait', head },
          { step: 'merge', value: 'Merge' },
          { step: 'looked/merge-anyway', value: 'Merge', head },
          { step: 'merge', value: 'Merge', head, by: { byAuto: true } },
          { step: 'merge', value: 'Merge', head, by: { byDefault: true } },
          { step: 'merge', value: 'Merge', head, by: { answeredByAgent: 'pm' } }
        ]

        for (const approval of approvals) yield* answered(runId, approval)

        expectRefused(yield* mergeWith(lease, { changeRequestId }))

        yield* answered(runId, { step: 'merge', value: 'Merge', head })

        const other = yield* changeRequestOf()

        expectRefused(yield* mergeWith(lease, { ...other, step: 'other/merge' }))
      })
    )

    describe('to its PM about a stuck landing', () => {
      const agreed = (options: { readonly names?: string; readonly evidence?: boolean } = {}) =>
        Effect.gen(function* () {
          const conductor = yield* asking({ merge: true, head })
          const named = options.names ?? conductor.changeRequestId

          yield* answered(conductor.pmId, {
            step: 'ask_needs_you:landing',
            value: 'Merge it',
            ...(options.evidence === true
              ? { prompt: `Merge ${named}?`, head }
              : { prompt: `It is stuck.\n\nIt merges ChangeRequest ${named} at ${head}.` })
          })

          return conductor
        })

      it.effect.each([false, true])('merges the ChangeRequest at the head it showed (as evidence: %s)', evidence =>
        Effect.gen(function* () {
          const { missionId, lease, changeRequestId } = yield* agreed({ evidence })

          yield* expectNoGrantNeeded(missionId, yield* mergeWith(lease, { changeRequestId }))
        })
      )

      it.effect("merges what the Conductor's own syncs pushed from that head, one after another", () =>
        Effect.gen(function* () {
          const { missionId, runId, lease, changeRequestId } = yield* agreed()

          yield* synced(runId, 'first/sync', head, laterHead)

          const second = yield* agreed()

          yield* synced(second.runId, 'first/sync', head, laterHead)
          yield* synced(second.runId, 'second/sync', laterHead, latestHead)

          yield* expectNoGrantNeeded(missionId, yield* mergeWith(lease, { changeRequestId, head: laterHead }))
          yield* expectNoGrantNeeded(
            second.missionId,
            yield* mergeWith(second.lease, { changeRequestId: second.changeRequestId, head: latestHead })
          )
        })
      )

      it.effect(
        "refuses another's push, another Run's sync, syncs that never reach that head, and another ChangeRequest",
        () =>
          Effect.gen(function* () {
            const pushed = yield* agreed()
            const other = yield* agreed()

            expectRefused(yield* mergeWith(pushed.lease, { ...pushed, head: laterHead }))

            yield* synced(other.runId, 'sync', head, laterHead)
            expectRefused(yield* mergeWith(pushed.lease, { ...pushed, head: laterHead }))

            yield* synced(pushed.runId, 'one/sync', latestHead, laterHead)
            yield* synced(pushed.runId, 'two/sync', laterHead, latestHead)
            expectRefused(yield* mergeWith(pushed.lease, { ...pushed, head: laterHead }))

            const unapproved = yield* agreed({ names: createId() })

            expectRefused(yield* mergeWith(unapproved.lease, unapproved))
          })
      )
    })

    describe('to a Release above it', () => {
      const landed = { source: 'release/next', target: 'main' }

      const releasing = (above: readonly Link[]) =>
        Effect.gen(function* () {
          const missionId = yield* missionOf()
          const { changeRequestId } = yield* changeRequestOf({ sourceBranch: landed.source, targetBranch: 'main' })
          const conductor = yield* leased({ missionId, input: { changeRequestId, merge: true, head } })

          const ancestors = yield* below(conductor.runId, [
            { loopId: 'land', input: { ...landed, merge: true, head } },
            ...above
          ])

          return { missionId, changeRequestId, ...conductor, ancestors }
        })

      const release = (input: JsonObject = {}, values: Partial<RunInsert> = {}): Link => ({
        loopId: 'release',
        input: { land: true, ...input },
        values: { repoBindingId, baseBranch: landed.source, ...values }
      })

      const releaseSet = (repository = repoBindingId): Link => ({
        loopId: 'release-set',
        input: { repositories: [{ repoBindingId: repository }] },
        values: { repoBindingId: null }
      })

      it.effect.each(['approve/ask', 'approve/ask:2', 'approve#2/ask'])(
        'merges the branch a person approved the release of on %s',
        step =>
          Effect.gen(function* () {
            const { missionId, lease, changeRequestId, ancestors } = yield* releasing([release()])

            expectRefused(yield* mergeWith(lease, { changeRequestId, step: 'before/merge' }))
            yield* inDb(db =>
              db.delete(missionDeliveryGrantActs).where(eq(missionDeliveryGrantActs.missionId, missionId))
            )
            yield* answered(ancestors[1] ?? '', { step, value: 'Approve', head })
            yield* expectNoGrantNeeded(missionId, yield* mergeWith(lease, { changeRequestId }))
          })
      )

      it.effect.each(['setApproved/ask', 'setApproved#2/ask'])(
        'merges the branch of a release in a set a person approved on %s',
        step =>
          Effect.gen(function* () {
            const { missionId, lease, changeRequestId, ancestors } = yield* releasing([
              release({ drafted: { lands: landed }, approvedByCaller: true }),
              releaseSet()
            ])

            yield* answered(ancestors[2] ?? '', { step, value: 'Approve' })
            yield* expectNoGrantNeeded(missionId, yield* mergeWith(lease, { changeRequestId }))
          })
      )

      it.effect(
        'refuses a release of another branch or repository, one rejected, and a set without the repository',
        () =>
          Effect.gen(function* () {
            const approve = { step: 'approve/ask', value: 'Approve', head }

            const refusals: readonly (readonly [readonly Link[], number, Approval])[] = [
              [[release({}, { baseBranch: 'release/other' })], 1, approve],
              [[release({ land: 'live/1.x' })], 1, approve],
              [[release({}, { repoBindingId: otherRepoBindingId })], 1, approve],
              [[release()], 1, { ...approve, value: 'Reject' }],
              [[release()], 1, { ...approve, by: { byAuto: true } }],
              [[release(), releaseSet(otherRepoBindingId)], 2, { step: 'setApproved/ask', value: 'Approve' }]
            ]

            for (const [above, at, approval] of refusals) {
              const { lease, changeRequestId, ancestors } = yield* releasing(above)

              yield* answered(ancestors[at] ?? '', approval)
              expectRefused(yield* mergeWith(lease, { changeRequestId }))
            }
          })
      )
    })
  })

  describe("once in the forge's merge queue", () => {
    const enqueued = Effect.gen(function* () {
      const missionId = yield* missionOf()

      yield* grantOf(missionId)

      const { changeRequestId } = yield* changeRequestOf()
      const { runId, lease } = yield* leased({ missionId })

      yield* enqueueWith(lease, { changeRequestId })

      return { missionId, changeRequestId, runId, lease }
    })

    const actor = { actorType: 'human' as const, actorId: person }

    /** What the forge's webhook delivery says of a ChangeRequest. */
    const occurrence = (eventType: string, data: JsonObject, at = wallClockMillis()): TriggerIngress => {
      const time = toDate(at).toISOString()
      const bodyDigest = canonicalSha256(createId())

      const signature = {
        scheme: 'provider_verified' as const,
        keyRef: `integration:${id}:webhook`,
        verified: true as const,
        verifiedAt: time,
        bodyDigest,
        replayWindowSeconds: 300
      }

      return {
        event: {
          contractVersion: 'run.v1',
          id: createId(),
          workspaceId,
          teamId: gatedTeam,
          sourceKind: 'webhook',
          eventType,
          source: {
            kind: 'webhook',
            integrationId: id,
            provider: 'gitlab',
            host: 'gitlab.com',
            normalizedEventName: eventType,
            bodyDigest,
            signature
          },
          auth: { mode: 'verified_signature', signature },
          correlation: {},
          occurredAt: time,
          receivedAt: time,
          ordering: { key: createId(), guarantee: 'arrival', gapPolicy: 'process_arrival' },
          payload: {
            schema: { kind: 'typebox_ref', name: eventType, version: '1', sha256: 'b'.repeat(64) },
            data,
            digest: canonicalSha256(data)
          },
          deduplication: { scope: id, keyDigest: canonicalSha256(createId()), basis: 'provider_delivery' },
          createdAt: time
        }
      }
    }

    /** The same news as a person posts it, who may say anything. */
    const posted = (eventType: string, data: JsonObject, at?: number): TriggerIngress => {
      const { event } = occurrence(eventType, data, at)

      return {
        event: {
          ...event,
          sourceKind: 'manual',
          source: { kind: 'manual', actor, requestId: createId(), requestIdempotencyKey: createId() },
          auth: { mode: 'actor', actor },
          deduplication: { ...event.deduplication, basis: 'actor_idempotency' }
        }
      }
    }

    const ingest = (eventType: string, data: JsonObject) =>
      run(
        Effect.flatMap(EventService, service =>
          service.ingest({
            ingress: occurrence(eventType, data),
            authorization: { workspaceId, teamId: gatedTeam, trustedSource: true, canWrite: true }
          })
        )
      )

    it.effect.each([
      ['change_request.closed', { merged: true, revision: 'made-up' }],
      ['change_request.closed', { merged: false }],
      ['change_request.dequeued', { reason: 'Made up' }]
    ] as const)('settles by a %s with %o from the forge alone, not one a person posts', ([eventType, data]) =>
      Effect.gen(function* () {
        const { missionId, changeRequestId, lease } = yield* enqueued
        const later = wallClockMillis() + 60_000
        const ingress = posted(eventType, { changeRequestId, ...data }, later)

        yield* run(
          Effect.flatMap(EventService, service =>
            service.ingest({ ingress, authorization: { workspaceId, teamId: gatedTeam, actor, canWrite: true } })
          )
        )
        expect(yield* actsOf(missionId)).toMatchObject([{ outcome: 'enqueued', revision: null, detail: null }])

        // A repeat reads what arrived since the first.
        yield* enqueueWith(lease, { changeRequestId })
        expect(yield* actsOf(missionId)).toMatchObject([{ outcome: 'enqueued', revision: null, detail: null }])

        yield* ingest('change_request.closed', { changeRequestId, merged: true, revision: 'queue-merged' })
        expect(yield* actsOf(missionId)).toMatchObject([{ outcome: 'merged', revision: 'queue-merged' }])
      })
    )

    it.effect.each([
      [
        'change_request.closed',
        { merged: true, revision: 'queue-merged' },
        { outcome: 'merged', revision: 'queue-merged' }
      ],
      ['change_request.dequeued', { reason: 'CI_FAILURE' }, { outcome: 'evicted', detail: 'CI_FAILURE' }]
    ] as const)('settles by a %s that arrives before the enqueue is recorded', ([eventType, data, act]) =>
      Effect.gen(function* () {
        const missionId = yield* missionOf()

        yield* grantOf(missionId)

        const { changeRequestId } = yield* changeRequestOf()
        const { lease } = yield* leased({ missionId })

        host.behaviour.onceQueued = Effect.asVoid(ingest(eventType, { changeRequestId, ...data }))
        yield* enqueueWith(lease, { changeRequestId })
        host.behaviour.onceQueued = Effect.void

        expect(yield* actsOf(missionId)).toMatchObject([act])
      })
    )

    it.effect('settles by the closing of one whose Event and enqueue are recorded at the same time', () =>
      Effect.gen(function* () {
        const missionId = yield* missionOf()

        yield* grantOf(missionId)

        const { changeRequestId } = yield* changeRequestOf()
        const { runId, lease } = yield* leased({ missionId })

        host.behaviour.loseResponse = true
        yield* enqueueWith(lease, { changeRequestId })
        host.behaviour.loseResponse = false
        expect(yield* actsOf(missionId)).toMatchObject([{ outcome: 'started' }])

        const closing = ingest('change_request.closed', { changeRequestId, merged: true, revision: 'queue-merged' })

        const recording = run(
          Effect.flatMap(ProgramRunStore, store =>
            store.settleMerge({ runId, stepKey: 'queued/enqueue', outcome: 'enqueued' })
          )
        )

        yield* Effect.all([closing, recording], { concurrency: 'unbounded' })
        expect(yield* actsOf(missionId)).toMatchObject([{ outcome: 'merged', revision: 'queue-merged' }])
      })
    )

    it.effect.each(['MERGE', 'ALREADY_MERGED'])('waits for the closing after it left as %s', reason =>
      Effect.gen(function* () {
        const { missionId, changeRequestId } = yield* enqueued

        yield* ingest('change_request.dequeued', { changeRequestId, reason })
        expect(yield* actsOf(missionId)).toMatchObject([{ outcome: 'enqueued' }])

        yield* ingest('change_request.closed', { changeRequestId, merged: true, revision: 'queue-merged' })
        expect(yield* actsOf(missionId)).toMatchObject([{ outcome: 'merged', revision: 'queue-merged' }])
      })
    )

    const evictions: readonly (readonly [string, JsonObject, string])[] = [
      ['the reason it gives', { reason: 'CI_FAILURE' }, 'CI_FAILURE'],
      ['one of its own when it gives none', {}, 'Removed from the merge queue']
    ]

    it.effect.each(evictions)('records that it was thrown out, with %s', ([, data, detail]) =>
      Effect.gen(function* () {
        const { missionId, changeRequestId } = yield* enqueued

        yield* ingest('change_request.dequeued', { changeRequestId, ...data })
        expect(yield* actsOf(missionId)).toMatchObject([{ outcome: 'evicted', detail }])
      })
    )

    it.effect('redacts and cuts a long reason', () =>
      Effect.gen(function* () {
        const { missionId, changeRequestId } = yield* enqueued
        const secret = `glpat-${createId().replaceAll('-', '').slice(0, 20)}`
        const reason = `Failed with ${secret} ${'y '.repeat(2_000)}`

        yield* inDb(db =>
          db.transaction(tx =>
            settleEnqueuedGrantActOfEventIn(
              tx,
              occurrence('change_request.dequeued', { changeRequestId, reason }).event
            )
          )
        )

        const [act] = yield* actsOf(missionId)

        expect(act).toMatchObject({ outcome: 'evicted', detail: expect.stringContaining('Failed with') })
        expect(act?.detail?.length).toBeLessThanOrEqual(1_000)
        expect(act?.detail).not.toContain(secret)
      })
    )

    it.effect('fails when it closed without merging, and leaves other ChangeRequests alone', () =>
      Effect.gen(function* () {
        const { missionId, changeRequestId } = yield* enqueued
        const other = yield* enqueued

        yield* ingest('change_request.closed', { changeRequestId, merged: false })
        expect(yield* actsOf(missionId)).toMatchObject([{ outcome: 'failed', detail: 'The ChangeRequest was closed' }])
        expect(yield* actsOf(other.missionId)).toMatchObject([{ outcome: 'enqueued' }])
      })
    )

    it.effect('settles on an Event taken in without ingest, once, and not on one received before it was enqueued', () =>
      Effect.gen(function* () {
        const { missionId, changeRequestId } = yield* enqueued

        const takeIn = (at: number, eventType: string, data: JsonObject) =>
          run(
            Effect.flatMap(KitmanDb, db =>
              db.transaction(tx =>
                Effect.flatMap(storeEventIn(tx, occurrence(eventType, { changeRequestId, ...data }, at).event), event =>
                  intakeIn(tx, event)
                )
              )
            )
          )

        yield* takeIn(wallClockMillis() - 60_000, 'change_request.dequeued', { reason: 'CI_FAILURE' })
        expect(yield* actsOf(missionId)).toMatchObject([{ outcome: 'enqueued' }])

        yield* takeIn(wallClockMillis(), 'change_request.closed', { merged: true, revision: 'taken-in' })
        yield* takeIn(wallClockMillis(), 'change_request.closed', { merged: false })
        expect(yield* actsOf(missionId)).toMatchObject([{ outcome: 'merged', revision: 'taken-in' }])
      })
    )

    it.effect('settles when the Run records the merge, once', () =>
      Effect.gen(function* () {
        const { missionId, changeRequestId, lease } = yield* enqueued

        for (const revision of ['recorded', 'recorded-again'])
          yield* run(Effect.flatMap(ProgramRunStore, store => store.recordMerged(lease, changeRequestId, revision)))

        expect(yield* actsOf(missionId)).toMatchObject([{ outcome: 'merged', revision: 'recorded' }])
      })
    )

    it.effect('answers a repeat as queued though the grant is gone, as it is in the queue already', () =>
      Effect.gen(function* () {
        const { missionId, changeRequestId, lease } = yield* enqueued
        const [act] = yield* actsOf(missionId)

        yield* revoke(act?.grantId ?? '')
        expect(yield* enqueueWith(lease, { changeRequestId })).toMatchObject({ success: { status: 'queued' } })
        expect(yield* actsOf(missionId)).toMatchObject([{ outcome: 'enqueued' }])
      })
    )

    it.effect('records as merged, with its revision, one the forge merged at once', () =>
      Effect.gen(function* () {
        const missionId = yield* missionOf()

        yield* grantOf(missionId)

        const { changeRequestId, number } = yield* changeRequestOf()
        const { lease } = yield* leased({ missionId })

        host.merged.set(number, 'at-once')
        host.behaviour.enqueue = { status: 'merged' }
        yield* enqueueWith(lease, { changeRequestId })
        host.behaviour.enqueue = { status: 'queued' }

        expect(yield* actsOf(missionId)).toMatchObject([{ outcome: 'merged', revision: 'at-once' }])
      })
    )
  })

  describe('mission.land_merged', () => {
    type Landing = {
      readonly targetBranch?: string
      readonly mergeRevision?: string
      readonly output?: JsonObject
      readonly input?: JsonObject
      readonly above?: readonly Link[]
      readonly releaseTrigger?: 'merge' | 'manual'
      readonly inMission?: boolean
      readonly loop?: 'conductor' | 'plan'
    }

    const releasedAt = (revision: string, prerelease = false) =>
      inDb(db =>
        Effect.gen(function* () {
          const releaseId = createId()

          yield* db.insert(releases).values({
            id: releaseId,
            workspaceId,
            repoBindingId,
            tag: releaseId,
            version: releaseId,
            prerelease,
            source: 'forge',
            state: 'read',
            publishedAt: toDate(wallClockMillis())
          })
          yield* db.insert(releaseCommits).values({ releaseId, revision })
        })
      )

    const landMergedOf = (missionId: string) =>
      inDb(db =>
        db
          .select({ correlation: recordedEvents.correlationJson, data: recordedEvents.payloadJson })
          .from(recordedEvents)
          .where(
            and(
              eq(recordedEvents.workspaceId, workspaceId),
              eq(recordedEvents.eventType, 'mission.land_merged'),
              sql`${recordedEvents.correlationJson} ->> 'missionId' = ${missionId}`
            )
          )
      )

    /** Ends a Run of a Mission on a ChangeRequest as its program does, merged unless `output` says otherwise. */
    const landed = ({ output, above = [], input = {}, inMission = true, ...landing }: Landing = {}) =>
      Effect.gen(function* () {
        const missionId = yield* missionOf({ releaseTrigger: landing.releaseTrigger ?? 'manual' })

        const { changeRequestId } = yield* changeRequestOf({
          status: 'merged',
          targetBranch: landing.targetBranch ?? 'main',
          mergeRevision: landing.mergeRevision ?? null
        })

        const { runId, lease } = yield* leased({
          ...(inMission ? { missionId } : undefined),
          loop: landing.loop ?? 'conductor',
          input: { changeRequestId, ...input }
        })

        const ancestors = yield* below(runId, above)

        yield* run(
          Effect.flatMap(ProgramRunStore, store =>
            store.finish(lease, { status: 'completed', output: output ?? { status: 'merged', revision: 'merge-1' } })
          )
        )

        return { missionId, runId, ancestors, recorded: yield* landMergedOf(missionId) }
      })

    it.effect.each([
      ['alone', []],
      ['under Land', [{ loopId: 'land', input: {} }]]
    ] as const)('is recorded once as a Conductor Run %s merges into the default branch', ([, above]) =>
      Effect.gen(function* () {
        const revision = createId()
        const { missionId, runId, recorded } = yield* landed({ above, output: { status: 'merged', revision } })

        expect(recorded).toEqual([
          {
            correlation: { missionId },
            data: {
              runId,
              repoBindingId,
              revision,
              branch: 'main',
              releaseTrigger: 'manual',
              alreadyReleased: false
            }
          }
        ])
      })
    )

    const dataOf = (recorded: Effect.Success<ReturnType<typeof landMergedOf>>) => recorded.map(({ data }) => data)

    it.effect("carries the Mission's own release trigger, not the Run's", () =>
      Effect.gen(function* () {
        const manual = yield* landed({ input: { releaseTrigger: 'merge' } })
        const onMerge = yield* landed({ input: { releaseTrigger: 'manual' }, releaseTrigger: 'merge' })

        expect(dataOf(manual.recorded)).toMatchObject([{ releaseTrigger: 'manual' }])
        expect(dataOf(onMerge.recorded)).toMatchObject([{ releaseTrigger: 'merge' }])
      })
    )

    it.effect('says a full Release already holds the revision, not a prerelease', () =>
      Effect.gen(function* () {
        const [full, candidate] = [createId(), createId()]

        yield* releasedAt(full)
        yield* releasedAt(candidate, true)

        const inFull = yield* landed({ output: { status: 'merged', revision: full } })
        const inCandidate = yield* landed({ output: { status: 'merged', revision: candidate } })

        expect(dataOf(inFull.recorded)).toMatchObject([{ revision: full, alreadyReleased: true }])
        expect(dataOf(inCandidate.recorded)).toMatchObject([{ revision: candidate, alreadyReleased: false }])
      })
    )

    it.effect('takes the revision Kitman recorded for a merge made elsewhere', () =>
      Effect.gen(function* () {
        const [released, unreleased] = [createId(), createId()]

        yield* releasedAt(released)

        const inRelease = yield* landed({ output: { status: 'merged' }, mergeRevision: released })
        const waiting = yield* landed({ output: { status: 'merged', revision: '' }, mergeRevision: unreleased })

        expect(dataOf(inRelease.recorded)).toMatchObject([{ revision: released, alreadyReleased: true }])
        expect(dataOf(waiting.recorded)).toMatchObject([{ revision: unreleased, alreadyReleased: false }])
      })
    )

    const land = { loopId: 'land', input: {} }

    it.effect.each<readonly [string, Landing]>([
      ['no revision is known', { output: { status: 'merged' } }],
      ['a Release landed it', { above: [land, { loopId: 'release', input: {} }] }],
      [
        'a Release Set landed it',
        { above: [land, { loopId: 'release', input: {} }, { loopId: 'release-set', input: {} }] }
      ],
      ['a Release Set called its Conductor', { above: [{ loopId: 'release-set', input: {} }] }],
      [
        'a Release under another Loop id landed it',
        { above: [land, { loopId: 'ship-it', input: {}, values: { role: 'release' } }] }
      ],
      ['it merged into another branch', { targetBranch: 'integration/checkout' }],
      ['it did not merge', { output: { status: 'ready', revision: 'merge-1' } }],
      ['another Loop ends merged', { loop: 'plan' }],
      ['its Run is of no Mission', { inMission: false }]
    ])('is not recorded when %s', ([, landing]) =>
      Effect.gen(function* () {
        expect((yield* landed(landing)).recorded).toEqual([])
      })
    )

    it.effect('is not recorded again as the Land that called the Conductor settles', () =>
      Effect.gen(function* () {
        const { missionId, ancestors } = yield* landed({ above: [land] })

        yield* inDb(db =>
          db
            .update(runs)
            .set({
              status: 'completed',
              outputJson: { status: 'landed', revision: 'merge-1' },
              completedAt: toDate(wallClockMillis())
            })
            .where(eq(runs.id, ancestors[0] ?? ''))
        )

        const ended = yield* runRow(ancestors[0] ?? '')

        yield* run(Effect.flatMap(KitmanDb, db => db.transaction(tx => runSettledEventIn(tx, ended))))

        expect(yield* landMergedOf(missionId)).toHaveLength(1)
      })
    )
  })

  describe('what getMission says a PM may deliver', () => {
    const missionReadBy = (lease: ProgramLease, missionId: string) =>
      run(Effect.flatMap(ProgramRunStore, store => store.getMission(lease, missionId)))

    it.effect('gives the live delivery grant, and leaves out one revoked, expired or of an ended Mission', () =>
      Effect.gen(function* () {
        const { lease } = yield* leased()
        const missionId = yield* missionOf()
        const grantOfMission = Effect.map(missionReadBy(lease, missionId), read => read.deliveryGrant)

        expect(yield* missionReadBy(lease, missionId)).not.toHaveProperty('deliveryGrant')

        const grantId = yield* grantOf(missionId, { ceiling: 'deploy', deployTargetsJson: ['staging', 'eu'] })

        expect(yield* grantOfMission).toEqual({ ceiling: 'deploy', deployTargets: ['staging', 'eu'] })

        yield* revoke(grantId)
        expect(yield* missionReadBy(lease, missionId)).not.toHaveProperty('deliveryGrant')

        yield* grantOf(missionId, { ceiling: 'tag', expiresAt: toDate(wallClockMillis() - 1_000) })
        expect(yield* missionReadBy(lease, missionId)).not.toHaveProperty('deliveryGrant')

        const ended = yield* missionOf({ status: 'completed' })

        yield* grantOf(ended, { ceiling: 'tag' })
        expect(yield* missionReadBy(lease, ended)).not.toHaveProperty('deliveryGrant')
      })
    )

    it.effect(
      'gives a completed Mission deliveryGrant to pm-mission only while a completing merge is unreleased, and still refuses new merges',
      () =>
        Effect.gen(function* () {
          const missionId = yield* missionOf({ status: 'completed', releaseTrigger: 'manual' })
          const grantId = yield* grantOf(missionId, { ceiling: 'deploy', deployTargetsJson: ['staging'] })
          const { changeRequestId } = yield* changeRequestOf()
          const taskId = createId()
          const mergeRev = 'd'.repeat(40)

          yield* inDb(db =>
            Effect.gen(function* () {
              yield* seedTask(db, {
                id: taskId,
                workspaceId,
                teamId: gatedTeam,
                key: 'GAT',
                number: 999,
                title: 'Final',
                state: 'Done'
              })
              yield* db.update(tasks).set({ missionId }).where(eq(tasks.id, taskId))
              yield* db
                .update(changeRequests)
                .set({ status: 'merged', mergeRevision: mergeRev, mergedAt: toDate(wallClockMillis()) })
                .where(eq(changeRequests.id, changeRequestId))
              yield* db.insert(changeRequestTasks).values({
                changeRequestId,
                taskId,
                workspaceId,
                linkedByActorType: 'human',
                linkedByActorId: person
              })
            })
          )

          const { runId: pmId, lease: pmLease } = yield* leased({ missionId })

          yield* inDb(db => db.update(runs).set({ loopId: 'pm-mission' }).where(eq(runs.id, pmId)))

          expect((yield* missionReadBy(pmLease, missionId)).deliveryGrant).toEqual({
            ceiling: 'deploy',
            deployTargets: ['staging']
          })

          // A new unrelated merge on that completed Mission is still refused!
          const unrelated = yield* changeRequestOf()
          const { lease: conductorLease } = yield* leased({ missionId })

          expectRefused(
            yield* mergeWith(conductorLease, { changeRequestId: unrelated.changeRequestId }),
            'the Mission is completed'
          )
          expectRefused(
            yield* enqueueWith(conductorLease, { changeRequestId: unrelated.changeRequestId }),
            'the Mission is completed'
          )

          // Revoking the grant immediately hides it from pm-mission too.
          yield* revoke(grantId)
          expect(yield* missionReadBy(pmLease, missionId)).not.toHaveProperty('deliveryGrant')
        })
    )

    it.effect("gives the Deploy Targets, in order, of the repositories of the Mission's work its reader may see", () =>
      Effect.gen(function* () {
        const { lease } = yield* leased()
        const branch = `integration/${createId()}`
        const missionId = yield* missionOf({ targetBranch: branch })
        const [workTeam, hiddenTeam] = [createId(), createId()]

        const repositoryOf = (deployTargetsJson: readonly string[], teamId: string | null = null) =>
          Effect.gen(function* () {
            const bindingId = createId()

            yield* inDb(db =>
              db.insert(repoBindings).values({
                id: bindingId,
                workspaceId,
                teamId,
                provider: 'gitlab',
                host: 'gitlab.com',
                owner: id,
                name: bindingId,
                defaultTargetBranch: 'main',
                deployTargetsJson,
                createdAt: toDate(wallClockMillis()),
                updatedAt: toDate(wallClockMillis())
              })
            )

            return bindingId
          })

        yield* inDb(db => seedTeam(db, { workspaceId, teamId: workTeam, key: 'WRK' }))
        yield* inDb(db => seedTeam(db, { workspaceId, teamId: hiddenTeam, key: 'HID' }))
        yield* inDb(db => db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, hiddenTeam)))

        const ofTask = yield* repositoryOf(['staging', 'production'])
        const ofTeam = yield* repositoryOf(['eu'], workTeam)
        const usualOfTeam = yield* repositoryOf([])
        const ofChange = yield* repositoryOf(['production', 'staging'])
        const ofBranch = yield* repositoryOf(['qa'])
        const hidden = yield* repositoryOf(['secret'], hiddenTeam)

        yield* repositoryOf(['elsewhere'])

        const [task, inHidden] = [createId(), createId()]

        yield* inDb(db =>
          Effect.gen(function* () {
            yield* seedTask(db, {
              id: task,
              workspaceId,
              teamId: workTeam,
              key: 'WRK',
              number: 1,
              repoBindingId: ofTask
            })
            yield* seedTask(db, {
              id: inHidden,
              workspaceId,
              teamId: hiddenTeam,
              key: 'HID',
              number: 1,
              repoBindingId: hidden
            })
            yield* db
              .update(tasks)
              .set({ missionId })
              .where(inArray(tasks.id, [task, inHidden]))
            yield* db
              .insert(teamDeliverySettings)
              .values({ teamId: workTeam, workspaceId, defaultRepoBindingId: usualOfTeam })
              .onConflictDoUpdate({
                target: teamDeliverySettings.teamId,
                set: { defaultRepoBindingId: usualOfTeam }
              })
          })
        )

        const { changeRequestId } = yield* changeRequestOf({ repoBindingId: ofChange })

        yield* changeRequestOf({ repoBindingId: ofBranch, sourceBranch: branch })
        yield* inDb(db =>
          db.insert(changeRequestTasks).values({
            changeRequestId,
            taskId: task,
            workspaceId,
            linkedByActorType: 'human',
            linkedByActorId: person,
            createdAt: toDate(wallClockMillis()),
            updatedAt: toDate(wallClockMillis())
          })
        )

        const { repositoryDeployTargets = [] } = yield* missionReadBy(lease, missionId)

        expect(new Map(repositoryDeployTargets.map(read => [read.repoBindingId, read.deployTargets]))).toEqual(
          new Map([
            [ofTask, ['staging', 'production']],
            [ofTeam, ['eu']],
            [usualOfTeam, []],
            [ofChange, ['production', 'staging']],
            [ofBranch, ['qa']]
          ])
        )
        expect(repositoryDeployTargets).toHaveLength(5)
      })
    )
  })
})
