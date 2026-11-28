import type { ForgeRepository } from '@kitman/core'
import { declaredChecks } from '@kitman/core/check-scripts'
import * as Effect from 'effect/Effect'
import * as Stream from 'effect/Stream'
import { namespaceRef, repoRef, type ForgeProvider, type Repo } from 'forges'
import { BadRequestError } from '../http-error'
import { ForgeClient } from './client'
import { forgeCall, forgeLabel, forgeListing, requireVerb } from './errors'
import { rawCalls } from './raw'

export const RepositoryPageSize = 100

export type ForgeRepositoryPage = { readonly items: ForgeRepository[]; readonly nextPage?: number }

function bindable(repo: Repo): repo is Repo & { readonly defaultBranch: string } {
  return !repo.isArchived && repo.defaultBranch !== undefined
}

function forgeRepository(provider: ForgeProvider, host: string, repo: Repo & { readonly defaultBranch: string }) {
  const label = forgeLabel(provider.forge)

  if (repo.ref.externalId === undefined || repo.url === undefined)
    throw new BadRequestError(`${label} repository response is missing required data`)

  return {
    providerRepositoryId: repo.ref.externalId,
    // SAFETY: Kitman builds providers for GitHub and GitLab only.
    provider: provider.forge as ForgeRepository['provider'],
    host,
    owner: repo.ref.owner,
    name: repo.ref.name,
    fullPath: `${repo.ref.owner}/${repo.ref.name}`,
    repositoryUrl: repo.url,
    defaultTargetBranch: repo.defaultBranch
  } satisfies ForgeRepository
}

/**
 * One page of the repositories a connection reaches; `nextPage` is set while more follow.
 * ponytail: page n reads the n pages before it, a cursor in the API if connections reach thousands of repositories.
 */
export function discoverRepositories(provider: ForgeProvider, host: string, page = 1) {
  return Effect.andThen(requireVerb(provider, 'repos.list', 'listing repositories'), () =>
    forgeListing(provider, 'repository_list', provider.repos.list({ perPage: RepositoryPageSize })).pipe(
      Stream.drop((page - 1) * RepositoryPageSize),
      Stream.take(RepositoryPageSize + 1),
      Stream.runCollect,
      Effect.flatMap(listed =>
        Effect.try({
          try: (): ForgeRepositoryPage => {
            const more = listed.length > RepositoryPageSize

            const repositories = listed
              .slice(0, RepositoryPageSize)
              .filter(bindable)
              .map(repo => forgeRepository(provider, host, repo))

            return more ? { items: repositories, nextPage: page + 1 } : { items: repositories }
          },
          catch: error => (error instanceof BadRequestError ? error : new BadRequestError(String(error)))
        })
      )
    )
  )
}

/** The groups the connection's account belongs to. */
export function discoverGroups(provider: ForgeProvider) {
  return Effect.map(rawCalls(provider).groups(), groups => [...groups])
}

/** The bindable projects a group holds, subgroups included; one past `limit` at most. */
export function groupRepositories(provider: ForgeProvider, host: string, groupPath: string, limit: number) {
  return Effect.andThen(requireVerb(provider, 'repos.byOwner', 'listing a group'), () =>
    forgeListing(
      provider,
      'group_repository_list',
      provider.repos.byOwner(namespaceRef(provider, groupPath), { subgroups: true })
    ).pipe(
      Stream.filter(bindable),
      Stream.take(limit + 1),
      Stream.runCollect,
      Effect.map(found => found.map(repo => forgeRepository(provider, host, repo)))
    )
  )
}

/** The repository at `fullPath`, and the check scripts its default branch's package.json declares. */
export function readRepository(provider: ForgeProvider, host: string, fullPath: string) {
  return Effect.gen(function* () {
    const ref = repoRef(provider, fullPath)
    const client = new ForgeClient(provider, { owner: ref.owner, name: ref.name })
    yield* requireVerb(provider, 'repos.get', 'reading a repository')
    const repo = yield* forgeCall(provider, 'repository_read', false, () => provider.repos.get(ref))

    if (!bindable(repo))
      return yield* new BadRequestError(`${forgeLabel(provider.forge)} repository has no default branch to bind`)

    const repository = yield* Effect.try({
      try: () => forgeRepository(provider, host, repo),
      catch: error => (error instanceof BadRequestError ? error : new BadRequestError(String(error)))
    })

    // An empty repository has no tree to list, and so declares no checks.
    const rootFiles = yield* client
      .rootEntries(repository.defaultTargetBranch)
      .pipe(Effect.orElseSucceed((): readonly string[] => []))

    const manifest = rootFiles.includes('package.json')
      ? yield* client.textFile('package.json', repository.defaultTargetBranch)
      : undefined

    return { repository, checks: declaredChecks(manifest, rootFiles) }
  })
}
