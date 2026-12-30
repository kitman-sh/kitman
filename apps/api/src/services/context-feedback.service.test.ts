import { toDate } from '@kitman/core/time'
import { TestFailure } from '@kitman/core/test-failure'
import * as Cause from 'effect/Cause'
import type { ContextRelevanceFeedbackCreate, Proposal } from '@kitman/core'
import { contextFeedback, contextPacks, stepAttempts, teams, workSessions } from '@kitman/db'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { describe, expect, it } from '@effect/vitest'
import type { ActorContext } from '../auth/actor-context'
import { Db } from '../infra/db'
import { ProposalService, type ProposalCreateInput } from './proposal.service'
import { ContextFeedbackService, ContextFeedbackServiceLive } from './context-feedback.service'
import { WorkspaceAccessService } from './workspace-access.service'

const actor: ActorContext = {
  actorType: 'delegated_agent',
  actorId: 'agent-1',
  delegatedByUserId: 'user-1',
  toolName: 'OpenCode'
}

type TeamRow = { readonly id: string; readonly workspaceId: string; readonly name: string }

const teamRow = (overrides: Partial<TeamRow> = {}): TeamRow => ({
  id: 'team-1',
  workspaceId: 'ws_1',
  name: 'Team One',
  ...overrides
})

const contextPackRow = (
  overrides: Partial<typeof contextPacks.$inferSelect> = {}
): typeof contextPacks.$inferSelect => ({
  id: 'context-pack-1',
  workspaceId: 'ws_1',
  teamId: 'team-1',
  taskId: 'task-1',
  mode: 'implementation',
  contentMarkdown: '# Context',
  launchBriefJson: { mode: 'implementation', taskTitle: 'Task', teamName: 'Team One', summary: 'Summary.' },
  contextIndexJson: [],
  retrievalRefsJson: [],
  relevanceSummaryJson: { included: [], omitted: [], notes: [] },
  budgetJson: { maxMarkdownChars: 100000, markdownChars: 9, indexedItemCount: 0, retrievalRefCount: 0 },
  includedKitIdsJson: [],
  includedMemoryIdsJson: [],
  includedDecisionIdsJson: [],
  includedProposalIdsJson: [],
  includedSessionIdsJson: [],
  createdByActorType: 'human',
  createdByActorId: 'user-1',
  createdAt: toDate(0),
  ...overrides
})

const proposal: Proposal = {
  id: 'proposal-1',
  workspaceId: 'ws_1',
  teamId: 'team-1',
  taskId: 'task-1',
  target: { type: 'memory', scopeType: 'task', scopeId: 'task-1' },
  title: 'Add missing team memory',
  summary: 'Capture missing convention.',
  status: 'proposed',
  riskLevel: 'low',
  approvalPolicy: {
    mode: 'require_other_team_member',
    requireDifferentApprover: true,
    autonomousAgentApprovalAllowed: false,
    deniedViolationCodes: []
  },
  proposedByActorType: 'delegated_agent',
  proposedByActorId: 'agent-1',
  delegatedByUserId: 'user-1',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z'
}

function createDb(inserted: (typeof contextFeedback.$inferInsert)[]) {
  return {
    select: () => ({
      from: <TableType>(table: TableType) => ({
        where: () => ({
          limit: () => {
            if (table === contextPacks) return Effect.succeed([contextPackRow()])

            if (table === teams) return Effect.succeed([teamRow()])

            if (table === workSessions) return Effect.succeed([{ id: 'session-1', taskId: 'task-1', teamId: 'team-1' }])

            if (table === stepAttempts)
              return Effect.succeed([{ id: 'step-attempt-1', taskId: 'task-1', teamId: 'team-1' }])

            return Effect.succeed([])
          }
        })
      })
    }),
    insert: <TableType>(table: TableType) => {
      expect(table).toBe(contextFeedback)

      return {
        values: (values: typeof contextFeedback.$inferInsert) => ({
          returning: () => {
            inserted.push(values)

            return Effect.succeed([{ ...values, createdAt: values.createdAt ?? toDate(0) }])
          }
        })
      }
    },
    update: <TableType>(table: TableType) => {
      expect(table).toBe(contextFeedback)

      return {
        set: (values: Partial<typeof contextFeedback.$inferInsert>) => ({
          where: () => ({
            returning: () => {
              const current = inserted[0]

              if (current === undefined) return Effect.succeed([])
              const updated = { ...current, ...values, createdAt: current.createdAt ?? toDate(0) }
              inserted[0] = updated

              return Effect.succeed([updated])
            }
          })
        })
      }
    }
  }
}

function createService(
  input: {
    readonly inserted?: (typeof contextFeedback.$inferInsert)[]
    readonly proposalCalls?: ProposalCreateInput[]
  } = {}
) {
  const context = Context.empty().pipe(
    // SAFETY: test double; only the members this test exercises are provided.
    Context.add(Db, createDb(input.inserted ?? []) as never),
    Context.add(
      WorkspaceAccessService,
      WorkspaceAccessService.of({
        requireWorkspaceMember: () => Effect.succeed({})
      })
    ),
    Context.add(
      ProposalService,
      ProposalService.of({
        list: () => Effect.fail(new TestFailure({ message: 'not used' })),
        listForWorkspace: () => Effect.fail(new TestFailure({ message: 'not used' })),
        get: () => Effect.fail(new TestFailure({ message: 'not used' })),
        propose: (_actor, proposalInput) =>
          Effect.sync(() => {
            input.proposalCalls?.push(proposalInput)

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
      })
    )
  )

  return Effect.runPromise(
    ContextFeedbackService.pipe(Effect.provide(ContextFeedbackServiceLive), Effect.provide(context))
  )
}

describe('ContextFeedbackServiceLive', () => {
  it.effect('records ContextPack feedback tied to Task, Session, and StepAttempt context', () =>
    Effect.gen(function* () {
      const inserted: (typeof contextFeedback.$inferInsert)[] = []
      const service = yield* Effect.promise(() => createService({ inserted }))

      const result = yield* service.record(actor, {
        contextPackId: 'context-pack-1',
        sessionId: 'session-1',
        stepAttemptId: 'step-attempt-1',
        kind: 'missing_context',
        content: 'The ContextPack omitted the repository migration convention.',
        evidence: 'Had to rediscover drizzle migration naming.'
      })

      expect(result.proposal).toBeUndefined()
      expect(result.feedback).toMatchObject({
        workspaceId: 'ws_1',
        teamId: 'team-1',
        taskId: 'task-1',
        contextPackId: 'context-pack-1',
        sessionId: 'session-1',
        stepAttemptId: 'step-attempt-1',
        kind: 'missing_context'
      })
      expect(inserted[0]).toMatchObject({
        taskId: 'task-1',
        sessionId: 'session-1',
        stepAttemptId: 'step-attempt-1',
        generatedProposalId: null
      })
    })
  )

  it.effect('creates feedback-derived Proposal candidates through the generic Proposal service', () =>
    Effect.gen(function* () {
      const inserted: (typeof contextFeedback.$inferInsert)[] = []
      const proposalCalls: ProposalCreateInput[] = []
      const service = yield* Effect.promise(() => createService({ inserted, proposalCalls }))

      const input: ContextRelevanceFeedbackCreate = {
        contextPackId: 'context-pack-1',
        kind: 'missing_context',
        content: 'Missing durable convention.',
        proposalCandidate: {
          targetType: 'memory',
          title: 'Add migration convention memory',
          summary: 'Capture migration retry-safety convention.',
          suggestedChange:
            'Remember that generated migrations should be retry-safe when production may have partially applied them.'
        }
      }

      const result = yield* service.record(actor, input)

      expect(result.proposal).toEqual(proposal)
      expect(result.feedback.generatedProposalId).toBeUndefined()
      expect(inserted[0]?.generatedProposalId).toBeNull()
      expect(proposalCalls[0]).toMatchObject({
        workspaceId: 'ws_1',
        teamId: 'team-1',
        taskId: 'task-1',
        target: { type: 'memory', scopeType: 'task', scopeId: 'task-1' },
        title: 'Add migration convention memory',
        approvalPolicy: { mode: 'require_other_team_member', autonomousAgentApprovalAllowed: false }
      })
      expect(proposalCalls[0]?.payload.memory).toMatchObject({
        contextPackId: 'context-pack-1',
        taskId: 'task-1',
        kind: 'missing_context'
      })
    })
  )

  it.effect('rejects unsafe feedback text before creating feedback or Proposal rows', () =>
    Effect.gen(function* () {
      const inserted: (typeof contextFeedback.$inferInsert)[] = []
      const proposalCalls: ProposalCreateInput[] = []
      const service = yield* Effect.promise(() => createService({ inserted, proposalCalls }))

      expect(
        Cause.squash(
          yield* Effect.flip(
            Effect.sandbox(
              service.record(actor, {
                contextPackId: 'context-pack-1',
                kind: 'missing_context',
                content: 'diff --git a/secret b/secret',
                proposalCandidate: {
                  targetType: 'memory',
                  title: 'Unsafe proposal https://files.example/presigned-download',
                  summary: 'Unsafe proposal',
                  suggestedChange: 'Store the raw diff.'
                }
              })
            )
          )
        )
      ).toMatchObject({
        message: expect.stringContaining(
          'Context feedback must not contain raw provider, code, log, transcript, diff, asset URL, or secret payloads'
        )
      })
      expect(inserted).toEqual([])
      expect(proposalCalls).toEqual([])
    })
  )
})
