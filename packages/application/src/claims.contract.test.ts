import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { createId, decodeJournalExit } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  auditEvents,
  organizations,
  resourceClaims,
  runJournalDeferreds,
  runnerReplicas,
  runners,
  runs,
  stepAttempts,
  teams
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { and, eq, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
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

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())
  const hostId = `${id}-host`
  const agentId = `${id}-agent`

  yield* db.insert(organizations).values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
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
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })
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
  const orchestrate = (loop = loopSlug) =>
    Effect.gen(function* () {
      const admitted = yield* (yield* ProgramRunStore).admit({
        workspaceId,
        teamId,
        loop,
        input: {},
        actor: human,
        requestedByUserId: 'user-1'
      })

      const lease = yield* leaseFor(admitted.id)

      if (lease === undefined) return yield* Effect.die(`no orchestration for ${admitted.id}`)

      return { runId: admitted.id, lease }
    })

  const claimAs = (lease: ProgramLease, step: string, resource: string, takeOver = false) =>
    store(programs => programs.claimResource(lease, { step, deferredName: `claim/${step}`, resource, takeOver }))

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

  it.live('a Run that fails keeps its claim with why, and the next Run is offered it and may take it over', () =>
    Effect.gen(function* () {
      const resource = `deploy-${createId().slice(-8)}`.toLowerCase()
      const holder = yield* run(orchestrate())

      yield* claimAs(holder.lease, 'claim', resource)

      const waiting = yield* run(orchestrate(otherSlug))

      yield* claimAs(waiting.lease, 'claim', resource)
      yield* store(programs => programs.suspend(waiting.lease))
      yield* store(programs => programs.finish(holder.lease, { status: 'failed', failureSummary: 'Smoke test failed' }))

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

  it.live('a resumed Run claims again what another Run took over meanwhile, and holds again what it still kept', () =>
    Effect.gen(function* () {
      const resource = `resume-${createId().slice(-8)}`.toLowerCase()
      const kept = `kept-${createId().slice(-8)}`.toLowerCase()
      const holder = yield* run(orchestrate())

      yield* claimAs(holder.lease, 'claim', resource)
      yield* claimAs(holder.lease, 'claim-kept', kept)
      yield* store(programs => programs.finish(holder.lease, { status: 'failed', failureSummary: 'Smoke test failed' }))

      const next = yield* run(orchestrate())

      yield* claimAs(next.lease, 'claim', resource)
      yield* claimAs(next.lease, 'claim-take-over', resource, true)
      expect(yield* claimsOf(resource)).toMatchObject({ runId: next.runId })

      yield* run(Effect.flatMap(RunOperations, operations => operations.resume(holder.runId)))

      // Its grant of the resource is gone, so its replay claims it again and waits for the Run that holds it now.
      const journal = yield* store(programs => programs.journal(holder.runId))

      expect(journal.deferreds).not.toHaveProperty('claim/claim')
      expect(journal.deferreds).toHaveProperty('claim/claim-kept')

      const still = yield* claimsOf(kept)

      expect(still).toMatchObject({ runId: holder.runId })
      expect(still?.keptAt).toBeUndefined()
    })
  )

  it.live("tells a Run nothing about a private Team's Run that kept a resource, though it may take it over", () =>
    Effect.gen(function* () {
      const resource = `secret-${createId().slice(-8)}`.toLowerCase()
      const privateTeam = `${teamId}-private`
      const holder = yield* run(orchestrate())

      yield* claimAs(holder.lease, 'claim', resource)
      yield* store(programs => programs.finish(holder.lease, { status: 'failed', failureSummary: 'Leaked detail' }))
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
})
