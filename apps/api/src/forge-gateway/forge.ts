import {
  ForgeConflictError,
  ForgeLostResponseError,
  ForgeProviderError,
  forgeFailures,
  type RulesetSnapshot,
  type RunChangeRequestInput
} from '@kitman/application'
import {
  assertExactGitHubSha,
  assertExactGitLabSha,
  assertSafeGitHubRef,
  assertSafeGitLabRef,
  canonicalSha256
} from '@kitman/core'
import type * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Match from 'effect/Match'
import type { CheckState } from 'forges'
import { releaseRevision, type ChangeRequestRecord, type CheckRecord, type ForgeClient } from './client'
import type { Ruleset } from './raw'
import { forgeLabel } from './errors'
import { mergeBlockers, mergeFailed, mergeRevisionOf, mergeStatusPending } from './refresh'

/** Where GitHub and GitLab differ in Kitman's delivery rules. */
interface ForgeRules {
  readonly assertSafeRef: (ref: string) => void
  readonly assertExactSha: (expected: string, observed: string, kind: 'source' | 'target') => void
  readonly titleLimit: number
  /** A merge is proved by the merge commit's parents as well as by the target head. */
  readonly mergeProvedByParents: boolean
  readonly teamReviewers: boolean
  /** GitLab statuses carry no external id, so Kitman names them after the effect marker. */
  readonly checkName: (name: string, marker: string) => string
  readonly isCheckOf: (check: CheckRecord, marker: string) => boolean
  /** Its webhooks are read through `forges`, which Kitman records under the repository's path. */
  readonly webhooksRecordThePath: boolean
}

/** Forgejo and Gitea keep git's own ref rules and, like GitLab, statuses without an external id. */
function giteaRules(label: string): ForgeRules {
  return {
    assertSafeRef: ref => {
      try {
        assertSafeGitHubRef(ref)
      } catch {
        throw new ForgeProviderError('UNSAFE_BRANCH_NAME', `The ${label} ref contains traversal or control characters`)
      }
    },
    assertExactSha: (expected, observed, kind) => {
      if (!/^[0-9a-f]{40}$/i.test(expected) || !sameSha(expected, observed))
        throw new ForgeProviderError(
          `${kind.toUpperCase()}_SHA_MISMATCH`,
          `${label} ${kind} SHA is not the pinned commit`
        )
    },
    titleLimit: 255,
    mergeProvedByParents: false,
    teamReviewers: false,
    checkName: (name, marker) => `${name}:${marker}`,
    isCheckOf: (check, marker) => check.name.endsWith(`:${marker}`),
    webhooksRecordThePath: true
  }
}

const forgeRules = {
  github: {
    assertSafeRef: assertSafeGitHubRef,
    assertExactSha: assertExactGitHubSha,
    titleLimit: 256,
    mergeProvedByParents: true,
    teamReviewers: true,
    checkName: name => name,
    isCheckOf: (check, marker) => check.externalId === marker,
    webhooksRecordThePath: false
  },
  gitlab: {
    assertSafeRef: assertSafeGitLabRef,
    assertExactSha: assertExactGitLabSha,
    titleLimit: 255,
    mergeProvedByParents: false,
    teamReviewers: false,
    checkName: (name, marker) => `${name}:${marker}`,
    isCheckOf: (check, marker) => check.name.endsWith(`:${marker}`),
    webhooksRecordThePath: false
  },
  forgejo: giteaRules('Forgejo'),
  gitea: giteaRules('Gitea')
} satisfies Record<string, ForgeRules>

export interface ChangeRequestSnapshot {
  readonly number: string
  readonly title: string
  readonly body: string
  readonly sourceBranch: string
  readonly targetBranch: string
  readonly sourceSha: string
  readonly targetSha: string
  readonly state: 'opened' | 'closed' | 'merged'
  readonly draft: boolean
  readonly effectMarker?: string
  readonly nodeId?: string
  readonly mergeSha?: string
  /** The commit its merge left on the target, once merged and where the forge says. */
  readonly mergeRevision?: string
  readonly reviewers: ChangeRequestRecord['reviewers']
}

export interface PinnedChangeRequest {
  readonly number: string
  readonly sourceBranch: string
  readonly targetBranch: string
  readonly sourceSha: string
  readonly targetSha: string
  readonly effectMarker: string
}

/** The statuses a forge refuses a merge with when the ChangeRequest cannot merge as it is. */
const mergeRefusals = ['405', '406', '422']

const isMergeRefusal = (error: unknown): error is ForgeProviderError =>
  error instanceof ForgeProviderError && mergeRefusals.some(status => error.code.endsWith(`_HTTP_${status}`))

/** The refusal `merge` classifies a branch behind its target as. */
const mergeNeedsRebase = 'MERGE_NEEDS_REBASE'

/** The refusal `merge` classifies a ChangeRequest the forge has not found mergeable yet as. */
const mergeNotReady = 'MERGE_NOT_READY'

const isRetriedRefusal = (error: unknown): error is ForgeProviderError =>
  error instanceof ForgeProviderError && (error.code === mergeNeedsRebase || error.code === mergeNotReady)

/** How `readPinned` refuses a target that moved, or a ChangeRequest that conflicts with it. */
const isStaleTarget = (error: unknown): error is ForgeProviderError =>
  error instanceof ForgeProviderError && (error.code === 'MERGE_CONFLICT' || error.code === 'STALE_TARGET_SHA')

/** A Run's ChangeRequest has no marker to pin: it carries one in its description, and the Run's ledger keeps the merge idempotent. */
type Pin = Omit<PinnedChangeRequest, 'effectMarker'> & { readonly effectMarker?: string }

export interface NewChangeRequest {
  readonly sourceBranch: string
  readonly targetBranch: string
  readonly sourceSha: string
  readonly targetSha: string
  readonly title: string
  readonly body?: string
  readonly draft?: boolean
  readonly effectMarker: string
}

export interface CheckInput {
  readonly sourceSha: string
  readonly effectMarker: string
  readonly name: string
  readonly status: 'queued' | 'in_progress' | 'completed'
  readonly conclusion?: 'success' | 'failure' | 'neutral' | 'cancelled' | 'skipped' | 'timed_out' | 'action_required'
  readonly title: string
  readonly summary: string
  readonly requiredChecks: readonly string[]
}

const safeMarker = /^[A-Za-z0-9._:-]{1,200}$/

const markerInDescription = /<!-- kitman-effect:([A-Za-z0-9._:-]{1,200}) -->$/

const markerInTitle = /^(?:(?:Draft|WIP):\s*)?\[kitman-effect:([A-Za-z0-9._:-]{1,200})\]/i

function sameSha(left: string, right: string) {
  return left.toLowerCase() === right.toLowerCase()
}

function assertSafeEffectMarker(marker: string) {
  if (!safeMarker.test(marker)) throw new ForgeProviderError('UNSAFE_EFFECT_MARKER', 'Effect marker is not safe')
}

function effectMarkerComment(marker: string) {
  assertSafeEffectMarker(marker)

  return `<!-- kitman-effect:${marker} -->`
}

function containsControlCharacters(value: string) {
  return Array.from(value).some(character => {
    const code = character.codePointAt(0) ?? 0

    return code < 32 || code === 127
  })
}

function assertSafeProviderText(value: string, label: string, maxLength: number) {
  if (
    value.length === 0 ||
    value.length > maxLength ||
    Array.from(value).some(character => {
      const code = character.codePointAt(0) ?? 0

      return (code < 32 && code !== 9 && code !== 10 && code !== 13) || code === 127
    })
  )
    throw new ForgeProviderError('UNSAFE_PROVIDER_TEXT', `Forge ${label} is not safe`)
}

function markedDescription(body: string, marker: string) {
  const marked = `${body}\n\n${effectMarkerComment(marker)}`
  assertSafeProviderText(marked, 'ChangeRequest description', 65_000)

  return marked
}

/** The description with Kitman's managed block for `marker` set to `managedContent`. */
export function managedDescription(current: string, marker: string, managedContent: string) {
  assertSafeEffectMarker(marker)
  assertSafeProviderText(managedContent, 'managed description', 10_000)

  if (managedContent.includes('<!-- kitman-managed:'))
    throw new ForgeProviderError('MALFORMED_MANAGED_MARKER', 'Managed description cannot contain marker syntax')
  const start = `<!-- kitman-managed:${marker}:start -->`
  const end = `<!-- kitman-managed:${marker}:end -->`
  const startIndex = current.indexOf(start)
  const endIndex = current.indexOf(end)
  const markerCount = current.match(/<!-- kitman-managed:/g)?.length ?? 0

  if (
    (startIndex === -1) !== (endIndex === -1) ||
    (startIndex !== -1 && (endIndex < startIndex || markerCount !== 2)) ||
    (startIndex === -1 && markerCount !== 0)
  )
    throw new ForgeProviderError('MALFORMED_MANAGED_MARKER', 'Description contains malformed managed markers')
  const block = `${start}\n${managedContent}\n${end}`

  if (startIndex === -1) return current.length === 0 ? block : `${current.replace(/\s+$/, '')}\n\n${block}`

  return `${current.slice(0, startIndex)}${block}${current.slice(endIndex + end.length)}`
}

function safeReviewerNames(values: readonly string[] | undefined, label: string): readonly string[] {
  if (values === undefined) return []

  if (values.length > 20 || values.some(value => !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(value)))
    throw new ForgeProviderError('UNSAFE_REVIEWER_IDENTITY', `Forge ${label} contain an unsafe identity`)

  return [...new Set(values)]
}

function checkState(input: Pick<CheckInput, 'status' | 'conclusion'>): Exclude<CheckState, 'unknown'> {
  if (input.status !== 'completed') return 'pending'

  if (input.conclusion === 'success') return 'success'

  return input.conclusion === 'neutral' || input.conclusion === 'skipped' ? 'neutral' : 'failure'
}

function assertPinned(current: ChangeRequestSnapshot, expected: Omit<Pin, 'number'>) {
  if (current.effectMarker !== expected.effectMarker)
    throw new ForgeProviderError('IDEMPOTENCY_CONFLICT', 'ChangeRequest effect marker does not match')

  if (current.sourceBranch !== expected.sourceBranch)
    throw new ForgeProviderError('SOURCE_REF_MISMATCH', 'ChangeRequest source ref is not pinned')

  if (current.targetBranch !== expected.targetBranch)
    throw new ForgeProviderError('TARGET_REF_MISMATCH', 'ChangeRequest target ref is not pinned')

  if (!sameSha(current.sourceSha, expected.sourceSha))
    throw new ForgeProviderError('SOURCE_REWRITTEN', 'ChangeRequest source is stale for the pinned revision')

  if (!sameSha(current.targetSha, expected.targetSha))
    throw new ForgeProviderError('STALE_TARGET_SHA', 'ChangeRequest target is stale for the pinned revision')
}

function normalizeRuleset(ruleset: Ruleset): RulesetSnapshot {
  const malformed = (detail: string) =>
    new ForgeProviderError('MALFORMED_PROVIDER_RESPONSE', `GitHub ruleset ${detail}`)

  const requiredChecks: string[] = []
  let requiredApprovingReviewCount: number | undefined

  for (const rule of ruleset.rules) {
    if (rule.type === 'required_status_checks') {
      const checks = rule.parameters?.required_status_checks

      if (checks === undefined) throw malformed('check parameters are incomplete')
      requiredChecks.push(...checks.map(check => check.context))
    }

    if (rule.type === 'required_pull_request_reviews') {
      const count = rule.parameters?.required_approving_review_count

      if (count === undefined) throw malformed('review count is incomplete')
      requiredApprovingReviewCount = count
    }
  }

  const include = ruleset.conditions.ref_name.include

  return {
    id: String(ruleset.id),
    name: ruleset.name,
    target: ruleset.target,
    enforcement: ruleset.enforcement,
    // An explicit empty include list means all branches.
    branchPatterns: include.length === 0 ? ['~ALL'] : [...include],
    requiredChecks: [...new Set(requiredChecks)],
    ...(requiredApprovingReviewCount === undefined ? undefined : { requiredApprovingReviewCount })
  }
}

/** Kitman's delivery safety rules over one repository on a forge it has delivery rules for. */
export class DeliveryForge {
  readonly client: ForgeClient
  private readonly principalId: string
  private readonly rules: ForgeRules
  private readonly label: string

  constructor(client: ForgeClient, principalId: string) {
    const rules: ForgeRules | undefined = Match.value(client.forge).pipe(
      Match.when('github', () => forgeRules.github),
      Match.when('gitlab', () => forgeRules.gitlab),
      Match.when('forgejo', () => forgeRules.forgejo),
      Match.when('gitea', () => forgeRules.gitea),
      Match.orElse(() => undefined)
    )

    if (rules === undefined)
      throw new ForgeProviderError('UNSUPPORTED_PROVIDER_CAPABILITY', `${client.forge} has no delivery rules`)

    if (!principalId.trim())
      throw new ForgeProviderError('REVIEW_PRINCIPAL_REQUIRED', 'Delivery requires the authenticated provider user ID')
    this.client = client
    this.principalId = principalId
    this.rules = rules
    this.label = forgeLabel(client.forge)
  }

  private fail(code: string, message: string) {
    return Effect.fail(new ForgeProviderError(code, `${this.label} ${message}`))
  }

  private conflict(operation: string) {
    return new ForgeConflictError(this.label, operation)
  }

  private lost(operation: string) {
    return new ForgeLostResponseError(this.label, operation)
  }

  private assertProviderSha(sha: string, kind: 'source' | 'target') {
    try {
      this.rules.assertExactSha(sha, sha, kind)
    } catch {
      throw new ForgeProviderError('MALFORMED_PROVIDER_RESPONSE', `${this.label} ${kind} SHA is malformed`)
    }
  }

  /** The exact pinned comparison; a mismatch is `onMismatch` rather than the domain error. */
  private matchSha(
    expected: string,
    observed: string,
    kind: 'source' | 'target',
    onMismatch: () => ForgeProviderError
  ) {
    return Effect.try({ try: () => this.rules.assertExactSha(expected, observed, kind), catch: onMismatch })
  }

  private markerTitle(marker: string, title: string) {
    assertSafeEffectMarker(marker)
    const prefix = `[kitman-effect:${marker}] `

    if (!title || title.length > this.rules.titleLimit - prefix.length || containsControlCharacters(title))
      throw new ForgeProviderError('UNSAFE_TITLE', 'ChangeRequest title is not safe')

    return `${prefix}${title}`
  }

  private snapshot(record: ChangeRequestRecord, expectedMarker?: string): ChangeRequestSnapshot {
    const { sourceSha, targetSha } = record

    if (sourceSha === undefined || targetSha === undefined || !record.sourceBranch || !record.targetBranch)
      throw new ForgeProviderError(
        'MALFORMED_PROVIDER_RESPONSE',
        `${this.label} ChangeRequest identity or SHA is incomplete`
      )

    if (record.sourceRepositoryId !== undefined && record.sourceRepositoryId !== this.client.repo.externalId)
      throw new ForgeProviderError(
        'FORK_TOPOLOGY_UNSUPPORTED',
        'Fork ChangeRequests require a separate certification row'
      )
    this.assertProviderSha(sourceSha, 'source')
    this.assertProviderSha(targetSha, 'target')
    const effectMarker = record.title.match(markerInTitle)?.[1]
    const mergeRevision = mergeRevisionOf(record)

    if (expectedMarker !== undefined && effectMarker !== expectedMarker)
      throw new ForgeProviderError('IDEMPOTENCY_CONFLICT', 'ChangeRequest effect marker does not match')

    return {
      number: record.number,
      title: record.title,
      body: record.body,
      sourceBranch: record.sourceBranch,
      targetBranch: record.targetBranch,
      sourceSha,
      targetSha,
      state: record.state,
      draft: record.draft,
      reviewers: record.reviewers,
      ...(effectMarker === undefined ? undefined : { effectMarker }),
      ...(record.nodeId === undefined ? undefined : { nodeId: record.nodeId }),
      ...(record.mergeSha === undefined ? undefined : { mergeSha: record.mergeSha }),
      ...(mergeRevision === undefined ? undefined : { mergeRevision })
    }
  }

  /** The id this forge's webhooks record a ChangeRequest under, whatever Kitman called the repository before asking. */
  repositoryId() {
    return Effect.gen({ self: this }, function* () {
      if (this.rules.webhooksRecordThePath) return `${this.client.repo.owner}/${this.client.repo.name}`

      const { id } = yield* this.client.repository()

      if (id === '') return yield* this.fail('MALFORMED_PROVIDER_RESPONSE', 'repository identity is incomplete')

      return id
    }).pipe(forgeFailures)
  }

  readRepository() {
    return Effect.gen({ self: this }, function* () {
      const repository = yield* this.client.repository()

      if (repository.id !== this.client.repo.externalId)
        return yield* this.fail('REPOSITORY_ID_MISMATCH', 'returned another repository identity')

      if (repository.defaultBranch === undefined)
        return yield* this.fail('MALFORMED_PROVIDER_RESPONSE', 'repository identity is incomplete')

      return { repositoryId: repository.id, defaultBranch: repository.defaultBranch }
    }).pipe(forgeFailures)
  }

  /** The commit `branch` points at, or `null` when there is no such branch. */
  readBranch(branch: string) {
    return Effect.gen({ self: this }, function* () {
      this.rules.assertSafeRef(branch)
      const sha = yield* this.client.branch(branch)

      if (sha !== null) this.assertProviderSha(sha, 'target')

      return sha
    }).pipe(forgeFailures)
  }

  createBranch(branch: string, baseSha: string) {
    return Effect.gen({ self: this }, function* () {
      this.rules.assertSafeRef(branch)
      this.rules.assertExactSha(baseSha, baseSha, 'target')
      const created = yield* this.client.createBranch(branch, baseSha)

      if (created.branch === undefined || created.sha === undefined)
        return yield* this.fail('MALFORMED_PROVIDER_RESPONSE', 'branch creation did not return its exact ref and SHA')

      if (created.branch !== branch)
        return yield* this.fail('TARGET_REF_MISMATCH', 'branch creation returned another ref')
      this.rules.assertExactSha(baseSha, created.sha, 'target')

      return created.sha
    }).pipe(forgeFailures)
  }

  /** Fast-forwards `branch` from `expectedSha` to `newSha`. */
  moveBranch(branch: string, expectedSha: string, newSha: string) {
    return Effect.gen({ self: this }, function* () {
      this.rules.assertSafeRef(branch)
      this.rules.assertExactSha(expectedSha, expectedSha, 'target')
      this.rules.assertExactSha(newSha, newSha, 'source')
      const current = yield* this.readBranch(branch)

      if (current === null) return yield* this.fail('BRANCH_NOT_FOUND', 'branch was not found')
      yield* this.matchSha(expectedSha, current, 'target', () => this.conflict('update_branch'))
      const moved = yield* this.client.moveBranch(branch, newSha)

      if (moved.branch === undefined || moved.sha === undefined)
        return yield* this.fail('MALFORMED_PROVIDER_RESPONSE', 'branch update did not return its exact ref and SHA')

      if (moved.branch !== branch) return yield* this.fail('TARGET_REF_MISMATCH', 'branch update returned another ref')
      this.rules.assertExactSha(newSha, moved.sha, 'source')
      yield* this.assertBranchHead(branch, newSha)
      yield* this.assertCommitHasAncestor(newSha, expectedSha, 'update_branch')

      return moved.sha
    }).pipe(forgeFailures)
  }

  readChangeRequest(number: string) {
    return Effect.gen({ self: this }, function* () {
      const record = yield* this.client.changeRequest(number)

      return record === null ? null : this.snapshot(record)
    }).pipe(forgeFailures)
  }

  createChangeRequest(input: NewChangeRequest) {
    return Effect.gen({ self: this }, function* () {
      this.rules.assertSafeRef(input.sourceBranch)
      this.rules.assertSafeRef(input.targetBranch)
      this.rules.assertExactSha(input.sourceSha, input.sourceSha, 'source')
      this.rules.assertExactSha(input.targetSha, input.targetSha, 'target')

      if (input.body !== undefined) assertSafeProviderText(input.body, 'ChangeRequest description', 10_500)
      const source = yield* this.readBranch(input.sourceBranch)
      const target = yield* this.readBranch(input.targetBranch)

      if (source === null || target === null)
        return yield* this.fail(
          'BRANCH_NOT_FOUND',
          'source and target branches must exist before ChangeRequest creation'
        )
      this.rules.assertExactSha(input.sourceSha, source, 'source')
      this.rules.assertExactSha(input.targetSha, target, 'target')

      const created = this.snapshot(
        yield* this.client.openChangeRequest({
          sourceBranch: input.sourceBranch,
          targetBranch: input.targetBranch,
          title: this.markerTitle(input.effectMarker, input.title),
          ...(input.body === undefined ? undefined : { body: input.body }),
          ...(input.draft === undefined ? undefined : { draft: input.draft })
        }),
        input.effectMarker
      )

      if (
        created.sourceBranch !== input.sourceBranch ||
        created.targetBranch !== input.targetBranch ||
        !sameSha(created.sourceSha, input.sourceSha) ||
        !sameSha(created.targetSha, input.targetSha)
      )
        return yield* this.fail('TARGET_MISMATCH', 'created a ChangeRequest with different pinned refs or SHAs')

      return created
    }).pipe(forgeFailures)
  }

  findChangeRequest(input: NewChangeRequest) {
    return Effect.gen({ self: this }, function* () {
      assertSafeEffectMarker(input.effectMarker)
      const matches: ChangeRequestSnapshot[] = []

      for (const record of yield* this.client.changeRequestsFrom(input.sourceBranch, input.targetBranch)) {
        if (record.title.match(markerInTitle)?.[1] !== input.effectMarker) continue
        const candidate = this.snapshot(record, input.effectMarker)

        if (
          candidate.sourceBranch !== input.sourceBranch ||
          candidate.targetBranch !== input.targetBranch ||
          !sameSha(candidate.sourceSha, input.sourceSha) ||
          !sameSha(candidate.targetSha, input.targetSha)
        )
          return yield* this.conflict('create_change_request_lookup')
        matches.push(candidate)
      }

      if (matches.length > 1) return yield* this.conflict('create_change_request_lookup')

      return matches[0] ?? null
    }).pipe(forgeFailures)
  }

  /** The ChangeRequest, after proving it and its target branch are still at the pinned commits. */
  readPinned(input: Pin, operation: string) {
    return Effect.gen({ self: this }, function* () {
      this.rules.assertExactSha(input.sourceSha, input.sourceSha, 'source')
      this.rules.assertExactSha(input.targetSha, input.targetSha, 'target')
      const current = yield* this.readChangeRequest(input.number)

      if (current === null)
        return yield* this.fail('CHANGE_REQUEST_NOT_FOUND', `ChangeRequest disappeared before ${operation}`)
      assertPinned(current, input)
      const target = yield* this.readBranch(current.targetBranch)

      if (target === null) return yield* this.lost(`${operation}_target_lookup`)
      yield* this.matchSha(input.targetSha, target, 'target', () => this.conflict(`${operation}_target`))

      return current
    }).pipe(forgeFailures)
  }

  retarget(input: PinnedChangeRequest & { readonly currentTargetBranch: string; readonly currentTargetSha: string }) {
    return Effect.gen({ self: this }, function* () {
      this.rules.assertSafeRef(input.sourceBranch)
      this.rules.assertSafeRef(input.currentTargetBranch)
      this.rules.assertSafeRef(input.targetBranch)
      this.rules.assertExactSha(input.sourceSha, input.sourceSha, 'source')
      this.rules.assertExactSha(input.currentTargetSha, input.currentTargetSha, 'target')
      this.rules.assertExactSha(input.targetSha, input.targetSha, 'target')
      const current = yield* this.readChangeRequest(input.number)

      if (current === null) return yield* this.fail('CHANGE_REQUEST_NOT_FOUND', 'ChangeRequest was not found')
      assertPinned(current, { ...input, targetBranch: input.currentTargetBranch, targetSha: input.currentTargetSha })
      const currentTarget = yield* this.readBranch(input.currentTargetBranch)

      if (currentTarget === null) return yield* this.fail('BRANCH_NOT_FOUND', 'current target branch was not found')
      yield* this.matchSha(input.currentTargetSha, currentTarget, 'target', () => this.conflict('update_target'))
      const target = yield* this.readBranch(input.targetBranch)

      if (target === null) return yield* this.fail('BRANCH_NOT_FOUND', 'target branch was not found')
      yield* this.matchSha(input.targetSha, target, 'target', () => this.conflict('update_target'))
      yield* this.client.retarget(input.number, input.targetBranch)
      const updated = yield* this.readChangeRequest(input.number)

      if (updated === null) return yield* this.lost('update_target_confirmation')
      assertPinned(updated, input)
      yield* this.assertBranchHead(input.targetBranch, input.targetSha, 'update_target_confirmation')

      if (input.currentTargetBranch !== input.targetBranch)
        yield* this.assertBranchHead(
          input.currentTargetBranch,
          input.currentTargetSha,
          'update_target_old_target_confirmation'
        )

      return updated
    }).pipe(forgeFailures)
  }

  private reviewerNames(reviewers: readonly string[] | undefined, teams: readonly string[] | undefined) {
    return Effect.gen({ self: this }, function* () {
      const users = safeReviewerNames(reviewers, 'reviewers')
      const teamNames = safeReviewerNames(teams, 'team reviewers')

      if (teamNames.length > 0 && !this.rules.teamReviewers)
        return yield* this.fail('UNSUPPORTED_PROVIDER_CAPABILITY', 'does not support team reviewer requests')

      if (users.length === 0 && teamNames.length === 0)
        return yield* this.fail('REVIEWER_REQUIRED', 'review requests require a user or team')

      return { users, teams: teamNames }
    })
  }

  requestReview(
    input: PinnedChangeRequest & { readonly reviewers?: readonly string[]; readonly teamReviewers?: readonly string[] }
  ) {
    return Effect.gen({ self: this }, function* () {
      const names = yield* this.reviewerNames(input.reviewers, input.teamReviewers)
      yield* this.readPinned(input, 'request_review')
      yield* this.client.requestReview(input.number, names.users, names.teams)
      const updated = yield* this.readChangeRequest(input.number)

      if (updated === null) return yield* this.lost('request_review_confirmation')
      assertPinned(updated, input)

      return updated
    }).pipe(forgeFailures)
  }

  hasRequestedReviewers(
    input: PinnedChangeRequest & { readonly reviewers?: readonly string[]; readonly teamReviewers?: readonly string[] }
  ) {
    return Effect.gen({ self: this }, function* () {
      const names = yield* this.reviewerNames(input.reviewers, input.teamReviewers)
      const current = yield* this.readPinned(input, 'request_review_lookup')

      const requested = (team: boolean) =>
        new Set(current.reviewers.filter(reviewer => reviewer.team === team).map(reviewer => reviewer.login))

      const users = requested(false)
      const teams = requested(true)

      return names.users.every(user => users.has(user)) && names.teams.every(team => teams.has(team))
    }).pipe(forgeFailures)
  }

  private assertPrincipal() {
    return Effect.gen({ self: this }, function* () {
      if ((yield* this.client.me()) !== this.principalId)
        return yield* this.fail('REVIEW_PRINCIPAL_MISMATCH', 'token is not the configured review principal')
    })
  }

  /** The reviewers whose latest review approves the pinned source commit. */
  private approvers(input: PinnedChangeRequest) {
    return Effect.gen({ self: this }, function* () {
      yield* this.readPinned(input, 'approval_read')
      const { approvals } = yield* this.client.approvals(input.number)

      return new Set(
        approvals.flatMap(approval =>
          approval.approved && (approval.commitSha === undefined || sameSha(approval.commitSha, input.sourceSha))
            ? [approval.reviewerId]
            : []
        )
      )
    })
  }

  /** Approves the pinned source commit as the configured principal; returns the principal. */
  recordReview(input: PinnedChangeRequest) {
    return Effect.gen({ self: this }, function* () {
      yield* this.assertPrincipal()
      yield* this.readPinned(input, 'review')
      const recorded = yield* this.client.approveAt(input.number, input.sourceSha)

      if (recorded !== undefined) {
        if (recorded.reviewerId !== this.principalId)
          return yield* this.fail(
            'REVIEW_PRINCIPAL_MISMATCH',
            'recorded review author mismatched the configured principal'
          )

        if (recorded.commitSha !== undefined)
          yield* this.matchSha(input.sourceSha, recorded.commitSha, 'source', () => this.conflict('record_review'))

        if (!recorded.approved) return yield* this.lost('record_review_confirmation')
      }

      if (!(yield* this.approvers(input)).has(this.principalId)) return yield* this.lost('record_review_confirmation')
      yield* this.readPinned(input, 'review_confirmation')

      return this.principalId
    }).pipe(forgeFailures)
  }

  findRecordedReview(input: PinnedChangeRequest) {
    return Effect.gen({ self: this }, function* () {
      yield* this.assertPrincipal()

      return (yield* this.approvers(input)).has(this.principalId) ? this.principalId : null
    }).pipe(forgeFailures)
  }

  updateDescription(
    input: PinnedChangeRequest & { readonly expectedBodyDigest: string; readonly managedContent: string }
  ) {
    return Effect.gen({ self: this }, function* () {
      const current = yield* this.readPinned(input, 'update_description')

      if (canonicalSha256({ body: current.body }) !== input.expectedBodyDigest)
        return yield* this.conflict('update_description')
      const body = managedDescription(current.body, input.effectMarker, input.managedContent)
      const record = yield* this.client.updateChangeRequest(input.number, { body })
      const updated = this.snapshot(record, input.effectMarker)
      assertPinned(updated, input)

      if (record.body !== body) return yield* this.lost('update_description_confirmation')

      return updated
    }).pipe(forgeFailures)
  }

  hasManagedDescription(input: PinnedChangeRequest & { readonly managedContent: string }) {
    return Effect.gen({ self: this }, function* () {
      const current = yield* this.readPinned(input, 'update_description_lookup')

      return managedDescription(current.body, input.effectMarker, input.managedContent) === current.body
    }).pipe(forgeFailures)
  }

  /** The pinned ChangeRequest with its draft state and the digest of its description. */
  readDeliveryState(input: PinnedChangeRequest) {
    return Effect.gen({ self: this }, function* () {
      const current = yield* this.readPinned(input, 'delivery_state_lookup')

      return { ...current, bodyDigest: canonicalSha256({ body: current.body }) }
    }).pipe(forgeFailures)
  }

  setDraft(input: PinnedChangeRequest & { readonly draft: boolean }) {
    return Effect.gen({ self: this }, function* () {
      const current = yield* this.readPinned(input, 'draft_state')

      const confirmed = yield* this.client.setDraft(
        {
          number: input.number,
          title: current.title,
          ...(current.nodeId === undefined ? undefined : { nodeId: current.nodeId })
        },
        input.draft
      )

      if (confirmed !== input.draft) return yield* this.lost('draft_state_confirmation')

      return yield* this.readPinned(input, 'draft_state_confirmation')
    }).pipe(forgeFailures)
  }

  setState(input: PinnedChangeRequest & { readonly state: 'open' | 'closed' }) {
    return Effect.gen({ self: this }, function* () {
      yield* this.readPinned(input, 'state_change')

      const updated = this.snapshot(
        yield* this.client.updateChangeRequest(input.number, { state: input.state }),
        input.effectMarker
      )

      assertPinned(updated, input)

      if (updated.state !== (input.state === 'open' ? 'opened' : 'closed'))
        return yield* this.lost('state_change_confirmation')

      return updated
    }).pipe(forgeFailures)
  }

  publishCheck(input: CheckInput) {
    return Effect.gen({ self: this }, function* () {
      this.rules.assertExactSha(input.sourceSha, input.sourceSha, 'source')
      assertSafeProviderText(input.name, 'check name', 100)
      assertSafeProviderText(input.title, 'check title', 255)
      assertSafeProviderText(input.summary, 'check summary', 10_000)
      assertSafeEffectMarker(input.effectMarker)

      if (input.status === 'completed' ? input.conclusion === undefined : input.conclusion !== undefined)
        return yield* this.fail('INVALID_CHECK_STATE', 'completed checks require exactly one conclusion')

      if (input.requiredChecks.some(check => check.trim().toLowerCase() === input.name.trim().toLowerCase()))
        return yield* this.fail(
          'CIRCULAR_CHECK_GATE',
          'Kitman check cannot be one of its own required readiness checks'
        )

      const check = yield* this.client.reportCheck(input.sourceSha, {
        name: this.rules.checkName(input.name, input.effectMarker),
        state: checkState(input),
        status: input.status,
        ...(input.conclusion === undefined ? undefined : { conclusion: input.conclusion }),
        title: input.title,
        summary: input.summary,
        externalId: input.effectMarker
      })

      if (!this.rules.isCheckOf(check, input.effectMarker) || check.sha === undefined)
        return yield* this.lost('publish_check_confirmation')
      yield* this.matchSha(input.sourceSha, check.sha, 'source', () => this.conflict('publish_check'))

      return check.id
    }).pipe(forgeFailures)
  }

  findCheck(input: Pick<CheckInput, 'sourceSha' | 'effectMarker'>) {
    return Effect.gen({ self: this }, function* () {
      this.rules.assertExactSha(input.sourceSha, input.sourceSha, 'source')
      assertSafeEffectMarker(input.effectMarker)

      const matches = (yield* this.client.checks(input.sourceSha)).filter(check =>
        this.rules.isCheckOf(check, input.effectMarker)
      )

      if (matches.length > 1) return yield* this.conflict('publish_check_lookup')
      const match = matches[0]

      if (match === undefined) return null

      if (match.sha === undefined)
        return yield* this.fail('MALFORMED_PROVIDER_RESPONSE', 'check identity is incomplete')
      this.rules.assertExactSha(input.sourceSha, match.sha, 'source')

      return match.id
    }).pipe(forgeFailures)
  }

  /** Whether the checks on `sourceSha` passed, failed or are still running. */
  readChecks(sourceSha: string) {
    return Effect.gen({ self: this }, function* () {
      this.rules.assertExactSha(sourceSha, sourceSha, 'source')
      const checks = yield* this.client.checks(sourceSha)
      const states = checks.map(check => check.state)

      const status =
        checks.length === 0
          ? ('unknown' as const)
          : states.every(state => state === 'success' || state === 'neutral')
            ? ('passed' as const)
            : states.some(state => state === 'failure')
              ? ('failed' as const)
              : ('pending' as const)

      return { sourceSha, status, checkCount: checks.length, checkContexts: checks.map(check => check.name) }
    }).pipe(forgeFailures)
  }

  replyToReviewThread(input: PinnedChangeRequest & { readonly commentId: string; readonly body: string }) {
    return Effect.gen({ self: this }, function* () {
      yield* this.readPinned(input, 'review_reply')

      if (!/^\d{1,20}$/.test(input.commentId))
        return yield* this.fail('UNSAFE_REVIEW_COMMENT_ID', 'review comment ID is invalid')
      assertSafeProviderText(input.body, 'review reply', 10_000)
      const markedBody = `${input.body}\n\n${effectMarkerComment(input.effectMarker)}`
      const comment = (yield* this.client.reviewComments(input.number)).find(item => item.id === input.commentId)

      if (comment === undefined) return yield* this.fail('REVIEW_COMMENT_NOT_FOUND', 'review comment was not found')
      const reply = yield* this.client.replyToReviewComment(input.number, comment, markedBody)

      if (!reply.id || reply.body !== markedBody) return yield* this.lost('review_reply_confirmation')
      yield* this.readPinned(input, 'review_reply_confirmation')

      return reply.id
    }).pipe(forgeFailures)
  }

  findReviewReply(input: PinnedChangeRequest & { readonly commentId: string }) {
    return Effect.gen({ self: this }, function* () {
      yield* this.readPinned(input, 'review_reply_lookup')
      const marker = effectMarkerComment(input.effectMarker)
      const comments = yield* this.client.reviewComments(input.number)
      const thread = comments.find(comment => comment.id === input.commentId)?.threadId
      const matches = comments.filter(comment => comment.body.endsWith(marker))

      if (matches.length > 1 || matches.some(reply => thread === undefined || reply.threadId !== thread))
        return yield* this.conflict('review_reply_lookup')

      return matches[0]?.id ?? null
    }).pipe(forgeFailures)
  }

  enqueue(input: PinnedChangeRequest) {
    return Effect.gen({ self: this }, function* () {
      const target = yield* this.queueTarget(input, 'merge_queue')
      yield* this.client.enqueueMerge(target)

      if (!(yield* this.client.isQueued(target))) return yield* this.lost('merge_queue_confirmation')
    }).pipe(forgeFailures)
  }

  isQueued(input: PinnedChangeRequest) {
    return Effect.gen({ self: this }, function* () {
      return yield* this.client.isQueued(yield* this.queueTarget(input, 'merge_queue_lookup'))
    }).pipe(forgeFailures)
  }

  private queueTarget(input: PinnedChangeRequest, operation: string) {
    return Effect.gen({ self: this }, function* () {
      const current = yield* this.readPinned(input, operation)

      return {
        number: input.number,
        targetBranch: current.targetBranch,
        sourceSha: input.sourceSha,
        ...(current.nodeId === undefined ? undefined : { nodeId: current.nodeId })
      }
    })
  }

  deleteMergedBranch(input: PinnedChangeRequest) {
    return Effect.gen({ self: this }, function* () {
      const current = yield* this.readPinned(input, 'delete_branch')

      if (current.state !== 'merged')
        return yield* this.fail('MERGE_NOT_CONFIRMED', 'branch deletion requires a confirmed merged ChangeRequest')

      if (input.sourceBranch === input.targetBranch)
        return yield* this.fail('DEFAULT_BRANCH_DELETE_FORBIDDEN', 'cannot delete the ChangeRequest target branch')
      const branch = yield* this.readBranch(input.sourceBranch)

      if (branch === null) return
      yield* this.matchSha(input.sourceSha, branch, 'source', () => this.conflict('delete_branch'))
      yield* this.client.deleteBranch(input.sourceBranch)

      if ((yield* this.readBranch(input.sourceBranch)) !== null) return yield* this.lost('delete_branch_confirmation')
    }).pipe(forgeFailures)
  }

  /**
   * Merges the pinned commits; returns the merge commit, or the head a fast-forward left the target at. A refused merge
   * is classified from the forge's merge status: a conflict, a branch behind its target, or one the forge has not found
   * mergeable yet.
   */
  merge(input: Pin) {
    return Effect.gen({ self: this }, function* () {
      const current = yield* this.readPinned(input, 'merge')

      const merged = yield* this.client
        .merge(input.number, input.sourceSha)
        .pipe(Effect.catchIf(isMergeRefusal, () => Effect.flatMap(this.mergeRefusal(input.number), Effect.fail)))

      if (merged.status !== 'merged') return yield* this.lost('merge_confirmation')

      if (merged.sha === undefined) return yield* this.fastForwarded(current.targetBranch, input.sourceSha)
      yield* this.assertBranchHead(current.targetBranch, merged.sha)
      yield* this.assertMergeParents(merged.sha, input, 'merge')

      return merged.sha
    }).pipe(forgeFailures)
  }

  /** The head a merge naming no merge commit fast-forwarded its target to; unconfirmed while the target is elsewhere. */
  private fastForwarded(targetBranch: string, head: string) {
    return Effect.gen({ self: this }, function* () {
      const target = yield* this.readBranch(targetBranch)

      if (target === null || !sameSha(target, head)) return yield* this.lost('merge_confirmation')

      return head
    })
  }

  /** Whether the forge rebases a ChangeRequest onto its target on request. */
  get rebases() {
    return this.client.rebases
  }

  /**
   * Merges as `merge` does, trying again at the pinned head while the forge works out whether it merges, `attempts`
   * times at most. With `rebase`, a ChangeRequest behind its target is rebased onto the target's head, again whenever
   * the target moved since, and merges once its new head proves to be the pinned commits replayed on that target. One
   * whose commits hold a merge is left as it is: a rebase drops the merge, and meets again the conflicts it settled.
   * Returns the merge revision and the source head that merged: the pinned one, or the replay of it that was proved.
   */
  mergeWhenReady(
    input: Pin,
    options: { readonly rebase?: boolean; readonly pause?: Duration.Input; readonly attempts?: number } = {}
  ) {
    const pause = options.pause ?? '2 seconds'
    const rebases = options.rebase === true && this.client.rebases

    const heal = (pin: Pin, rebasedOnto: string | undefined, left: number, refused: ForgeProviderError) =>
      Effect.gen({ self: this }, function* () {
        if (refused.code === mergeNeedsRebase && !rebases) return yield* refused

        if (left <= 1) return yield* refused.code === mergeNeedsRebase ? this.unrebased(pin.number) : refused

        if (refused.code === mergeNeedsRebase) {
          const target = yield* this.readBranch(pin.targetBranch)

          if (target === null) return yield* this.lost('merge_target_lookup')

          if (rebasedOnto === undefined || !sameSha(target, rebasedOnto)) {
            const { commits } = yield* this.client.changesSince(target, pin.sourceSha)

            if (commits.some(commit => commit.parents.length > 1)) return yield* this.unrebased(pin.number)
            yield* this.client.rebase(pin.number, pin.sourceSha)
            const rebased = yield* this.settled(pin.number, pause, left - 1)

            if (sameSha(rebased.sourceSha, pin.sourceSha) && (yield* this.rebaseFailed(pin.number)))
              return yield* this.unrebased(pin.number)

            return yield* attempt(yield* this.rebasedPin(pin, rebased), target, left - 1)
          }
        }

        yield* this.settled(pin.number, pause, left - 1)

        return yield* attempt(pin, rebasedOnto, left - 1)
      })

    const attempt = (
      pin: Pin,
      rebasedOnto: string | undefined,
      left: number
    ): Effect.Effect<{ readonly revision: string; readonly head: string }, Error> =>
      Effect.gen({ self: this }, function* () {
        if (!rebases)
          return yield* this.merge(pin).pipe(
            Effect.map(revision => ({ revision, head: pin.sourceSha })),
            Effect.catchIf(isRetriedRefusal, refused => heal(pin, rebasedOnto, left, refused))
          )
        const current = yield* this.readChangeRequest(pin.number)

        if (current === null)
          return yield* this.fail('CHANGE_REQUEST_NOT_FOUND', 'ChangeRequest disappeared before merge')
        const target = yield* this.readBranch(pin.targetBranch)

        if (target === null) return yield* this.lost('merge_target_lookup')

        // A rebase that finished after the last look, or one a person or an earlier attempt made.
        if (!sameSha(current.sourceSha, pin.sourceSha))
          return yield* attempt(yield* this.rebasedPin(pin, current), rebasedOnto, left - 1)

        if (!sameSha(current.targetSha, target))
          return yield* heal(pin, rebasedOnto, left, this.refusal(mergeNeedsRebase))
        const landing = { ...pin, targetSha: target }

        // A target that moves between the look and the merge is refused like a conflict; the forge's status says which.
        return yield* this.merge(landing).pipe(
          Effect.map(revision => ({ revision, head: landing.sourceSha })),
          Effect.catchIf(isStaleTarget, () => Effect.flatMap(this.mergeRefusal(pin.number), Effect.fail)),
          Effect.catchIf(isRetriedRefusal, refused => heal(landing, rebasedOnto, left, refused))
        )
      })

    return attempt(input, undefined, options.attempts ?? 8)
  }

  /** The ChangeRequest once the forge is done rebasing or checking it, waiting `pause` between `looks` at most. */
  private settled(number: string, pause: Duration.Input, looks: number): Effect.Effect<ChangeRequestSnapshot, Error> {
    return Effect.gen({ self: this }, function* () {
      yield* Effect.sleep(pause)
      const record = yield* this.client.changeRequest(number)

      if (record === null) return yield* this.fail('CHANGE_REQUEST_NOT_FOUND', 'ChangeRequest disappeared before merge')

      if (
        looks > 1 &&
        (mergeStatusPending(this.client.forge, record) ||
          (this.client.rebases && (yield* this.client.isRebasing(number))))
      )
        return yield* this.settled(number, pause, looks - 1)

      return this.snapshot(record)
    }).pipe(forgeFailures)
  }

  /**
   * The pin moved to the rebased head, once that head is the pinned head's commits, in order, by the same authors and
   * with the same messages, on top of the target, changing each file as the pinned head does, without line numbers or
   * context; one with anything else on it is refused as rewritten. The pinned head's merges are left out, as a rebase
   * drops them; what one settled still counts among the changes to each file. Where the forge leaves a file's lines
   * out, its patch ids for the two heads must be the same, and a binary file must have the same content at both.
   */
  private rebasedPin(pin: Pin, rebased: ChangeRequestSnapshot) {
    return Effect.gen({ self: this }, function* () {
      if (sameSha(rebased.sourceSha, pin.sourceSha)) return pin
      const replayed = yield* this.client.changesSince(rebased.targetSha, rebased.sourceSha)
      const pinned = yield* this.client.changesSince(rebased.targetSha, pin.sourceSha)
      const replayable = pinned.commits.filter(commit => commit.parents.length <= 1)

      const sameCommits =
        replayed.commits.length > 0 &&
        replayed.commits.length === replayable.length &&
        sameSha(replayed.commits.at(-1)?.sha ?? '', rebased.sourceSha) &&
        replayed.commits.every(
          (commit, index) =>
            commit.message === replayable[index]?.message &&
            commit.author === replayable[index]?.author &&
            commit.parents.some(parent => sameSha(parent, replayed.commits[index - 1]?.sha ?? rebased.targetSha))
        )

      const sameChanges =
        replayed.files.length === pinned.files.length &&
        replayed.files.every((file, index) => {
          const theirs = pinned.files[index]

          return (
            file.path === theirs?.path &&
            file.previousPath === theirs.previousPath &&
            file.status === theirs.status &&
            file.binary === theirs.binary &&
            (file.lines === theirs.lines || file.lines === undefined || theirs.lines === undefined)
          )
        })

      const binaries = replayed.files.filter(file => file.binary && file.status !== 'removed')
      const linesLeftOut = [...replayed.files, ...pinned.files].some(file => file.lines === undefined)

      if (
        !sameCommits ||
        !sameChanges ||
        (linesLeftOut && !(yield* this.client.samePatch(pin.number, pin.sourceSha, rebased.sourceSha))) ||
        (yield* Effect.forEach(binaries, file => this.client.sameContent(file.path, pin.sourceSha, rebased.sourceSha), {
          concurrency: 4
        })).includes(false)
      )
        return yield* this.fail('SOURCE_REWRITTEN', 'ChangeRequest source is not the pinned revision rebased')

      return { ...pin, sourceSha: rebased.sourceSha, targetSha: rebased.targetSha }
    })
  }

  private refusal(code: string) {
    return new ForgeProviderError(
      code,
      code === mergeNeedsRebase
        ? `${this.label} merges the ChangeRequest only once it is rebased`
        : `${this.label} has not found the ChangeRequest mergeable yet`
    )
  }

  /** Whether the forge gave up rebasing the ChangeRequest, rather than still being at it. */
  private rebaseFailed(number: string) {
    return Effect.gen({ self: this }, function* () {
      if (yield* this.client.isRebasing(number)) return false
      const record = yield* this.client.changeRequest(number)

      return record !== null && mergeFailed(record)
    })
  }

  /** Fails for a ChangeRequest no rebase brings level: as conflicting where the forge says so, else as behind. */
  private unrebased(number: string): Effect.Effect<never, Error> {
    return Effect.gen({ self: this }, function* () {
      const record = yield* this.client.changeRequest(number)
      const conflicts = record !== null && mergeBlockers(this.client.forge, record).conflicts === true

      return yield* conflicts ? this.conflict('merge') : this.refusal(mergeNeedsRebase)
    })
  }

  /** Why the forge refused to merge the ChangeRequest, as its merge status says now. */
  private mergeRefusal(number: string) {
    return Effect.gen({ self: this }, function* () {
      const record = yield* this.client.changeRequest(number)
      const blockers = record === null ? {} : mergeBlockers(this.client.forge, record)

      if (blockers.conflicts === true) return this.conflict('merge')

      return this.refusal(blockers.needsRebase === true ? mergeNeedsRebase : mergeNotReady)
    })
  }

  /** The merge of the pinned commits, if the ChangeRequest is merged and its target proves it. */
  findMerge(input: PinnedChangeRequest) {
    return Effect.gen({ self: this }, function* () {
      const current = yield* this.readChangeRequest(input.number)

      if (current === null) return null
      assertPinned(current, input)

      if (current.state !== 'merged') return null
      const target = yield* this.readBranch(input.targetBranch)

      if (target === null) return yield* this.lost('merge_lookup_target')

      const landed = current.mergeRevision !== undefined && sameSha(current.mergeRevision, target)

      if (!this.rules.mergeProvedByParents && !landed) return null
      yield* this.assertMergeParents(target, input, 'merge_lookup')

      return { changeRequest: current, resultingSha: target }
    }).pipe(forgeFailures)
  }

  /** Reverts the merged ChangeRequest; returns the revert commit. */
  revert(input: PinnedChangeRequest) {
    return Effect.gen({ self: this }, function* () {
      const current = yield* this.readPinned(input, 'revert')
      const resultingSha = yield* this.client.revert(input.number, input.sourceSha)

      if (resultingSha === undefined) return yield* this.lost('revert_confirmation')
      yield* this.assertBranchHead(current.targetBranch, resultingSha)

      return resultingSha
    }).pipe(forgeFailures)
  }

  readRulesetEvidence(branch: string) {
    return Effect.gen({ self: this }, function* () {
      this.rules.assertSafeRef(branch)

      return {
        repositoryId: this.client.repo.externalId ?? '',
        host: this.client.provider.instance,
        branch,
        readComplete: true,
        rulesets: (yield* this.client.rulesets()).map(normalizeRuleset)
      }
    }).pipe(forgeFailures)
  }

  /** Comments on the ChangeRequest, with the effect marker hidden at the end. */
  postComment(input: { readonly number: string; readonly body: string; readonly effectMarker: string }) {
    return Effect.gen({ self: this }, function* () {
      assertSafeProviderText(input.body, 'ChangeRequest comment', 60_000)
      const markedBody = `${input.body}\n\n${effectMarkerComment(input.effectMarker)}`
      const comment = yield* this.client.comment(input.number, markedBody)

      if (!comment.id || comment.body !== markedBody) return yield* this.lost('comment_confirmation')

      return { id: comment.id }
    }).pipe(forgeFailures)
  }

  findComment(input: { readonly number: string; readonly effectMarker: string }) {
    return Effect.gen({ self: this }, function* () {
      const marker = effectMarkerComment(input.effectMarker)
      const matches = (yield* this.client.comments(input.number)).filter(comment => comment.body.endsWith(marker))

      if (matches.length > 1) return yield* this.conflict('comment_lookup')

      return matches[0] === undefined ? null : { id: matches[0].id }
    }).pipe(forgeFailures)
  }

  /** Posts the ChangeRequest's comment for `key`, or edits the one an earlier post with `key` left. */
  upsertComment(input: { readonly number: string; readonly key: string; readonly body: string }) {
    return Effect.gen({ self: this }, function* () {
      assertSafeProviderText(input.body, 'ChangeRequest comment', 60_000)
      const comment = yield* this.client.upsertComment(input.number, input.key, input.body)

      if (!comment.id || comment.body !== this.client.keyedComment(input.key, input.body))
        return yield* this.lost('comment_confirmation')

      return { id: comment.id }
    }).pipe(forgeFailures)
  }

  /** The comment for `key`, if it already reads `body`. */
  findUpsertedComment(input: { readonly number: string; readonly key: string; readonly body: string }) {
    return Effect.gen({ self: this }, function* () {
      const keyed = this.client.keyedComment(input.key, input.body)
      const found = (yield* this.client.comments(input.number)).find(comment => comment.body === keyed)

      return found === undefined ? null : { id: found.id }
    }).pipe(forgeFailures)
  }

  /** Replies on an open review thread, under its latest comment, with the effect marker hidden in the reply. */
  replyOnThread(input: {
    readonly number: string
    readonly threadId: string
    readonly body: string
    readonly effectMarker: string
  }) {
    return Effect.gen({ self: this }, function* () {
      assertSafeProviderText(input.body, 'review reply', 10_000)
      const markedBody = `${input.body}\n\n${effectMarkerComment(input.effectMarker)}`

      const latest = (yield* this.client.reviewComments(input.number))
        .filter(comment => comment.threadId === input.threadId)
        .at(-1)

      if (latest === undefined) return yield* this.fail('REVIEW_THREAD_NOT_FOUND', 'review thread was not found')
      const reply = yield* this.client.replyToReviewComment(input.number, latest, markedBody)

      if (!reply.id || reply.body !== markedBody) return yield* this.lost('review_reply_confirmation')

      return { id: reply.id }
    }).pipe(forgeFailures)
  }

  /** The reply carrying `effectMarker`, if one was posted on the thread. */
  findThreadReply(input: { readonly number: string; readonly threadId: string; readonly effectMarker: string }) {
    return Effect.gen({ self: this }, function* () {
      const marker = effectMarkerComment(input.effectMarker)
      const matches = (yield* this.client.reviewComments(input.number)).filter(comment => comment.body.endsWith(marker))

      if (matches.length > 1 || matches.some(reply => reply.threadId !== input.threadId))
        return yield* this.conflict('review_reply_lookup')

      return matches[0] === undefined ? null : { id: matches[0].id }
    }).pipe(forgeFailures)
  }

  /**
   * Comments on lines of the ChangeRequest's head, each with its own effect marker, `<effectMarker>:<index>`, hidden at
   * its end. A line commented on before, by a lost answer, is not commented on again.
   */
  postAnchored(input: {
    readonly number: string
    readonly anchors: readonly { readonly file: string; readonly line: number; readonly body: string }[]
    readonly effectMarker: string
  }) {
    return Effect.gen({ self: this }, function* () {
      const marked = input.anchors.map((anchor, index) => {
        assertSafeProviderText(anchor.body, 'line comment', 10_000)

        return {
          path: anchor.file,
          line: anchor.line,
          body: `${anchor.body}\n\n${effectMarkerComment(`${input.effectMarker}:${index}`)}`
        }
      })

      const posted = new Set((yield* this.client.reviewComments(input.number)).map(comment => comment.body))
      const missing = marked.filter(comment => !posted.has(comment.body))

      if (missing.length > 0) yield* this.client.anchorComments(input.number, missing)

      const found = yield* this.findAnchored({ ...input, count: input.anchors.length })

      return found ?? (yield* this.lost('line_comment_confirmation'))
    }).pipe(forgeFailures)
  }

  /** The first of `count` line comments carrying `effectMarker`, when every one of them was posted. */
  findAnchored(input: { readonly number: string; readonly count: number; readonly effectMarker: string }) {
    return Effect.gen({ self: this }, function* () {
      const comments = yield* this.client.reviewComments(input.number)

      const found = Array.from({ length: input.count }, (_, index) =>
        comments.find(comment => comment.body.endsWith(effectMarkerComment(`${input.effectMarker}:${index}`)))
      )

      const [first] = found

      return first === undefined || found.some(comment => comment === undefined) ? null : { id: first.id }
    }).pipe(forgeFailures)
  }

  /** Tags `sha` and publishes the release, with the effect marker hidden at the end of its notes. */
  publishRelease(input: {
    readonly tag: string
    readonly sha: string
    readonly title: string
    readonly notes: string
    readonly prerelease?: boolean | undefined
    readonly effectMarker: string
  }) {
    return Effect.gen({ self: this }, function* () {
      this.rules.assertSafeRef(input.tag)
      this.assertProviderSha(input.sha, 'target')
      const existing = yield* this.client.release(input.tag)

      // This Run's release of the tag at this revision is done already; a tag is never moved to another.
      if (existing !== null) {
        const revision = releaseRevision(existing)

        if (revision === input.sha && existing.url !== undefined) {
          if (existing.body?.endsWith(effectMarkerComment(input.effectMarker)) === true)
            return { tag: input.tag, revision, url: existing.url }

          return yield* this.fail(
            'TAG_RELEASED',
            `tag ${input.tag} is already released at ${revision} outside this Run`
          )
        }

        return yield* this.fail(
          'TAG_ELSEWHERE',
          `tag ${input.tag} is already released at ${revision ?? 'another revision'}, not ${input.sha}; a tag is never moved`
        )
      }

      // A forge releases an existing tag where it points, whatever target it is given.
      const tagged = yield* this.client.tagHead(input.tag)

      if (tagged !== null && tagged !== undefined && tagged !== input.sha)
        return yield* this.fail(
          'TAG_ELSEWHERE',
          `tag ${input.tag} already points at ${tagged}, not ${input.sha}; a tag is never moved`
        )

      const body = markedDescription(input.notes, input.effectMarker)

      const release = yield* this.client.publishRelease({
        tag: input.tag,
        target: input.sha,
        name: input.title,
        body,
        ...(input.prerelease === true ? { prerelease: true } : undefined)
      })

      if (release.url === undefined || release.body !== body) return yield* this.lost('release_confirmation')

      return { tag: input.tag, revision: input.sha, url: release.url }
    }).pipe(forgeFailures)
  }

  /**
   * Where `tag` points, whoever made it, with its release's URL, title, notes and prerelease mark when one was
   * published; null when there is no such tag.
   */
  readTagged(input: { readonly tag: string }) {
    return Effect.gen({ self: this }, function* () {
      this.rules.assertSafeRef(input.tag)
      const release = yield* this.client.release(input.tag)
      // A release's target can name a branch, so the tag itself says where it points wherever the forge can say.
      const tagged = yield* this.client.tagHead(input.tag)

      if (tagged === null) return null

      const revision = tagged ?? (release === null ? undefined : releaseRevision(release))

      if (revision === undefined) return yield* this.fail('TAG_UNREADABLE', `cannot say where tag ${input.tag} points`)

      const title = release?.name === undefined || release.name === '' ? undefined : release.name

      return {
        revision,
        ...(release?.url === undefined ? undefined : { url: release.url }),
        ...(title === undefined ? undefined : { title }),
        ...(release?.body === undefined ? undefined : { notes: release.body }),
        ...(release?.isPrerelease === true ? { prerelease: true } : undefined)
      }
    }).pipe(forgeFailures)
  }

  /** Every tag on the repository mapped to its peeled commit SHA. */
  listTags() {
    return Effect.gen({ self: this }, function* () {
      const tags = yield* this.client.listTags()

      for (const sha of Object.values(tags)) this.assertProviderSha(sha, 'target')

      return tags
    }).pipe(forgeFailures)
  }

  /** The release of `tag`; a release Kitman did not publish under `effectMarker` is a conflict. */
  findRelease(input: { readonly tag: string; readonly effectMarker: string }) {
    return Effect.gen({ self: this }, function* () {
      this.rules.assertSafeRef(input.tag)
      const release = yield* this.client.release(input.tag)

      if (release === null) return null

      if (release.body?.endsWith(effectMarkerComment(input.effectMarker)) !== true)
        return yield* this.fail('RELEASE_CONFLICT', `tag ${input.tag} was released outside this Run`)
      const revision = releaseRevision(release)

      if (release.url === undefined || revision === undefined)
        return yield* this.fail('MALFORMED_PROVIDER_RESPONSE', 'release is missing its URL or target')

      return { tag: input.tag, revision, url: release.url }
    }).pipe(forgeFailures)
  }

  /** Opens a Run's ChangeRequest from its branch, with the effect marker hidden at the end of the description. */
  openRunChangeRequest(input: RunChangeRequestInput) {
    return Effect.gen({ self: this }, function* () {
      this.rules.assertSafeRef(input.sourceBranch)
      this.rules.assertSafeRef(input.targetBranch)
      const body = markedDescription(input.body, input.effectMarker)

      const created = yield* this.client.openChangeRequest({
        sourceBranch: input.sourceBranch,
        targetBranch: input.targetBranch,
        title: input.title,
        body
      })

      return yield* this.runChangeRequest(created, body)
    }).pipe(forgeFailures)
  }

  /** The ChangeRequest from `sourceBranch` whose description carries the effect marker, in any state. */
  findRunChangeRequest(input: { readonly sourceBranch: string; readonly effectMarker: string }) {
    return Effect.gen({ self: this }, function* () {
      this.rules.assertSafeRef(input.sourceBranch)
      const marker = effectMarkerComment(input.effectMarker)

      const matches = (yield* this.client.changeRequestsFrom(input.sourceBranch)).filter(record =>
        record.body.endsWith(marker)
      )

      if (matches.length > 1) return yield* this.conflict('run_change_request_lookup')

      return matches[0] === undefined ? null : yield* this.runChangeRequest(matches[0], matches[0].body)
    }).pipe(forgeFailures)
  }

  /** The open ChangeRequest from `sourceBranch` into `targetBranch`, with its title and the marker its description ends with. */
  openRunChangeRequestBetween(input: { readonly sourceBranch: string; readonly targetBranch: string }) {
    return Effect.gen({ self: this }, function* () {
      this.rules.assertSafeRef(input.sourceBranch)
      this.rules.assertSafeRef(input.targetBranch)

      const open = (yield* this.client.changeRequestsFrom(input.sourceBranch, input.targetBranch)).filter(
        record =>
          record.state === 'opened' &&
          record.sourceBranch === input.sourceBranch &&
          record.targetBranch === input.targetBranch
      )

      if (open.length > 1) return yield* this.conflict('run_change_request_between_lookup')
      const [record] = open

      if (record === undefined) return null

      if (record.url === undefined) return yield* this.lost('run_change_request_between_lookup')

      return {
        number: record.number,
        url: record.url,
        title: record.title,
        effectMarker: record.body.match(markerInDescription)?.[1] ?? null
      }
    }).pipe(forgeFailures)
  }

  /** Replaces the title and description of the Run's ChangeRequest, keeping its effect marker. */
  rewriteRunChangeRequest(input: {
    readonly number: string
    readonly title: string
    readonly body: string
    readonly effectMarker: string
  }) {
    return Effect.gen({ self: this }, function* () {
      const body = markedDescription(input.body, input.effectMarker)

      return yield* this.runChangeRequest(
        yield* this.client.updateChangeRequest(input.number, { title: input.title, body }),
        body
      )
    }).pipe(forgeFailures)
  }

  /** Closes a ChangeRequest a Run opened, as a fresh start replacing it does. */
  closeRunChangeRequest(input: { readonly number: string }) {
    return Effect.gen({ self: this }, function* () {
      const record = yield* this.client.updateChangeRequest(input.number, { state: 'closed' })

      if (record.state === 'opened') return yield* this.lost('run_change_request_close_confirmation')
    }).pipe(forgeFailures)
  }

  private runChangeRequest(record: ChangeRequestRecord, body: string) {
    return record.url === undefined || record.body !== body
      ? Effect.fail(this.lost('run_change_request_confirmation'))
      : Effect.succeed({ number: record.number, url: record.url })
  }

  private assertBranchHead(branch: string, expectedSha: string, operation = 'post_write_branch_confirmation') {
    return Effect.gen({ self: this }, function* () {
      const observed = yield* this.readBranch(branch).pipe(Effect.mapError(() => this.lost(`${operation}_lookup`)))

      if (observed === null) return yield* this.lost(`${operation}_lookup`)
      yield* this.matchSha(expectedSha, observed, 'target', () => this.conflict(operation))
    })
  }

  private assertMergeParents(mergeSha: string, input: Pin, operation: string) {
    return Effect.gen({ self: this }, function* () {
      if (!this.rules.mergeProvedByParents) return
      const parents = yield* this.parents(mergeSha, operation)

      if ([input.targetSha, input.sourceSha].some(expected => !parents.some(parent => sameSha(parent, expected))))
        return yield* this.conflict(`${operation}_target_proof`)
    })
  }

  private assertCommitHasAncestor(commitSha: string, ancestorSha: string, operation: string) {
    return Effect.gen({ self: this }, function* () {
      if (sameSha(commitSha, ancestorSha)) return
      const pending = [commitSha]
      const visited = new Set<string>()

      for (let inspected = 0; pending.length > 0 && inspected < 1000; inspected += 1) {
        const current = pending.shift()

        if (current === undefined) break

        if (visited.has(current)) continue
        visited.add(current)
        const parents = yield* this.parents(current, operation)

        if (parents.some(parent => sameSha(parent, ancestorSha))) return
        pending.push(...parents)
      }

      if (pending.length > 0) return yield* this.lost(`${operation}_target_proof`)

      return yield* this.conflict(`${operation}_target_proof`)
    })
  }

  private parents(commitSha: string, operation: string) {
    return this.client.commitParents(commitSha).pipe(
      Effect.mapError(() => this.lost(`${operation}_target_proof`)),
      Effect.flatMap(parents =>
        Effect.try({
          try: () => {
            for (const parent of parents) this.assertProviderSha(parent, 'target')

            return parents
          },
          catch: () => this.lost(`${operation}_target_proof`)
        })
      )
    )
  }
}
