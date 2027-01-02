import { toDate } from '@kitman/core/time'
import * as Cause from 'effect/Cause'
import {
  type ProposalApprovalPolicy,
  type ProposalPayload,
  type ProposalRenderedDiff,
  type ProposalRiskSummary
} from '@kitman/core'
import {
  auditEvents,
  proposalApplications,
  proposalChecks,
  proposalComments,
  proposalRevisions,
  proposals,
  teams
} from '@kitman/db'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { describe, expect, it } from '@effect/vitest'
import type { ActorContext } from '../auth/actor-context'
import { Db } from '../infra/db'
import { Notifications, TaskCommands } from '@kitman/tasks/application'
import { TaskScopeMissing } from '@kitman/tasks/domain'
import { silentNotifications } from '../notifications.test-support'
import { ProposalService, ProposalServiceLive } from './proposal.service'
import { WorkspaceAccessService } from './workspace-access.service'
import { objectProperty, queryChunks, stringChunk } from '../test/fake-sql'

const delegatedActor: ActorContext = {
  actorType: 'delegated_agent',
  actorId: 'opencode-1',
  delegatedByUserId: 'user-1',
  toolName: 'OpenCode'
}

const reviewer: ActorContext = { actorType: 'human', actorId: 'user-2', userId: 'user-2' }

const approvalPolicy: ProposalApprovalPolicy = {
  mode: 'require_other_team_member',
  requireDifferentApprover: true,
  autonomousAgentApprovalAllowed: false,
  deniedViolationCodes: ['autonomous_self_approval', 'self_capability_escalation', 'unsafe_payload']
}

const payload: ProposalPayload = { memory: { content: 'Use short context handoffs' } }

const renderedDiff: ProposalRenderedDiff = {
  format: 'summary',
  title: 'Memory proposal',
  summary: 'Adds a safe reusable memory summary.',
  sections: [{ title: 'Memory', afterSummary: 'Use short context handoffs', risk: 'low' }],
  refs: []
}

const riskSummary: ProposalRiskSummary = {
  level: 'low',
  summary: 'Low risk context update',
  reasons: ['Text-only safe summary']
}

type FakeRow =
  | typeof auditEvents.$inferSelect
  | typeof proposalApplications.$inferSelect
  | typeof proposalChecks.$inferSelect
  | typeof proposalComments.$inferSelect
  | typeof proposalRevisions.$inferSelect
  | typeof proposals.$inferSelect
  | { readonly id: string; readonly workspaceId: string; readonly name: string }

type FakeInsertValues =
  | typeof auditEvents.$inferInsert
  | typeof proposalApplications.$inferInsert
  | typeof proposalChecks.$inferInsert
  | typeof proposalComments.$inferInsert
  | typeof proposalRevisions.$inferInsert
  | typeof proposals.$inferInsert

type FakeEqCheck = { readonly column: unknown; readonly value: unknown }

function proposalRow(overrides: Partial<typeof proposals.$inferSelect> = {}): typeof proposals.$inferSelect {
  return {
    id: 'proposal-1',
    workspaceId: 'ws_1',
    teamId: 'team-1',
    taskId: null,
    targetType: 'memory',
    targetId: 'memory-1',
    title: 'Capture context preference',
    summary: 'Propose durable memory.',
    status: 'proposed',
    riskLevel: 'low',
    askerWriting: false,
    approvalPolicyJson: approvalPolicy,
    proposedByActorType: 'delegated_agent',
    proposedByActorId: 'opencode-1',
    delegatedByUserId: 'user-1',
    missionId: null,
    pmVisionId: null,
    createdAt: toDate(0),
    updatedAt: toDate(0),
    ...overrides
  }
}

function revisionRow(
  overrides: Partial<typeof proposalRevisions.$inferSelect> = {}
): typeof proposalRevisions.$inferSelect {
  return {
    id: 'revision-1',
    proposalId: 'proposal-1',
    revisionNumber: 1,
    payloadJson: payload,
    renderedDiffJson: renderedDiff,
    riskSummaryJson: riskSummary,
    createdByActorType: 'delegated_agent',
    createdByActorId: 'opencode-1',
    createdAt: toDate(0),
    ...overrides
  }
}

function teamRow() {
  return { id: 'team-1', workspaceId: 'ws_1', name: 'Platform' }
}

function collectEqChecks<ConditionType>(condition: ConditionType, checks: FakeEqCheck[] = []): readonly FakeEqCheck[] {
  const chunks = queryChunks(condition)

  if (!chunks) return checks

  for (let index = 0; index < chunks.length - 2; index += 1) {
    if (stringChunk(chunks[index + 1]) === ' = ')
      checks.push({ column: chunks[index], value: objectProperty(chunks[index + 2], 'value') })
  }

  for (const chunk of chunks) collectEqChecks(chunk, checks)

  return checks
}

function matchesEqCheck(row: FakeRow, check: FakeEqCheck) {
  if (check.column === proposals.id) return objectProperty(row, 'id') === check.value

  if (check.column === proposals.status) return objectProperty(row, 'status') === check.value

  if (check.column === proposals.updatedAt) {
    const actual = objectProperty(row, 'updatedAt')

    return actual instanceof Date && check.value instanceof Date && actual.getTime() === check.value.getTime()
  }

  if (check.column === proposalRevisions.proposalId) return objectProperty(row, 'proposalId') === check.value

  if (check.column === proposalRevisions.id) return objectProperty(row, 'id') === check.value

  if (check.column === teams.id) return objectProperty(row, 'id') === check.value

  if (check.column === teams.organizationId) return objectProperty(row, 'workspaceId') === check.value
  throw new Error('Unsupported fake DB predicate')
}

function matchesWhere<ConditionType>(row: FakeRow, condition: ConditionType) {
  const checks = collectEqChecks(condition)

  return checks.every(check => matchesEqCheck(row, check))
}

function queryRows<ConditionType>(rows: readonly FakeRow[], condition: ConditionType) {
  const selectedRows = () => rows.filter(row => matchesWhere(row, condition))
  const limitedRows = (limit: number) => Effect.succeed(selectedRows().slice(0, limit))

  return Object.assign(Effect.succeed(selectedRows()), {
    limit: limitedRows,
    orderBy: () => Object.assign(Effect.succeed(selectedRows()), { limit: limitedRows })
  })
}

function createDb(input: {
  readonly proposals?: readonly (typeof proposals.$inferSelect)[]
  readonly revisions?: readonly (typeof proposalRevisions.$inferSelect)[]
  readonly insertedProposals?: (typeof proposals.$inferInsert)[]
  readonly insertedRevisions?: (typeof proposalRevisions.$inferInsert)[]
  readonly insertedComments?: (typeof proposalComments.$inferInsert)[]
  readonly insertedChecks?: (typeof proposalChecks.$inferInsert)[]
  readonly insertedApplications?: (typeof proposalApplications.$inferInsert)[]
  readonly insertedAuditEvents?: (typeof auditEvents.$inferInsert)[]
}) {
  const proposalRows = [...(input.proposals ?? [])]
  const revisionRows = [...(input.revisions ?? [])]
  const teamRows = [teamRow(), { ...teamRow(), id: 'team-platform' }]

  const rowsFor = <TableType>(table: TableType): FakeRow[] => {
    if (table === proposals) return proposalRows

    if (table === proposalRevisions) return revisionRows

    if (table === teams) return teamRows

    return []
  }

  const dbCore = {
    select: () => ({
      from: <TableType>(table: TableType) => ({
        where: <ConditionType>(condition: ConditionType) => queryRows(rowsFor(table), condition)
      })
    }),
    insert: <TableType>(table: TableType) => ({
      values: (values: FakeInsertValues) => ({
        returning: () => {
          if (table === proposals) {
            // SAFETY: test double; only the members this test exercises are provided.
            input.insertedProposals?.push(values as typeof proposals.$inferInsert)
            // SAFETY: test double; only the members this test exercises are provided.
            const row = proposalRow(values as Partial<typeof proposals.$inferSelect>)
            proposalRows.push(row)

            return Effect.succeed([row])
          }

          if (table === proposalRevisions) {
            // SAFETY: test double; only the members this test exercises are provided.
            input.insertedRevisions?.push(values as typeof proposalRevisions.$inferInsert)
            // SAFETY: test double; only the members this test exercises are provided.
            const row = revisionRow(values as Partial<typeof proposalRevisions.$inferSelect>)
            revisionRows.push(row)

            return Effect.succeed([row])
          }

          if (table === proposalComments) {
            // SAFETY: test double; only the members this test exercises are provided.
            input.insertedComments?.push(values as typeof proposalComments.$inferInsert)
          }

          if (table === proposalChecks) {
            // SAFETY: test double; only the members this test exercises are provided.
            input.insertedChecks?.push(values as typeof proposalChecks.$inferInsert)
          }

          if (table === proposalApplications)
            // SAFETY: test double; only the members this test exercises are provided.
            input.insertedApplications?.push(values as typeof proposalApplications.$inferInsert)

          if (table === auditEvents) {
            // SAFETY: test double; only the members this test exercises are provided.
            input.insertedAuditEvents?.push(values as typeof auditEvents.$inferInsert)
          }

          return Effect.succeed([values])
        }
      })
    }),
    update: <TableType>(table: TableType) => ({
      set: (values: Partial<typeof proposals.$inferInsert>) => ({
        where: <ConditionType>(condition: ConditionType) => {
          const apply = () =>
            rowsFor(table)
              .filter(row => matchesWhere(row, condition))
              .map(row => Object.assign(row, values))

          return Object.assign(Effect.sync(apply), { returning: () => Effect.sync(apply) })
        }
      })
    })
  }

  return {
    ...dbCore,
    transaction: <A>(run: (tx: typeof dbCore) => Effect.Effect<A, Error>) => run(dbCore)
  }
}

// SAFETY: test double; Proposals that target no Task file none, so no member is called.
const noTasks = TaskCommands.of({} as never)

function createService<DbType>(db: DbType, taskCommands: typeof TaskCommands.Service = noTasks) {
  const context = Context.empty().pipe(
    // SAFETY: test double; only the members this test exercises are provided.
    Context.add(Db, db as never),
    Context.add(Notifications, silentNotifications),
    Context.add(TaskCommands, taskCommands),
    Context.add(
      WorkspaceAccessService,
      WorkspaceAccessService.of({
        requireWorkspaceMember: () => Effect.succeed({ workspaceRole: 'admin' })
      })
    )
  )

  return Effect.runPromise(ProposalService.pipe(Effect.provide(ProposalServiceLive), Effect.provide(context)))
}

describe('ProposalServiceLive', () => {
  it.effect('proposes a Team-scoped Proposal with initial revision, attribution, and audit', () =>
    Effect.gen(function* () {
      const insertedProposals: (typeof proposals.$inferInsert)[] = []
      const insertedRevisions: (typeof proposalRevisions.$inferInsert)[] = []
      const insertedAuditEvents: (typeof auditEvents.$inferInsert)[] = []

      const service = yield* Effect.promise(() =>
        createService(createDb({ insertedProposals, insertedRevisions, insertedAuditEvents }))
      )

      const proposal = yield* service.propose(delegatedActor, {
        workspaceId: 'ws_1',
        teamId: 'team-1',
        target: { type: 'memory', id: 'memory-1' },
        title: 'Capture context preference',
        summary: 'Propose durable memory.',
        riskLevel: 'low',
        approvalPolicy,
        payload,
        renderedDiff,
        riskSummary
      })

      expect(proposal).toMatchObject({
        status: 'proposed',
        proposedByActorType: 'delegated_agent',
        delegatedByUserId: 'user-1'
      })
      expect(insertedProposals[0]).toMatchObject({
        workspaceId: 'ws_1',
        teamId: 'team-1',
        targetType: 'memory',
        targetId: 'memory-1'
      })
      expect(insertedRevisions[0]).toMatchObject({ proposalId: proposal.id, revisionNumber: 1, payloadJson: payload })
      expect(insertedAuditEvents[0]).toMatchObject({
        action: 'proposal_proposed',
        entityType: 'proposal',
        entityId: proposal.id
      })
    })
  )

  it.effect('refuses a Proposal to change a Kit, which changes at its source', () =>
    Effect.gen(function* () {
      const insertedProposals: (typeof proposals.$inferInsert)[] = []
      const service = yield* Effect.promise(() => createService(createDb({ insertedProposals })))

      const refusals = yield* Effect.forEach(['kit', 'kit_version'] as const, type =>
        Effect.flip(
          service.propose(delegatedActor, {
            workspaceId: 'ws_1',
            teamId: 'team-1',
            target: { type, id: 'kit-1', scopeType: 'workspace', scopeId: 'ws_1' },
            title: 'Tighten the house style',
            summary: 'Edit the Kit in Kitman.',
            riskLevel: 'medium',
            approvalPolicy,
            payload,
            renderedDiff,
            riskSummary
          })
        )
      )

      expect(refusals.map(error => error.message)).toEqual([
        "Kits are no longer edited in Kitman; change the Kit's source",
        "Kits are no longer edited in Kitman; change the Kit's source"
      ])
      expect(insertedProposals).toEqual([])
    })
  )

  it.effect('amends and comments with audit records', () =>
    Effect.gen(function* () {
      const insertedRevisions: (typeof proposalRevisions.$inferInsert)[] = []
      const insertedComments: (typeof proposalComments.$inferInsert)[] = []
      const insertedAuditEvents: (typeof auditEvents.$inferInsert)[] = []

      const service = yield* Effect.promise(() =>
        createService(
          createDb({
            proposals: [proposalRow()],
            revisions: [revisionRow()],
            insertedRevisions,
            insertedComments,
            insertedAuditEvents
          })
        )
      )

      const revision = yield* service.amend(delegatedActor, 'proposal-1', { payload, renderedDiff, riskSummary })

      yield* service.comment(delegatedActor, 'proposal-1', { revisionId: revision.id, body: 'Looks safe.' })

      expect(insertedRevisions[0]).toMatchObject({ proposalId: 'proposal-1', revisionNumber: 2 })
      expect(insertedComments[0]).toMatchObject({
        proposalId: 'proposal-1',
        revisionId: revision.id,
        body: 'Looks safe.',
        actorType: 'delegated_agent'
      })
      expect(insertedAuditEvents.map(event => event.action)).toEqual(['proposal_amended', 'proposal_commented'])
    })
  )

  it.effect('records checks, applies, and reverts while rejecting an invalid terminal transition', () =>
    Effect.gen(function* () {
      const insertedChecks: (typeof proposalChecks.$inferInsert)[] = []
      const insertedApplications: (typeof proposalApplications.$inferInsert)[] = []
      const insertedAuditEvents: (typeof auditEvents.$inferInsert)[] = []

      const service = yield* Effect.promise(() =>
        createService(
          createDb({
            proposals: [proposalRow({ status: 'approved' })],
            revisions: [revisionRow()],
            insertedChecks,
            insertedApplications,
            insertedAuditEvents
          })
        )
      )

      yield* service.recordCheck(reviewer, 'proposal-1', {
        revisionId: 'revision-1',
        kind: 'policy',
        status: 'passed',
        summary: 'Policy passed'
      })

      const applied = yield* service.apply(reviewer, 'proposal-1', {
        revisionId: 'revision-1',
        targetVersionAfter: 'v2'
      })

      const reverted = yield* service.revert(reviewer, 'proposal-1', {
        revisionId: 'revision-1',
        revertOfApplicationId: applied.id,
        targetVersionBefore: 'v2',
        targetVersionAfter: 'v1'
      })

      expect(
        Cause.squash(
          yield* Effect.flip(Effect.sandbox(service.reject(reviewer, 'proposal-1', { revisionId: 'revision-1' })))
        )
      ).toMatchObject({ message: expect.stringContaining('cannot be rejected from reverted') })

      expect(insertedChecks[0]).toMatchObject({
        proposalId: 'proposal-1',
        revisionId: 'revision-1',
        kind: 'policy',
        status: 'passed'
      })
      expect(insertedApplications.map(application => application.action)).toEqual(['applied', 'reverted'])
      expect(applied.targetVersionAfter).toBe('v2')
      expect(reverted.revertOfApplicationId).toBe(applied.id)
      expect(insertedAuditEvents.map(event => event.action)).toEqual([
        'proposal_check_recorded',
        'proposal_applied',
        'proposal_reverted'
      ])
    })
  )

  it.effect('approves with a different human approver and records audit state', () =>
    Effect.gen(function* () {
      const insertedAuditEvents: (typeof auditEvents.$inferInsert)[] = []

      const service = yield* Effect.promise(() =>
        createService(createDb({ proposals: [proposalRow()], revisions: [revisionRow()], insertedAuditEvents }))
      )

      expect(
        Cause.squash(yield* Effect.flip(Effect.sandbox(service.approve(delegatedActor, 'proposal-1'))))
      ).toMatchObject({ message: expect.stringContaining('different human approver') })

      const approved = yield* service.approve(reviewer, 'proposal-1')

      expect(approved.status).toBe('approved')
      expect(insertedAuditEvents[0]).toMatchObject({
        action: 'proposal_approved',
        entityType: 'proposal',
        entityId: 'proposal-1'
      })
    })
  )

  it.effect('files an approved Task Proposal in the Triage of the Team the approver chose', () =>
    Effect.gen(function* () {
      const filed: unknown[] = []

      const proposal = proposalRow({
        teamId: null,
        targetType: 'task',
        targetId: 'ws_1',
        title: 'Start Postgres with the suite',
        summary: 'Two Builds failed because Postgres was down.'
      })

      const service = yield* Effect.promise(() =>
        createService(
          createDb({
            proposals: [proposal],
            revisions: [revisionRow()]
          }),
          // SAFETY: test double; only the members this test exercises are provided.
          TaskCommands.of({
            create: (input: Parameters<typeof TaskCommands.Service.create>[0]) =>
              Effect.sync(() => (filed.push(input), { id: 'task-filed' }))
          } as never)
        )
      )

      expect(Cause.squash(yield* Effect.flip(Effect.sandbox(service.approve(reviewer, 'proposal-1'))))).toMatchObject({
        message: 'Choose the Team the Task goes to'
      })
      expect(filed).toEqual([])

      yield* service.approve(reviewer, 'proposal-1', { teamId: 'team-platform' })

      expect(filed).toEqual([
        expect.objectContaining({
          workspaceId: 'ws_1',
          teamId: 'team-platform',
          title: 'Start Postgres with the suite',
          description: 'Two Builds failed because Postgres was down.',
          fromTriage: true
        })
      ])
      // Kept on the proposal, so a later proposal with its key comments on this Task.
      expect(proposal.taskId).toBe('task-filed')
    })
  )

  it.effect('refuses an agent’s approval with the guide when the Team’s agents must state a Task’s scope', () =>
    Effect.gen(function* () {
      const filed: unknown[] = []
      const refusal = new TaskScopeMissing({ teamId: 'team-platform', missing: ['promise'], guide: '# Scope a Task' })

      const service = yield* Effect.promise(() =>
        createService(
          createDb({
            proposals: [
              proposalRow({ teamId: null, targetType: 'task', targetId: 'ws_1', delegatedByUserId: 'user-3' })
            ],
            revisions: [revisionRow()]
          }),
          // SAFETY: test double; only the members this test exercises are provided.
          TaskCommands.of({
            create: (input: Parameters<typeof TaskCommands.Service.create>[0]) =>
              Effect.suspend(() => (filed.push(input), Effect.fail(refusal)))
          } as never)
        )
      )

      const approver: ActorContext = { ...delegatedActor, actorId: 'opencode-2', delegatedByUserId: 'user-2' }

      expect(yield* Effect.flip(service.approve(approver, 'proposal-1', { teamId: 'team-platform' }))).toBe(refusal)
      expect(filed).toEqual([
        {
          workspaceId: 'ws_1',
          teamId: 'team-platform',
          title: expect.any(String),
          description: expect.any(String),
          origin: { kind: 'manual' },
          actor: { type: 'agent', id: 'opencode-2', onBehalfOf: 'user-2' },
          fromTriage: true
        }
      ])
    })
  )

  it.effect('allows the proposing Workspace admin to approve owner-admin Proposals', () =>
    Effect.gen(function* () {
      const insertedAuditEvents: (typeof auditEvents.$inferInsert)[] = []
      const ownerAdminPolicy = { ...approvalPolicy, mode: 'require_workspace_owner_or_admin' as const }

      const service = yield* Effect.promise(() =>
        createService(
          createDb({
            proposals: [proposalRow({ approvalPolicyJson: ownerAdminPolicy })],
            revisions: [revisionRow()],
            insertedAuditEvents
          })
        )
      )

      const approved = yield* service.approve(delegatedActor, 'proposal-1')

      expect(approved.status).toBe('approved')
      expect(insertedAuditEvents[0]).toMatchObject({
        action: 'proposal_approved',
        entityType: 'proposal',
        entityId: 'proposal-1'
      })
    })
  )
})
