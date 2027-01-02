import {
  ApplicationError,
  DeployFileReader,
  ForgeProviderError,
  ForgeWrites,
  ReleaseHistories,
  repositoryOf,
  type ReleaseHistory,
  type ChangeRequestRepository,
  type MergeRefusal,
  type RunChangeRequests
} from '@kitman/application'
import { canonicalSha256 } from '@kitman/core'
import { integrations, repoBindings } from '@kitman/db'
import { and, eq } from 'drizzle-orm'
import type { BranchRules } from 'forges'
import type * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Match from 'effect/Match'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import * as Layer from 'effect/Layer'
import * as Schedule from 'effect/Schedule'
import { ForbiddenError } from '../http-error'
import { Db, type DbValue } from '../infra/db'
import { ForgeClient, type ChangeRequestRecord, type CheckRecord } from '../forge-gateway/client'
import { forgeLabel, fullySupported } from '../forge-gateway/errors'
import { DeliveryForge, type ChangeRequestSnapshot } from '../forge-gateway/forge'
import { forgeProvider } from '../forge-gateway/provider'
import type { QueueEntry, QueueTarget } from '../forge-gateway/raw'
import { mergeBlockers } from '../forge-gateway/refresh'
import { deployFilesAt, releaseCommandAt, ReleaseCommandReader } from './deploy-files'
import { forgeConnectionSettings, ForgeConnectionService } from './forge-connection.service'
import { forgeFetch } from './forge-http'
import { integrationSettings } from './delivery-operation.service'

/**
 * The refusals a merge ends in that leave the target branch as it was, by what they tell the Loop; a source branch the
 * forge rebased stays rebased.
 */
const mergeRefusals: ReadonlyMap<string, MergeRefusal> = new Map([
  ['MERGE_CONFLICT', 'conflicts'],
  ['MERGE_NEEDS_REBASE', 'behind'],
  ['STALE_TARGET_SHA', 'behind'],
  ['MERGE_NOT_READY', 'not_ready']
])

const mergeRefusal = (error: Error) => (error instanceof ForgeProviderError ? mergeRefusals.get(error.code) : undefined)

/** A forge answer missing what Kitman reads, or lost after a write: the forge is asked again, not believed. */
const isUnreadableAnswer = (error: Error) =>
  error instanceof ForgeProviderError &&
  (error.code === 'MALFORMED_PROVIDER_RESPONSE' || error.code === 'EXTERNAL_EFFECT_UNKNOWN')

/** How many more times a merge reads its ChangeRequest after an answer it could not read. */
const unreadableAnswerRetries = 4

/** What a configuration merge request needs of a forge. */
const configurationVerbs = ['contents.getFile', 'contents.commitFiles', 'threads.create', 'threads.get'] as const

const jobStatus = (state: string) =>
  Match.value(state).pipe(
    Match.when('success', () => 'success' as const),
    Match.when('failure', () => 'failed' as const),
    Match.when('neutral', () => 'skipped' as const),
    Match.orElse(() => 'running' as const)
  )

const requiredBranchHead = (forge: Pick<DeliveryForge, 'readBranch'>, branch: string) =>
  Effect.gen(function* () {
    const head = yield* forge.readBranch(branch)

    if (head === null) return yield* new ApplicationError('step_refused', `Branch "${branch}" does not exist`)

    return head
  })

const exactCommitSha = /^[0-9a-f]{40}$/iu

/** Resolves a branch creation base: exact 40-char commit SHAs pass straight through; branch names are read from the forge. */
export const resolveBranchBaseHead = (forge: Pick<DeliveryForge, 'readBranch'>, from: string) =>
  exactCommitSha.test(from) ? Effect.succeed(from.toLowerCase()) : requiredBranchHead(forge, from)

const ensureBranchOn = (forge: Pick<DeliveryForge, 'readBranch' | 'createBranch'>, branch: string, from: string) =>
  Effect.gen(function* () {
    const existing = yield* forge.readBranch(branch)

    if (existing !== null) return { revision: existing, created: false }

    return {
      revision: yield* forge.createBranch(branch, yield* resolveBranchBaseHead(forge, from)),
      created: true
    }
  })

/** The ChangeRequest, with its target branch's head now. */
const readWithTarget = (forge: DeliveryForge, number: string) =>
  Effect.gen(function* () {
    const request = yield* forge.readChangeRequest(number)

    if (request === null) return yield* new ApplicationError('step_refused', `ChangeRequest ${number} does not exist`)

    return { ...request, baseSha: request.targetSha, targetSha: yield* requiredBranchHead(forge, request.targetBranch) }
  })

/** The revision a merged ChangeRequest merged as; refused where its forge does not say, rather than guessed. */
const mergedRevision = (request: Pick<ChangeRequestSnapshot, 'number' | 'mergeRevision'>) =>
  request.mergeRevision === undefined
    ? Effect.fail(
        new ApplicationError(
          'step_refused',
          `ChangeRequest ${request.number} merged, but its forge names no commit it merged as`
        )
      )
    : Effect.succeed(request.mergeRevision)

/**
 * Whether the ChangeRequest's branch lacks commits its target has; undefined where its forge cannot say. GitLab's base
 * is the merge base, so the target's head is it once the branch is level; GitHub's is not, so a compare says.
 */
export const behindOn = (
  client: ForgeClient,
  record: Pick<ChangeRequestRecord, 'targetBranch' | 'targetSha'>,
  head: string
) =>
  Effect.gen(function* () {
    if (client.forge !== 'gitlab' && client.forge !== 'github') return undefined
    const targetHead = yield* client.branch(record.targetBranch)

    if (targetHead === null) return undefined

    if (client.forge === 'gitlab') return record.targetSha === undefined ? undefined : record.targetSha !== targetHead

    return targetHead !== head && !(yield* client.isAncestor(targetHead, head))
  }).pipe(Effect.orElseSucceed(() => undefined))

const includesTarget = (client: ForgeClient, head: string, targetHead: string) =>
  head.toLowerCase() === targetHead.toLowerCase() ? Effect.succeed(true) : client.isAncestor(targetHead, head)

/** The ChangeRequest's head, its pipeline's jobs and what blocks its merge; `behind` too where the request asks. */
export const pipelineOn = (
  client: ForgeClient,
  { number, behind: readsBehind }: Parameters<RunChangeRequests['pipeline']>[0]
) =>
  Effect.gen(function* () {
    const record = yield* client.changeRequest(number)

    if (record?.sourceSha === undefined)
      return yield* new ApplicationError('step_refused', `ChangeRequest ${number} does not exist`)
    const checks = yield* client.pipeline(number, record.sourceSha)
    const behind = readsBehind === true ? yield* behindOn(client, record, record.sourceSha) : undefined

    return {
      head: record.sourceSha,
      jobs: checks.map(({ state, ...check }) => ({ ...check, status: jobStatus(state) })),
      draft: record.draft,
      ...mergeBlockers(client.forge, record),
      ...(behind === undefined ? undefined : { behind })
    }
  })

/**
 * Whether the forge holds a merge into `branch` until its own checks pass; undefined when it asks for none that Kitman
 * can see, but keeps some of the branch's rules from it.
 */
export const checksRequiredOn = (client: ForgeClient, branch: string) =>
  Effect.map(client.branchRules(branch), ({ requiredChecks, requiresAllChecks, warnings = [] }) =>
    requiredChecks.length > 0 || requiresAllChecks === true ? true : warnings.length > 0 ? undefined : false
  )

/** A required check's name on Forgejo and Gitea can be a glob, which names no one check. */
const isGlob = (client: ForgeClient, name: string) =>
  (client.forge === 'forgejo' || client.forge === 'gitea') && /[*?[{]/u.test(name)

/** The rules of a GitHub ruleset that hold a merge for checks they do not name. */
const namelessCheckRules: ReadonlySet<string> = new Set([
  'workflows',
  'code_scanning',
  'code_quality',
  'required_deployments'
])

const decodeGithubRules = Schema.decodeUnknownOption(
  Schema.Struct({ rules: Schema.Array(Schema.Struct({ type: Schema.String })) })
)

/** Whether the branch's required checks are all named; false too where GitHub's rules cannot be read. */
const namesEveryCheck = (client: ForgeClient, { requiredChecks, requiresAllChecks, raw }: BranchRules) =>
  requiresAllChecks !== true &&
  requiredChecks.length > 0 &&
  !requiredChecks.some(check => isGlob(client, check.name)) &&
  (client.forge !== 'github' ||
    Option.exists(decodeGithubRules(raw), ({ rules }) => !rules.some(rule => namelessCheckRules.has(rule.type))))

/**
 * The checks the forge holds a merge into `branch` for, by name; undefined where it names none, or not all. Names hold even beside a warning: only the approvals are kept from a credential that may read the branch.
 */
export const requiredChecksOn = (client: ForgeClient, branch: string) =>
  Effect.map(client.branchRules(branch), rules =>
    namesEveryCheck(client, rules) ? rules.requiredChecks.map(check => check.name) : undefined
  )

/** `forges` calls a canceled check a failure; GitHub and GitLab spell the word differently. */
const wasCanceled = ({ state, stateRaw, conclusionRaw }: CheckRecord) =>
  state === 'failure' && ['cancelled', 'canceled'].includes(conclusionRaw ?? stateRaw)

const statusOf = (check: CheckRecord) => (wasCanceled(check) ? ('canceled' as const) : jobStatus(check.state))

/** Each run of each check on the commit. */
export const checksOn = (client: ForgeClient, revision: string) =>
  Effect.map(client.checks(revision), checks =>
    checks.map(check => ({
      name: check.name,
      ...(check.app === undefined ? undefined : { app: check.app }),
      status: statusOf(check)
    }))
  )

/** The revision the ChangeRequest merged as; null while it is not merged. */
export const findMergeOn = (forge: DeliveryForge, number: string) =>
  Effect.gen(function* () {
    const request = yield* forge.readChangeRequest(number)

    return request?.state === 'merged' ? { revision: yield* mergedRevision(request) } : null
  })

/** A merged ChangeRequest as `mergeOn` gives it: merged, or `moved` where a head other than `head` merged unrebased. */
const mergedAs = (
  request: ChangeRequestSnapshot,
  head: string | undefined,
  rebase: boolean
): Effect.Effect<
  { readonly status: 'merged'; readonly revision: string } | { readonly status: 'moved'; readonly head: string },
  ApplicationError
> =>
  head !== undefined && !rebase && request.sourceSha.toLowerCase() !== head.toLowerCase()
    ? Effect.succeed({ status: 'moved' as const, head: request.sourceSha })
    : Effect.map(mergedRevision(request), revision => ({ status: 'merged' as const, revision }))

/**
 * The ChangeRequest as merged when a merge that failed made it anyway, as GitLab answers 403 or 405 to a merge request
 * it just merged; null when it is not merged or cannot be read.
 */
const landedDespite = (forge: DeliveryForge, number: string, head: string | undefined, rebase: boolean) =>
  forge.readChangeRequest(number).pipe(
    Effect.flatMap(request =>
      request?.state === 'merged' ? mergedAs(request, head, rebase) : Effect.succeed<null>(null)
    ),
    Effect.orElseSucceed(() => null)
  )

/**
 * Merges the ChangeRequest at `head`, rebased onto its target first where `rebase` allows; a refusal that leaves the
 * target as it was is a `conflict` with its reason, even once the source is rebased, and a head that is neither `head`
 * nor `head` rebased by then is `moved`. An answer it cannot read, such as GitLab's while it computes a merge request's
 * diff, has it read the ChangeRequest and try again. A merge that fails reads the ChangeRequest once more, as one the
 * forge merged is merged whatever it answered.
 */
export const mergeOn = (
  forge: DeliveryForge,
  number: string,
  head: string | undefined,
  rebase: boolean,
  retries: Omit<NonNullable<Parameters<DeliveryForge['mergeWhenReady']>[1]>, 'rebase'> = {}
) =>
  Effect.gen(function* () {
    const request = yield* readWithTarget(forge, number)

    if (request.state === 'merged') return yield* mergedAs(request, head, rebase)

    const rebases = rebase && forge.rebases

    // Only the head that was checked is merged; one pushed since has not passed what the Loop waited for. Where the
    // forge rebases, a head that is the checked one replayed on the target merges, as `mergeWhenReady` proves.
    if (head !== undefined && request.sourceSha !== head && !rebases)
      return { status: 'moved' as const, head: request.sourceSha }

    // A merge request on an older target head does not merge as it is; GitLab sends no Event when its target
    // moves, so this is where that shows, as a conflict to merge the target in for, unless the forge rebases it.
    if (!rebases && request.baseSha !== request.targetSha)
      return { status: 'conflict' as const, reason: 'behind' as const }

    const pinned = head ?? request.sourceSha

    // GitHub's base is the target's head, not the merge base, so only the history says the branch has it; the merge
    // is pinned to that target head.
    if (
      !rebases &&
      forge.client.forge === 'github' &&
      !(yield* includesTarget(forge.client, pinned, request.targetSha))
    )
      return { status: 'conflict' as const, reason: 'behind' as const }

    const merged = yield* forge.mergeWhenReady(
      {
        number,
        sourceBranch: request.sourceBranch,
        targetBranch: request.targetBranch,
        sourceSha: pinned,
        targetSha: request.targetSha
      },
      { ...retries, rebase: rebases }
    )

    return {
      status: 'merged' as const,
      revision: merged.revision,
      ...(merged.head.toLowerCase() === pinned.toLowerCase() ? undefined : { rebasedTo: merged.head })
    }
  }).pipe(
    Effect.retry({
      while: isUnreadableAnswer,
      times: unreadableAnswerRetries,
      schedule: Schedule.spaced(retries.pause ?? '2 seconds')
    }),
    Effect.catch(error =>
      Effect.gen(function* () {
        const landed = yield* landedDespite(forge, number, head, rebase)

        if (landed !== null) return landed
        const reason = mergeRefusal(error)

        if (reason === undefined) return yield* Effect.fail(error)

        return { status: 'conflict' as const, reason }
      })
    ),
    Effect.catchIf(
      (error): error is Extract<typeof error, { readonly code: string }> =>
        'code' in error && error.code === 'SOURCE_REWRITTEN',
      () =>
        Effect.map(readWithTarget(forge, number), request => ({ status: 'moved' as const, head: request.sourceSha }))
    )
  )

/**
 * A forge that answered no, as against one Kitman could not reach, sign in to or read. GitHub answers a refused GraphQL
 * mutation with status 200 and its errors.
 */
const isStatedRefusal = (error: unknown): error is ForgeProviderError =>
  error instanceof ForgeProviderError &&
  (error.code === 'MERGE_CONFLICT' || /_HTTP_(?:200|400|405|409|422)$/.test(error.code))

const queueTargetOf = (request: ChangeRequestSnapshot) => ({
  number: request.number,
  targetBranch: request.targetBranch,
  sourceSha: request.sourceSha,
  ...(request.nodeId === undefined ? undefined : { nodeId: request.nodeId })
})

const openRequest = (forge: DeliveryForge, number: string) =>
  Effect.gen(function* () {
    const request = yield* forge.readChangeRequest(number)

    return request === null
      ? yield* new ApplicationError('step_refused', `ChangeRequest ${number} does not exist`)
      : request
  })

/**
 * Whether the forge says the queued ChangeRequest conflicts. One whose checks failed or were canceled in the queue is
 * left for the queue to take out, which says why; so is one whose checks cannot be read, until a later read.
 */
const conflictsInQueue = (client: ForgeClient, { unmergeable, revision }: QueueEntry) => {
  if (!unmergeable) return Effect.succeed(false)

  if (revision === undefined) return Effect.succeed(true)

  return client.allChecks(revision).pipe(
    Effect.map(checks => !checks.some(check => ['failed', 'canceled'].includes(statusOf(check)))),
    Effect.catch(error => Effect.as(Effect.logWarning('merge_queue_checks_unread', error.message), false))
  )
}

/** The ChangeRequests ahead of this one in the merge queue, all of them when it is not in it; none given when unread. */
const aheadInQueue = (client: ForgeClient, { number, targetBranch }: QueueTarget) =>
  client.queueOrder(targetBranch).pipe(
    Effect.map(order => {
      if (order === undefined) return undefined
      const place = order.indexOf(number)

      return { ahead: place === -1 ? order : order.slice(0, place) }
    }),
    Effect.catch(error => Effect.as(Effect.logWarning('merge_queue_order_unread', error.message), undefined))
  )

/**
 * The jobs of `failed` on the queue's commit `revision`, with the end of each log, and which of them fail on the commit
 * the queue built it on too: its first parent, which is the entry ahead of it, or else the target.
 */
const queueFailuresOn = (client: ForgeClient, revision: string, failed: readonly string[]) =>
  Effect.gen(function* () {
    const { jobs, ahead } = yield* Effect.all(
      {
        jobs: client.checksWithLogs(revision, check => statusOf(check) === 'failed'),
        ahead: client.commitParents(revision).pipe(
          Effect.flatMap(([parent]) => (parent === undefined ? Effect.succeed([]) : checksOn(client, parent))),
          Effect.catch(error => Effect.as(Effect.logWarning('merge_queue_ahead_unread', error.message), []))
        )
      },
      { concurrency: 2 }
    )

    const failedAhead = failed.filter(name => ahead.some(check => check.name === name && check.status === 'failed'))

    return {
      failedJobs: jobs.map(({ state, ...job }) => ({ ...job, status: jobStatus(state) })),
      failedAhead
    }
  }).pipe(Effect.catch(error => Effect.as(Effect.logWarning('merge_queue_logs_unread', error.message), undefined)))

/**
 * Why the forge's merge queue last let the ChangeRequest go, and the checks that failed there. It only explains what
 * the queue's own read says, so what cannot be read is left out.
 */
const queueRemovalOn = (client: ForgeClient, target: QueueTarget, logs: boolean) =>
  Effect.gen(function* () {
    const removal = yield* client.queueRemoval(target)

    if (removal === undefined) return undefined
    const { revision, ...removed } = removal

    if (revision === undefined) return removed

    const failedChecks = yield* checksOn(client, revision).pipe(
      Effect.map(checks => [...new Set(checks.flatMap(({ name, status }) => (status === 'failed' ? [name] : [])))]),
      Effect.catch(error => Effect.as(Effect.logWarning('merge_queue_checks_unread', error.message), []))
    )

    if (failedChecks.length === 0) return removed

    return {
      ...removed,
      failedChecks,
      ...(logs ? yield* queueFailuresOn(client, revision, failedChecks) : undefined)
    }
  }).pipe(Effect.catch(error => Effect.as(Effect.logWarning('merge_queue_removal_unread', error.message), undefined)))

/**
 * Whether the ChangeRequest's target lands through the forge's merge queue, whether it is in it, whether it conflicts
 * there and with what ahead of it, why it last left, with `logs` also what its failed checks printed there, and if it is
 * a draft.
 */
export const mergeQueueOn = (forge: DeliveryForge, number: string, logs = false) =>
  Effect.gen(function* () {
    const request = yield* openRequest(forge, number)
    const open = request.state === 'opened'
    const draft = open && request.draft

    if (!(yield* forge.client.hasMergeQueue(request.targetBranch))) return { available: false, queued: false, draft }

    if (!open) return { available: true, queued: false, draft }
    const target = queueTargetOf(request)

    const entry = yield* forge.client.queueEntry(target)

    if (entry !== undefined)
      return (yield* conflictsInQueue(forge.client, entry))
        ? { available: true, queued: true, unmergeable: true, draft, ...(yield* aheadInQueue(forge.client, target)) }
        : { available: true, queued: true, draft }

    const [removed, order] = yield* Effect.all(
      [queueRemovalOn(forge.client, target, logs), aheadInQueue(forge.client, target)],
      { concurrency: 2 }
    )

    return { available: true, queued: false, draft, ...(removed === undefined ? undefined : { removed }), ...order }
  })

/**
 * Takes the ChangeRequest out of its target's merge queue; `left` for one that is not in it. A failure to read it first
 * is a refusal, as nothing was asked of the queue: an uncertain one would take someone else's removal for this one.
 */
export const dequeueOn = (forge: DeliveryForge, number: string) =>
  Effect.gen(function* () {
    const { target, queued } = yield* Effect.gen(function* () {
      const target = queueTargetOf(yield* openRequest(forge, number))

      return { target, queued: yield* forge.client.isQueued(target) }
    }).pipe(
      Effect.mapError(
        error => new ApplicationError('step_refused', `ChangeRequest ${number} could not be read: ${error.message}`)
      )
    )

    if (!queued) return { status: 'left' } as const
    yield* forge.client.dequeueMerge(target)

    return { status: 'dequeued' } as const
  })

/**
 * Puts the ChangeRequest in its target's merge queue at `head`, which the forge pins; one already in it is `queued`. A
 * refusal the forge answers with is `refused`, as for one that lacks what the queue asks for.
 */
export const enqueueOn = (forge: DeliveryForge, number: string, head: string) =>
  Effect.gen(function* () {
    const request = yield* openRequest(forge, number)

    if (request.state === 'merged') return { status: 'merged' } as const

    if (request.state !== 'opened') return { status: 'refused', reason: 'It is closed' } as const

    if (request.sourceSha.toLowerCase() !== head.toLowerCase())
      return { status: 'moved', head: request.sourceSha } as const
    const target = queueTargetOf(request)

    if (yield* forge.client.isQueued(target)) return { status: 'queued' } as const

    return yield* forge.client.enqueueMerge(target).pipe(
      Effect.as({ status: 'queued' } as const),
      Effect.catchIf(isStatedRefusal, error => Effect.succeed({ status: 'refused', reason: error.message } as const))
    )
  })

/** The repository's forge, with the Workspace's connected credentials for that host. */
const forgeConnector =
  (db: DbValue, forgeConnections: ForgeConnectionService['Service']) => (repository: ChangeRequestRepository) =>
    Effect.gen(function* () {
      const rows = yield* db
        .select()
        .from(integrations)
        .where(
          and(
            eq(integrations.workspaceId, repository.workspaceId),
            eq(integrations.provider, repository.provider),
            eq(integrations.status, 'connected')
          )
        )
        .limit(100)

      const connection = rows.find(
        row => integrationSettings(row).host?.toLowerCase() === repository.host.toLowerCase()
      )

      const encrypted = connection?.encryptedCredentialsJson

      const externalAccountId = connection === undefined ? undefined : integrationSettings(connection).externalAccountId

      if (
        connection === undefined ||
        encrypted === null ||
        encrypted === undefined ||
        encrypted.version !== 1 ||
        encrypted.algorithm !== 'AES-256-GCM' ||
        externalAccountId === undefined
      )
        return yield* new ForbiddenError(`No connected ${repository.provider} credentials for ${repository.host}`)

      const access = yield* forgeConnections.access(connection)

      const accountScopeDigest = canonicalSha256({
        contract: `${connection.provider}-account-scope.v1`,
        connectionId: connection.id,
        host: repository.host,
        externalAccountId
      })

      const { baseUrl, tls } = forgeConnectionSettings(connection)

      const provider = forgeProvider(
        {
          forge: repository.provider,
          host: repository.host,
          ...(baseUrl === undefined ? undefined : { baseUrl }),
          token: access.token,
          installation: integrationSettings(connection).authKind === 'github_app'
        },
        yield* forgeFetch(repository.provider, tls)
      )

      const client = new ForgeClient(provider, {
        owner: repository.owner,
        name: repository.name,
        id: repository.providerRepositoryId
      })

      const forge = new DeliveryForge(client, externalAccountId)

      return { adapterVersion: `${repository.provider}.v1`, client, forge, accountScopeDigest }
    })

/** Writes to a ChangeRequest's forge with the Workspace's connected credentials for that host. */
export const ForgeWritesLive = Layer.effect(
  ForgeWrites,
  Effect.gen(function* () {
    const db = yield* Db
    const forgeConnections = yield* ForgeConnectionService

    const connect = forgeConnector(db, forgeConnections)

    return ForgeWrites.of({
      comments: repository =>
        Effect.map(connect(repository), ({ adapterVersion, forge, accountScopeDigest }) => ({
          adapterVersion,
          accountScopeDigest,
          post: ({ number, body, marker }) => forge.postComment({ number, body, effectMarker: marker }),
          find: ({ number, marker }) => forge.findComment({ number, effectMarker: marker }),
          reply: ({ number, threadId, body, marker }) =>
            forge.replyOnThread({ number, threadId, body, effectMarker: marker }),
          findReply: ({ number, threadId, marker }) =>
            forge.findThreadReply({ number, threadId, effectMarker: marker }),
          anchor: ({ number, anchors, marker }) => forge.postAnchored({ number, anchors, effectMarker: marker }),
          findAnchored: ({ number, count, marker }) => forge.findAnchored({ number, count, effectMarker: marker }),
          upsert: input => forge.upsertComment(input),
          findUpserted: input => forge.findUpsertedComment(input)
        })),
      changeRequests: repository =>
        Effect.map(connect(repository), ({ adapterVersion, client, forge, accountScopeDigest }) => {
          const requiredHead = (branch: string) => requiredBranchHead(forge, branch)
          const read = (number: string) => readWithTarget(forge, number)

          const ensureBranch = (branch: string, from: string) => ensureBranchOn(forge, branch, from)

          const includes = (source: string, target: string) =>
            Effect.gen(function* () {
              const sourceHead = yield* requiredHead(source)
              const targetHead = yield* requiredHead(target)

              return sourceHead === targetHead || (yield* client.isAncestor(sourceHead, targetHead))
            })

          return {
            adapterVersion,
            accountScopeDigest,
            repositoryId: forge.repositoryId(),
            open: input => forge.openRunChangeRequest(input),
            find: input => forge.findRunChangeRequest(input),
            openBetween: input => forge.openRunChangeRequestBetween(input),
            rewrite: input => forge.rewriteRunChangeRequest(input),
            close: ({ number, head }) =>
              Effect.gen(function* () {
                const current = yield* forge.readChangeRequest(number)

                if (current === null) return { status: 'not_open' } as const
                const now = { head: current.sourceSha }

                if (current.state !== 'opened') return { status: 'not_open', ...now } as const

                if (head !== undefined && head !== current.sourceSha) return { status: 'moved', ...now } as const
                yield* forge.closeRunChangeRequest({ number })

                return { status: 'closed', ...now } as const
              }),
            rerunFailed: ({ number }) =>
              Effect.gen(function* () {
                const { sourceSha } = yield* read(number)

                return { head: sourceSha, pipelines: yield* client.rerunFailed(number, sourceSha) }
              }),
            changedFiles: ({ base, head }) => client.changedSince(base, head),
            diffStat: ({ base, head }) => client.diffStatSince(base, head),
            diffPatches: ({ base, head }) => client.diffPatchesSince(base, head),
            filesAt: ({ ref }) => client.filesAt(ref),
            textAt: ({ path, ref }) => client.textFile(path, ref),
            describe: ({ number }) => Effect.map(client.changeRequest(number), request => request?.body ?? ''),
            rerunAt: ({ ref, all }) => (all === true ? client.runAgainAt(ref) : client.rerunAt(ref)),
            branchHead: ({ branch }) => forge.readBranch(branch),
            deleteBranch: ({ branch }) =>
              Effect.gen(function* () {
                if ((yield* forge.readBranch(branch)) === null) return false
                yield* client.deleteBranch(branch)

                return true
              }),
            parents: ({ revision }) => client.commitParents(revision),
            contains: ({ revision, ancestor }) =>
              revision.toLowerCase() === ancestor.toLowerCase()
                ? Effect.succeed(true)
                : client.isAncestor(ancestor, revision),
            ensureBranch: ({ branch, from }) => ensureBranch(branch, from),
            includes: ({ source, target }) => includes(source, target),
            merge: ({ number, head, rebase }) => mergeOn(forge, number, head, rebase === true),
            findMerge: ({ number }) => findMergeOn(forge, number),
            mergeQueue: ({ number, logs }) => mergeQueueOn(forge, number, logs),
            enqueue: ({ number, head }) => enqueueOn(forge, number, head),
            dequeue: ({ number }) => dequeueOn(forge, number),
            pipeline: request => pipelineOn(client, request),
            checksRequired: ({ branch }) => checksRequiredOn(client, branch),
            requiredChecks: ({ branch }) => requiredChecksOn(client, branch),
            unsignedCommits: ({ branch, head }) => client.unsignedCommits(branch, head),
            checksAt: ({ revision }) => checksOn(client, revision),
            pipelineAt: ({ branch }) =>
              Effect.gen(function* () {
                const head = yield* client.branch(branch)

                if (head === null) return null
                const checks = yield* client.checks(head)

                return { head, jobs: checks.map(check => ({ name: check.name, status: jobStatus(check.state) })) }
              }),
            reviewThreads: ({ number }) => client.openReviewThreads(number),
            openBy: ({ author }) =>
              Effect.map(client.openChangeRequestsBy(author), requests =>
                requests.flatMap(request =>
                  request.url === undefined || request.sourceSha === undefined
                    ? []
                    : [
                        {
                          number: request.number,
                          title: request.title,
                          body: request.body,
                          url: request.url,
                          author: request.author,
                          sourceBranch: request.sourceBranch,
                          head: request.sourceSha
                        }
                      ]
                )
              )
          }
        }),
      configuration: repository =>
        Effect.map(connect(repository), ({ client }) => ({
          forge: forgeLabel(repository.provider),
          supported: configurationVerbs.every(verb => fullySupported(client.provider, verb)),
          readText: ({ path, ref }) => client.textFile(path, ref),
          listFiles: ({ ref }) => wholeListing(client, ref),
          commit: input => Effect.asVoid(client.commitFiles(input)),
          open: input =>
            Effect.map(client.openChangeRequest(input), opened => ({
              number: opened.number,
              ...(opened.url === undefined ? undefined : { url: opened.url })
            })),
          state: number =>
            Effect.map(client.changeRequest(number), found =>
              found === null ? null : found.state === 'opened' ? 'open' : found.state
            )
        })),
      releases: repository =>
        Effect.map(connect(repository), ({ adapterVersion, client, forge, accountScopeDigest }) => ({
          adapterVersion,
          accountScopeDigest,
          publish: input =>
            Effect.gen(function* () {
              // A ref that names no branch is taken as the revision itself.
              const sha = (yield* forge.readBranch(input.ref)) ?? input.ref

              return yield* forge.publishRelease({
                tag: input.tag,
                sha,
                title: input.title,
                notes: input.notes,
                prerelease: input.prerelease,
                effectMarker: input.effectMarker
              })
            }),
          find: input => forge.findRelease(input),
          tagged: input => forge.readTagged(input),
          listTags: () => forge.listTags(),
          releaseCommand: ({ revision }) =>
            Effect.flatMap(
              db
                .select({ pathPrefix: repoBindings.pathPrefix })
                .from(repoBindings)
                .where(eq(repoBindings.id, repository.repoBindingId))
                .limit(1),
              ([binding]) =>
                releaseCommandAt(client, {
                  revision,
                  ...(binding?.pathPrefix === null || binding?.pathPrefix === undefined
                    ? undefined
                    : { pathPrefix: binding.pathPrefix })
                })
            )
        }))
    })
  })
)

/** Every file of the repository at `ref`; undefined when the forge cannot list them all. */
export const wholeListing = (client: Pick<ForgeClient, 'filesAt'>, ref: string) =>
  Effect.map(client.filesAt(ref), tree => (tree?.more === true ? undefined : tree?.paths))

/** The most commits a Release's contents are read from; a Release with more is left `unreadable`. */
const releaseCommitLimit = 10_000

/** A repository's history as `client` reads it from its forge. */
export const releaseHistoryOf = (
  client: Pick<ForgeClient, 'tags' | 'resolveRef' | 'commitsBetween' | 'commitsTo'>
): ReleaseHistory => ({
  tags: () => client.tags(),
  resolve: ref => client.resolveRef(ref),
  // `ancestor` has no commit `head` lacks.
  reaches: (head, ancestor) =>
    ancestor === head
      ? Effect.succeed(true)
      : Effect.map(client.commitsBetween(head, ancestor, 1), ({ commits }) => commits.length === 0),
  commits: (base, head) =>
    base === undefined
      ? client.commitsTo(head, releaseCommitLimit)
      : client.commitsBetween(base, head, releaseCommitLimit)
})

/** A Deploy Target's deploy files on the repository's forge, with the Workspace's connected credentials for that host. */
export const DeployFileReaderLive = Layer.effect(
  DeployFileReader,
  Effect.gen(function* () {
    const connect = forgeConnector(yield* Db, yield* ForgeConnectionService)

    return DeployFileReader.of({
      at: (repository, commit) => Effect.flatMap(connect(repository), ({ client }) => deployFilesAt(client, commit))
    })
  })
)

const releaseCommandReadLimit: Duration.Input = '30 seconds'

/** A repository's configured `commands.release` on its default branch, read via the Workspace's forge connection. */
export const ReleaseCommandReaderLive = Layer.effect(
  ReleaseCommandReader,
  Effect.gen(function* () {
    const connect = forgeConnector(yield* Db, yield* ForgeConnectionService)

    return ReleaseCommandReader.of({
      forBinding: binding => {
        const repository = repositoryOf(binding)

        if (repository === undefined)
          return Effect.succeed({
            status: 'unread' as const,
            reason: 'Kitman has no connected forge to read it from'
          })

        return Effect.gen(function* () {
          const { client } = yield* connect(repository)
          const head = yield* client.resolveRef(binding.defaultTargetBranch)

          if (head === null)
            return {
              status: 'unread' as const,
              reason: `Could not resolve branch "${binding.defaultTargetBranch}"`
            }

          return yield* releaseCommandAt(client, {
            revision: head,
            ...(binding.pathPrefix === null ? undefined : { pathPrefix: binding.pathPrefix })
          })
        }).pipe(
          Effect.timeoutOption(releaseCommandReadLimit),
          Effect.map(
            Option.getOrElse(() => ({ status: 'unread' as const, reason: 'the forge did not answer in time' }))
          ),
          Effect.catch(error =>
            Effect.as(Effect.logWarning('release_command_unread', binding.id, error.message), {
              status: 'unread' as const,
              reason: 'Kitman could not read commands.release from the forge'
            })
          )
        )
      }
    })
  })
)

/** A repository's tags and commits on its forge, with the Workspace's connected credentials for that host. */
export const ReleaseHistoriesLive = Layer.effect(
  ReleaseHistories,
  Effect.gen(function* () {
    const connect = forgeConnector(yield* Db, yield* ForgeConnectionService)

    return ReleaseHistories.of({
      of: repository => Effect.map(connect(repository), ({ client }) => releaseHistoryOf(client))
    })
  })
)
