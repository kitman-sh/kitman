import { remoteChecks } from '@kitman/agent-runtime/repository-readiness'
import { ForgeWrites, VerificationStore } from '@kitman/application'
import type { RepoBinding, RepositoryReadiness } from '@kitman/core'
import * as Clock from 'effect/Clock'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'

/** Whether a bound repository resolves checks, so Kitman knows when to offer to make it ready for agents. */
export class RepositoryReadinessService extends Context.Service<
  RepositoryReadinessService,
  { readonly of: (binding: RepoBinding) => Effect.Effect<RepositoryReadiness> }
>()('RepositoryReadinessService') {}

const unknown: RepositoryReadiness = { checks: 'unknown', sources: [] }

/** Settings reads readiness on every visit; each forge reading costs one request per candidate file. */
const forgeReadingTtlMillis = 5 * 60 * 1000

export const RepositoryReadinessServiceLive = Layer.effect(RepositoryReadinessService)(
  Effect.gen(function* () {
    const forges = yield* ForgeWrites
    const verifications = yield* VerificationStore
    const forgeReadings = new Map<string, { readonly at: number; readonly readiness: RepositoryReadiness }>()

    const fromForge = (binding: RepoBinding & { readonly provider: Exclude<RepoBinding['provider'], 'generic_git'> }) =>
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
          binding.pathPrefix ?? ''
        )

        const sources =
          found.config === undefined ? [...new Set(found.checks.map(check => check.source))] : [found.config]

        return { checks: sources.length === 0 ? 'none' : 'resolved', sources } satisfies RepositoryReadiness
      })

    return RepositoryReadinessService.of({
      of: binding =>
        Effect.gen(function* () {
          const approved = (yield* verifications.list(binding.id)).filter(item => item.kind !== 'command')

          if (approved.length > 0) return { checks: 'resolved', sources: ['approved in Kitman'] } as const

          if (binding.provider === 'generic_git') return unknown

          const key = [binding.id, binding.defaultTargetBranch, binding.pathPrefix ?? ''].join('\0')
          const now = yield* Clock.currentTimeMillis
          const cached = forgeReadings.get(key)

          if (cached !== undefined && now - cached.at < forgeReadingTtlMillis) return cached.readiness

          const readiness = yield* fromForge({ ...binding, provider: binding.provider })

          forgeReadings.set(key, { at: now, readiness })

          return readiness
        }).pipe(
          Effect.catch(error =>
            Effect.as(Effect.logWarning('repository_readiness_unread', binding.id, error.message), unknown)
          )
        )
    })
  })
)
