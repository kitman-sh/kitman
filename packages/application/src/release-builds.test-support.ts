import { type BuildPlatform, createId, decodeJournalExit, type VerificationEvidence } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { releases, repoBindings, runJournalDeferreds } from '@kitman/db'
import { beforeAll } from '@effect/vitest'
import { and, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { deployedLoop } from './deployed-loop.test-support'
import {
  type ProgramLease,
  ProgramRunStore,
  type ProgramRunStoreValue,
  type VerificationClaim
} from './program-run.store'
import { createProgramRunHarness, withDb, withStore } from './program-run.store.test-support'

/**
 * Kitman's own records of one repository, in a database of their own, with a Loop that builds a tag's images and reads
 * what is built of it. Its Runner is the test, which completes each Step with what it says the Runner found.
 */
export const createReleaseBuildsHarness = (name: string) => {
  const harness = createProgramRunHarness(name)
  const { id, leaseOf, replicaA, run, runnerId, runtime, teamId, workspaceId } = harness
  const repoBindingId = `${id}-images`
  const loop = `${id}-builder`

  const seed = Effect.gen(function* () {
    const now = toDate(wallClockMillis())

    yield* deployedLoop({
      workspaceId,
      digest: digestSha256(loop, 'hex'),
      loopSlug: loop,
      manifest: { id: loop, capabilities: ['run_command', 'verify'], checkout: 'read' },
      bundle: 'builder'
    })
    yield* withDb(db =>
      db.insert(repoBindings).values({
        id: repoBindingId,
        workspaceId,
        teamId,
        provider: 'gitlab',
        host: 'gitlab.com',
        owner: `acme-${id}`,
        name: 'images',
        defaultTargetBranch: 'main',
        createdAt: now,
        updatedAt: now
      })
    )
  })

  beforeAll(() => runtime.runPromise(seed))

  /** Records the Release of `tag` at `commit`, or one whose commit the forge has not given yet. */
  const released = (tag: string, commit?: string) =>
    run(
      withDb(db => {
        const now = toDate(wallClockMillis())

        return db.insert(releases).values({
          id: createId(),
          workspaceId,
          teamId,
          repoBindingId,
          tag,
          version: tag,
          prerelease: tag.includes('-'),
          revision: commit ?? null,
          source: 'forge',
          publishedAt: now,
          createdAt: now,
          updatedAt: now
        })
      })
    )

  /** Admits a Run of the Loop, whose lease its Steps start under. */
  const begin = run(
    Effect.gen(function* () {
      const store = yield* ProgramRunStore

      const admitted = yield* store.admit({
        workspaceId,
        teamId,
        loop,
        input: { repoBindingId },
        actor: { actorType: 'human', actorId: 'user-1' },
        requestedByUserId: 'user-1'
      })

      return { runId: admitted.id, lease: leaseOf(yield* harness.claimRun(admitted.id)) }
    })
  )

  const start = (lease: ProgramLease, launch: Parameters<ProgramRunStoreValue['startVerification']>[1]) =>
    withStore(store => store.startVerification(lease, launch))

  const startBuild = (
    lease: ProgramLease,
    step: string,
    build: { readonly platform: BuildPlatform; readonly tag: string; readonly revision: string }
  ) =>
    start(lease, {
      step,
      deferredName: `command/${step}`,
      revision: build.revision,
      command: { run: 'build', platform: build.platform, tag: build.tag }
    })

  const startReading = (lease: ProgramLease, step: string, tag: string) =>
    start(lease, { step, deferredName: `release_build/${step}`, releaseBuild: { tag } })

  /** Claims the Run's next Step as a Runner that builds for either platform, one from before release builds if `old`. */
  const claimed = (runId: string, options: { readonly old?: true } = {}) =>
    run(
      withStore(store =>
        Effect.gen(function* () {
          for (const buildArchitecture of ['amd64', 'arm64'] as const)
            for (const pool of ['compute', 'io'] as const) {
              const claim = yield* store.claimVerification({
                workspaceId,
                pool,
                teamIds: [teamId],
                runnerId,
                runnerReplicaId: replicaA,
                capacitySlot: 'slot-1',
                idempotencyKey: createId(),
                leaseDurationSeconds: 600,
                resolves: true,
                runsCommands: true,
                readsProfiles: true,
                readsReleaseBuilds: options.old !== true,
                buildArchitecture
              })

              if (claim === undefined) continue

              if (claim.verification.runId !== runId)
                return yield* Effect.die(`a Step of another Run was on offer: ${claim.verification.step}`)

              return claim
            }

          return undefined
        })
      )
    )

  const complete = (claim: VerificationClaim, evidence: Omit<VerificationEvidence, 'head'>) =>
    withStore(store =>
      store.completeVerification(
        {
          workUnitId: claim.verification.id,
          leaseOwnerId: runnerId,
          runnerReplicaId: replicaA,
          leaseId: claim.unit.leaseId ?? '',
          attempt: claim.verification.attempt,
          fencingToken: claim.unit.fencingToken ?? '',
          capacitySlot: 'slot-1'
        },
        {
          status: 'completed',
          evidence: { head: { revision: 'a'.repeat(40), tree: 'b'.repeat(40), checks: [] }, ...evidence }
        }
      )
    )

  /** What the Step's deferred `name` settled as, as the Loop reads it. */
  const settled = (runId: string, name: string) =>
    run(
      Effect.gen(function* () {
        const [deferred] = yield* withDb(db =>
          db
            .select({ exitJson: runJournalDeferreds.exitJson })
            .from(runJournalDeferreds)
            .where(and(eq(runJournalDeferreds.runId, runId), eq(runJournalDeferreds.name, name)))
        )

        return deferred === undefined ? undefined : yield* Effect.orDie(decodeJournalExit(deferred.exitJson))
      })
    )

  return { ...harness, repoBindingId, released, begin, start, startBuild, startReading, claimed, complete, settled }
}
