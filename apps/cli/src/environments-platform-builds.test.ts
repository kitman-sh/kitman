import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import { createReleaseBuildsHarness } from '@kitman/application/release-builds-harness'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import { buildsPushing } from './builds-pushing.test-support'
import { realEngineTests } from './environments.test-support'

realEngineTests(it => {
  const kitman = createReleaseBuildsHarness('platform-builds')

  it.effect(
    "builds a tag for the platform of a Runner that found its Docker to build, and its Release keeps the pushed image's digest",
    () =>
      Effect.gen(function* () {
        const { building, probe, registry } = yield* buildsPushing
        const found = yield* probe

        if ('unavailable' in found) return yield* Effect.die(found.unavailable)
        expect(found.architecture).toBe(process.arch === 'arm64' ? 'arm64' : 'amd64')

        const platform = `linux/${found.architecture}` as const
        const image = `${registry.at}/acme/app`

        const { commit, run } = yield* building(
          [
            'set -e',
            // Docker's own builder does not push by digest.
            'docker buildx create --name digests --driver docker-container --use',
            'docker buildx build --platform "$KITMAN_BUILD_PLATFORM" --metadata-file built.json \\',
            `  --output type=image,name=${image},push-by-digest=true,name-canonical=true,push=true .`,
            `digest=$(sed -n 's/.*"containerimage.digest": "\\([^"]*\\)".*/\\1/p' built.json)`,
            `printf '{"app":"%s"}' "$digest" >"$KITMAN_BUILD_DIGESTS"`,
            `docker buildx imagetools inspect --format 'for {{.Image.OS}}/{{.Image.Architecture}}' "${image}@$digest"`
          ].join('\n'),
          { movedOn: true }
        )

        const tag = 'v1.4.0'
        yield* kitman.released(tag, commit)
        const { lease, runId } = yield* kitman.begin
        yield* kitman.run(kitman.startBuild(lease, 'build', { tag, revision: commit, platform }))
        const claim = yield* kitman.claimed(runId)

        if (claim === undefined || claim.verification.commandJson === null)
          return yield* Effect.die('the build was not offered')

        const { evidence, failureSummary } = yield* run(claim.verification.commandJson)

        if (evidence === undefined) return yield* Effect.die(failureSummary)
        const digest = evidence.buildDigests?.['app'] ?? 'no digest'

        expect(evidence.commanded).toMatchObject({
          status: 'exited',
          exitCode: 0,
          lastLine: `for ${platform}`,
          images: expect.arrayContaining([{ host: registry.at, repository: 'acme/app', digest }])
        })
        expect(registry.digest(`acme/app@${digest}`)).toBe(digest)

        yield* kitman.run(kitman.complete(claim, evidence))
        // The build may have outlasted the lease its own Run's program held.
        const reader = yield* kitman.begin
        yield* kitman.run(kitman.startReading(reader.lease, 'read', tag))
        const read = yield* kitman.claimed(reader.runId)

        if (read === undefined) return yield* Effect.die('the read was not offered')
        const tagBuild = { platforms: [platform], tagCommit: commit }
        yield* kitman.run(kitman.complete(read, { tagBuild }))

        expect(yield* kitman.settled(reader.runId, 'release_build/read')).toEqual(
          Exit.succeed({ ...tagBuild, release: { commit }, digests: { [platform]: { app: digest } } })
        )
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 600_000 }
  )
})
