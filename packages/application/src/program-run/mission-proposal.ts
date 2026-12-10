import { proposalRevisions, proposals } from '@kitman/db'
import { readableVision } from '@kitman/db/team-reader'
import type { MissionProposalDiff } from '@kitman/core'
import { and, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { ApplicationError } from '../errors'
import { deliveryOwnerOf } from '../notifications'
import { type ProgramLease, type StoreContext, requireRunLease } from './shared'

export interface MissionProposalRead {
  readonly proposalId: string
  readonly visionId: string
  readonly status: string
  readonly revision: number
  readonly missionId?: string
  readonly mission: MissionProposalDiff
}

export interface MissionProposalStore {
  /** Checks the lease, and reads one revision of a mission Proposal whose Vision the Run's Delivery Owner sees. */
  readonly missionProposal: (
    lease: ProgramLease,
    read: { readonly proposalId: string; readonly revision: number }
  ) => Effect.Effect<MissionProposalRead, Error>
}

export const missionProposalStore = ({ db }: StoreContext): MissionProposalStore => ({
  missionProposal: (lease, read) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const { run } = yield* requireRunLease(tx, lease)

        const [found] = yield* tx
          .select({
            visionId: proposals.targetId,
            status: proposals.status,
            missionId: proposals.missionId,
            payload: proposalRevisions.payloadJson
          })
          .from(proposals)
          .innerJoin(
            proposalRevisions,
            and(eq(proposalRevisions.proposalId, proposals.id), eq(proposalRevisions.revisionNumber, read.revision))
          )
          .where(
            and(
              eq(proposals.id, read.proposalId),
              eq(proposals.workspaceId, run.workspaceId),
              eq(proposals.targetType, 'mission'),
              readableVision(proposals.targetId, { person: deliveryOwnerOf(run) })
            )
          )
          .limit(1)

        if (found?.payload.mission === undefined || found.visionId === null)
          return yield* new ApplicationError('not_found', 'No such mission Proposal revision')

        return {
          proposalId: read.proposalId,
          visionId: found.visionId,
          status: found.status,
          revision: read.revision,
          ...(found.missionId === null ? undefined : { missionId: found.missionId }),
          mission: found.payload.mission
        }
      })
    )
})
