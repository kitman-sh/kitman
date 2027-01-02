import { currentDate, parseDate } from '@kitman/core/time'
import { decisionAnswerProblem, type DecisionBody } from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import {
  hostedMcpApprovals,
  members,
  organizations,
  type HostedMcpApprovalAction,
  type HostedMcpApprovalStatus
} from '@kitman/db'
import { Notifications } from '@kitman/tasks/application'
import { UserId } from '@kitman/tasks/domain'
import { and, eq, inArray, lte } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import type { CodeModeExecutionInteraction } from '@kitman/mcp'
import { canonicalActorIdentity, type ActorContext } from '../auth/actor-context'
import { BadRequestError, ForbiddenError, InternalError, NotFoundError, toApiError } from '../http-error'
import { Db, type DbValue } from '../infra/db'
import { recordAuditEvent } from './audit.service'
import { toolApprovalDecision, toolNameOf, ToolApprovalOptions } from './tool-approval-decision'
import { WorkspaceAccessService, requireWorkspaceOwnerOrAdminForActor } from './workspace-access.service'

export type HostedMcpApprovalRecord = {
  readonly executionId: string
  readonly workspaceId: string
  readonly approvalActorKey: string
  readonly ownerDigest: string
  readonly status: HostedMcpApprovalStatus
  readonly interaction: CodeModeExecutionInteraction
  /** What a person is asked, answered by option id. */
  readonly decision: DecisionBody
  readonly decisionAction?: HostedMcpApprovalAction
  readonly decidedByActorKey?: string
  readonly createdAt: string
  readonly expiresAt: string
}

export type HostedMcpApprovalDecision =
  | {
      readonly status: 'decision_recorded'
      readonly executionId: string
      readonly action: Extract<HostedMcpApprovalAction, 'accept' | 'reject'>
      readonly approvalActorKey: string
      readonly replayed: boolean
    }
  | { readonly status: 'already_settled'; readonly executionId: string }
  | { readonly status: 'idempotency_conflict'; readonly executionId: string }
  | { readonly status: 'execution_expired'; readonly executionId: string }
  | { readonly status: 'execution_unavailable'; readonly executionId: string }

export type HostedMcpApprovalCreateInput = {
  readonly actor: ActorContext
  readonly executionId: string
  readonly workspaceId: string
  readonly ownerDigest: string
  readonly interaction: CodeModeExecutionInteraction
  readonly createdAt: string
  readonly expiresAt: string
}

export interface HostedMcpApprovalServiceValue {
  readonly create: (input: HostedMcpApprovalCreateInput) => Effect.Effect<void, Error>
  /** Records a person's answer, one of the decision's option ids; any other is refused, naming them. */
  readonly decide: (
    actor: ActorContext,
    executionId: string,
    answer: string
  ) => Effect.Effect<HostedMcpApprovalDecision, Error>
  readonly resolveDecision: (
    actor: ActorContext,
    executionId: string
  ) => Effect.Effect<Extract<HostedMcpApprovalAction, 'accept' | 'reject'> | undefined, Error>
  readonly settle: (executionId: string) => Effect.Effect<void, Error>
  /** Expires the Workspace's approvals nobody decided in time, resolving their Inbox items. */
  readonly expireDue: (workspaceId: string) => Effect.Effect<void, Error>
}

export class HostedMcpApprovalService extends Context.Service<
  HostedMcpApprovalService,
  HostedMcpApprovalServiceValue
>()('HostedMcpApprovalService') {}

type HostedMcpApprovalRow = typeof hostedMcpApprovals.$inferSelect

type HostedMcpApprovalTransaction = Parameters<DbValue['transaction']>[0] extends (tx: infer Tx) => infer _Result
  ? Tx
  : never

function requiredDate(value: string, field: string) {
  const date = parseDate(value)

  if (date === undefined) throw new Error(`hosted_mcp_${field}_invalid`)

  return date
}

export function approvalFromRow(row: HostedMcpApprovalRow): HostedMcpApprovalRecord {
  // SAFETY: this jsonb column is only written from a validated value of this shape.
  const interaction = row.interactionJson as CodeModeExecutionInteraction

  return {
    executionId: row.executionId,
    workspaceId: row.workspaceId,
    approvalActorKey: row.approvalActorKey,
    ownerDigest: row.ownerDigest,
    status: row.status,
    interaction,
    decision: toolApprovalDecision(interaction),
    ...(row.decisionAction === null ? undefined : { decisionAction: row.decisionAction }),
    ...(row.decidedByActorKey === null ? undefined : { decidedByActorKey: row.decidedByActorKey }),
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString()
  }
}

function decisionAction(value: string | null): HostedMcpApprovalAction | undefined {
  return value === 'accept' || value === 'reject' || value === 'decline' || value === 'cancel' ? value : undefined
}

function safeSearchText(input: HostedMcpApprovalCreateInput) {
  const details = input.interaction.details ?? {}

  const safe = <ValueType>(value: ValueType) =>
    RuntimeType.isString(value) &&
    value.length <= 200 &&
    !/(?:bearer\s+|sk-[a-z0-9_-]+|api[_-]?key|secret|token)/i.test(value)
      ? value
      : undefined

  return [input.workspaceId, safe(input.interaction.operationName), safe(details.newName), safe(details.newSlug)]
    .filter((value): value is string => value !== undefined)
    .join(' ')
}

const subjectOf = (executionId: string) => ({ kind: 'mcp_approval' as const, id: executionId })

export const HostedMcpApprovalServiceLive = Layer.effect(
  HostedMcpApprovalService,
  Effect.gen(function* () {
    const db = yield* Db
    const workspaceAccess = yield* WorkspaceAccessService
    const notifications = yield* Notifications

    const resolve = (executionId: string) =>
      notifications.resolve({ subject: subjectOf(executionId), kinds: ['approval_waiting'] })

    /** Asks the people `decide` authorizes: the Workspace's owners and admins. */
    const notifyDeciders = (input: HostedMcpApprovalCreateInput) =>
      Effect.gen(function* () {
        const deciders = yield* db
          .select({ userId: members.userId })
          .from(members)
          .where(and(eq(members.organizationId, input.workspaceId), inArray(members.role, ['owner', 'admin'])))

        const [workspace] = yield* db
          .select({ name: organizations.name })
          .from(organizations)
          .where(eq(organizations.id, input.workspaceId))

        const toolName = toolNameOf(input.interaction)

        yield* notifications.notify({
          workspaceId: input.workspaceId,
          subject: subjectOf(input.executionId),
          kind: 'approval_waiting',
          deciders: deciders.map(decider => UserId.make(decider.userId)),
          cause: 'waiting',
          payload: {
            ...(toolName === undefined ? undefined : { toolName }),
            ...(workspace === undefined ? undefined : { workspaceName: workspace.name.slice(0, 120) })
          }
        })
      })

    const create = (input: HostedMcpApprovalCreateInput) =>
      Effect.gen(function* () {
        yield* requireWorkspaceOwnerOrAdminForActor(workspaceAccess, input.actor, input.workspaceId)

        const createdAt = yield* Effect.try({
          try: () => requiredDate(input.createdAt, 'created_at'),
          catch: toApiError
        })

        const expiresAt = yield* Effect.try({
          try: () => requiredDate(input.expiresAt, 'expires_at'),
          catch: toApiError
        })

        if (expiresAt <= createdAt) return yield* new InternalError({ message: 'hosted_mcp_expiry_invalid' })

        const inserted = yield* db
          .insert(hostedMcpApprovals)
          .values({
            executionId: input.executionId,
            workspaceId: input.workspaceId,
            approvalActorKey: canonicalActorIdentity(input.actor),
            ownerDigest: input.ownerDigest,
            status: 'waiting_for_interaction',
            interactionJson: input.interaction,
            safeSearchText: safeSearchText(input),
            decisionAction: null,
            decidedByActorKey: null,
            decidedAt: null,
            createdAt,
            expiresAt,
            updatedAt: createdAt
          })
          .onConflictDoNothing({ target: hostedMcpApprovals.executionId })
          .returning({ executionId: hostedMcpApprovals.executionId })

        if (inserted.length > 0) yield* notifyDeciders(input)
      })

    const decide = (actor: ActorContext, executionId: string, answer: string) =>
      Effect.gen(function* () {
        if (actor.actorType !== 'human') return yield* new ForbiddenError('A person decides this approval')

        const problem = decisionAnswerProblem({ optionIds: ToolApprovalOptions }, answer)

        if (problem !== undefined) return yield* new BadRequestError(problem)

        const action = answer === 'allow' ? ('accept' as const) : ('reject' as const)
        const [row] = yield* db.select().from(hostedMcpApprovals).where(eq(hostedMcpApprovals.executionId, executionId))

        if (row === undefined) return yield* new NotFoundError('MCP approval not found')
        yield* requireWorkspaceOwnerOrAdminForActor(workspaceAccess, actor, row.workspaceId)
        const now = yield* currentDate

        const decided = yield* db.transaction((tx: HostedMcpApprovalTransaction) =>
          Effect.gen(function* () {
            const [current] = yield* tx
              .select()
              .from(hostedMcpApprovals)
              .where(eq(hostedMcpApprovals.executionId, executionId))
              .for('update')

            if (current === undefined) return yield* new NotFoundError('MCP approval not found')

            if (current.status === 'waiting_for_interaction' && current.expiresAt <= now) {
              yield* tx
                .update(hostedMcpApprovals)
                .set({ status: 'expired', updatedAt: now })
                .where(eq(hostedMcpApprovals.executionId, executionId))

              return { status: 'execution_expired', executionId } satisfies HostedMcpApprovalDecision
            }

            if (current.status === 'settled') return { status: 'already_settled' as const, executionId }

            if (current.status === 'unknown' || current.status === 'expired')
              return { status: 'execution_unavailable' as const, executionId }

            const existingAction = decisionAction(current.decisionAction)

            if (existingAction !== undefined) {
              return existingAction === action
                ? {
                    status: 'decision_recorded' as const,
                    executionId,
                    action,
                    approvalActorKey: current.approvalActorKey,
                    replayed: true
                  }
                : { status: 'idempotency_conflict' as const, executionId }
            }

            const [updated] = yield* tx
              .update(hostedMcpApprovals)
              .set({
                status: action === 'accept' ? 'accepted' : 'rejected',
                decisionAction: action,
                decidedByActorKey: canonicalActorIdentity(actor),
                decidedAt: now,
                updatedAt: now
              })
              .where(
                and(
                  eq(hostedMcpApprovals.executionId, executionId),
                  eq(hostedMcpApprovals.status, 'waiting_for_interaction')
                )
              )
              .returning()

            if (updated === undefined) return { status: 'idempotency_conflict' as const, executionId }
            const toolName = toolNameOf(approvalFromRow(updated).interaction)

            yield* recordAuditEvent(tx, {
              actor,
              workspaceId: updated.workspaceId,
              action: action === 'accept' ? 'mcp_approval_approved' : 'mcp_approval_rejected',
              entityType: 'mcp_approval',
              entityId: executionId,
              metadata: toolName === undefined ? {} : { tool: toolName }
            })

            return {
              status: 'decision_recorded',
              executionId,
              action,
              approvalActorKey: updated.approvalActorKey,
              replayed: false
            } satisfies HostedMcpApprovalDecision
          })
        )

        // Whatever the outcome, nobody can decide it any more.
        yield* resolve(executionId)

        return decided
      })

    const resolveDecision = (actor: ActorContext, executionId: string) =>
      Effect.gen(function* () {
        const [row] = yield* db.select().from(hostedMcpApprovals).where(eq(hostedMcpApprovals.executionId, executionId))

        if (row === undefined || row.approvalActorKey !== canonicalActorIdentity(actor)) return

        const member = yield* workspaceAccess.requireWorkspaceMember(actor, row.workspaceId).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false)
        )

        if (!member) return
        const action = decisionAction(row.decisionAction)

        if (row.status !== 'accepted' && row.status !== 'rejected') return

        return action === 'accept' || action === 'reject' ? action : undefined
      })

    const settle = (executionId: string) =>
      Effect.gen(function* () {
        const now = yield* currentDate
        yield* db
          .update(hostedMcpApprovals)
          .set({ status: 'settled', updatedAt: now })
          .where(eq(hostedMcpApprovals.executionId, executionId))
      })

    const expireDue = (workspaceId: string) =>
      Effect.gen(function* () {
        const now = yield* currentDate

        const expired = yield* db
          .update(hostedMcpApprovals)
          .set({ status: 'expired', updatedAt: now })
          .where(
            and(
              eq(hostedMcpApprovals.workspaceId, workspaceId),
              eq(hostedMcpApprovals.status, 'waiting_for_interaction'),
              lte(hostedMcpApprovals.expiresAt, now)
            )
          )
          .returning({ executionId: hostedMcpApprovals.executionId })

        yield* Effect.forEach(expired, approval => resolve(approval.executionId), { discard: true })
      })

    return HostedMcpApprovalService.of({ create, decide, resolveDecision, settle, expireDue })
  })
)

export function hostedMcpApprovalWorkspaceId(
  actor: ActorContext,
  interaction: CodeModeExecutionInteraction
): string | undefined {
  const details = interaction.details
  const args = interaction.args
  const from = <ValueType>(value: ValueType) => (RuntimeType.isString(value) && value.length > 0 ? value : undefined)

  return from(details?.workspaceId) ?? from(args?.workspaceId) ?? actor.activeWorkspaceId ?? actor.workspaceId
}
