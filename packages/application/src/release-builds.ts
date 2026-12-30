import type { BuildDigests, BuildPlatform, CommandSpec, PlatformDigests, ReleaseBuild, TagBuild } from '@kitman/core'
import { releaseBuildDigests, type runVerifications } from '@kitman/db'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { Transaction } from './program-journal'
import { releaseOf } from './released-deploys'

type Verification = Pick<typeof runVerifications.$inferSelect, 'repoBindingId' | 'runId'>

/** Why a `build` for one platform at `revision` is refused, if it is: its digests are kept on its tag's Release alone. */
export const releaseBuildRefusal = (
  tx: Transaction,
  { repoBindingId, tag, revision }: { readonly repoBindingId: string; readonly tag: string; readonly revision: string }
) =>
  Effect.map(releaseOf(tx, repoBindingId, tag), release => {
    if (release === undefined) return `Kitman has no Release of ${tag} in this repository, so nothing builds its images`

    if (release.revision === null)
      return `Kitman does not know yet which commit ${tag} was released at, so nothing builds its images`

    return release.revision.toLowerCase() === revision.toLowerCase()
      ? undefined
      : `${tag} was released at ${release.revision}, not at ${revision}, so its images are not built there`
  })

/** The tag and platform whose digests a command's build leaves, if it is one for a platform. */
export const taggedBuildOf = (
  command: Pick<CommandSpec, 'platform' | 'tag'>
): { readonly platform: BuildPlatform; readonly tag: string } | undefined =>
  command.platform === undefined || command.tag === undefined
    ? undefined
    : { platform: command.platform, tag: command.tag }

/** Keeps a build's digests on its tag's Release, unless the platform has some already. */
export const keepBuildDigests = (
  tx: Transaction,
  { repoBindingId, runId }: Verification,
  {
    platform,
    tag,
    digests
  }: { readonly platform: BuildPlatform; readonly tag: string; readonly digests: BuildDigests },
  now: Date
) =>
  Effect.gen(function* () {
    const release = yield* releaseOf(tx, repoBindingId, tag)

    if (release === undefined) return

    yield* tx
      .insert(releaseBuildDigests)
      .values({ releaseId: release.id, platform, digestsJson: digests, runId, createdAt: now })
      .onConflictDoNothing()
  })

const sameDigests = (left: BuildDigests, right: BuildDigests) => {
  const keys = Object.keys(left)

  return keys.length === Object.keys(right).length && keys.every(image => right[image] === left[image])
}

/** The digests kept on a Release, by platform. */
const releaseDigestsOf = (tx: Transaction, releaseId: string) =>
  Effect.map(
    tx
      .select({ platform: releaseBuildDigests.platform, digests: releaseBuildDigests.digestsJson })
      .from(releaseBuildDigests)
      .where(eq(releaseBuildDigests.releaseId, releaseId)),
    (kept): PlatformDigests => Object.fromEntries(kept.map(({ platform, digests }) => [platform, digests]))
  )

/** Why the digests passed to a `deploy` command are refused, if they do not match what Kitman keeps on its tag's Release. */
export const releaseDigestsRefusal = (
  tx: Transaction,
  {
    repoBindingId,
    tag,
    digests
  }: { readonly repoBindingId: string; readonly tag: string | undefined; readonly digests: PlatformDigests }
) => {
  const platforms = Object.entries(digests).flatMap(([platform, given]) =>
    given === undefined ? [] : [[platform, given] as const]
  )

  if (platforms.length === 0) return Effect.undefined

  if (tag === undefined || tag === '')
    return Effect.succeed('A `deploy` with `digests` needs the release tag it deploys as its first argument')

  return Effect.gen(function* () {
    const release = yield* releaseOf(tx, repoBindingId, tag)

    if (release === undefined)
      return `Kitman has no Release of ${tag} in this repository, so no digests can be given for it`

    const kept = yield* releaseDigestsOf(tx, release.id)

    const mismatched = platforms.find(([platform, given]) => {
      const stored = Object.entries(kept).find(([keptPlatform]) => keptPlatform === platform)?.[1]

      return stored === undefined || !sameDigests(given, stored)
    })

    return mismatched === undefined
      ? undefined
      : `The digests given for ${mismatched[0]} do not match what Kitman keeps on ${tag}'s Release`
  })
}

/** What a `releaseBuild` Step answers: what its Runner read of the tag, with Kitman's Release of it and its digests. */
export const releaseBuildOf = (tx: Transaction, repoBindingId: string, tag: string, tagBuild: TagBuild) =>
  Effect.gen(function* () {
    const release = yield* releaseOf(tx, repoBindingId, tag)

    if (release === undefined) return { ...tagBuild, digests: {} } satisfies ReleaseBuild

    return {
      ...tagBuild,
      release: release.revision === null ? {} : { commit: release.revision },
      digests: yield* releaseDigestsOf(tx, release.id)
    } satisfies ReleaseBuild
  })
