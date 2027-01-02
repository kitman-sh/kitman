import { expect, it } from '@effect/vitest'
import { createId, loginNeeds, type HarnessSupply, type HarnessUsageReading, type StepNeeds } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate, toIso, wallClockMillis } from '@kitman/core/time'
import { kitVersions, runnerHarnessHolds, runnerHarnessUsage, runnerLogins, runs } from '@kitman/db'
import { and, eq, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { holdHarness } from './program-run/agent-steps'
import { liveHarnessUsage, runnerHarnessUsageLeft } from './program-run/quota-wait'
import { contract, createProgramRunHarness, withDb, withStore } from './program-run.store.test-support'

contract('Harness usage readings and way-in holds against Postgres', () => {
  const h = createProgramRunHarness('harness-usage')
  const { workspaceId, teamId, runnerId, replicaA, run, admit, claimRun, leaseOf, stepLease } = h

  const ownerUserId = `owner-${createId()}`
  const teammateUserId = `teammate-${createId()}`

  const cleanRunnerUsageAndHolds = withDb(db =>
    Effect.all([
      db.delete(runnerHarnessUsage).where(eq(runnerHarnessUsage.runnerId, runnerId)),
      db.delete(runnerHarnessHolds).where(eq(runnerHarnessHolds.runnerId, runnerId)),
      db.delete(runnerLogins).where(eq(runnerLogins.runnerId, runnerId))
    ])
  )

  const recordOwnerLogin = (harness: 'claude') =>
    withDb(db =>
      db
        .insert(runnerLogins)
        .values({ runnerId, harness, kind: 'normal', acceptedAt: toDate(wallClockMillis()) })
        .onConflictDoNothing()
    )

  const runnerSupplyWithBoth: HarnessSupply = {
    harnesses: ['claude', 'codex'],
    defaultHarness: 'claude',
    vmLogins: {
      waysIn: { claude: ['subscription', 'api_key'] },
      ownerUserId,
      recorded: ['claude']
    }
  }

  const startStep = (requestedByUserId: string, harness: 'claude' | 'codex' = 'claude') =>
    Effect.gen(function* () {
      const admitted = yield* admit()
      const agentId = `agent-${createId()}`

      yield* withDb(db =>
        Effect.gen(function* () {
          yield* db
            .update(runs)
            .set({
              triggerJson: {
                event: 'manual',
                eventId: `evt-${createId()}`,
                occurredAt: toIso(wallClockMillis()),
                metadata: { requestedByUserId }
              }
            })
            .where(eq(runs.id, admitted.id))

          const [row] = yield* db.select().from(runs).where(eq(runs.id, admitted.id))

          if (row?.kitVersionId != null)
            yield* db
              .update(kitVersions)
              .set({
                declarationsJson: sql`jsonb_set(${kitVersions.declarationsJson}, '{agents}', coalesce(${kitVersions.declarationsJson} -> 'agents', '{}'::jsonb) || jsonb_build_object(${agentId}::text, ${encodeJsonStringSync({ harness })}::jsonb))`
              })
              .where(eq(kitVersions.id, row.kitVersionId))
        })
      )

      const lease = leaseOf(yield* claimRun(admitted.id))

      const launched = yield* withStore(store =>
        store.startAgentStep(lease, {
          step: 'build',
          deferredName: 'agent_work/build',
          role: 'implementer',
          agentId,
          prompt: 'Do build',
          outputSchema: { type: 'object' }
        })
      )

      return { runId: admitted.id, stepAttemptId: launched.stepAttemptId }
    })

  it.effect(
    'records both windows from Codex and Claude Code, keeps the newest reading per way in, and drops windows past reset',
    () =>
      Effect.gen(function* () {
        yield* run(cleanRunnerUsageAndHolds)
        const nowMs = wallClockMillis()
        const pastReset = toIso(nowMs - 60_000)
        const futureReset = toIso(nowMs + 3_600_000)
        const olderRead = toIso(nowMs - 10_000)
        const newerRead = toIso(nowMs - 1_000)

        const { runId } = yield* run(startStep(ownerUserId, 'codex'))

        const claimed = yield* run(
          withStore(store =>
            store.claimAgentStep({
              runnerId,
              runnerReplicaId: replicaA,
              workspaceId,
              teamIds: [teamId],
              pool: 'io',
              capacitySlot: 'slot-1',
              idempotencyKey: `claim-${createId()}`,
              sandboxBackends: ['vm'],
              appliesChanges: true,
              pushesFinishedWork: true,
              readsProfiles: true,
              leaseDurationSeconds: 60,
              harnesses: ['codex'],
              defaultHarness: 'codex',
              vmLogins: { waysIn: { codex: ['subscription'] }, ownerUserId, recorded: ['codex'] },
              now: toDate(nowMs)
            })
          )
        )

        expect(claimed?.run.id).toBe(runId)

        if (claimed === undefined) throw new Error('expected claimed step')

        const newerReading: HarnessUsageReading = {
          readAt: newerRead,
          windows: [
            { usedPercent: 45, windowMinutes: 300, resetsAt: futureReset },
            { usedPercent: 99, windowMinutes: 10_080, resetsAt: pastReset }
          ]
        }

        const olderReading: HarnessUsageReading = {
          readAt: olderRead,
          windows: [{ usedPercent: 95, windowMinutes: 300, resetsAt: futureReset }]
        }

        yield* run(withStore(store => store.heartbeatAgentStep(stepLease(claimed), undefined, undefined, newerReading)))
        yield* run(withStore(store => store.heartbeatAgentStep(stepLease(claimed), undefined, undefined, olderReading)))

        const readings = yield* run(withDb(db => liveHarnessUsage(db, [runnerId], toDate(nowMs))))
        expect(readings).toEqual([
          {
            runnerId,
            harness: 'codex',
            model: '',
            wayIn: 'subscription',
            readAt: newerRead,
            windows: [{ usedPercent: 45, windowMinutes: 300, resetsAt: futureReset }]
          }
        ])
      })
  )

  it.effect('finds a Harness at 94.9% with usage left, at 95% without, and with usage left again after its reset', () =>
    Effect.gen(function* () {
      yield* run(cleanRunnerUsageAndHolds)
      const nowMs = wallClockMillis()
      const resetAtMs = nowMs + 3_600_000

      yield* run(
        withDb(db =>
          db.insert(runnerHarnessUsage).values({
            runnerId,
            workspaceId,
            harness: 'claude',
            model: '',
            wayIn: 'subscription',
            windowsJson: [{ usedPercent: 94.9, windowMinutes: 300, resetsAt: toIso(resetAtMs) }],
            readAt: toDate(nowMs),
            createdAt: toDate(nowMs),
            updatedAt: toDate(nowMs)
          })
        )
      )

      const justBelow = yield* run(
        withDb(db =>
          runnerHarnessUsageLeft(db, {
            runnerId,
            harness: 'claude',
            wayIn: 'subscription',
            now: toDate(nowMs + 1_000)
          })
        )
      )

      expect(justBelow).toBe(true)

      yield* run(
        withDb(db =>
          db
            .update(runnerHarnessUsage)
            .set({ windowsJson: [{ usedPercent: 95, windowMinutes: 300, resetsAt: toIso(resetAtMs) }] })
            .where(
              and(
                eq(runnerHarnessUsage.runnerId, runnerId),
                eq(runnerHarnessUsage.harness, 'claude'),
                eq(runnerHarnessUsage.wayIn, 'subscription')
              )
            )
        )
      )

      const beforeReset = yield* run(
        withDb(db =>
          runnerHarnessUsageLeft(db, {
            runnerId,
            harness: 'claude',
            wayIn: 'subscription',
            now: toDate(nowMs + 1_000)
          })
        )
      )

      const afterReset = yield* run(
        withDb(db =>
          runnerHarnessUsageLeft(db, {
            runnerId,
            harness: 'claude',
            wayIn: 'subscription',
            now: toDate(resetAtMs + 1_000)
          })
        )
      )

      expect(beforeReset).toBe(false)
      expect(afterReset).toBe(true)
    })
  )

  it.effect('widens concurrent active holds across different wayIns to NULL with the latest end time', () =>
    Effect.gen(function* () {
      yield* run(cleanRunnerUsageAndHolds)
      const now = toDate(wallClockMillis())
      const shortEnd = toDate(now.getTime() + 60_000)
      const longEnd = toDate(now.getTime() + 3_600_000)

      const launchFor = (wayIn: 'api_key' | 'subscription') => ({
        role: 'implementer',
        agentId: 'agent-1',
        prompt: 'Do build',
        outputSchema: { type: 'object' },
        harness: 'claude',
        model: '',
        wayIn
      })

      yield* run(
        withDb(db =>
          db.transaction(tx =>
            holdHarness(
              tx,
              { runnerId, launch: launchFor('api_key') },
              { reason: 'rate_limited', until: shortEnd.toISOString() },
              now
            )
          )
        )
      )

      const [first] = yield* run(
        withDb(db =>
          db
            .select()
            .from(runnerHarnessHolds)
            .where(and(eq(runnerHarnessHolds.runnerId, runnerId), eq(runnerHarnessHolds.harness, 'claude')))
        )
      )

      expect(first?.wayIn).toBe('api_key')
      expect(first?.until.toISOString()).toBe(shortEnd.toISOString())

      const widened = yield* run(
        withDb(db =>
          db.transaction(tx =>
            holdHarness(
              tx,
              { runnerId, launch: launchFor('subscription') },
              { reason: 'out_of_quota', until: longEnd.toISOString() },
              now
            )
          )
        )
      )

      expect(widened?.wayIn).toBeNull()
      expect(widened?.reason).toBe('out_of_quota')
      expect(widened?.until.toISOString()).toBe(longEnd.toISOString())
      expect(widened?.quotaResetsAt?.toISOString()).toBe(longEnd.toISOString())

      // Once the widened hold expires, a new hold narrows back to the new wayIn.
      const afterExpiry = toDate(longEnd.getTime() + 1_000)
      const nextEnd = toDate(afterExpiry.getTime() + 60_000)

      const replaced = yield* run(
        withDb(db =>
          db.transaction(tx =>
            holdHarness(
              tx,
              { runnerId, launch: launchFor('api_key') },
              { reason: 'rate_limited', until: nextEnd.toISOString() },
              afterExpiry
            )
          )
        )
      )

      expect(replaced?.wayIn).toBe('api_key')
      expect(replaced?.until.toISOString()).toBe(nextEnd.toISOString())
    })
  )

  it.effect('counts an unreported Harness as having usage left, and a held Harness as having none', () =>
    Effect.gen(function* () {
      yield* run(cleanRunnerUsageAndHolds)
      const nowMs = wallClockMillis()

      const unknownLeft = yield* run(
        withDb(db =>
          runnerHarnessUsageLeft(db, {
            runnerId,
            harness: 'pi',
            wayIn: 'api_key',
            now: toDate(nowMs)
          })
        )
      )

      expect(unknownLeft).toBe(true)

      // Legacy hold with NULL wayIn holds both ways in.
      yield* run(
        withDb(db =>
          db.insert(runnerHarnessHolds).values({
            runnerId,
            workspaceId,
            harness: 'claude',
            model: '',
            wayIn: null,
            reason: 'out_of_quota',
            until: toDate(nowMs + 3_600_000)
          })
        )
      )

      const heldSub = yield* run(
        withDb(db =>
          runnerHarnessUsageLeft(db, {
            runnerId,
            harness: 'claude',
            wayIn: 'subscription',
            now: toDate(nowMs)
          })
        )
      )

      const heldKey = yield* run(
        withDb(db =>
          runnerHarnessUsageLeft(db, {
            runnerId,
            harness: 'claude',
            wayIn: 'api_key',
            now: toDate(nowMs)
          })
        )
      )

      expect(heldSub).toBe(false)
      expect(heldKey).toBe(false)
    })
  )

  it.effect(
    'on a Runner with a subscription at 95% and an API key, finds no usage left for the owner Step and usage left for a teammate Step',
    () =>
      Effect.gen(function* () {
        yield* run(cleanRunnerUsageAndHolds)
        const nowMs = wallClockMillis()

        yield* run(
          withDb(db =>
            db.insert(runnerHarnessUsage).values({
              runnerId,
              workspaceId,
              harness: 'claude',
              model: '',
              wayIn: 'subscription',
              windowsJson: [{ usedPercent: 95, windowMinutes: 300, resetsAt: toIso(nowMs + 3_600_000) }],
              readAt: toDate(nowMs),
              createdAt: toDate(nowMs),
              updatedAt: toDate(nowMs)
            })
          )
        )

        const ownerNeeds: StepNeeds = loginNeeds({
          requestedByUserId: ownerUserId,
          secrets: [],
          finishedWork: false,
          sandbox: null,
          subscriptionsBlockedBy: null
        })

        const teammateNeeds: StepNeeds = loginNeeds({
          requestedByUserId: teammateUserId,
          secrets: [],
          finishedWork: false,
          sandbox: null,
          subscriptionsBlockedBy: null
        })

        const ownerLeft = yield* run(
          withDb(db =>
            runnerHarnessUsageLeft(db, {
              runnerId,
              harness: 'claude',
              supply: runnerSupplyWithBoth,
              needs: ownerNeeds,
              now: toDate(nowMs)
            })
          )
        )

        const teammateLeft = yield* run(
          withDb(db =>
            runnerHarnessUsageLeft(db, {
              runnerId,
              harness: 'claude',
              supply: runnerSupplyWithBoth,
              needs: teammateNeeds,
              now: toDate(nowMs)
            })
          )
        )

        expect(ownerLeft).toBe(false)
        expect(teammateLeft).toBe(true)
      })
  )

  it.effect(
    'on the same Runner, puts the subscription under a Hold and still offers a teammate Step while holding back the owner Step',
    () =>
      Effect.gen(function* () {
        yield* run(cleanRunnerUsageAndHolds)
        yield* run(recordOwnerLogin('claude'))
        const nowMs = wallClockMillis()

        yield* run(
          withDb(db =>
            db.insert(runnerHarnessHolds).values({
              runnerId,
              workspaceId,
              harness: 'claude',
              model: '',
              wayIn: 'subscription',
              reason: 'out_of_quota',
              until: toDate(nowMs + 3_600_000)
            })
          )
        )

        const ownerStep = yield* run(startStep(ownerUserId, 'claude'))
        const teammateStep = yield* run(startStep(teammateUserId, 'claude'))

        const claimInput = {
          runnerId,
          runnerReplicaId: replicaA,
          workspaceId,
          teamIds: [teamId],
          pool: 'io' as const,
          sandboxBackends: ['vm'],
          appliesChanges: true,
          pushesFinishedWork: true,
          readsProfiles: true,
          leaseDurationSeconds: 60,
          harnesses: ['claude'],
          defaultHarness: 'claude',
          vmLogins: {
            waysIn: { claude: ['subscription', 'api_key'] as const },
            ownerUserId,
            recorded: ['claude']
          },
          now: toDate(nowMs)
        }

        const { claimed, secondClaim } = yield* run(
          Effect.gen(function* () {
            const first = yield* withStore(store =>
              store.claimAgentStep({
                ...claimInput,
                capacitySlot: 'slot-1',
                idempotencyKey: `claim-${createId()}`
              })
            )

            const second = yield* withStore(store =>
              store.claimAgentStep({
                ...claimInput,
                capacitySlot: 'slot-2',
                idempotencyKey: `claim-${createId()}`
              })
            )

            return { claimed: first, secondClaim: second }
          }).pipe(
            Effect.ensuring(
              withDb(db =>
                db
                  .delete(runnerHarnessHolds)
                  .where(and(eq(runnerHarnessHolds.runnerId, runnerId), eq(runnerHarnessHolds.harness, 'claude')))
              ).pipe(Effect.orDie)
            )
          )
        )

        // The owner's Step is held back; the teammate's Step is claimed using api_key.
        expect(claimed).toBeDefined()
        expect(claimed?.attempt.id).toBe(teammateStep.stepAttemptId)
        expect(claimed?.attempt.id).not.toBe(ownerStep.stepAttemptId)
        expect(claimed?.launch.wayIn).toBe('api_key')
        expect(secondClaim).toBeUndefined()
      })
  )
})
