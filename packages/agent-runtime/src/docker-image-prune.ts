import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Predicate from 'effect/Predicate'
import { CheckPostgresImage } from './check-postgres-container'
import { runCommand } from './command'
import { EgressProxyImage } from './docker-sandbox'

/** Extracts the repository portion of a Docker image ref (`host:port/org/name:tag@sha256:...` -> `host:port/org/name`). */
export const dockerImageRepository = (ref: string): string => {
  const withoutDigest = ref.split('@')[0] ?? ref
  const lastSlash = withoutDigest.lastIndexOf('/')
  const lastColon = withoutDigest.lastIndexOf(':')

  return lastColon > lastSlash ? withoutDigest.slice(0, lastColon) : withoutDigest
}

export type LocalDockerImage = {
  readonly id: string
  readonly refs: readonly { readonly repository: string; readonly tag: string; readonly digest: string }[]
}

/** Parses `docker images --all --no-trunc --digests --format '{{.ID}}\t{{.Repository}}\t{{.Tag}}\t{{.Digest}}'`. */
export const parseDockerImages = (listing: string): readonly LocalDockerImage[] => {
  const byId = new Map<string, { repository: string; tag: string; digest: string }[]>()

  for (const line of listing.split('\n')) {
    const trimmed = line.trim()

    if (trimmed === '') continue
    const [id, repository = '<none>', tag = '<none>', digest = '<none>'] = trimmed.split('\t')

    if (!id) continue
    const refs = byId.get(id) ?? []

    refs.push({ repository, tag, digest })
    byId.set(id, refs)
  }

  return [...byId.entries()].map(([id, refs]) => ({ id, refs }))
}

const matchesRef = (
  entry: { readonly repository: string; readonly tag: string; readonly digest: string },
  wanted: string
) => {
  if (entry.repository === '<none>') return false
  const candidates = new Set<string>()

  if (entry.tag !== '<none>') candidates.add(`${entry.repository}:${entry.tag}`)

  if (entry.digest !== '<none>') candidates.add(`${entry.repository}@${entry.digest}`)

  if (entry.tag !== '<none>' && entry.digest !== '<none>')
    candidates.add(`${entry.repository}:${entry.tag}@${entry.digest}`)

  return candidates.has(wanted)
}

/**
 * Selects local Docker image IDs safe to prune:
 * - Never selects any image ID in `inUseImageIds` (referenced by any running or stopped container).
 * - Never selects any image ID or ref in `keepImages` / `keepImageIds`.
 * - Selects dangling images (`<none>:<none>`) and unused older versions of Kitman-managed repositories.
 * - Leaves unrelated user images untouched.
 */
export const selectPrunableDockerImages = (input: {
  readonly images: readonly LocalDockerImage[]
  readonly keepImages: readonly string[]
  readonly keepImageIds: ReadonlySet<string>
  readonly inUseImageIds: ReadonlySet<string>
}): readonly string[] => {
  const kitmanRepos = new Set(input.keepImages.map(dockerImageRepository))
  const prunable: string[] = []

  for (const image of input.images) {
    if (input.inUseImageIds.has(image.id)) continue

    if (input.keepImageIds.has(image.id)) continue

    if (image.refs.some(ref => input.keepImages.some(kept => matchesRef(ref, kept)))) continue

    const isDangling = image.refs.every(ref => ref.repository === '<none>' && ref.tag === '<none>')
    const isOldKitmanImage = image.refs.some(ref => kitmanRepos.has(ref.repository))

    if (isDangling || isOldKitmanImage) prunable.push(image.id)
  }

  return prunable
}

export type PruneDockerImagesResult = {
  readonly pruned: boolean
  readonly reason: 'busy' | 'docker_unavailable' | 'nothing_to_prune' | 'pruned'
  readonly removedIds: readonly string[]
}

/**
 * Prunes unused/dangling Kitman-pulled Docker images when idle or under disk pressure while preserving
 * configured images (`dockerImage`, `checkDockerImage`, `checkRegistryImage`, `EgressProxyImage`,
 * `CheckPostgresImage`) and never touching images referenced by any container.
 */
export const pruneUnusedDockerImages = (options: {
  readonly keepImages: readonly (string | null | undefined)[]
  readonly isIdle?: () => boolean
  /** When true (e.g. under `disk_low`), still prunes unused images even if a Step is active; running containers are always protected. */
  readonly forceWhenBusy?: boolean
}) =>
  Effect.gen(function* () {
    if (options.forceWhenBusy !== true && options.isIdle !== undefined && !options.isIdle())
      return { pruned: false, reason: 'busy', removedIds: [] } satisfies PruneDockerImagesResult

    const keepImages = [
      ...new Set(
        [...options.keepImages, EgressProxyImage, CheckPostgresImage].flatMap(ref => {
          if (!Predicate.isString(ref)) return []
          const trimmed = ref.trim()

          return trimmed === '' ? [] : [trimmed]
        })
      )
    ]

    const listedImages = yield* runCommand(
      'docker',
      ['images', '--all', '--no-trunc', '--digests', '--format', '{{.ID}}\t{{.Repository}}\t{{.Tag}}\t{{.Digest}}'],
      { timeout: '15 seconds' }
    ).pipe(Effect.map(parseDockerImages), Effect.option)

    if (Option.isNone(listedImages))
      return { pruned: false, reason: 'docker_unavailable', removedIds: [] } satisfies PruneDockerImagesResult

    const containerIds = yield* runCommand('docker', ['ps', '--all', '--quiet'], { timeout: '10 seconds' }).pipe(
      Effect.map(out =>
        out
          .split('\n')
          .map(line => line.trim())
          .filter(line => line !== '')
      ),
      Effect.orElseSucceed((): readonly string[] => [])
    )

    const inUseImageIds = new Set<string>()

    if (containerIds.length > 0) {
      const inspected = yield* runCommand('docker', ['inspect', '--format', '{{.Image}}', ...containerIds], {
        timeout: '15 seconds'
      }).pipe(Effect.orElseSucceed(() => ''))

      for (const line of inspected.split('\n')) {
        const id = line.trim()

        if (id !== '') inUseImageIds.add(id)
      }
    }

    const keepImageIds = new Set<string>()

    yield* Effect.forEach(
      keepImages,
      ref =>
        runCommand('docker', ['image', 'inspect', '--format', '{{.Id}}', ref], { timeout: '10 seconds' }).pipe(
          Effect.tap(out =>
            Effect.sync(() => {
              const id = out.trim()

              if (id !== '') keepImageIds.add(id)
            })
          ),
          Effect.ignore
        ),
      { concurrency: 4, discard: true }
    )

    const targets = selectPrunableDockerImages({
      images: listedImages.value,
      keepImages,
      keepImageIds,
      inUseImageIds
    })

    if (targets.length === 0)
      return { pruned: false, reason: 'nothing_to_prune', removedIds: [] } satisfies PruneDockerImagesResult

    const removedIds: string[] = []

    // Run `docker rmi` without `--force` so Docker itself also refuses to remove any in-use image.
    for (const id of targets) {
      const removed = yield* runCommand('docker', ['rmi', id], { timeout: '30 seconds' }).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false)
      )

      if (removed) removedIds.push(id)
    }

    if (removedIds.length > 0)
      yield* Effect.logInfo('runner_docker_images_pruned', { count: removedIds.length, removedIds })

    return {
      pruned: removedIds.length > 0,
      reason: removedIds.length > 0 ? 'pruned' : 'nothing_to_prune',
      removedIds
    } satisfies PruneDockerImagesResult
  })
