import { currentDate, parseDate } from '@kitman/core/time'
import { decodeJsonStringOption, encodeJsonStringSync } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import {
  createId,
  type Decision,
  type DecisionContent,
  type DecisionScopeType,
  type Proposal,
  type ProposalApprovalPolicy,
  type ProposalSafeMetadata
} from '@kitman/core'
import { decisions, missions, proposalRevisions, proposals, visions } from '@kitman/db'
import { enqueueEmbeddingSourceIn, resolveDecisionEffectiveTeamIn, type EmbeddingDb } from '@kitman/db/embeddings'
import { readableMission, readableVision } from '@kitman/db/team-reader'
import { and, desc, eq, isNull, or, sql } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import { teamReaderOf, type ActorContext } from '../auth/actor-context'
import { BadRequestError, ForbiddenError, NotFoundError } from '../http-error'
import { Db } from '../infra/db'
import { ProposalService } from './proposal.service'
import { WorkspaceAccessService } from './workspace-access.service'

interface DecisionProposeCreateInput {
  readonly workspaceId: string
  readonly teamId?: string
  readonly taskId?: string
  readonly scopeType: DecisionScopeType
  readonly scopeId: string
  readonly decision: DecisionContent
  readonly approvalPolicy: ProposalApprovalPolicy
}

interface DecisionProposeExistingInput {
  readonly workspaceId: string
  readonly teamId?: string
  readonly taskId?: string
  readonly decisionId: string
  readonly expectedStatus?: Decision['status']
  readonly decision?: DecisionContent
  readonly approvalPolicy: ProposalApprovalPolicy
}

export interface DecisionListOptions {
  readonly status?: Decision['status']
  readonly limit?: number
  readonly offset?: number
  readonly cursor?: string
}

interface DecisionServiceValue {
  readonly list: (
    scopeType: DecisionScopeType,
    scopeId: string,
    options?: DecisionListOptions
  ) => Effect.Effect<{ readonly items: readonly Decision[]; readonly nextCursor?: string }, Error>
  readonly get: (decisionId: string) => Effect.Effect<Decision, Error>
  readonly requireMissionVisible: (
    actor: ActorContext,
    missionId: string
  ) => Effect.Effect<{ readonly id: string; readonly workspaceId: string }, Error>
  readonly requireVisionVisible: (
    actor: ActorContext,
    visionId: string
  ) => Effect.Effect<{ readonly id: string; readonly workspaceId: string }, Error>
  readonly proposeCreate: (actor: ActorContext, input: DecisionProposeCreateInput) => Effect.Effect<Proposal, Error>
  readonly proposeUpdate: (
    actor: ActorContext,
    input: DecisionProposeExistingInput & { readonly decision: DecisionContent }
  ) => Effect.Effect<Proposal, Error>
  readonly proposeSupersede: (
    actor: ActorContext,
    input: DecisionProposeExistingInput & { readonly decision: DecisionContent }
  ) => Effect.Effect<Proposal, Error>
  readonly proposeDeprecate: (
    actor: ActorContext,
    input: DecisionProposeExistingInput
  ) => Effect.Effect<Proposal, Error>
  readonly applyProposal: (actor: ActorContext, proposalId: string) => Effect.Effect<Decision, Error>
}

export class DecisionService extends Context.Service<DecisionService, DecisionServiceValue>()('DecisionService') {}

type DecisionRow = typeof decisions.$inferSelect

function toDecision(row: DecisionRow): Decision {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    scopeType: row.scopeType,
    scopeId: row.scopeId,
    title: row.title,
    status: row.status,
    decision: row.decision,
    rationale: row.rationale,
    alternatives: row.alternativesJson,
    consequences: row.consequencesJson,
    ...(row.sourceProposalId === null ? undefined : { sourceProposalId: row.sourceProposalId }),
    ...(row.sourceTaskId === null ? undefined : { sourceTaskId: row.sourceTaskId }),
    ...(row.supersedesDecisionId === null
      ? undefined
      : { supersedesDecisionId: row.supersedesDecisionId, replacesDecisionId: row.supersedesDecisionId }),
    ...(row.questionId === null ? undefined : { questionId: row.questionId }),
    ...(row.choiceJson === null ? undefined : { choice: row.choiceJson }),
    ...(row.chosenByJson === null ? undefined : { chosenBy: row.chosenByJson }),
    ...(row.kind === null ? undefined : { kind: row.kind }),
    ...(row.precedentJson === null ? undefined : { precedent: row.precedentJson }),
    writeBacks: row.writeBacksJson,
    ...(row.noPm ? { noPm: true as const } : undefined),
    approvedByActorType:
      row.approvedByActorType === 'human' ||
      row.approvedByActorType === 'delegated_agent' ||
      row.approvedByActorType === 'agent'
        ? row.approvedByActorType
        : 'agent',
    approvedByActorId: row.approvedByActorId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString()
  }
}

function decisionPayload(input: DecisionProposeCreateInput): ProposalSafeMetadata {
  return {
    operation: 'create',
    scopeType: input.scopeType,
    scopeId: input.scopeId,
    title: input.decision.title,
    decision: input.decision.decision,
    rationale: input.decision.rationale,
    alternatives: [...input.decision.alternatives],
    consequences: [...input.decision.consequences]
  }
}

function existingDecisionPayload(
  operation: 'update' | 'supersede' | 'deprecate',
  input: DecisionProposeExistingInput
): ProposalSafeMetadata {
  return {
    operation,
    decisionId: input.decisionId,
    ...(input.expectedStatus === undefined ? undefined : { expectedStatus: input.expectedStatus }),
    ...(input.decision === undefined
      ? undefined
      : {
          title: input.decision.title,
          decision: input.decision.decision,
          rationale: input.decision.rationale,
          alternatives: [...input.decision.alternatives],
          consequences: [...input.decision.consequences]
        })
  }
}

function stringField(payload: ProposalSafeMetadata, key: string): string {
  const value = payload[key]

  if (!RuntimeType.isString(value) || value.trim().length === 0)
    throw new BadRequestError(`Decision Proposal payload missing ${key}`)

  return value
}

function scopeTypeField(payload: ProposalSafeMetadata): DecisionScopeType {
  const value = stringField(payload, 'scopeType')

  if (
    value === 'workspace' ||
    value === 'team' ||
    value === 'task' ||
    value === 'kit' ||
    value === 'mission' ||
    value === 'vision'
  )
    return value
  throw new BadRequestError('Decision Proposal payload has invalid scopeType')
}

function stringArrayField(payload: ProposalSafeMetadata, key: string) {
  const value = payload[key]

  if (!Array.isArray(value) || !value.every(item => RuntimeType.isString(item)))
    throw new BadRequestError(`Decision Proposal payload missing ${key}`)

  return value
}

function decisionContentFromPayload(payload: ProposalSafeMetadata): DecisionContent {
  return {
    title: stringField(payload, 'title'),
    decision: stringField(payload, 'decision'),
    rationale: stringField(payload, 'rationale'),
    alternatives: stringArrayField(payload, 'alternatives'),
    consequences: stringArrayField(payload, 'consequences')
  }
}

function optionalStatusField(payload: ProposalSafeMetadata) {
  const value = payload.expectedStatus

  if (value === undefined || value === null) return undefined

  if (value === 'active' || value === 'superseded' || value === 'deprecated') return value
  throw new BadRequestError('Decision Proposal payload has invalid expectedStatus')
}

function renderDecisionProposal(
  input: DecisionProposeCreateInput | (DecisionProposeExistingInput & { readonly decision?: DecisionContent }),
  operation: 'create' | 'update' | 'supersede' | 'deprecate'
) {
  const title = input.decision?.title ?? `Deprecate Decision ${'decisionId' in input ? input.decisionId : ''}`.trim()
  const summary = input.decision?.decision ?? 'Deprecate this Decision.'

  return {
    title,
    summary,
    renderedDiff: {
      format: 'summary' as const,
      title,
      summary,
      sections: [{ title: 'Decision', afterSummary: summary, risk: 'low' as const }],
      refs: input.taskId === undefined ? [] : [{ kind: 'task' as const, id: input.taskId, title: 'Source Task' }]
    },
    riskSummary: {
      level: 'low' as const,
      summary: `Decision ${operation} change.`,
      reasons: ['Decision payload is safe structured text.']
    }
  }
}

type DecisionListCursor = { readonly createdAt: string; readonly id: string }

const createdAtMillis = sql<Date>`date_trunc('milliseconds', ${decisions.createdAt})`

const encodeDecisionCursor = (cursor: DecisionListCursor) =>
  Buffer.from(encodeJsonStringSync(cursor)).toString('base64url')

const decodeDecisionCursor = (cursor: string) => {
  const decoded = Option.getOrUndefined(decodeJsonStringOption(Buffer.from(cursor, 'base64url').toString('utf8')))
  const createdAt = RuntimeType.isJsonObject(decoded) ? decoded.createdAt : undefined
  const id = RuntimeType.isJsonObject(decoded) ? decoded.id : undefined
  const createdAtDate = RuntimeType.isString(createdAt) ? parseDate(createdAt) : undefined

  return createdAtDate !== undefined && RuntimeType.isString(id) ? { createdAt: createdAtDate, id } : undefined
}

const hideForbiddenAsNotFound = <A, R>(effect: Effect.Effect<A, Error, R>, message: string) =>
  Effect.catchIf(
    effect,
    error => error instanceof ForbiddenError,
    () => Effect.fail(new NotFoundError(message))
  )

export const DecisionServiceLive = Layer.effect(
  DecisionService,
  Effect.gen(function* () {
    const db = yield* Db
    const proposalService = yield* ProposalService
    const workspaceAccess = yield* WorkspaceAccessService

    const latestRevision = (proposalId: string) =>
      Effect.gen(function* () {
        const [revision] = yield* db
          .select()
          .from(proposalRevisions)
          .where(eq(proposalRevisions.proposalId, proposalId))
          .orderBy(desc(proposalRevisions.revisionNumber), desc(proposalRevisions.id))
          .limit(1)

        if (!revision) return yield* new NotFoundError('ProposalRevision not found')

        return revision
      })

    const proposeExisting = (
      actor: ActorContext,
      operation: 'update' | 'supersede' | 'deprecate',
      input: DecisionProposeExistingInput
    ) => {
      const rendered = renderDecisionProposal(input, operation)

      return proposalService.propose(actor, {
        workspaceId: input.workspaceId,
        ...(input.teamId === undefined ? undefined : { teamId: input.teamId }),
        ...(input.taskId === undefined ? undefined : { taskId: input.taskId }),
        target: { type: 'decision', id: input.decisionId },
        title: rendered.title,
        summary: rendered.summary,
        riskLevel: 'low',
        approvalPolicy: input.approvalPolicy,
        payload: { decision: existingDecisionPayload(operation, input) },
        renderedDiff: rendered.renderedDiff,
        riskSummary: rendered.riskSummary
      })
    }

    const findDecision = (decisionId: string) =>
      Effect.gen(function* () {
        const [decision] = yield* db.select().from(decisions).where(eq(decisions.id, decisionId)).limit(1)

        if (!decision) return yield* new NotFoundError('Decision not found')

        return decision
      })

    const listForScope = (scopeType: DecisionScopeType, scopeId: string, options: DecisionListOptions = {}) =>
      Effect.gen(function* () {
        const filters = [eq(decisions.scopeType, scopeType), eq(decisions.scopeId, scopeId)]

        if (options.status !== undefined) filters.push(eq(decisions.status, options.status))

        const after = options.cursor === undefined ? undefined : decodeDecisionCursor(options.cursor)

        if (options.cursor !== undefined && after === undefined)
          return yield* new BadRequestError('Invalid decision cursor')

        if (after !== undefined)
          filters.push(sql`(${createdAtMillis}, ${decisions.id}) < (${after.createdAt}, ${after.id})`)

        const limit = options.limit ?? 50

        const rows = yield* db
          .select()
          .from(decisions)
          .where(and(...filters))
          .orderBy(desc(createdAtMillis), desc(decisions.id))
          .limit(limit + 1)
          .offset(after === undefined ? (options.offset ?? 0) : 0)

        const page = rows.slice(0, limit)
        const last = page.at(-1)

        return {
          items: page.map(toDecision),
          ...(rows.length > limit && last !== undefined
            ? { nextCursor: encodeDecisionCursor({ createdAt: last.createdAt.toISOString(), id: last.id }) }
            : undefined)
        }
      })

    const requireMissionVisible = (actor: ActorContext, missionId: string) =>
      Effect.gen(function* () {
        const [found] = yield* db
          .select({ id: missions.id, workspaceId: missions.workspaceId })
          .from(missions)
          .where(eq(missions.id, missionId))
          .limit(1)

        if (found === undefined) return yield* new NotFoundError('Mission not found')

        yield* hideForbiddenAsNotFound(
          workspaceAccess.requireWorkspaceMember(actor, found.workspaceId),
          'Mission not found'
        )

        const reader = teamReaderOf(actor)

        const [visible] = yield* db
          .select({ id: missions.id })
          .from(missions)
          .where(
            and(
              eq(missions.id, found.id),
              eq(missions.workspaceId, found.workspaceId),
              readableMission(missions.id, reader),
              or(isNull(missions.visionId), readableVision(missions.visionId, reader))
            )
          )
          .limit(1)

        if (visible === undefined) return yield* new NotFoundError('Mission not found')

        return found
      })

    const requireVisionVisible = (actor: ActorContext, visionId: string) =>
      Effect.gen(function* () {
        const [found] = yield* db
          .select({ id: visions.id, workspaceId: visions.workspaceId })
          .from(visions)
          .where(eq(visions.id, visionId))
          .limit(1)

        if (found === undefined) return yield* new NotFoundError('Vision not found')

        yield* hideForbiddenAsNotFound(
          workspaceAccess.requireWorkspaceMember(actor, found.workspaceId),
          'Vision not found'
        )

        const [visible] = yield* db
          .select({ id: visions.id })
          .from(visions)
          .where(
            and(
              eq(visions.id, found.id),
              eq(visions.workspaceId, found.workspaceId),
              readableVision(visions.id, teamReaderOf(actor))
            )
          )
          .limit(1)

        if (visible === undefined) return yield* new NotFoundError('Vision not found')

        return found
      })

    const assertExpectedStatus = (decision: DecisionRow, expectedStatus: Decision['status'] | undefined) => {
      if (expectedStatus !== undefined && decision.status !== expectedStatus)
        throw new BadRequestError('Decision expectedStatus does not match current status')
    }

    return DecisionService.of({
      list: (scopeType, scopeId, options = {}) => listForScope(scopeType, scopeId, options),
      get: decisionId =>
        Effect.gen(function* () {
          return toDecision(yield* findDecision(decisionId))
        }),
      requireMissionVisible,
      requireVisionVisible,
      proposeCreate: (actor, input) => {
        const rendered = renderDecisionProposal(input, 'create')

        return proposalService.propose(actor, {
          workspaceId: input.workspaceId,
          ...(input.teamId === undefined ? undefined : { teamId: input.teamId }),
          ...(input.taskId === undefined ? undefined : { taskId: input.taskId }),
          target: { type: 'decision', scopeType: input.scopeType, scopeId: input.scopeId },
          title: rendered.title,
          summary: rendered.summary,
          riskLevel: 'low',
          approvalPolicy: input.approvalPolicy,
          payload: { decision: decisionPayload(input) },
          renderedDiff: rendered.renderedDiff,
          riskSummary: rendered.riskSummary
        })
      },
      proposeUpdate: (actor, input) => proposeExisting(actor, 'update', input),
      proposeSupersede: (actor, input) => proposeExisting(actor, 'supersede', input),
      proposeDeprecate: (actor, input) => proposeExisting(actor, 'deprecate', input),
      applyProposal: (actor, proposalId) =>
        Effect.gen(function* () {
          const [proposal] = yield* db.select().from(proposals).where(eq(proposals.id, proposalId)).limit(1)

          if (!proposal) return yield* new NotFoundError('Proposal not found')

          if (proposal.targetType !== 'decision') return yield* new BadRequestError('Proposal target is not decision')

          if (proposal.status !== 'approved')
            return yield* new BadRequestError('Decision Proposal must be approved before apply')

          const revision = yield* latestRevision(proposalId)
          const payload = revision.payloadJson.decision

          if (payload === undefined)
            return yield* new BadRequestError('Decision Proposal payload missing decision target')
          const operation = stringField(payload, 'operation')
          const now = yield* currentDate

          const enqueueDecisionIn = (tx: EmbeddingDb, row: DecisionRow) =>
            Effect.gen(function* () {
              const resolved = yield* resolveDecisionEffectiveTeamIn(tx, row.workspaceId, row.scopeType, row.scopeId)

              if (!resolved.eligible) return

              yield* enqueueEmbeddingSourceIn(tx, {
                workspaceId: row.workspaceId,
                sourceType: 'decision',
                sourceId: row.id,
                parentType: 'decision',
                parentId: row.id,
                ownerTeamId: resolved.effectiveTeamId,
                now
              })
            })

          const applied = yield* db.transaction(tx =>
            Effect.gen(function* () {
              if (operation === 'update') {
                const current = yield* findDecision(stringField(payload, 'decisionId'))
                assertExpectedStatus(current, optionalStatusField(payload))
                const content = decisionContentFromPayload(payload)

                const [updated] = yield* tx
                  .update(decisions)
                  .set({
                    title: content.title,
                    decision: content.decision,
                    rationale: content.rationale,
                    alternativesJson: content.alternatives,
                    consequencesJson: content.consequences,
                    sourceProposalId: proposal.id,
                    sourceTaskId: proposal.taskId,
                    updatedAt: now
                  })
                  .where(eq(decisions.id, current.id))
                  .returning()

                if (!updated) return yield* Effect.die(new Error('Decision update did not return a row'))

                yield* enqueueDecisionIn(tx, updated)

                return updated
              }

              if (operation === 'deprecate') {
                const current = yield* findDecision(stringField(payload, 'decisionId'))
                assertExpectedStatus(current, optionalStatusField(payload))

                const [deprecated] = yield* tx
                  .update(decisions)
                  .set({
                    status: 'deprecated',
                    sourceProposalId: proposal.id,
                    sourceTaskId: proposal.taskId,
                    updatedAt: now
                  })
                  .where(eq(decisions.id, current.id))
                  .returning()

                if (!deprecated) return yield* Effect.die(new Error('Decision deprecate did not return a row'))

                yield* enqueueDecisionIn(tx, deprecated)

                return deprecated
              }

              const content = decisionContentFromPayload(payload)
              let supersededDecisionId: string | undefined
              let scopeType: DecisionScopeType
              let scopeId: string

              if (operation === 'supersede') {
                const current = yield* findDecision(stringField(payload, 'decisionId'))
                assertExpectedStatus(current, optionalStatusField(payload))
                supersededDecisionId = current.id
                scopeType = current.scopeType
                scopeId = current.scopeId

                const [superseded] = yield* tx
                  .update(decisions)
                  .set({
                    status: 'superseded',
                    sourceProposalId: proposal.id,
                    sourceTaskId: proposal.taskId,
                    updatedAt: now
                  })
                  .where(eq(decisions.id, current.id))
                  .returning()

                if (superseded !== undefined) yield* enqueueDecisionIn(tx, superseded)
              } else if (operation === 'create') {
                scopeType = scopeTypeField(payload)
                scopeId = stringField(payload, 'scopeId')
              } else {
                return yield* new BadRequestError('Decision Proposal operation is not supported')
              }

              const [decision] = yield* tx
                .insert(decisions)
                .values({
                  id: createId(),
                  workspaceId: proposal.workspaceId,
                  scopeType,
                  scopeId,
                  title: content.title,
                  status: 'active',
                  decision: content.decision,
                  rationale: content.rationale,
                  alternativesJson: content.alternatives,
                  consequencesJson: content.consequences,
                  sourceProposalId: proposal.id,
                  sourceTaskId: proposal.taskId,
                  supersedesDecisionId: supersededDecisionId ?? null,
                  approvedByActorType: actor.actorType,
                  approvedByActorId: actor.actorId,
                  createdAt: now,
                  updatedAt: now
                })
                .returning()

              if (!decision) return yield* Effect.die(new Error('Decision insert did not return a row'))

              yield* enqueueDecisionIn(tx, decision)

              return decision
            })
          )

          return toDecision(applied)
        })
    })
  })
)
