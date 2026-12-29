import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { createId, decodeJournalExit, journalFailure, journalSuccess } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import { mergeTurnResource } from '@kitman/core/resource-claim'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  auditEvents,
  organizations,
  repoBindings,
  resourceClaims,
  runJournalDeferreds,
  runnerReplicas,
  runners,
  runs,
  stepAttempts,
  teams,
  users
} from '@kitman/db'
import { scratchDatabase } from '@kitman/db/migration-test-support'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { and, eq, inArray, sql } from 'drizzle-orm'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Schedule from 'effect/Schedule'
import { KitmanDb, KitmanDbLive } from './db'
import { TasksLive } from '@kitman/tasks/infrastructure'
import { ApplicationError } from './errors'
import { ProgramRunStore, ProgramRunStoreLive, type ClaimedOrchestration, type ProgramLease } from './program-run.store'
import { RunOperations, RunOperationsLive } from './run-operations'
import { deployedLoop } from './deployed-loop.test-support'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `claims-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const teamId = `${id}-team`

const runnerId = `${id}-runner`

const replica = `${id}-replica`

const loopSlug = `${id}-deployer`

const otherSlug = `${id}-other`

const unclaimingSlug = `${id}-unclaiming`

const human = { actorType: 'human' as const, actorId: 'user-1' }

const holder = { actorType: 'human' as const, actorId: `${id}-ada` }

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())
  const hostId = `${id}-host`
  const agentId = `${id}-agent`

  yield* db.insert(organizations).values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
  yield* db.insert(users).values({ id: holder.actorId, name: 'Ada', email: `${holder.actorId}@kitman.test` })
  yield* db
    .insert(teams)
    .values({ id: teamId, organizationId: workspaceId, name: teamId, createdAt: now, updatedAt: now })
  yield* db.insert(agentHosts).values({ id: hostId, createdAt: now, updatedAt: now })
  yield* db.insert(agents).values({
    id: agentId,
    name: 'runner',
    hostId,
    mode: 'autonomous',
    publicKey: '{}',
    metadata: encodeJsonStringSync({ workspaceId, runnerId }),
    createdAt: now,
    updatedAt: now
  })
  yield* db.insert(runners).values({
    id: runnerId,
    workspaceId,
    agentIdentityId: agentId,
    scopeKind: 'workspace',
    teamAccessMode: 'all',
    name: 'Claiming runner',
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
    createdAt: now,
    updatedAt: now
  })
  yield* db.insert(runnerReplicas).values({
    id: replica,
    workspaceId,
    runnerId,
    name: replica,
    status: 'active',
    healthStatus: 'healthy',
    drainState: 'accepting',
    capacityJson: {},
    lastHeartbeatAt: now,
    createdAt: now,
    updatedAt: now
  })

  for (const [slug, capabilities] of [
    [loopSlug, ['claim']],
    [otherSlug, ['claim']],
    [unclaimingSlug, []]
  ] as const)
    yield* deployedLoop({
      workspaceId,
      digest: digestSha256(`${id}:${slug}`, 'hex'),
      loopSlug: slug,
      manifest: { id: slug, capabilities: [...capabilities], checkout: 'none' },
      bundle: slug
    })
})

contract('Claims against Postgres', () => {
  const client = scratchDatabase('claims')
  const database = Layer.merge(KitmanDbLive, TasksLive).pipe(Layer.provide(client))

  const runtime = ManagedRuntime.make(
    Layer.provideMerge(RunOperationsLive, Layer.provideMerge(ProgramRunStoreLive, database))
  )

  type Services = ProgramRunStore | KitmanDb | RunOperations

  const run = <A, E>(effect: Effect.Effect<A, E, Services>) => Effect.promise(() => runtime.runPromise(effect))

  const failure = <A>(effect: Effect.Effect<A, Error, Services>) =>
    run(Effect.flip(effect)).pipe(Effect.map(error => (error instanceof ApplicationError ? error.code : error.message)))

  const store = <A>(use: (store: ProgramRunStore['Service']) => Effect.Effect<A, Error>) =>
    run(Effect.flatMap(ProgramRunStore, use))

  beforeAll(() => runtime.runPromise(seed))

  afterAll(() => runtime.dispose())

  const leaseOf = (claimed: ClaimedOrchestration): ProgramLease => ({
    workUnitId: claimed.id,
    leaseOwnerId: claimed.lease.leaseOwnerId,
    runnerReplicaId: claimed.lease.runnerReplicaId,
    leaseId: claimed.lease.leaseId,
    attempt: claimed.lease.attempt,
    fencingToken: claimed.lease.fencingToken,
    capacitySlot: claimed.lease.capacitySlot
  })

  /** Claims orchestration leases until one is `runId`'s, suspending the others. */
  const leaseFor = (runId: string) =>
    Effect.gen(function* () {
      const programs = yield* ProgramRunStore

      for (let tries = 0; tries < 20; tries++) {
        const claimed = yield* programs.claimOrchestration({
          workspaceId,
          teamIds: [teamId],
          runnerId,
          runnerReplicaId: replica,
          capacitySlot: 'slot-1',
          idempotencyKey: createId(),
          leaseDurationSeconds: 60
        })

        if (claimed === undefined) return undefined

        if (claimed.runId === runId) return leaseOf(claimed)
        yield* programs.suspend(leaseOf(claimed))
      }

      return undefined
    })

  /** Admits a Run of `loop` and takes its orchestration lease. */
  const orchestrate = (loop = loopSlug, changeRequestId?: string) =>
    Effect.gen(function* () {
      const admitted = yield* (yield* ProgramRunStore).admit({
        workspaceId,
        teamId,
        loop,
        input: changeRequestId === undefined ? {} : { changeRequestId },
        actor: human,
        requestedByUserId: 'user-1'
      })

      const lease = yield* leaseFor(admitted.id)

      if (lease === undefined) return yield* Effect.die(`no orchestration for ${admitted.id}`)

      return { runId: admitted.id, lease }
    })

  const claimAs = (lease: ProgramLease, step: string, resource: string, takeOver = false, changeRequestId?: string) =>
    store(programs =>
      programs.claimResource(lease, {
        step,
        deferredName: `claim/${step}`,
        resource,
        takeOver,
        ...(changeRequestId === undefined ? undefined : { changeRequestId })
      })
    )

  const audited = (entityId: string) =>
    run(
      Effect.flatMap(KitmanDb, db =>
        db
          .select()
          .from(auditEvents)
          .where(and(eq(auditEvents.workspaceId, workspaceId), eq(auditEvents.entityId, entityId)))
      )
    )

  /** What the Run's deferred settled with, or undefined while it waits. */
  const settled = (runId: string, name: string) =>
    run(
      Effect.flatMap(KitmanDb, db =>
        db
          .select()
          .from(runJournalDeferreds)
          .where(and(eq(runJournalDeferreds.runId, runId), eq(runJournalDeferreds.name, name)))
      )
    ).pipe(
      Effect.flatMap(([row]) => (row?.exitJson == null ? Effect.void : Effect.orDie(decodeJournalExit(row.exitJson))))
    )

  const claimsOf = (resource: string) =>
    store(programs => programs.listClaims(workspaceId)).pipe(
      Effect.map(claims => claims.find(claim => claim.resource === resource))
    )

  it.live('a second Run waits with no Step running, and resumes holding the resource when the first completes', () =>
    Effect.gen(function* () {
      const resource = `stage-${createId().slice(-8)}`.toLowerCase()
      const first = yield* run(orchestrate())

      yield* claimAs(first.lease, 'claim', resource)
      expect(yield* settled(first.runId, 'claim/claim')).toEqual(Exit.succeed({ status: 'granted', resource }))

      const second = yield* run(orchestrate())

      yield* claimAs(second.lease, 'claim', resource)
      yield* store(programs => programs.suspend(second.lease))

      expect(yield* settled(second.runId, 'claim/claim')).toBeUndefined()
      expect(yield* claimsOf(resource)).toMatchObject({ runId: first.runId, waiting: [second.runId] })
      expect(yield* run(leaseFor(second.runId))).toBeUndefined()

      const steps = yield* run(
        Effect.flatMap(KitmanDb, db => db.select().from(stepAttempts).where(eq(stepAttempts.runId, second.runId)))
      )

      expect(steps).toEqual([])
      // Its Run says what it waits for, and for whom.
      expect(yield* store(programs => programs.waiting(second.runId))).toContainEqual({
        kind: 'claim',
        name: 'claim',
        resource,
        holder: { runId: first.runId, loopId: expect.any(String) }
      })

      yield* store(programs => programs.finish(first.lease, { status: 'completed', output: {} }))

      expect(yield* settled(second.runId, 'claim/claim')).toEqual(Exit.succeed({ status: 'granted', resource }))
      expect(yield* claimsOf(resource)).toMatchObject({ runId: second.runId, waiting: [] })
      expect(yield* store(programs => programs.waiting(second.runId))).not.toContainEqual(
        expect.objectContaining({ kind: 'claim' })
      )
      expect(yield* run(leaseFor(second.runId))).toBeDefined()
    })
  )

  it.live('shows the holder what each waiting Run offers, and gives the next one what it hands over', () =>
    Effect.gen(function* () {
      const resource = `merge-${createId().slice(-8)}`.toLowerCase()

      const [holding, second, third] = [
        yield* run(orchestrate(loopSlug, 'cr-1')),
        yield* run(orchestrate(loopSlug, 'cr-2')),
        yield* run(orchestrate(loopSlug, 'cr-3'))
      ]

      yield* claimAs(holding.lease, 'turn', resource, false, 'cr-1')
      yield* store(programs =>
        programs.claimResource(second.lease, {
          step: 'turn',
          deferredName: 'claim/turn',
          resource,
          takeOver: false,
          changeRequestId: 'cr-2',
          offer: { head: 'two' }
        })
      )
      yield* claimAs(third.lease, 'turn', resource, false, 'cr-3')

      expect(yield* store(programs => programs.claimOffers(holding.lease, resource))).toEqual([
        { runId: second.runId, changeRequestId: 'cr-2', offer: { head: 'two' } },
        { runId: third.runId, changeRequestId: 'cr-3' }
      ])
      expect(
        yield* failure(Effect.flatMap(ProgramRunStore, programs => programs.claimOffers(second.lease, resource)))
      ).toBe('step_refused')

      yield* store(programs =>
        programs.releaseResource(holding.lease, {
          step: 'pass',
          deferredName: 'let_go/pass',
          resource,
          hand: { riders: ['cr-2'] }
        })
      )
      expect(yield* settled(second.runId, 'claim/turn')).toEqual(
        Exit.succeed({ status: 'granted', resource, handed: { riders: ['cr-2'] } })
      )

      // One that ends without handing anything over leaves the next nothing, not what it was given.
      yield* store(programs => programs.finish(second.lease, { status: 'completed', output: {} }))
      expect(yield* settled(third.runId, 'claim/turn')).toEqual(Exit.succeed({ status: 'granted', resource }))
    })
  )

  it.live("leaves a Run a person's hold keeps waiting out of what the holder reads", () =>
    Effect.gen(function* () {
      const resource = `merge-${createId().slice(-8)}`.toLowerCase()
      const holding = yield* run(orchestrate(loopSlug, 'cr-1'))
      const kept = yield* run(orchestrate(loopSlug, 'cr-2'))
      const through = yield* run(orchestrate(loopSlug, 'cr-3'))

      yield* claimAs(holding.lease, 'turn', resource, false, 'cr-1')
      yield* store(programs => programs.holdClaim({ workspaceId, resource, reason: 'freeze', actor: holder }))
      yield* store(programs => programs.letThrough({ workspaceId, resource, changeRequestId: 'cr-3', actor: holder }))
      yield* claimAs(kept.lease, 'turn', resource, false, 'cr-2')
      yield* claimAs(through.lease, 'turn', resource, false, 'cr-3')

      expect(yield* store(programs => programs.claimOffers(holding.lease, resource))).toEqual([
        { runId: through.runId, changeRequestId: 'cr-3' }
      ])
    })
  )

  it.live("drops a `first`'s losing claim from the queue, so the resource goes to the next Run waiting", () =>
    Effect.gen(function* () {
      const resource = `stage-${createId().slice(-8)}`.toLowerCase()
      const holder = yield* run(orchestrate())

      yield* claimAs(holder.lease, 'claim', resource)

      const loser = yield* run(orchestrate())
      const next = yield* run(orchestrate())

      yield* claimAs(loser.lease, 'claim', resource)
      yield* claimAs(next.lease, 'claim', resource)
      expect(yield* claimsOf(resource)).toMatchObject({ waiting: [loser.runId, next.runId] })

      yield* store(programs => programs.stopLaunches(loser.lease, { step: 'gate', deferredNames: ['claim/claim'] }))
      expect(yield* claimsOf(resource)).toMatchObject({ runId: holder.runId, waiting: [next.runId] })

      const drawn = run(
        Effect.flatMap(RunOperations, operations =>
          Effect.map(operations.show(loser.runId), ({ graph }) =>
            graph.columns.map(column => column.map(node => [node.name, node.status, node.endedAt !== undefined]))
          )
        )
      )

      yield* store(programs =>
        programs.recordActivity(loser.lease, { name: 'claim/claim', attempt: 1, exit: journalSuccess(null) })
      )
      expect(yield* drawn).toEqual([[['claim/claim', 'running', false]]])

      yield* store(programs =>
        programs.deferredDone(loser.lease, {
          name: 'first/gate',
          exit: journalSuccess({
            winner: 'asked',
            stopped: [
              {
                entry: 'claimed',
                names: ['claim'],
                visits: [],
                launches: [{ step: 'claim', deferredName: 'claim/claim' }]
              }
            ],
            kept: []
          })
        })
      )
      yield* store(programs =>
        programs.recordActivity(loser.lease, { name: 'claims', attempt: 1, exit: journalSuccess(null) })
      )
      expect(yield* drawn).toEqual([[['claim/claim', 'stopped', true]], [['claims', 'succeeded', true]]])

      yield* store(programs => programs.finish(holder.lease, { status: 'completed', output: {} }))
      expect(yield* settled(next.runId, 'claim/claim')).toEqual(Exit.succeed({ status: 'granted', resource }))
      expect(yield* settled(loser.runId, 'claim/claim')).toBeUndefined()
    })
  )

  it.live('Runs waiting for one resource get it one at a time, oldest first, each as the one before lets go', () =>
    Effect.gen(function* () {
      const resource = `merge:repo:main-${createId().slice(-8)}`.toLowerCase()
      const first = yield* run(orchestrate())

      yield* claimAs(first.lease, 'turn:1', resource)

      const second = yield* run(orchestrate())

      yield* claimAs(second.lease, 'turn:1', resource)
      yield* store(programs => programs.suspend(second.lease))

      const third = yield* run(orchestrate())

      yield* claimAs(third.lease, 'turn:1', resource)
      yield* store(programs => programs.suspend(third.lease))

      expect(yield* claimsOf(resource)).toMatchObject({ runId: first.runId, waiting: [second.runId, third.runId] })

      yield* store(programs =>
        programs.releaseResource(first.lease, { step: 'pass-turn:1', deferredName: 'let_go/pass-turn:1', resource })
      )

      expect(yield* settled(second.runId, 'claim/turn:1')).toEqual(Exit.succeed({ status: 'granted', resource }))
      expect(yield* settled(third.runId, 'claim/turn:1')).toBeUndefined()
      expect(yield* store(programs => programs.waiting(third.runId))).toContainEqual(
        expect.objectContaining({ kind: 'claim', holder: { runId: second.runId, loopId: expect.any(String) } })
      )

      const resumed = yield* run(leaseFor(second.runId))

      if (resumed === undefined) return yield* Effect.die('the second Run did not resume')
      yield* store(programs => programs.finish(resumed, { status: 'completed', output: {} }))

      expect(yield* settled(third.runId, 'claim/turn:1')).toEqual(Exit.succeed({ status: 'granted', resource }))
    })
  )

  it.live('claims a resource its holder released between the insert and the read, recording the new holder', () =>
    Effect.gen(function* () {
      const resource = `race-${createId().slice(-8)}`.toLowerCase()
      const holder = yield* run(orchestrate())

      yield* claimAs(holder.lease, 'claim', resource)

      const claimant = yield* run(orchestrate(otherSlug))
      const name = `release_${createId().slice(-8)}`.toLowerCase().replaceAll(/[^a-z0-9_]/g, '')

      // The holder releases right after the claimant's insert finds its row: between the claimant's two statements.
      const raceIn = Effect.flatMap(KitmanDb, db =>
        Effect.andThen(
          db.execute(
            sql.raw(
              `create function ${name}() returns trigger language plpgsql as $$ begin delete from resource_claims where run_id = '${holder.runId}'; return null; end $$`
            )
          ),
          db.execute(
            sql.raw(
              `create trigger ${name} after insert on resource_claims for each statement execute function ${name}()`
            )
          )
        )
      )

      const raceOut = Effect.flatMap(KitmanDb, db =>
        Effect.andThen(
          db.execute(sql.raw(`drop trigger if exists ${name} on resource_claims`)),
          db.execute(sql.raw(`drop function if exists ${name}()`))
        )
      )

      yield* run(raceIn)
      yield* claimAs(claimant.lease, 'claim', resource).pipe(Effect.ensuring(run(raceOut)))

      expect(yield* settled(claimant.runId, 'claim/claim')).toEqual(Exit.succeed({ status: 'granted', resource }))
      expect(yield* claimsOf(resource)).toMatchObject({ runId: claimant.runId })
    })
  )

  it.live(
    'a Run whose program died keeps its claim with why, and the next Run is offered it and may take it over',
    () =>
      Effect.gen(function* () {
        const resource = `deploy-${createId().slice(-8)}`.toLowerCase()
        const holder = yield* run(orchestrate())

        yield* claimAs(holder.lease, 'claim', resource)

        const waiting = yield* run(orchestrate(otherSlug))

        yield* claimAs(waiting.lease, 'claim', resource)
        yield* store(programs => programs.suspend(waiting.lease))
        yield* store(programs =>
          programs.finish(holder.lease, { status: 'failed', failureSummary: 'Smoke test failed', died: true })
        )

        expect(yield* claimsOf(resource)).toMatchObject({
          runId: holder.runId,
          runStatus: 'failed',
          keptReason: 'Smoke test failed',
          keptAt: expect.any(String)
        })

        const holderOf = (sameLoop: boolean) => ({
          runId: holder.runId,
          loopId: expect.any(String),
          status: 'failed',
          reason: 'Smoke test failed',
          sameLoop
        })

        // The Run already waiting is told, and offered it like the next.
        expect(yield* settled(waiting.runId, 'claim/claim')).toEqual(
          Exit.succeed({ status: 'kept', resource, holder: holderOf(false) })
        )

        const next = yield* run(orchestrate())

        yield* claimAs(next.lease, 'claim', resource)
        expect(yield* settled(next.runId, 'claim/claim')).toEqual(
          Exit.succeed({ status: 'kept', resource, holder: holderOf(true) })
        )

        yield* claimAs(next.lease, 'claim-take-over', resource, true)
        expect(yield* settled(next.runId, 'claim/claim-take-over')).toEqual(
          Exit.succeed({ status: 'granted', resource, takenOverFrom: holderOf(true) })
        )

        const taken = yield* claimsOf(resource)

        expect(taken).toMatchObject({ runId: next.runId, runStatus: 'running' })
        expect(taken?.keptAt).toBeUndefined()
      })
  )

  it.live('a Run that fails, or is stopped, holds no claim afterwards, and the Run waiting gets it', () =>
    Effect.gen(function* () {
      const failing = `failing-${createId().slice(-8)}`.toLowerCase()
      const stopping = `stopping-${createId().slice(-8)}`.toLowerCase()
      const failed = yield* run(orchestrate())
      const stopped = yield* run(orchestrate())

      yield* claimAs(failed.lease, 'claim', failing)
      yield* claimAs(stopped.lease, 'claim', stopping)

      const waiting = yield* run(orchestrate(otherSlug))

      yield* claimAs(waiting.lease, 'claim-failing', failing)
      yield* claimAs(waiting.lease, 'claim-stopping', stopping)
      yield* store(programs => programs.suspend(waiting.lease))

      yield* store(programs => programs.finish(failed.lease, { status: 'failed', failureSummary: 'Smoke test failed' }))
      expect(yield* settled(waiting.runId, 'claim/claim-failing')).toEqual(
        Exit.succeed({ status: 'granted', resource: failing })
      )

      yield* store(programs => programs.stop(stopped.runId, 'Stopped by hand'))
      expect(yield* settled(waiting.runId, 'claim/claim-stopping')).toEqual(
        Exit.succeed({ status: 'granted', resource: stopping })
      )

      const left = yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .select()
            .from(resourceClaims)
            .where(inArray(resourceClaims.runId, [failed.runId, stopped.runId]))
        )
      )

      expect(left).toEqual([])
    })
  )

  it.live(
    'a resumed Run claims again what another Run took over or it let go of, and holds again what it still kept',
    () =>
      Effect.gen(function* () {
        const resource = `resume-${createId().slice(-8)}`.toLowerCase()
        const kept = `kept-${createId().slice(-8)}`.toLowerCase()
        const holder = yield* run(orchestrate())

        const early = `early-${createId().slice(-8)}`.toLowerCase()

        yield* claimAs(holder.lease, 'claim', resource)
        yield* claimAs(holder.lease, 'claim-kept', kept)
        yield* store(programs =>
          programs.releaseResource(holder.lease, { step: 'pass', deferredName: 'let_go/pass', resource: kept })
        )
        yield* claimAs(holder.lease, 'claim-kept-again', kept)
        yield* claimAs(holder.lease, 'claim-early', early)
        yield* store(programs =>
          programs.releaseResource(holder.lease, { step: 'let-go', deferredName: 'let_go/let-go', resource: early })
        )
        const freed = `freed-${createId().slice(-8)}`.toLowerCase()

        yield* claimAs(holder.lease, 'claim-freed', freed)
        yield* store(programs => programs.releaseClaim({ workspaceId, resource: freed, reason: 'Freed', actor: human }))
        yield* store(programs =>
          programs.releaseResource(holder.lease, {
            step: 'let-go-freed',
            deferredName: 'let_go/let-go-freed',
            resource: freed,
            claims: ['claim/claim-freed']
          })
        )
        yield* store(programs =>
          programs.finish(holder.lease, { status: 'failed', failureSummary: 'Smoke test failed', died: true })
        )

        const next = yield* run(orchestrate())

        yield* claimAs(next.lease, 'claim', resource)
        yield* claimAs(next.lease, 'claim-take-over', resource, true)
        expect(yield* claimsOf(resource)).toMatchObject({ runId: next.runId })

        yield* run(Effect.flatMap(RunOperations, operations => operations.resume(holder.runId)))

        // Its grant of the resource is gone, so its replay claims it again and waits for the Run that holds it now.
        const journal = yield* store(programs => programs.journal(holder.runId))

        expect(journal.deferreds).not.toHaveProperty('claim/claim')
        expect(journal.deferreds).toHaveProperty('claim/claim-kept')
        // One it let go of is claimed again, so its let go runs again after it.
        expect(journal.deferreds).not.toHaveProperty('claim/claim-early')
        expect(journal.deferreds).not.toHaveProperty('let_go/let-go')
        // So is one a person freed before its let-go found it.
        expect(journal.deferreds).not.toHaveProperty('claim/claim-freed')
        expect(journal.deferreds).not.toHaveProperty('let_go/let-go-freed')
        // One it holds now keeps its claims and let-goes, so its replay never lets it go.
        expect(journal.deferreds).toHaveProperty('claim/claim-kept-again')
        expect(journal.deferreds).toHaveProperty('let_go/pass')

        const still = yield* claimsOf(kept)

        expect(still).toMatchObject({ runId: holder.runId })
        expect(still?.keptAt).toBeUndefined()
      })
  )

  it.live(
    'a resumed Run asks again for a claim with no answer, and runs again a let-go from before they named claims',
    () =>
      Effect.gen(function* () {
        const resource = `stopped-${createId().slice(-8)}`.toLowerCase()
        const legacy = `legacy-${createId().slice(-8)}`.toLowerCase()
        const other = yield* run(orchestrate())
        const holder = yield* run(orchestrate())

        const records = (name: string, exit = journalSuccess(null)) =>
          store(programs => programs.recordActivity(holder.lease, { name, attempt: 1, exit }))

        yield* claimAs(other.lease, 'hold', resource)
        // Queued behind `other`, so its claim has no answer when the Run stops.
        yield* claimAs(holder.lease, 'queued', resource)
        yield* records('claim/queued')
        yield* records('claim/lost')
        yield* records('claim/refused', journalFailure('refused'))
        yield* claimAs(holder.lease, 'old', legacy)
        yield* records('claim/old')
        // As a bundle from before let-gos named the claims they end left it.
        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .insert(runJournalDeferreds)
              .values({ runId: holder.runId, name: 'let_go/old', exitJson: journalSuccess(null) })
          )
        )
        yield* records('let_go/old')
        yield* store(programs => programs.stop(holder.runId, 'Stopped by hand'))
        expect(yield* claimsOf(resource)).toMatchObject({ runId: other.runId, waiting: [] })

        // The resource is let go while the Run is stopped, so nothing grants the claim it waited with.
        yield* store(programs =>
          programs.releaseResource(other.lease, { step: 'let-go', deferredName: 'let_go/let-go', resource })
        )
        yield* run(Effect.flatMap(RunOperations, operations => operations.resume(holder.runId)))

        const journal = yield* store(programs => programs.journal(holder.runId))

        expect(Object.keys(journal.deferreds)).toEqual([])
        expect(Object.keys(journal.activities)).toEqual(['claim/refused/1'])

        const resumed = yield* run(leaseFor(holder.runId))

        if (resumed === undefined) return yield* Effect.die('the resumed Run was not leased')
        yield* claimAs(resumed, 'queued', resource)
        expect(yield* settled(holder.runId, 'claim/queued')).toEqual(Exit.succeed({ status: 'granted', resource }))
      })
  )

  it.live('a resumed Run claims and lets go again everything a bundle from before let-gos named their claims did', () =>
    Effect.gen(function* () {
      const freed = `freed-${createId().slice(-8)}`.toLowerCase()
      const again = `again-${createId().slice(-8)}`.toLowerCase()
      const kept = `kept-${createId().slice(-8)}`.toLowerCase()
      const holder = yield* run(orchestrate())

      // As such a bundle left it: its let-go freed the resource and journaled neither the resource nor the claims.
      const legacyLetGo = (step: string, resource: string) =>
        run(
          Effect.flatMap(KitmanDb, db =>
            Effect.gen(function* () {
              yield* db
                .delete(resourceClaims)
                .where(and(eq(resourceClaims.resource, resource), eq(resourceClaims.runId, holder.runId)))
              yield* db
                .insert(runJournalDeferreds)
                .values({ runId: holder.runId, name: `let_go/${step}`, exitJson: journalSuccess(null) })
            })
          )
        )

      const replay = (lease: ProgramLease) =>
        Effect.gen(function* () {
          yield* claimAs(lease, 'again-1', again)
          yield* claimAs(lease, 'kept', kept)
          yield* claimAs(lease, 'freed', freed)
          yield* letGoAs(lease, 'freed', freed)
          yield* letGoAs(lease, 'again', again)
          yield* claimAs(lease, 'again-2', again)
        })

      // Its first let-go came with two resources held, so which it freed cannot be read from the journal's order.
      const letGoAs = (lease: ProgramLease, step: string, resource: string) =>
        lease === holder.lease
          ? legacyLetGo(step, resource)
          : store(programs => programs.releaseResource(lease, { step, deferredName: `let_go/${step}`, resource }))

      yield* replay(holder.lease)
      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.update(runJournalDeferreds).set({ resource: null }).where(eq(runJournalDeferreds.runId, holder.runId))
        )
      )
      yield* store(programs =>
        programs.finish(holder.lease, { status: 'failed', failureSummary: 'Smoke test failed', died: true })
      )
      expect(yield* claimsOf(freed)).toBeUndefined()
      yield* run(Effect.flatMap(RunOperations, operations => operations.resume(holder.runId)))

      const journal = yield* store(programs => programs.journal(holder.runId))

      for (const name of [
        'claim/again-1',
        'claim/kept',
        'claim/freed',
        'let_go/freed',
        'let_go/again',
        'claim/again-2'
      ])
        expect(journal.deferreds).not.toHaveProperty(name)
      // What it still holds stays its own until the replay comes to it.
      expect(yield* claimsOf(kept)).toMatchObject({ runId: holder.runId })
      expect(yield* claimsOf(again)).toMatchObject({ runId: holder.runId })

      const resumed = yield* run(leaseFor(holder.runId))

      if (resumed === undefined) return yield* Effect.die('the resumed Run was not leased')
      yield* replay(resumed)

      expect(yield* claimsOf(freed)).toBeUndefined()
      expect(yield* claimsOf(kept)).toMatchObject({ runId: holder.runId })
      expect(yield* claimsOf(again)).toMatchObject({ runId: holder.runId })
      expect(yield* settled(holder.runId, 'claim/again-2')).toEqual(
        Exit.succeed({ status: 'granted', resource: again })
      )
    })
  )

  it.live('a resumed Run queues again for a resource it once waited for and lost', () =>
    Effect.gen(function* () {
      const resource = `queue-${createId().slice(-8)}`.toLowerCase()
      const first = yield* run(orchestrate())
      const holder = yield* run(orchestrate())

      yield* claimAs(first.lease, 'hold', resource)
      yield* claimAs(holder.lease, 'hold', resource)
      yield* store(programs => programs.suspend(holder.lease))
      yield* store(programs => programs.finish(first.lease, { status: 'completed', output: {} }))
      expect(yield* claimsOf(resource)).toMatchObject({ runId: holder.runId })
      const lease = yield* run(leaseFor(holder.runId))

      if (lease === undefined) return yield* Effect.die('the granted Run did not resume')
      yield* store(programs => programs.finish(lease, { status: 'failed', failureSummary: 'It failed' }))
      const next = yield* run(orchestrate())

      yield* claimAs(next.lease, 'hold', resource)
      yield* run(Effect.flatMap(RunOperations, operations => operations.resume(holder.runId)))
      const resumed = yield* run(leaseFor(holder.runId))

      if (resumed === undefined) return yield* Effect.die('the resumed Run was not leased')
      yield* claimAs(resumed, 'hold', resource)
      expect(yield* claimsOf(resource)).toMatchObject({ runId: next.runId, waiting: [holder.runId] })
    })
  )

  it.live("tells a Run nothing about a private Team's Run that kept a resource, though it may take it over", () =>
    Effect.gen(function* () {
      const resource = `secret-${createId().slice(-8)}`.toLowerCase()
      const privateTeam = `${teamId}-private`
      const holder = yield* run(orchestrate())

      yield* claimAs(holder.lease, 'claim', resource)
      yield* store(programs =>
        programs.finish(holder.lease, { status: 'failed', failureSummary: 'Leaked detail', died: true })
      )
      yield* run(
        Effect.flatMap(KitmanDb, db =>
          Effect.gen(function* () {
            const now = toDate(wallClockMillis())

            yield* db.insert(teams).values({
              id: privateTeam,
              organizationId: workspaceId,
              name: privateTeam,
              visibility: 'private',
              createdAt: now,
              updatedAt: now
            })
            yield* db.update(runs).set({ teamId: privateTeam }).where(eq(runs.id, holder.runId))
          })
        )
      )

      const next = yield* run(orchestrate())
      const hidden = { private: true, sameLoop: false }

      yield* claimAs(next.lease, 'claim', resource)
      expect(yield* settled(next.runId, 'claim/claim')).toEqual(
        Exit.succeed({ status: 'kept', resource, holder: hidden })
      )
      yield* claimAs(next.lease, 'claim-take-over', resource, true)
      expect(yield* settled(next.runId, 'claim/claim-take-over')).toEqual(
        Exit.succeed({ status: 'granted', resource, takenOverFrom: hidden })
      )
    })
  )

  it.live("keeps a private Team's claims out of sight of people outside it, and lets none of them release one", () =>
    Effect.gen(function* () {
      const resource = `private-${createId().slice(-8)}`.toLowerCase()
      const holder = yield* run(orchestrate())
      const outside = new Set([teamId])

      yield* claimAs(holder.lease, 'claim', resource)

      const listed = yield* store(programs => programs.listClaims(workspaceId, outside))

      expect(listed.find(claim => claim.resource === resource)).toBeUndefined()
      expect(
        yield* failure(
          Effect.flatMap(ProgramRunStore, programs =>
            programs.releaseClaim({ workspaceId, resource, reason: 'Not mine', actor: human, hiddenTeamIds: outside })
          )
        )
      ).toBe('not_found')
      expect(yield* claimsOf(resource)).toMatchObject({ runId: holder.runId })
    })
  )

  it.live(
    "keeps a private Team's merge, deploy and release turns out of sight of people outside it, who may neither hold nor let go of one",
    () =>
      Effect.gen(function* () {
        const suffix = createId().slice(-8).toLowerCase()
        const privateTeam = `${teamId}-repo-${suffix}`
        const secret = `${id}-Secret-${suffix}`
        const open = `${id}-open-${suffix}`
        const outside = new Set([privateTeam])
        const merge = `merge:${secret}:release-0.14.0`.toLowerCase()
        const release = `release:${secret}`.toLowerCase()
        const held = [merge, release]

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            Effect.gen(function* () {
              const now = toDate(wallClockMillis())

              yield* db.insert(teams).values({
                id: privateTeam,
                organizationId: workspaceId,
                name: privateTeam,
                visibility: 'private',
                createdAt: now,
                updatedAt: now
              })
              yield* db.insert(repoBindings).values(
                [
                  { id: secret, teamId: privateTeam },
                  { id: open, teamId }
                ].map(binding => ({
                  ...binding,
                  workspaceId,
                  provider: 'gitlab' as const,
                  host: 'gitlab.example.test',
                  owner: 'kitman',
                  name: binding.id,
                  defaultTargetBranch: 'main'
                }))
              )
            })
          )
        )

        for (const resource of held)
          yield* store(programs => programs.holdClaim({ workspaceId, resource, reason: 'rc.1 is cut', actor: holder }))

        const outsider = (use: (programs: ProgramRunStore['Service']) => Effect.Effect<void, Error>) =>
          failure(Effect.flatMap(ProgramRunStore, use))

        for (const resource of [...held, `deploy:${secret}:production`.toLowerCase()])
          expect(
            yield* outsider(programs =>
              programs.holdClaim({ workspaceId, resource, reason: 'Mine', actor: human, hiddenTeamIds: outside })
            )
          ).toBe('not_found')

        for (const resource of held) {
          expect(
            yield* outsider(programs =>
              programs.releaseClaim({ workspaceId, resource, reason: 'Not mine', actor: human, hiddenTeamIds: outside })
            )
          ).toBe('not_found')
          expect((yield* claimsOf(resource))?.heldBy).toMatchObject({ actorId: holder.actorId, reason: 'rc.1 is cut' })
        }

        const listed = yield* store(programs => programs.listClaims(workspaceId, outside))

        expect(listed.filter(claim => held.includes(claim.resource))).toEqual([])

        const visible = `deploy:${open}:production`.toLowerCase()

        yield* store(programs =>
          programs.holdClaim({ workspaceId, resource: visible, reason: 'Freeze', actor: human, hiddenTeamIds: outside })
        )
        expect(
          (yield* store(programs => programs.listClaims(workspaceId, outside))).find(
            claim => claim.resource === visible
          )
        ).toMatchObject({ heldBy: { actorId: human.actorId } })
        yield* store(programs =>
          programs.releaseClaim({
            workspaceId,
            resource: visible,
            reason: 'Thawed',
            actor: human,
            hiddenTeamIds: outside
          })
        )

        for (const resource of held) {
          yield* store(programs =>
            programs.releaseClaim({ workspaceId, resource, reason: 'rc.1 shipped', actor: holder })
          )
          expect(yield* claimsOf(resource)).toBeUndefined()
        }
      })
  )

  it.live("never releases a private Team's claim that took over a visible one while the release checked it", () =>
    Effect.gen(function* () {
      const resource = `swap-${createId().slice(-8)}`.toLowerCase()
      const privateTeam = `${teamId}-swap-${createId().slice(-6)}`.toLowerCase()
      const visible = yield* run(orchestrate())
      const secret = yield* run(orchestrate())

      yield* claimAs(visible.lease, 'claim', resource)
      yield* run(
        Effect.flatMap(KitmanDb, db =>
          Effect.gen(function* () {
            const now = toDate(wallClockMillis())

            yield* db.insert(teams).values({
              id: privateTeam,
              organizationId: workspaceId,
              name: privateTeam,
              visibility: 'private',
              createdAt: now,
              updatedAt: now
            })
            yield* db.update(runs).set({ teamId: privateTeam }).where(eq(runs.id, secret.runId))
          })
        )
      )

      // The private Run takes the claim over, committing only once the release has read the visible holder.
      const takeOver = run(
        Effect.flatMap(KitmanDb, db =>
          db.transaction(tx =>
            Effect.andThen(
              tx
                .update(resourceClaims)
                .set({ runId: secret.runId })
                .where(and(eq(resourceClaims.workspaceId, workspaceId), eq(resourceClaims.resource, resource))),
              tx.execute(sql`select pg_sleep(1)`)
            )
          )
        )
      )

      const release = Effect.andThen(
        Effect.sleep('200 millis'),
        run(
          Effect.flatMap(ProgramRunStore, programs =>
            programs
              .releaseClaim({
                workspaceId,
                resource,
                reason: 'Not theirs',
                actor: human,
                hiddenTeamIds: new Set([privateTeam])
              })
              .pipe(
                Effect.as('released'),
                Effect.catch(error => Effect.succeed(error instanceof ApplicationError ? error.code : error.message))
              )
          )
        )
      )

      const [, released] = yield* Effect.all([takeOver, release], { concurrency: 2 })

      expect(released).toBe('not_found')
      expect(yield* claimsOf(resource)).toMatchObject({ runId: secret.runId })
    })
  )

  it.live('a person releases a resource with why, which is audited, and the oldest waiting Run gets it', () =>
    Effect.gen(function* () {
      const resource = `prod-${createId().slice(-8)}`.toLowerCase()
      const holder = yield* run(orchestrate())
      const waiting = yield* run(orchestrate())

      yield* claimAs(holder.lease, 'claim', resource)
      yield* claimAs(waiting.lease, 'claim', resource)
      yield* store(programs =>
        programs.releaseClaim({ workspaceId, resource, reason: 'Rolled back by hand', actor: human })
      )

      expect(yield* settled(waiting.runId, 'claim/claim')).toEqual(Exit.succeed({ status: 'granted', resource }))
      expect(yield* claimsOf(resource)).toMatchObject({ runId: waiting.runId })

      const [audited] = yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .select()
            .from(auditEvents)
            .where(and(eq(auditEvents.workspaceId, workspaceId), eq(auditEvents.entityId, holder.runId)))
        )
      )

      expect(audited).toMatchObject({
        action: 'resource_claim.released',
        actorId: 'user-1',
        metadataJson: { resource, reason: 'Rolled back by hand' }
      })
      expect(
        yield* failure(
          Effect.flatMap(ProgramRunStore, programs =>
            programs.releaseClaim({ workspaceId, resource: 'nothing-held', reason: 'x', actor: human })
          )
        )
      ).toBe('not_found')
    })
  )

  it.live('a Run lets go early, a deleted holder frees its claims, and a Loop without the capability is refused', () =>
    Effect.gen(function* () {
      const resource = `qa-${createId().slice(-8)}`.toLowerCase()
      const holder = yield* run(orchestrate())

      yield* claimAs(holder.lease, 'claim', resource)
      yield* store(programs =>
        programs.releaseResource(holder.lease, { step: 'let-go', deferredName: 'let_go/let-go', resource })
      )

      expect(yield* settled(holder.runId, 'let_go/let-go')).toEqual(Exit.succeed(null))
      expect(yield* claimsOf(resource)).toBeUndefined()

      const deleted = yield* run(orchestrate())

      yield* claimAs(deleted.lease, 'claim', resource)
      yield* run(Effect.flatMap(KitmanDb, db => db.delete(runs).where(eq(runs.id, deleted.runId))))

      const left = yield* run(
        Effect.flatMap(KitmanDb, db => db.select().from(resourceClaims).where(eq(resourceClaims.runId, deleted.runId)))
      )

      expect(left).toEqual([])

      const refused = yield* run(orchestrate(unclaimingSlug))

      expect(
        yield* failure(
          Effect.flatMap(ProgramRunStore, programs =>
            programs.claimResource(refused.lease, {
              step: 'claim',
              deferredName: 'claim/claim',
              resource,
              takeOver: false
            })
          )
        )
      ).toBe('capability_denied')
    })
  )

  it.live('a let-go frees nothing a claim granted after every one it ends holds, as a replay ending sooner sends', () =>
    Effect.gen(function* () {
      const resource = `stage-${createId().slice(-8)}`.toLowerCase()
      const holder = yield* run(orchestrate())

      const letGoAs = (step: string, claims: readonly string[]) =>
        store(programs =>
          programs.releaseResource(holder.lease, { step, deferredName: `let_go/${step}`, resource, claims })
        )

      yield* claimAs(holder.lease, 'review[a]/hold-a', resource)
      yield* claimAs(holder.lease, 'review[b]/hold-b', resource)
      yield* letGoAs('review[a]/let-go:hold-a', ['claim/review[a]/hold-a', 'claim/review[b]/hold-b'])

      expect(yield* claimsOf(resource)).toBeUndefined()

      yield* claimAs(holder.lease, 'later', resource)
      const waiting = yield* run(orchestrate())

      yield* claimAs(waiting.lease, 'claim', resource)
      yield* letGoAs('review[b]/let-go:hold-b', ['claim/review[b]/hold-b'])

      expect(yield* settled(holder.runId, 'let_go/review[b]/let-go:hold-b')).toEqual(Exit.succeed(null))
      expect(yield* claimsOf(resource)).toMatchObject({ runId: holder.runId, waiting: [waiting.runId] })

      yield* letGoAs('let-go:later', ['claim/later'])

      expect(yield* claimsOf(resource)).toMatchObject({ runId: waiting.runId })
    })
  )

  it.live('a let-go frees nothing an older sibling claim it does not name holds, though another let-go skipped', () =>
    Effect.gen(function* () {
      const resource = `stage-${createId().slice(-8)}`.toLowerCase()
      const holder = yield* run(orchestrate())

      const letGoAs = (step: string, claims: readonly string[]) =>
        store(programs =>
          programs.releaseResource(holder.lease, { step, deferredName: `let_go/${step}`, resource, claims })
        )

      yield* claimAs(holder.lease, 'review[b]/hold-b', resource)
      yield* claimAs(holder.lease, 'review[c]/hold-c', resource)
      yield* claimAs(holder.lease, 'review[a]/hold-a', resource)
      const waiting = yield* run(orchestrate())

      yield* claimAs(waiting.lease, 'claim', resource)
      yield* letGoAs('review[a]/let-go:hold-a', ['claim/review[a]/hold-a'])

      expect(yield* settled(holder.runId, 'let_go/review[a]/let-go:hold-a')).toEqual(Exit.succeed(null))
      expect(yield* claimsOf(resource)).toMatchObject({ runId: holder.runId, waiting: [waiting.runId] })

      yield* letGoAs('review[b]/let-go:hold-b', ['claim/review[a]/hold-a', 'claim/review[b]/hold-b'])

      expect(yield* claimsOf(resource)).toMatchObject({ runId: holder.runId, waiting: [waiting.runId] })

      yield* letGoAs('review[c]/let-go:hold-c', [
        'claim/review[a]/hold-a',
        'claim/review[b]/hold-b',
        'claim/review[c]/hold-c'
      ])

      expect(yield* claimsOf(resource)).toMatchObject({ runId: waiting.runId })
    })
  )

  it.live('a claim a let-go ended, or one sent again, is never granted or queued again', () =>
    Effect.gen(function* () {
      const resource = `stage-${createId().slice(-8)}`.toLowerCase()
      const holder = yield* run(orchestrate())
      const waiting = yield* run(orchestrate())

      const letGoAs = (step: string, claims: readonly string[]) =>
        store(programs =>
          programs.releaseResource(holder.lease, { step, deferredName: `let_go/${step}`, resource, claims })
        )

      // Ended before its request came, as a request held up behind a Step's end is.
      yield* letGoAs('let-go:late', ['claim/late'])
      yield* claimAs(holder.lease, 'late', resource)
      expect(yield* settled(holder.runId, 'claim/late')).toBeUndefined()
      expect(yield* claimsOf(resource)).toBeUndefined()

      yield* claimAs(holder.lease, 'hold', resource)
      yield* claimAs(waiting.lease, 'hold', resource)
      yield* letGoAs('let-go:hold', ['claim/hold'])
      expect(yield* claimsOf(resource)).toMatchObject({ runId: waiting.runId })

      // Sent again once it was let go, it takes nothing back from the Run that has it now.
      yield* claimAs(holder.lease, 'hold', resource)
      expect(yield* claimsOf(resource)).toMatchObject({ runId: waiting.runId, waiting: [] })

      // A let-go sent again does nothing either.
      yield* claimAs(holder.lease, 'again', resource)
      yield* letGoAs('let-go:hold', ['claim/hold', 'claim/again'])
      expect(yield* claimsOf(resource)).toMatchObject({ runId: waiting.runId, waiting: [holder.runId] })
    })
  )

  it.live("a let-go ends only claims of the resource it names, leaving another resource's queued claim", () =>
    Effect.gen(function* () {
      const resource = `stage-${createId().slice(-8)}`.toLowerCase()
      const elsewhere = `else-${createId().slice(-8)}`.toLowerCase()
      const other = yield* run(orchestrate())
      const holder = yield* run(orchestrate())

      yield* claimAs(other.lease, 'hold', elsewhere)
      yield* claimAs(holder.lease, 'hold', resource)
      yield* claimAs(holder.lease, 'queued', elsewhere)
      yield* store(programs =>
        programs.releaseResource(holder.lease, {
          step: 'let-go',
          deferredName: 'let_go/let-go',
          resource,
          claims: ['claim/hold', 'claim/queued']
        })
      )
      expect(yield* claimsOf(resource)).toBeUndefined()
      expect(yield* claimsOf(elsewhere)).toMatchObject({ runId: other.runId, waiting: [holder.runId] })

      yield* store(programs =>
        programs.releaseResource(other.lease, { step: 'let-go', deferredName: 'let_go/let-go', resource: elsewhere })
      )
      expect(yield* settled(holder.runId, 'claim/queued')).toEqual(
        Exit.succeed({ status: 'granted', resource: elsewhere })
      )
    })
  )

  it.live('a Run handed a resource gets each of its claims queued for it, ahead of any other Run', () =>
    Effect.gen(function* () {
      const resource = `stage-${createId().slice(-8)}`.toLowerCase()
      const holder = yield* run(orchestrate())
      const next = yield* run(orchestrate())
      const later = yield* run(orchestrate())

      yield* claimAs(holder.lease, 'hold', resource)
      yield* claimAs(next.lease, 'deploy', resource)
      yield* claimAs(later.lease, 'hold', resource)
      yield* claimAs(next.lease, 'step/hold', resource)
      yield* store(programs => programs.finish(holder.lease, { status: 'failed', failureSummary: 'It failed' }))

      expect(yield* settled(next.runId, 'claim/deploy')).toEqual(Exit.succeed({ status: 'granted', resource }))
      expect(yield* settled(next.runId, 'claim/step/hold')).toEqual(Exit.succeed({ status: 'granted', resource }))
      expect(yield* claimsOf(resource)).toMatchObject({ runId: next.runId, waiting: [later.runId] })
    })
  )

  it.live('a Run settling while a hand-on picks it is passed over, so it holds nothing afterwards', () =>
    Effect.gen(function* () {
      const resource = `target-${createId().slice(-8)}`.toLowerCase()
      const holder = yield* run(orchestrate())
      const stopping = yield* run(orchestrate())
      const next = yield* run(orchestrate())
      const locked = yield* Deferred.make<number>()
      const settle = yield* Deferred.make<void>()

      yield* claimAs(holder.lease, 'hold', resource)
      yield* claimAs(stopping.lease, 'hold', resource)
      yield* claimAs(next.lease, 'hold', resource)

      // What stopping the Run does first: lock it and settle it.
      const stop = yield* Effect.forkChild(
        run(
          Effect.flatMap(KitmanDb, db =>
            db.transaction(tx =>
              Effect.gen(function* () {
                const [row] = yield* tx
                  .select({ pid: sql<number>`pg_backend_pid()` })
                  .from(runs)
                  .where(eq(runs.id, stopping.runId))
                  .for('no key update')

                yield* Deferred.succeed(locked, row?.pid ?? 0)
                yield* Deferred.await(settle)
                yield* tx.update(runs).set({ status: 'canceled' }).where(eq(runs.id, stopping.runId))
              })
            )
          )
        )
      )

      const pid = yield* Deferred.await(locked)

      const finish = yield* Effect.forkChild(
        store(programs => programs.finish(holder.lease, { status: 'failed', failureSummary: 'It failed' }))
      )

      // The hand-on waits on the settling Run's lock before it grants it anything.
      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .select({
              blocked: sql<boolean>`exists (select 1 from pg_stat_activity where ${pid}::int = any(pg_blocking_pids(pid)))`
            })
            .from(runs)
            .where(eq(runs.id, stopping.runId))
        )
      ).pipe(Effect.repeat({ until: ([row]) => row?.blocked === true, schedule: Schedule.spaced('20 millis') }))
      yield* Deferred.succeed(settle, undefined)
      yield* Fiber.join(stop)
      yield* Fiber.join(finish)

      expect(yield* settled(stopping.runId, 'claim/hold')).toBeUndefined()
      expect(yield* claimsOf(resource)).toMatchObject({ runId: next.runId })
    })
  )

  it.live('a let-go drops the claims it names that are still queued, and no others', () =>
    Effect.gen(function* () {
      const resource = `stage-${createId().slice(-8)}`.toLowerCase()
      const holder = yield* run(orchestrate())
      const stopped = yield* run(orchestrate())
      const waiting = yield* run(orchestrate())

      yield* claimAs(holder.lease, 'hold', resource)
      yield* claimAs(stopped.lease, 'lost/hold', resource)
      yield* claimAs(waiting.lease, 'hold', resource)
      yield* store(programs =>
        programs.releaseResource(stopped.lease, {
          step: 'lost/let-go:hold',
          deferredName: 'let_go/lost/let-go:hold',
          resource,
          claims: ['claim/lost/hold']
        })
      )
      expect(yield* claimsOf(resource)).toMatchObject({ runId: holder.runId, waiting: [waiting.runId] })

      yield* store(programs =>
        programs.releaseResource(holder.lease, { step: 'let-go', deferredName: 'let_go/let-go', resource })
      )
      expect(yield* claimsOf(resource)).toMatchObject({ runId: waiting.runId })
    })
  )

  it.live('a Run letting go takes its Run and then the resource, as stopping it does', () =>
    Effect.gen(function* () {
      const resource = `merge:repo:order-${createId().slice(-8)}`.toLowerCase()
      const holding = yield* run(orchestrate())
      const stopperPid = yield* Deferred.make<number>()
      const releaseWaits = yield* Deferred.make<void>()
      const ofRun = eq(runs.id, holding.runId)

      yield* claimAs(holding.lease, 'claim', resource)

      // What stopping a Run does: lock the Run, then the resources it holds.
      const stopping = yield* Effect.forkChild(
        run(
          Effect.flatMap(KitmanDb, db =>
            db.transaction(tx =>
              Effect.gen(function* () {
                const [locked] = yield* tx
                  .select({ pid: sql<number>`pg_backend_pid()` })
                  .from(runs)
                  .where(ofRun)
                  .for('no key update')

                yield* Deferred.succeed(stopperPid, locked?.pid ?? 0)
                yield* Deferred.await(releaseWaits)
                yield* tx.execute(sql`set local lock_timeout = '500ms'`)
                yield* tx.execute(
                  sql`select pg_advisory_xact_lock(hashtextextended(${`resource_claim:${workspaceId}:${resource}`}, 0))`
                )
              })
            )
          )
        )
      )

      const pid = yield* Deferred.await(stopperPid)

      const releasing = yield* Effect.forkChild(
        store(programs =>
          programs.releaseResource(holding.lease, { step: 'let-go', deferredName: 'let_go/let-go', resource })
        )
      )

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .select({
              blocked: sql<boolean>`exists (select 1 from pg_stat_activity where ${pid}::int = any(pg_blocking_pids(pid)))`
            })
            .from(runs)
            .where(ofRun)
        )
      ).pipe(Effect.repeat({ until: ([row]) => row?.blocked === true, schedule: Schedule.spaced('20 millis') }))
      yield* Deferred.succeed(releaseWaits, undefined)

      yield* Fiber.join(stopping)
      yield* Fiber.join(releasing)

      expect(yield* claimsOf(resource)).toBeUndefined()
    })
  )

  it.live("a person's hold keeps every Run waiting, saying who and why, until let go, then the oldest gets it", () =>
    Effect.gen(function* () {
      const resource = `merge:repo:rc-${createId().slice(-8)}`.toLowerCase()

      yield* store(programs =>
        programs.holdClaim({ workspaceId, resource, reason: '0.14.0-rc.1 is cut', actor: holder })
      )

      const first = yield* run(orchestrate(loopSlug, 'cr-first'))

      yield* claimAs(first.lease, 'turn:1', resource, false, 'cr-first')
      yield* store(programs => programs.suspend(first.lease))

      const second = yield* run(orchestrate(loopSlug, 'cr-second'))

      yield* claimAs(second.lease, 'turn:1', resource, false, 'cr-second')
      yield* store(programs => programs.suspend(second.lease))

      expect(yield* settled(first.runId, 'claim/turn:1')).toBeUndefined()
      expect(yield* store(programs => programs.waiting(first.runId))).toContainEqual({
        kind: 'claim',
        name: 'turn:1',
        resource,
        heldBy: { actorId: holder.actorId, name: 'Ada', since: expect.any(String), reason: '0.14.0-rc.1 is cut' }
      })
      expect(yield* claimsOf(resource)).toEqual({
        resource,
        heldBy: {
          actorType: 'human',
          actorId: holder.actorId,
          name: 'Ada',
          reason: '0.14.0-rc.1 is cut',
          heldAt: expect.any(String),
          letThrough: []
        },
        waiting: [first.runId, second.runId]
      })
      expect(
        yield* failure(
          Effect.flatMap(ProgramRunStore, programs =>
            programs.holdClaim({ workspaceId, resource, reason: 'Mine too', actor: human })
          )
        )
      ).toBe('conflict')

      yield* store(programs => programs.releaseClaim({ workspaceId, resource, reason: 'rc.1 shipped', actor: human }))

      expect(yield* settled(first.runId, 'claim/turn:1')).toEqual(Exit.succeed({ status: 'granted', resource }))
      expect(yield* settled(second.runId, 'claim/turn:1')).toBeUndefined()
      expect(yield* claimsOf(resource)).toMatchObject({ runId: first.runId, waiting: [second.runId] })
      expect((yield* claimsOf(resource))?.heldBy).toBeUndefined()

      const resumed = yield* run(leaseFor(first.runId))

      if (resumed === undefined) return yield* Effect.die('the first Run did not resume')
      yield* store(programs => programs.finish(resumed, { status: 'completed', output: {} }))

      expect(yield* settled(second.runId, 'claim/turn:1')).toEqual(Exit.succeed({ status: 'granted', resource }))
      expect((yield* audited(resource)).map(entry => [entry.action, entry.actorId, entry.metadataJson])).toEqual(
        expect.arrayContaining([
          ['resource_claim.held', holder.actorId, { resource, reason: '0.14.0-rc.1 is cut' }],
          ['resource_claim.hold_released', human.actorId, { resource, reason: 'rc.1 shipped', heldBy: holder.actorId }]
        ])
      )
    })
  )

  it.live('a Run holding a resource keeps it under a new hold, which then holds it once the Run lets go', () =>
    Effect.gen(function* () {
      const resource = `merge:repo:hold-${createId().slice(-8)}`.toLowerCase()
      const merging = yield* run(orchestrate())

      yield* claimAs(merging.lease, 'turn:1', resource)
      yield* store(programs => programs.holdClaim({ workspaceId, resource, reason: 'Cutting rc.2', actor: holder }))

      const next = yield* run(orchestrate())

      yield* claimAs(next.lease, 'turn:1', resource)
      yield* store(programs => programs.suspend(next.lease))

      expect(yield* claimsOf(resource)).toMatchObject({
        runId: merging.runId,
        heldBy: { actorId: holder.actorId },
        waiting: [next.runId]
      })

      yield* store(programs =>
        programs.releaseResource(merging.lease, { step: 'pass-turn:1', deferredName: 'let_go/pass-turn:1', resource })
      )

      expect(yield* settled(next.runId, 'claim/turn:1')).toBeUndefined()
      expect(yield* claimsOf(resource)).toEqual(
        expect.objectContaining({ heldBy: expect.objectContaining({ actorId: holder.actorId }), waiting: [next.runId] })
      )
      expect((yield* claimsOf(resource))?.runId).toBeUndefined()
    })
  )

  it.live('a ChangeRequest let through takes the held turn, and the turn stays held for the others', () =>
    Effect.gen(function* () {
      const resource = `merge:repo:through-${createId().slice(-8)}`.toLowerCase()
      const changeRequestId = `${id}-fix`

      yield* store(programs => programs.holdClaim({ workspaceId, resource, reason: 'Stabilising rc.1', actor: holder }))

      const other = yield* run(orchestrate(loopSlug, 'cr-other'))

      yield* claimAs(other.lease, 'turn:1', resource, false, 'cr-other')
      yield* store(programs => programs.suspend(other.lease))

      const fix = yield* run(orchestrate(loopSlug, changeRequestId))

      yield* claimAs(fix.lease, 'turn:1', resource, false, changeRequestId)
      yield* store(programs => programs.suspend(fix.lease))

      yield* store(programs => programs.letThrough({ workspaceId, resource, changeRequestId, actor: human }))

      expect(yield* settled(fix.runId, 'claim/turn:1')).toEqual(Exit.succeed({ status: 'granted', resource }))
      expect(yield* settled(other.runId, 'claim/turn:1')).toBeUndefined()
      expect(yield* store(programs => programs.waiting(other.runId))).toContainEqual(
        expect.objectContaining({ kind: 'claim', heldBy: expect.objectContaining({ reason: 'Stabilising rc.1' }) })
      )
      expect(yield* claimsOf(resource)).toMatchObject({
        runId: fix.runId,
        heldBy: { letThrough: [changeRequestId] },
        waiting: [other.runId]
      })

      const resumed = yield* run(leaseFor(fix.runId))

      if (resumed === undefined) return yield* Effect.die('the let-through Run did not resume')
      yield* store(programs =>
        programs.releaseResource(resumed, { step: 'pass-turn:1', deferredName: 'let_go/pass-turn:1', resource })
      )

      expect(yield* settled(other.runId, 'claim/turn:1')).toBeUndefined()

      // Let through, it takes the turn again at once, as Conductor does after passing it before a long Step.
      yield* claimAs(resumed, 'turn:2', resource, false, changeRequestId)
      expect(yield* settled(fix.runId, 'claim/turn:2')).toEqual(Exit.succeed({ status: 'granted', resource }))

      expect((yield* audited(changeRequestId)).map(entry => [entry.action, entry.actorId])).toEqual([
        ['resource_claim.let_through', human.actorId]
      ])
      expect(
        yield* failure(
          Effect.flatMap(ProgramRunStore, programs =>
            programs.letThrough({ workspaceId, resource: 'merge:nobody', changeRequestId, actor: human })
          )
        )
      ).toBe('not_found')
    })
  )

  it.live(
    'a deploy target kept by a Run whose program died under a hold goes, once let through or let go, to the waiting Run taking it over',
    () =>
      Effect.gen(function* () {
        const resource = `deploy:repo:kept-${createId().slice(-8)}`.toLowerCase()
        const failed = yield* run(orchestrate())

        yield* claimAs(failed.lease, 'turn:1', resource)
        yield* store(programs =>
          programs.finish(failed.lease, { status: 'failed', failureSummary: 'Merge failed', died: true })
        )
        yield* store(programs => programs.holdClaim({ workspaceId, resource, reason: 'Cutting rc.3', actor: holder }))

        const asking = yield* run(orchestrate(loopSlug, 'cr-asking'))

        yield* claimAs(asking.lease, 'turn:1', resource, false, 'cr-asking')
        yield* store(programs => programs.suspend(asking.lease))

        const taking = yield* run(orchestrate(loopSlug, 'cr-taking'))

        yield* claimAs(taking.lease, 'turn:1-take-over', resource, true, 'cr-taking')
        yield* store(programs => programs.suspend(taking.lease))

        expect(yield* settled(asking.runId, 'claim/turn:1')).toBeUndefined()
        expect(yield* settled(taking.runId, 'claim/turn:1-take-over')).toBeUndefined()

        yield* store(programs =>
          programs.letThrough({ workspaceId, resource, changeRequestId: 'cr-asking', actor: human })
        )

        const keptBy = expect.objectContaining({ runId: failed.runId, status: 'failed', reason: 'Merge failed' })

        expect(yield* settled(asking.runId, 'claim/turn:1')).toEqual(
          Exit.succeed({ status: 'kept', resource, holder: keptBy })
        )
        expect(yield* settled(taking.runId, 'claim/turn:1-take-over')).toBeUndefined()

        yield* store(programs => programs.releaseClaim({ workspaceId, resource, reason: 'rc.3 cut', actor: human }))

        expect(yield* settled(taking.runId, 'claim/turn:1-take-over')).toEqual(
          Exit.succeed({ status: 'granted', resource, takenOverFrom: keptBy })
        )
        expect(yield* claimsOf(resource)).toMatchObject({ runId: taking.runId, runStatus: 'running' })
      })
  )

  it.live('a Run whose program died lets go its merge turn, to the next waiting Run, and keeps its other claims', () =>
    Effect.gen(function* () {
      const turn = mergeTurnResource('repo', `dead-${createId().slice(-8)}`)
      const target = `deploy:repo:dead-${createId().slice(-8)}`.toLowerCase()
      const died = yield* run(orchestrate())
      const next = yield* run(orchestrate())

      yield* claimAs(died.lease, 'turn:1', turn)
      yield* claimAs(died.lease, 'target', target)
      yield* claimAs(next.lease, 'turn:1', turn)
      yield* store(programs => programs.suspend(next.lease))
      yield* store(programs =>
        programs.finish(died.lease, { status: 'failed', failureSummary: 'It was stuck', died: true })
      )

      expect(yield* settled(next.runId, 'claim/turn:1')).toEqual(Exit.succeed({ status: 'granted', resource: turn }))
      expect(yield* claimsOf(turn)).toMatchObject({ runId: next.runId, runStatus: 'running' })
      expect(yield* claimsOf(target)).toMatchObject({ runId: died.runId, keptReason: 'It was stuck' })
    })
  )

  it.live("a dead holder's waiters the hold does not let through keep waiting for the hold", () =>
    Effect.gen(function* () {
      const resource = `deploy:repo:fail-${createId().slice(-8)}`.toLowerCase()
      const merging = yield* run(orchestrate())

      yield* claimAs(merging.lease, 'turn:1', resource)
      yield* store(programs => programs.holdClaim({ workspaceId, resource, reason: 'Cutting rc.4', actor: holder }))

      const held = yield* run(orchestrate(loopSlug, 'cr-held'))

      yield* claimAs(held.lease, 'turn:1', resource, false, 'cr-held')
      yield* store(programs => programs.suspend(held.lease))
      yield* store(programs =>
        programs.finish(merging.lease, { status: 'failed', failureSummary: 'Merge failed', died: true })
      )

      expect(yield* settled(held.runId, 'claim/turn:1')).toBeUndefined()
      expect(yield* claimsOf(resource)).toMatchObject({ runId: merging.runId, waiting: [held.runId] })

      yield* store(programs => programs.releaseClaim({ workspaceId, resource, reason: 'rc.4 cut', actor: human }))

      expect(yield* settled(held.runId, 'claim/turn:1')).toEqual(
        Exit.succeed({ status: 'kept', resource, holder: expect.objectContaining({ runId: merging.runId }) })
      )
    })
  )

  it.live('a Run claims for another ChangeRequest as for none: it takes a free turn, and no let-through', () =>
    Effect.gen(function* () {
      const free = `merge:repo:own-${createId().slice(-8)}`.toLowerCase()
      const held = `merge:repo:own-held-${createId().slice(-8)}`.toLowerCase()
      const releasing = yield* run(orchestrate(loopSlug, 'cr-own'))

      yield* claimAs(releasing.lease, 'turn:1', free, false, 'cr-another')
      expect(yield* settled(releasing.runId, 'claim/turn:1')).toEqual(
        Exit.succeed({ status: 'granted', resource: free })
      )

      yield* store(programs =>
        programs.holdClaim({ workspaceId, resource: held, reason: 'Cutting rc.5', actor: holder })
      )
      yield* store(programs =>
        programs.letThrough({ workspaceId, resource: held, changeRequestId: 'cr-another', actor: human })
      )
      yield* claimAs(releasing.lease, 'turn:2', held, false, 'cr-another')

      expect(yield* settled(releasing.runId, 'claim/turn:2')).toBeUndefined()
    })
  )

  it.live("a hold placed by an agent for a person is the person's, and audited with both", () =>
    Effect.gen(function* () {
      const resource = `merge:repo:mcp-${createId().slice(-8)}`.toLowerCase()
      const agent = { actorType: 'delegated_agent', actorId: `${id}-agent`, delegatedByUserId: holder.actorId }

      yield* store(programs => programs.holdClaim({ workspaceId, resource, reason: 'From MCP', actor: agent }))

      expect((yield* claimsOf(resource))?.heldBy).toMatchObject({
        actorType: 'human',
        actorId: holder.actorId,
        name: 'Ada'
      })
      expect(
        (yield* audited(resource)).map(entry => [entry.action, entry.actorType, entry.actorId, entry.delegatedByUserId])
      ).toEqual([['resource_claim.held', 'delegated_agent', agent.actorId, holder.actorId]])
    })
  )
})
