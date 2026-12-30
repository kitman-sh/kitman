import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { canonicalSha256, createId, decodeJournalExit, JournalWaitTimedOut, type TriggerIngress } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { encodeJsonStringSync } from '@kitman/core/json'
import type { JsonValue } from '@kitman/core/runtime-type'
import {
  agentHosts,
  agents,
  changeRequests,
  changeRequestTasks,
  members,
  notifications,
  organizations,
  teams,
  repoBindings,
  runnerReplicas,
  runners,
  runs,
  scheduleVersions,
  users,
  visions
} from '@kitman/db'
import { scratchDatabase } from '@kitman/db/migration-test-support'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { seedTask, seedTeam } from '@kitman/db/test-tasks'
import { and, eq, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { KitmanDb, KitmanDbLive } from './db'
import { TasksLive } from '@kitman/tasks/infrastructure'
import { EventService, EventServiceLive } from './event.service'
import { kitmanApprovalIngress } from './kitman-approval'
import { reportedPipelineIngress } from './reported-pipeline'
import { ProgramEvents, ProgramEventsLive } from './program-events'
import { ProgramRunStore, ProgramRunStoreLive, type ClaimedOrchestration, type ProgramLease } from './program-run.store'
import { ScheduleDispatcherLive } from './schedule-dispatcher'
import { deployedLoop } from './deployed-loop.test-support'
import { ScheduleHost, ScheduleHostLive } from './schedule-host'
import { programLoopDetail } from './loop-catalog'
import { setTeamWhenClause } from './when-clause-switches'

const postgresUrl = testPostgresUrl

const contract = postgresUrl === undefined ? describe.skip : describe

const id = `program-events-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const teamId = `${id}-team`

const ownerId = `${id}-owner`

const sharedRunnerId = `${id}-shared-runner`

const personalRunnerId = `${id}-personal-runner`

const triageSlug = `${id}-triage`

const triageDigest = digestSha256(`${id}:triage`, 'hex')

const builderSlug = `${id}-builder`

const builderDigest = digestSha256(`${id}:builder`, 'hex')

const qualitySlug = `${id}-code-quality`

const qualityDigest = digestSha256(`${id}:code-quality`, 'hex')

const watcherSlug = `${id}-watcher`

const watcherDigest = digestSha256(`${id}:watcher`, 'hex')

const scheduleId = `${id}-weekly-quality`

const optedSlug = `${id}-opted`

const deliveryTeamId = `${id}-delivery`

const deliveryTaskId = `${id}-delivery-task`

const conductorSlug = `${id}-conductor`

const releaseSlug = `${id}-release`

/** Conductor's and Release's automatic starts, as the software-engineering Kit declares them. */
const conductorManifest = {
  id: conductorSlug,
  capabilities: [],
  checkout: 'none',
  input: {
    type: 'object',
    properties: { changeRequestId: { type: 'string' }, taskId: { type: 'string' } },
    required: ['changeRequestId']
  },
  when: [
    {
      event: 'change_request.pipeline',
      filter: { status: 'failed', source: 'forge', linked: true },
      input: { changeRequestId: 'changeRequestId', taskId: 'taskId' },
      optIn: true
    }
  ]
}

const releaseManifest = {
  id: releaseSlug,
  capabilities: ['merge_change_request'],
  checkout: 'none',
  input: {
    type: 'object',
    properties: {
      branch: { type: 'string' },
      land: { type: 'string' },
      repoBindingId: { type: 'string' },
      taskId: { type: 'string' }
    }
  },
  when: [
    {
      event: 'change_request.ready',
      filter: { busy: false },
      input: { branch: 'sourceBranch', land: 'targetBranch', repoBindingId: 'repoBindingId', taskId: 'taskId' },
      optIn: true
    }
  ]
}

const optedDigest = digestSha256(`${id}:opted`, 'hex')

const triageManifest = {
  id: triageSlug,
  capabilities: ['ask'],
  checkout: 'none',
  input: {
    type: 'object',
    properties: { ticket: { type: 'string', pattern: '^ENG-[0-9]+$' }, title: { type: 'string' } },
    required: ['ticket'],
    additionalProperties: false
  },
  when: [
    {
      event: 'tracker.issue.labelled',
      filter: { labels: 'agent', 'issue.team': ['ENG', 'OPS'] },
      input: { ticket: 'issue.key', title: 'issue.title' }
    }
  ]
}

const builderManifest = {
  id: builderSlug,
  capabilities: ['agent_work', 'change_request'],
  checkout: 'write',
  input: { type: 'object', properties: {} },
  when: []
}

const qualityManifest = {
  id: qualitySlug,
  capabilities: ['call'],
  checkout: 'read',
  input: {
    type: 'object',
    properties: { revision: { type: 'string' }, branch: { type: 'string' } },
    additionalProperties: false
  },
  when: []
}

const optedManifest = {
  id: optedSlug,
  capabilities: [],
  checkout: 'none',
  input: { type: 'object', properties: { ticket: { type: 'string' } }, additionalProperties: false },
  when: [{ event: 'tracker.issue.opted', input: { ticket: 'issue.key' }, optIn: true }]
}

const watcherManifest = { id: watcherSlug, capabilities: [], checkout: 'none', input: { type: 'object' }, when: [] }

const shared = { harnesses: [], configWriters: [], sandboxBackends: [], deliveryTools: [] }

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())
  const teamId = `${id}-team`
  const hostId = `${id}-host`

  yield* db.insert(organizations).values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
  yield* db
    .insert(teams)
    .values({ id: teamId, organizationId: workspaceId, name: teamId, createdAt: now, updatedAt: now })
  yield* db.insert(users).values({ id: ownerId, name: 'Owner', email: `${ownerId}@example.com` })
  yield* db
    .insert(members)
    .values({ id: `${ownerId}-member`, organizationId: workspaceId, userId: ownerId, createdAt: now })
  yield* db.insert(repoBindings).values({
    id: `${id}-repo`,
    workspaceId,
    teamId,
    provider: 'gitlab',
    host: 'gitlab.com',
    owner: `acme-${id}`,
    name: 'platform',
    defaultTargetBranch: 'master',
    createdAt: now,
    updatedAt: now
  })
  yield* db.insert(agentHosts).values({ id: hostId, createdAt: now, updatedAt: now })

  for (const [runnerId, personal] of [
    [sharedRunnerId, false],
    [personalRunnerId, true]
  ] as const) {
    yield* db.insert(agents).values({
      id: `${runnerId}-agent`,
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
      agentIdentityId: `${runnerId}-agent`,
      ...(personal
        ? { scopeKind: 'personal', ownerUserId: ownerId, teamAccessMode: 'all' }
        : { scopeKind: 'workspace', teamAccessMode: 'all' }),
      name: runnerId,
      status: 'active',
      capabilitiesJson: { ...shared, bun: { available: true }, secretProviderTypes: [], resourceLimits: {} },
      lastHeartbeatAt: now,
      createdAt: now,
      updatedAt: now
    })
    yield* db.insert(runnerReplicas).values({
      id: `${runnerId}-replica`,
      workspaceId,
      runnerId,
      name: runnerId,
      status: 'active',
      healthStatus: 'healthy',
      drainState: 'accepting',
      capacityJson: {},
      lastHeartbeatAt: now,
      createdAt: now,
      updatedAt: now
    })
  }

  yield* deployedLoop({
    workspaceId,
    digest: triageDigest,
    loopSlug: triageSlug,
    manifest: triageManifest,
    bundle: 't',
    deployedForUserId: ownerId
  })
  yield* deployedLoop({
    workspaceId,
    digest: builderDigest,
    loopSlug: builderSlug,
    manifest: builderManifest,
    bundle: 'b'
  })
  yield* deployedLoop({
    workspaceId,
    digest: qualityDigest,
    loopSlug: qualitySlug,
    manifest: qualityManifest,
    bundle: 'q',
    deployedForUserId: ownerId
  })
  yield* deployedLoop({
    workspaceId,
    digest: watcherDigest,
    loopSlug: watcherSlug,
    manifest: watcherManifest,
    bundle: 'w'
  })
  yield* deployedLoop({
    workspaceId,
    digest: optedDigest,
    loopSlug: optedSlug,
    manifest: optedManifest,
    bundle: 'o',
    deployedForUserId: ownerId
  })

  for (const manifest of [conductorManifest, releaseManifest])
    yield* deployedLoop({
      workspaceId,
      digest: digestSha256(`${id}:${manifest.id}`, 'hex'),
      loopSlug: manifest.id,
      manifest,
      bundle: manifest.id,
      deployedForUserId: ownerId
    })

  yield* seedTeam(db, { workspaceId, teamId: deliveryTeamId, key: 'DLV' })
  yield* seedTask(db, { id: deliveryTaskId, workspaceId, teamId: deliveryTeamId, key: 'DLV', number: 1 })
})

const labelled = (
  key: string,
  data: TriggerIngress['event']['payload']['data'],
  receivedAt = toDate(wallClockMillis())
): TriggerIngress => {
  const bodyDigest = canonicalSha256({ key })
  const at = receivedAt.toISOString()
  const signature = { scheme: 'hmac' as const, keyRef: 'tracker', verified: true as const, verifiedAt: at, bodyDigest }

  return {
    event: {
      contractVersion: 'run.v1',
      id: `${id}-event-${key}`,
      workspaceId,
      teamId,
      sourceKind: 'webhook',
      eventType: 'tracker.issue.labelled',
      source: {
        kind: 'webhook',
        integrationId: `${id}-tracker`,
        provider: 'linear',
        normalizedEventName: 'tracker.issue.labelled',
        bodyDigest,
        signature
      },
      auth: { mode: 'verified_signature', signature },
      correlation: {},
      occurredAt: at,
      receivedAt: at,
      ordering: { key, guarantee: 'arrival', gapPolicy: 'process_arrival' },
      payload: {
        schema: { kind: 'typebox_ref', name: 'TrackerIssue', version: '1', sha256: 'b'.repeat(64) },
        data,
        digest: canonicalSha256(data)
      },
      deduplication: { scope: 'tracker', keyDigest: canonicalSha256({ id, key }), basis: 'provider_delivery' },
      createdAt: at
    }
  }
}

const deployed = (key: string, environment: string) => {
  const ingress = labelled(key, { environment })

  return { event: { ...ingress.event, eventType: 'deploy.finished' } } satisfies TriggerIngress
}

const pipelineChangeRequestId = createId()

const pipeline = (
  key: string,
  head: string,
  status: string,
  receivedAt = toDate(wallClockMillis()),
  changeRequestId = pipelineChangeRequestId
) => {
  const ingress = labelled(key, { changeRequestId, head, status, passed: status === 'success' }, receivedAt)

  return { event: { ...ingress.event, eventType: 'change_request.pipeline' } } satisfies TriggerIngress
}

contract('Program Loops start on Events and Schedules, and waitFor resumes on Events', () => {
  const client = scratchDatabase('program-events')
  const database = Layer.merge(KitmanDbLive, TasksLive).pipe(Layer.provide(client))
  const store = ProgramRunStoreLive.pipe(Layer.provide(database))

  const programEvents = ProgramEventsLive.pipe(Layer.provide(database))

  const events = EventServiceLive.pipe(Layer.provide(Layer.mergeAll(programEvents, database)))

  const schedules = ScheduleHostLive.pipe(
    Layer.provide(Layer.mergeAll(database, ScheduleDispatcherLive.pipe(Layer.provide(database)), events))
  )

  const runtime = ManagedRuntime.make(Layer.mergeAll(database, store, events, schedules, programEvents))

  const run = <A, E>(
    effect: Effect.Effect<A, E, KitmanDb | ProgramRunStore | EventService | ScheduleHost | ProgramEvents>
  ) => Effect.promise(() => runtime.runPromise(effect))

  const ingest = (ingress: TriggerIngress) =>
    run(
      Effect.flatMap(EventService, service =>
        service.ingest({ ingress, authorization: { workspaceId, teamId, trustedSource: true, canWrite: true } })
      )
    )

  const runOf = (runId: string) =>
    run(
      Effect.flatMap(KitmanDb, db =>
        db
          .select()
          .from(runs)
          .where(eq(runs.id, runId))
          .pipe(Effect.map(([row]) => row))
      )
    )

  /** Claims orchestration Work Units on one Runner until this Run's comes up. */
  const claimOn = (runnerId: string, runId: string, teamIds: readonly string[] = [teamId]) =>
    run(
      Effect.gen(function* () {
        const programs = yield* ProgramRunStore

        for (let tries = 0; tries < 20; tries++) {
          const claimed = yield* programs.claimOrchestration({
            workspaceId,
            teamIds: [...teamIds],
            runnerId,
            runnerReplicaId: `${runnerId}-replica`,
            capacitySlot: 'slot-1',
            idempotencyKey: createId(),
            leaseDurationSeconds: 60
          })

          if (claimed === undefined) return undefined

          if (claimed.runId === runId) return claimed
          yield* programs.suspend(leaseOf(claimed))
        }

        return undefined
      })
    )

  const leaseOf = (claimed: ClaimedOrchestration): ProgramLease => ({
    workUnitId: claimed.id,
    leaseOwnerId: claimed.lease.leaseOwnerId,
    runnerReplicaId: claimed.lease.runnerReplicaId,
    leaseId: claimed.lease.leaseId,
    attempt: claimed.lease.attempt,
    fencingToken: claimed.lease.fencingToken,
    capacitySlot: claimed.lease.capacitySlot
  })

  beforeAll(() => runtime.runPromise(seed))

  afterAll(() => runtime.dispose())

  const issue = { labels: ['bug', 'agent'], issue: { key: 'ENG-142', title: 'Fix login', team: 'ENG' } }

  it.live('starts a When Clause Loop on a matching Event, acting for whoever deployed its Kit', () =>
    Effect.gen(function* () {
      const started = yield* ingest(labelled('activated', issue))
      const [start] = started.starts
      const runId = start !== undefined && 'runId' in start ? start.runId : ''

      expect(started.starts).toEqual([{ loop: triageSlug, runId: expect.any(String) }])
      expect(yield* runOf(runId)).toMatchObject({
        teamId,
        status: 'running',
        kitBundleDigest: triageDigest,
        inputJson: { ticket: 'ENG-142', title: 'Fix login' },
        triggerJson: expect.objectContaining({ metadata: expect.objectContaining({ requestedByUserId: ownerId }) })
      })

      expect((yield* ingest(labelled('activated', issue))).starts).toEqual(started.starts)
      const reused = yield* Effect.exit(ingest(labelled('activated', { ...issue, labels: ['agent'] })))
      expect(String(reused)).toContain('reused with a different payload digest')
      expect((yield* ingest(labelled('other-label', { ...issue, labels: ['bug'] }))).starts).toEqual([])
      expect(
        (yield* ingest(labelled('other-team', { ...issue, issue: { ...issue.issue, team: 'WEB' } }))).starts
      ).toEqual([])
    })
  )

  it.live('starts an opt-in When Clause only while its Team has it on', () =>
    Effect.gen(function* () {
      const opted = (key: string) => {
        const ingress = labelled(`opted-${key}`, { issue: { key: `ENG-${key}` } })

        return { event: { ...ingress.event, eventType: 'tracker.issue.opted' } } satisfies TriggerIngress
      }

      const turn = (on: boolean) =>
        run(
          Effect.flatMap(KitmanDb, db =>
            db.transaction(tx =>
              setTeamWhenClause(tx, {
                workspaceId,
                teamId,
                loop: optedSlug,
                event: 'tracker.issue.opted',
                on,
                userId: ownerId
              })
            )
          )
        )

      const detail = () =>
        run(Effect.flatMap(KitmanDb, db => programLoopDetail(db, { workspaceId, teamId, loop: optedSlug })))

      expect((yield* detail())?.when).toEqual([
        expect.objectContaining({ name: 'tracker-issue-opted', optIn: true, on: false })
      ])
      expect((yield* detail())?.input).toEqual([{ name: 'ticket', type: 'string', required: false }])
      expect((yield* ingest(opted('1'))).starts).toEqual([])

      yield* turn(true)
      expect((yield* detail())?.when).toEqual([expect.objectContaining({ on: true })])
      const started = yield* ingest(opted('2'))
      expect(started.starts).toEqual([{ loop: optedSlug, runId: expect.any(String) }])
      expect((yield* ingest(opted('2'))).starts).toEqual(started.starts)

      yield* turn(false)
      expect((yield* detail())?.when).toEqual([expect.objectContaining({ on: false })])
      expect((yield* ingest(opted('3'))).starts).toEqual([])
    })
  )

  it.live(
    "starts one Conductor for a linked ChangeRequest's failed pipeline and one Release once it is ready, while the Team has them on",
    () =>
      Effect.gen(function* () {
        const changeRequestId = createId()

        const watched = (key: string, eventType: string, data: TriggerIngress['event']['payload']['data']) => {
          const ingress = labelled(`delivery-${key}`, data)

          return { event: { ...ingress.event, teamId: deliveryTeamId, eventType } } satisfies TriggerIngress
        }

        const failed = (key: string, linked = true) =>
          watched(key, 'change_request.pipeline', {
            changeRequestId,
            head: key,
            status: 'failed',
            passed: false,
            source: 'forge',
            linked,
            taskId: linked ? deliveryTaskId : null
          })

        const ingestInTeam = (ingress: TriggerIngress) =>
          run(
            Effect.flatMap(EventService, service =>
              service.ingest({
                ingress,
                authorization: { workspaceId, teamId: deliveryTeamId, trustedSource: true, canWrite: true }
              })
            )
          )

        const turn = (loop: string, event: string, on: boolean) =>
          run(
            Effect.flatMap(KitmanDb, db =>
              db.transaction(tx =>
                setTeamWhenClause(tx, { workspaceId, teamId: deliveryTeamId, loop, event, on, userId: ownerId })
              )
            )
          )

        const runsOf = (loop: string) =>
          run(Effect.flatMap(KitmanDb, db => db.select().from(runs).where(eq(runs.loopId, loop))))

        expect((yield* ingestInTeam(failed('h0'))).starts).toEqual([])

        yield* turn(conductorSlug, 'change_request.pipeline', true)

        const conducted = yield* ingestInTeam(failed('h1'))
        expect(conducted.starts).toEqual([{ loop: conductorSlug, runId: expect.any(String) }])
        expect((yield* ingestInTeam(failed('h1'))).starts).toEqual(conducted.starts)
        expect((yield* ingestInTeam(failed('h1-unlinked', false))).starts).toEqual([])
        expect(yield* runsOf(conductorSlug)).toEqual([
          expect.objectContaining({ taskId: deliveryTaskId, inputJson: { changeRequestId, taskId: deliveryTaskId } })
        ])

        yield* turn(conductorSlug, 'change_request.pipeline', false)
        expect((yield* ingestInTeam(failed('h3'))).starts).toEqual([])
        expect(yield* runsOf(conductorSlug)).toHaveLength(1)
      })
  )

  it.live(
    'starts one Release once a linked ChangeRequest no Run works is approved, through Kitman or the forge, and passed at its head',
    () =>
      Effect.gen(function* () {
        const changeRequestId = createId()
        const head = 'a'.repeat(40)
        const moved = 'b'.repeat(40)
        const now = toDate(wallClockMillis())

        const atHead = (at: string, checks?: { readonly checkHeadCommitSha: string; readonly checkState: string }) =>
          run(
            Effect.flatMap(KitmanDb, db =>
              db
                .update(changeRequests)
                .set({ providerMetadataJson: { headCommitSha: at, ...checks } })
                .where(eq(changeRequests.id, changeRequestId))
            )
          )

        const changeRequestStatus = () =>
          run(
            Effect.flatMap(KitmanDb, db =>
              db
                .select({ status: changeRequests.status })
                .from(changeRequests)
                .where(eq(changeRequests.id, changeRequestId))
            )
          ).pipe(Effect.map(([row]) => row?.status))

        const mergeRevision = () =>
          run(
            Effect.flatMap(KitmanDb, db =>
              db
                .select({ mergeRevision: changeRequests.mergeRevision })
                .from(changeRequests)
                .where(eq(changeRequests.id, changeRequestId))
            )
          ).pipe(Effect.map(([row]) => row?.mergeRevision))

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            Effect.gen(function* () {
              yield* db.insert(changeRequests).values({
                id: changeRequestId,
                workspaceId,
                teamId: deliveryTeamId,
                repoBindingId: `${id}-repo`,
                provider: 'gitlab',
                host: 'gitlab.com',
                owner: `acme-${id}`,
                repositoryName: 'platform',
                providerRepositoryId: 'platform',
                url: `https://gitlab.com/acme/platform/-/merge_requests/${changeRequestId}`,
                externalId: changeRequestId,
                title: 'DLV-1 Deliver it',
                sourceBranch: `kitman/DLV-1/${changeRequestId}`,
                targetBranch: 'master',
                status: 'open',
                lastObservedAt: now,
                createdByActorType: 'agent',
                createdByActorId: 'run:builder',
                createdAt: now,
                updatedAt: now
              })
              yield* db.insert(changeRequestTasks).values({
                changeRequestId,
                taskId: deliveryTaskId,
                workspaceId,
                linkedByActorType: 'human',
                linkedByActorId: ownerId
              })
            })
          )
        )
        yield* atHead(head)

        const watched = (key: string, eventType: string, data: TriggerIngress['event']['payload']['data']) => {
          const ingress = labelled(`ready-${changeRequestId}-${key}`, data)

          return { event: { ...ingress.event, teamId: deliveryTeamId, eventType } } satisfies TriggerIngress
        }

        const pipeline = (key: string, at: string, passed: boolean) =>
          watched(key, 'change_request.pipeline', {
            changeRequestId,
            head: at,
            status: passed ? 'success' : 'failed',
            passed,
            source: 'forge',
            linked: true,
            taskId: deliveryTaskId
          })

        const forgeApproval = (key: string, at: string) =>
          watched(key, 'change_request.approval', { changeRequestId, head: at, approved: true, state: 'approved' })

        const ingestInTeam = (ingress: TriggerIngress, actor?: { actorType: 'human'; actorId: string }) =>
          run(
            Effect.flatMap(EventService, service =>
              service.ingest({
                ingress,
                authorization: {
                  workspaceId,
                  teamId: deliveryTeamId,
                  trustedSource: true,
                  canWrite: true,
                  ...(actor === undefined ? undefined : { actor })
                }
              })
            )
          )

        const reviewer = { actorType: 'human', actorId: ownerId } as const

        const kitmanApproval = (reviewId: string, at: string) =>
          ingestInTeam(
            kitmanApprovalIngress({
              workspaceId,
              teamId: deliveryTeamId,
              changeRequestId,
              reviewId: `${changeRequestId}-${reviewId}`,
              head: at,
              actor: reviewer,
              now: toDate(wallClockMillis())
            }),
            reviewer
          )

        const releases = () =>
          run(
            Effect.flatMap(KitmanDb, db =>
              db
                .select()
                .from(runs)
                .where(
                  and(
                    eq(runs.loopId, releaseSlug),
                    sql`${runs.inputJson}->>'branch' = ${`kitman/DLV-1/${changeRequestId}`}`
                  )
                )
            )
          )

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db.transaction(tx =>
              setTeamWhenClause(tx, {
                workspaceId,
                teamId: deliveryTeamId,
                loop: releaseSlug,
                event: 'change_request.ready',
                on: true,
                userId: ownerId
              })
            )
          )
        )

        // A failed pipeline, then a Kitman approval: not ready until the pipeline at that head passes.
        expect((yield* ingestInTeam(pipeline('failed', head, false))).starts).toEqual([])
        expect((yield* kitmanApproval('review', head)).starts).toEqual([])
        expect(yield* releases()).toEqual([])

        // A comment makes no approval Event, so the Kitman approval stands when the pipeline passes.
        yield* ingestInTeam(watched('comment', 'change_request.comment', { changeRequestId, head, body: 'Looks fine' }))

        // Kitman keeping the branch up to date there does not count as work on the ChangeRequest.
        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db.insert(runs).values({
              id: `${changeRequestId}-sync`,
              workspaceId,
              teamId: deliveryTeamId,
              loopId: 'sync-branch',
              resourceVersion: 1,
              claimable: false,
              status: 'running',
              stateJson: { stepStates: [], resultMetadata: {} },
              triggerJson: {
                event: 'branch.behind',
                eventId: 'sync',
                occurredAt: '2026-12-29T00:00:00Z',
                metadata: {}
              },
              inputJson: { branch: `kitman/DLV-1/${changeRequestId}`, syncsBranch: true },
              branch: `kitman/DLV-1/${changeRequestId}`,
              repoBindingId: `${id}-repo`
            })
          )
        )

        const released = yield* ingestInTeam(pipeline('passed', head, true))
        expect(released.starts).toEqual([{ loop: releaseSlug, runId: expect.any(String) }])
        expect(yield* releases()).toEqual([
          // It lands the ChangeRequest's branch into its target, so it works that ChangeRequest.
          expect.objectContaining({
            taskId: deliveryTaskId,
            // In the ChangeRequest's repository, whatever its Task's or Team's would be.
            inputJson: {
              branch: `kitman/DLV-1/${changeRequestId}`,
              land: 'master',
              repoBindingId: `${id}-repo`,
              taskId: deliveryTaskId
            }
          })
        ])

        // A repeated delivery or a later forge approval of the same head starts no second Release.
        yield* ingestInTeam(pipeline('passed', head, true))
        yield* ingestInTeam(forgeApproval('forge-approved', head))
        expect(yield* releases()).toHaveLength(1)

        // A Release that lands its base branch, naming no `branch` in its Input, works the ChangeRequest too.
        const [working] = yield* releases()

        const landsBase = (inputJson: JsonValue, baseBranch: string | null) =>
          run(
            Effect.flatMap(KitmanDb, db =>
              db
                .update(runs)
                .set({ inputJson, baseBranch })
                .where(eq(runs.id, working?.id ?? ''))
            )
          )

        yield* landsBase(
          { land: true, repoBindingId: `${id}-repo`, taskId: deliveryTaskId },
          `kitman/DLV-1/${changeRequestId}`
        )
        const unworked = '9'.repeat(40)
        yield* atHead(unworked)
        yield* ingestInTeam(forgeApproval('base-approved', unworked))
        expect((yield* ingestInTeam(pipeline('base-passed', unworked, true))).starts).toEqual([])
        yield* landsBase(working?.inputJson ?? null, working?.baseBranch ?? null)

        // While that Release works the ChangeRequest, a newer head that is approved and passes leaves it to that Run.
        yield* atHead(moved)
        yield* ingestInTeam(forgeApproval('moved-approved', moved))
        yield* ingestInTeam(pipeline('moved-passed', moved, true))
        expect(yield* releases()).toHaveLength(1)

        const finish = (runId: string, output: Record<string, string> = {}) =>
          Effect.gen(function* () {
            const claimed = yield* claimOn(sharedRunnerId, runId, [deliveryTeamId])

            if (claimed === undefined) return yield* Effect.die(`Run ${runId} was not offered`)

            yield* run(
              Effect.flatMap(ProgramRunStore, programs =>
                programs.finish(leaseOf(claimed), { status: 'completed', output })
              )
            )
          })

        // Once that Release settles without landing it, the head it left is ready, and a Release starts for it.
        const [first] = yield* releases()
        yield* finish(first?.id ?? '')
        expect(yield* releases()).toHaveLength(2)

        const [second] = (yield* releases()).filter(release => release.id !== first?.id)
        yield* finish(second?.id ?? '')
        expect(yield* releases()).toHaveLength(2)

        // A forge reviewer's request for changes holds off a Kitman approval of that head.
        const held = 'c'.repeat(40)
        yield* atHead(held)
        yield* ingestInTeam(
          watched('held-changes', 'change_request.approval', {
            changeRequestId,
            head: held,
            approved: false,
            state: 'changes_requested'
          })
        )
        yield* kitmanApproval('held-review', held)
        yield* ingestInTeam(pipeline('held-passed', held, true))
        expect(yield* releases()).toHaveLength(2)

        // A pipeline reported to Kitman counts only where the forge ran no checks at that head.
        const reported = 'd'.repeat(40)

        const report = () =>
          ingestInTeam(
            reportedPipelineIngress({
              workspaceId,
              teamId: deliveryTeamId,
              changeRequestId,
              head: reported,
              result: { status: 'success', jobs: [] },
              actor: reviewer,
              now: toDate(wallClockMillis())
            }),
            reviewer
          )

        yield* atHead(reported)
        yield* kitmanApproval('reported-review', reported)
        yield* report()
        expect(yield* releases()).toHaveLength(2)

        yield* atHead(reported, { checkHeadCommitSha: reported, checkState: 'none' })
        yield* report()
        expect(yield* releases()).toHaveLength(3)

        // A head left to a Run that is closed instead of finishing is ready once it is closed.
        const closedOver = 'e'.repeat(40)
        yield* atHead(closedOver)
        yield* ingestInTeam(forgeApproval('closed-approved', closedOver))
        yield* ingestInTeam(pipeline('closed-passed', closedOver, true))
        expect(yield* releases()).toHaveLength(3)

        const [busy] = (yield* releases()).filter(release => release.status !== 'completed')
        yield* run(
          Effect.flatMap(ProgramRunStore, programs =>
            programs.close({ runId: busy?.id ?? '', kind: 'abandoned', closedByUserId: ownerId })
          )
        )
        expect(yield* releases()).toHaveLength(4)

        // A Run that merged what it worked landed it, whatever its Output, before the forge says it merged.
        const landed = 'f'.repeat(40)
        yield* atHead(landed)
        yield* ingestInTeam(forgeApproval('landed-approved', landed))
        yield* ingestInTeam(pipeline('landed-passed', landed, true))

        const [merging] = (yield* releases()).filter(release => release.completedAt === null)
        const claimed = yield* claimOn(sharedRunnerId, merging?.id ?? '', [deliveryTeamId])

        if (claimed === undefined) return yield* Effect.die('The merging Release was not offered')

        yield* run(
          Effect.flatMap(ProgramRunStore, programs =>
            Effect.andThen(
              programs.recordMerged(leaseOf(claimed), changeRequestId, '9'.repeat(40)),
              programs.finish(leaseOf(claimed), { status: 'completed', output: { status: 'deployed' } })
            )
          )
        )
        expect(yield* releases()).toHaveLength(4)
        expect(yield* changeRequestStatus()).toBe('merged')
        expect(yield* mergeRevision()).toBe('9'.repeat(40))
      })
  )

  it.live(
    'matches Events against the Loop as it resolves in their Workspace, not another Workspace’s newer version',
    () =>
      Effect.gen(function* () {
        const draftDigest = digestSha256(`${id}:other-workspace-triage`, 'hex')

        const otherWorkspaceId = `${id}-other-workspace`

        yield* run(
          Effect.gen(function* () {
            const db = yield* KitmanDb

            yield* db.insert(organizations).values({
              id: otherWorkspaceId,
              name: otherWorkspaceId,
              slug: otherWorkspaceId,
              createdAt: toDate(wallClockMillis())
            })
            yield* deployedLoop({
              workspaceId: otherWorkspaceId,
              digest: draftDigest,
              loopSlug: triageSlug,
              manifest: { ...triageManifest, when: [] },
              bundle: 'other',
              deployedForUserId: ownerId
            })
          })
        )

        const started = yield* ingest(labelled('other-workspace-draft', issue))

        expect(started.starts).toEqual([{ loop: triageSlug, runId: expect.any(String) }])
      })
  )

  it.live('starts no Loop that works on a repository from an Event that names no Team, and records why', () =>
    Effect.gen(function* () {
      const builderSlug = `${id}-labelled-builder`

      yield* run(
        deployedLoop({
          workspaceId,
          digest: digestSha256(`${id}:labelled-builder`, 'hex'),
          loopSlug: builderSlug,
          manifest: {
            ...triageManifest,
            id: builderSlug,
            checkout: 'write',
            when: triageManifest.when.map(clause => ({ ...clause, event: 'tracker.issue.assigned' }))
          },
          bundle: 'builder',
          deployedForUserId: ownerId
        })
      )

      const { teamId: _named, ...labelledEvent } = labelled('no-team-assigned', issue).event
      const event = { ...labelledEvent, eventType: 'tracker.issue.assigned' }

      const ingested = yield* run(
        Effect.flatMap(EventService, service =>
          service.ingest({ ingress: { event }, authorization: { workspaceId, trustedSource: true, canWrite: true } })
        )
      )

      expect(ingested.starts).toEqual([
        {
          loop: builderSlug,
          rejection: 'The Loop works on a repository, and the Event names no Team to find one in'
        }
      ])
    })
  )

  it.live('starts a Workspace-layer Loop from an Event that names no Team, as a Run in no Team', () =>
    Effect.gen(function* () {
      const notifySlug = `${id}-notify`
      const notifyDigest = digestSha256(`${id}:notify`, 'hex')

      yield* run(
        deployedLoop({
          workspaceId,
          digest: notifyDigest,
          loopSlug: notifySlug,
          manifest: {
            id: notifySlug,
            capabilities: ['ask'],
            checkout: 'none',
            input: { type: 'object' },
            when: [{ event: 'deploy.finished', filter: { environment: 'production' }, input: {} }]
          },
          bundle: 'n',
          deployedForUserId: ownerId
        })
      )

      const { teamId: _named, ...event } = deployed('workspace-deploy', 'production').event

      const ingested = yield* run(
        Effect.flatMap(EventService, service =>
          service.ingest({ ingress: { event }, authorization: { workspaceId, trustedSource: true, canWrite: true } })
        )
      )

      const [start] = ingested.starts

      expect(ingested.starts).toEqual([{ loop: notifySlug, runId: expect.any(String) }])
      expect(yield* runOf(start !== undefined && 'runId' in start ? start.runId : '')).toMatchObject({
        teamId: null,
        status: 'running'
      })
    })
  )

  it.live('rejects an admission whose bound Input fails the Loop Input schema, with the reason on the Event', () =>
    Effect.gen(function* () {
      const bad = { ...issue, issue: { ...issue.issue, key: 'not-a-ticket' } }
      const rejected = yield* ingest(labelled('bad-input', bad))

      expect(rejected.starts).toEqual([{ loop: triageSlug, rejection: expect.stringContaining('/ticket') }])
      expect((yield* ingest(labelled('bad-input', bad))).starts).toEqual(rejected.starts)

      const shown = yield* run(Effect.flatMap(ProgramEvents, service => service.starts({ workspaceId, teamId })))

      expect(shown[0]).toEqual({
        eventId: `${id}-event-bad-input`,
        eventType: 'tracker.issue.labelled',
        teamId,
        loop: triageSlug,
        rejection: expect.stringContaining('/ticket'),
        at: expect.any(String)
      })
    })
  )

  it.live("offers a provider-write Loop's Run to shared Runners, since its Kit's deployment reviewed it", () =>
    Effect.gen(function* () {
      const admitted = yield* run(
        Effect.flatMap(ProgramRunStore, programs =>
          programs.admit({
            workspaceId,
            teamId,
            loop: builderSlug,
            input: {},
            actor: { actorType: 'human', actorId: ownerId },
            requestedByUserId: ownerId
          })
        )
      )

      expect(yield* claimOn(sharedRunnerId, admitted.id)).toMatchObject({ runId: admitted.id })
    })
  )

  it.live(
    'starts Code Quality on the default branch at its time, with its misfire and overlap behaviour',
    () =>
      Effect.gen(function* () {
        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db.insert(scheduleVersions).values({
              id: `${scheduleId}-1`,
              scheduleId,
              workspaceId,
              teamId,
              loopId: qualitySlug,
              version: 1,
              status: 'published',
              timezone: 'UTC',
              ruleJson: { frequency: 'daily', hour: 10, minute: 0 },
              misfirePolicy: 'fire_once',
              overlapPolicy: 'skip',
              maxCatchUp: 5,
              misfireGraceSeconds: 300,
              inputJson: {},
              definitionDigest: canonicalSha256({ id, kind: 'weekly-quality' }),
              createdByActorType: 'human',
              createdByActorId: ownerId,
              createdAt: toDate('2026-07-12T09:00:00.000Z'),
              publishedAt: toDate('2026-07-12T09:00:00.000Z')
            })
          )
        )

        const tick = (now: string) =>
          run(Effect.flatMap(ScheduleHost, host => host.tick({ now, receivedAt: now, workspaceId })))

        const qualityRuns = () =>
          run(
            Effect.flatMap(KitmanDb, db =>
              db.select().from(runs).where(eq(runs.kitBundleDigest, qualityDigest)).orderBy(runs.createdAt)
            )
          )

        expect(yield* tick('2026-07-12T10:01:00.000Z')).toEqual({ checked: 1, admitted: 1 })
        const [first] = yield* qualityRuns()

        expect(first).toMatchObject({ status: 'running', inputJson: {}, baseBranch: null, teamId })
        expect(first?.triggerJson.metadata).toMatchObject({ requestedByUserId: ownerId })

        // Still running two days later: the missed and the on-time fire both overlap it.
        expect(yield* tick('2026-07-14T10:01:00.000Z')).toEqual({ checked: 1, admitted: 0 })

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .update(runs)
              .set({ status: 'completed' })
              .where(eq(runs.id, first?.id ?? ''))
          )
        )

        // After a gap, fire_once catches up one missed fire, and the on-time one overlaps it.
        expect(yield* tick('2026-07-18T10:01:00.000Z')).toEqual({ checked: 1, admitted: 1 })
        expect(yield* qualityRuns()).toHaveLength(2)
      }),
    30_000
  )

  it.live('resumes waitFor on the first matching Event after the Step started, else times out', () =>
    Effect.gen(function* () {
      yield* ingest(deployed('before-wait', 'production'))

      const admitted = yield* run(
        Effect.flatMap(ProgramRunStore, programs =>
          programs.admit({
            workspaceId,
            teamId,
            loop: watcherSlug,
            input: {},
            actor: { actorType: 'human', actorId: ownerId },
            requestedByUserId: ownerId
          })
        )
      )

      const claimed = yield* claimOn(sharedRunnerId, admitted.id)

      if (claimed === undefined) return yield* Effect.die('the watcher Run was not offered')
      const lease = leaseOf(claimed)
      const startedAt = toDate(wallClockMillis())

      yield* run(
        Effect.flatMap(ProgramRunStore, programs =>
          Effect.gen(function* () {
            yield* programs.awaitEvent(lease, {
              step: 'deployed',
              deferredName: 'wait_for/deployed',
              event: 'deploy.finished',
              filter: { environment: 'production' },
              startedAt,
              timeoutAt: toDate(startedAt.getTime() + 60_000)
            })
            yield* programs.awaitEvent(lease, {
              step: 'approved',
              deferredName: 'wait_for/approved',
              event: 'release.approved',
              startedAt,
              timeoutAt: toDate(startedAt.getTime() + 1_000)
            })
            yield* programs.suspend(lease)
          })
        )
      )

      const journal = () => run(Effect.flatMap(ProgramRunStore, programs => programs.journal(admitted.id)))

      const waiting = () => run(Effect.flatMap(ProgramRunStore, programs => programs.waiting(admitted.id)))

      expect(yield* waiting()).toEqual([
        { kind: 'event', name: 'deployed', event: 'deploy.finished', timesOutAt: expect.any(String) },
        { kind: 'event', name: 'approved', event: 'release.approved', timesOutAt: expect.any(String) }
      ])

      yield* ingest(deployed('staging', 'staging'))
      expect((yield* journal()).deferreds).toEqual({})

      yield* ingest(deployed('production', 'production'))
      yield* ingest(deployed('production-again', 'production'))

      const resolved = yield* Effect.orDie(decodeJournalExit((yield* journal()).deferreds['wait_for/deployed']))

      expect(resolved).toEqual(Exit.succeed({ type: 'deploy.finished', payload: { environment: 'production' } }))
      expect(yield* claimOn(sharedRunnerId, admitted.id)).toMatchObject({ runId: admitted.id })

      yield* run(
        Effect.flatMap(ProgramRunStore, programs => programs.fireDueClocks(toDate(startedAt.getTime() + 2_000)))
      )

      const timedOut = yield* Effect.orDie(decodeJournalExit((yield* journal()).deferreds['wait_for/approved']))

      expect(timedOut).toEqual(Exit.fail(JournalWaitTimedOut.make({ step: 'approved', event: 'release.approved' })))
      expect(yield* waiting()).toEqual([])
    })
  )

  it.live('a deploy Event wakes a wait on its deploy.finished once, however often it is delivered', () =>
    Effect.gen(function* () {
      const deploy = (key: string, status: string) => {
        const ingress = labelled(key, { tag: 'v5.0.0', status })

        return { event: { ...ingress.event, eventType: 'deploy' } } satisfies TriggerIngress
      }

      const admitted = yield* run(
        Effect.flatMap(ProgramRunStore, programs =>
          programs.admit({
            workspaceId,
            teamId,
            loop: watcherSlug,
            input: {},
            actor: { actorType: 'human', actorId: ownerId },
            requestedByUserId: ownerId,
            fresh: true
          })
        )
      )

      const claimed = yield* claimOn(sharedRunnerId, admitted.id)

      if (claimed === undefined) return yield* Effect.die('the watcher Run was not offered')

      const wait = (step: string) =>
        run(
          Effect.flatMap(ProgramRunStore, programs =>
            programs.awaitEvent(leaseOf(claimed), {
              step,
              deferredName: `wait_for/${step}`,
              event: 'deploy.finished',
              filter: { tag: 'v5.0.0', target: 'production' },
              startedAt: toDate(wallClockMillis()),
              timeoutAt: toDate(wallClockMillis() + 60_000)
            })
          )
        )

      const waiting = () =>
        run(Effect.flatMap(ProgramRunStore, programs => programs.waiting(admitted.id))).pipe(
          Effect.map(waits => waits.map(entry => entry.name))
        )

      const first = deploy('deploy-first', 'failed')

      yield* wait('first')
      yield* ingest(first)
      expect(yield* waiting()).toEqual([])

      yield* wait('retry')
      yield* ingest(first)
      expect(yield* waiting()).toEqual(['retry'])

      yield* ingest(deploy('deploy-retry', 'success'))
      expect(yield* waiting()).toEqual([])
    })
  )

  it.live(
    "settles a wait on a head's pipeline that finished before it started, and resumes one that finishes later",
    () =>
      Effect.gen(function* () {
        const earlier = (seconds: number) => toDate(wallClockMillis() - seconds * 1_000)

        yield* ingest(pipeline('old-head', 'aaa111', 'failed', earlier(30)))
        yield* ingest(pipeline('pipeline-done', 'bbb222', 'failed', earlier(20)))
        yield* ingest(pipeline('pipeline-rerun', 'bbb222', 'success', earlier(10)))

        // More newer Events for another ChangeRequest than a wait looks back over.
        const other = createId()

        for (let index = 0; index < 201; index++)
          yield* ingest(pipeline(`other-${index}`, 'ddd444', 'failed', earlier(9 - index / 100), other))

        const admitted = yield* run(
          Effect.flatMap(ProgramRunStore, programs =>
            programs.admit({
              workspaceId,
              teamId,
              loop: watcherSlug,
              input: {},
              actor: { actorType: 'human', actorId: ownerId },
              requestedByUserId: ownerId
            })
          )
        )

        const claimed = yield* claimOn(sharedRunnerId, admitted.id)

        if (claimed === undefined) return yield* Effect.die('the watcher Run was not offered')
        const lease = leaseOf(claimed)
        const startedAt = toDate(wallClockMillis())

        const wait = (name: string, filter: JsonValue, since?: Date) =>
          run(
            Effect.flatMap(ProgramRunStore, programs =>
              programs.awaitEvent(lease, {
                step: name,
                deferredName: `wait_for/${name}`,
                event: 'change_request.pipeline',
                filter,
                startedAt,
                timeoutAt: toDate(startedAt.getTime() + 60_000),
                ...(since === undefined ? undefined : { since })
              })
            )
          )

        const deferred = (name: string) =>
          Effect.flatMap(run(Effect.flatMap(ProgramRunStore, programs => programs.journal(admitted.id))), journal =>
            Effect.orDie(decodeJournalExit(journal.deferreds[`wait_for/${name}`]))
          )

        yield* wait('reconciled', { changeRequestId: pipelineChangeRequestId, head: 'bbb222' })
        expect(yield* deferred('reconciled')).toEqual(
          Exit.succeed({
            type: 'change_request.pipeline',
            payload: { changeRequestId: pipelineChangeRequestId, head: 'bbb222', status: 'success', passed: true }
          })
        )

        // A failure the head has since passed is no longer its state.
        yield* wait('still-failing', { head: 'bbb222', passed: false })
        yield* wait('next-head', { head: 'ccc333' })
        expect(
          (yield* run(Effect.flatMap(ProgramRunStore, programs => programs.journal(admitted.id)))).deferreds
        ).not.toHaveProperty('wait_for/still-failing')

        // A read since the last Event (the pipeline run again at the same head) supersedes it.
        yield* wait('superseded', { changeRequestId: pipelineChangeRequestId, head: 'bbb222' }, earlier(5))
        expect(
          (yield* run(Effect.flatMap(ProgramRunStore, programs => programs.journal(admitted.id)))).deferreds
        ).not.toHaveProperty('wait_for/superseded')

        yield* ingest(pipeline('next-head', 'ccc333', 'success'))
        expect(yield* deferred('next-head')).toEqual(
          Exit.succeed({
            type: 'change_request.pipeline',
            payload: { changeRequestId: pipelineChangeRequestId, head: 'ccc333', status: 'success', passed: true }
          })
        )
      })
  )

  it.live('settles a wait on a branch pipeline that ended between the read it follows and the wait', () =>
    Effect.gen(function* () {
      const data = { repository: createId(), branch: 'kitman/train/main', head: 'train-1', status: 'success' }
      const ingress = labelled(`branch-${data.repository}`, data, toDate(wallClockMillis() - 5_000))

      yield* ingest({ event: { ...ingress.event, eventType: 'branch.pipeline' } })

      const admitted = yield* run(
        Effect.flatMap(ProgramRunStore, programs =>
          programs.admit({
            workspaceId,
            teamId,
            loop: watcherSlug,
            input: {},
            actor: { actorType: 'human', actorId: ownerId },
            requestedByUserId: ownerId
          })
        )
      )

      const claimed = yield* claimOn(sharedRunnerId, admitted.id)

      if (claimed === undefined) return yield* Effect.die('the watcher Run was not offered')

      const wait = (name: string, head: string) =>
        Effect.gen(function* () {
          const startedAt = toDate(wallClockMillis())

          yield* run(
            Effect.flatMap(ProgramRunStore, programs =>
              programs.awaitEvent(leaseOf(claimed), {
                step: name,
                deferredName: `wait_for/${name}`,
                event: 'branch.pipeline',
                filter: { repository: data.repository, head },
                since: toDate(startedAt.getTime() - 60_000),
                startedAt,
                timeoutAt: toDate(startedAt.getTime() + 60_000)
              })
            )
          )

          return (yield* run(Effect.flatMap(ProgramRunStore, programs => programs.journal(admitted.id)))).deferreds
        })

      expect(yield* wait('other', 'train-2')).not.toHaveProperty('wait_for/other')
      expect(yield* wait('ended', 'train-1')).toHaveProperty('wait_for/ended')
    })
  )

  const kitmanApprovalWaitAfter = (...forgeStates: readonly ('approved' | 'unapproved' | 'changes_requested')[]) =>
    Effect.gen(function* () {
      const changeRequestId = createId()
      const earlier = (seconds: number) => toDate(wallClockMillis() - seconds * 1_000)

      const approval = (key: string, data: Record<string, JsonValue>, receivedAt: Date) => {
        const ingress = labelled(key, { changeRequestId, head: 'eee555', ...data }, receivedAt)

        return {
          event: { ...ingress.event, eventType: 'change_request.approval' }
        } satisfies TriggerIngress
      }

      const sequence = forgeStates.join('-')

      yield* ingest(
        approval(
          `kitman-${sequence}`,
          {
            approved: true,
            state: 'approved',
            source: 'kitman',
            reviewId: 'r-1'
          },
          earlier(20)
        )
      )

      for (const [index, state] of forgeStates.entries())
        yield* ingest(
          approval(`forge-${sequence}-${index}`, { approved: state === 'approved', state }, earlier(10 - index))
        )

      const admitted = yield* run(
        Effect.flatMap(ProgramRunStore, programs =>
          programs.admit({
            workspaceId,
            teamId,
            loop: watcherSlug,
            input: {},
            actor: { actorType: 'human', actorId: ownerId },
            requestedByUserId: ownerId
          })
        )
      )

      const claimed = yield* claimOn(sharedRunnerId, admitted.id)

      if (claimed === undefined) return yield* Effect.die('the watcher Run was not offered')
      const lease = leaseOf(claimed)
      const startedAt = toDate(wallClockMillis())

      yield* run(
        Effect.flatMap(ProgramRunStore, programs =>
          programs.awaitEvent(lease, {
            step: 'approved',
            deferredName: 'wait_for/approved',
            event: 'change_request.approval',
            filter: {
              changeRequestId,
              head: 'eee555',
              approved: true,
              source: 'kitman'
            },
            startedAt,
            timeoutAt: toDate(startedAt.getTime() + 60_000)
          })
        )
      )

      const journal = yield* run(Effect.flatMap(ProgramRunStore, programs => programs.journal(admitted.id)))

      return journal.deferreds['wait_for/approved']
    })

  it.live("settles a wait for Kitman's approval of a head that a newer forge unapproval followed", () =>
    Effect.gen(function* () {
      // A forge unapproves on a push, after Kitman approved the head the push made.
      const deferred = yield* kitmanApprovalWaitAfter('unapproved')

      const settled = yield* Effect.orDie(decodeJournalExit(deferred))

      expect(Exit.isSuccess(settled) ? settled.value : settled).toMatchObject({
        type: 'change_request.approval',
        payload: { source: 'kitman', reviewId: 'r-1' }
      })
    })
  )

  it.live("waits on for Kitman's approval of a head that a forge reviewer requested changes on since", () =>
    Effect.gen(function* () {
      expect(yield* kitmanApprovalWaitAfter('changes_requested')).toBeUndefined()
    })
  )

  it.live(
    "waits on for Kitman's approval of a head a forge reviewer requested changes on, though a newer forge Event followed",
    () =>
      Effect.gen(function* () {
        expect(yield* kitmanApprovalWaitAfter('changes_requested', 'unapproved')).toBeUndefined()
        expect(yield* kitmanApprovalWaitAfter('changes_requested', 'approved')).toBeUndefined()
      })
  )

  it.live('settles a wait on any of its other Events, received since their read or later', () =>
    Effect.gen(function* () {
      const watched = createId()
      const earlier = (seconds: number) => toDate(wallClockMillis() - seconds * 1_000)

      const event = (key: string, eventType: string, data: Record<string, string | boolean>, receivedAt?: Date) => {
        const ingress = labelled(key, { changeRequestId: watched, ...data }, receivedAt)

        return { event: { ...ingress.event, eventType } } satisfies TriggerIngress
      }

      yield* ingest(event('old-comment', 'change_request.comment', { state: 'commented' }, earlier(30)))

      const admitted = yield* run(
        Effect.flatMap(ProgramRunStore, programs =>
          programs.admit({
            workspaceId,
            teamId,
            loop: watcherSlug,
            input: {},
            actor: { actorType: 'human', actorId: ownerId },
            requestedByUserId: ownerId
          })
        )
      )

      const claimed = yield* claimOn(sharedRunnerId, admitted.id)

      if (claimed === undefined) return yield* Effect.die('the watcher Run was not offered')
      const lease = leaseOf(claimed)

      const wait = (name: string, since: Date) =>
        Effect.gen(function* () {
          const startedAt = toDate(wallClockMillis())

          yield* run(
            Effect.flatMap(ProgramRunStore, programs =>
              programs.awaitEvent(lease, {
                step: name,
                deferredName: `wait_for/${name}`,
                event: 'change_request.approval',
                filter: { changeRequestId: watched, approved: true },
                or: [
                  { event: 'change_request.comment', filter: { changeRequestId: watched }, since: since.toISOString() }
                ],
                startedAt,
                timeoutAt: toDate(startedAt.getTime() + 60_000)
              })
            )
          )
        })

      const deferreds = () =>
        Effect.map(
          run(Effect.flatMap(ProgramRunStore, programs => programs.journal(admitted.id))),
          journal => journal.deferreds
        )

      const commented = (key: string) =>
        Exit.succeed({ type: 'change_request.comment', payload: { changeRequestId: watched, state: key } })

      // A comment from before the read was already read.
      yield* wait('approved', earlier(20))
      expect(yield* deferreds()).not.toHaveProperty('wait_for/approved')

      yield* ingest(event('new-comment', 'change_request.comment', { state: 'changes_requested' }))
      expect(yield* Effect.orDie(decodeJournalExit((yield* deferreds())['wait_for/approved']))).toEqual(
        commented('changes_requested')
      )

      // One received after the read but before the wait began settles it at once.
      yield* wait('approved-again', earlier(40))
      expect(yield* Effect.orDie(decodeJournalExit((yield* deferreds())['wait_for/approved-again']))).toEqual(
        commented('changes_requested')
      )
    })
  )

  it.live(
    "settles a wait at once on no Event received before it about a private Vision its Run's Team cannot see",
    () =>
      Effect.gen(function* () {
        const watched = createId()
        const visionId = `${id}-secret-vision`
        const now = toDate(wallClockMillis())

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db.insert(visions).values({
              id: visionId,
              workspaceId,
              name: 'Secret',
              status: 'active',
              visibility: 'private',
              createdAt: now,
              updatedAt: now
            })
          )
        )

        const ingress = labelled('secret-comment', { changeRequestId: watched }, toDate(wallClockMillis() - 10_000))

        yield* ingest({
          event: { ...ingress.event, eventType: 'change_request.comment', subject: { kind: 'vision', id: visionId } }
        })

        const admitted = yield* run(
          Effect.flatMap(ProgramRunStore, programs =>
            programs.admit({
              workspaceId,
              teamId,
              loop: watcherSlug,
              input: {},
              actor: { actorType: 'human', actorId: ownerId },
              requestedByUserId: ownerId
            })
          )
        )

        const claimed = yield* claimOn(sharedRunnerId, admitted.id)

        if (claimed === undefined) return yield* Effect.die('the watcher Run was not offered')

        const wait = (name: string) =>
          Effect.gen(function* () {
            const startedAt = toDate(wallClockMillis())

            yield* run(
              Effect.flatMap(ProgramRunStore, programs =>
                programs.awaitEvent(leaseOf(claimed), {
                  step: name,
                  deferredName: `wait_for/${name}`,
                  event: 'change_request.closed',
                  filter: { changeRequestId: watched },
                  or: [
                    {
                      event: 'change_request.comment',
                      filter: { changeRequestId: watched },
                      since: toDate(startedAt.getTime() - 60_000).toISOString()
                    }
                  ],
                  startedAt,
                  timeoutAt: toDate(startedAt.getTime() + 60_000)
                })
              )
            )

            return (yield* run(Effect.flatMap(ProgramRunStore, programs => programs.journal(admitted.id)))).deferreds
          })

        expect(yield* wait('hidden')).not.toHaveProperty('wait_for/hidden')

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db.update(visions).set({ visibility: 'workspace' }).where(eq(visions.id, visionId))
          )
        )

        expect(yield* wait('shown')).toHaveProperty('wait_for/shown')
      })
  )

  it.live("takes a `first`'s losing wait for a person's approval out of their Inbox", () =>
    Effect.gen(function* () {
      const admitted = yield* run(
        Effect.flatMap(ProgramRunStore, programs =>
          programs.admit({
            workspaceId,
            teamId,
            loop: watcherSlug,
            input: {},
            actor: { actorType: 'human', actorId: ownerId },
            requestedByUserId: ownerId
          })
        )
      )

      const claimed = yield* claimOn(sharedRunnerId, admitted.id)

      if (claimed === undefined) return yield* Effect.die('the watcher Run was not offered')
      const startedAt = toDate(wallClockMillis())

      yield* run(
        Effect.flatMap(ProgramRunStore, programs =>
          Effect.andThen(
            programs.awaitEvent(leaseOf(claimed), {
              step: 'approved',
              deferredName: 'wait_for/approved',
              event: 'change_request.approval',
              filter: { changeRequestId: createId(), approved: true },
              startedAt,
              timeoutAt: toDate(startedAt.getTime() + 60_000)
            }),
            programs.stopLaunches(leaseOf(claimed), { step: 'gate', deferredNames: ['wait_for/approved'] })
          )
        )
      )

      const asked = yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .select({ kind: notifications.kind, resolvedAt: notifications.resolvedAt })
            .from(notifications)
            .where(and(eq(notifications.subjectKind, 'run'), eq(notifications.subjectId, admitted.id)))
        )
      )

      expect(asked.map(row => [row.kind, row.resolvedAt !== null])).toEqual([['review_ready', true]])
    })
  )

  it.live("settles a wait on an approval of the head with a Kitman review's approval of that head only", () =>
    Effect.gen(function* () {
      const approvedChangeRequest = createId()
      const head = 'd'.repeat(40)

      const admitted = yield* run(
        Effect.flatMap(ProgramRunStore, programs =>
          programs.admit({
            workspaceId,
            teamId,
            loop: watcherSlug,
            input: {},
            actor: { actorType: 'human', actorId: ownerId },
            requestedByUserId: ownerId
          })
        )
      )

      const claimed = yield* claimOn(sharedRunnerId, admitted.id)

      if (claimed === undefined) return yield* Effect.die('the watcher Run was not offered')
      const startedAt = toDate(wallClockMillis())

      yield* run(
        Effect.flatMap(ProgramRunStore, programs =>
          programs.awaitEvent(leaseOf(claimed), {
            step: 'approved',
            deferredName: 'wait_for/approved',
            event: 'change_request.approval',
            filter: { changeRequestId: approvedChangeRequest, approved: true, head },
            startedAt,
            timeoutAt: toDate(startedAt.getTime() + 60_000)
          })
        )
      )

      const reviewer = { actorType: 'human', actorId: ownerId } as const

      const asked = () =>
        run(
          Effect.flatMap(KitmanDb, db =>
            db
              .select({
                recipient: notifications.recipientUserId,
                kind: notifications.kind,
                resolvedAt: notifications.resolvedAt
              })
              .from(notifications)
              .where(and(eq(notifications.subjectKind, 'run'), eq(notifications.subjectId, admitted.id)))
          )
        ).pipe(Effect.map(rows => rows.map(row => [row.recipient, row.kind, row.resolvedAt !== null])))

      // A wait for anyone's approval of the head asks the Delivery Owner for it, in their Inbox.
      expect(yield* run(Effect.flatMap(ProgramRunStore, programs => programs.waiting(admitted.id)))).toEqual([
        expect.objectContaining({
          kind: 'event',
          event: 'change_request.approval',
          changeRequestId: approvedChangeRequest,
          head
        })
      ])
      expect(yield* asked()).toEqual([[ownerId, 'review_ready', false]])

      const approve = (reviewId: string, approvedHead: string) =>
        run(
          Effect.flatMap(EventService, service =>
            service.ingest({
              ingress: kitmanApprovalIngress({
                workspaceId,
                teamId,
                changeRequestId: approvedChangeRequest,
                reviewId: `${id}-${reviewId}`,
                head: approvedHead,
                actor: reviewer,
                now: toDate(wallClockMillis())
              }),
              authorization: { workspaceId, teamId, actor: reviewer, canWrite: true }
            })
          )
        )

      const deferreds = () =>
        Effect.map(
          run(Effect.flatMap(ProgramRunStore, programs => programs.journal(admitted.id))),
          journal => journal.deferreds
        )

      // An approval of an earlier commit does not approve the head.
      yield* approve('earlier', 'e'.repeat(40))
      expect(yield* deferreds()).not.toHaveProperty('wait_for/approved')

      yield* approve('head', head)
      expect(yield* Effect.orDie(decodeJournalExit((yield* deferreds())['wait_for/approved']))).toEqual(
        Exit.succeed({
          type: 'change_request.approval',
          payload: expect.objectContaining({ changeRequestId: approvedChangeRequest, head, approved: true })
        })
      )
      expect(yield* asked()).toEqual([[ownerId, 'review_ready', true]])
    })
  )

  it.live('takes no old close Event as the end of a ChangeRequest reopened since', () =>
    Effect.gen(function* () {
      const reopened = createId()
      const now = toDate(wallClockMillis())

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.insert(changeRequests).values({
            id: reopened,
            workspaceId,
            teamId,
            repoBindingId: `${id}-repo`,
            provider: 'gitlab',
            host: 'gitlab.com',
            owner: `acme-${id}`,
            repositoryName: 'platform',
            providerRepositoryId: 'platform',
            url: `https://gitlab.com/acme/platform/-/merge_requests/${reopened}`,
            externalId: reopened,
            title: 'Reopened',
            sourceBranch: 'fix',
            targetBranch: 'master',
            status: 'open',
            lastObservedAt: now,
            createdByActorType: 'human',
            createdByActorId: ownerId,
            createdAt: now,
            updatedAt: now
          })
        )
      )

      const ingress = labelled(
        'reopened-closed',
        { changeRequestId: reopened, merged: false },
        toDate(now.getTime() - 60_000)
      )

      yield* ingest({ event: { ...ingress.event, eventType: 'change_request.closed' } })

      const admitted = yield* run(
        Effect.flatMap(ProgramRunStore, programs =>
          programs.admit({
            workspaceId,
            teamId,
            loop: watcherSlug,
            input: {},
            actor: { actorType: 'human', actorId: ownerId },
            requestedByUserId: ownerId
          })
        )
      )

      const claimed = yield* claimOn(sharedRunnerId, admitted.id)

      if (claimed === undefined) return yield* Effect.die('the watcher Run was not offered')
      const startedAt = toDate(wallClockMillis())

      yield* run(
        Effect.flatMap(ProgramRunStore, programs =>
          programs.awaitEvent(leaseOf(claimed), {
            step: 'mergeable',
            deferredName: 'wait_for/mergeable',
            event: 'change_request.mergeable',
            filter: { changeRequestId: reopened },
            startedAt,
            timeoutAt: toDate(startedAt.getTime() + 60_000)
          })
        )
      )

      expect(
        (yield* run(Effect.flatMap(ProgramRunStore, programs => programs.journal(admitted.id)))).deferreds
      ).not.toHaveProperty('wait_for/mergeable')
    })
  )

  it.live('settles a wait registered while an Event that matches it was still being delivered', () =>
    Effect.gen(function* () {
      const changeRequestId = createId()
      const name = `slow_${createId().slice(-8)}`.toLowerCase().replaceAll(/[^a-z0-9_]/g, '')

      const admitted = yield* run(
        Effect.flatMap(ProgramRunStore, programs =>
          programs.admit({
            workspaceId,
            teamId,
            loop: watcherSlug,
            input: {},
            actor: { actorType: 'human', actorId: ownerId },
            requestedByUserId: ownerId
          })
        )
      )

      const claimed = yield* claimOn(sharedRunnerId, admitted.id)

      if (claimed === undefined) return yield* Effect.die('the watcher Run was not offered')

      // The Event's delivery stalls a second after its row is written, before it commits.
      const slowIn = Effect.flatMap(KitmanDb, db =>
        Effect.andThen(
          db.execute(
            sql.raw(
              `create function ${name}() returns trigger language plpgsql as $$ begin perform pg_sleep(1); return null; end $$`
            )
          ),
          db.execute(
            sql.raw(
              `create trigger ${name} after insert on events for each row when (new.payload_json ->> 'changeRequestId' = '${changeRequestId}') execute function ${name}()`
            )
          )
        )
      )

      const slowOut = Effect.flatMap(KitmanDb, db =>
        Effect.andThen(
          db.execute(sql.raw(`drop trigger if exists ${name} on events`)),
          db.execute(sql.raw(`drop function if exists ${name}()`))
        )
      )

      yield* run(slowIn)

      const startedAt = toDate(wallClockMillis() + 200)

      const deliver = ingest(pipeline('slow', 'fff666', 'success', toDate(wallClockMillis()), changeRequestId))

      const register = Effect.andThen(
        Effect.sleep('200 millis'),
        run(
          Effect.flatMap(ProgramRunStore, programs =>
            programs.awaitEvent(leaseOf(claimed), {
              step: 'pipeline',
              deferredName: 'wait_for/pipeline',
              event: 'change_request.pipeline',
              filter: { changeRequestId, head: 'fff666' },
              startedAt,
              timeoutAt: toDate(startedAt.getTime() + 60_000)
            })
          )
        )
      )

      yield* Effect.all([deliver, register], { concurrency: 2 }).pipe(Effect.ensuring(run(slowOut)))

      expect(
        (yield* run(Effect.flatMap(ProgramRunStore, programs => programs.journal(admitted.id)))).deferreds
      ).toHaveProperty('wait_for/pipeline')
    })
  )

  it.live('ends every wait on a ChangeRequest once it is closed, and one begun after it closed at once', () =>
    Effect.gen(function* () {
      const closing = createId()

      const closed = (key: string, receivedAt = toDate(wallClockMillis())) => {
        const ingress = labelled(key, { changeRequestId: closing, head: 'eee555', merged: false }, receivedAt)

        return { event: { ...ingress.event, eventType: 'change_request.closed' } } satisfies TriggerIngress
      }

      const admitted = yield* run(
        Effect.flatMap(ProgramRunStore, programs =>
          programs.admit({
            workspaceId,
            teamId,
            loop: watcherSlug,
            input: {},
            actor: { actorType: 'human', actorId: ownerId },
            requestedByUserId: ownerId
          })
        )
      )

      const claimed = yield* claimOn(sharedRunnerId, admitted.id)

      if (claimed === undefined) return yield* Effect.die('the watcher Run was not offered')
      const lease = leaseOf(claimed)

      const wait = (name: string, event: string) =>
        Effect.gen(function* () {
          const startedAt = toDate(wallClockMillis())

          yield* run(
            Effect.flatMap(ProgramRunStore, programs =>
              programs.awaitEvent(lease, {
                step: name,
                deferredName: `wait_for/${name}`,
                event,
                filter: { changeRequestId: closing, approved: true },
                startedAt,
                timeoutAt: toDate(startedAt.getTime() + 60_000)
              })
            )
          )
        })

      const deferred = (name: string) =>
        Effect.flatMap(run(Effect.flatMap(ProgramRunStore, programs => programs.journal(admitted.id))), journal =>
          Effect.orDie(decodeJournalExit(journal.deferreds[`wait_for/${name}`]))
        )

      const ended = Exit.succeed({
        type: 'change_request.closed',
        payload: { changeRequestId: closing, head: 'eee555', merged: false }
      })

      yield* wait('approved', 'change_request.approval')
      yield* ingest(closed('closed'))
      expect(yield* deferred('approved')).toEqual(ended)

      yield* wait('late', 'change_request.mergeable')
      expect(yield* deferred('late')).toEqual(ended)
    })
  )
})
