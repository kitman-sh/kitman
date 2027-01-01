import type { SshAgentState, UnusableSshAgent } from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import { currentDate } from '@kitman/core/time'
import { repoBindings, type runs } from '@kitman/db'
import { and, eq, ne, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { KitmanDbValue } from './db'
import type { Transaction } from './program-journal'
import { runnerServesRepository } from './runner-eligibility'
import { ableRunners, onlineRunnersOf, verificationNeed, type OnlineRunner } from './runner-fit'

/**
 * Keeps whether the repository's `deploy` command needs its Runner's SSH agent, as a Runner read it in the Repository
 * Profile at the head of the default target branch; any other branch says nothing about it.
 */
export const recordDeployNeedsSshAgent = (
  db: KitmanDbValue,
  read: { readonly repoBindingId: string; readonly needed: boolean; readonly branch?: string | undefined }
) =>
  read.branch === undefined
    ? Effect.void
    : Effect.asVoid(
        db
          .update(repoBindings)
          .set({ deployNeedsSshAgent: read.needed })
          .where(
            and(
              eq(repoBindings.id, read.repoBindingId),
              eq(repoBindings.defaultTargetBranch, read.branch),
              ne(repoBindings.deployNeedsSshAgent, read.needed)
            )
          )
      )

const isUnusable = (state: SshAgentState | undefined): state is UnusableSshAgent['state'] =>
  state === 'empty' || state === 'unreachable'

type Binding = typeof repoBindings.$inferSelect

/** The Runners `target` names, as its deploy's claim reads them; null when it names none. */
const runnersNamed = (tx: Transaction, binding: Binding, target: string) =>
  Effect.gen(function* () {
    const ids = binding.deployTargetRunnersJson[target]

    if (ids === undefined) return null

    const named = yield* Effect.forEach(ids, id =>
      Effect.map(
        tx
          .select({ serves: sql<boolean>`${runnerServesRepository(id, repoBindings)}` })
          .from(repoBindings)
          .where(eq(repoBindings.id, binding.id)),
        ([row]) => ({ id, name: id, serves: row?.serves === true })
      )
    )

    return { target, runners: named }
  })

/**
 * The online Runners that may take the Run's deploy to `target` and whose SSH agent it cannot use; none where the
 * repository's deploy does not need one. A Runner with no SSH agent may hold its key in a file, so it is not listed.
 */
export const unusableDeploySshAgents = (
  tx: Transaction,
  run: typeof runs.$inferSelect,
  binding: Binding,
  target: string
) =>
  Effect.gen(function* () {
    if (!binding.deployNeedsSshAgent) return []

    const requester = run.triggerJson.metadata?.requestedByUserId
    const requestedByUserId = RuntimeType.isString(requester) ? requester : null

    const online = yield* onlineRunnersOf(tx, {
      workspaceId: run.workspaceId,
      teamIds: run.teamId === null ? [] : [run.teamId],
      now: yield* currentDate
    })

    const need = verificationNeed({
      deploy: false,
      deployCommand: true,
      deployScriptFound: true,
      measure: false,
      resolve: false,
      versions: false,
      compare: false,
      profileChange: false,
      releaseBuild: false,
      command: true,
      profile: false,
      heldWork: false,
      profileOnly: false,
      surfaces: false,
      resourceClass: 'compute',
      requestedByUserId,
      verificationPlatform: binding.projectPlatform,
      buildPlatform: null,
      emulatesBuild: false,
      runSandbox: null,
      namedDeploy: yield* runnersNamed(tx, binding, target),
      outOfMemory: null
    })

    return ableRunners(online, { teamId: run.teamId, requestedByUserId, heldFor: null, heldIn: null }, need).flatMap(
      ({ name, capabilities: { sshAgent } }: OnlineRunner): readonly UnusableSshAgent[] =>
        isUnusable(sshAgent) ? [{ runner: name, state: sshAgent }] : []
    )
  })
