import { Atom } from '@effect/atom-vue'
import type { KitmanClientError } from '@kitman-sh/sdk/effect'
import type {
  DeployBindingCreate,
  NetworkHostEffect,
  NetworkHostScope,
  PolicyName,
  PolicyScope,
  RepositoryReadiness,
  RepoTokenPurpose,
  RepoTokenSummary,
  SecretDeployTarget
} from '@kitman/core'
import * as Effect from 'effect/Effect'
import * as Reactivity from 'effect/reactivity/Reactivity'
import { innerFamily } from './inner-family'
import { kitmanRuntime, taggedWith, withApi } from './kitman-atoms'
import { releasesKey } from './releases'
import { repositoryConfigLink } from './repository-config'

const scopeOptions = (teamId: string | undefined) => (teamId ? { teamId } : {})

export const secretsKey = (workspaceId: string, teamId: string | undefined) =>
  teamId ? `team:${teamId}:secrets` : `workspace:${workspaceId}:secrets`

const deployBindingsKey = (workspaceId: string) => `workspace:${workspaceId}:deploy-bindings`

const deployTargetsKey = (repoBindingId: string) => `repo-binding:${repoBindingId}:deploy-targets`

const storageKey = (workspaceId: string) => `workspace:${workspaceId}:storage`

const networkHostsKey = (workspaceId: string) => `workspace:${workspaceId}:network-hosts`

const policiesKey = (workspaceId: string, teamId: string) =>
  teamId ? `team:${teamId}:policies` : `workspace:${workspaceId}:policies`

type RepositoryScope = { readonly workspaceId: string; readonly repoBindingId: string }

/** The Secrets listed for a Team, or for the Workspace when `teamId` is empty. */
export const secretsAtom = Atom.family((workspaceId: string) =>
  innerFamily((teamId: string) =>
    kitmanRuntime
      .atom(withApi(api => api.listSecrets(workspaceId, scopeOptions(teamId))))
      .pipe(taggedWith([secretsKey(workspaceId, teamId)]))
  )
)

type SecretChange =
  /** Without `hosts`, a replaced Secret keeps the hosts it had. */
  | { readonly kind: 'set'; readonly name: string; readonly value: string; readonly hosts?: readonly string[] }
  | { readonly kind: 'delete'; readonly name: string; readonly deployTarget?: SecretDeployTarget }

/** Sets or deletes a Secret at one scope; each scope has its own, so one scope's write never cancels another's. */
export const secretChangeAtom = Atom.family((workspaceId: string) =>
  innerFamily((teamId: string) =>
    kitmanRuntime.fn((change: SecretChange) =>
      withApi<unknown, KitmanClientError>(api =>
        change.kind === 'set'
          ? api.setSecret(workspaceId, change.name, {
              value: change.value,
              ...scopeOptions(teamId),
              ...(change.hosts === undefined ? undefined : { hosts: change.hosts })
            })
          : api.deleteSecret(workspaceId, change.name, {
              ...scopeOptions(teamId),
              ...(change.deployTarget === undefined ? undefined : { deployTarget: change.deployTarget })
            })
      ).pipe(Reactivity.mutation([secretsKey(workspaceId, teamId)]))
    )
  )
)

const claimsKey = (workspaceId: string) => `workspace:${workspaceId}:claims`

/** The Workspace's held resources and who waits for each. */
export const claimsAtom = Atom.family((workspaceId: string) =>
  kitmanRuntime.atom(withApi(api => api.listClaims(workspaceId))).pipe(taggedWith([claimsKey(workspaceId)]))
)

/** Lets a held resource go, with why. */
export const claimReleaseAtom = Atom.family((workspaceId: string) =>
  kitmanRuntime.fn((release: { readonly resource: string; readonly reason: string }) =>
    withApi(api => api.releaseClaim(workspaceId, release.resource, { reason: release.reason })).pipe(
      Reactivity.mutation([claimsKey(workspaceId)])
    )
  )
)

/** Holds a resource by hand, with why, such as a branch's merge turn. */
export const claimHoldAtom = Atom.family((workspaceId: string) =>
  kitmanRuntime.fn((hold: { readonly resource: string; readonly reason: string }) =>
    withApi(api => api.holdClaim(workspaceId, hold.resource, { reason: hold.reason })).pipe(
      Reactivity.mutation([claimsKey(workspaceId)])
    )
  )
)

/** Each Kit of a Team, or of the Workspace when `teamId` is empty, with its detail. */
export const kitsAtom = Atom.family((workspaceId: string) =>
  innerFamily((teamId: string) =>
    kitmanRuntime
      .atom(
        withApi(api =>
          api
            .listKits(workspaceId, scopeOptions(teamId))
            .pipe(
              Effect.flatMap(list =>
                Effect.forEach(
                  list.items,
                  item => api.getKit(workspaceId, item.name, scopeOptions(item.teamId ?? undefined)),
                  { concurrency: 'unbounded' }
                )
              )
            )
        )
      )
      .pipe(taggedWith([`workspace:${workspaceId}:kits`]))
  )
)

export const deployBindingsAtom = Atom.family((workspaceId: string) =>
  kitmanRuntime
    .atom(withApi(api => api.listDeployBindings(workspaceId)))
    .pipe(taggedWith([deployBindingsKey(workspaceId)]))
)

export const deployBindingChangeAtom = kitmanRuntime.fn(
  (
    change:
      | { readonly kind: 'create'; readonly workspaceId: string; readonly binding: DeployBindingCreate }
      | { readonly kind: 'delete'; readonly workspaceId: string; readonly bindingId: string }
  ) =>
    withApi<unknown, KitmanClientError>(api =>
      change.kind === 'create'
        ? api.createDeployBinding(change.workspaceId, change.binding)
        : api.deleteDeployBinding(change.workspaceId, change.bindingId)
    ).pipe(Reactivity.mutation([deployBindingsKey(change.workspaceId)]))
)

/** Whether a repository resolves checks, which says whether to offer the Task that makes it ready for agents. */
export const repositoryReadinessAtom = Atom.family((workspaceId: string) =>
  innerFamily((repoBindingId: string) =>
    kitmanRuntime.atom(withApi(api => api.getRepositoryReadiness(workspaceId, repoBindingId)))
  )
)

const configFile = 'kitman.config.ts'

/**
 * The active repositories that may name network hosts, each with a link to its kitman.config.ts; without those known to
 * have none. Kitman does not know the hosts themselves: only a Runner evaluates the file.
 */
export const repositoryConfigsAtom = Atom.family((workspaceId: string) =>
  kitmanRuntime.atom(
    withApi(api =>
      Effect.gen(function* () {
        const { items } = yield* api.listRepoBindings(workspaceId)

        const read = yield* Effect.forEach(
          items.filter(binding => binding.status === 'active'),
          binding =>
            api.getRepositoryReadiness(workspaceId, binding.id).pipe(
              Effect.orElseSucceed((): RepositoryReadiness => ({ checks: 'unknown', sources: [] })),
              Effect.map(({ checks, sources }) => {
                const file = sources.find(source => source === configFile || source.endsWith(`/${configFile}`))

                return checks !== 'unknown' && file === undefined
                  ? []
                  : [
                      {
                        id: binding.id,
                        teamId: binding.teamId,
                        repository: `${binding.owner}/${binding.name}`,
                        link: repositoryConfigLink(binding, file)
                      }
                    ]
              })
            ),
          { concurrency: 8 }
        )

        return read.flat()
      })
    )
  )
)

/** The hosts the Workspace and its Teams allow and block, without those of Private Teams hidden from the viewer. */
export const networkHostsAtom = Atom.family((workspaceId: string) =>
  kitmanRuntime.atom(withApi(api => api.listNetworkHosts(workspaceId))).pipe(taggedWith([networkHostsKey(workspaceId)]))
)

/** A Run's hosts are added from the CLI or the API. */
export type SettingsNetworkHostScope = Exclude<NetworkHostScope, { readonly runId: string }>

export const networkHostChangeAtom = kitmanRuntime.fn(
  (change: {
    readonly kind: 'add' | 'remove'
    readonly workspaceId: string
    readonly scope: SettingsNetworkHostScope
    readonly effect: NetworkHostEffect
    readonly host: string
  }) => {
    const at = { ...change.scope, effect: change.effect }

    return withApi<unknown, KitmanClientError>(api =>
      change.kind === 'add'
        ? api.addNetworkHost(change.workspaceId, change.host, at)
        : api.removeNetworkHost(change.workspaceId, change.host, at)
    ).pipe(Reactivity.mutation([networkHostsKey(change.workspaceId)]))
  }
)

/** A Run's policies are changed from the CLI or the API. */
export type SettingsPolicyScope = Exclude<PolicyScope, { readonly runId: string }>

/** The policy blocks that hold for the Workspace (when `teamId` is empty) or for a Team, highest first. */
export const policiesAtom = Atom.family((workspaceId: string) =>
  innerFamily((teamId: string) =>
    kitmanRuntime
      .atom(withApi(api => api.listPolicies(workspaceId, teamId ? { teamId } : { level: 'workspace' })))
      .pipe(
        taggedWith(
          teamId ? [policiesKey(workspaceId, ''), policiesKey(workspaceId, teamId)] : [policiesKey(workspaceId, '')]
        )
      )
  )
)

export const policyChangeAtom = kitmanRuntime.fn(
  (change: {
    readonly kind: 'block' | 'unblock'
    readonly workspaceId: string
    readonly scope: SettingsPolicyScope
    readonly policy: PolicyName
  }) => {
    const teamId = 'teamId' in change.scope ? change.scope.teamId : ''

    return withApi<unknown, KitmanClientError>(api =>
      change.kind === 'block'
        ? api.blockPolicy(change.workspaceId, change.policy, change.scope)
        : api.unblockPolicy(change.workspaceId, change.policy, change.scope)
    ).pipe(Reactivity.mutation([policiesKey(change.workspaceId, teamId)]))
  }
)

const repoTokensKey = (workspaceId: string) => `workspace:${workspaceId}:repo-tokens`

/**
 * The tokens entered for each of the repositories whose ids `repoBindingIds` joins with commas, never their values;
 * undefined for one that could not be read.
 */
export const repoTokensAtom = Atom.family((workspaceId: string) =>
  innerFamily((repoBindingIds: string) =>
    kitmanRuntime
      .atom(
        withApi(api =>
          Effect.map(
            Effect.forEach(
              repoBindingIds.split(',').filter(id => id !== ''),
              id =>
                api.listRepoTokens(workspaceId, id).pipe(
                  Effect.map(({ items }): readonly RepoTokenSummary[] | undefined => items),
                  Effect.orElseSucceed(() => undefined),
                  Effect.map(items => [id, items] as const)
                ),
              { concurrency: 8 }
            ),
            read => new Map(read)
          )
        )
      )
      .pipe(taggedWith([repoTokensKey(workspaceId)]))
  )
)

type RepoTokenChange = RepositoryScope & { readonly purpose: RepoTokenPurpose } & (
    | { readonly kind: 'set'; readonly token: string }
    | { readonly kind: 'remove' }
  )

/** Enters or removes a repository's token; each forge connection has its own, so one's write never cancels another's. */
export const repoTokenChangeAtom = Atom.family((_connectionId: string) =>
  kitmanRuntime.fn((change: RepoTokenChange) =>
    withApi<unknown, KitmanClientError>(api =>
      change.kind === 'set'
        ? api.setRepoToken(change.workspaceId, change.repoBindingId, change.purpose, { token: change.token })
        : api.removeRepoToken(change.workspaceId, change.repoBindingId, change.purpose)
    ).pipe(Reactivity.mutation([repoTokensKey(change.workspaceId)]))
  )
)

/** A repository's Deploy Targets, in its order and with what each runs; none for an empty repository. */
export const deployTargetsAtom = Atom.family((workspaceId: string) =>
  innerFamily((repoBindingId: string) =>
    kitmanRuntime
      .atom(repoBindingId === '' ? Effect.undefined : withApi(api => api.getDeployTargets(workspaceId, repoBindingId)))
      .pipe(taggedWith([deployTargetsKey(repoBindingId)]))
  )
)

/** A repository's configured `commands.release`, read from its default branch `kitman.config.ts` via the forge. */
export const releaseCommandAtom = Atom.family((workspaceId: string) =>
  innerFamily((repoBindingId: string) =>
    kitmanRuntime.atom(
      repoBindingId === '' ? Effect.undefined : withApi(api => api.getRepoReleaseCommand(workspaceId, repoBindingId))
    )
  )
)

export const deployTargetsChangeAtom = kitmanRuntime.fn(
  (change: RepositoryScope & { readonly targets: readonly string[] }) =>
    withApi(api => api.setDeployTargets(change.workspaceId, change.repoBindingId, change.targets)).pipe(
      Reactivity.mutation([deployTargetsKey(change.repoBindingId)])
    )
)

/** Names the only Runners that deploy to a target, by id; none puts it back on personal Runners. */
export const deployTargetRunnersChangeAtom = kitmanRuntime.fn(
  (change: RepositoryScope & { readonly target: string; readonly runners: readonly string[] }) =>
    withApi(api =>
      api.setDeployTargetRunners(change.workspaceId, change.repoBindingId, change.target, change.runners)
    ).pipe(Reactivity.mutation([deployTargetsKey(change.repoBindingId), releasesKey(change.workspaceId)]))
)

export const workspaceStorageAtom = Atom.family((workspaceId: string) =>
  kitmanRuntime.atom(withApi(api => api.getWorkspaceStorage(workspaceId))).pipe(taggedWith([storageKey(workspaceId)]))
)

export const runFileRetentionChangeAtom = Atom.family((workspaceId: string) =>
  kitmanRuntime.fn((runFileRetentionDays: number | null) =>
    withApi(api => api.setWorkspaceStorage(workspaceId, { runFileRetentionDays })).pipe(
      Reactivity.mutation([storageKey(workspaceId)])
    )
  )
)
