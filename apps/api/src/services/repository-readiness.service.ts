import { remoteChecks } from '@kitman/agent-runtime/repository-readiness'
import { ForgeWrites } from '@kitman/application'
import {
  shouldOfferSurface,
  type RepoBinding,
  type RepositoryReadiness,
  type RepositoryReadinessReading,
  type SurfaceOffer
} from '@kitman/core'
import { toDate } from '@kitman/core/time'
import { repoBindings } from '@kitman/db'
import { and, eq } from 'drizzle-orm'
import * as Clock from 'effect/Clock'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { Db } from '../infra/db'

/** Persistence for the last forge readiness reading per RepoBinding. */
export class RepositoryReadinessStore extends Context.Reference<{
  readonly load: (workspaceId: string, repoBindingId: string) => Effect.Effect<RepositoryReadinessReading | null, Error>
  readonly save: (
    workspaceId: string,
    repoBindingId: string,
    reading: RepositoryReadinessReading
  ) => Effect.Effect<void, Error>
}>('RepositoryReadinessStore', {
  defaultValue: () => ({
    load: () => Effect.succeed(null),
    save: () => Effect.void
  })
}) {}

export const RepositoryReadinessStoreLive = Layer.effect(RepositoryReadinessStore)(
  Effect.gen(function* () {
    const db = yield* Db

    return {
      load: (workspaceId, repoBindingId) =>
        db
          .select({ reading: repoBindings.readinessReadingJson })
          .from(repoBindings)
          .where(and(eq(repoBindings.id, repoBindingId), eq(repoBindings.workspaceId, workspaceId)))
          .limit(1)
          .pipe(Effect.map(([row]) => row?.reading ?? null)),
      save: (workspaceId, repoBindingId, reading) =>
        db
          .update(repoBindings)
          .set({ readinessReadingJson: reading })
          .where(and(eq(repoBindings.id, repoBindingId), eq(repoBindings.workspaceId, workspaceId)))
          .pipe(Effect.asVoid)
    }
  })
)

/** Whether a bound repository resolves checks and has frontends needing a Surface offer. */
export class RepositoryReadinessService extends Context.Service<
  RepositoryReadinessService,
  { readonly of: (binding: RepoBinding) => Effect.Effect<RepositoryReadiness> }
>()('RepositoryReadinessService') {}

const unknown: RepositoryReadiness = {
  checks: 'unknown',
  sources: [],
  frontends: [],
  hasSurface: false,
  offerSurface: false
}

const toReadiness = (
  reading: RepositoryReadinessReading,
  surfaceOffer: SurfaceOffer | null | undefined
): RepositoryReadiness => ({
  checks: reading.checks ?? 'unknown',
  sources: [...(reading.sources ?? [])],
  frontends: [...reading.frontends],
  hasSurface: reading.hasSurface,
  offerSurface: shouldOfferSurface({
    frontends: reading.frontends,
    hasSurface: reading.hasSurface,
    surfaceOffer
  }),
  readAt: reading.readAt
})

/** Settings reads readiness on every visit; each forge reading costs a tree listing and candidate file reads. */
const forgeReadingTtlMillis = 5 * 60 * 1000

/** A forge lists a large repository a page at a time; past this, only the files that can hold checks are read. */
const listingLimit = '20 seconds'

export const RepositoryReadinessServiceLive = Layer.effect(RepositoryReadinessService)(
  Effect.gen(function* () {
    const forges = yield* ForgeWrites
    const store = yield* RepositoryReadinessStore
    const forgeReadings = new Map<string, { readonly at: number; readonly reading: RepositoryReadinessReading }>()

    const fromForge = (
      binding: RepoBinding & { readonly provider: Exclude<RepoBinding['provider'], 'generic_git'> },
      now: number
    ) =>
      Effect.gen(function* () {
        const forge = yield* forges.configuration({
          workspaceId: binding.workspaceId,
          repoBindingId: binding.id,
          provider: binding.provider,
          host: binding.host,
          owner: binding.owner,
          name: binding.name,
          // Kitman does not record the provider's id; the path names the repository on every forge.
          providerRepositoryId: `${binding.owner}/${binding.name}`
        })

        const found = yield* remoteChecks(
          path => forge.readText({ path, ref: binding.defaultTargetBranch }),
          binding.pathPrefix ?? '',
          forge.listFiles === undefined
            ? undefined
            : {
                listFiles: forge.listFiles({ ref: binding.defaultTargetBranch }).pipe(
                  Effect.timeout(listingLimit),
                  Effect.catch(error =>
                    Effect.as(
                      Effect.logWarning('repository_readiness_files_unlisted', binding.id, error.message),
                      undefined
                    )
                  )
                )
              }
        )

        const sources =
          found.config === undefined ? [...new Set(found.checks.map(check => check.source))] : [found.config]

        return {
          frontends: [...found.frontends],
          hasSurface: found.hasSurface,
          checks: sources.length === 0 ? 'none' : 'resolved',
          sources,
          readAt: toDate(now).toISOString()
        } satisfies RepositoryReadinessReading
      })

    const fallback = (binding: RepoBinding, cached: RepositoryReadinessReading | undefined) =>
      store.load(binding.workspaceId, binding.id).pipe(
        Effect.orElseSucceed(() => null),
        Effect.map(stored => {
          const reading = stored ?? cached

          return reading === undefined ? unknown : toReadiness(reading, binding.surfaceOffer)
        })
      )

    return RepositoryReadinessService.of({
      of: binding =>
        Effect.gen(function* () {
          if (binding.provider === 'generic_git') return yield* fallback(binding, undefined)

          const key = [binding.id, binding.defaultTargetBranch, binding.pathPrefix ?? ''].join('\0')
          const now = yield* Clock.currentTimeMillis
          const cached = forgeReadings.get(key)

          if (cached !== undefined && now - cached.at < forgeReadingTtlMillis)
            return toReadiness(cached.reading, binding.surfaceOffer)

          return yield* fromForge({ ...binding, provider: binding.provider }, now).pipe(
            Effect.tap(reading =>
              Effect.sync(() => {
                forgeReadings.set(key, { at: now, reading })
              }).pipe(
                Effect.andThen(
                  store
                    .save(binding.workspaceId, binding.id, reading)
                    .pipe(
                      Effect.catch(error =>
                        Effect.logWarning('repository_readiness_save_failed', binding.id, error.message)
                      )
                    )
                )
              )
            ),
            Effect.map(reading => toReadiness(reading, binding.surfaceOffer)),
            Effect.catch(error =>
              Effect.logWarning('repository_readiness_unread', binding.id, error.message).pipe(
                Effect.andThen(fallback(binding, cached?.reading))
              )
            )
          )
        })
    })
  })
)
