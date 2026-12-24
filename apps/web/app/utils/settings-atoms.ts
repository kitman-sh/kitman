import { Atom } from '@effect/atom-vue'
import type { KitmanClientError } from '@kitman-sh/sdk/effect'
import type { DeployBindingCreate, RepositoryCheck } from '@kitman/core'
import * as Effect from 'effect/Effect'
import * as Reactivity from 'effect/reactivity/Reactivity'
import { kitmanRuntime, withApi } from './kitman-atoms'

const scopeOptions = (teamId: string | undefined) => (teamId ? { teamId } : {})

export const secretsKey = (workspaceId: string, teamId: string | undefined) =>
  teamId ? `team:${teamId}:secrets` : `workspace:${workspaceId}:secrets`

const deployBindingsKey = (workspaceId: string) => `workspace:${workspaceId}:deploy-bindings`

const verificationsKey = (repoBindingId: string) => `repo-binding:${repoBindingId}:verifications`

const constraintsKey = (repoBindingId: string) => `repo-binding:${repoBindingId}:constraints`

const deployTargetsKey = (repoBindingId: string) => `repo-binding:${repoBindingId}:deploy-targets`

const storageKey = (workspaceId: string) => `workspace:${workspaceId}:storage`

/** Where network hosts apply: a Team or a repository. */
export type NetworkHostScope = { readonly teamId: string } | { readonly repoBindingId: string }

const networkHostsKey = (scope: NetworkHostScope) =>
  'teamId' in scope ? `team:${scope.teamId}:network-hosts` : `repo-binding:${scope.repoBindingId}:network-hosts`

/** `team:<id>` or `repo-binding:<id>` as a scope; none for anything else, such as an empty repository. */
const networkHostScopeOf = (key: string): NetworkHostScope | undefined => {
  const [kind, id] = key.split(':')

  if (!id) return undefined

  return kind === 'team' ? { teamId: id } : kind === 'repo-binding' ? { repoBindingId: id } : undefined
}

/** The Secrets listed for a Team, or for the Workspace when `teamId` is empty. */
export const secretsAtom = Atom.family((workspaceId: string) =>
  Atom.family((teamId: string) =>
    kitmanRuntime
      .atom(withApi(api => api.listSecrets(workspaceId, scopeOptions(teamId))))
      .pipe(Atom.withReactivity([secretsKey(workspaceId, teamId)]))
  )
)

type SecretChange =
  /** Without `hosts`, a replaced Secret keeps the hosts it had. */
  | { readonly kind: 'set'; readonly name: string; readonly value: string; readonly hosts?: readonly string[] }
  | { readonly kind: 'delete'; readonly name: string }

/** Sets or deletes a Secret at one scope; each scope has its own, so one scope's write never cancels another's. */
export const secretChangeAtom = Atom.family((workspaceId: string) =>
  Atom.family((teamId: string) =>
    kitmanRuntime.fn((change: SecretChange) =>
      withApi<unknown, KitmanClientError>(api =>
        change.kind === 'set'
          ? api.setSecret(workspaceId, change.name, {
              value: change.value,
              ...scopeOptions(teamId),
              ...(change.hosts === undefined ? undefined : { hosts: change.hosts })
            })
          : api.deleteSecret(workspaceId, change.name, scopeOptions(teamId))
      ).pipe(Reactivity.mutation([secretsKey(workspaceId, teamId)]))
    )
  )
)

const claimsKey = (workspaceId: string) => `workspace:${workspaceId}:claims`

/** The Workspace's held resources and who waits for each. */
export const claimsAtom = Atom.family((workspaceId: string) =>
  kitmanRuntime.atom(withApi(api => api.listClaims(workspaceId))).pipe(Atom.withReactivity([claimsKey(workspaceId)]))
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
  Atom.family((teamId: string) =>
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
      .pipe(Atom.withReactivity([`workspace:${workspaceId}:kits`]))
  )
)

export const deployBindingsAtom = Atom.family((workspaceId: string) =>
  kitmanRuntime
    .atom(withApi(api => api.listDeployBindings(workspaceId)))
    .pipe(Atom.withReactivity([deployBindingsKey(workspaceId)]))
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

/** A repository's approved verifications; none for an empty repository. */
export const approvedVerificationsAtom = Atom.family((workspaceId: string) =>
  Atom.family((repoBindingId: string) =>
    kitmanRuntime
      .atom(
        repoBindingId === ''
          ? Effect.succeed({ items: [] })
          : withApi(api => api.listApprovedVerifications(workspaceId, repoBindingId))
      )
      .pipe(Atom.withReactivity([verificationsKey(repoBindingId)]))
  )
)

/** Whether a repository resolves checks, which says whether to offer the Task that makes it ready for agents. */
export const repositoryReadinessAtom = Atom.family((workspaceId: string) =>
  Atom.family((repoBindingId: string) =>
    kitmanRuntime
      .atom(withApi(api => api.getRepositoryReadiness(workspaceId, repoBindingId)))
      .pipe(Atom.withReactivity([verificationsKey(repoBindingId)]))
  )
)

type RepositoryScope = { readonly workspaceId: string; readonly repoBindingId: string }

export const verificationChangeAtom = kitmanRuntime.fn(
  (
    change: RepositoryScope &
      (
        | {
            readonly kind: 'approve'
            readonly check: RepositoryCheck & { readonly kind?: 'check' | 'command' }
          }
        | { readonly kind: 'remove'; readonly name: string }
      )
  ) =>
    withApi<unknown, KitmanClientError>(api =>
      change.kind === 'approve'
        ? api.approveVerification(change.workspaceId, change.repoBindingId, change.check)
        : api.removeVerification(change.workspaceId, change.repoBindingId, change.name)
    ).pipe(Reactivity.mutation([verificationsKey(change.repoBindingId)]))
)

/** The hosts a Team's (`team:<id>`) or a repository's (`repo-binding:<id>`) agent Steps and checks may also reach. */
export const networkHostsAtom = Atom.family((workspaceId: string) =>
  Atom.family((scopeKey: string) => {
    const scope = networkHostScopeOf(scopeKey)

    return kitmanRuntime
      .atom(
        scope === undefined
          ? Effect.succeed({ items: [] })
          : withApi(api => api.listNetworkHosts(workspaceId, { ...scope, effect: 'allow' }))
      )
      .pipe(Atom.withReactivity(scope === undefined ? [] : [networkHostsKey(scope)]))
  })
)

export const networkHostChangeAtom = kitmanRuntime.fn(
  (change: {
    readonly kind: 'add' | 'remove'
    readonly workspaceId: string
    readonly scope: NetworkHostScope
    readonly host: string
  }) =>
    withApi<unknown, KitmanClientError>(api =>
      change.kind === 'add'
        ? api.addNetworkHost(change.workspaceId, change.host, change.scope)
        : api.removeNetworkHost(change.workspaceId, change.host, change.scope)
    ).pipe(Reactivity.mutation([networkHostsKey(change.scope)]))
)

/** A repository's standing constraints; none for an empty repository. */
export const standingConstraintsAtom = Atom.family((workspaceId: string) =>
  Atom.family((repoBindingId: string) =>
    kitmanRuntime
      .atom(
        repoBindingId === ''
          ? Effect.succeed({ items: [] })
          : withApi(api => api.listStandingConstraints(workspaceId, repoBindingId))
      )
      .pipe(Atom.withReactivity([constraintsKey(repoBindingId)]))
  )
)

export const standingConstraintChangeAtom = kitmanRuntime.fn(
  (
    change: RepositoryScope &
      ({ readonly kind: 'add'; readonly text: string } | { readonly kind: 'remove'; readonly constraintId: string })
  ) =>
    withApi<unknown, KitmanClientError>(api =>
      change.kind === 'add'
        ? api.addStandingConstraint(change.workspaceId, change.repoBindingId, change.text)
        : api.removeStandingConstraint(change.workspaceId, change.repoBindingId, change.constraintId)
    ).pipe(Reactivity.mutation([constraintsKey(change.repoBindingId)]))
)

/** A repository's Deploy Targets, in its order and with what each runs; none for an empty repository. */
export const deployTargetsAtom = Atom.family((workspaceId: string) =>
  Atom.family((repoBindingId: string) =>
    kitmanRuntime
      .atom(repoBindingId === '' ? Effect.undefined : withApi(api => api.getDeployTargets(workspaceId, repoBindingId)))
      .pipe(Atom.withReactivity([deployTargetsKey(repoBindingId)]))
  )
)

export const deployTargetsChangeAtom = kitmanRuntime.fn(
  (change: RepositoryScope & { readonly targets: readonly string[] }) =>
    withApi(api => api.setDeployTargets(change.workspaceId, change.repoBindingId, change.targets)).pipe(
      Reactivity.mutation([deployTargetsKey(change.repoBindingId)])
    )
)

export const workspaceStorageAtom = Atom.family((workspaceId: string) =>
  kitmanRuntime
    .atom(withApi(api => api.getWorkspaceStorage(workspaceId)))
    .pipe(Atom.withReactivity([storageKey(workspaceId)]))
)

export const runFileRetentionChangeAtom = Atom.family((workspaceId: string) =>
  kitmanRuntime.fn((runFileRetentionDays: number | null) =>
    withApi(api => api.setWorkspaceStorage(workspaceId, { runFileRetentionDays })).pipe(
      Reactivity.mutation([storageKey(workspaceId)])
    )
  )
)
