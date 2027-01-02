import {
  buildCommandName,
  deployCommandName,
  type CommandRepository,
  type ForgeAccessPurpose,
  type FurtherRepository,
  type HeldRepository
} from '@kitman/core'
import { currentDate } from '@kitman/core/time'
import { repoBindings, runVerifications, runs, stepAttempts, teams, workUnits } from '@kitman/db'
import { experimentStepPrefix } from '@kitman/db/runs-below'
import { and, eq, notExists, or, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { ApplicationError } from '../errors'
import { heldLeaseWhere } from '../lease'
import { leaseHolderServes, runnerServesRepository } from '../runner-eligibility'
import { workflowsGrantedIn } from './refused-push'
import { claimOf, requireLease, type ProgramLease, type StoreContext } from './shared'

type RepoBindingRow = typeof repoBindings.$inferSelect

export interface ForgeAccessStore {
  /**
   * The RepoBinding of the Work Unit `lease` holds, or with `repository` that one of the further repositories
   * `commandRepositories` recorded for it. Fails with `stale_lease` when it holds none, and with `capability_denied`
   * when the Work Unit's checkout, or its command's access to `repository`, does not allow `purpose`; a Step that
   * captures or was given a Surface may always `fetch`.
   */
  readonly leasedRepository: (
    lease: ProgramLease,
    purpose: ForgeAccessPurpose,
    repository?: string
  ) => Effect.Effect<RepoBindingRow, Error>
  /** Whether a person allowed the Run of Work Unit `workUnitId` to push workflow files. */
  readonly workflowsGranted: (workUnitId: string) => Effect.Effect<boolean, Error>
  /**
   * Records the `listed` further repositories of the command the held verification runs, in place of any recorded
   * before. Fails, naming it, for one that is not bound in the Workspace where the Runner serves it, is a private
   * Team's other than the Run's, or that `connected` answers no connection reaches.
   */
  readonly commandRepositories: (
    lease: ProgramLease,
    listed: readonly FurtherRepository[],
    connected: (binding: RepoBindingRow) => Effect.Effect<boolean, Error>
  ) => Effect.Effect<readonly HeldRepository[], Error>
  /**
   * The Workspace and Team whose Registry Connections the held `build` command may push images with. Fails with
   * `capability_denied` for every other command, and for checks.
   */
  readonly imageBuild: (
    lease: ProgramLease
  ) => Effect.Effect<{ readonly workspaceId: string; readonly teamId?: string }, Error>
}

const refused = (message: string) => new ApplicationError('capability_denied', message)

/** The command a verification runs: a `command` Step's, or `deploy` for a `deploy` Step. */
const commandOf = ({
  commandJson,
  deployJson
}: Pick<typeof runVerifications.$inferSelect, 'commandJson' | 'deployJson'>) =>
  commandJson?.run ?? (deployJson === null ? undefined : deployCommandName)

export const forgeAccessStore = ({ db }: StoreContext): ForgeAccessStore => {
  /** An active RepoBinding Runner `runnerId` serves, of no private Team but `teamId`, that of the Run it works for. */
  const usableBy = ({ runnerId, teamId }: { readonly runnerId: string; readonly teamId: string | null }) =>
    and(
      eq(repoBindings.status, 'active'),
      runnerServesRepository(runnerId, repoBindings),
      or(
        teamId === null ? undefined : eq(repoBindings.teamId, teamId),
        notExists(
          db
            .select({ id: teams.id })
            .from(teams)
            .where(and(eq(teams.id, repoBindings.teamId), eq(teams.visibility, 'private')))
        )
      )
    )

  /** The RepoBindings of the Workspace that `name`, with or without a host, names and the command may use. */
  const boundAs = (workspaceId: string, holder: Parameters<typeof usableBy>[0], name: string) =>
    db
      .select()
      .from(repoBindings)
      .where(
        and(
          eq(repoBindings.workspaceId, workspaceId),
          usableBy(holder),
          sql`lower(${name}) in (
            lower(${repoBindings.owner} || '/' || ${repoBindings.name}),
            lower(${repoBindings.host} || '/' || ${repoBindings.owner} || '/' || ${repoBindings.name})
          )`
        )
      )

  const furtherRepository = (
    held: {
      readonly repositories: readonly CommandRepository[] | null
      readonly runnerId: string
      readonly teamId: string | null
    },
    purpose: ForgeAccessPurpose,
    repository: string
  ) =>
    Effect.gen(function* () {
      const listed = held.repositories?.find(entry => entry.repository === repository)

      if (listed === undefined) return yield* refused(`This Work Unit runs no command that may use ${repository}`)

      if (purpose === 'agent') return yield* refused(`A command has no agent to use ${repository}`)

      if (purpose === 'push' && listed.access !== 'push')
        return yield* refused(`The command may only read ${repository}`)

      const [binding] = yield* db
        .select()
        .from(repoBindings)
        .where(and(eq(repoBindings.id, listed.repoBindingId), usableBy(held)))

      return binding ?? (yield* refused(`${repository} is no longer bound in the Workspace for this Run`))
    })

  return {
    leasedRepository: (lease, purpose, repository) =>
      Effect.gen(function* () {
        const [held] = yield* db
          .select({
            kind: workUnits.kind,
            stepCheckout: stepAttempts.checkout,
            usesSurface: sql<boolean>`${stepAttempts.captureJson} IS NOT NULL
              OR coalesce(jsonb_array_length(${stepAttempts.launchJson} -> 'surfaces'), 0) > 0`,
            stepDeferredName: stepAttempts.deferredName,
            commandBranch: sql<string | null>`${runVerifications.commandJson} ->> 'branch'`,
            train: runVerifications.trainJson,
            repositories: runVerifications.repositoriesJson,
            teamId: runs.teamId,
            repoBinding: repoBindings
          })
          .from(workUnits)
          .innerJoin(runs, eq(runs.id, workUnits.runId))
          .leftJoin(stepAttempts, eq(stepAttempts.id, workUnits.id))
          .leftJoin(runVerifications, eq(runVerifications.id, workUnits.id))
          .leftJoin(
            repoBindings,
            eq(repoBindings.id, sql`coalesce(${stepAttempts.repoBindingId}, ${runVerifications.repoBindingId})`)
          )
          .where(
            and(
              eq(workUnits.id, lease.workUnitId),
              sql`${workUnits.status} = 'active'`,
              heldLeaseWhere(workUnits, claimOf(lease), yield* currentDate),
              leaseHolderServes(workUnits)
            )
          )
          .limit(1)

        if (held === undefined)
          return yield* new ApplicationError('stale_lease', 'The Runner does not hold this Work Unit')

        if (repository !== undefined)
          return yield* furtherRepository(
            { repositories: held.repositories, runnerId: lease.leaseOwnerId, teamId: held.teamId },
            purpose,
            repository
          )

        // A verification only reads, unless its command's change goes to the Run's branch or it pushes a train.
        const verificationCheckout = held.commandBranch === null && held.train === null ? 'read' : 'write'
        // A Surface comes up from a checkout of its own, which a Step without one still has to fetch.
        const stepCheckout = held.stepCheckout === 'none' && held.usesSurface ? 'read' : held.stepCheckout
        const checkout = held.kind === 'verification' ? verificationCheckout : stepCheckout

        if (held.repoBinding === null || (checkout !== 'read' && checkout !== 'write'))
          return yield* refused('This Work Unit has no repository checkout')

        const isSideAttempt = held.stepDeferredName?.startsWith(experimentStepPrefix) === true

        if (isSideAttempt && purpose === 'push')
          return yield* refused('An Experiment side attempt cannot push to a repository')

        if (isSideAttempt && purpose === 'agent')
          return yield* refused('An Experiment side attempt cannot receive a forge token with write scope')

        if (purpose === 'agent' && held.kind !== 'agent_step') return yield* refused('This Work Unit runs no agent')

        if (purpose === 'push' && checkout !== 'write')
          return yield* refused('This Work Unit has a read checkout, so it cannot push')

        return held.repoBinding
      }),
    workflowsGranted: workUnitId =>
      Effect.gen(function* () {
        const [unit] = yield* db.select({ runId: workUnits.runId }).from(workUnits).where(eq(workUnits.id, workUnitId))

        return unit !== undefined && unit.runId !== null && (yield* workflowsGrantedIn(db, unit.runId))
      }),
    imageBuild: lease =>
      db.transaction(tx =>
        Effect.gen(function* () {
          yield* requireLease(tx, lease, 'verification')

          const [verification] = yield* tx
            .select({
              workspaceId: runVerifications.workspaceId,
              commandJson: runVerifications.commandJson,
              deployJson: runVerifications.deployJson,
              teamId: runs.teamId
            })
            .from(runVerifications)
            .innerJoin(runs, eq(runs.id, runVerifications.runId))
            .where(eq(runVerifications.id, lease.workUnitId))

          if (verification === undefined || commandOf(verification) !== buildCommandName)
            return yield* refused(`Only the command ${buildCommandName} may push images with a Registry Connection`)

          const { workspaceId, teamId } = verification

          return { workspaceId, ...(teamId === null ? undefined : { teamId }) }
        })
      ),
    commandRepositories: (lease, listed, connected) =>
      Effect.gen(function* () {
        const [verification] = yield* db
          .select({
            workspaceId: runVerifications.workspaceId,
            commandJson: runVerifications.commandJson,
            deployJson: runVerifications.deployJson,
            teamId: runs.teamId
          })
          .from(runVerifications)
          .innerJoin(runs, eq(runs.id, runVerifications.runId))
          .where(eq(runVerifications.id, lease.workUnitId))

        const command = verification === undefined ? undefined : commandOf(verification)

        if (verification === undefined || command === undefined)
          return yield* refused('Only a command may use further repositories')

        const found = yield* Effect.forEach(
          listed.filter(entry => entry.command === command),
          ({ repository, access }) =>
            Effect.gen(function* () {
              const [binding, ...others] = yield* boundAs(
                verification.workspaceId,
                { runnerId: lease.leaseOwnerId, teamId: verification.teamId },
                repository
              )

              if (binding === undefined)
                return yield* refused(
                  `${repository}, which the command ${command} uses, is not bound in this Workspace where this Runner and the Run's Team may use it`
                )

              if (others.length > 0)
                return yield* refused(
                  `${repository}, which the command ${command} uses, is bound more than once: name one of ${[binding, ...others].map(each => `${each.host}/${each.owner}/${each.name}`).join(', ')}`
                )

              if (!(yield* connected(binding)))
                return yield* refused(
                  `No connection of this Workspace reaches ${repository} at ${binding.host}, which the command ${command} uses`
                )

              return { repository, access, binding }
            })
        )

        const twice = found.find(
          (entry, index) => found.findIndex(other => other.binding.id === entry.binding.id) !== index
        )

        if (twice !== undefined)
          return yield* refused(`The command ${command} lists ${twice.repository} twice, with and without its host`)

        yield* db.transaction(tx =>
          Effect.gen(function* () {
            yield* requireLease(tx, lease, 'verification')
            yield* tx
              .update(runVerifications)
              .set({
                repositoriesJson: found.map(({ repository, access, binding }) => ({
                  repository,
                  access,
                  repoBindingId: binding.id
                }))
              })
              .where(eq(runVerifications.id, lease.workUnitId))
          })
        )

        return found.map(({ repository, access, binding: { provider, host, owner, name } }) => ({
          repository,
          access,
          provider,
          host,
          owner,
          name
        }))
      })
  }
}
