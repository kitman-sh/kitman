import { decodeJsonStringSync } from '@kitman/core/json'
import { currentDate, toDate } from '@kitman/core/time'
import * as RuntimeType from '@kitman/core/runtime-type'
import {
  ApprovalQueueSourceTypes,
  createId,
  ProposalStatuses,
  type ApprovalQueueCapability,
  type ApprovalQueueItem,
  type ApprovalQueuePage,
  type ApprovalQueueSourceType,
  type Proposal,
  type ProposalRiskLevel
} from '@kitman/core'
import { approvalQueueSnapshotItems, approvalQueueSnapshots, hostedMcpApprovals, proposals, visions } from '@kitman/db'
import { and, asc, desc, eq, gt, gte, ilike, inArray, isNull, lte, notInArray, or, sql } from 'drizzle-orm'
import { digestSha256 } from '@kitman/core/crypto'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import type { ActorContext } from '../auth/actor-context'
import { canonicalActorIdentity, teamReaderOf } from '../auth/actor-context'
import { BadRequestError } from '../http-error'
import { Db, type DbValue } from '../infra/db'
import { approvalFromRow } from './hosted-mcp-approval.service'
import { readableMissionProposal } from './mission-proposal-visibility'
import { proposalActionAuthority } from './proposal-action-authority'
import { aloneInTeam, proposalTeamIds } from './proposal-sole-approver'

export type ApprovalQueueStatus = Proposal['status'] | 'waiting_for_interaction'

type ApprovalQueueAge = 'all' | '24h' | '7d' | '30d'

type ApprovalQueueScope = 'workspace' | 'team'

type ApprovalQueueQuery = {
  readonly type?: ApprovalQueueSourceType
  readonly status?: ApprovalQueueStatus
  readonly riskLevel?: ProposalRiskLevel
  readonly age?: ApprovalQueueAge
  readonly target?: string
  readonly scope?: ApprovalQueueScope
  readonly proposer?: string
  readonly reviewer?: string
  readonly search?: string
  readonly limit?: number
  readonly cursor?: string
}

export type ApprovalQueueListInput = {
  readonly actor: ActorContext
  readonly workspaceRole?: string
  readonly workspaceId: string
  readonly teamId: string
  readonly includeMcp: boolean
  /** Proposals the actor may not see; left out of every page. */
  readonly hiddenProposalIds?: readonly string[]
  readonly query: ApprovalQueueQuery
  readonly now?: Date
}

interface ApprovalQueueServiceValue {
  readonly list: (input: ApprovalQueueListInput) => Effect.Effect<ApprovalQueuePage, Error>
}

export class ApprovalQueueService extends Context.Service<ApprovalQueueService, ApprovalQueueServiceValue>()(
  'ApprovalQueueService'
) {}

const DefaultApprovalQueueLimit = 50

const MaximumApprovalQueueLimit = 100

const MaximumApprovalQueueCursorLength = 512

const ApprovalQueueCursorVersion = 3

const MaximumApprovalQueueSnapshotItemsPerSource = 500

const ApprovalQueueSnapshotTtlMs = 15 * 60_000

type ApprovalQueueCursor = {
  readonly fingerprint: string
  readonly snapshotId: string
  readonly offset: number
}

type RankedApprovalQueueItem = {
  readonly item: ApprovalQueueItem
  readonly createdAt: Date
  readonly sourceRank: number
  readonly id: string
}

export function approvalQueueFingerprint(
  input: Pick<ApprovalQueueListInput, 'actor' | 'workspaceRole' | 'workspaceId' | 'teamId' | 'includeMcp' | 'query'>
) {
  return digestSha256(
    JSON.stringify({
      workspaceId: input.workspaceId,
      teamId: input.teamId,
      actor: canonicalActorIdentity(input.actor),
      workspaceRole: input.workspaceRole ?? null,
      includeMcp: input.includeMcp,
      type: input.query.type ?? null,
      status: input.query.status ?? null,
      riskLevel: input.query.riskLevel ?? null,
      age: input.query.age ?? 'all',
      target: input.query.target?.trim() ?? '',
      scope: input.query.scope ?? null,
      proposer: input.query.proposer?.trim() ?? '',
      reviewer: input.query.reviewer?.trim() ?? '',
      search: input.query.search?.trim() ?? ''
    }),
    'base64url'
  ).slice(0, 24)
}

export function encodeApprovalQueueCursor(cursor: ApprovalQueueCursor) {
  return Buffer.from(
    JSON.stringify([ApprovalQueueCursorVersion, cursor.fingerprint, cursor.snapshotId, cursor.offset]),
    'utf8'
  ).toString('base64url')
}

export function decodeApprovalQueueCursor(value: string, expectedFingerprint: string): ApprovalQueueCursor {
  try {
    if (value.length > MaximumApprovalQueueCursorLength || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error()
    const decoded = Buffer.from(value, 'base64url').toString('utf8')

    if (Buffer.from(decoded, 'utf8').toString('base64url') !== value) throw new Error()
    const payload = decodeJsonStringSync(decoded)

    if (!Array.isArray(payload) || payload.length !== 4) throw new Error()
    const [version, fingerprint, snapshotId, offset] = payload

    if (
      version !== ApprovalQueueCursorVersion ||
      fingerprint !== expectedFingerprint ||
      !RuntimeType.isString(snapshotId) ||
      snapshotId.length < 1 ||
      snapshotId.length > 64 ||
      !RuntimeType.isNumber(offset) ||
      !Number.isSafeInteger(offset) ||
      offset < 1 ||
      offset > 1_500
    )
      throw new Error()

    return { fingerprint, snapshotId, offset }
  } catch {
    throw new BadRequestError('The Approval Queue continuation cursor is invalid for this scope and filter.')
  }
}

function ageCutoff(age: ApprovalQueueAge | undefined, asOf: Date) {
  if (!age || age === 'all') return
  const hoursByAge = { '24h': 24, '7d': 168, '30d': 720 } satisfies Record<Exclude<ApprovalQueueAge, 'all'>, number>
  const hours = hoursByAge[age]

  return toDate(asOf.getTime() - hours * 3_600_000)
}

function compareRanked(left: RankedApprovalQueueItem, right: RankedApprovalQueueItem) {
  return (
    right.createdAt.getTime() - left.createdAt.getTime() ||
    left.sourceRank - right.sourceRank ||
    left.id.localeCompare(right.id)
  )
}

function reviewerForMode(mode: string) {
  if (mode === 'require_workspace_owner_or_admin') return 'Workspace owner or admin'

  if (mode === 'require_other_team_member') return 'Other team member'

  return 'Policy reviewer'
}

function denied(reason: string): ApprovalQueueCapability {
  return { available: false, reason }
}

function allowed(reason: string): ApprovalQueueCapability {
  return { available: true, reason }
}

export function approvalCapabilities(input: {
  actor: ActorContext
  workspaceRole?: string
  type: ApprovalQueueSourceType
  status: ApprovalQueueStatus
  policyMode?: string
  proposedByActorType?: string
  proposedByActorId?: string
  delegatedByUserId?: string | null
  targetType?: string
  nobodyElseCanApprove?: boolean
  /** The owner of the Vision a mission Proposal is for. */
  visionOwnerId?: string | null
  expiresAt?: Date
  asOf: Date
}): ApprovalQueueItem['capabilities'] {
  const ownerOrAdmin = input.workspaceRole === 'owner' || input.workspaceRole === 'admin'

  const base = {
    approve: denied('This item cannot be approved.'),
    reject: denied('This item cannot be rejected.'),
    apply: denied('This item cannot be applied.')
  }

  if (input.type === 'mcp') {
    if (input.expiresAt === undefined || input.expiresAt <= input.asOf)
      return {
        ...base,
        approve: denied('This request expired. Refresh the queue.'),
        reject: denied('This request expired. Refresh the queue.')
      }

    if (!ownerOrAdmin || input.actor.actorType === 'agent')
      return {
        ...base,
        approve: denied('Workspace owner or admin authority is required.'),
        reject: denied('Workspace owner or admin authority is required.')
      }

    return {
      ...base,
      approve: allowed('Workspace owner or admin may approve.'),
      reject: allowed('Workspace owner or admin may reject.')
    }
  }

  const authorityInput = {
    actor: input.actor,
    ...(input.workspaceRole === undefined ? undefined : { workspaceRole: input.workspaceRole }),
    // SAFETY: the status was validated against ProposalStatuses by the route schema.
    status: input.status as Proposal['status'],
    policyMode: input.policyMode ?? 'require_other_team_member',
    proposedByActorType: input.proposedByActorType ?? 'agent',
    proposedByActorId: input.proposedByActorId ?? 'unknown',
    delegatedByUserId: input.delegatedByUserId ?? null,
    ...(input.targetType === undefined ? undefined : { targetType: input.targetType }),
    ...(input.nobodyElseCanApprove === undefined ? undefined : { nobodyElseCanApprove: input.nobodyElseCanApprove }),
    ...(input.visionOwnerId === undefined ? undefined : { visionOwnerId: input.visionOwnerId })
  }

  const approve = proposalActionAuthority({ ...authorityInput, action: 'approve' })
  const reject = proposalActionAuthority({ ...authorityInput, action: 'reject' })

  return {
    ...base,
    approve,
    reject
  }
}

const escapeLike = (value: string) => value.replaceAll(/[\\%_]/g, character => `\\${character}`)

function textFilter(value: string | undefined) {
  const trimmed = value?.trim()

  return trimmed ? `%${escapeLike(trimmed)}%` : undefined
}

function safeEvidenceValue<ValueType>(value: ValueType) {
  if (!RuntimeType.isString(value) || value.length < 1 || value.length > 200) return

  return /(?:bearer\s+|sk-[a-z0-9_-]+|api[_-]?key|secret|token)/i.test(value) ? undefined : value
}

function proposalScopeCondition(scope: ApprovalQueueScope | undefined, teamId: string) {
  if (scope === 'workspace') return isNull(proposals.teamId)

  if (scope === 'team') return eq(proposals.teamId, teamId)

  return or(isNull(proposals.teamId), eq(proposals.teamId, teamId))
}

function approvalSourceCompleteness(
  source: ApprovalQueueSourceType,
  includeMcp: boolean,
  proposalCount: number,
  mcpCount: number
) {
  if (source === 'mcp' && !includeMcp) {
    return { source, state: 'not_authorized' as const, reason: 'Workspace owner or admin authority is required.' }
  }

  const reachedSourceLimit =
    (source === 'proposal' && proposalCount > MaximumApprovalQueueSnapshotItemsPerSource) ||
    (source === 'mcp' && mcpCount > MaximumApprovalQueueSnapshotItemsPerSource)

  if (reachedSourceLimit) {
    return {
      source,
      state: 'failed' as const,
      reason: 'The bounded snapshot reached its source limit. Narrow the filters for a complete result.'
    }
  }

  return { source, state: 'complete' as const }
}

export const ApprovalQueueServiceLive = Layer.effect(
  ApprovalQueueService,
  Effect.gen(function* () {
    const db = yield* Db

    type ApprovalQueueDatabase = Pick<DbValue, 'execute' | 'insert' | 'select'>

    const collect = (database: ApprovalQueueDatabase, input: ApprovalQueueListInput) =>
      Effect.gen(function* () {
        const fingerprint = approvalQueueFingerprint(input)
        const cursor = input.query.cursor ? decodeApprovalQueueCursor(input.query.cursor, fingerprint) : undefined
        const decisionAt = input.now ?? (yield* currentDate)

        const actorDigest = digestSha256(
          `${canonicalActorIdentity(input.actor)}:${input.workspaceRole ?? ''}`,
          'base64url'
        ).slice(0, 32)

        const limit = Math.min(Math.max(input.query.limit ?? DefaultApprovalQueueLimit, 1), MaximumApprovalQueueLimit)

        if (cursor !== undefined) {
          const [snapshot] = yield* database
            .select()
            .from(approvalQueueSnapshots)
            .where(
              and(
                eq(approvalQueueSnapshots.id, cursor.snapshotId),
                eq(approvalQueueSnapshots.fingerprint, fingerprint),
                eq(approvalQueueSnapshots.workspaceId, input.workspaceId),
                eq(approvalQueueSnapshots.teamId, input.teamId),
                eq(approvalQueueSnapshots.actorDigest, actorDigest),
                gt(approvalQueueSnapshots.expiresAt, decisionAt)
              )
            )
            .limit(1)

          if (snapshot === undefined)
            return yield* new BadRequestError('The Approval Queue continuation snapshot expired. Refresh the queue.')

          const rows = yield* database
            .select()
            .from(approvalQueueSnapshotItems)
            .where(
              and(
                eq(approvalQueueSnapshotItems.snapshotId, snapshot.id),
                gte(approvalQueueSnapshotItems.ordinal, cursor.offset)
              )
            )
            .orderBy(asc(approvalQueueSnapshotItems.ordinal))
            .limit(limit + 1)

          const hasNextPage = rows.length > limit
          const pageRows = rows.slice(0, limit)

          return {
            items: pageRows.map(row => row.itemJson),
            pageInfo: hasNextPage
              ? {
                  hasNextPage: true as const,
                  endCursor: encodeApprovalQueueCursor({
                    fingerprint,
                    snapshotId: snapshot.id,
                    offset: cursor.offset + limit
                  })
                }
              : { hasNextPage: false as const },
            freshness: { state: 'current' as const, asOf: snapshot.createdAt.toISOString() },
            completeness: snapshot.completenessJson,
            actionableCount: {
              value: snapshot.actionableCount,
              confidence: snapshot.actionableConfidence
            }
          }
        }

        const asOf = decisionAt
        const cutoff = ageCutoff(input.query.age, asOf)
        const sourceLimit = MaximumApprovalQueueSnapshotItemsPerSource + 1
        const includes = (type: ApprovalQueueSourceType) => !input.query.type || input.query.type === type
        const target = textFilter(input.query.target)
        const proposer = textFilter(input.query.proposer)
        const reviewer = textFilter(input.query.reviewer?.replaceAll(' ', '_'))
        const search = textFilter(input.query.search)
        const proposalSearch = sql`coalesce(${proposals.title}, '') || ' ' || coalesce(${proposals.summary}, '') || ' ' || coalesce(${proposals.targetType}, '') || ' ' || coalesce(${proposals.targetId}, '') || ' ' || coalesce(${proposals.proposedByActorType}, '') || ' ' || coalesce(${proposals.proposedByActorId}, '') || ' ' || coalesce(${proposals.delegatedByUserId}, '') || ' ' || coalesce(${proposals.approvalPolicyJson}->>'mode', '')`

        const proposalStatusParticipates =
          // SAFETY: widening for a membership check; the value itself is not narrowed by this cast.
          !input.query.status || ProposalStatuses.includes(input.query.status as Proposal['status'])

        const proposalRows =
          includes('proposal') && proposalStatusParticipates
            ? yield* database
                .select()
                .from(proposals)
                .where(
                  and(
                    eq(proposals.workspaceId, input.workspaceId),
                    proposalScopeCondition(input.query.scope, input.teamId),
                    readableMissionProposal(teamReaderOf(input.actor)),
                    input.hiddenProposalIds?.length
                      ? notInArray(proposals.id, [...input.hiddenProposalIds])
                      : undefined,
                    lte(proposals.createdAt, asOf),
                    cutoff ? gte(proposals.createdAt, cutoff) : undefined,
                    // SAFETY: the status was validated against ProposalStatuses by the route schema.
                    input.query.status ? eq(proposals.status, input.query.status as Proposal['status']) : undefined,
                    input.query.riskLevel ? eq(proposals.riskLevel, input.query.riskLevel) : undefined,
                    target
                      ? and(
                          ilike(proposalSearch, target),
                          or(
                            ilike(proposals.targetType, target),
                            ilike(proposals.targetId, target),
                            ilike(proposals.title, target)
                          )
                        )
                      : undefined,
                    proposer
                      ? and(
                          ilike(proposalSearch, proposer),
                          or(
                            ilike(
                              sql`${proposals.proposedByActorType} || ':' || ${proposals.proposedByActorId}`,
                              proposer
                            ),
                            ilike(proposals.proposedByActorId, proposer),
                            ilike(proposals.delegatedByUserId, proposer)
                          )
                        )
                      : undefined,
                    reviewer
                      ? and(
                          ilike(proposalSearch, reviewer),
                          ilike(sql`${proposals.approvalPolicyJson}->>'mode'`, reviewer)
                        )
                      : undefined,
                    search
                      ? and(
                          ilike(proposalSearch, search),
                          or(
                            ilike(proposals.title, search),
                            ilike(proposals.summary, search),
                            ilike(proposals.targetId, search)
                          )
                        )
                      : undefined
                  )
                )
                .orderBy(desc(proposals.createdAt), asc(proposals.id))
                .limit(sourceLimit)
            : []

        const mcpProposerParticipates =
          !input.query.proposer?.trim() || 'mcp:delegated-agent'.includes(input.query.proposer.trim().toLowerCase())

        const mcpReviewerParticipates =
          !input.query.reviewer?.trim() ||
          'workspace owner or admin'.includes(input.query.reviewer.trim().toLowerCase())

        const mcpRows =
          input.includeMcp &&
          includes('mcp') &&
          input.query.scope !== 'team' &&
          (!input.query.status || input.query.status === 'waiting_for_interaction') &&
          (!input.query.riskLevel || input.query.riskLevel === 'high') &&
          mcpProposerParticipates &&
          mcpReviewerParticipates
            ? yield* database
                .select()
                .from(hostedMcpApprovals)
                .where(
                  and(
                    eq(hostedMcpApprovals.workspaceId, input.workspaceId),
                    eq(hostedMcpApprovals.status, 'waiting_for_interaction'),
                    gt(hostedMcpApprovals.expiresAt, decisionAt),
                    lte(hostedMcpApprovals.createdAt, asOf),
                    cutoff ? gte(hostedMcpApprovals.createdAt, cutoff) : undefined,
                    target ? ilike(hostedMcpApprovals.safeSearchText, target) : undefined,
                    search ? ilike(hostedMcpApprovals.safeSearchText, search) : undefined
                  )
                )
                .orderBy(desc(hostedMcpApprovals.createdAt), asc(hostedMcpApprovals.executionId))
                .limit(sourceLimit)
            : []

        const proposalSnapshotRows = proposalRows.slice(0, MaximumApprovalQueueSnapshotItemsPerSource)
        const mcpSnapshotRows = mcpRows.slice(0, MaximumApprovalQueueSnapshotItemsPerSource)

        const viewer = input.actor.actorType === 'human' ? input.actor.userId : undefined

        const teamOfViewersProposal = yield* proposalTeamIds(
          database,
          proposalSnapshotRows.filter(row => viewer !== undefined && row.delegatedByUserId === viewer)
        )

        const missionVisionIds = [
          ...new Set(
            proposalSnapshotRows.flatMap(row =>
              row.targetType === 'mission' && row.targetId !== null ? [row.targetId] : []
            )
          )
        ]

        const visionOwners = new Map(
          missionVisionIds.length === 0
            ? []
            : (yield* database
                .select({ id: visions.id, ownerId: visions.ownerId })
                .from(visions)
                .where(inArray(visions.id, missionVisionIds))).map(vision => [vision.id, vision.ownerId] as const)
        )

        const viewerAloneIn = new Map<string | null, boolean>()

        if (viewer !== undefined)
          for (const teamId of new Set(teamOfViewersProposal.values()))
            viewerAloneIn.set(teamId, yield* aloneInTeam(database, input.workspaceId, teamId, viewer))

        const ranked: RankedApprovalQueueItem[] = [
          ...proposalSnapshotRows.map(row => {
            const reviewerLabel = reviewerForMode(row.approvalPolicyJson.mode)

            const scope =
              row.teamId === null
                ? { kind: 'workspace' as const, workspaceId: row.workspaceId, label: `Workspace ${row.workspaceId}` }
                : {
                    kind: 'team' as const,
                    workspaceId: row.workspaceId,
                    teamId: row.teamId,
                    label: `Team ${row.teamId}`
                  }

            return {
              id: row.id,
              createdAt: row.createdAt,
              sourceRank: 0,
              item: {
                id: row.id,
                type: 'proposal' as const,
                status: row.status,
                riskLevel: row.riskLevel,
                title: row.title,
                summary: row.summary,
                target: `${row.targetType} ${row.targetId ?? ''}`.trim(),
                scope,
                proposer: `${row.proposedByActorType}:${row.proposedByActorId}`,
                reviewer: reviewerLabel,
                createdAt: row.createdAt.toISOString(),
                updatedAt: row.updatedAt.toISOString(),
                safeDiffSummary: `${row.targetType} Proposal, ${row.riskLevel} risk`,
                checkSummary: 'Review the Proposal evidence before deciding.',
                rollbackNotes: 'Rollback is captured by Proposal application metadata.',
                evidenceLinks: [
                  { label: 'Open proposal', path: `/decisions/approvals?target=${encodeURIComponent(row.id)}` }
                ],
                capabilities: approvalCapabilities({
                  actor: input.actor,
                  ...(input.workspaceRole === undefined ? undefined : { workspaceRole: input.workspaceRole }),
                  type: 'proposal',
                  status: row.status,
                  policyMode: row.approvalPolicyJson.mode,
                  proposedByActorType: row.proposedByActorType,
                  proposedByActorId: row.proposedByActorId,
                  delegatedByUserId: row.delegatedByUserId,
                  targetType: row.targetType,
                  nobodyElseCanApprove:
                    teamOfViewersProposal.has(row.id) &&
                    viewerAloneIn.get(teamOfViewersProposal.get(row.id) ?? null) === true,
                  ...(row.targetType === 'mission'
                    ? { visionOwnerId: visionOwners.get(row.targetId ?? '') ?? null }
                    : undefined),
                  asOf
                })
              }
            }
          }),
          ...mcpSnapshotRows.map(row => {
            const record = approvalFromRow(row)
            const operationName = record.interaction.operationName ?? 'MCP operation'
            const details = record.interaction.details ?? {}
            const safeName = safeEvidenceValue(details.newName) ?? safeEvidenceValue(details.newSlug)

            return {
              id: row.executionId,
              createdAt: row.createdAt,
              sourceRank: 2,
              item: {
                id: row.executionId,
                type: 'mcp' as const,
                status: 'waiting_for_interaction' as const,
                riskLevel: 'high' as const,
                title: operationName === 'updateWorkspace' ? 'Rename Workspace' : 'Approve MCP operation',
                summary: safeName
                  ? `Workspace ${row.workspaceId} → ${safeName}`
                  : 'An authority-sensitive MCP operation requires review.',
                target: `Workspace ${row.workspaceId}`,
                scope: {
                  kind: 'workspace' as const,
                  workspaceId: row.workspaceId,
                  label: `Workspace ${row.workspaceId}`
                },
                proposer: 'mcp:delegated-agent',
                reviewer: 'Workspace owner or admin',
                createdAt: row.createdAt.toISOString(),
                updatedAt: row.updatedAt.toISOString(),
                expiresAt: row.expiresAt.toISOString(),
                safeDiffSummary:
                  operationName === 'updateWorkspace'
                    ? 'Workspace rename requested through MCP.'
                    : 'Authority-sensitive MCP operation.',
                checkSummary: 'Review the named operation and bounded evidence before it expires.',
                rollbackNotes: 'Reject to leave current state unchanged.',
                evidenceLinks: [{ label: 'Open workspace settings', path: '/settings' }],
                capabilities: approvalCapabilities({
                  actor: input.actor,
                  ...(input.workspaceRole === undefined ? undefined : { workspaceRole: input.workspaceRole }),
                  type: 'mcp',
                  status: 'waiting_for_interaction',
                  expiresAt: row.expiresAt,
                  asOf: decisionAt
                })
              }
            }
          })
        ].sort(compareRanked)

        const hasNextPage = ranked.length > limit
        const pageRows = ranked.slice(0, limit)

        const completeness = ApprovalQueueSourceTypes.map(source =>
          approvalSourceCompleteness(source, input.includeMcp, proposalRows.length, mcpRows.length)
        )

        const actionableCount = ranked.filter(row =>
          Object.values(row.item.capabilities).some(capability => capability.available)
        ).length

        const actionableConfidence = completeness.every(source => source.state === 'complete')
          ? ('exact' as const)
          : ('lower_bound' as const)

        const snapshotId = createId()

        if (hasNextPage) {
          yield* database.execute(sql`
            delete from ${approvalQueueSnapshots}
            where ${approvalQueueSnapshots.id} in (
              select ${approvalQueueSnapshots.id}
              from ${approvalQueueSnapshots}
              where ${approvalQueueSnapshots.expiresAt} <= ${decisionAt}
              order by ${approvalQueueSnapshots.expiresAt} asc
              limit 100
            )
          `)
          yield* database.insert(approvalQueueSnapshots).values({
            id: snapshotId,
            fingerprint,
            workspaceId: input.workspaceId,
            teamId: input.teamId,
            actorDigest,
            completenessJson: completeness,
            actionableCount,
            actionableConfidence,
            createdAt: asOf,
            expiresAt: toDate(asOf.getTime() + ApprovalQueueSnapshotTtlMs)
          })
          yield* database
            .insert(approvalQueueSnapshotItems)
            .values(ranked.map((row, ordinal) => ({ snapshotId, ordinal, itemJson: row.item })))
        }

        return {
          items: pageRows.map(row => row.item),
          pageInfo: hasNextPage
            ? {
                hasNextPage: true as const,
                endCursor: encodeApprovalQueueCursor({
                  fingerprint,
                  snapshotId,
                  offset: limit
                })
              }
            : { hasNextPage: false as const },
          freshness: { state: 'current' as const, asOf: asOf.toISOString() },
          completeness,
          actionableCount: {
            value: actionableCount,
            confidence: actionableConfidence
          }
        }
      })

    const list = (input: ApprovalQueueListInput) =>
      input.query.cursor !== undefined
        ? collect(db, input)
        : db.transaction(tx =>
            Effect.gen(function* () {
              yield* tx.execute(sql.raw('set local transaction isolation level repeatable read'))

              return yield* collect(tx, input)
            })
          )

    return ApprovalQueueService.of({ list })
  })
)
