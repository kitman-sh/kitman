import { expect, it } from '@effect/vitest'
import { createId, runnerRoomNote, type ReportedSize } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import { defaultSizeOf } from '@kitman/core/runner-size'
import { toDate, toIso, wallClockMillis } from '@kitman/core/time'
import {
  kitVersions,
  repoBindings,
  runnerHarnessUsage,
  runnerLogins,
  runnerRoomEntries,
  runnerRoomEnvironments,
  runnerRoomPeaks,
  runnerSizes,
  runnerUnclaimedEnvironments,
  runs,
  runVerifications,
  stepAttempts,
  teams,
  workUnits
} from '@kitman/db'
import { TeamReader } from '@kitman/db/team-reader'
import { eq, sql } from 'drizzle-orm'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import { claimInOrder } from './program-run/claim-order'
import { recordSizes } from './expected-size'
import {
  computeRoomMemorySums,
  pruneRunnerRoom,
  recordRoomClaimStarted,
  recordRoomPlan,
  recordRoomUnclaimedTransition,
  runnerRoomOf,
  syncRoomEnvironmentSizes,
  type RoomClaimant
} from './runner-room'
import { recordUnclaimedEnvironment } from './unclaimed-environments'
import { contract, createProgramRunHarness, withDb, withStore } from './program-run.store.test-support'

contract('Runner room comparison against Postgres (KIT-1348)', () => {
  const h = createProgramRunHarness('runner-room')
  const { workspaceId, teamId, runnerId, replicaA, run, admit, claimRun, leaseOf } = h

  const repoBindingId = `repo-${createId()}`
  const privateTeamId = `private-team-${createId()}`
  const ownerUserId = `owner-${createId()}`
  const teammateUserId = `teammate-${createId()}`
  const outsiderUserId = `outsider-${createId()}`

  const seedRepoAndTeam = withDb(db =>
    Effect.gen(function* () {
      const now = toDate(wallClockMillis())
      yield* db
        .insert(teams)
        .values({
          id: privateTeamId,
          organizationId: workspaceId,
          name: privateTeamId,
          visibility: 'private',
          createdAt: now,
          updatedAt: now
        })
        .onConflictDoNothing()
      yield* db
        .insert(repoBindings)
        .values({
          id: repoBindingId,
          workspaceId,
          teamId,
          provider: 'gitlab',
          host: 'gitlab.com',
          owner: 'acme',
          name: 'platform',
          defaultTargetBranch: 'main',
          createdAt: now,
          updatedAt: now
        })
        .onConflictDoNothing()
    })
  )

  const cleanRoomState = withDb(db =>
    Effect.all([
      db.delete(runnerRoomEntries).where(eq(runnerRoomEntries.runnerId, runnerId)),
      db.delete(runnerRoomEnvironments).where(eq(runnerRoomEnvironments.runnerId, runnerId)),
      db.delete(runnerRoomPeaks).where(eq(runnerRoomPeaks.runnerId, runnerId)),
      db.delete(runnerUnclaimedEnvironments).where(eq(runnerUnclaimedEnvironments.runnerId, runnerId)),
      db.delete(runnerSizes).where(eq(runnerSizes.runnerId, runnerId)),
      db.delete(runnerHarnessUsage).where(eq(runnerHarnessUsage.runnerId, runnerId)),
      db.delete(runnerLogins).where(eq(runnerLogins.runnerId, runnerId)),
      db
        .update(workUnits)
        .set({ status: 'completed', leaseId: null, leaseOwnerId: null, leaseExpiresAt: null })
        .where(eq(workUnits.workspaceId, workspaceId))
    ])
  )

  const makeClaimant = (
    overrides: {
      readonly memoryGib?: number
      readonly cpuCores?: number
      readonly personalOwnerUserId?: string
      readonly recordedLogins?: readonly string[]
      readonly waysInClaude?: readonly ('subscription' | 'api_key')[]
      readonly teamIds?: readonly string[]
      readonly everyTeam?: boolean
    } = {}
  ): RoomClaimant => {
    const memoryGib = overrides.memoryGib ?? 24
    const cpuCores = overrides.cpuCores ?? 8
    const personal = overrides.personalOwnerUserId !== undefined

    return {
      runnerId,
      runnerReplicaId: replicaA,
      pool: 'io',
      workspaceId,
      teamIds: overrides.teamIds ?? [teamId],
      everyTeam: overrides.everyTeam ?? true,
      wholeWorkspace: !personal,
      ...(personal ? { personalOwnerUserId: overrides.personalOwnerUserId } : undefined),
      settings: { sandbox: 'vm', checkSandbox: 'vm' },
      appliedSettings: {
        ioConcurrency: 2,
        computeConcurrency: 2,
        memoryGib,
        cpuCores,
        priority: 'normal',
        sandbox: 'vm',
        checkSandbox: 'vm',
        dockerImage: null,
        checkHosts: [],
        checkDockerImage: null,
        checkRegistryImage: null,
        failedWorkspaceRetentionHours: 0,
        previousHarnesses: [],
        environmentDiskGib: 100,
        fullAccessAllowed: false
      },
      capabilities: {
        harnesses: ['claude', 'codex'],
        defaultHarness: 'claude',
        sandboxBackends: ['vm', 'srt'],
        ...(personal
          ? {
              vmLogins: {
                waysIn: { claude: overrides.waysInClaude ?? ['subscription', 'api_key'] },
                ownerUserId: overrides.personalOwnerUserId,
                recorded: overrides.recordedLogins ?? ['claude']
              }
            }
          : undefined)
      },
      measures: true,
      resolves: true,
      deploys: false,
      readsVersions: true,
      compares: true,
      readsProfileChanges: true,
      readsReleaseBuilds: true,
      runsCommands: true,
      readsProfiles: true,
      isolates: true,
      pushesFinishedWork: true,
      inEnvironments: ['agents', 'checks'],
      environmentMemoryMib: memoryGib * 1024
    }
  }

  const createAgentStep = (
    options: {
      readonly requestedByUserId?: string
      readonly harness?: 'claude' | 'codex'
      readonly team?: string
      readonly repo?: string
    } = {}
  ) =>
    Effect.gen(function* () {
      const admitted = yield* admit()
      const agentId = `agent-${createId()}`
      const targetTeam = options.team ?? teamId

      yield* withDb(db =>
        Effect.gen(function* () {
          yield* db
            .update(runs)
            .set({
              teamId: targetTeam,
              triggerJson: {
                event: 'manual',
                eventId: `evt-${createId()}`,
                occurredAt: toIso(wallClockMillis()),
                metadata: { requestedByUserId: options.requestedByUserId ?? ownerUserId }
              }
            })
            .where(eq(runs.id, admitted.id))

          const [row] = yield* db.select().from(runs).where(eq(runs.id, admitted.id))

          if (row?.kitVersionId != null)
            yield* db
              .update(kitVersions)
              .set({
                declarationsJson: sql`jsonb_set(${kitVersions.declarationsJson}, '{agents}', coalesce(${kitVersions.declarationsJson} -> 'agents', '{}'::jsonb) || jsonb_build_object(${agentId}::text, ${encodeJsonStringSync({ harness: options.harness ?? 'claude' })}::jsonb))`
              })
              .where(eq(kitVersions.id, row.kitVersionId))
        })
      )

      const lease = leaseOf(yield* claimRun(admitted.id))

      const launched = yield* withStore(store =>
        store.startAgentStep(lease, {
          step: `build-${createId().slice(0, 6)}`,
          deferredName: `agent_work/${createId().slice(0, 6)}`,
          role: 'implementer',
          agentId,
          prompt: 'Build it',
          outputSchema: { type: 'object' },
          ...(options.repo === undefined ? undefined : { repoBindingId: options.repo })
        })
      )

      // Release orchestration so only the agent step competes in the queue.
      yield* withDb(db =>
        db
          .update(workUnits)
          .set({ status: 'completed', leaseId: null, leaseOwnerId: null, leaseExpiresAt: null })
          .where(eq(workUnits.id, lease.workUnitId))
      )

      if (options.team !== undefined)
        yield* withDb(db =>
          db.update(workUnits).set({ teamId: targetTeam }).where(eq(workUnits.id, launched.stepAttemptId))
        )

      yield* withDb(db =>
        db
          .update(stepAttempts)
          .set({
            repoBindingId: options.repo ?? repoBindingId,
            launchJson: {
              role: 'implementer',
              agentId,
              harness: options.harness ?? 'claude',
              prompt: 'Build it',
              outputSchema: { type: 'object' },
              choices: [{ harness: options.harness ?? 'claude' }]
            }
          })
          .where(eq(stepAttempts.id, launched.stepAttemptId))
      )

      return { runId: admitted.id, workUnitId: launched.stepAttemptId }
    })

  const createVerification = (options: {
    readonly runId: string
    readonly checks?: readonly string[]
    readonly team?: string
  }) =>
    Effect.gen(function* () {
      const now = toDate(wallClockMillis())
      const id = createId()
      const targetTeam = options.team ?? teamId

      yield* withDb(db =>
        Effect.gen(function* () {
          yield* db.insert(workUnits).values({
            id,
            workspaceId,
            teamId: targetTeam,
            runId: options.runId,
            kind: 'verification',
            resourceClass: 'compute',
            status: 'active',
            createdAt: now,
            updatedAt: now
          })
          yield* db.insert(runVerifications).values({
            id,
            workspaceId,
            teamId: targetTeam,
            runId: options.runId,
            repoBindingId,
            step: `verify-${id.slice(0, 6)}`,
            deferredName: `verify/${id.slice(0, 6)}`,
            revision: 'a'.repeat(40),
            checksJson: (options.checks ?? ['test']).map(name => ({ name, command: 'bun test' })),
            requestJson: { checks: [...(options.checks ?? ['test'])] },
            createdAt: now,
            updatedAt: now
          })
        })
      )

      return { runId: options.runId, workUnitId: id }
    })

  const leaseUnit = (workUnitId: string, startedAt: Date) =>
    withDb(db =>
      db
        .update(workUnits)
        .set({
          leaseOwnerId: runnerId,
          leaseRunnerReplicaId: replicaA,
          leaseId: `lease-${createId()}`,
          leaseExpiresAt: toDate(startedAt.getTime() + 60_000),
          createdAt: startedAt
        })
        .where(eq(workUnits.id, workUnitId))
    )

  const settleUnit = (workUnitId: string) =>
    withDb(db =>
      db
        .update(workUnits)
        .set({ status: 'completed', leaseId: null, leaseOwnerId: null, leaseExpiresAt: null })
        .where(eq(workUnits.id, workUnitId))
    )

  const seedLearnedSize = (
    work: { readonly kind: 'agent' | 'setup' | 'check' | 'after_merge'; readonly check?: string },
    peakMemoryMib: number,
    cores = 1
  ) =>
    withDb(db => {
      const now = toDate(wallClockMillis())

      const rows: ReportedSize[] = [1, 2, 3].map(n => ({
        id: `size-${createId()}`,
        environment: `learned-env-${n}-${createId()}`,
        repoBindingId,
        work: work.kind === 'check' ? { kind: 'check', check: work.check ?? 'test' } : { kind: work.kind },
        peakMemoryMib,
        cpuMillis: cores * 60_000,
        durationMillis: 60_000,
        partial: false,
        endedAt: now.toISOString()
      }))

      return recordSizes(db, { runnerId, workspaceIds: [workspaceId], sizes: rows })
    })

  it.effect(
    'AC 1: records a check waiting for a slot as one auto would have started, with both times once it starts',
    () =>
      Effect.gen(function* () {
        yield* run(seedRepoAndTeam)
        yield* run(cleanRoomState)
        yield* run(seedLearnedSize({ kind: 'agent' }, 2048, 1))
        yield* run(seedLearnedSize({ kind: 'setup' }, 1024, 1))
        yield* run(seedLearnedSize({ kind: 'check', check: 'test' }, 2048, 1))

        const runningStep = yield* run(createAgentStep())
        const check = yield* run(createVerification({ runId: runningStep.runId, checks: ['test'] }))
        const t1 = toDate(wallClockMillis())
        const t2 = toDate(t1.getTime() + 15_000)

        yield* run(leaseUnit(runningStep.workUnitId, t1))

        const claimant = makeClaimant({ memoryGib: 24, cpuCores: 8 })
        // At t1, check waits for a slot while runningStep occupies the Runner; roomPlan starts it!
        yield* run(withDb(db => recordRoomPlan(db, claimant, { now: t1 })))
        // At t2, runningStep finishes and the set numbers start the check.
        yield* run(settleUnit(runningStep.workUnitId))
        const snap2 = yield* run(withDb(db => recordRoomPlan(db, claimant, { now: t2 })))
        yield* run(
          withDb(db => recordRoomClaimStarted(db, { runnerId, snapshot: snap2, workUnitId: check.workUnitId, now: t2 }))
        )

        const room = yield* run(withDb(db => runnerRoomOf(db, { runnerId, workspaceIds: [workspaceId], now: t2 })))
        const item = room.items.find(entry => entry.workUnitId === check.workUnitId)

        expect(room.note).toBe(runnerRoomNote)
        expect(item?.autoStartedAt).toBe(t1.toISOString())
        expect(item?.startedAt).toBe(t2.toISOString())
        expect(item?.differenceMillis).toBe(-15_000)
        expect(item?.heldReason).toBeUndefined()
        expect(room.earlierOrLaterMedianMillis).toBe(-15_000)
        expect(room.earlierOrLaterTotalMillis).toBe(-15_000)
      })
  )

  it.effect('AC 2: records an agent Step started by set numbers as held by auto for memory', () =>
    Effect.gen(function* () {
      yield* run(seedRepoAndTeam)
      yield* run(cleanRoomState)
      yield* run(seedLearnedSize({ kind: 'agent' }, 8192, 1))
      yield* run(seedLearnedSize({ kind: 'setup' }, 4096, 1))
      yield* run(seedLearnedSize({ kind: 'check', check: 'test' }, 4096, 1))

      const step1 = yield* run(createAgentStep())
      const step2 = yield* run(createAgentStep())
      const t1 = toDate(wallClockMillis())

      yield* run(leaseUnit(step1.workUnitId, t1))

      // Runner only has 12 GiB: step1 (8 GiB) + step2 (8 GiB) > 12 GiB -> auto holds step2 for memory!
      const claimant = makeClaimant({ memoryGib: 12, cpuCores: 8 })
      const snapshot = yield* run(withDb(db => recordRoomPlan(db, claimant, { now: t1 })))
      // Set numbers start step2 anyway.
      yield* run(
        withDb(db => recordRoomClaimStarted(db, { runnerId, snapshot, workUnitId: step2.workUnitId, now: t1 }))
      )

      const room = yield* run(withDb(db => runnerRoomOf(db, { runnerId, workspaceIds: [workspaceId], now: t1 })))
      const item = room.items.find(entry => entry.workUnitId === step2.workUnitId)

      expect(item?.startedAt).toBe(t1.toISOString())
      expect(item?.autoStartedAt).toBeUndefined()
      expect(item?.heldReason).toBe('memory')
      expect(item?.waitedFor).toBe('memory')
      expect(room.heldCount).toBe(1)
    })
  )

  it.effect('AC 3: produces identical claim answers with and without room comparison, and when the plan fails', () =>
    Effect.gen(function* () {
      yield* run(seedRepoAndTeam)
      yield* run(cleanRoomState)

      const step = yield* run(createAgentStep())
      const claimant = makeClaimant({ memoryGib: 12, cpuCores: 8 })
      const now = toDate(wallClockMillis())

      const runClaim = (mode: 'disabled' | 'enabled' | 'throwing') =>
        Effect.gen(function* () {
          const snapshot =
            mode === 'disabled'
              ? undefined
              : yield* withDb(db =>
                  recordRoomPlan(db, claimant, {
                    now,
                    ...(mode === 'throwing'
                      ? {
                          plan: () => {
                            class RoomPlanFailed extends Data.TaggedError('RoomPlanFailed') {}

                            throw new RoomPlanFailed()
                          }
                        }
                      : undefined)
                  })
                ).pipe(Effect.catchCause(() => Effect.undefined))

          const result = yield* withStore(store =>
            claimInOrder(
              pass =>
                store.claimOrder({
                  runnerId,
                  runnerReplicaId: replicaA,
                  workspaceId,
                  teamIds: [teamId],
                  everyTeam: true,
                  wholeWorkspace: true,
                  pool: 'io',
                  idempotencyKey: `claim-${mode}-${createId()}`,
                  harnesses: ['claude'],
                  sandboxBackends: ['vm'],
                  measures: true,
                  appliesChanges: true,
                  pushesFinishedWork: true,
                  readsProfiles: true,
                  inEnvironments: ['agents', 'checks'],
                  now,
                  ...pass
                }),
              (kind, pass) =>
                kind === 'agent_step'
                  ? store.claimAgentStep({
                      runnerId,
                      runnerReplicaId: replicaA,
                      workspaceId,
                      teamIds: [teamId],
                      everyTeam: true,
                      wholeWorkspace: true,
                      pool: 'io',
                      capacitySlot: 'slot-1',
                      idempotencyKey: `claim-${mode}-${createId()}`,
                      leaseDurationSeconds: 60,
                      harnesses: ['claude'],
                      sandboxBackends: ['vm'],
                      appliesChanges: true,
                      pushesFinishedWork: true,
                      readsProfiles: true,
                      inEnvironments: ['agents', 'checks'],
                      now,
                      ...pass
                    })
                  : Effect.undefined
            )
          )

          const startedWorkUnitId = result.work?.unit.id

          if (startedWorkUnitId !== undefined && snapshot !== undefined)
            yield* withDb(db =>
              recordRoomClaimStarted(db, { runnerId, snapshot, workUnitId: startedWorkUnitId, now })
            ).pipe(Effect.ignoreCause)

          // Reset lease so the next mode sees the exact same queue state.
          yield* withDb(db =>
            db
              .update(workUnits)
              .set({
                leaseId: null,
                leaseOwnerId: null,
                leaseRunnerReplicaId: null,
                leaseExpiresAt: null,
                claimIdempotencyKey: null
              })
              .where(eq(workUnits.id, step.workUnitId))
          )

          return { kinds: result.kinds, workUnitId: result.work?.unit.id, heldBack: result.heldBack }
        })

      const disabled = yield* run(runClaim('disabled'))
      const enabled = yield* run(runClaim('enabled'))
      const throwing = yield* run(runClaim('throwing'))

      expect(enabled).toEqual(disabled)
      expect(throwing).toEqual(disabled)
      expect(disabled.workUnitId).toBe(step.workUnitId)
    })
  )

  it.effect(
    'AC 4: counts an Environment that used more than was reserved, and leaves non-vm work out of real sum',
    () =>
      Effect.gen(function* () {
        yield* run(seedRepoAndTeam)
        yield* run(cleanRoomState)
        yield* run(seedLearnedSize({ kind: 'setup' }, 4096, 1))
        yield* run(seedLearnedSize({ kind: 'check', check: 'test' }, 4096, 1))

        const step = yield* run(createAgentStep())
        const verification = yield* run(createVerification({ runId: step.runId, checks: ['test'] }))
        const t1 = toDate(wallClockMillis())
        const t2 = toDate(t1.getTime() + 10_000)

        yield* run(leaseUnit(verification.workUnitId, t1))
        const claimant = makeClaimant({ memoryGib: 24, cpuCores: 8 })
        yield* run(withDb(db => recordRoomPlan(db, claimant, { now: t1 })))

        // Two size rows for the SAME Environment: setup (2048 MiB) and test (5120 MiB > 4096 reserved!).
        const envSizes: ReportedSize[] = [
          {
            id: `sz-setup-${createId()}`,
            environment: 'env-over-1',
            repoBindingId,
            workUnitId: verification.workUnitId,
            work: { kind: 'setup' },
            peakMemoryMib: 2048,
            cpuMillis: 1000,
            durationMillis: 5000,
            partial: false,
            endedAt: t2.toISOString()
          },
          {
            id: `sz-test-${createId()}`,
            environment: 'env-over-1',
            repoBindingId,
            workUnitId: verification.workUnitId,
            work: { kind: 'check', check: 'test' },
            peakMemoryMib: 5120,
            cpuMillis: 2000,
            durationMillis: 5000,
            partial: false,
            endedAt: t2.toISOString()
          }
        ]

        yield* run(withDb(db => syncRoomEnvironmentSizes(db, { runnerId, sizes: envSizes, now: t2 })))

        const room = yield* run(withDb(db => runnerRoomOf(db, { runnerId, workspaceIds: [workspaceId], now: t2 })))
        expect(room.usedMoreThanReserved).toBe(1)
        expect(room.highestExpected.memoryMib).toBe(4096)
        expect(room.highestReal.memoryMib).toBe(5120)

        // Pure sweep-line check: non-vm work counts in expected sum at default size, NOT in real sum.
        const defaultAgentMib = defaultSizeOf({ kind: 'agent' }).memoryMib

        const mixed = computeRoomMemorySums(
          [
            {
              envKey: 'vm-1',
              workUnitId: 'w1',
              backend: 'vm',
              expectedMemoryMib: 4096,
              peakMemoryMib: 3000,
              mayUseMemoryMib: 16384,
              startedAt: t1,
              endedAt: t2
            },
            {
              envKey: 'srt-1',
              workUnitId: 'w2',
              backend: 'srt',
              expectedMemoryMib: defaultAgentMib,
              peakMemoryMib: null,
              mayUseMemoryMib: 16384,
              startedAt: t1,
              endedAt: t2
            }
          ],
          t2
        )

        expect(mixed.highestExpected.memoryMib).toBe(4096 + defaultAgentMib)
        expect(mixed.highestReal.memoryMib).toBe(3000)
        expect(mixed.otherBackendCount).toBe(1)
      })
  )

  it.effect(
    'AC 6: subscription at 95% with API key records owner Step waiting for model_usage and teammate Step starting',
    () =>
      Effect.gen(function* () {
        yield* run(seedRepoAndTeam)
        yield* run(cleanRoomState)

        const now = toDate(wallClockMillis())
        const futureReset = toIso(now.getTime() + 3_600_000)

        yield* run(
          withDb(db =>
            Effect.gen(function* () {
              yield* db.insert(runnerLogins).values({ runnerId, harness: 'claude', kind: 'normal', acceptedAt: now })
              yield* db.insert(runnerHarnessUsage).values({
                runnerId,
                workspaceId,
                harness: 'claude',
                model: '',
                wayIn: 'subscription',
                windowsJson: [{ usedPercent: 95, windowMinutes: 300, resetsAt: futureReset }],
                readAt: now,
                createdAt: now,
                updatedAt: now
              })
            })
          )
        )

        const ownerStep = yield* run(createAgentStep({ requestedByUserId: ownerUserId, harness: 'claude' }))
        const teammateStep = yield* run(createAgentStep({ requestedByUserId: teammateUserId, harness: 'claude' }))

        const claimant = makeClaimant({
          memoryGib: 32,
          cpuCores: 8,
          personalOwnerUserId: ownerUserId,
          recordedLogins: ['claude'],
          waysInClaude: ['subscription', 'api_key']
        })

        yield* run(withDb(db => recordRoomPlan(db, claimant, { now })))

        const room = yield* run(withDb(db => runnerRoomOf(db, { runnerId, workspaceIds: [workspaceId], now })))
        const ownerItem = room.items.find(entry => entry.workUnitId === ownerStep.workUnitId)
        const teammateItem = room.items.find(entry => entry.workUnitId === teammateStep.workUnitId)

        expect(ownerItem?.waitedFor).toBe('model_usage')
        expect(ownerItem?.autoStartedAt).toBeUndefined()
        expect(teammateItem?.autoStartedAt).toBe(now.toISOString())
        expect(teammateItem?.waitedFor).toBeUndefined()
      })
  )

  it.effect('AC 7: records after-merge that waited and ran with both times and its memory in both highest sums', () =>
    Effect.gen(function* () {
      yield* run(seedRepoAndTeam)
      yield* run(cleanRoomState)
      yield* run(seedLearnedSize({ kind: 'agent' }, 8192, 1))
      yield* run(seedLearnedSize({ kind: 'setup' }, 4096, 1))
      yield* run(seedLearnedSize({ kind: 'check', check: 'test' }, 4096, 1))
      yield* run(seedLearnedSize({ kind: 'after_merge' }, 6144, 1))

      const step = yield* run(createAgentStep())
      const t0 = toDate(wallClockMillis() - 60_000)
      const t1 = toDate(t0.getTime() + 1_000)
      const t2 = toDate(t0.getTime() + 10_000)
      const t3 = toDate(t0.getTime() + 12_000)
      const t4 = toDate(t0.getTime() + 25_000)

      yield* run(leaseUnit(step.workUnitId, t0))
      const claimant = makeClaimant({ memoryGib: 12, cpuCores: 8 })
      const unclaimedId = `am-${createId()}`

      // t1: after-merge is wanted while step (8 GiB) occupies 12 GiB Runner -> waits for memory!
      yield* run(
        withDb(db =>
          Effect.gen(function* () {
            yield* recordUnclaimedEnvironment(db, {
              runnerId,
              workspaceIds: [workspaceId],
              reported: {
                id: unclaimedId,
                kind: 'after_merge',
                repoBindingId,
                workUnitId: step.workUnitId,
                state: 'wanted',
                at: t1.toISOString()
              }
            })
            yield* recordRoomUnclaimedTransition(db, claimant, { id: unclaimedId, state: 'wanted', at: t1, now: t1 })
          })
        )
      )

      // t2: step finishes -> auto would start after-merge now!
      yield* run(settleUnit(step.workUnitId))
      yield* run(withDb(db => recordRoomPlan(db, claimant, { now: t2 })))

      // t3: after-merge starts in env-am-1.
      yield* run(
        withDb(db =>
          Effect.gen(function* () {
            yield* recordUnclaimedEnvironment(db, {
              runnerId,
              workspaceIds: [workspaceId],
              reported: {
                id: unclaimedId,
                kind: 'after_merge',
                repoBindingId,
                workUnitId: step.workUnitId,
                state: 'started',
                environment: 'env-am-1',
                at: t3.toISOString()
              }
            })
            yield* recordRoomUnclaimedTransition(db, claimant, {
              id: unclaimedId,
              state: 'started',
              at: t3,
              environment: 'env-am-1',
              now: t3
            })
          })
        )
      )

      // t4: after-merge reports peak memory (9000 MiB, higher than step's!) and ends.
      const amSize: ReportedSize = {
        id: `sz-am-${createId()}`,
        environment: 'env-am-1',
        repoBindingId,
        workUnitId: step.workUnitId,
        work: { kind: 'after_merge' },
        peakMemoryMib: 9000,
        cpuMillis: 2000,
        durationMillis: 13_000,
        partial: false,
        endedAt: t4.toISOString()
      }

      yield* run(
        withDb(db =>
          Effect.gen(function* () {
            yield* recordSizes(db, { runnerId, workspaceIds: [workspaceId], sizes: [amSize] })
            yield* syncRoomEnvironmentSizes(db, { runnerId, sizes: [amSize], now: t4 })
            yield* recordUnclaimedEnvironment(db, {
              runnerId,
              workspaceIds: [workspaceId],
              reported: {
                id: unclaimedId,
                kind: 'after_merge',
                repoBindingId,
                workUnitId: step.workUnitId,
                state: 'ended',
                at: t4.toISOString()
              }
            })
            yield* recordRoomUnclaimedTransition(db, claimant, { id: unclaimedId, state: 'ended', at: t4, now: t4 })
          })
        )
      )

      const room = yield* run(withDb(db => runnerRoomOf(db, { runnerId, workspaceIds: [workspaceId], now: t4 })))
      const item = room.items.find(entry => entry.id === unclaimedId)

      expect(item?.kind).toBe('after_merge')
      expect(item?.waitedFor).toBe('memory')
      expect(item?.autoStartedAt).toBe(t2.toISOString())
      expect(item?.startedAt).toBe(t3.toISOString())
      expect(item?.differenceMillis).toBe(t2.getTime() - t3.getTime())
      expect(room.highestExpected.memoryMib).toBeGreaterThanOrEqual(6144)
      expect(room.highestReal.memoryMib).toBe(9000)
    })
  )

  it.effect('counts hidden work without naming it and prunes records older than 30 days', () =>
    Effect.gen(function* () {
      yield* run(seedRepoAndTeam)
      yield* run(cleanRoomState)

      const secretStep = yield* run(createAgentStep({ team: privateTeamId }))
      const now = toDate(wallClockMillis())
      const claimant = makeClaimant({ memoryGib: 24, cpuCores: 8, teamIds: [teamId, privateTeamId], everyTeam: true })

      yield* run(withDb(db => recordRoomPlan(db, claimant, { now })))

      const outsiderView = yield* run(
        withDb(db => runnerRoomOf(db, { runnerId, workspaceIds: [workspaceId], now })).pipe(
          Effect.provideService(TeamReader, { person: outsiderUserId })
        )
      )

      expect(outsiderView.hidden).toBe(1)
      expect(outsiderView.items).toEqual([])
      expect(encodeJsonStringSync(outsiderView)).not.toContain(secretStep.workUnitId)

      // Retention: move entry + environment + peak to 31 days ago and prune.
      const oldAt = toDate(now.getTime() - 31 * 86_400_000)
      yield* run(
        withDb(db =>
          Effect.all([
            db.update(runnerRoomEntries).set({ lastSeenAt: oldAt }).where(eq(runnerRoomEntries.runnerId, runnerId)),
            db
              .update(runnerRoomEnvironments)
              .set({ startedAt: oldAt, endedAt: oldAt })
              .where(eq(runnerRoomEnvironments.runnerId, runnerId)),
            db.update(runnerRoomPeaks).set({ updatedAt: oldAt }).where(eq(runnerRoomPeaks.runnerId, runnerId))
          ])
        )
      )

      const pruned = yield* run(pruneRunnerRoom())
      expect(pruned.entries).toBe(1)
      expect(pruned.peaks).toBe(1)
    })
  )
})
