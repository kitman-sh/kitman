import { encodeJsonStringSync } from '@kitman/core/json'
import { InternalError } from '../http-error'
import { toDate } from '@kitman/core/time'
import { hostedMcpApprovals, members, proposalRevisions, proposals } from '@kitman/db'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { PgDialect } from 'drizzle-orm/pg-core'
import { describe, expect, test, it } from '@effect/vitest'
import { Db } from '../infra/db'
import {
  ApprovalQueueService,
  ApprovalQueueServiceLive,
  approvalCapabilities,
  approvalQueueFingerprint,
  decodeApprovalQueueCursor,
  encodeApprovalQueueCursor
} from './approval-queue.service'

const now = toDate('2026-07-23T12:00:00.000Z')

const actor = { actorType: 'human', actorId: 'user-3', userId: 'user-3' } as const

const proposalRow = {
  id: 'proposal-1',
  workspaceId: 'workspace-1',
  teamId: 'team-1',
  taskId: null,
  targetType: 'task',
  targetId: 'task-1',
  title: 'Review task proposal',
  summary: 'A task update needs review.',
  status: 'proposed',
  riskLevel: 'medium',
  askerWriting: false,
  approvalPolicyJson: {
    mode: 'require_other_team_member',
    requireDifferentApprover: true,
    autonomousAgentApprovalAllowed: false,
    deniedViolationCodes: []
  },
  proposedByActorType: 'human',
  proposedByActorId: 'user-1',
  delegatedByUserId: null,
  missionId: null,
  pmVisionId: null,
  createdAt: now,
  updatedAt: now
} satisfies typeof proposals.$inferSelect

const mcpRow = {
  executionId: 'execution-1',
  workspaceId: 'workspace-1',
  approvalActorKey: 'human:user-1',
  ownerDigest: 'owner',
  status: 'waiting_for_interaction',
  interactionJson: {
    operationName: 'updateWorkspace',
    message: 'Review the proposed Workspace name.',
    args: { workspaceId: 'workspace-1', newName: 'Platform', token: 'sk-browser-secret' },
    approvalPolicy: { apiKey: 'sk-policy-secret' },
    details: { newName: 'Platform' }
  },
  decisionAction: null,
  decidedByActorKey: null,
  decidedAt: null,
  createdAt: now,
  expiresAt: toDate('2026-07-23T13:00:00.000Z'),
  safeSearchText: 'workspace-1 updateWorkspace Platform',
  updatedAt: now
} satisfies typeof hostedMcpApprovals.$inferSelect

function serviceWithRows(
  limits: number[],
  selectedTables: unknown[] = [],
  rows: {
    proposal?: typeof proposals.$inferSelect
    mcp?: typeof hostedMcpApprovals.$inferSelect
    otherMembers?: readonly { readonly userId: string }[]
  } = {}
) {
  const db = {
    select: () => ({
      from: <TableType>(table: TableType) => ({
        where: () => ({
          limit: () => {
            selectedTables.push(table)

            return Effect.succeed(table === members ? (rows.otherMembers ?? []) : [])
          },
          orderBy: () =>
            table === proposalRevisions
              ? Effect.succeed([])
              : {
                  limit: (limit: number) => {
                    selectedTables.push(table)
                    limits.push(limit)

                    if (table === proposals) return Effect.succeed([rows.proposal ?? proposalRow])

                    if (table === hostedMcpApprovals) return Effect.succeed([rows.mcp ?? mcpRow])

                    return Effect.succeed([])
                  }
                }
        })
      })
    }),
    insert: () => ({ values: () => Effect.undefined }),
    execute: () => Effect.undefined,
    // SAFETY: test double; only the members this test exercises are provided.
    transaction: <A>(run: <TxType>(tx: TxType) => Effect.Effect<A, Error>) => run(db as never)
  }

  return Effect.runPromise(
    // SAFETY: test double; only the members this test exercises are provided.
    ApprovalQueueService.pipe(Effect.provide(ApprovalQueueServiceLive), Effect.provide(Context.make(Db, db as never)))
  )
}

describe('ApprovalQueueService', () => {
  it.effect('includes authorized workspace-scoped Proposals alongside the selected team queue', () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() =>
        serviceWithRows([], [], { proposal: { ...proposalRow, teamId: null } })
      )

      const page = yield* service.list({
        actor,
        workspaceId: 'workspace-1',
        teamId: 'team-1',
        includeMcp: false,
        query: { type: 'proposal' },
        now
      })

      expect(page.items).toEqual([
        expect.objectContaining({
          id: 'proposal-1',
          scope: { kind: 'workspace', workspaceId: 'workspace-1', label: 'Workspace workspace-1' }
        })
      ])
      expect(page.completeness).toContainEqual(expect.objectContaining({ source: 'mcp', state: 'not_authorized' }))
    })
  )

  it.effect("lets a Run's starter approve its proposal only when nobody else in the Workspace may", () =>
    Effect.gen(function* () {
      const fromViewersRun = {
        ...proposalRow,
        teamId: null,
        proposedByActorType: 'delegated_agent',
        proposedByActorId: 'run:run-1',
        delegatedByUserId: actor.userId
      }

      const approveFor = (otherMembers: readonly { readonly userId: string }[]) =>
        Effect.gen(function* () {
          const selectedTables = new Array<unknown>()

          const service = yield* Effect.promise(() =>
            serviceWithRows([], selectedTables, { proposal: fromViewersRun, otherMembers })
          )

          const page = yield* service.list({
            actor,
            workspaceId: 'workspace-1',
            teamId: 'team-1',
            includeMcp: false,
            query: { type: 'proposal' },
            now
          })

          return {
            available: page.items[0]?.capabilities.approve.available,
            memberReads: selectedTables.filter(table => table === members).length
          }
        })

      expect(yield* approveFor([])).toEqual({ available: true, memberReads: 1 })
      expect(yield* approveFor([{ userId: 'user-4' }])).toEqual({ available: false, memberReads: 1 })
    })
  )

  it.effect('redacts raw MCP arguments and policy from the browser page', () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() => serviceWithRows([]))

      const page = yield* service.list({
        actor,
        workspaceRole: 'admin',
        workspaceId: 'workspace-1',
        teamId: 'team-1',
        includeMcp: true,
        query: { limit: 10 },
        now
      })

      const serialized = encodeJsonStringSync(page)
      expect(serialized).not.toContain('args')
      expect(serialized).not.toContain('approvalPolicy')
      expect(serialized).not.toContain('token')
      expect(page.items.find(item => item.type === 'mcp')).toMatchObject({
        title: 'Rename Workspace',
        capabilities: { approve: { available: true } }
      })
    })
  )

  test('computes Proposal authority, self-approval, autonomous, delegated, and MCP expiry capabilities', () => {
    const base = {
      type: 'proposal' as const,
      status: 'proposed' as const,
      policyMode: 'require_other_team_member',
      proposedByActorType: 'human',
      proposedByActorId: 'author',
      delegatedByUserId: null,
      asOf: now
    }

    expect(approvalCapabilities({ ...base, actor }).approve.available).toBe(true)
    expect(
      approvalCapabilities({ ...base, actor: { actorType: 'human', actorId: 'author', userId: 'author' } }).approve
    ).toMatchObject({ available: false, reason: expect.stringContaining('different human') })
    expect(
      approvalCapabilities({
        ...base,
        actor: { actorType: 'delegated_agent', actorId: 'tool-1', delegatedByUserId: 'author', toolName: 'Codex' }
      }).approve.available
    ).toBe(false)
    expect(
      approvalCapabilities({ ...base, actor: { actorType: 'agent', actorId: 'agent-1', agentId: 'agent-1' } }).approve
    ).toMatchObject({ available: false, reason: expect.stringContaining('Autonomous') })
    expect(approvalCapabilities({ ...base, actor, status: 'approved', workspaceRole: 'member' }).apply.available).toBe(
      false
    )
    expect(approvalCapabilities({ ...base, actor, status: 'approved', workspaceRole: 'owner' }).apply.available).toBe(
      false
    )
    expect(
      approvalCapabilities({
        actor,
        workspaceRole: 'owner',
        type: 'mcp',
        status: 'waiting_for_interaction',
        expiresAt: now,
        asOf: now
      }).approve
    ).toMatchObject({ available: false, reason: expect.stringContaining('expired') })
  })

  test("lets the Vision's owner, a plain member, decide its mission Proposals", () => {
    const owner = { actorType: 'human', actorId: 'owner', userId: 'owner' } as const

    const mission = {
      actor: owner,
      workspaceRole: 'member',
      type: 'proposal' as const,
      status: 'proposed' as const,
      policyMode: 'require_workspace_owner_or_admin',
      proposedByActorType: 'agent',
      proposedByActorId: 'agent-1',
      delegatedByUserId: null,
      targetType: 'mission',
      asOf: now
    }

    expect(approvalCapabilities({ ...mission, visionOwnerId: 'owner' })).toMatchObject({
      approve: { available: true },
      reject: { available: true }
    })
    expect(approvalCapabilities({ ...mission, visionOwnerId: 'someone-else' }).approve.available).toBe(false)
  })

  test('uses the same owner-admin author policy for Proposal approve and reject capabilities', () => {
    const base = {
      actor: { actorType: 'human', actorId: 'user-1', userId: 'user-1' } as const,
      workspaceRole: 'owner',
      type: 'proposal' as const,
      status: 'proposed' as const,
      policyMode: 'require_workspace_owner_or_admin',
      proposedByActorType: 'human',
      proposedByActorId: 'user-1',
      delegatedByUserId: null,
      asOf: now
    }

    expect(approvalCapabilities(base)).toMatchObject({
      approve: { available: true },
      reject: { available: true }
    })
  })
  it.effect('merges canonical approval sources in deterministic order using bounded source reads', () =>
    Effect.gen(function* () {
      const limits: number[] = []
      const service = yield* Effect.promise(() => serviceWithRows(limits))

      const page = yield* service.list({
        actor,
        workspaceId: 'workspace-1',
        teamId: 'team-1',
        includeMcp: true,
        query: { limit: 2 },
        now
      })

      expect(limits).toEqual([501, 501])
      expect(page.items.map(item => item.type)).toEqual(['proposal', 'mcp'])
      expect(page.pageInfo).toEqual({ hasNextPage: false })
    })
  )

  test('binds compact continuation cursors to scope and filters', () => {
    const input = {
      actor,
      workspaceId: 'workspace-1',
      teamId: 'team-1',
      includeMcp: false,
      query: {
        status: 'proposed' as const,
        riskLevel: 'high' as const,
        target: 'task',
        scope: 'team' as const,
        proposer: 'user',
        reviewer: 'member',
        search: 'review'
      }
    }

    const fingerprint = approvalQueueFingerprint(input)

    const encoded = encodeApprovalQueueCursor({
      fingerprint,
      snapshotId: 'snapshot-1',
      offset: 50
    })

    expect(encoded.length).toBeLessThan(512)
    expect(decodeApprovalQueueCursor(encoded, fingerprint)).toMatchObject({
      fingerprint,
      snapshotId: 'snapshot-1',
      offset: 50
    })
    expect(() => decodeApprovalQueueCursor(encoded, approvalQueueFingerprint({ ...input, teamId: 'team-2' }))).toThrow(
      'invalid for this scope and filter'
    )
    expect(() =>
      decodeApprovalQueueCursor(
        encoded,
        approvalQueueFingerprint({ ...input, query: { ...input.query, search: 'different' } })
      )
    ).toThrow('invalid for this scope and filter')
    expect(() =>
      decodeApprovalQueueCursor(
        encoded,
        approvalQueueFingerprint({
          ...input,
          actor: { actorType: 'human', actorId: 'user-4', userId: 'user-4' }
        })
      )
    ).toThrow('invalid for this scope and filter')
  })

  it.effect('does not admit rows from a source that cannot represent the requested lifecycle state', () =>
    Effect.gen(function* () {
      const selectedTables: unknown[] = []
      const service = yield* Effect.promise(() => serviceWithRows([], selectedTables))

      const page = yield* service.list({
        actor,
        workspaceId: 'workspace-1',
        teamId: 'team-1',
        includeMcp: true,
        query: { status: 'in_review' },
        now
      })

      expect(selectedTables).toEqual([proposals])
      expect(page.items.map(item => item.type)).toEqual(['proposal'])
    })
  )

  it.effect('applies scope, snapshot boundary, and filters before the bounded database read', () =>
    Effect.gen(function* () {
      let condition: Parameters<PgDialect['sqlToQuery']>[0] | undefined
      let limit: number | undefined

      const db = {
        select: () => ({
          from: () => ({
            where: (where: Parameters<PgDialect['sqlToQuery']>[0]) => {
              condition = where

              return {
                orderBy: () => ({
                  limit: (value: number) => {
                    limit = value

                    return Effect.succeed([])
                  }
                })
              }
            }
          })
        }),
        execute: () => Effect.undefined,
        // SAFETY: test double; only the members this test exercises are provided.
        transaction: <A>(run: <TxType>(tx: TxType) => Effect.Effect<A, Error>) => run(db as never)
      }

      const service = yield* ApprovalQueueService.pipe(
        Effect.provide(ApprovalQueueServiceLive),
        // SAFETY: test double; only the members this test exercises are provided.
        Effect.provide(Context.make(Db, db as never))
      )

      const query = {
        type: 'proposal' as const,
        status: 'proposed' as const,
        riskLevel: 'high' as const,
        age: '7d' as const,
        limit: 25
      }

      yield* service.list({
        actor,
        workspaceId: 'workspace-1',
        teamId: 'team-1',
        includeMcp: false,
        query,
        now
      })

      if (condition === undefined) throw new InternalError({ message: 'Expected a bounded Approval Queue condition' })
      const compiled = new PgDialect().sqlToQuery(condition)
      expect(limit).toBe(501)
      expect(compiled.sql).toContain('"proposals"."team_id" =')
      expect(compiled.sql).toContain('"proposals"."workspace_id" =')
      expect(compiled.sql).toContain('"proposals"."team_id" is null')
      expect(compiled.sql).toContain('"proposals"."created_at" <=')
      expect(compiled.sql).toContain('"proposals"."created_at" >=')
      expect(compiled.params).toEqual(
        expect.arrayContaining(['team-1', now.toISOString(), '2026-07-16T12:00:00.000Z', 'proposed', 'high'])
      )
    })
  )
})
