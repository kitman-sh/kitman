import { toDate, toIso } from '@kitman/core/time'
import { TestFailure } from '@kitman/core/test-failure'
import { type DecisionContent, type Proposal, type ProposalApprovalPolicy } from '@kitman/core'
import { decisions, proposalRevisions, proposals } from '@kitman/db'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { describe, expect, it } from '@effect/vitest'
import type { ActorContext } from '../auth/actor-context'
import { Db } from '../infra/db'
import { DecisionService, DecisionServiceLive } from './decision.service'
import { ProposalService, type ProposalServiceValue } from './proposal.service'
import { WorkspaceAccessService } from './workspace-access.service'

const actor: ActorContext = { actorType: 'human', actorId: 'user-1', userId: 'user-1' }

const policy: ProposalApprovalPolicy = {
  mode: 'require_workspace_owner_or_admin',
  autonomousAgentApprovalAllowed: false,
  deniedViolationCodes: ['autonomous_self_approval']
}

const content: DecisionContent = {
  title: 'Use Decision records',
  decision: 'Store durable choices as first-class Decisions.',
  rationale: 'Decisions need rationale and source traceability separate from Memory.',
  alternatives: ['Store decisions as SessionUpdates only'],
  consequences: ['ContextPack generation can include active Decisions']
}

function proposalRow(): typeof proposals.$inferSelect {
  return {
    id: 'proposal-1',
    workspaceId: 'ws_1',
    teamId: 'team-1',
    taskId: 'task-1',
    targetType: 'decision',
    targetId: 'team-1',
    title: content.title,
    summary: content.decision,
    status: 'approved',
    riskLevel: 'low',
    askerWriting: false,
    approvalPolicyJson: policy,
    proposedByActorType: 'human',
    proposedByActorId: 'user-1',
    delegatedByUserId: null,
    missionId: null,
    pmVisionId: null,
    createdAt: toDate(0),
    updatedAt: toDate(0)
  }
}

function revisionRow(): typeof proposalRevisions.$inferSelect {
  return {
    id: 'revision-1',
    proposalId: 'proposal-1',
    revisionNumber: 1,
    payloadJson: { decision: { operation: 'create', scopeType: 'team', scopeId: 'team-1', ...content } },
    renderedDiffJson: { format: 'summary', title: content.title, summary: content.decision, sections: [], refs: [] },
    riskSummaryJson: { level: 'low', summary: 'Low risk Decision record.', reasons: [] },
    createdByActorType: 'human',
    createdByActorId: 'user-1',
    createdAt: toDate(0)
  }
}

function createDb(input: { readonly insertedDecisions?: (typeof decisions.$inferInsert)[] } = {}) {
  return {
    select: () => ({
      from: <TableType>(table: TableType) => ({
        where: () => ({
          orderBy: () => ({
            limit: () => Effect.succeed(table === proposalRevisions ? [revisionRow()] : [])
          }),
          limit: () =>
            Effect.succeed(table === proposals ? [proposalRow()] : table === proposalRevisions ? [revisionRow()] : [])
        })
      })
    }),
    insert: <TableType>(table: TableType) => {
      expect(table).toBe(decisions)

      return {
        values: (values: typeof decisions.$inferInsert) => ({
          returning: () => {
            input.insertedDecisions?.push(values)

            return Effect.succeed([
              { ...values, createdAt: values.createdAt ?? toDate(0), updatedAt: values.updatedAt ?? toDate(0) }
            ])
          }
        })
      }
    },
    update: () => ({
      set: () => ({
        where: () => ({ returning: () => Effect.succeed([]) })
      })
    }),
    transaction: <A>(run: <TxType>(tx: TxType) => Effect.Effect<A, Error>) => run(createDb(input))
  }
}

function createService(input: { readonly db: unknown; readonly proposals?: Proposal[] }) {
  const proposalService: ProposalServiceValue = {
    list: () => Effect.fail(new TestFailure({ message: 'not used' })),
    listForWorkspace: () => Effect.fail(new TestFailure({ message: 'not used' })),
    get: () => Effect.fail(new TestFailure({ message: 'not used' })),
    propose: (_actor, proposalInput) =>
      Effect.sync(() => {
        const proposal: Proposal = {
          id: 'proposal-1',
          workspaceId: proposalInput.workspaceId,
          ...(proposalInput.teamId === undefined ? undefined : { teamId: proposalInput.teamId }),
          ...(proposalInput.taskId === undefined ? undefined : { taskId: proposalInput.taskId }),
          target: proposalInput.target,
          title: proposalInput.title,
          summary: proposalInput.summary,
          status: 'proposed',
          riskLevel: proposalInput.riskLevel,
          approvalPolicy: proposalInput.approvalPolicy,
          proposedByActorType: 'human',
          proposedByActorId: 'user-1',
          createdAt: toIso(0),
          updatedAt: toIso(0)
        }

        input.proposals?.push(proposal)

        return proposal
      }),
    amend: () => Effect.fail(new TestFailure({ message: 'not used' })),
    comment: () => Effect.fail(new TestFailure({ message: 'not used' })),
    recordCheck: () => Effect.fail(new TestFailure({ message: 'not used' })),
    approve: () => Effect.fail(new TestFailure({ message: 'not used' })),
    reject: () => Effect.fail(new TestFailure({ message: 'not used' })),
    apply: () => Effect.fail(new TestFailure({ message: 'not used' })),
    applyMission: () => Effect.fail(new TestFailure({ message: 'not used' })),
    requireMissionProposalVisible: () => Effect.fail(new TestFailure({ message: 'not used' })),
    listForVision: () => Effect.fail(new TestFailure({ message: 'not used' })),
    proposeMission: () => Effect.fail(new TestFailure({ message: 'not used' })),
    reviseMission: () => Effect.fail(new TestFailure({ message: 'not used' })),
    revert: () => Effect.fail(new TestFailure({ message: 'not used' })),
    decision: () => Effect.fail(new TestFailure({ message: 'not used' })),
    decide: () => Effect.fail(new TestFailure({ message: 'not used' })),
    messages: () => Effect.fail(new TestFailure({ message: 'not used' })),
    reply: () => Effect.fail(new TestFailure({ message: 'not used' }))
  }

  const context = Context.empty().pipe(
    // SAFETY: test double; only the members this test exercises are provided.
    Context.add(Db, input.db as never),
    Context.add(ProposalService, ProposalService.of(proposalService)),
    Context.add(
      WorkspaceAccessService,
      WorkspaceAccessService.of({
        requireWorkspaceMember: () => Effect.succeed({ workspaceRole: 'admin' })
      })
    )
  )

  return Effect.runPromise(DecisionService.pipe(Effect.provide(DecisionServiceLive), Effect.provide(context)))
}

describe('DecisionServiceLive', () => {
  it.effect('proposes a Decision create change through the Proposal spine', () =>
    Effect.gen(function* () {
      const createdProposals: Proposal[] = []
      const service = yield* Effect.promise(() => createService({ db: createDb(), proposals: createdProposals }))

      const proposal = yield* service.proposeCreate(actor, {
        workspaceId: 'ws_1',
        teamId: 'team-1',
        taskId: 'task-1',
        scopeType: 'team',
        scopeId: 'team-1',
        decision: content,
        approvalPolicy: policy
      })

      expect(proposal.target).toMatchObject({ type: 'decision', scopeType: 'team', scopeId: 'team-1' })
      expect(createdProposals[0]?.title).toBe(content.title)
    })
  )

  it.effect('applies an approved Decision proposal into a Decision row', () =>
    Effect.gen(function* () {
      const insertedDecisions: (typeof decisions.$inferInsert)[] = []
      const service = yield* Effect.promise(() => createService({ db: createDb({ insertedDecisions }) }))

      const decision = yield* service.applyProposal(actor, 'proposal-1')

      expect(decision).toMatchObject({
        title: content.title,
        status: 'active',
        sourceProposalId: 'proposal-1',
        sourceTaskId: 'task-1'
      })
      expect(insertedDecisions[0]).toMatchObject({
        scopeType: 'team',
        scopeId: 'team-1',
        decision: content.decision
      })
    })
  )
})
