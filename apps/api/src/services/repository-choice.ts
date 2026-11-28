import { VerificationStore } from '@kitman/application'
import { ForgeBindLimit, type ForgeRepository, type ForgeRepositoryBind, type RepoBinding } from '@kitman/core'
import * as Effect from 'effect/Effect'
import type { ActorContext } from '../auth/actor-context'
import { BadRequestError } from '../http-error'
import { ForgeConnectionService } from './forge-connection.service'
import { TeamService } from './team-context.service'
import { RepoBindingService } from './repo-binding.service'

const sameRepository = (binding: RepoBinding, repository: ForgeRepository) =>
  binding.provider === repository.provider &&
  binding.host.toLowerCase() === repository.host.toLowerCase() &&
  binding.owner === repository.owner &&
  binding.name === repository.name

/** One page of the connection's repositories, each saying whether the Workspace has bound it. */
export const choosableRepositories = (workspaceId: string, connectionId: string, page?: number) =>
  Effect.gen(function* () {
    const listing = yield* (yield* ForgeConnectionService).discoverRepositories(workspaceId, connectionId, page)
    const active = yield* (yield* RepoBindingService).listActive(workspaceId)

    return {
      ...listing,
      items: listing.items.map(repository => ({
        ...repository,
        bound: active.some(binding => sameRepository(binding, repository))
      }))
    }
  })

/** The GitLab groups the connection reaches; none for GitHub. */
export const choosableGroups = (workspaceId: string, connectionId: string) =>
  Effect.map(
    Effect.flatMap(ForgeConnectionService, connections => connections.discoverGroups(workspaceId, connectionId)),
    items => ({ items })
  )

/**
 * Binds the chosen repositories, and the projects the chosen GitLab groups hold, into the Workspace or the chosen Team, each on its default branch with its declared checks approved.
 * A repository the Workspace has bound already stays where it is. Every repository is read before anything is written.
 */
export const bindChosenRepositories = (
  actor: Extract<ActorContext, { readonly actorType: 'human' }>,
  workspaceId: string,
  connectionId: string,
  input: ForgeRepositoryBind
) =>
  Effect.gen(function* () {
    const connections = yield* ForgeConnectionService
    const bindings = yield* RepoBindingService
    const verifications = yield* VerificationStore

    const inGroups = yield* Effect.forEach(
      input.groups ?? [],
      group => connections.groupRepositories(workspaceId, connectionId, group, ForgeBindLimit),
      { concurrency: 4 }
    )

    const paths = [...new Set([...input.repositories, ...inGroups.flat().map(repository => repository.fullPath)])]

    if (paths.length === 0) return yield* new BadRequestError('Choose at least one repository or group')

    if (paths.length > ForgeBindLimit)
      return yield* new BadRequestError(
        `Choose at most ${ForgeBindLimit} repositories at a time; this choice holds more`
      )

    const chosen = yield* Effect.forEach(
      paths,
      fullPath => connections.readRepository(workspaceId, connectionId, fullPath),
      { concurrency: 8 }
    )

    const teamId = input.teamId === undefined ? null : (yield* (yield* TeamService).get(input.teamId, workspaceId)).id

    const active = yield* bindings.listActive(workspaceId)
    const bound: RepoBinding[] = []
    const alreadyBound: RepoBinding[] = []

    for (const { repository, checks } of chosen) {
      const existing = active.find(binding => sameRepository(binding, repository))

      if (existing !== undefined) {
        alreadyBound.push(existing)
        continue
      }

      const binding = yield* bindings.create(workspaceId, {
        ...(teamId === null ? undefined : { teamId }),
        provider: repository.provider,
        host: repository.host,
        owner: repository.owner,
        name: repository.name,
        repositoryUrl: repository.repositoryUrl,
        defaultTargetBranch: repository.defaultTargetBranch
      })

      for (const check of checks)
        yield* verifications.approve({
          workspaceId,
          teamId,
          repoBindingId: binding.id,
          check,
          actor: { actorType: 'human', actorId: actor.userId }
        })

      bound.push(binding)
    }

    const first = bound[0]

    if (teamId !== null && first !== undefined) {
      const settings = yield* bindings.getTeamSettings(workspaceId, teamId)

      if (settings.defaultRepoBindingId === undefined)
        yield* bindings.updateTeamSettings(workspaceId, teamId, {
          expectedRevision: settings.revision,
          defaultRepoBindingId: first.id
        })
    }

    return { bound, alreadyBound }
  })
