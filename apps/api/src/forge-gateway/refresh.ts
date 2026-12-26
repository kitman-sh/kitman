import {
  canonicalSha256,
  noForgeChecks,
  type ChangeRequestProviderMetadata,
  type ChangeRequestStatus
} from '@kitman/core'
import { currentDate } from '@kitman/core/time'
import * as Effect from 'effect/Effect'
import * as Match from 'effect/Match'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { BadRequestError } from '../http-error'
import type { ChangeRequestRecord, CheckRecord, ForgeClient } from './client'
import { forgeLabel } from './errors'

export interface ChangeRequestRefresh {
  readonly title: string
  readonly sourceBranch: string
  readonly targetBranch: string
  readonly status: ChangeRequestStatus
  readonly draft: boolean
  readonly providerMetadata: ChangeRequestProviderMetadata
  /** The commit its merge left on the target, once merged and where the forge says. */
  readonly mergeRevision?: string
  /** When it merged, once merged and where the forge says. */
  readonly mergedAt?: Date
  readonly observedAt: string
}

/** The mergeability fields of the forge's own ChangeRequest payload, which `forges` does not model. */
const MergePayload = Schema.Struct({
  mergeable: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
  mergeable_state: Schema.optionalKey(Schema.String),
  detailed_merge_status: Schema.optionalKey(Schema.String),
  merge_status: Schema.optionalKey(Schema.String),
  has_conflicts: Schema.optionalKey(Schema.Boolean),
  merge_error: Schema.optionalKey(Schema.NullOr(Schema.String)),
  squash: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
  squash_on_merge: Schema.optionalKey(Schema.NullOr(Schema.Boolean))
})

function payloadOf(record: ChangeRequestRecord): typeof MergePayload.Type {
  return Option.getOrElse(Schema.decodeUnknownOption(MergePayload)(record.payload), () => ({}))
}

/** GitLab's states while it works out mergeability; `has_conflicts` may still be of the last head then. */
export const gitlabChecking = new Set(['unchecked', 'checking', 'preparing', 'cannot_be_merged_recheck'])

/** What the forge says stands in the way of merging; a field it has not worked out is left out. */
interface MergeBlockers {
  readonly conflicts?: boolean
  readonly needsRebase?: boolean
}

export function mergeBlockers(forge: string, record: ChangeRequestRecord) {
  const payload = payloadOf(record)
  const unknown: MergeBlockers = {}

  if (forge === 'github')
    return payload.mergeable === undefined || payload.mergeable === null || payload.mergeable_state === 'unknown'
      ? unknown
      : { conflicts: payload.mergeable_state === 'dirty', needsRebase: payload.mergeable_state === 'behind' }

  const state = payload.detailed_merge_status ?? payload.merge_status

  if (state === 'need_rebase') return { conflicts: payload.has_conflicts === true, needsRebase: true }

  return state === undefined || gitlabChecking.has(state) || payload.has_conflicts === undefined
    ? unknown
    : { conflicts: payload.has_conflicts || state === 'conflict', needsRebase: state === 'need_rebase' }
}

/** Whether the forge gave up the ChangeRequest's last rebase or merge, as GitLab does in the background. */
export function mergeFailed(record: ChangeRequestRecord) {
  return Boolean(payloadOf(record).merge_error)
}

/** Whether the forge is still working out whether the ChangeRequest merges. */
export function mergeStatusPending(forge: string, record: ChangeRequestRecord) {
  const payload = payloadOf(record)

  if (forge === 'github') return payload.mergeable === undefined || payload.mergeable === null

  const state = payload.detailed_merge_status ?? payload.merge_status

  return state !== undefined && gitlabChecking.has(state)
}

/**
 * The commit a merge left on its target: the one the forge names as its merge (a merge, squash or rebase's last commit),
 * else the head, which only a merge the forge says was no squash lands as is.
 */
export function mergeRevision(merge: {
  readonly mergeSha?: string | undefined
  readonly squash?: boolean | null | undefined
  readonly head?: string | undefined
}) {
  return merge.mergeSha ?? (merge.squash === false ? merge.head : undefined)
}

/** Whether a GitLab merge squashed, by its own choice or its project's; undefined when neither says. */
export function squashed(squash: boolean | null | undefined, squashOnMerge: boolean | null | undefined) {
  if (squash === true || squashOnMerge === true) return true

  return squash ?? squashOnMerge
}

/** The commit a merged ChangeRequest left on its target, where the forge says. */
export function mergeRevisionOf(record: ChangeRequestRecord) {
  if (record.state !== 'merged') return undefined

  const payload = payloadOf(record)

  return mergeRevision({
    mergeSha: record.mergeSha,
    squash: squashed(payload.squash, payload.squash_on_merge),
    head: record.sourceSha
  })
}

/** What a merged ChangeRequest merged as and when, each where the forge says. */
export function mergeOf(record: ChangeRequestRecord) {
  const revision = mergeRevisionOf(record)

  return {
    ...(revision === undefined ? undefined : { mergeRevision: revision }),
    ...(record.state !== 'merged' || record.mergedAt === undefined ? undefined : { mergedAt: record.mergedAt })
  } satisfies Pick<ChangeRequestRefresh, 'mergeRevision' | 'mergedAt'>
}

function combinedCheckState(checks: readonly CheckRecord[]) {
  if (checks.length === 0) return noForgeChecks

  if (checks.some(check => check.state === 'pending' || check.state === 'unknown')) return 'pending'

  return checks.every(check => check.state === 'success' || check.state === 'neutral') ? 'success' : 'failure'
}

/**
 * How mergeability and merge state are read: `forges` models neither, so they come from the forge's own payload,
 * and GitHub's merge state counts only once branch protection requires both checks and reviews.
 */
const mergeability = {
  github: (client: ForgeClient, record: ChangeRequestRecord) =>
    Effect.map(client.branchRules(record.targetBranch), rules => {
      const payload = payloadOf(record)
      const protectionReady = rules.requiredChecks.length > 0 && rules.requiredApprovals !== undefined

      return {
        mergeable: payload.mergeable === true,
        mergeState:
          protectionReady && payload.mergeable_state !== undefined ? payload.mergeable_state : 'protection_missing'
      }
    }),
  gitlab: (_client: ForgeClient, record: ChangeRequestRecord) => {
    const payload = payloadOf(record)
    const state = payload.detailed_merge_status ?? payload.merge_status

    return Effect.succeed({
      // A semi-linear or fast-forward project reports a branch behind its target as `need_rebase`, not as conflicting.
      mergeable: payload.has_conflicts !== true && state !== 'need_rebase',
      mergeState: state !== undefined && state.length > 0 ? state : 'unknown'
    })
  }
}

/** The ChangeRequest as the forge reports it now: state, checks, reviews and mergeability. */
export function refreshChangeRequest(client: ForgeClient, number: string) {
  return Effect.gen(function* () {
    const label = forgeLabel(client.forge)
    const record = yield* client.changeRequest(number)
    const readMergeability = client.forge === 'github' ? mergeability.github : mergeability.gitlab

    if (record === null) return yield* new BadRequestError(`${label} ChangeRequest ${number} was not found`)
    const headCommitSha = record.sourceSha

    if (headCommitSha === undefined || !record.sourceBranch || !record.targetBranch)
      return yield* new BadRequestError(`${label} refresh response is missing required data`)

    const [checkState, approvals, merge, baseCommitSha] = yield* Effect.all(
      [
        record.checkState === undefined
          ? Effect.map(client.checks(headCommitSha), combinedCheckState)
          : Effect.succeed(
              Match.value(record.checkState).pipe(
                Match.when('success', () => 'success' as const),
                Match.when('failure', () => 'failure' as const),
                Match.orElse(() => 'pending' as const)
              )
            ),
        client.approvals(number),
        readMergeability(client, record),
        // GitHub reports the base commit with the ChangeRequest; GitLab's is read from the target branch.
        client.forge === 'github' && record.targetSha !== undefined
          ? Effect.succeed(record.targetSha)
          : client.branch(record.targetBranch)
      ],
      { concurrency: 'unbounded' }
    )

    if (baseCommitSha === null) return yield* new BadRequestError(`${label} target branch was not found`)
    const observedAt = (yield* currentDate).toISOString()

    const { conflicts } = mergeBlockers(client.forge, record)

    const forked =
      record.sourceRepositoryId === undefined ? undefined : record.sourceRepositoryId !== client.repo.externalId

    const approved =
      approvals.rulesMet ??
      approvals.approvals.some(
        approval => approval.approved && approval.commitSha?.toLowerCase() === headCommitSha.toLowerCase()
      )

    return {
      title: record.title,
      sourceBranch: record.sourceBranch,
      targetBranch: record.targetBranch,
      status: record.state === 'opened' ? 'open' : record.state,
      draft: record.draft,
      providerMetadata: {
        headCommitSha,
        baseCommitSha,
        bodyDigest: canonicalSha256({ body: record.body }),
        mergeable: merge.mergeable,
        mergeState: merge.mergeState,
        ...(conflicts === undefined ? undefined : { conflicts }),
        ...(forked === undefined ? undefined : { forked }),
        checkState,
        checkHeadCommitSha: headCommitSha,
        reviewState: approved ? 'approved' : 'pending',
        reviewHeadCommitSha: headCommitSha,
        snapshotObservedAt: observedAt,
        checkObservedAt: observedAt,
        reviewObservedAt: observedAt,
        reconciliationState: 'current'
      },
      ...mergeOf(record),
      observedAt
    } satisfies ChangeRequestRefresh
  })
}
