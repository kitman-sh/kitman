import { currentDate, toDate } from '@kitman/core/time'
import * as RuntimeType from '@kitman/core/runtime-type'
import {
  RedactionClassifications,
  assertDurableSurfaceClean,
  assertRedactionWaiverAuthority,
  createId,
  redactDurableSurface,
  type DurableSurfaceScan,
  type RedactionFinding,
  type RedactionSurfaceKind,
  type RedactionWaiver
} from '@kitman/core'
import { redactionFindings, redactionWaivers } from '@kitman/db'
import { and, desc, eq } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import type { ActorContext } from '../auth/actor-context'
import { Db, type DbValue } from '../infra/db'

type RedactionFindingList = {
  readonly findings: readonly (typeof redactionFindings.$inferSelect)[]
  readonly waivers: readonly (typeof redactionWaivers.$inferSelect)[]
}

interface RedactionServiceValue {
  readonly recordScan: (input: {
    readonly workspaceId: string
    readonly surfaceKind: RedactionSurfaceKind
    readonly surfaceId: string
    readonly scan: DurableSurfaceScan
  }) => Effect.Effect<void, Error>
  readonly list: (input: {
    readonly workspaceId: string
    readonly surfaceKind?: RedactionSurfaceKind
    readonly surfaceId?: string
    readonly limit?: number
  }) => Effect.Effect<RedactionFindingList, Error>
  readonly waive: (input: {
    readonly actor: ActorContext
    readonly workspaceId: string
    readonly workspaceRole?: string
    readonly findingId: string
    readonly reason: string
    readonly expiresAt?: string
  }) => Effect.Effect<RedactionWaiver, Error>
}

export class RedactionService extends Context.Service<RedactionService, RedactionServiceValue>()('RedactionService') {}

const SafeFindingRules = new Set([
  'classified-key',
  'private-key',
  'bearer-token',
  'provider-token',
  'credential-assignment',
  'email',
  'ssn',
  'phone',
  'payment-number',
  'url-content',
  'diff-content',
  'source-content',
  'structured-log',
  'transcript-content',
  'max-depth',
  'unsupported-value',
  'unbounded-text'
])

function normalizePersistedFinding(finding: RedactionFinding): RedactionFinding {
  if (!RedactionClassifications.includes(finding.classification)) throw new Error('invalid redaction classification')

  if (!/^[a-f0-9]{64}$/.test(finding.sha256)) throw new Error('invalid redaction finding digest')
  const redactedPath = redactDurableSurface(finding.path, 'redaction.finding.path').value

  if (!RuntimeType.isString(redactedPath) || redactedPath.length === 0)
    throw new Error('invalid redaction finding path')

  return {
    path: redactedPath.slice(0, 512),
    classification: finding.classification,
    rule: SafeFindingRules.has(finding.rule) ? finding.rule : 'scanner-rule',
    preview: '[REDACTED]',
    sha256: finding.sha256
  }
}

export function recordRedactionScan(
  database: Pick<DbValue, 'insert'>,
  input: Parameters<RedactionServiceValue['recordScan']>[0]
) {
  return Effect.gen(function* () {
    if (input.scan.contractVersion !== 'durable-redaction.v1')
      return yield* Effect.die(new Error('unsupported redaction scanner version'))
    const findings = input.scan.findings.map(normalizePersistedFinding)
    const now = yield* currentDate

    if (findings.length > 0)
      yield* database.insert(redactionFindings).values(
        findings.map(finding => ({
          id: createId(),
          workspaceId: input.workspaceId,
          surfaceKind: input.surfaceKind,
          surfaceId: input.surfaceId,
          findingJson: finding,
          scannerVersion: input.scan.contractVersion,
          createdAt: now
        }))
      )
  })
}

function listRedactionFindings(database: Pick<DbValue, 'select'>, input: Parameters<RedactionServiceValue['list']>[0]) {
  return Effect.gen(function* () {
    const limit = Math.min(Math.max(input.limit ?? 100, 1), 500)

    const filters = [
      eq(redactionFindings.workspaceId, input.workspaceId),
      input.surfaceKind === undefined ? undefined : eq(redactionFindings.surfaceKind, input.surfaceKind),
      input.surfaceId === undefined ? undefined : eq(redactionFindings.surfaceId, input.surfaceId)
    ].filter((filter): filter is NonNullable<typeof filter> => filter !== undefined)

    const findings = yield* database
      .select()
      .from(redactionFindings)
      .where(and(...filters))
      .orderBy(desc(redactionFindings.createdAt), desc(redactionFindings.id))
      .limit(limit)

    const waivers = yield* database
      .select()
      .from(redactionWaivers)
      .where(eq(redactionWaivers.workspaceId, input.workspaceId))
      .orderBy(desc(redactionWaivers.createdAt), desc(redactionWaivers.id))
      .limit(limit)

    return {
      findings: findings.map(row => ({
        ...row,
        // SAFETY: redaction preserves the JSON shape of the value it scrubs.
        findingJson: redactDurableSurface(row.findingJson).value as typeof row.findingJson
      })),
      waivers: waivers.map(row => ({
        ...row,
        // SAFETY: redaction preserves the JSON shape of the value it scrubs.
        waiverJson: redactDurableSurface(row.waiverJson).value as typeof row.waiverJson
      }))
    }
  })
}

export function waiveRedactionFinding(
  database: Pick<DbValue, 'select' | 'insert'>,
  input: Parameters<RedactionServiceValue['waive']>[0]
) {
  return Effect.gen(function* () {
    const workspaceRole = input.workspaceRole
    assertRedactionWaiverAuthority(workspaceRole)
    assertDurableSurfaceClean(input.reason, 'redaction-waiver.reason')

    if (input.expiresAt !== undefined && Number.isNaN(Date.parse(input.expiresAt)))
      return yield* Effect.die(new Error('redaction waiver expiration must be an ISO date-time'))

    const [finding] = yield* database
      .select()
      .from(redactionFindings)
      .where(and(eq(redactionFindings.id, input.findingId), eq(redactionFindings.workspaceId, input.workspaceId)))
      .limit(1)

    if (!finding) return yield* Effect.die(new Error('redaction finding not found'))

    const waiver: RedactionWaiver = {
      contractVersion: 'redaction-waiver.v1',
      id: createId(),
      workspaceId: input.workspaceId,
      findingId: finding.id,
      reason: input.reason,
      authorityActorType: input.actor.actorType,
      authorityActorId: input.actor.actorId,
      // SAFETY: only owners and admins reach this branch (checked by requireWorkspaceAdmin above).
      authorityRole: workspaceRole.toLowerCase() as 'owner' | 'admin',
      ...(input.expiresAt === undefined ? undefined : { expiresAt: input.expiresAt }),
      createdAt: (yield* currentDate).toISOString()
    }

    yield* database.insert(redactionWaivers).values({
      id: waiver.id,
      workspaceId: waiver.workspaceId,
      findingId: waiver.findingId,
      waiverJson: waiver,
      createdAt: toDate(waiver.createdAt)
    })

    return Object.freeze(waiver)
  })
}

export const RedactionServiceLive = Layer.effect(
  RedactionService,
  Effect.gen(function* () {
    const db = yield* Db

    return RedactionService.of({
      recordScan: input => recordRedactionScan(db, input),
      list: input => listRedactionFindings(db, input),
      waive: input => waiveRedactionFinding(db, input)
    })
  })
)
