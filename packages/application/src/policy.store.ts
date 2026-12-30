import {
  createId,
  type BlockedPolicies,
  type PolicyBlockSummary,
  type PolicyName,
  type PolicyScope
} from '@kitman/core'
import { currentDate } from '@kitman/core/time'
import { auditEvents, policyBlocks, questions, runs, teams } from '@kitman/db'
import { readableRun, TeamReader } from '@kitman/db/team-reader'
import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { KitmanDb, type KitmanDbValue } from './db'
import { ApplicationError, ApplicationNotFoundError } from './errors'
import type { Transaction } from './program-journal'
import { readPoliciesBlockedBy } from './subscription-policy'
import { managesWorkspace, requireTeamResourceChangeable, type TeamResourceActor } from './team-resource'

export type PolicyChange = {
  readonly workspaceId: string
  readonly scope: PolicyScope
  readonly policy: PolicyName
  readonly actor: TeamResourceActor
}

export interface PolicyStoreValue {
  /**
   * Blocks a policy for the Runs of a Workspace, a Team or a Run. The Workspace's takes an owner or admin, a Team's who
   * may change its network hosts, and a Run's who may answer its Questions. Only a person changes any. Audited;
   * blocking twice changes nothing.
   */
  readonly block: (input: PolicyChange) => Effect.Effect<PolicyBlockSummary, Error>
  /** Lifts that level's own block and no other's, by the same rule as `block`. Audited. */
  readonly unblock: (input: PolicyChange) => Effect.Effect<void, Error>
  /**
   * Every block that holds at the scope, its own and those above it, highest first. A Run's include those of the Runs
   * above it and their Teams; one hidden from the reader names only its level.
   */
  readonly list: (input: {
    readonly workspaceId: string
    readonly scope: PolicyScope
    readonly hiddenTeamIds?: ReadonlySet<string>
  }) => Effect.Effect<readonly PolicyBlockSummary[], Error>
  readonly blockedForRun: (runId: string) => Effect.Effect<BlockedPolicies, Error>
}

export class PolicyStore extends Context.Service<PolicyStore, PolicyStoreValue>()('PolicyStore') {}

type PolicyBlockRow = typeof policyBlocks.$inferSelect

const levelOf = (row: Pick<PolicyBlockRow, 'teamId' | 'runId'>) =>
  row.runId !== null ? ('run' as const) : row.teamId !== null ? ('team' as const) : ('workspace' as const)

const summary = (row: PolicyBlockRow): PolicyBlockSummary => ({
  policy: row.policy,
  level: levelOf(row),
  ...(row.teamId === null ? undefined : { teamId: row.teamId }),
  ...(row.runId === null ? undefined : { runId: row.runId }),
  blockedByActorType: row.blockedByActorType,
  blockedByActorId: row.blockedByActorId,
  blockedAt: row.blockedAt.toISOString()
})

const ofWorkspace = and(isNull(policyBlocks.teamId), isNull(policyBlocks.runId))

const ofScope = (scope: PolicyScope) =>
  'runId' in scope
    ? eq(policyBlocks.runId, scope.runId)
    : 'teamId' in scope
      ? eq(policyBlocks.teamId, scope.teamId)
      : ofWorkspace

const changedRow = ({ workspaceId, scope, policy }: PolicyChange) =>
  and(eq(policyBlocks.workspaceId, workspaceId), ofScope(scope), eq(policyBlocks.policy, policy))

const levelOrder = ['workspace', 'team', 'run'] as const

/** The blocks of the Workspace, of the Teams and of the Runs, highest first, given the Teams and the Runs so. */
const blocksOf = (
  db: Transaction,
  input: { readonly workspaceId: string; readonly teamIds: readonly string[]; readonly runIds: readonly string[] }
) => {
  const rankOf = (row: PolicyBlockRow) =>
    row.runId !== null ? input.runIds.indexOf(row.runId) : row.teamId !== null ? input.teamIds.indexOf(row.teamId) : 0

  return db
    .select()
    .from(policyBlocks)
    .where(
      and(
        eq(policyBlocks.workspaceId, input.workspaceId),
        or(
          ofWorkspace,
          input.teamIds.length === 0 ? undefined : inArray(policyBlocks.teamId, [...input.teamIds]),
          input.runIds.length === 0 ? undefined : inArray(policyBlocks.runId, [...input.runIds])
        )
      )
    )
    .pipe(
      Effect.map(rows =>
        rows.toSorted(
          (left, right) =>
            levelOrder.indexOf(levelOf(left)) - levelOrder.indexOf(levelOf(right)) || rankOf(left) - rankOf(right)
        )
      )
    )
}

const findRun = (db: KitmanDbValue, runId: string) =>
  Effect.gen(function* () {
    const [run] = yield* db.select().from(runs).where(eq(runs.id, runId)).limit(1)

    return run ?? (yield* new ApplicationNotFoundError('Run not found'))
  })

const visibleRun = (
  db: KitmanDbValue,
  input: { readonly workspaceId: string; readonly runId: string; readonly hiddenTeamIds?: ReadonlySet<string> }
) =>
  Effect.gen(function* () {
    const run = yield* findRun(db, input.runId)

    if (run.workspaceId !== input.workspaceId || (run.teamId !== null && input.hiddenTeamIds?.has(run.teamId) === true))
      return yield* new ApplicationNotFoundError('Run not found')

    return run
  })

type LineageRun = Pick<typeof runs.$inferSelect, 'id' | 'parentRunId' | 'startedByRunId' | 'teamId'>

/** The Run and every Run above it, its parent or the Run that started it, highest first. */
const lineageOf = (db: Transaction, run: LineageRun) =>
  Effect.gen(function* () {
    const lineage = [run]

    for (let aboveId = run.parentRunId ?? run.startedByRunId; aboveId !== null;) {
      const [above] = yield* db
        .select({
          id: runs.id,
          parentRunId: runs.parentRunId,
          startedByRunId: runs.startedByRunId,
          teamId: runs.teamId
        })
        .from(runs)
        .where(eq(runs.id, aboveId))
        .limit(1)

      if (above === undefined) break
      lineage.unshift(above)
      aboveId = above.parentRunId ?? above.startedByRunId
    }

    return lineage
  })

const blocksOfLineage = (db: Transaction, workspaceId: string, lineage: readonly LineageRun[]) =>
  blocksOf(db, {
    workspaceId,
    teamIds: [...new Set(lineage.flatMap(run => run.teamId ?? []))],
    runIds: lineage.map(run => run.id)
  })

/** A block of a scope the reader can't see: neither which one, nor who blocked it or when. */
const hiddenSummary = (row: PolicyBlockRow): PolicyBlockSummary => ({ policy: row.policy, level: levelOf(row) })

/** The blocks that hold for the Run, in full only for the Workspace and for the Runs the reader sees and their Teams. */
const shownBlocksOfRun = (
  db: Transaction,
  run: LineageRun & { readonly workspaceId: string },
  hiddenTeamIds: ReadonlySet<string> = new Set()
) =>
  Effect.gen(function* () {
    const lineage = yield* lineageOf(db, run)
    const blocks = yield* blocksOfLineage(db, run.workspaceId, lineage)
    const reader = yield* TeamReader

    const readable = yield* db
      .select({ id: runs.id, teamId: runs.teamId })
      .from(runs)
      .where(
        and(
          inArray(
            runs.id,
            lineage.map(({ id }) => id)
          ),
          readableRun(reader)
        )
      )

    const seen = readable.filter(({ teamId }) => teamId === null || !hiddenTeamIds.has(teamId))
    const seenRunIds = new Set(seen.map(({ id }) => id))
    const seenTeamIds = new Set(seen.map(({ teamId }) => teamId))

    const isSeen = ({ runId, teamId }: PolicyBlockRow) =>
      runId !== null ? seenRunIds.has(runId) : teamId === null || seenTeamIds.has(teamId)

    return blocks.map(block => (isSeen(block) ? summary(block) : hiddenSummary(block)))
  })

/**
 * What the Run, a Run above it, a Team of either or the Workspace blocks, each with the highest level that does, and
 * whether its repository blocks subscription logins.
 */
export const blockedPoliciesOf = (db: Transaction, runId: string) =>
  Effect.map(
    readPoliciesBlockedBy(db, runId),
    ({ webSearch, subscriptions }) =>
      ({
        ...(webSearch === null ? undefined : { webSearch: { level: webSearch } }),
        ...(subscriptions === null ? undefined : { subscriptions: { level: subscriptions } })
      }) satisfies BlockedPolicies
  )

/** Whether the person may answer a Question of the Run: who started it, one it addressed, or an owner or admin. */
const answersRun = (db: KitmanDbValue, run: typeof runs.$inferSelect, actor: TeamResourceActor) =>
  Effect.gen(function* () {
    if (managesWorkspace(actor)) return true

    if (actor.userId === undefined) return false

    if (run.triggerJson.metadata.requestedByUserId === actor.userId) return true

    const [addressed] = yield* db
      .select({ id: questions.id })
      .from(questions)
      .where(
        and(
          eq(questions.runId, run.id),
          sql`${questions.responderPolicyJson}->'eligibleMemberIds' @> jsonb_build_array(${actor.userId}::text)`
        )
      )
      .limit(1)

    return addressed !== undefined
  })

const auditedEntity = (row: PolicyBlockRow) =>
  row.runId !== null
    ? { entityType: 'run', entityId: row.runId }
    : row.teamId !== null
      ? { entityType: 'team', entityId: row.teamId }
      : { entityType: 'workspace', entityId: row.workspaceId }

const auditIn = (tx: Transaction, row: PolicyBlockRow, actor: TeamResourceActor, change: 'blocked' | 'unblocked') =>
  tx.insert(auditEvents).values({
    id: createId(),
    workspaceId: row.workspaceId,
    actorType: actor.actorType,
    actorId: actor.actorId,
    action: `policy.${change}`,
    ...auditedEntity(row),
    metadataJson: { policy: row.policy, level: levelOf(row) }
  })

export const PolicyStoreLive = Layer.effect(
  PolicyStore,
  Effect.gen(function* () {
    const db = yield* KitmanDb

    /** Fails unless the scope is in the Workspace and the actor, a person, may change its policies. */
    const requireChangeable = ({ workspaceId, scope, actor }: PolicyChange) =>
      Effect.gen(function* () {
        if (actor.actorType !== 'human')
          return yield* new ApplicationError('forbidden', 'Only a person may change policies, never an agent')

        if ('runId' in scope) {
          const run = yield* visibleRun(db, {
            workspaceId,
            runId: scope.runId,
            ...(actor.hiddenTeamIds === undefined ? undefined : { hiddenTeamIds: actor.hiddenTeamIds })
          })

          if (!(yield* answersRun(db, run, actor)))
            return yield* new ApplicationError(
              'forbidden',
              "Only a person who may answer the Run's Questions may change the Run's policies"
            )

          return
        }

        if ('teamId' in scope)
          return yield* requireTeamResourceChangeable(db, { workspaceId, teamId: scope.teamId, actor }, 'policies')

        if (!managesWorkspace(actor))
          return yield* new ApplicationError(
            'forbidden',
            "Only a Workspace owner or admin may change the Workspace's policies"
          )
      })

    return PolicyStore.of({
      block: input =>
        Effect.gen(function* () {
          yield* requireChangeable(input)
          const now = yield* currentDate

          return yield* db.transaction(tx =>
            Effect.gen(function* () {
              const [row] = yield* tx
                .insert(policyBlocks)
                .values({
                  id: createId(),
                  workspaceId: input.workspaceId,
                  teamId: 'teamId' in input.scope ? input.scope.teamId : null,
                  runId: 'runId' in input.scope ? input.scope.runId : null,
                  policy: input.policy,
                  blockedByActorType: input.actor.actorType,
                  blockedByActorId: input.actor.actorId,
                  blockedAt: now
                })
                .onConflictDoNothing()
                .returning()

              if (row === undefined) {
                const [existing] = yield* tx.select().from(policyBlocks).where(changedRow(input))

                return existing === undefined
                  ? yield* new ApplicationNotFoundError('Policy block not found')
                  : summary(existing)
              }

              yield* auditIn(tx, row, input.actor, 'blocked')

              return summary(row)
            })
          )
        }),
      unblock: input =>
        Effect.gen(function* () {
          yield* requireChangeable(input)

          yield* db.transaction(tx =>
            Effect.gen(function* () {
              const [lifted] = yield* tx.delete(policyBlocks).where(changedRow(input)).returning()

              if (lifted === undefined) return yield* new ApplicationNotFoundError('Policy block not found')

              yield* auditIn(tx, lifted, input.actor, 'unblocked')
            })
          )
        }),
      list: ({ workspaceId, scope, hiddenTeamIds }) =>
        Effect.gen(function* () {
          if ('runId' in scope) {
            const run = yield* visibleRun(db, {
              workspaceId,
              runId: scope.runId,
              ...(hiddenTeamIds === undefined ? undefined : { hiddenTeamIds })
            })

            return yield* shownBlocksOfRun(db, run, hiddenTeamIds)
          }

          if (!('teamId' in scope))
            return (yield* blocksOf(db, { workspaceId, teamIds: [], runIds: [] })).map(row => summary(row))

          const [team] = yield* db
            .select({ id: teams.id })
            .from(teams)
            .where(and(eq(teams.id, scope.teamId), eq(teams.organizationId, workspaceId)))

          if (team === undefined || hiddenTeamIds?.has(team.id) === true)
            return yield* new ApplicationNotFoundError('Team not found')

          return (yield* blocksOf(db, { workspaceId, teamIds: [team.id], runIds: [] })).map(row => summary(row))
        }),
      blockedForRun: runId => Effect.flatMap(findRun(db, runId), run => blockedPoliciesOf(db, run.id))
    })
  })
)
