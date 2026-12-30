import {
  deployCommandName,
  redactCredentials,
  type FurtherRepository,
  type ReleasedDeploy,
  type ReleasedTag,
  type VerificationWorkUnit,
  type WorkUnitFailureClass
} from '@kitman/core'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as Predicate from 'effect/Predicate'
import type { RunCheckouts } from './agent-step-executor'
import { approvedCommand, CommandRepositoryRefused, listedNames, type ApprovedCommand } from './command-repositories'
import {
  approvedNetwork,
  profileAtHead,
  profileAtHeadOf,
  profileRepositories,
  repositoryCommand,
  type RepositoryCommandLine,
  type RepositoryNetwork
} from './repository-profile'

/** A deploy whose released tags do not allow it: nothing of it ran. */
export class DeployRefused extends Data.TaggedError('DeployRefused')<{ readonly message: string }> {}

/** Why a command that did not start failed its Step. */
export type NotStarted = { readonly failed: string; readonly failureClass?: WorkUnitFailureClass }

export const refusedToStart = (refusal: DeployRefused) =>
  Effect.succeed<NotStarted>({ failed: redactCredentials(refusal.message), failureClass: refusal._tag })

/** Why a command that could not be set up did not start; a `released` deploy refused its further repositories is refused. */
const setupFailed = (
  failed: string,
  error: { readonly message: string },
  released: ReleasedDeploy | undefined
): NotStarted => ({
  failed: redactCredentials(`${failed}: ${error.message}`),
  ...(released !== undefined && error instanceof CommandRepositoryRefused
    ? { failureClass: 'DeployRefused' }
    : undefined)
})

/**
 * Fails a command that could not be set up, saying `failed` and why. One whose repository could not be fetched keeps
 * its `ForgeUnreachable`, for Kitman to offer it again.
 */
export const failedSetup =
  (failed: string, released: ReleasedDeploy | undefined) =>
  <E extends { readonly message: string }>(error: E) =>
    Predicate.isTagged(error, 'ForgeUnreachable')
      ? Effect.fail(error)
      : Effect.succeed(setupFailed(failed, error, released))

const requireUnmoved = (work: VerificationWorkUnit, { tag, revision }: ReleasedTag, checkouts: RunCheckouts) =>
  Effect.gen(function* () {
    const commit = yield* checkouts.tagCommit(work.repoBinding, tag)

    if (commit === undefined)
      return yield* new DeployRefused({
        message: `${tag} was released at ${revision}, and the repository has no such tag any more, so nothing ran`
      })

    if (commit !== revision)
      return yield* new DeployRefused({
        message: `${tag} was moved since its Release: it was released at ${revision} and now names ${commit}, so nothing ran`
      })
  })

const covers = (approved: FurtherRepository, listed: FurtherRepository) =>
  approved.repository.toLowerCase() === listed.repository.toLowerCase() &&
  (approved.access === listed.access || approved.access === 'push')

/**
 * What a merge to the default branch approved of the further repositories the tag lists for its `line`: each of them,
 * since a command never gets one no merge approved.
 */
const approvedAtTag = (
  work: VerificationWorkUnit,
  tag: string,
  line: RepositoryCommandLine,
  listed: readonly FurtherRepository[],
  network: RepositoryNetwork,
  checkouts: RunCheckouts
) =>
  Effect.gen(function* () {
    const branch = work.repoBinding.defaultTargetBranch

    const noLongerAllowed = (entries: readonly FurtherRepository[]) =>
      new DeployRefused({
        message: `${tag} lists ${entries.map(entry => `${entry.repository} (${entry.access})`).join(', ')} for its deploy command, which the default branch ${branch} no longer allows it, so nothing ran`
      })

    const { listed: approved } = yield* approvedCommand(work, deployCommandName, listed, checkouts).pipe(
      Effect.catchTags({
        CommandRepositoryRefused: () => Effect.fail(noLongerAllowed(listed)),
        RepositoryConfigInvalid: error =>
          Effect.fail(
            new DeployRefused({
              message: `What the default branch ${branch} allows the deploy command of ${tag} could not be read, so nothing ran. The reason: ${error.message}`
            })
          )
      })
    )

    const unapproved = listed.filter(entry => !approved.some(known => covers(known, entry)))

    if (unapproved.length > 0) return yield* noLongerAllowed(unapproved)

    return { line, listed, network, uses: listedNames(listed), branch } satisfies ApprovedCommand
  })

/**
 * The `deploy` command as the tag that supplies the script has it, never as a branch does, once both tags still name the
 * commits they were released at; no `line` when that tag gives no such command.
 */
export const releasedDeployCommand = (
  work: VerificationWorkUnit,
  { deployed, script }: ReleasedDeploy,
  checkouts: RunCheckouts
) =>
  Effect.gen(function* () {
    yield* Effect.forEach(
      script.tag === deployed.tag ? [deployed] : [deployed, script],
      released => requireUnmoved(work, released, checkouts),
      { discard: true }
    )

    const { read, line } = yield* profileAtHeadOf(work, checkouts, script.tag, script.revision).pipe(
      Effect.flatMap(({ read }) => Effect.map(repositoryCommand(read, deployCommandName), line => ({ read, line }))),
      Effect.catchTag('RepositoryConfigInvalid', error =>
        Effect.fail(
          new DeployRefused({
            message: `The deploy command could not be read at ${script.tag}, so nothing ran. A person can deploy ${deployed.tag} again with a newer released tag as \`scriptTag\`, whose script then deploys it. The reason: ${error.message}`
          })
        )
      )
    )

    const network = yield* approvedNetwork(work, checkouts, read)
    const listed = profileRepositories(read, deployCommandName)

    return {
      line,
      network,
      platform: profileAtHead(read, script.tag).platform,
      approved:
        line === undefined || listed.length === 0
          ? undefined
          : yield* approvedAtTag(work, script.tag, line, listed, network, checkouts)
    }
  })
