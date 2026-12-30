import { expect, it } from '@effect/vitest'
import type { BuildDigests, BuildPlatform, PlatformDigests, TagBuild } from '@kitman/core'
import { releaseBuildDigests, releases, runVerifications, workUnits } from '@kitman/db'
import { and, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import { contract, withDb } from './program-run.store.test-support'
import { createReleaseBuildsHarness } from './release-builds.test-support'

const digest = (letter: string) => `sha256:${letter.repeat(64)}`

const pushed = {
  commanded: { status: 'exited', exitCode: 0, lastLine: 'pushed', outputTail: 'pushed', durationMs: 40 }
} as const

contract('The images built of a Release', () => {
  const harness = createReleaseBuildsHarness('release-builds')

  const { begin, claimed, complete, failure, released, repoBindingId, run, settled, start, startBuild, startReading } =
    harness

  /** Builds `tag` for `platform` in a Run of its own, whose images come out as `digests`. */
  const built = (tag: string, revision: string, platform: BuildPlatform, digests: BuildDigests) =>
    Effect.gen(function* () {
      const { lease, runId } = yield* begin
      yield* run(startBuild(lease, 'build', { tag, revision, platform }))
      const claim = yield* claimed(runId)

      if (claim === undefined) return yield* Effect.die('the build was not offered')
      yield* run(complete(claim, { ...pushed, buildDigests: digests }))

      expect(yield* settled(runId, 'command/build')).toEqual(Exit.succeed(pushed.commanded))

      return { runId, command: claim.verification.commandJson }
    })

  /** What `releaseBuild` answers of `tag` once its Runner read `tagBuild` there. */
  const readOf = (tag: string, tagBuild: TagBuild) =>
    Effect.gen(function* () {
      const { lease, runId } = yield* begin
      yield* run(startReading(lease, 'read', tag))
      const claim = yield* claimed(runId)

      if (claim === undefined) return yield* Effect.die('the read was not offered')
      expect(claim.verification.releaseBuildJson).toEqual({ tag })
      yield* run(complete(claim, { tagBuild }))

      return yield* settled(runId, 'release_build/read')
    })

  it.live('are kept apart for two tags on one commit, each with a build of its own', () =>
    Effect.gen(function* () {
      const commit = '1'.repeat(40)
      yield* released('v1.0.0-rc.1', commit)
      yield* released('v1.0.0', commit)

      const candidate = yield* built('v1.0.0-rc.1', commit, 'linux/arm64', { api: digest('a') })
      const full = yield* built('v1.0.0', commit, 'linux/arm64', { api: digest('b') })

      expect(candidate.command).toMatchObject({ tag: 'v1.0.0-rc.1', platform: 'linux/arm64' })
      expect(full.command).toMatchObject({ tag: 'v1.0.0', platform: 'linux/arm64' })

      const tagBuild: TagBuild = { platforms: ['linux/arm64'], tagCommit: commit }

      expect(yield* readOf('v1.0.0-rc.1', tagBuild)).toEqual(
        Exit.succeed({ ...tagBuild, release: { commit }, digests: { 'linux/arm64': { api: digest('a') } } })
      )
      expect(yield* readOf('v1.0.0', tagBuild)).toEqual(
        Exit.succeed({ ...tagBuild, release: { commit }, digests: { 'linux/arm64': { api: digest('b') } } })
      )
    })
  )

  it.live('stay as the first build for a platform pushed them, with the Run that built them', () =>
    Effect.gen(function* () {
      const commit = '2'.repeat(40)
      yield* released('v2.0.0', commit)

      const first = yield* built('v2.0.0', commit, 'linux/arm64', { api: digest('a'), web: digest('b') })
      yield* built('v2.0.0', commit, 'linux/arm64', { api: digest('c') })
      const other = yield* built('v2.0.0', commit, 'linux/amd64', { api: digest('d') })

      expect(yield* readOf('v2.0.0', { platforms: [], tagCommit: commit })).toEqual(
        Exit.succeed({
          platforms: [],
          tagCommit: commit,
          release: { commit },
          digests: {
            'linux/amd64': { api: digest('d') },
            'linux/arm64': { api: digest('a'), web: digest('b') }
          }
        })
      )

      const kept = yield* run(
        withDb(db =>
          db
            .select({ platform: releaseBuildDigests.platform, runId: releaseBuildDigests.runId })
            .from(releaseBuildDigests)
            .innerJoin(releases, eq(releases.id, releaseBuildDigests.releaseId))
            .where(and(eq(releases.repoBindingId, repoBindingId), eq(releases.tag, 'v2.0.0')))
            .orderBy(releaseBuildDigests.platform)
        )
      )

      expect(kept).toEqual([
        { platform: 'linux/amd64', runId: other.runId },
        { platform: 'linux/arm64', runId: first.runId }
      ])
    })
  )

  it.live('are kept of no build that failed, and a build that passed without them is not taken', () =>
    Effect.gen(function* () {
      const commit = '3'.repeat(40)
      yield* released('v3.0.0', commit)
      const { lease, runId } = yield* begin
      yield* run(startBuild(lease, 'build', { tag: 'v3.0.0', revision: commit, platform: 'linux/amd64' }))
      const claim = yield* claimed(runId)

      if (claim === undefined) return yield* Effect.die('the build was not offered')
      expect(yield* failure(complete(claim, pushed))).toBe('evidence_missing')

      const failed = { ...pushed.commanded, exitCode: 1 }
      yield* run(complete(claim, { commanded: failed }))

      expect(yield* settled(runId, 'command/build')).toEqual(Exit.succeed(failed))
      expect(yield* readOf('v3.0.0', { platforms: ['linux/amd64'], tagCommit: commit })).toEqual(
        Exit.succeed({ platforms: ['linux/amd64'], tagCommit: commit, release: { commit }, digests: {} })
      )
    })
  )

  it.live('are not built for a tag without a Release, nor at another revision than its Release has', () =>
    Effect.gen(function* () {
      const commit = '4'.repeat(40)
      yield* released('v4.0.0', commit)
      yield* released('v4.0.1')
      const { lease, runId } = yield* begin

      const refusal = (tag: string, revision: string) =>
        run(Effect.flip(startBuild(lease, 'build', { tag, revision, platform: 'linux/arm64' })))

      expect(yield* refusal('v4.1.0', commit)).toMatchObject({
        code: 'step_refused',
        message: 'Kitman has no Release of v4.1.0 in this repository, so nothing builds its images'
      })
      expect(yield* refusal('v4.0.0', '5'.repeat(40))).toMatchObject({
        code: 'step_refused',
        message: `v4.0.0 was released at ${commit}, not at ${'5'.repeat(40)}, so its images are not built there`
      })
      expect(yield* refusal('v4.0.1', commit)).toMatchObject({
        code: 'step_refused',
        message: 'Kitman does not know yet which commit v4.0.1 was released at, so nothing builds its images'
      })
      expect(
        yield* failure(
          start(lease, {
            step: 'build',
            deferredName: 'command/build',
            revision: commit,
            command: { run: 'build', platform: 'linux/arm64' }
          })
        )
      ).toBe('step_refused')
      expect(
        yield* run(
          withDb(db =>
            db.select({ id: runVerifications.id }).from(runVerifications).where(eq(runVerifications.runId, runId))
          )
        )
      ).toEqual([])
    })
  )

  it.live('are read with what the tag builds, and with no Release for a tag Kitman did not release', () =>
    Effect.gen(function* () {
      const commit = '6'.repeat(40)
      yield* released('v6.0.0', commit)
      yield* released('v6.0.1')
      yield* built('v6.0.0', commit, 'linux/amd64', { api: digest('a') })

      const platforms: readonly BuildPlatform[] = ['linux/amd64', 'linux/arm64']

      expect(yield* readOf('v6.0.0', { platforms, tagCommit: commit })).toEqual(
        Exit.succeed({
          platforms,
          tagCommit: commit,
          release: { commit },
          digests: { 'linux/amd64': { api: digest('a') } }
        })
      )
      // The forge has not said which commit it is at.
      expect(yield* readOf('v6.0.1', { platforms: [], tagCommit: commit })).toEqual(
        Exit.succeed({ platforms: [], tagCommit: commit, release: {}, digests: {} })
      )
      expect(yield* readOf('v6.1.0', { platforms, tagCommit: commit })).toEqual(
        Exit.succeed({ platforms, tagCommit: commit, digests: {} })
      )
    })
  )

  it.live('are read though the config at the tag does not evaluate, with why it does not', () =>
    Effect.gen(function* () {
      const commit = '7'.repeat(40)
      yield* released('v7.0.0', commit)
      yield* built('v7.0.0', commit, 'linux/arm64', { api: digest('a') })
      const tagBuild: TagBuild = { platforms: [], configError: 'defineRepo is not a function', tagCommit: commit }

      expect(yield* readOf('v7.0.0', tagBuild)).toEqual(
        Exit.succeed({ ...tagBuild, release: { commit }, digests: { 'linux/arm64': { api: digest('a') } } })
      )
    })
  )

  it.live('are read by no Runner from before release builds, nor settled without what the tag builds', () =>
    Effect.gen(function* () {
      const { lease, runId } = yield* begin
      yield* run(startReading(lease, 'read', 'v8.0.0'))

      expect(yield* claimed(runId, { old: true })).toBeUndefined()
      const claim = yield* claimed(runId)

      if (claim === undefined) return yield* Effect.die('the read was not offered')
      expect(claim.unit.resourceClass).toBe('io')
      expect(yield* failure(complete(claim, {}))).toBe('evidence_missing')
      yield* run(complete(claim, { tagBuild: { platforms: [], tagCommit: '8'.repeat(40) } }))

      const [unit] = yield* run(
        withDb(db =>
          db.select({ status: workUnits.status }).from(workUnits).where(eq(workUnits.id, claim.verification.id))
        )
      )

      expect(unit?.status).toBe('completed')
    })
  )

  it.live('refuses deploy digests that do not match what Kitman keeps on the Release', () =>
    Effect.gen(function* () {
      const commit = '9'.repeat(40)
      yield* released('v9.0.0', commit)
      yield* built('v9.0.0', commit, 'linux/amd64', { api: digest('a') })

      const { lease } = yield* begin

      const deploy = (step: string, args: readonly string[], digests: PlatformDigests) =>
        start(lease, {
          step,
          deferredName: `command/${step}`,
          revision: commit,
          command: { run: 'deploy', args, digests }
        })

      expect(yield* run(deploy('match', ['v9.0.0'], { 'linux/amd64': { api: digest('a') } }))).toBeDefined()
      expect(yield* failure(deploy('mismatch', ['v9.0.0'], { 'linux/amd64': { api: digest('b') } }))).toBe(
        'step_refused'
      )
      expect(yield* failure(deploy('missing-platform', ['v9.0.0'], { 'linux/arm64': { api: digest('a') } }))).toBe(
        'step_refused'
      )
      expect(yield* failure(deploy('unreleased', ['v9.9.9'], { 'linux/amd64': { api: digest('a') } }))).toBe(
        'step_refused'
      )
    })
  )
})
