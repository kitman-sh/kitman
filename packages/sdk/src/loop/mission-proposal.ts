import { MissionProposalDiff } from '@kitman/core/proposal'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { defineStep } from './host-step'

/** One revision of a mission Proposal, the durable source of its Mission's scope, rationale and Team. */
export const MissionProposalRead = Schema.Struct({
  proposalId: Schema.String,
  visionId: Schema.String,
  status: Schema.String,
  revision: Schema.Int,
  /** The Mission applying it created. */
  missionId: Schema.optionalKey(Schema.String),
  mission: MissionProposalDiff
})

export type MissionProposalRead = typeof MissionProposalRead.Type

export const ProposalStep = defineStep({
  id: 'proposal',
  kind: 'proposal',
  capability: undefined,
  request: Schema.Struct({ proposalId: Schema.String, revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)) }),
  result: MissionProposalRead,
  double: ({ proposalId, revision }) =>
    Effect.succeed({
      proposalId,
      visionId: 'vision',
      status: 'applied',
      revision,
      mission: {
        name: 'Mission',
        promise: 'Its Promise.',
        scope: { in: [], out: [] },
        rationale: 'Its rationale.',
        measureIds: [],
        rank: 1,
        teamId: 'team'
      }
    })
})

/**
 * Reads revision `revision` of the mission Proposal `proposalId`, as it was proposed: the Mission's name, Promise,
 * scope in and out, rationale, measures, rank and Team. It fails when the Run's Delivery Owner cannot see its Vision.
 */
export const proposal = (name: string, proposalId: string, revision: number) =>
  ProposalStep.step(name, { proposalId, revision })
