import { CitedProposalAccess } from '@kitman/application'
import type { DecisionRef } from '@kitman/core'
import { proposals, questions, runs } from '@kitman/db'
import { readableRun } from '@kitman/db/team-reader'
import { and, eq, isNotNull, or } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import { teamReaderOf, type ActorContext } from '../auth/actor-context'
import { InternalError, NotFoundError } from '../http-error'
import type { DbValue } from '../infra/db'
import { requireShown } from './cited-proposal-visibility'
import { ForgeContentAccess } from './forge-content-access.service'
import { readableMissionProposal } from './mission-proposal-visibility'
import { requireTeamContentAccessForActor, type WorkspaceAccessServiceValue } from './workspace-access.service'

/** Refuses an actor who may not see the decision: a Question as its Run's read does, a Proposal as its own read does. */
export const decisionAccess = (
  db: DbValue,
  workspaceAccess: Pick<WorkspaceAccessServiceValue, 'requireWorkspaceMember'>
) =>
  Effect.gen(function* () {
    const cited = yield* Effect.serviceOption(CitedProposalAccess)
    const forgeContent = yield* Effect.serviceOption(ForgeContentAccess)

    const questionTeam = (actor: ActorContext, workspaceId: string, id: string) =>
      Effect.gen(function* () {
        const [question] = yield* db
          .select({ teamId: runs.teamId })
          .from(questions)
          .innerJoin(runs, eq(runs.id, questions.runId))
          .where(
            and(
              eq(questions.id, id),
              eq(questions.workspaceId, workspaceId),
              or(isNotNull(runs.taskId), readableRun(teamReaderOf(actor)))
            )
          )
          .limit(1)

        if (question === undefined) return yield* new NotFoundError('Question not found')

        return question.teamId
      })

    const proposalTeam = (actor: ActorContext, workspaceId: string, id: string) =>
      Effect.gen(function* () {
        const [proposal] = yield* db
          .select({ teamId: proposals.teamId, targetType: proposals.targetType })
          .from(proposals)
          .where(
            and(
              eq(proposals.id, id),
              eq(proposals.workspaceId, workspaceId),
              readableMissionProposal(teamReaderOf(actor))
            )
          )
          .limit(1)

        if (proposal === undefined) return yield* new NotFoundError('Proposal not found')

        if (Option.isNone(cited) || Option.isNone(forgeContent))
          return yield* new InternalError({ message: 'Proposal decisions are not available' })

        yield* requireShown(actor, workspaceId, { kind: 'proposal', id }).pipe(
          Effect.provideService(CitedProposalAccess, cited.value),
          Effect.provideService(ForgeContentAccess, forgeContent.value)
        )

        // A mission Proposal's Team is where its Mission would go; its Vision alone decides who sees it.
        return proposal.targetType === 'mission' ? null : proposal.teamId
      })

    return (actor: ActorContext, workspaceId: string, decision: DecisionRef) =>
      Effect.gen(function* () {
        yield* workspaceAccess.requireWorkspaceMember(actor, workspaceId)

        const teamId = yield* decision.ref === 'question'
          ? questionTeam(actor, workspaceId, decision.id)
          : proposalTeam(actor, workspaceId, decision.id)

        yield* requireTeamContentAccessForActor(workspaceAccess, actor, { workspaceId, teamId })
      })
  })
