import { PgClient } from '@effect/sql-pg'
import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { canonicalSha256, createId, type Event } from '@kitman/core'
import type * as RuntimeType from '@kitman/core/runtime-type'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  admissionHolds,
  eventDispatches,
  eventLoopStarts,
  events,
  members,
  organizations,
  runs,
  teams,
  users
} from '@kitman/db'
import { admissionsCommand } from '@kitman/db/admissions'
import { databaseBefore, migrationNamed, Migrations } from '@kitman/db/migration-test-support'
import { missionCutoverCheck } from '@kitman/db/mission-cutover'
import {
  preCutoverWorkspace,
  resolveCutoverConfiguration,
  resolvePreCutoverConfiguration,
  seedPreCutover,
  type CutoverConfiguration
} from '@kitman/db/mission-cutover-fixture'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import { and, eq, isNotNull, isNull } from 'drizzle-orm'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { KitmanDb, KitmanDbLive } from './db'
import { deployedLoop } from './deployed-loop.test-support'
import { storeEventIn, EventServiceLive } from './event.service'
import { HeldEvents, HeldEventsLive } from './held-events'
import { MissionReleases, MissionReleasesLive } from './mission-delivery'
import { ProgramEvents, ProgramEventsLive } from './program-events'
import { ProgramRunStore, ProgramRunStoreLive } from './program-run.store'
import { RunLauncherLive } from './run-launcher'
import { RunOperations, RunOperationsLive } from './run-operations'
import { ScheduleDispatcherLive } from './schedule-dispatcher'
import { ScheduleHostLive } from './schedule-host'
import { TaskEventAdmissionLive } from './task-events'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const migration = '20261207104805_mission_rename'

/** A control plane on a scratch database migrated to just before the Mission rename, so a test applies it. */
const controlPlane = () => {
  const client = databaseBefore(migration)
  const database = KitmanDbLive.pipe(Layer.provide(client))
  const noticed = NotificationsPgLive.pipe(Layer.provide(client))

  const orchestration = Layer.merge(TaskEventAdmissionLive, RunLauncherLive).pipe(
    Layer.provide(Layer.merge(database, noticed))
  )

  const base = Layer.mergeAll(database, noticed, TasksLive.pipe(Layer.provide(orchestration)))
  const programEvents = ProgramEventsLive.pipe(Layer.provide(base))

  const schedules = ScheduleHostLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        base,
        ScheduleDispatcherLive.pipe(Layer.provide(base)),
        EventServiceLive.pipe(Layer.provide(Layer.merge(base, programEvents)))
      )
    )
  )

  const runtime = ManagedRuntime.make(
    Layer.provideMerge(
      Layer.mergeAll(
        RunOperationsLive,
        schedules,
        HeldEventsLive.pipe(Layer.provide(base)),
        MissionReleasesLive.pipe(Layer.provide(base))
      ),
      Layer.provideMerge(ProgramRunStoreLive, Layer.mergeAll(base, programEvents))
    ).pipe(Layer.provideMerge(client))
  )

  const run = <A, E, R extends ManagedRuntime.ManagedRuntime.Services<typeof runtime>>(
    effect: Effect.Effect<A, E, R>
  ) => Effect.promise(() => runtime.runPromise(effect))

  const attempt = <A, E, R extends ManagedRuntime.ManagedRuntime.Services<typeof runtime>>(
    effect: Effect.Effect<A, E, R>
  ) => Effect.promise(() => runtime.runPromiseExit(effect))

  const apply = attempt(Effect.flatMap(Migrations, migrations => migrations.apply(migration)))

  const query = (text: string) =>
    run(Effect.flatMap(PgClient.PgClient, sql => sql.unsafe<RuntimeType.JsonObject>(text)))

  return { runtime, run, attempt, apply, query }
}

const eventSequenceMigration = '20261208120000_event_sequence'

const runPurposeMigration = '20261209200641_run_purpose'

const idleReportedMigration = '20261209210250_run_idle_reported'

const runStartedByMigration = '20261210082141_run_started_by'

const runRetriesMigration = '20261210212116_run_retries'

/** Adds the integration branches the Mission's delivery reads. */
const runIntegrationBranchesMigration = '20261219123023_run_integration_branches'

const workUnitsOverdueSinceMigration = '20261220093444_work_units_overdue_since'

const runnerReplicaClaimTurnMigration = '20261223130909_runner_replica_claim_turn'

const runDisplaySinceMigration = await Effect.runPromise(migrationNamed('mission_status_since'))

const verifyRequestMigration = '20261209164702_verify_request'

const resourceClassesMigration = '20261224093630_resource_classes'

const workUnitHostCauseMigration = '20261225175131_work_unit_host_cause'

const projectPlatformMigration = '20261225185848_repo_bindings_active_unique'

const deployTargetRunnersMigration = '20261226104920_deploy_target_runners'

const unrecordedLeasesMigration = await Effect.runPromise(migrationNamed('unrecorded_leases'))

const unrecordedClaimsMigration = await Effect.runPromise(migrationNamed('unrecorded_claims'))

const deployNeedsSshAgentMigration = await Effect.runPromise(migrationNamed('deploy_needs_ssh_agent'))

/** Adds the Runner logins a Work Unit's eligibility reads. */
const runnerLoginsMigration = await Effect.runPromise(migrationNamed('runner_logins'))

/** Adds the repository columns an admission reads. */
const repoTokensMigration = await Effect.runPromise(migrationNamed('repo_tokens'))

/** Adds the Verification column a retry reads. */
const heldRefusedPushesMigration = await Effect.runPromise(migrationNamed('held_refused_pushes'))

/** Adds the Release column the Mission's delivery reads. */
const missionDeliveryGrantsMigration = await Effect.runPromise(migrationNamed('mission_delivery_grants'))

/** Adds the branch syncs the Mission's delivery reads. */
const branchSyncsMigration = await Effect.runPromise(migrationNamed('branch_syncs'))

/** Adds the Work Unit column an orchestration insert writes. */
const workUnitOutOfMemoryMigration = await Effect.runPromise(migrationNamed('work_unit_out_of_memory'))

/** Adds the Run column every read and write of a Run names, and the Verification column a retry reads. */
const runSandboxMigration = await Effect.runPromise(migrationNamed('run_sandbox'))

/** Adds the policy blocks table the subscription policy migration updates. */
const blockPoliciesMigration = await Effect.runPromise(migrationNamed('block_policies'))

/** Adds the subscription policy columns every read and write of a repository or Run names. */
const subscriptionPolicyMigration = await Effect.runPromise(migrationNamed('subscription_policy'))

/** Adds the caught_up_days column every read and write of a Workspace names (squashed into push_subscription_decisions). */
const addCaughtUpDays = Effect.gen(function* () {
  const sql = yield* PgClient.PgClient

  yield* sql`ALTER TABLE "organizations" ADD COLUMN IF NOT EXISTS "caught_up_days" integer DEFAULT 14 NOT NULL`
})

/** Adds the Team embedding opt-out column every insert into teams names. */
const teamEmbeddingOptOutMigration = await Effect.runPromise(migrationNamed('team_embedding_opt_out'))

/** Adds the Model Profiles, Agent Rules, flags, Task planned paths, diff stats, Classifiers and run classifications that admission reads. */
const modelProfilesMigration = await Effect.runPromise(migrationNamed('model_profiles'))

const agentRulesMigration = await Effect.runPromise(migrationNamed('agent_rules'))

const agentRuleFlagsMigration = await Effect.runPromise(migrationNamed('agent_rule_flags'))

const taskPlannedPathsMigration = await Effect.runPromise(migrationNamed('task_planned_paths'))

const runDiffStatsMigration = await Effect.runPromise(migrationNamed('run_diff_stats'))

const classifiersMigration = await Effect.runPromise(migrationNamed('classifiers'))

const runClassificationsMigration = await Effect.runPromise(migrationNamed('run_classifications'))

const taskClassifierCorrectionsMigration = await Effect.runPromise(migrationNamed('task_classifier_corrections'))

const stepAttemptWaitingForMigration = await Effect.runPromise(migrationNamed('step_attempt_waiting_for'))

const signalsMigration = await Effect.runPromise(migrationNamed('signals'))

const failureText = <A, E>(exit: Exit.Exit<A, E>) => (Exit.isFailure(exit) ? Cause.pretty(exit.cause) : '')

contract('the Mission rename migration', () => {
  const { runtime, run, attempt, apply, query } = controlPlane()

  let before: CutoverConfiguration

  beforeAll(
    () =>
      Effect.runPromise(
        Effect.gen(function* () {
          yield* run(seedPreCutover)
          before = yield* run(resolvePreCutoverConfiguration)

          // The seed's published Release, in a repository the Mission's Task works in.
          yield* query(`INSERT INTO repo_bindings (id, workspace_id, team_id, provider, host, owner, name, default_target_branch)
            VALUES ('cutover-repo', '${preCutoverWorkspace}', 'cutover-core', 'gitlab', 'gitlab.com', 'acme', 'platform', 'main')`)
          yield* query(
            `UPDATE runs SET repo_binding_id = 'cutover-repo', role = 'release' WHERE id = 'cutover-release-run'`
          )
          yield* query(`INSERT INTO kit_bundles (digest, bundle) VALUES ('${'b'.repeat(64)}', 'bundle')`)
          yield* query(`INSERT INTO runs (id, resource_version, claimable, workspace_id, team_id, loop_id, status, trigger_json, state_json, kit_bundle_digest, completed_at)
            VALUES ('cutover-failed-run', 1, false, '${preCutoverWorkspace}', 'cutover-core', 'build', 'failed', '{"kind": "manual", "metadata": {"requestedByUserId": "ada"}}', '{}', '${'b'.repeat(64)}', now()),
                   ('cutover-pending-run', 1, false, '${preCutoverWorkspace}', 'cutover-core', 'build', 'pending', '{"kind": "manual"}', '{}', NULL, NULL),
                   ('cutover-paused-run', 1, false, '${preCutoverWorkspace}', 'cutover-core', 'build', 'running', '{"kind": "manual"}', '{}', NULL, NULL)`)
          yield* query(`UPDATE runs SET paused_at = now() WHERE id = 'cutover-paused-run'`)
        })
      ),
    300_000
  )

  afterAll(() => runtime.dispose(), 60_000)

  it.live('refuses to run while a pending, a blocked and a paused Run exist, naming each', () =>
    Effect.gen(function* () {
      const refused = failureText(yield* apply)

      expect(refused).toContain('Unsettled Runs block the Mission rename')
      expect(refused).toContain('cutover-pending-run (pending)')
      expect(refused).toContain('cutover-waiting-run (blocked)')
      expect(refused).toContain('cutover-paused-run (running, paused)')
      expect(yield* query(`SELECT release_trigger FROM team_delivery_settings WHERE team_id = 'cutover-core'`)).toEqual(
        [{ release_trigger: 'project' }]
      )

      yield* query(
        `UPDATE runs SET status = 'canceled', completed_at = now() WHERE id IN ('cutover-pending-run', 'cutover-waiting-run', 'cutover-paused-run')`
      )
      expect(failureText(yield* apply)).toBe('')
    })
  )

  it.live('resolves the same release triggers, Input Defaults and starts under the Mission names', () =>
    Effect.gen(function* () {
      const after = yield* run(resolveCutoverConfiguration('mission'))

      expect(after).toEqual(before)
      expect(after.releaseTriggers['cutover-core']).toEqual({ trigger: 'mission', layer: 'team' })
      expect(after.releaseTriggers['cutover-web']).toEqual({ trigger: 'merge', layer: 'workspace' })
      expect(after.starts['mission-update cutover-core mission']).toBe(false)
      expect(after.starts['mission-update cutover-web mission']).toBe(true)
    })
  )

  it.live("finds the published Release in the Mission's delivery, its release.due and Schedule in Mission names", () =>
    Effect.gen(function* () {
      yield* run(
        Effect.flatMap(Migrations, migrations =>
          Effect.forEach(
            [runIntegrationBranchesMigration, missionDeliveryGrantsMigration, branchSyncsMigration],
            name => migrations.apply(name)
          )
        )
      )

      const delivery = yield* run(
        Effect.flatMap(MissionReleases, releases =>
          releases.delivery({ workspaceId: preCutoverWorkspace, hiddenTeamIds: new Set() }, 'cutover-launch')
        )
      )

      expect(delivery?.repositories.map(repository => repository.latestRun?.runId)).toEqual(['cutover-release-run'])

      const [due] = yield* query(`SELECT payload_json FROM events WHERE id = 'cutover-release-due'`)

      expect(due?.payload_json).toMatchObject({
        missionId: 'cutover-launch',
        missionName: '1.0.0 - Launch',
        closesMission: true,
        releaseScope: { kind: 'mission', missionId: 'cutover-launch' }
      })
      expect(encodeJsonStringSync(due?.payload_json ?? null)).not.toMatch(/project/i)

      expect(
        yield* query(`SELECT filter_json, or_json FROM run_event_waits WHERE run_id = 'cutover-waiting-run'`)
      ).toEqual([
        {
          filter_json: { missionId: 'cutover-launch', closesMission: true },
          or_json: [{ event: 'release.due', filter: { missionId: 'cutover-launch' } }]
        }
      ])
      expect(yield* query(`SELECT loop_id FROM schedule_versions WHERE schedule_id = 'cutover-weekly'`)).toEqual([
        { loop_id: 'mission-update' }
      ])

      const [context] = yield* query(
        `SELECT context_json, input_json, output_json FROM runs WHERE id = 'cutover-release-run'`
      )

      expect(context).toMatchObject({
        context_json: {
          mission: { id: 'cutover-launch', name: '1.0.0 - Launch' },
          releaseTrigger: { trigger: 'mission', layer: 'team' }
        },
        input_json: { releaseScope: { kind: 'mission', missionId: 'cutover-launch', missionName: '1.0.0 - Launch' } },
        output_json: { shipped: { kind: 'mission', missionId: 'cutover-launch' } }
      })
      expect(context?.context_json).not.toHaveProperty('project')
    })
  )

  it.live('refuses to retry a failed Run started before the cutover', () =>
    Effect.gen(function* () {
      // The Run and Verifications the retry reads have the columns later migrations add.
      yield* run(
        Effect.flatMap(Migrations, migrations =>
          Effect.forEach(
            [
              eventSequenceMigration,
              runPurposeMigration,
              idleReportedMigration,
              runStartedByMigration,
              runRetriesMigration,
              runDisplaySinceMigration,
              projectPlatformMigration,
              heldRefusedPushesMigration,
              runSandboxMigration,
              blockPoliciesMigration,
              subscriptionPolicyMigration
            ],
            name => migrations.apply(name)
          ).pipe(Effect.andThen(addCaughtUpDays))
        )
      )

      const refused = yield* attempt(
        Effect.flatMap(RunOperations, operations => operations.resume('cutover-failed-run'))
      )

      expect(failureText(refused)).toContain('Started before the Mission rename; start it again')
    })
  )
})

const id = `mission-runbook-${createId()}`

const workspaceId = `${id}-workspace`

const teamId = `${id}-team`

const ownerId = `${id}-owner`

const actor = { actorType: 'human', actorId: ownerId } as const

const releaseManifest = {
  id: 'release',
  capabilities: [],
  checkout: 'none',
  input: { type: 'object' },
  when: [{ event: 'release.due', input: {} }]
}

const drainManifest = { id: 'drain', capabilities: [], checkout: 'none', input: { type: 'object' }, when: [] }

/** A release.due Kitman recorded before the cutover, naming its Project as it did then. */
const releaseDue = (): Event => {
  const at = toDate(wallClockMillis()).toISOString()
  const eventId = createId()
  const data = { projectId: `${id}-mission`, closesProject: true }

  return {
    contractVersion: 'run.v1',
    id: eventId,
    workspaceId,
    teamId,
    sourceKind: 'domain',
    eventType: 'release.due',
    source: {
      kind: 'domain',
      producer: { kind: 'project', id: `${id}-mission` },
      transactionId: eventId,
      eventId,
      aggregate: { kind: 'project', id: `${id}-mission` }
    },
    auth: { mode: 'transactional_outbox', producer: { kind: 'project', id: `${id}-mission` }, transactionId: eventId },
    correlation: {},
    occurredAt: at,
    receivedAt: at,
    ordering: { key: eventId, guarantee: 'transaction', gapPolicy: 'process_arrival' },
    payload: {
      schema: { kind: 'typebox_ref', name: 'ReleaseDue', version: '1', sha256: 'c'.repeat(64) },
      data,
      digest: canonicalSha256(data)
    },
    deduplication: { scope: 'release.due', keyDigest: canonicalSha256({ eventId }), basis: 'transaction_event' },
    createdAt: at
  }
}

contract('the Mission rename runbook', () => {
  const { runtime, run, apply } = controlPlane()

  /** What the control plane under test reads, which migrations after the rename add: Event numbers, wait kinds, Run purposes, idle reports, Run starters, Run retries, overdue Work Units, claim turns, resource classes, display times, host causes, project platforms, the Runners Deploy Targets name, a deploy's need of an SSH agent, Runner logins, Run sandboxes, subscription policy and Team embedding opt-out. */
  const later = [
    eventSequenceMigration,
    '20261209113502_event_wait_kind',
    runPurposeMigration,
    idleReportedMigration,
    runStartedByMigration,
    runRetriesMigration,
    workUnitsOverdueSinceMigration,
    runnerReplicaClaimTurnMigration,
    verifyRequestMigration,
    resourceClassesMigration,
    runDisplaySinceMigration,
    workUnitHostCauseMigration,
    projectPlatformMigration,
    repoTokensMigration,
    deployTargetRunnersMigration,
    deployNeedsSshAgentMigration,
    unrecordedLeasesMigration,
    unrecordedClaimsMigration,
    runnerLoginsMigration,
    runSandboxMigration,
    blockPoliciesMigration,
    subscriptionPolicyMigration,
    workUnitOutOfMemoryMigration,
    modelProfilesMigration,
    agentRulesMigration,
    teamEmbeddingOptOutMigration,
    agentRuleFlagsMigration,
    taskPlannedPathsMigration,
    runDiffStatsMigration,
    classifiersMigration,
    runClassificationsMigration,
    taskClassifierCorrectionsMigration,
    stepAttemptWaitingForMigration,
    signalsMigration
  ]

  const check = run(missionCutoverCheck([]))

  const runsOf = (loop: string) =>
    run(
      Effect.flatMap(KitmanDb, db =>
        db
          .select({ id: runs.id, status: runs.status, input: runs.inputJson })
          .from(runs)
          .where(eq(runs.kitBundleDigest, digestSha256(`${id}:${loop}`, 'hex')))
      )
    )

  beforeAll(
    () =>
      Effect.runPromise(
        run(
          Effect.gen(function* () {
            yield* Effect.flatMap(Migrations, migrations => Effect.forEach(later, name => migrations.apply(name)))
            yield* addCaughtUpDays

            const db = yield* KitmanDb
            const now = toDate(wallClockMillis())

            yield* db
              .insert(organizations)
              .values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
            yield* db
              .insert(teams)
              .values({ id: teamId, organizationId: workspaceId, name: teamId, createdAt: now, updatedAt: now })
            yield* db.insert(users).values({ id: ownerId, name: 'Owner', email: `${ownerId}@example.com` })
            yield* db
              .insert(members)
              .values({ id: `${ownerId}-member`, organizationId: workspaceId, userId: ownerId, createdAt: now })

            for (const manifest of [releaseManifest, drainManifest])
              yield* deployedLoop({
                workspaceId,
                digest: digestSha256(`${id}:${manifest.id}`, 'hex'),
                loopSlug: manifest.id,
                manifest,
                bundle: manifest.id,
                deployedForUserId: ownerId
              })
          })
        )
      ),
    300_000
  )

  afterAll(() => runtime.dispose(), 60_000)

  it.live(
    'holds after a deploy: false Release publishes, drains, migrates and dispatches a held release.due once',
    () =>
      Effect.gen(function* () {
        const admit = (loop: string, input: Record<string, boolean>) =>
          run(
            Effect.flatMap(ProgramRunStore, programs =>
              programs.admit({ workspaceId, teamId, loop, input, actor, requestedByUserId: ownerId })
            )
          )

        // 1. The Release carrying the migration publishes without deploying.
        const published = yield* admit('release', { deploy: false })

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .update(runs)
              .set({ status: 'completed', outputJson: { published: true }, completedAt: toDate(wallClockMillis()) })
              .where(eq(runs.id, published.id))
          )
        )

        const standing = yield* admit('drain', {})

        // 2. Hold admissions.
        const held = yield* run(admissionsCommand(['hold', 'mission-rename'], 'operator'))

        expect(held.join('\n')).toContain('held: mission-rename (by operator')
        expect(yield* run(Effect.flatMap(KitmanDb, db => db.select().from(admissionHolds)))).toHaveLength(1)

        // A release.due recorded during the hold is kept, not dispatched.
        const due = releaseDue()

        expect(
          yield* run(
            Effect.gen(function* () {
              const db = yield* KitmanDb
              const stored = yield* db.transaction(tx => storeEventIn(tx, due))

              return yield* (yield* ProgramEvents).intake(stored)
            })
          )
        ).toEqual([])

        // 3. Drain: the check fails while the standing Run is unsettled, and exits zero once it is canceled.
        const draining = yield* check

        expect(draining.ok).toBe(false)
        expect(draining.lines.join('\n')).toContain(standing.id)

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .update(runs)
              .set({ status: 'canceled', completedAt: toDate(wallClockMillis()) })
              .where(eq(runs.id, standing.id))
          )
        )
        expect((yield* check).ok).toBe(true)

        // 4. The deploy's migrate step applies the migration.
        expect(failureText(yield* apply)).toBe('')

        const [recorded] = yield* run(
          Effect.flatMap(KitmanDb, db =>
            db.select({ payload: events.payloadJson }).from(events).where(eq(events.id, due.id))
          )
        )

        expect(recorded?.payload).toEqual({ missionId: `${id}-mission`, closesMission: true })

        // 6. Releasing the hold dispatches the held release.due once.
        expect((yield* run(admissionsCommand(['release'], 'operator'))).join('\n')).toMatch(/released/i)

        const dispatch = run(Effect.flatMap(HeldEvents, events => events.dispatch(100)))

        expect(yield* dispatch).toBe(1)
        expect(yield* dispatch).toBe(0)

        const started = yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .select({ loop: eventLoopStarts.loopSlug, runId: eventLoopStarts.runId })
              .from(eventLoopStarts)
              .where(eq(eventLoopStarts.eventId, due.id))
          )
        )

        expect(started).toEqual([{ loop: 'release', runId: expect.any(String) }])
        expect((yield* runsOf('release')).map(release => release.id)).toEqual(
          expect.arrayContaining([published.id, started[0]?.runId])
        )
        expect(
          yield* run(
            Effect.flatMap(KitmanDb, db =>
              db
                .select({ eventId: eventDispatches.eventId })
                .from(eventDispatches)
                .where(and(isNotNull(eventDispatches.queuedAt), isNull(eventDispatches.dispatchedAt)))
            )
          )
        ).toEqual([])
      })
  )
})
