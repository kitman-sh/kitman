import type { ExperimentOwner } from '@kitman/core'
import { currentDate } from '@kitman/core/time'
import { experiments } from '@kitman/db'
import { and, eq, isNull } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { KitmanDbValue } from './db'
import { ApplicationError, ApplicationNotFoundError } from './errors'
import {
  openExperimentProposalIn,
  type ExperimentProposalActor,
  type OpenExperimentProposalResult
} from './experiment-proposal-writer'
import { computeExperimentVerdictsIn, toExperimentRow } from './experiment-verdicts'

const ownerWhere = (owner: ExperimentOwner) =>
  and(
    eq(experiments.workspaceId, owner.workspaceId),
    owner.teamId === undefined ? isNull(experiments.teamId) : eq(experiments.teamId, owner.teamId)
  )

/**
 * Opens a Proposal (`model_profile` or `agent_rule`) by hand for the named arm of an Experiment.
 * Works for any arm; when the arm does not qualify, the Proposal body explicitly says so and names
 * the disqualifying measures.
 */
export const proposeExperimentArm = (
  db: KitmanDbValue,
  owner: ExperimentOwner,
  experimentId: string,
  input: {
    readonly arm: string
    readonly actor: ExperimentProposalActor
    readonly now?: Date | undefined
  }
): Effect.Effect<OpenExperimentProposalResult, Error> =>
  Effect.gen(function* () {
    const now = input.now ?? (yield* currentDate)

    const [row] = yield* db
      .select()
      .from(experiments)
      .where(and(ownerWhere(owner), eq(experiments.id, experimentId), isNull(experiments.deletedAt)))
      .limit(1)

    if (row === undefined) {
      return yield* new ApplicationNotFoundError(`Experiment "${experimentId}" not found`)
    }

    const experiment = toExperimentRow(row)

    if (!experiment.arms.some(arm => arm.name === input.arm)) {
      return yield* new ApplicationError(
        'experiment_invalid',
        `Arm "${input.arm}" does not exist on Experiment "${experiment.name}".`
      )
    }

    const computed = yield* computeExperimentVerdictsIn(db, owner, row)

    return yield* db.transaction(tx =>
      openExperimentProposalIn(tx, {
        owner,
        experiment,
        armName: input.arm,
        verdicts: computed.verdicts,
        source: 'manual',
        actor: input.actor,
        now
      })
    )
  })
