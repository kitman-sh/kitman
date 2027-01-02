import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { refusedStep } from '@kitman-sh/sdk/program'
import {
  createId,
  surfaceDefinitionDigest,
  type RepositoryCheck,
  type SurfaceDefinition,
  type SurfaceRef
} from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import type { JsonObject } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import { TestFailure } from '@kitman/core/test-failure'
import { currentDate, toDate, wallClockMillis } from '@kitman/core/time'
import type { Notifications } from '@kitman/tasks/application'
import {
  agentHosts,
  agents,
  appliedTaskMilestones,
  changeRequestReviews,
  changeRequests,
  changeRequestTasks,
  effectReservations,
  events as eventLog,
  externalEffects,
  loopInputDefaults,
  taskRelations,
  members,
  milestones,
  organizations,
  missionDeliveryGrants,
  missions as projects,
  notifications,
  citedProposals,
  proposalRevisions,
  proposals,
  taskThreadEntries,
  teams,
  repoBindings,
  releases as releaseRecords,
  runnerReplicas,
  runners,
  runArtifacts,
  runs,
  stepAttempts,
  tasks,
  taskTypes,
  teamDeliverySettings,
  users,
  runVerifications,
  verificationEvidence
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { seededStateId, seedTask, seedTeam } from '@kitman/db/test-tasks'
import { and, eq, inArray, sql } from 'drizzle-orm'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { linkToRunFile } from '@kitman/core/run-file-link'
import * as Option from 'effect/Option'
import * as Redacted from 'effect/Redacted'
import * as ChangeRequestTasks from './change-request-tasks'
import { KitmanDb, KitmanDbLive, type KitmanDbValue } from './db'
import { TasksLive } from '@kitman/tasks/infrastructure'
import { ApplicationError } from './errors'
import { ExternalEffectLedgerLive } from './external-effect-ledger'
import {
  ForgeWrites,
  HostEffects,
  HostEffectsLive,
  type ChangeRequestComments,
  type MergeOutcome,
  type OpenChangeRequest,
  type OpenReviewThread,
  type CommitCheck,
  type PipelineJob,
  type RunChangeRequests,
  type RunReleases
} from './host-effect'
import { ForgeConflictError, ForgeProviderError, type RunChangeRequest, type RunRelease } from './forge-errors'
import { deployedLoop } from './deployed-loop.test-support'
import { EventService, EventServiceLive } from './event.service'
import { ProgramEventsLive } from './program-events'
import { reportedPipelineIngress } from './reported-pipeline'
import { ProgramRunStore, ProgramRunStoreLive, type ClaimedOrchestration, type ProgramLease } from './program-run.store'
import { recordReleaseIn, ReleaseHistories } from './release-records'
import { renewEffectWindows } from './run-operations'
import { runHeaderOf } from './run-header'

const day = 24 * 60 * 60 * 1000

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `host-effect-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const teamId = `${id}-team`

const forgeRepositoryId = '82188766'

const runnerId = `${id}-runner`

const replica = `${id}-replica`

const repoBindingId = `${id}-repo`

const changeRequestId = createId()

const reviewer = { slug: `${id}-review`, digest: digestSha256(`${id}:review`, 'hex') }

const silent = { slug: `${id}-silent`, digest: digestSha256(`${id}:silent`, 'hex') }

const builder = { slug: `${id}-builder`, digest: digestSha256(`${id}:builder`, 'hex') }

const planner = { slug: `${id}-planner`, digest: digestSha256(`${id}:planner`, 'hex') }

const releaser = { slug: `${id}-release`, digest: digestSha256(`${id}:release`, 'hex') }

const conductor = { slug: `${id}-conductor`, digest: digestSha256(`${id}:conductor`, 'hex') }

const tidier = { slug: `${id}-tidy`, digest: digestSha256(`${id}:tidy`, 'hex') }

const approver = { slug: `${id}-approver`, digest: digestSha256(`${id}:approver`, 'hex') }

const lander = { slug: `${id}-lander`, digest: digestSha256(`${id}:lander`, 'hex') }

const looker = { slug: `${id}-looker`, digest: digestSha256(`${id}:looker`, 'hex') }

/** A review Loop of its own id, declaring the review role. */
const secondOpinion = { slug: `${id}-second-opinion`, digest: digestSha256(`${id}:second-opinion`, 'hex') }

/** Kitman's Review as built before Loops declared roles: its manifest names none. */
const unroledReview = { slug: 'review', digest: digestSha256(`${id}:review-before-roles`, 'hex') }

/** What a review Run here is: a Loop that is not Kitman's Review, of the review role. */
const reviewRole = { loopId: `${id}-second-opinion`, role: 'review' } as const

const taskId = `${id}-task`

const human = { actorType: 'human' as const, actorId: 'user-1' }

interface ForgeBehaviour {
  loseResponse: boolean
  /** Someone else takes an entry out of the merge queue just before Kitman does. */
  outsideDequeue: boolean
  refuse: boolean
  unavailable: boolean
  lookupStatus: number | undefined
  refuseMerge: boolean
  /** GitLab merges the ChangeRequest, then answers the merge call with this HTTP status. */
  refuseLandedMerge: number | undefined
  /** GitLab answers the merge call with this HTTP status without merging. */
  refuseMergeWith: number | undefined
  /** Reading whether a ChangeRequest merged fails, as when GitLab is briefly down. */
  unreadableMerge: boolean
  repositoryId: string
  /** Another Run opens the same ChangeRequest just before the next open, which GitLab then refuses. */
  racedOpen: boolean
  /** The commit whose checks the forge fails to answer for. */
  unreadRevision: string | undefined
  /** The branch rules read fails, as when the forge does not answer. */
  unreadRules: boolean
  /** What the forge answers a call to run jobs again with. */
  refuseRerun: Error | undefined
  /** What every read and write of a ChangeRequest or branch fails with, as while GitLab or its sign-in is down. */
  down: Error | undefined
}

/** A forge that keeps the comments posted to it, and can lose the answer to a post. */
const forge = () => {
  const posted: {
    readonly id: string
    readonly number: string
    readonly body: string
    readonly marker: string
    readonly threadId?: string
  }[] = []

  /** Line comments, each with its marker. */
  const anchored: {
    readonly id: string
    readonly number: string
    readonly file: string
    readonly line: number
    readonly marker: string
  }[] = []

  /** Summary comments by key, each edited in place. */
  const summaries = new Map<string, { readonly id: string; readonly body: string; readonly edits: number }>()

  const behaviour: ForgeBehaviour = {
    loseResponse: false,
    outsideDequeue: false,
    refuse: false,
    /** GitLab cannot be reached, for writes and lookups alike. */
    unavailable: false,
    /** The HTTP status GitLab answers ChangeRequest lookups with, as behind its proxy while it is down. */
    lookupStatus: undefined,
    refuseMerge: false,
    refuseLandedMerge: undefined,
    refuseMergeWith: undefined,
    unreadableMerge: false,
    repositoryId: forgeRepositoryId,
    racedOpen: false,
    unreadRevision: undefined,
    unreadRules: false,
    refuseRerun: undefined,
    down: undefined
  }

  const unreachable = () => new ForgeProviderError('PROVIDER_UNAVAILABLE', 'GitLab provider is unavailable')

  const comments: ChangeRequestComments = {
    adapterVersion: 'gitlab.v1',
    accountScopeDigest: digestSha256(`${id}:account`, 'hex'),
    post: input =>
      Effect.suspend((): Effect.Effect<{ readonly id: string }, Error> => {
        if (behaviour.unavailable) return Effect.fail(unreachable())

        if (behaviour.refuse)
          return Effect.fail(new ForgeProviderError('GITLAB_HTTP_403', 'GitLab rejected the delivery operation (403)'))
        posted.push({ id: String(posted.length + 1), ...input })

        return behaviour.loseResponse
          ? Effect.fail(new TestFailure({ message: 'The connection closed before GitLab answered' }))
          : Effect.succeed({ id: String(posted.length) })
      }),
    find: input =>
      Effect.suspend(() => {
        if (behaviour.unavailable) return Effect.fail(unreachable())
        const found = posted.find(entry => entry.number === input.number && entry.marker === input.marker)

        return Effect.succeed(found === undefined ? null : { id: found.id })
      }),
    reply: input =>
      Effect.sync(() => {
        posted.push({ id: String(posted.length + 1), ...input })

        return { id: String(posted.length) }
      }),
    findReply: input =>
      Effect.sync(() => {
        const found = posted.find(entry => entry.threadId === input.threadId && entry.marker === input.marker)

        return found === undefined ? null : { id: found.id }
      }),
    upsert: input =>
      Effect.sync(() => {
        const known = summaries.get(`${input.number}:${input.key}`)
        const id = known?.id ?? `summary-${summaries.size + 1}`

        summaries.set(`${input.number}:${input.key}`, {
          id,
          body: input.body,
          edits: known === undefined ? 0 : known.edits + 1
        })

        return { id }
      }),
    findUpserted: input =>
      Effect.sync(() => {
        const known = summaries.get(`${input.number}:${input.key}`)

        return known?.body === input.body ? { id: known.id } : null
      }),
    anchor: input =>
      Effect.sync(() => {
        input.anchors.forEach((anchor, index) => {
          const marker = `${input.marker}:${index}`

          if (!anchored.some(entry => entry.marker === marker))
            anchored.push({ id: `line-${anchored.length + 1}`, number: input.number, ...anchor, marker })
        })

        return { id: anchored.find(entry => entry.marker === `${input.marker}:0`)?.id ?? '' }
      }),
    findAnchored: input =>
      Effect.sync(() => {
        const found = Array.from({ length: input.count }, (_, index) =>
          anchored.find(entry => entry.marker === `${input.marker}:${index}`)
        )

        return found[0] === undefined || found.includes(undefined) ? null : { id: found[0].id }
      })
  }

  const opened: {
    readonly number: string
    readonly url: string
    readonly sourceBranch: string
    readonly targetBranch: string
    title: string
    body: string
    /** None on one a person opened. */
    readonly marker?: string
  }[] = []

  const asOpened = (entry: (typeof opened)[number]) => ({ number: entry.number, url: entry.url })

  const branches = new Map([
    ['main', 'main-1'],
    ['develop', 'develop-1']
  ])

  const merged = new Map<string, string>()

  /** Each commit's parents, the first parent first. */
  const parents = new Map<string, readonly string[]>()

  /** The ChangeRequests the forge lands as one rebased or squashed commit, not a merge commit. */
  const linear = new Set<string>()

  /** The head the forge rebases a ChangeRequest to as it merges it, where a merge may rebase. */
  const rebasedTo = new Map<string, string>()

  const descends = (revision: string, ancestor: string): boolean =>
    revision === ancestor || (parents.get(revision) ?? []).some(parent => descends(parent, ancestor))

  const conflicting = new Set<string>()

  const closed = new Set<string>()
  /** Each ChangeRequest's head on the fake forge, `r7` unless set. */
  const heads = new Map<string, string>()
  const reran: string[] = []

  /** The heads in the forge's merge queue, by number. */
  const enqueued = new Map<string, string>()
  /** Why the merge queue last let each go. */
  const removals = new Map<string, string>()

  /** Each ChangeRequest's head and the forge's jobs on it, and its open review threads, by number. */
  const pipelines = new Map<
    string,
    { head: string; jobs: PipelineJob[]; draft?: boolean; conflicts?: boolean; needsRebase?: boolean; behind?: boolean }
  >()

  /** Whether each branch requires the forge's checks, for one whose rules the forge gives. */
  const requiresChecks = new Map<string, boolean>()

  /** The checks each branch requires by name, and the commits without a sign-off at each head. */
  const requiredChecks = new Map<string, readonly string[]>()
  const unsignedCommits = new Map<string, readonly string[]>()

  /** The forge's checks on a commit, by its SHA. */
  const commitChecks = new Map<string, CommitCheck[]>()

  const reviews = new Map<string, OpenReviewThread[]>()

  /** The open ChangeRequests others opened on the repository. */
  const byAuthor: OpenChangeRequest[] = []

  /** The files each head changes, and the repository's files, by `ref:path`. */
  const changedPaths = new Map<string, readonly string[]>()
  const texts = new Map<string, string>()

  const changeRequests: RunChangeRequests = {
    adapterVersion: 'gitlab.v1',
    accountScopeDigest: digestSha256(`${id}:account`, 'hex'),
    repositoryId: Effect.sync(() => behaviour.repositoryId),
    open: input =>
      Effect.suspend((): Effect.Effect<RunChangeRequest, Error> => {
        const number = String(opened.length + 1)

        const entry = {
          number,
          url: `https://gitlab.com/acme/platform/-/merge_requests/${number}`,
          ...input,
          marker: input.effectMarker
        }

        opened.push(entry)

        if (behaviour.racedOpen) {
          behaviour.racedOpen = false

          return Effect.fail(new ForgeConflictError('GitLab', 'open'))
        }

        return behaviour.loseResponse
          ? Effect.fail(new TestFailure({ message: 'The connection closed before GitLab answered' }))
          : Effect.succeed(asOpened(entry))
      }),
    find: input =>
      Effect.suspend(() => {
        if (behaviour.lookupStatus !== undefined)
          return Effect.fail(
            new ForgeProviderError(
              `GITLAB_HTTP_${behaviour.lookupStatus}`,
              `GitLab rejected the delivery operation (${behaviour.lookupStatus})`
            )
          )

        const found = opened.find(
          entry => entry.sourceBranch === input.sourceBranch && entry.marker === input.effectMarker
        )

        return Effect.succeed(found === undefined ? null : asOpened(found))
      }),
    mergeQueue: ({ number }) =>
      Effect.sync(() => {
        const reason = removals.get(number)

        return {
          available: true,
          queued: enqueued.has(number),
          draft: false,
          ...(reason === undefined ? undefined : { removed: { reason, at: '2026-12-24T10:00:00Z' } })
        }
      }),
    enqueue: ({ number, head }) =>
      Effect.sync(() => {
        enqueued.set(number, head)

        return { status: 'queued' }
      }),
    dequeue: ({ number }) =>
      Effect.suspend(() => {
        const wasQueued = enqueued.delete(number) && !behaviour.outsideDequeue

        return behaviour.loseResponse
          ? Effect.fail(new ForgeProviderError('EXTERNAL_EFFECT_UNKNOWN', 'The answer was lost'))
          : Effect.succeed({ status: wasQueued ? 'dequeued' : 'left' })
      }),
    rerunFailed: input =>
      Effect.suspend(() => {
        if (behaviour.refuseRerun !== undefined) return Effect.fail(behaviour.refuseRerun)
        reran.push(input.number)

        return Effect.succeed({ head: 'head', pipelines: 1 })
      }),
    changedFiles: input => Effect.sync(() => ({ paths: changedPaths.get(input.head) ?? [] })),
    diffStat: () => Effect.undefined,
    filesAt: input =>
      Effect.sync(() => ({
        paths: [...texts.keys()].flatMap(key =>
          key.startsWith(`${input.ref}:`) ? [key.slice(input.ref.length + 1)] : []
        )
      })),
    textAt: input => Effect.sync(() => texts.get(`${input.ref}:${input.path}`)),
    describe: input => Effect.succeed(`Description of !${input.number}`),
    rerunAt: input =>
      Effect.suspend(() => {
        if (behaviour.refuseRerun !== undefined) return Effect.fail(behaviour.refuseRerun)
        reran.push(input.all === true ? `${input.ref} in full` : input.ref)

        return Effect.succeed({ head: 'tagged', pipelines: 1 })
      }),
    close: input =>
      Effect.sync(() => {
        const head = heads.get(input.number) ?? 'r7'

        if (closed.has(input.number)) return { status: 'not_open', head } as const

        if (input.head !== undefined && input.head !== head) return { status: 'moved', head } as const
        closed.add(input.number)

        return { status: 'closed', head } as const
      }),
    rewrite: input =>
      Effect.suspend(() => {
        const found = opened.find(entry => entry.number === input.number)

        if (found === undefined) return Effect.fail(new TestFailure({ message: 'No such merge request' }))
        found.title = input.title
        found.body = input.body

        return Effect.succeed(asOpened(found))
      }),
    branchHead: input => Effect.sync(() => branches.get(input.branch) ?? null),
    deleteBranch: input => Effect.sync(() => branches.delete(input.branch)),
    parents: input => Effect.sync(() => parents.get(input.revision) ?? []),
    contains: input => Effect.sync(() => descends(input.revision, input.ancestor)),
    ensureBranch: input =>
      Effect.suspend(() => {
        const created = !branches.has(input.branch)
        const head = branches.get(input.branch) ?? branches.get(input.from)

        if (head === undefined) return Effect.fail(new TestFailure({ message: `No branch ${input.from}` }))
        branches.set(input.branch, head)

        return Effect.succeed({ revision: head, created })
      }),
    openBetween: input =>
      Effect.sync(() => {
        const found = opened.find(
          entry =>
            entry.sourceBranch === input.sourceBranch &&
            entry.targetBranch === input.targetBranch &&
            !merged.has(entry.number) &&
            !closed.has(entry.number)
        )

        return found === undefined
          ? null
          : { ...asOpened(found), title: found.title, effectMarker: found.marker ?? null }
      }),
    includes: input => Effect.sync(() => branches.get(input.source) === branches.get(input.target)),
    merge: input =>
      Effect.suspend((): Effect.Effect<MergeOutcome, TestFailure | ForgeProviderError> => {
        if (behaviour.refuseMerge)
          return Effect.fail(new TestFailure({ message: 'GITLAB_HTTP_422: GitLab refused it' }))

        if (behaviour.refuseMergeWith !== undefined)
          return Effect.fail(
            new ForgeProviderError(
              `GITLAB_HTTP_${behaviour.refuseMergeWith}`,
              `GitLab rejected the delivery operation (${behaviour.refuseMergeWith})`
            )
          )

        if (behaviour.loseResponse)
          return Effect.fail(new TestFailure({ message: 'The connection closed before GitLab answered' }))
        const request = opened.find(entry => entry.number === input.number)

        if (request === undefined || conflicting.has(input.number))
          return Effect.succeed({ status: 'conflict' as const })
        const already = merged.get(input.number)

        if (already !== undefined) return Effect.succeed({ status: 'merged' as const, revision: already })
        const rebased = input.rebase === true ? rebasedTo.get(input.number) : undefined
        const pipeline = pipelines.get(input.number)

        if (rebased !== undefined && pipeline !== undefined) pipelines.set(input.number, { ...pipeline, head: rebased })
        const now = pipelines.get(input.number)?.head

        if (input.head !== undefined && now !== undefined && now !== input.head && rebased === undefined)
          return Effect.succeed({ status: 'moved' as const, head: now })
        const revision = `${request.targetBranch}-merged-${input.number}`
        const onto = branches.get(request.targetBranch) ?? 'none'
        parents.set(revision, linear.has(input.number) || now === undefined ? [onto] : [onto, now])
        branches.set(request.targetBranch, revision)
        merged.set(input.number, revision)

        if (behaviour.refuseLandedMerge !== undefined)
          return Effect.fail(
            new ForgeProviderError(
              `GITLAB_HTTP_${behaviour.refuseLandedMerge}`,
              `GitLab rejected the delivery operation (${behaviour.refuseLandedMerge})`
            )
          )

        return Effect.succeed({
          status: 'merged' as const,
          revision,
          ...(rebased === undefined ? undefined : { rebasedTo: rebased })
        })
      }),
    findMerge: input =>
      Effect.suspend(() => {
        if (behaviour.unreadableMerge)
          return Effect.fail(new TestFailure({ message: 'GitLab did not answer the ChangeRequest read' }))
        const revision = merged.get(input.number)

        return Effect.succeed(revision === undefined ? null : { revision })
      }),
    pipeline: input =>
      Effect.sync(() => {
        const { behind, ...read } = pipelines.get(input.number) ?? { head: 'none', jobs: [] }

        return input.behind === true && behind !== undefined ? { ...read, behind } : read
      }),
    pipelineAt: input =>
      Effect.sync(() => {
        const head = branches.get(input.branch)

        return head === undefined
          ? null
          : {
              head,
              jobs: (commitChecks.get(head) ?? []).map(({ name, status }) => ({
                name,
                status: status === 'canceled' ? 'failed' : status
              }))
            }
      }),
    checksRequired: input =>
      Effect.suspend(() =>
        behaviour.unreadRules
          ? Effect.fail(new TestFailure({ message: 'GitHub did not answer the branch rules read' }))
          : Effect.succeed(requiresChecks.get(input.branch))
      ),
    requiredChecks: input => Effect.sync(() => requiredChecks.get(input.branch)),
    unsignedCommits: input => Effect.sync(() => unsignedCommits.get(input.head) ?? []),
    checksAt: input =>
      Effect.suspend(() =>
        input.revision === behaviour.unreadRevision
          ? Effect.fail(new TestFailure({ message: 'GitHub did not answer' }))
          : Effect.succeed(commitChecks.get(input.revision) ?? [])
      ),
    reviewThreads: input => Effect.sync(() => reviews.get(input.number) ?? []),
    openBy: input => Effect.sync(() => byAuthor.filter(request => request.author === input.author))
  }

  const released: (RunRelease & {
    readonly title?: string
    readonly notes: string
    readonly marker: string
    readonly prerelease: boolean
  })[] = []

  /** Tags made by hand, with no forge release. */
  const tags = new Map<string, string>()

  const releases: RunReleases = {
    adapterVersion: 'gitlab.v1',
    accountScopeDigest: digestSha256(`${id}:account`, 'hex'),
    publish: input =>
      Effect.suspend(() => {
        const revision = branches.get(input.ref) ?? input.ref

        const release = {
          tag: input.tag,
          revision,
          url: `https://gitlab.com/acme/platform/-/releases/${input.tag}`,
          title: input.title,
          notes: input.notes,
          marker: input.effectMarker,
          prerelease: input.prerelease === true
        }

        released.push(release)

        return behaviour.loseResponse
          ? Effect.fail(new TestFailure({ message: 'The connection closed before GitLab answered' }))
          : Effect.succeed({ tag: release.tag, revision, url: release.url })
      }),
    find: input =>
      Effect.suspend(() => {
        const found = released.find(entry => entry.tag === input.tag)

        if (found === undefined) return Effect.succeed(null)

        if (found.marker !== input.effectMarker)
          return Effect.fail(new TestFailure({ message: `Tag ${input.tag} was released by someone else` }))

        return Effect.succeed({ tag: found.tag, revision: found.revision, url: found.url })
      }),
    tagged: input =>
      Effect.sync(() => {
        const found = released.find(entry => entry.tag === input.tag)

        if (found !== undefined)
          return {
            revision: found.revision,
            url: found.url,
            ...(found.title === undefined ? undefined : { title: found.title }),
            notes: found.notes,
            ...(found.prerelease ? { prerelease: true } : undefined)
          }
        const bare = tags.get(input.tag)

        return bare === undefined ? null : { revision: bare }
      }),
    listTags: () =>
      Effect.sync(() =>
        Object.fromEntries([...tags.entries(), ...released.map(entry => [entry.tag, entry.revision] as const)])
      ),
    releaseCommand: () => Effect.succeed({ status: 'none' as const })
  }

  return {
    posted,
    anchored,
    summaries,
    opened,
    released,
    tags,
    branches,
    merged,
    parents,
    descends,
    linear,
    rebasedTo,
    conflicting,
    closed,
    heads,
    reran,
    enqueued,
    removals,
    pipelines,
    requiresChecks,
    requiredChecks,
    unsignedCommits,
    commitChecks,
    reviews,
    byAuthor,
    changedPaths,
    texts,
    behaviour,
    layer: Layer.succeed(ForgeWrites)({
      comments: () => Effect.succeed(comments),
      changeRequests: () =>
        Effect.suspend(() =>
          behaviour.down === undefined ? Effect.succeed(changeRequests) : Effect.fail(behaviour.down)
        ),
      releases: () => Effect.succeed(releases),
      configuration: () => Effect.die(new Error('Runs make no configuration merge requests'))
    })
  }
}

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())
  const teamId = `${id}-team`
  const hostId = `${id}-host`
  const agentId = `${id}-agent`

  yield* db.insert(organizations).values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
  yield* db
    .insert(teams)
    .values({ id: teamId, organizationId: workspaceId, name: teamId, createdAt: now, updatedAt: now })
  yield* db.insert(users).values({ id: 'user-1', name: 'User', email: 'user-1@example.com' }).onConflictDoNothing()
  yield* db
    .insert(members)
    .values({ id: `${id}-user-1`, organizationId: workspaceId, userId: 'user-1', createdAt: now })
  yield* db.insert(agentHosts).values({ id: hostId, createdAt: now, updatedAt: now })
  yield* db.insert(agents).values({
    id: agentId,
    name: 'runner',
    hostId,
    mode: 'autonomous',
    publicKey: '{}',
    metadata: encodeJsonStringSync({ workspaceId, runnerId }),
    createdAt: now,
    updatedAt: now
  })
  yield* db.insert(runners).values({
    id: runnerId,
    workspaceId,
    agentIdentityId: agentId,
    scopeKind: 'personal',
    ownerUserId: 'user-1',
    teamAccessMode: 'all',
    name: 'Reviewing runner',
    status: 'active',
    capabilitiesJson: {
      harnesses: [],
      configWriters: [],
      sandboxBackends: [],
      deliveryTools: [],
      bun: { available: true },
      secretProviderTypes: [],
      resourceLimits: {}
    },
    lastHeartbeatAt: now,
    createdAt: now,
    updatedAt: now
  })
  yield* db.insert(runnerReplicas).values({
    id: replica,
    workspaceId,
    runnerId,
    name: replica,
    status: 'active',
    healthStatus: 'healthy',
    drainState: 'accepting',
    capacityJson: {},
    lastHeartbeatAt: now,
    createdAt: now,
    updatedAt: now
  })
  yield* db.insert(repoBindings).values({
    id: repoBindingId,
    workspaceId,
    teamId,
    provider: 'gitlab',
    host: 'gitlab.com',
    owner: `acme-${id}`,
    name: 'platform',
    defaultTargetBranch: 'main',
    createdAt: now,
    updatedAt: now
  })
  yield* seedTeam(db, { workspaceId, teamId, key: 'ENG' })
  yield* seedTask(db, { id: taskId, workspaceId, teamId, key: 'ENG', number: 1, title: taskId })
  yield* db.insert(changeRequests).values({
    id: changeRequestId,
    workspaceId,
    teamId,
    repoBindingId,
    provider: 'gitlab',
    host: 'gitlab.com',
    owner: `acme-${id}`,
    repositoryName: 'platform',
    providerRepositoryId: '42',
    url: 'https://gitlab.com/acme/platform/-/merge_requests/123',
    externalId: '123',
    title: 'Fix the cache key',
    sourceBranch: 'fix/cache-key',
    targetBranch: 'main',
    status: 'open',
    lastObservedAt: now,
    createdByActorType: 'human',
    createdByActorId: 'user-1',
    createdAt: now,
    updatedAt: now
  })
  yield* db.insert(changeRequestTasks).values({
    changeRequestId: changeRequestId,
    taskId: taskId,
    workspaceId,
    linkedByActorType: 'human',
    linkedByActorId: 'user-1',
    createdAt: now,
    updatedAt: now
  })

  for (const [loop, capabilities, checkout] of [
    [reviewer, ['agent_work', 'post_comment'], 'read'],
    [silent, ['agent_work'], 'read'],
    [
      builder,
      ['agent_work', 'call', 'change_request', 'write_back', 'read_change_request', 'approve_change_request'],
      'write'
    ],
    [approver, ['agent_work', 'read_change_request', 'approve_change_request'], 'read'],
    [
      planner,
      ['call', 'change_request', 'create_tasks', 'merge_change_request', 'propose', 'read_transcripts'],
      'read'
    ],
    [releaser, ['agent_work', 'ask', 'publish_release'], 'read'],
    [conductor, ['read_change_request', 'verify'], 'none'],
    [tidier, ['agent_work', 'change_request', 'read_change_request'], 'write'],
    [lander, ['create_branch', 'change_request'], 'none'],
    [looker, ['agent_work', 'verify', 'surfaces'], 'read']
  ] as const)
    yield* deployedLoop({
      workspaceId,
      digest: loop.digest,
      loopSlug: loop.slug,
      manifest: { id: loop.slug, capabilities: [...capabilities], checkout },
      bundle: loop.slug
    })

  for (const [loop, role] of [
    [secondOpinion, { role: 'review' }],
    [unroledReview, {}]
  ] as const)
    yield* deployedLoop({
      workspaceId,
      digest: loop.digest,
      loopSlug: loop.slug,
      manifest: { id: loop.slug, capabilities: ['agent_work', 'approve_change_request'], checkout: 'read', ...role },
      bundle: loop.slug
    })
})

const leaseOf = (claimed: ClaimedOrchestration): ProgramLease => ({
  workUnitId: claimed.id,
  leaseOwnerId: claimed.lease.leaseOwnerId,
  runnerReplicaId: claimed.lease.runnerReplicaId,
  leaseId: claimed.lease.leaseId,
  attempt: claimed.lease.attempt,
  fencingToken: claimed.lease.fencingToken,
  capacitySlot: claimed.lease.capacitySlot
})

contract('Host effects through the external-effect ledger against Postgres', () => {
  const host = forge()
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })
  const database = Layer.merge(KitmanDbLive, TasksLive).pipe(Layer.provide(client))
  const programs = Layer.provideMerge(ProgramRunStoreLive, database)

  const events = EventServiceLive.pipe(
    Layer.provide(Layer.mergeAll(ProgramEventsLive.pipe(Layer.provide(database)), database))
  )

  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      Layer.provideMerge(
        HostEffectsLive,
        Layer.mergeAll(
          programs,
          ExternalEffectLedgerLive.pipe(Layer.provide(database)),
          host.layer,
          events,
          Layer.succeed(ReleaseHistories)({
            of: () => Effect.fail(new TestFailure({ message: 'No history is read here' }))
          })
        )
      ),
      events
    )
  )

  const run = <A, E>(
    effect: Effect.Effect<A, E, ProgramRunStore | HostEffects | KitmanDb | EventService | Notifications>
  ) => Effect.promise(() => runtime.runPromise(effect))

  const progressTaskId = `${id}-progress-task`

  beforeAll(() =>
    runtime.runPromise(
      Effect.gen(function* () {
        yield* seed

        yield* seedTask(yield* KitmanDb, {
          id: progressTaskId,
          workspaceId,
          teamId: `${id}-team`,
          key: 'ENG',
          number: 2,
          title: 'Cache the session lookup'
        })
      })
    )
  )

  afterAll(() => runtime.dispose())

  /** Admits a Run of `loop` and claims its orchestration lease as the requester's personal Runner. */
  const orchestrate = (
    loop: typeof reviewer,
    admission: {
      readonly input?: JsonObject
      readonly taskId?: string
      readonly fresh?: boolean
      readonly team?: string
    } = {}
  ) =>
    Effect.gen(function* () {
      const store = yield* ProgramRunStore
      const team = admission.team ?? teamId

      const admitted = yield* store.admit({
        workspaceId,
        teamId: team,
        loop: loop.slug,
        input: admission.input ?? {},
        actor: human,
        requestedByUserId: 'user-1',
        ...(admission.taskId === undefined ? undefined : { taskId: admission.taskId }),
        ...(admission.fresh === undefined ? undefined : { fresh: admission.fresh })
      })

      for (let tries = 0; tries < 20; tries++) {
        const claimed = yield* store.claimOrchestration({
          workspaceId,
          teamIds: [team],
          runnerId,
          runnerReplicaId: replica,
          capacitySlot: 'slot-1',
          idempotencyKey: createId(),
          personalOwnerUserId: 'user-1',
          leaseDurationSeconds: 60
        })

        if (claimed === undefined) break

        if (claimed.runId === admitted.id) return { runId: admitted.id, lease: leaseOf(claimed) }
        yield* store.suspend(leaseOf(claimed))
      }

      return yield* Effect.die(`no orchestration for ${admitted.id}`)
    })

  /** Records the checks a Runner read from the repository's `kitman.config.ts` for a verification of the Run. */
  const profileRead = (
    runId: string,
    profileChecksJson: readonly RepositoryCheck[],
    profileBranch = 'main',
    profileRevision = host.branches.get(profileBranch) ?? 'abcdef1'
  ) =>
    Effect.flatMap(KitmanDb, db =>
      db.insert(runVerifications).values({
        id: createId(),
        workspaceId,
        teamId,
        runId,
        repoBindingId,
        step: `profile:${createId()}`,
        deferredName: `verify/profile:${createId()}`,
        revision: 'profile',
        checksJson: [],
        profileChecksJson: [...profileChecksJson],
        profileBranch,
        profileRevision,
        status: 'completed'
      })
    )

  const post = (lease: ProgramLease, step: string, body: string) =>
    Effect.flatMap(HostEffects, effects =>
      effects.perform(lease, { step, effect: { kind: 'post_comment', changeRequestId, body } })
    )

  const effectsOf = (runId: string) =>
    Effect.flatMap(KitmanDb, db =>
      db.select({ state: externalEffects.state }).from(externalEffects).where(eq(externalEffects.runId, runId))
    )

  it.effect('posts once per Run and Step, however often the program asks', () =>
    Effect.gen(function* () {
      const { runId, lease } = yield* run(orchestrate(reviewer))
      const before = host.posted.length

      yield* run(post(lease, 'post', 'Kitman review: no findings.'))
      yield* run(post(lease, 'post', 'Kitman review: no findings.'))

      expect(host.posted.slice(before)).toMatchObject([{ number: '123', body: 'Kitman review: no findings.' }])
      expect(yield* run(effectsOf(runId))).toEqual([{ state: 'confirmed_applied' }])
    })
  )

  it.effect("links a Run File from a post to the Run's files in the web app", () =>
    Effect.gen(function* () {
      const { runId, lease } = yield* run(orchestrate(reviewer))
      const before = host.posted.length

      yield* run(post(lease, 'post', `See ${linkToRunFile('before', { id: 'file-1' })}.`))

      expect(host.posted.slice(before)).toMatchObject([
        { body: `See [before](http://localhost:3010/runs/${runId}?tab=files&file=file-1).` }
      ])
    })
  )

  it.effect('a post whose confirmation was lost is found by its marker, not made again', () =>
    Effect.gen(function* () {
      const { runId, lease } = yield* run(orchestrate(reviewer))
      const before = host.posted.length

      host.behaviour.loseResponse = true
      const lost = yield* run(Effect.flip(post(lease, 'post', 'Kitman review: 1 finding.')))
      host.behaviour.loseResponse = false

      expect(lost).toMatchObject({ code: 'effect_unconfirmed', recordedUnknown: true })
      expect(yield* run(effectsOf(runId))).toEqual([{ state: 'unknown' }])

      yield* run(post(lease, 'post', 'Kitman review: 1 finding.'))

      expect(host.posted.slice(before)).toHaveLength(1)
      expect(yield* run(effectsOf(runId))).toEqual([{ state: 'confirmed_applied' }])
    })
  )

  it.effect('a post the forge refused is retried once the marker shows it never landed', () =>
    Effect.gen(function* () {
      const { runId, lease } = yield* run(orchestrate(reviewer))
      const before = host.posted.length

      host.behaviour.refuse = true
      yield* run(Effect.flip(post(lease, 'post', 'Kitman review: no findings.')))
      host.behaviour.refuse = false
      yield* run(post(lease, 'post', 'Kitman review: no findings.'))

      expect(host.posted.slice(before)).toHaveLength(1)
      expect(yield* run(effectsOf(runId))).toEqual([{ state: 'confirmed_applied' }])
    })
  )

  it.effect('replies on a review thread once per Run and Step', () =>
    Effect.gen(function* () {
      const { lease } = yield* run(orchestrate(reviewer))
      const before = host.posted.length

      const reply = Effect.flatMap(HostEffects, effects =>
        effects.perform(lease, {
          step: 'reply:thread-1',
          effect: {
            kind: 'post_comment',
            changeRequestId,
            body: 'Changed the key to include the locale.',
            threadId: 'thread-1'
          }
        })
      )

      yield* run(reply)
      yield* run(reply)

      expect(host.posted.slice(before)).toEqual([
        expect.objectContaining({ threadId: 'thread-1', body: 'Changed the key to include the locale.' })
      ])
    })
  )

  it.effect('keeps one summary comment per key, which later Runs edit instead of adding another', () =>
    Effect.gen(function* () {
      const summarise = (lease: ProgramLease, body: string) =>
        run(
          Effect.flatMap(HostEffects, effects =>
            effects.perform(lease, {
              step: 'post',
              effect: { kind: 'post_comment', changeRequestId, body, summary: 'kitman-review' }
            })
          )
        )

      const before = host.posted.length
      const first = yield* run(orchestrate(reviewer))
      const second = yield* run(orchestrate(reviewer))

      yield* summarise(first.lease, 'Review: two findings.')
      yield* summarise(first.lease, 'Review: two findings.')
      yield* summarise(second.lease, 'Review: one finding left.')

      expect(host.posted.length).toBe(before)
      expect([...host.summaries.values()]).toEqual([{ id: 'summary-1', body: 'Review: one finding left.', edits: 1 }])
    })
  )

  it.effect('comments on lines of the head once per Run and Step, each line once', () =>
    Effect.gen(function* () {
      const { runId, lease } = yield* run(orchestrate(reviewer))
      const before = host.anchored.length
      const posted = host.posted.length

      const anchors = [
        { file: 'src/refunds.ts', line: 41, body: 'Refund totals use floating point.' },
        { file: 'src/cart.ts', line: 7, body: 'The cart drops its locale.' }
      ]

      const anchor = Effect.flatMap(HostEffects, effects =>
        effects.perform(lease, {
          step: 'anchors',
          effect: { kind: 'post_comment', changeRequestId, body: '', anchors }
        })
      )

      yield* run(anchor)
      yield* run(anchor)

      expect(host.anchored.slice(before)).toMatchObject([
        { number: '123', file: 'src/refunds.ts', line: 41 },
        { number: '123', file: 'src/cart.ts', line: 7 }
      ])
      expect(host.posted).toHaveLength(posted)
      expect(yield* run(effectsOf(runId))).toEqual([{ state: 'confirmed_applied' }])
    })
  )

  it.effect('refuses a Run its Loop did not grant post_comment, and a ChangeRequest outside its Team', () =>
    Effect.gen(function* () {
      const silentRun = yield* run(orchestrate(silent))
      const reviewRun = yield* run(orchestrate(reviewer))

      const code = (effect: Effect.Effect<void, Error, HostEffects>) =>
        run(Effect.flip(effect)).pipe(Effect.map(error => (error instanceof ApplicationError ? error.code : error)))

      expect(yield* code(post(silentRun.lease, 'post', 'hi'))).toBe('capability_denied')
      expect(
        yield* code(
          Effect.flatMap(HostEffects, effects =>
            effects.perform(reviewRun.lease, {
              step: 'post',
              effect: { kind: 'post_comment', changeRequestId: 'elsewhere', body: 'hi' }
            })
          )
        )
      ).toBe('step_refused')
    })
  )

  const openChangeRequest = (lease: ProgramLease, step: string, body: string) =>
    Effect.flatMap(HostEffects, effects =>
      effects.perform(lease, { step, effect: { kind: 'change_request', title: 'Cache sessions per locale', body } })
    )

  // Counting down from below the Tasks plan tickets make, which take the number after the highest.
  let taskNumber = 999

  /** A Task of its own, so one test's open ChangeRequest is no other test's to continue. */
  const newTask = () =>
    run(
      Effect.gen(function* () {
        const number = taskNumber--
        const created = `${id}-task-${number}`

        yield* seedTask(yield* KitmanDb, { id: created, workspaceId, teamId, key: 'ENG', number, title: created })

        return created
      })
    )

  const build = (task?: string, fresh?: boolean) =>
    Effect.flatMap(task === undefined ? newTask() : Effect.succeed(task), buildTask =>
      run(
        orchestrate(builder, {
          input: { branch: 'develop' },
          taskId: buildTask,
          ...(fresh === undefined ? undefined : { fresh })
        })
      )
    )

  const linkedTasks = (changeRequest: string) =>
    run(
      Effect.flatMap(KitmanDb, db =>
        db
          .select({ taskId: changeRequestTasks.taskId })
          .from(changeRequestTasks)
          .where(eq(changeRequestTasks.changeRequestId, changeRequest))
      )
    ).pipe(Effect.map(rows => rows.map(row => row.taskId)))

  const runRow = (runId: string) =>
    run(Effect.flatMap(KitmanDb, db => db.select().from(runs).where(eq(runs.id, runId)))).pipe(
      Effect.map(([row]) => row)
    )

  const fail = (lease: ProgramLease) =>
    run(
      Effect.flatMap(ProgramRunStore, store =>
        store.finish(lease, { status: 'failed', failureSummary: 'Round 3 failed' })
      )
    )

  it.effect("a second Build on a Task continues the first one's branch, and updates its ChangeRequest", () =>
    Effect.gen(function* () {
      const task = yield* newTask()
      const first = yield* build(task)
      const before = host.opened.length

      const opened = yield* run(openChangeRequest(first.lease, 'change-request', 'Round 1'))

      yield* fail(first.lease)

      const second = yield* build(task)
      const row = yield* runRow(second.runId)
      const firstRow = yield* runRow(first.runId)

      expect(row?.branch).toBe(firstRow?.branch)
      expect(row?.headRevision).toBe(`origin/${firstRow?.branch ?? ''}`)
      expect(row?.inputJson).toMatchObject({ branch: 'develop' })
      expect(row?.inputJson).not.toHaveProperty('continuing')
      expect(row?.contextJson).toMatchObject({
        continuing: {
          changeRequestId: opened?.id,
          branch: firstRow?.branch,
          lastRunId: first.runId,
          lastRunStatus: 'failed',
          lastRunSummary: 'Round 3 failed'
        }
      })

      const updated = yield* run(openChangeRequest(second.lease, 'change-request', 'Round 2'))

      expect(host.opened.slice(before)).toMatchObject([{ body: 'Round 2' }])
      expect(updated).toMatchObject({ id: opened?.id, number: opened?.number })
    })
  )

  const recorded = (number: string) =>
    run(
      Effect.flatMap(KitmanDb, db =>
        db
          .select()
          .from(changeRequests)
          .where(and(eq(changeRequests.workspaceId, workspaceId), eq(changeRequests.externalId, number)))
      )
    )

  it.effect("records a Run's ChangeRequest under the id the forge gives the repository, in the Run's Team", () =>
    Effect.gen(function* () {
      const first = yield* build()
      const opened = yield* run(openChangeRequest(first.lease, 'change-request', 'Round 1'))

      const rows = yield* recorded(opened?.number ?? '')

      expect(rows).toMatchObject([
        { id: opened?.id, providerRepositoryId: forgeRepositoryId, teamId, createdByActorId: `run:${first.runId}` }
      ])
      expect(rows[0]?.mergedAfter).toEqual(rows[0]?.createdAt)
    })
  )

  it.effect('a Run that opens a ChangeRequest a webhook recorded first owns that one row', () =>
    Effect.gen(function* () {
      const first = yield* build()
      const number = String(host.opened.length + 1)
      const hookId = `${id}-hook-${number}`
      const now = toDate(wallClockMillis())

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.insert(changeRequests).values({
            id: hookId,
            workspaceId,
            teamId,
            repoBindingId,
            provider: 'gitlab',
            host: 'gitlab.com',
            owner: `acme-${id}`,
            repositoryName: 'platform',
            providerRepositoryId: forgeRepositoryId,
            url: `https://gitlab.com/${number}`,
            externalId: number,
            title: 'Seen by the webhook',
            sourceBranch: 'source',
            targetBranch: 'main',
            status: 'merged',
            lastObservedAt: now,
            createdByActorType: 'human',
            createdByActorId: 'provider:gitlab',
            createdAt: now,
            updatedAt: now
          })
        )
      )

      const opened = yield* run(openChangeRequest(first.lease, 'change-request', 'Round 1'))

      expect(opened?.id).toBe(hookId)
      expect(yield* recorded(number)).toMatchObject([
        { id: hookId, status: 'merged', createdByActorType: 'agent', createdByActorId: `run:${first.runId}` }
      ])
    })
  )

  it.effect("a Run of another Loop on the Task opens its own ChangeRequest, not the Build's", () =>
    Effect.gen(function* () {
      const task = yield* newTask()
      const first = yield* build(task)

      yield* run(openChangeRequest(first.lease, 'change-request', 'Round 1'))
      yield* fail(first.lease)

      const tidy = yield* run(orchestrate(tidier, { input: { revision: 'abc1234' }, taskId: task }))
      const row = yield* runRow(tidy.runId)

      expect(row?.branch).not.toBe((yield* runRow(first.runId))?.branch)
      expect(row?.continuesRunId).toBeNull()
      expect(row?.headRevision).toBe('abc1234')
      expect(row?.contextJson).not.toHaveProperty('continuing')

      yield* fail(tidy.lease)
    })
  )

  it.effect(
    "a backport of a Task's change to another branch starts its own, and one to the same branch continues",
    () =>
      Effect.gen(function* () {
        const task = yield* newTask()

        const backport = (branch: string) =>
          run(orchestrate(builder, { input: { mergedChangeRequestId: changeRequestId, branch }, taskId: task }))

        const first = yield* backport('release/0.9')
        const opened = yield* run(openChangeRequest(first.lease, 'change-request', 'Backport to release/0.9'))

        expect(host.opened.at(-1)).toMatchObject({ targetBranch: 'release/0.9' })
        yield* fail(first.lease)

        const other = yield* backport('release/1.x')
        const otherRow = yield* runRow(other.runId)

        expect(otherRow?.branch).not.toBe((yield* runRow(first.runId))?.branch)
        expect(otherRow?.baseBranch).toBe('release/1.x')
        expect(otherRow?.continuesRunId).toBeNull()
        expect(otherRow?.contextJson).not.toHaveProperty('continuing')
        yield* fail(other.lease)

        const again = yield* backport(' release/0.9 ')

        expect((yield* runRow(again.runId))?.contextJson).toMatchObject({
          continuing: { changeRequestId: opened?.id, lastRunId: first.runId }
        })
        yield* fail(again.lease)

        // Another merged change of the Task backported onto the same branch opens its own.
        const another = yield* run(
          orchestrate(builder, {
            input: { mergedChangeRequestId: `${changeRequestId}-another`, branch: 'release/0.9' },
            taskId: task
          })
        )

        expect((yield* runRow(another.runId))?.contextJson).not.toHaveProperty('continuing')
        yield* fail(another.lease)

        // The Task moved here from another Team, whose ChangeRequest is not this Team's to continue.
        yield* run(
          Effect.flatMap(KitmanDb, db =>
            Effect.gen(function* () {
              const now = toDate(wallClockMillis())
              const before = `${id}-backport-before`

              yield* db
                .insert(teams)
                .values({ id: before, organizationId: workspaceId, name: before, createdAt: now, updatedAt: now })
              yield* db
                .update(changeRequests)
                .set({ teamId: before })
                .where(eq(changeRequests.id, opened?.id ?? ''))
            })
          )
        )

        const moved = yield* backport('release/0.9')

        expect((yield* runRow(moved.runId))?.contextJson).not.toHaveProperty('continuing')
        yield* fail(moved.lease)
      })
  )

  it.effect("works on a named ChangeRequest's branch, one writer at a time apart from the Run waiting on it", () =>
    Effect.gen(function* () {
      // An offer passes on its own branch; the Run still starts from and merges into the ChangeRequest's target.
      const first = yield* run(orchestrate(builder, { input: { changeRequestId, branch: 'fix/cache-key' } }))
      const row = yield* runRow(first.runId)

      expect(row?.branch).toBe('fix/cache-key')
      expect(row?.baseBranch).toBe('main')
      expect(row?.headRevision).toBe('origin/fix/cache-key')
      expect(row?.continuesRunId).toBeNull()
      expect(row?.contextJson).toMatchObject({
        continuing: { changeRequestId, number: '123', branch: 'fix/cache-key', targetBranch: 'main' }
      })

      const refused = yield* run(Effect.flip(orchestrate(builder, { input: { changeRequestId } })))

      expect(refused).toMatchObject({ code: 'task_branch_busy' })

      const child = yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.admitChild(first.lease, {
            step: 'land',
            loop: builder.slug,
            input: { changeRequestId },
            deferredName: 'call/land'
          })
        )
      )

      expect((yield* runRow(child.runId))?.branch).toBe('fix/cache-key')

      const missing = yield* run(Effect.flip(orchestrate(builder, { input: { changeRequestId: 'nowhere' } })))

      expect(missing).toMatchObject({ code: 'change_request_not_found' })

      yield* fail(first.lease)
    })
  )

  it.effect('records the ChangeRequest a Run without a Task opens, so a later Run can work on it by its id', () =>
    Effect.gen(function* () {
      const taskless = yield* run(orchestrate(tidier, { input: { revision: 'abc1234' } }))
      const opened = yield* run(openChangeRequest(taskless.lease, 'change-request', 'Batch of updates'))

      const [recorded] = yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .select()
            .from(changeRequests)
            .where(eq(changeRequests.id, opened?.id ?? ''))
        )
      )

      expect(recorded).toBeDefined()
      expect(yield* linkedTasks(opened?.id ?? '')).toEqual([])

      yield* fail(taskless.lease)

      const conducted = yield* run(orchestrate(builder, { input: { changeRequestId: opened?.id ?? '' } }))

      expect((yield* runRow(conducted.runId))?.contextJson).toMatchObject({
        continuing: { changeRequestId: opened?.id }
      })

      yield* fail(conducted.lease)
    })
  )

  it.effect(
    "links a taskless Run's ChangeRequest to the Tasks of the merged change it applied, not of one it reverted",
    () =>
      Effect.gen(function* () {
        const applied = yield* newTask()
        const alsoApplied = yield* newTask()
        const reverted = yield* newTask()
        const backport = yield* run(orchestrate(tidier, { input: { revision: 'abc1234' } }))
        const now = toDate(wallClockMillis())

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            Effect.gen(function* () {
              for (const [name, tasksOf] of [
                ['applied', [applied, alsoApplied]],
                ['reverted', [reverted]]
              ] as const) {
                const merged = `${id}-backported-${name}`

                yield* db.insert(changeRequests).values({
                  id: merged,
                  workspaceId,
                  teamId,
                  repoBindingId,
                  provider: 'gitlab',
                  host: 'gitlab.com',
                  owner: `acme-${id}`,
                  repositoryName: 'platform',
                  providerRepositoryId: '42',
                  url: `https://gitlab.com/acme/platform/-/merge_requests/${merged}`,
                  externalId: merged,
                  title: merged,
                  sourceBranch: `fix/${name}`,
                  targetBranch: 'main',
                  status: 'merged',
                  mergeRevision: name === 'applied' ? 'a'.repeat(40) : 'b'.repeat(40),
                  lastObservedAt: now,
                  createdByActorType: 'human',
                  createdByActorId: 'user-1',
                  createdAt: now,
                  updatedAt: now
                })

                for (const task of tasksOf)
                  yield* ChangeRequestTasks.linkBySignal(db, {
                    changeRequestId: merged,
                    teamId,
                    taskId: task,
                    workspaceId,
                    actor: { type: 'human', id: 'user-1' }
                  })

                yield* db.insert(stepAttempts).values({
                  id: createId(),
                  workspaceId,
                  teamId,
                  runId: backport.runId,
                  stepKey: name,
                  sequence: 0,
                  required: true,
                  attempt: 1,
                  status: 'completed',
                  inputManifestJson: { manifestVersion: 1, assembledAt: now.toISOString(), entries: [] },
                  executionJson: { agent: { id: 'implementer' }, metadata: {} },
                  deferredName: `apply/${name}`,
                  checkout: 'write',
                  launchJson: {
                    role: 'implementer',
                    agentId: 'implementer',
                    prompt: 'Apply it',
                    outputSchema: { type: 'object' },
                    applyChange:
                      name === 'applied' ? { revision: 'a'.repeat(40) } : { revision: 'b'.repeat(40), revert: true }
                  },
                  completedAt: now,
                  createdAt: now,
                  updatedAt: now
                })
              }
            })
          )
        )

        const opened = yield* run(openChangeRequest(backport.lease, 'change-request', 'Backport'))

        expect((yield* linkedTasks(opened?.id ?? '')).toSorted()).toEqual([applied, alsoApplied].toSorted())

        yield* fail(backport.lease)
      })
  )

  it.effect(
    "records a Run's ChangeRequest in the Run's Team, not its RepoBinding's, and Conductor reaches its wait",
    () =>
      Effect.gen(function* () {
        const borrowing = `${id}-borrowing`
        const task = `${id}-borrowing-task`

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            Effect.gen(function* () {
              yield* seedTeam(db, { workspaceId, teamId: borrowing, key: 'BOR' })
              yield* seedTask(db, { id: task, workspaceId, teamId: borrowing, key: 'BOR', number: 1, title: task })
              yield* db
                .insert(teamDeliverySettings)
                .values({ teamId: borrowing, workspaceId, defaultRepoBindingId: repoBindingId })
            })
          )
        )

        const builds = yield* run(orchestrate(builder, { input: { branch: 'develop' }, taskId: task, team: borrowing }))

        expect(yield* runRow(builds.runId)).toMatchObject({ teamId: borrowing, repoBindingId })

        const opened = yield* run(openChangeRequest(builds.lease, 'change-request', 'Evidence'))
        const openedId = opened?.id ?? ''

        const [recorded] = yield* run(
          Effect.flatMap(KitmanDb, db => db.select().from(changeRequests).where(eq(changeRequests.id, openedId)))
        )

        expect(recorded?.teamId).toBe(borrowing)
        expect(yield* linkedTasks(openedId)).toEqual([task])

        const target = yield* run(
          Effect.flatMap(ProgramRunStore, store => store.repositoryTarget(builds.lease, 'read_change_request'))
        )

        expect(target.teamId).toBe(borrowing)

        const conducts = yield* run(orchestrate(conductor, { input: { changeRequestId: openedId }, team: borrowing }))

        const read = yield* run(
          Effect.flatMap(HostEffects, effects => effects.pipelineStatus(conducts.lease, { changeRequestId: openedId }))
        )

        expect(read.status).toBe('none')

        const now = wallClockMillis()

        yield* run(
          Effect.flatMap(ProgramRunStore, store =>
            store.awaitEvent(conducts.lease, {
              step: 'wait:1',
              deferredName: 'wait_for/wait:1',
              event: 'change_request.pipeline',
              filter: { changeRequestId: openedId },
              startedAt: toDate(now),
              timeoutAt: toDate(now + 60_000)
            })
          )
        )

        expect(yield* run(Effect.flatMap(ProgramRunStore, store => store.waiting(conducts.runId)))).toContainEqual(
          expect.objectContaining({ kind: 'event', name: 'wait:1', event: 'change_request.pipeline' })
        )
      })
  )

  it.effect("takes a Run's Team from its RepoBinding when the Run has none", () =>
    Effect.gen(function* () {
      const { lease, runId } = yield* run(orchestrate(tidier, { input: { revision: 'abc1234' } }))

      yield* run(Effect.flatMap(KitmanDb, db => db.update(runs).set({ teamId: null }).where(eq(runs.id, runId))))

      const target = yield* run(
        Effect.flatMap(ProgramRunStore, store => store.repositoryTarget(lease, 'read_change_request'))
      )

      expect(target.teamId).toBe(teamId)

      const integration = yield* run(
        Effect.flatMap(ProgramRunStore, store => store.changeRequestTarget(lease, target.repository.repoBindingId))
      )

      expect(integration.teamId).toBe(teamId)

      yield* fail(lease)
    })
  )

  it.effect("lists the open ChangeRequests earlier Runs of the same Loop opened, and no other Loop's", () =>
    Effect.gen(function* () {
      const first = yield* run(orchestrate(tidier, { input: { revision: 'abc1234' } }))
      const opened = yield* run(openChangeRequest(first.lease, 'change-request', 'Batch'))

      yield* fail(first.lease)

      const own = (lease: ProgramLease) =>
        run(Effect.flatMap(HostEffects, effects => effects.ownChangeRequests(lease))).pipe(
          Effect.map(listed => listed.changeRequests.map(request => request.id))
        )

      const again = yield* run(orchestrate(tidier, { input: { revision: 'abc1234' } }))

      expect(yield* own(again.lease)).toContain(opened?.id)
      // Each comes with its description as the forge has it now.
      expect(
        (yield* run(
          Effect.flatMap(HostEffects, effects => effects.ownChangeRequests(again.lease))
        )).changeRequests.find(request => request.id === opened?.id)?.body
      ).toMatch(/^Description of !/u)

      yield* fail(again.lease)

      const other = yield* build()

      expect(yield* own(other.lease)).not.toContain(opened?.id)

      yield* fail(other.lease)
    })
  )

  it.effect('links every Task a signal names, and a Task unlinked stays unlinked until a person links it again', () =>
    Effect.gen(function* () {
      const task = yield* newTask()
      const other = yield* newTask()
      const first = yield* build(task)
      const opened = yield* run(openChangeRequest(first.lease, 'change-request', 'Two Tasks'))
      const changeRequest = opened?.id ?? ''

      const link = {
        changeRequestId: changeRequest,
        teamId: `${id}-team`,
        taskId: other,
        workspaceId,
        actor: { type: 'human' as const, id: 'user-1' }
      }

      const inDb = <A, E>(effect: (db: KitmanDbValue) => Effect.Effect<A, E, Notifications>) =>
        run(Effect.flatMap(KitmanDb, effect))

      expect(yield* inDb(db => ChangeRequestTasks.linkBySignal(db, link))).toBe(true)
      expect(yield* inDb(db => ChangeRequestTasks.tasksOf(db, changeRequest))).toEqual([task, other])

      expect(yield* inDb(db => ChangeRequestTasks.unlink(db, changeRequest, other))).toBe(true)
      expect(yield* inDb(db => ChangeRequestTasks.linkBySignal(db, link))).toBe(false)
      expect(yield* inDb(db => ChangeRequestTasks.tasksOf(db, changeRequest))).toEqual([task])

      expect(yield* inDb(db => ChangeRequestTasks.linkByHand(db, link))).toBe(true)
      expect(yield* inDb(db => ChangeRequestTasks.tasksOf(db, changeRequest))).toEqual([task, other])

      yield* fail(first.lease)
    })
  )

  it.effect('admits one of two Runs started at once on the same ChangeRequest, refusing the other as busy', () =>
    Effect.gen(function* () {
      const raced = createId()
      const now = toDate(wallClockMillis())

      const [named] = yield* run(
        Effect.flatMap(KitmanDb, db => db.select().from(changeRequests).where(eq(changeRequests.id, changeRequestId)))
      )

      if (named === undefined) return yield* Effect.die('the named ChangeRequest was not seeded')

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.insert(changeRequests).values({
            ...named,
            id: raced,
            externalId: '124',
            url: 'https://gitlab.com/acme/platform/-/merge_requests/124',
            sourceBranch: 'fix/raced',
            createdAt: now,
            updatedAt: now
          })
        )
      )

      const admit = Effect.flatMap(ProgramRunStore, store =>
        store.admit({
          workspaceId,
          teamId,
          loop: builder.slug,
          input: { changeRequestId: raced },
          actor: human,
          requestedByUserId: 'user-1'
        })
      )

      const started = yield* Effect.all([run(Effect.exit(admit)), run(Effect.exit(admit))], {
        concurrency: 'unbounded'
      })

      expect(started.filter(Exit.isSuccess)).toHaveLength(1)
      expect(started.filter(Exit.isFailure).map(failed => Cause.squash(failed.cause))).toMatchObject([
        { code: 'task_branch_busy' }
      ])
    })
  )

  it.effect('refuses a second Build on a Task while the first still works its branch', () =>
    Effect.gen(function* () {
      const task = yield* newTask()
      const first = yield* build(task)

      yield* run(openChangeRequest(first.lease, 'change-request', 'Round 1'))

      const refused = yield* run(Effect.flip(orchestrate(builder, { input: { branch: 'develop' }, taskId: task })))

      expect(refused).toMatchObject({ code: 'task_branch_busy' })
    })
  )

  it.effect('a fresh start opens its own ChangeRequest, and closes the one it replaces with a note', () =>
    Effect.gen(function* () {
      const task = yield* newTask()
      const first = yield* build(task)
      const old = yield* run(openChangeRequest(first.lease, 'change-request', 'Round 1'))

      yield* fail(first.lease)

      const fresh = yield* build(task, true)

      expect((yield* runRow(fresh.runId))?.branch).not.toBe((yield* runRow(first.runId))?.branch)

      const replacement = yield* run(openChangeRequest(fresh.lease, 'change-request', 'From scratch'))

      expect(replacement?.number).not.toBe(old?.number)
      expect(host.closed.has(old?.number ?? '')).toBe(true)
      expect(host.posted.filter(comment => comment.number === old?.number)).toMatchObject([
        { body: expect.stringContaining(replacement?.url ?? '') }
      ])

      yield* run(openChangeRequest(fresh.lease, 'change-request:2', 'From scratch, again'))

      expect(host.posted.filter(comment => comment.number === old?.number)).toHaveLength(1)
    })
  )

  it.effect('opens the Run’s ChangeRequest from its branch to its base once, and a later Step updates it', () =>
    Effect.gen(function* () {
      const task = yield* newTask()
      const { lease } = yield* build(task)
      const before = host.opened.length

      const first = yield* run(openChangeRequest(lease, 'change-request', 'Evidence for r1'))

      expect(yield* run(openChangeRequest(lease, 'change-request', 'Evidence for r1'))).toEqual(first)
      yield* run(openChangeRequest(lease, 'change-request:2', 'Evidence for r2'))

      const mine = host.opened.slice(before)

      expect(mine).toMatchObject([
        {
          sourceBranch: expect.stringMatching(/^feature\/ENG-\d+$/),
          targetBranch: 'develop',
          body: 'Evidence for r2'
        }
      ])
      expect(first).toMatchObject({ number: mine[0]?.number, url: mine[0]?.url })

      const [recorded] = yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .select()
            .from(changeRequests)
            .where(eq(changeRequests.id, first?.id ?? ''))
        )
      )

      expect(yield* linkedTasks(first?.id ?? '')).toEqual([task])
      expect(recorded).toMatchObject({
        sourceBranch: expect.stringMatching(/^feature\/ENG-\d+$/),
        targetBranch: 'develop',
        status: 'open'
      })
    })
  )

  /** A Build on `task` given `branch` once an earlier Build of it, admitted with `earlier`, failed on its own branch. */
  const retryOnBranchOf = (
    task: string,
    earlier: JsonObject,
    legacy?: { readonly baseBranch: string; readonly branch: string }
  ) =>
    Effect.gen(function* () {
      const first = yield* run(orchestrate(builder, { input: earlier, taskId: task }))

      if (legacy !== undefined)
        yield* run(Effect.flatMap(KitmanDb, db => db.update(runs).set(legacy).where(eq(runs.id, first.runId))))

      yield* fail(first.lease)

      const firstRow = yield* runRow(first.runId)

      if (firstRow?.branch === null || firstRow?.branch === undefined) return yield* Effect.die('no branch')

      const retry = yield* run(
        orchestrate(builder, {
          input: { branch: firstRow.branch },
          taskId: task
        })
      )

      return {
        given: firstRow.branch,
        retry,
        retryRow: yield* runRow(retry.runId)
      }
    })

  const openedTarget = (lease: ProgramLease) =>
    Effect.gen(function* () {
      const before = host.opened.length
      const opened = yield* run(openChangeRequest(lease, 'change-request', 'Continues the earlier Run'))

      const [recorded] = yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .select({ targetBranch: changeRequests.targetBranch })
            .from(changeRequests)
            .where(eq(changeRequests.id, opened?.id ?? ''))
        )
      )

      return {
        opened: host.opened.slice(before).map(request => request.targetBranch),
        recorded: recorded?.targetBranch
      }
    })

  it.effect("opens a Build given an earlier Run's branch, named by the Team's template, into the default branch", () =>
    Effect.gen(function* () {
      const { given, retry, retryRow } = yield* retryOnBranchOf(yield* newTask(), {})

      expect(retryRow).toMatchObject({
        headRevision: `origin/${given}`,
        baseBranch: null
      })
      expect(retryRow?.inputJson).not.toHaveProperty('branch')
      expect(yield* openedTarget(retry.lease)).toEqual({
        opened: ['main'],
        recorded: 'main'
      })
    })
  )

  it.effect("opens a retry into the branch the earlier Run merged into, when that was a base and not a Run's", () =>
    Effect.gen(function* () {
      const { retry, retryRow } = yield* retryOnBranchOf(yield* newTask(), {
        branch: 'develop'
      })

      expect(retryRow).toMatchObject({
        baseBranch: 'develop',
        inputJson: { branch: 'develop' }
      })
      expect(yield* openedTarget(retry.lease)).toEqual({
        opened: ['develop'],
        recorded: 'develop'
      })
    })
  )

  it.effect("opens a retry into the default branch when the earlier Run merged into yet another Run's branch", () =>
    Effect.gen(function* () {
      const task = yield* newTask()
      const { given: older } = yield* retryOnBranchOf(task, {})

      // Admitted before a given Run's branch was only a start: it took that branch as its base.
      const { retry } = yield* retryOnBranchOf(task, {}, { baseBranch: older, branch: `${older}-legacy` })

      expect(yield* openedTarget(retry.lease)).toEqual({
        opened: ['main'],
        recorded: 'main'
      })
    })
  )

  it.effect("opens a Build given a branch no Run works, as Plan's integration branch, into that branch", () =>
    Effect.gen(function* () {
      const integration = `kitman/ENG-${createId()}/integration`

      const { lease, runId } = yield* run(
        orchestrate(builder, {
          input: { branch: integration },
          taskId: yield* newTask()
        })
      )

      expect(yield* runRow(runId)).toMatchObject({
        baseBranch: integration,
        inputJson: { branch: integration }
      })
      expect(yield* openedTarget(lease)).toEqual({
        opened: [integration],
        recorded: integration
      })
    })
  )

  it.effect('a ChangeRequest opened before a crash is updated on the retry, not opened twice', () =>
    Effect.gen(function* () {
      const { runId, lease } = yield* build()
      const before = host.opened.length

      host.behaviour.loseResponse = true
      yield* run(Effect.flip(openChangeRequest(lease, 'change-request', 'Evidence before the crash')))
      host.behaviour.loseResponse = false

      expect(yield* run(effectsOf(runId))).toEqual([{ state: 'unknown' }])

      const retried = yield* run(openChangeRequest(lease, 'change-request', 'Evidence before the crash'))

      expect(host.opened.slice(before)).toMatchObject([{ body: 'Evidence before the crash' }])
      expect(retried?.url).toBe(host.opened[before]?.url)
      expect(yield* run(effectsOf(runId))).toEqual([{ state: 'confirmed_applied' }])
    })
  )

  it.effect('a ChangeRequest retried after the forge starts reporting another repository id still replays', () =>
    Effect.gen(function* () {
      const { lease } = yield* build()

      host.behaviour.loseResponse = true
      yield* run(Effect.flip(openChangeRequest(lease, 'change-request', 'Evidence before the deploy')))
      host.behaviour.loseResponse = false
      host.behaviour.repositoryId = `${forgeRepositoryId}-moved`

      const retried = yield* run(openChangeRequest(lease, 'change-request', 'Evidence before the deploy'))

      host.behaviour.repositoryId = forgeRepositoryId

      expect(yield* recorded(retried?.number ?? '')).toMatchObject([
        { providerRepositoryId: `${forgeRepositoryId}-moved` }
      ])
    })
  )

  const writeBackStep = (
    lease: ProgramLease,
    step: string,
    milestone: 'started' | 'failed' | 'blocked',
    changeRequestUrl?: string
  ) =>
    Effect.flatMap(HostEffects, effects =>
      effects.perform(lease, {
        step,
        effect: {
          kind: 'write_back',
          milestone,
          ...(changeRequestUrl === undefined ? undefined : { changeRequestUrl })
        }
      })
    )

  const buildProgressTask = () => run(orchestrate(builder, { input: { branch: 'develop' }, taskId: progressTaskId }))

  it.effect(
    "moves the Run's Task as the write-back reports the Run starting and failing, writing nothing outside Kitman",
    () =>
      Effect.gen(function* () {
        const { runId, lease } = yield* buildProgressTask()
        const before = { posted: host.posted.length, opened: host.opened.length }

        yield* run(writeBackStep(lease, 'write-back:started', 'started'))
        yield* run(writeBackStep(lease, 'write-back:failed', 'failed'))

        const progress = yield* run(
          Effect.flatMap(KitmanDb, db =>
            Effect.all({
              applied: db
                .select({ milestone: appliedTaskMilestones.milestone })
                .from(appliedTaskMilestones)
                .where(
                  and(eq(appliedTaskMilestones.taskId, progressTaskId), eq(appliedTaskMilestones.sourceId, runId))
                ),
              task: db.select({ stateId: tasks.stateId }).from(tasks).where(eq(tasks.id, progressTaskId))
            })
          )
        )

        expect(progress.applied.map(row => row.milestone).toSorted()).toEqual(['failed', 'started'])
        expect(progress.task).toEqual([{ stateId: seededStateId(`${id}-team`, 'In Progress') }])
        expect({ posted: host.posted.length, opened: host.opened.length }).toEqual(before)
        expect(yield* run(effectsOf(runId))).toEqual([])
      })
  )

  it.effect("moves the Run's Task to the state its Team maps blocked to as the write-back reports it blocked", () =>
    Effect.gen(function* () {
      const { lease } = yield* buildProgressTask()

      yield* run(writeBackStep(lease, 'write-back:started', 'started'))
      yield* run(writeBackStep(lease, 'write-back:blocked', 'blocked'))

      const task = yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.select({ stateId: tasks.stateId }).from(tasks).where(eq(tasks.id, progressTaskId))
        )
      )

      expect(task).toEqual([{ stateId: seededStateId(`${id}-team`, 'Blocked') }])
    })
  )

  const plan = () => run(orchestrate(planner, { input: { branch: 'develop' }, taskId }))

  it.effect("puts a plan's Tasks in the Project it was started from", () =>
    Effect.gen(function* () {
      const { lease } = yield* plan()
      const projectId = `${id}-project`

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.insert(projects).values({ id: projectId, workspaceId, name: 'SSO', status: 'active' })
        )
      )

      const made = yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.createPlanTasks(
            lease,
            [{ key: 'api', title: 'Add the SSO API', body: '', acceptanceCriteria: [], blockedBy: [] }],
            projectId
          )
        )
      )

      const rows = yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .select({ projectId: tasks.missionId })
            .from(tasks)
            .where(eq(tasks.id, made[0]?.taskId ?? ''))
        )
      )

      expect(rows).toEqual([{ projectId }])

      // Left out, the Project is the one the Run's Task is in.
      yield* run(
        Effect.flatMap(KitmanDb, db => db.update(tasks).set({ missionId: projectId }).where(eq(tasks.id, taskId)))
      )

      const defaulted = yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.createPlanTasks(lease, [
            { key: 'web', title: 'Add the SSO page', body: '', acceptanceCriteria: [], blockedBy: [] }
          ])
        )
      )

      const web = defaulted.find(entry => entry.key === 'web')?.taskId ?? ''

      expect(
        yield* run(
          Effect.flatMap(KitmanDb, db => db.select({ projectId: tasks.missionId }).from(tasks).where(eq(tasks.id, web)))
        )
      ).toEqual([{ projectId }])
    })
  )

  it.effect("gives a plan's Tasks the plan Task's priority unless a ticket names its own", () =>
    Effect.gen(function* () {
      const { lease } = yield* plan()

      yield* run(Effect.flatMap(KitmanDb, db => db.update(tasks).set({ priority: 1 }).where(eq(tasks.id, taskId))))

      const made = yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.createPlanTasks(lease, [
            { key: 'urgent-api', title: 'Add the SSO API', body: '', acceptanceCriteria: [], blockedBy: [] },
            {
              key: 'low-docs',
              title: 'Document SSO',
              body: '',
              acceptanceCriteria: [],
              blockedBy: [],
              priority: 'low'
            },
            { key: 'none-spike', title: 'Spike', body: '', acceptanceCriteria: [], blockedBy: [], priority: 'none' }
          ])
        )
      )

      const rows = yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .select({ id: tasks.id, priority: tasks.priority })
            .from(tasks)
            .where(
              inArray(
                tasks.id,
                made.map(entry => entry.taskId)
              )
            )
        )
      )

      const priorityOf = (key: string) =>
        rows.find(row => row.id === made.find(entry => entry.key === key)?.taskId)?.priority

      expect([priorityOf('urgent-api'), priorityOf('low-docs'), priorityOf('none-spike')]).toEqual([1, 4, 0])
    }).pipe(
      Effect.ensuring(
        run(Effect.flatMap(KitmanDb, db => db.update(tasks).set({ priority: 0 }).where(eq(tasks.id, taskId)))).pipe(
          Effect.orDie
        )
      )
    )
  )

  it.effect("gives a plan's Tasks no priority when its Run has no Task", () =>
    Effect.gen(function* () {
      const { lease, runId } = yield* plan()

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          Effect.gen(function* () {
            yield* db.update(tasks).set({ priority: 1 }).where(eq(tasks.id, taskId))
            yield* db.update(runs).set({ taskId: null }).where(eq(runs.id, runId))
          })
        )
      )

      const made = yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.createPlanTasks(lease, [
            { key: 'mission-api', title: 'Add the SSO API', body: '', acceptanceCriteria: [], blockedBy: [] }
          ])
        )
      )

      expect(
        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .select({ priority: tasks.priority })
              .from(tasks)
              .where(
                inArray(
                  tasks.id,
                  made.map(entry => entry.taskId)
                )
              )
          )
        )
      ).toEqual([{ priority: 0 }])
    }).pipe(
      Effect.ensuring(
        run(Effect.flatMap(KitmanDb, db => db.update(tasks).set({ priority: 0 }).where(eq(tasks.id, taskId)))).pipe(
          Effect.orDie
        )
      )
    )
  )

  it.effect("files an alert in the Team whose Run it is, not the requester's usual Team", () =>
    Effect.gen(function* () {
      const opsTeam = `${id}-oncall`
      const { lease, runId } = yield* plan()

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          Effect.gen(function* () {
            yield* seedTeam(db, { workspaceId, teamId: opsTeam, key: 'ONC' })
            yield* db.update(runs).set({ teamId: opsTeam, taskId: null }).where(eq(runs.id, runId))
          })
        )
      )

      const made = yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.alertTask(lease, { step: 'task', fingerprint: `${id}-oncall-cpu`, title: 'CPU high', windowHours: 6 })
        )
      )

      expect(
        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .select({ teamId: tasks.teamId })
              .from(tasks)
              .where(eq(tasks.id, made.taskId ?? ''))
          )
        )
      ).toEqual([{ teamId: opsTeam }])
    })
  )

  it.effect(
    "puts an alert's Run on its Bug Task, folding a repeat into the open Run or a recent one and not the old",
    () =>
      Effect.gen(function* () {
        const fingerprint = `${id}-disk-full`

        const alertTask = (lease: ProgramLease, windowHours: number, resolved?: true) =>
          run(
            Effect.flatMap(ProgramRunStore, store =>
              store.alertTask(lease, {
                step: 'task',
                fingerprint,
                title: 'Disk full on db-1',
                windowHours,
                priority: 'urgent',
                ...(resolved === undefined ? undefined : { resolved })
              })
            )
          )

        // Another Team's open Task for the same alert is never folded into or changed.
        const elsewhere = `${id}-ops-alert`

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            Effect.gen(function* () {
              yield* seedTeam(db, { workspaceId, teamId: `${id}-ops`, key: 'OPS' })
              yield* seedTask(db, { id: elsewhere, workspaceId, teamId: `${id}-ops`, key: 'OPS', number: 1 })
              yield* db
                .update(tasks)
                .set({ originJson: { kind: 'alert', fingerprint }, priority: 3 })
                .where(eq(tasks.id, elsewhere))
            })
          )
        )

        // A resolve with no Task to go on makes none.
        expect(yield* alertTask((yield* plan()).lease, 6, true)).toEqual({ created: false })

        const first = yield* plan()
        const made = yield* alertTask(first.lease, 6)
        const alertTaskId = made.taskId ?? ''

        expect(made).toEqual({ taskId: expect.any(String), created: true })
        expect(alertTaskId).not.toBe(elsewhere)
        expect(
          yield* run(
            Effect.flatMap(KitmanDb, db =>
              db.select({ priority: tasks.priority }).from(tasks).where(eq(tasks.id, elsewhere))
            )
          )
        ).toEqual([{ priority: 3 }])

        const [task] = yield* run(
          Effect.flatMap(KitmanDb, db =>
            db.select({ title: tasks.title, origin: tasks.originJson }).from(tasks).where(eq(tasks.id, alertTaskId))
          )
        )

        const priority = run(
          Effect.map(
            Effect.flatMap(KitmanDb, db =>
              db.select({ priority: tasks.priority }).from(tasks).where(eq(tasks.id, alertTaskId))
            ),
            ([row]) => row?.priority
          )
        )

        expect(task).toEqual({ title: 'Disk full on db-1', origin: { kind: 'alert', fingerprint } })
        // Stored 0 to 4 as none, urgent, high, medium, low.
        expect(yield* priority).toBe(1)
        // A retried Step finds the Task it made.
        expect(yield* alertTask(first.lease, 6)).toEqual({ ...made, created: false })

        // A repeat while the first Run is open joins it, and the Task records the occurrence.
        const repeat = yield* plan()

        expect(yield* alertTask(repeat.lease, 6)).toEqual({
          taskId: alertTaskId,
          created: false,
          joined: { kind: 'run', runId: first.runId }
        })

        // A resolve during the investigation is folded in, and the investigating Run learns of it.
        const resolve = yield* plan()

        expect((yield* alertTask(resolve.lease, 6, true)).joined).toEqual({ kind: 'run', runId: first.runId })
        // The resolve lowers the Task to low.
        expect(yield* priority).toBe(4)
        expect(yield* alertTask(first.lease, 6)).toEqual({ taskId: alertTaskId, created: false, resolved: true })

        // Settled within the window, a repeat joins the conclusion; with no window it investigates again.
        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .update(runs)
              .set({ status: 'completed' })
              .where(inArray(runs.id, [first.runId, repeat.runId]))
          )
        )

        const later = yield* plan()

        expect((yield* alertTask(later.lease, 6)).joined).toEqual({ kind: 'recent', runId: first.runId })
        // Firing again raises it to the alert's priority.
        expect(yield* priority).toBe(1)

        const again = yield* plan()

        yield* run(
          Effect.flatMap(KitmanDb, db => db.update(runs).set({ status: 'completed' }).where(eq(runs.id, later.runId)))
        )

        expect(yield* alertTask(again.lease, 0)).toEqual({ taskId: alertTaskId, created: false })

        const notes = yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .select({ content: taskThreadEntries.content })
              .from(taskThreadEntries)
              .where(eq(taskThreadEntries.taskId, alertTaskId))
          )
        )

        expect(notes.map(note => note.content)).toEqual([
          `The alert fired again (Run ${repeat.runId}); folded into Run ${first.runId}.`,
          `The alert resolved (Run ${resolve.runId}); folded into Run ${first.runId}.`,
          `The alert fired again (Run ${later.runId}); folded into Run ${first.runId}.`
        ])
      })
  )

  it.effect(
    'cites a keyed Task proposal on the waiting proposal with its key, or comments the Runs on the open Task it filed',
    () =>
      Effect.gen(function* () {
        const { runId, lease } = yield* plan()
        const proposalId = `${id}-keyed-proposal`
        const now = toDate(wallClockMillis())
        // The Workspace is this file's own, so the key matches nothing else.
        const key = 'postgres-down'

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            Effect.gen(function* () {
              yield* db.insert(proposals).values({
                id: proposalId,
                workspaceId,
                teamId,
                targetType: 'task',
                title: 'Start Postgres with the suite',
                summary: 'Builds fail with Postgres down.',
                status: 'proposed',
                riskLevel: 'low',
                approvalPolicyJson: {
                  mode: 'require_other_team_member',
                  autonomousAgentApprovalAllowed: false,
                  deniedViolationCodes: []
                },
                proposedByActorType: 'delegated_agent',
                proposedByActorId: 'run:earlier'
              })
              yield* db.insert(proposalRevisions).values({
                id: `${proposalId}-r1`,
                proposalId,
                revisionNumber: 1,
                payloadJson: { task: { title: 'Start Postgres with the suite', finding_key: key } },
                renderedDiffJson: { format: 'summary', title: 'Start Postgres', summary: '', sections: [], refs: [] },
                riskSummaryJson: { level: 'low', summary: '', reasons: [] },
                createdByActorType: 'delegated_agent',
                createdByActorId: 'run:earlier'
              })
              yield* db.insert(citedProposals).values({
                id: `${proposalId}-cited`,
                workspaceId,
                sourceRunId: runId,
                step: 'propose:earlier',
                subjectKind: 'proposal',
                subjectId: proposalId,
                citationsJson: [{ runId, stepAttemptId: 'attempt-0', sequence: 1, teamId }],
                createdAt: now
              })
            })
          )
        )

        const cited = [{ runId, stepAttemptId: 'attempt-1', sequence: 1 }]
        const unmade = () => Effect.die('a matched key makes nothing')
        const everything = () => () => Effect.succeed(true)

        const propose = (step: string) =>
          run(
            Effect.flatMap(ProgramRunStore, store =>
              store.propose(lease, { step, citations: cited, key }, unmade, everything)
            )
          )

        // Outside the proposal's private Team, the key is not this Run's to match: a new proposal is made instead.
        const outside = yield* run(
          Effect.flatMap(ProgramRunStore, store =>
            store.propose(
              lease,
              { step: 'propose:outside', citations: cited, key },
              () => Effect.succeed({ kind: 'proposal' as const, id: 'own' }),
              () => scope => Effect.succeed(scope.teamId !== teamId)
            )
          )
        )

        expect(outside).toEqual({ kind: 'proposal', id: 'own' })
        expect(yield* propose('propose:waiting')).toEqual({ kind: 'proposal', id: proposalId, matched: true })
        expect(yield* propose('propose:waiting')).toEqual({ kind: 'proposal', id: proposalId, matched: true })

        const citations = yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .select({ citations: citedProposals.citationsJson })
              .from(citedProposals)
              .where(eq(citedProposals.subjectId, proposalId))
          )
        )

        // Added once, however often the Step is retried.
        expect(citations[0]?.citations.map(point => point.stepAttemptId)).toEqual(['attempt-0', 'attempt-1'])

        // Approved, the Task it filed is open: the new Runs go on that Task.
        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db.update(proposals).set({ status: 'approved', taskId }).where(eq(proposals.id, proposalId))
          )
        )

        // The Run works on that Task, so an improvement would not start another on it.
        expect(yield* propose('propose:open')).toEqual({
          kind: 'proposal',
          id: proposalId,
          matched: true,
          task: { id: taskId, active: true }
        })

        // A read offers the key with its open Task for the investigator to reuse, and keeps the read as an artifact.
        const readTranscripts = run(
          Effect.flatMap(ProgramRunStore, store => store.readTranscripts(lease, { step: 'read', days: 7 }, everything))
        )

        const read = yield* readTranscripts

        expect(read.findings).toContainEqual({
          key,
          title: 'Start Postgres with the suite',
          taskId,
          taskKey: expect.any(String)
        })
        expect((yield* readTranscripts).artifactId).toBe(read.artifactId)

        // A read of another Team offers none of this Team's findings.
        const elsewhere = yield* run(
          Effect.flatMap(ProgramRunStore, store =>
            store.readTranscripts(lease, { step: 'read-elsewhere', days: 7, teamId: `${id}-elsewhere` }, everything)
          )
        )

        expect(elsewhere.findings.map(found => found.key)).not.toContain(key)

        const kept = yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .select({ kind: runArtifacts.kind, step: runArtifacts.step })
              .from(runArtifacts)
              .where(eq(runArtifacts.id, read.artifactId))
          )
        )

        expect(kept).toEqual([{ kind: 'transcripts', step: 'read' }])

        // Other Runs' Transcripts stay out of the briefs of this Run and the improvements it starts.
        const lineage = yield* run(Effect.flatMap(ProgramRunStore, store => store.lineageArtifacts(runId)))

        expect(lineage.map(artifact => artifact.id)).not.toContain(read.artifactId)

        const notes = yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .select({ content: taskThreadEntries.content })
              .from(taskThreadEntries)
              .where(
                and(
                  eq(taskThreadEntries.taskId, taskId),
                  sql`${taskThreadEntries.metadataJson} ->> 'step' = 'propose:open'`
                )
              )
          )
        )

        expect(notes).toEqual([{ content: `Seen again (${key}) in Run ${runId}.` }])

        // Done, the key no longer matches, so a new proposal is made.
        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db.update(tasks).set({ stateCategory: 'completed' }).where(eq(tasks.id, taskId))
          )
        )

        const made = yield* run(
          Effect.flatMap(ProgramRunStore, store =>
            store.propose(
              lease,
              { step: 'propose:closed', citations: cited, key },
              () => Effect.succeed({ kind: 'proposal' as const, id: 'fresh' }),
              everything
            )
          )
        )

        expect(made).toEqual({ kind: 'proposal', id: 'fresh' })

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db.update(tasks).set({ stateCategory: 'unstarted' }).where(eq(tasks.id, taskId))
          )
        )
      })
  )

  it.effect('matches no keyed proposal that cites a Run the person the Run acts for may not read', () =>
    Effect.gen(function* () {
      const { runId, lease } = yield* plan()
      const proposalId = `${id}-hidden-cited-proposal`
      const secretTeam = `${id}-secret-team`
      const key = 'secret-outage'

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          Effect.gen(function* () {
            // A Workspace-wide proposal with no Task, cited only from a private Team's Run.
            yield* db.insert(proposals).values({
              id: proposalId,
              workspaceId,
              targetType: 'task',
              title: 'Restart the secret service',
              summary: 'It is down.',
              status: 'proposed',
              riskLevel: 'low',
              approvalPolicyJson: {
                mode: 'require_other_team_member',
                autonomousAgentApprovalAllowed: false,
                deniedViolationCodes: []
              },
              proposedByActorType: 'delegated_agent',
              proposedByActorId: 'run:secret'
            })
            yield* db.insert(proposalRevisions).values({
              id: `${proposalId}-r1`,
              proposalId,
              revisionNumber: 1,
              payloadJson: { task: { title: 'Restart the secret service', teamId, finding_key: key } },
              renderedDiffJson: { format: 'summary', title: 'Restart', summary: '', sections: [], refs: [] },
              riskSummaryJson: { level: 'low', summary: '', reasons: [] },
              createdByActorType: 'delegated_agent',
              createdByActorId: 'run:secret'
            })
            yield* db.insert(citedProposals).values({
              id: `${proposalId}-cited`,
              workspaceId,
              sourceRunId: runId,
              step: 'propose:secret',
              subjectKind: 'proposal',
              subjectId: proposalId,
              citationsJson: [{ runId: 'run-secret', stepAttemptId: 'attempt-s', sequence: 1, teamId: secretTeam }],
              createdAt: toDate(wallClockMillis())
            })
          })
        )
      )

      const made = yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.propose(
            lease,
            { step: 'propose:hidden', citations: [{ runId, stepAttemptId: 'attempt-1', sequence: 1 }], key },
            () => Effect.succeed({ kind: 'proposal' as const, id: 'own' }),
            () => scope => Effect.succeed(scope.teamId !== secretTeam)
          )
        )
      )

      expect(made).toEqual({ kind: 'proposal', id: 'own' })
    })
  )

  it.effect(
    'offers and matches a waiting proposal whose Team is only in its payload, as program-proposals files one, within that Team only',
    () =>
      Effect.gen(function* () {
        const { runId, lease } = yield* plan()
        const key = 'flaky-bun-tests'
        const elsewhere = `${id}-pil`

        // As program-proposals files a Task proposal: no Team on the row until it is approved, its Team in the payload.
        const waiting = (proposalId: string, team: string) =>
          run(
            Effect.flatMap(KitmanDb, db =>
              Effect.gen(function* () {
                yield* db.insert(proposals).values({
                  id: proposalId,
                  workspaceId,
                  targetType: 'task',
                  title: `Steady the Bun tests of ${team}`,
                  summary: 'They fail one run in three.',
                  status: 'proposed',
                  riskLevel: 'low',
                  approvalPolicyJson: {
                    mode: 'require_other_team_member',
                    autonomousAgentApprovalAllowed: false,
                    deniedViolationCodes: []
                  },
                  proposedByActorType: 'delegated_agent',
                  proposedByActorId: 'run:last-week'
                })
                yield* db.insert(proposalRevisions).values({
                  id: `${proposalId}-r1`,
                  proposalId,
                  revisionNumber: 1,
                  payloadJson: { task: { title: `Steady the Bun tests of ${team}`, teamId: team, finding_key: key } },
                  renderedDiffJson: { format: 'summary', title: 'Steady', summary: '', sections: [], refs: [] },
                  riskSummaryJson: { level: 'low', summary: '', reasons: [] },
                  createdByActorType: 'delegated_agent',
                  createdByActorId: 'run:last-week'
                })
              })
            )
          )

        const ours = `${id}-payload-team-proposal`

        // The other Team's is newer, so a Workspace-wide match would land on it first.
        yield* waiting(ours, teamId)
        yield* waiting(`${id}-payload-pil-proposal`, elsewhere)

        const everything = () => () => Effect.succeed(true)

        const read = yield* run(
          Effect.flatMap(ProgramRunStore, store =>
            store.readTranscripts(lease, { step: 'read-payload-team', days: 7, teamId }, everything)
          )
        )

        expect(read.findings).toContainEqual({ key, title: `Steady the Bun tests of ${teamId}` })

        const matched = yield* run(
          Effect.flatMap(ProgramRunStore, store =>
            store.propose(
              lease,
              {
                step: 'propose:payload-team',
                citations: [{ runId, stepAttemptId: 'attempt-1', sequence: 1 }],
                key,
                teamId
              },
              () => Effect.die('a matched key makes nothing'),
              everything
            )
          )
        )

        expect(matched).toEqual({ kind: 'proposal', id: ours, matched: true })
      })
  )

  it.effect(
    "makes a Task per plan ticket in the Run's Task's Team, with its blockers as TaskDependencies, once per Run",
    () =>
      Effect.gen(function* () {
        const { runId, lease } = yield* plan()

        const tickets = [
          {
            key: 'api',
            title: 'Add the SSO API',
            body: 'Login and logout',
            acceptanceCriteria: ['Admins log in'],
            promise: 'Admins log in with SSO.',
            outOfScope: ['SAML'],
            blockedBy: []
          },
          {
            key: 'web',
            title: 'Add the SSO page',
            body: 'A login button',
            acceptanceCriteria: [],
            blockedBy: ['api'],
            outcome: 'bug' as const
          }
        ]

        const made = yield* run(Effect.flatMap(ProgramRunStore, store => store.createPlanTasks(lease, tickets)))

        expect(yield* run(Effect.flatMap(ProgramRunStore, store => store.createPlanTasks(lease, tickets)))).toEqual(
          made
        )
        expect(made.map(entry => entry.key)).toEqual(['api', 'web'])

        const rows = yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .select()
              .from(tasks)
              .where(
                inArray(
                  tasks.id,
                  made.map(entry => entry.taskId)
                )
              )
          )
        )

        expect(
          rows
            .map(row => ({
              title: row.title,
              teamId: row.teamId,
              acceptanceCriteria: row.acceptanceCriteriaJson,
              promise: row.promise,
              outOfScope: row.outOfScopeJson,
              origin: row.originJson
            }))
            .toSorted((left, right) => left.title.localeCompare(right.title))
        ).toEqual([
          {
            title: 'Add the SSO API',
            teamId: `${id}-team`,
            acceptanceCriteria: ['Admins log in'],
            promise: 'Admins log in with SSO.',
            outOfScope: ['SAML'],
            origin: { kind: 'plan_ticket', runId, ticketKey: 'api' }
          },
          {
            title: 'Add the SSO page',
            teamId: `${id}-team`,
            acceptanceCriteria: [],
            promise: null,
            outOfScope: [],
            origin: { kind: 'plan_ticket', runId, ticketKey: 'web' }
          }
        ])

        const blocks = yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .select({
                kind: taskRelations.kind,
                taskId: taskRelations.taskId,
                relatedTaskId: taskRelations.relatedTaskId
              })
              .from(taskRelations)
              .where(eq(taskRelations.taskId, made[0]?.taskId ?? ''))
          )
        )

        expect(blocks).toEqual([{ kind: 'blocks', taskId: made[0]?.taskId, relatedTaskId: made[1]?.taskId }])

        const typed = yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .select({ taskId: tasks.id, type: taskTypes.name })
              .from(tasks)
              .innerJoin(taskTypes, eq(taskTypes.id, tasks.typeId))
              .where(
                inArray(
                  tasks.id,
                  made.map(entry => entry.taskId)
                )
              )
          )
        )

        expect(new Map(typed.map(row => [row.taskId, row.type]))).toEqual(
          new Map([
            [made[0]?.taskId, 'Feature'],
            [made[1]?.taskId, 'Bug']
          ])
        )
      })
  )

  it.effect('records on the Tasks it makes that plan review passed them, and leaves those it made earlier alone', () =>
    Effect.gen(function* () {
      const { runId, lease } = yield* plan()

      const ticket = (key: string) => ({ key, title: key, body: '', acceptanceCriteria: [], blockedBy: [] })

      const file = (keys: readonly string[], options: { readonly builds?: boolean; readonly planReviewed?: boolean }) =>
        run(
          Effect.flatMap(ProgramRunStore, store =>
            store.createPlanTasks(lease, keys.map(ticket), undefined, { builds: true, ...options })
          )
        )

      yield* file(['unsaid'], {})
      yield* file(['disputed'], { planReviewed: false })
      yield* file(['unsaid', 'disputed', 'passed'], { planReviewed: true })

      const origins = yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .select({ origin: tasks.originJson })
            .from(tasks)
            .where(sql`${tasks.originJson}->>'runId' = ${runId}`)
            .orderBy(sql`${tasks.originJson}->>'ticketKey'`)
        )
      )

      expect(origins.map(row => row.origin)).toEqual([
        { kind: 'plan_ticket', runId, ticketKey: 'disputed' },
        { kind: 'plan_ticket', runId, ticketKey: 'passed', planReviewed: true },
        { kind: 'plan_ticket', runId, ticketKey: 'unsaid' }
      ])
    })
  )

  it.effect('refuses plan tickets that block each other as a refused Step, and makes none of their Tasks', () =>
    Effect.gen(function* () {
      const { runId, lease } = yield* plan()

      const ticket = (key: string, blockedBy: string[]) => ({
        key,
        title: key,
        body: '',
        acceptanceCriteria: [],
        blockedBy
      })

      // A refusal the Loop's Step fails with, not a defect or a lost lease that a replay would send again.
      const refused = yield* run(
        Effect.flip(
          Effect.flatMap(ProgramRunStore, store =>
            store.createPlanTasks(lease, [ticket('api', ['web']), ticket('web', ['api'])])
          )
        )
      )

      expect(refused instanceof ApplicationError && refused.code).toBe('step_refused')
      expect(refused.message).toContain('the tickets would block each other')

      const made = yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .select({ id: tasks.id })
            .from(tasks)
            .where(sql`${tasks.originJson}->>'runId' = ${runId}`)
        )
      )

      expect(made).toEqual([])
    })
  )

  it.effect('makes the Run’s integration branch from its base once, and reads its head each time', () =>
    Effect.gen(function* () {
      const { lease } = yield* plan()
      const integration = Effect.flatMap(HostEffects, effects => effects.integrationBranch(lease))
      const first = yield* run(integration)

      expect(first).toEqual({ repoBindingId, branch: 'kitman/ENG-1/integration', revision: 'develop-1', created: true })

      host.branches.set(first.branch, 'integration-2')

      expect(yield* run(integration)).toMatchObject({ revision: 'integration-2', created: false })
    })
  )

  describe("what a Task's base holds of blockers another plan delivered", () => {
    const integrationOf = (lease: ProgramLease) =>
      run(Effect.flatMap(HostEffects, effects => effects.integrationBranch(lease)))

    const planOn = (task: string) => run(orchestrate(planner, { input: { branch: 'develop' }, taskId: task }))

    const read = (lease: ProgramLease, ticket?: { readonly taskId: string }) =>
      run(Effect.flatMap(HostEffects, effects => effects.blockersInBase(lease, ticket === undefined ? {} : { ticket })))

    const block = (blocker: string, blocked: string) =>
      run(
        Effect.flatMap(KitmanDb, db =>
          db.insert(taskRelations).values({
            id: createId(),
            workspaceId,
            kind: 'blocks',
            taskId: blocker,
            relatedTaskId: blocked,
            createdByActorType: 'human',
            createdByActorId: 'user-1',
            createdAt: toDate(wallClockMillis())
          })
        )
      )

    /** Merges a ChangeRequest that names `task` into `target`, as `revision` on top of the branch's head. */
    const deliver = (
      task: string,
      target: string,
      revision: string,
      { source, squashes = false }: { readonly source?: string; readonly squashes?: boolean } = {}
    ) =>
      run(
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const now = toDate(wallClockMillis())
          const changeRequest = createId()
          const onto = host.branches.get(target)

          host.parents.set(revision, onto === undefined || squashes ? [] : [onto])
          host.branches.set(target, revision)

          yield* db.insert(changeRequests).values({
            id: changeRequest,
            workspaceId,
            teamId,
            repoBindingId,
            provider: 'gitlab',
            host: 'gitlab.com',
            owner: `acme-${id}`,
            repositoryName: 'platform',
            providerRepositoryId: '42',
            url: `https://gitlab.com/acme/platform/-/merge_requests/${changeRequest}`,
            externalId: changeRequest,
            title: 'Deliver the blocker',
            sourceBranch: source ?? `kitman/${changeRequest}`,
            targetBranch: target,
            status: 'merged',
            mergeRevision: revision,
            mergedAt: now,
            lastObservedAt: now,
            createdByActorType: 'human',
            createdByActorId: 'user-1',
            createdAt: now,
            updatedAt: now
          })
          yield* db.insert(changeRequestTasks).values({
            changeRequestId: changeRequest,
            taskId: task,
            workspaceId,
            linkedByActorType: 'human',
            linkedByActorId: 'user-1',
            createdAt: now,
            updatedAt: now
          })

          return changeRequest
        })
      )

    const keyOf = (task: string) =>
      run(Effect.flatMap(KitmanDb, db => db.select({ key: tasks.taskKey }).from(tasks).where(eq(tasks.id, task)))).pipe(
        Effect.map(([row]) => row?.key ?? '')
      )

    /** A blocker delivered to another plan's integration branch, and the Task it blocks. */
    const deliveredElsewhere = (from?: string) =>
      Effect.gen(function* () {
        const blocker = from ?? (yield* newTask())
        const [task, planned] = [yield* newTask(), yield* newTask()]

        yield* block(blocker, task)

        const other = yield* integrationOf((yield* planOn(planned)).lease)
        const revision = `blocker-${createId()}`

        yield* deliver(blocker, other.branch, revision)
        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db.update(tasks).set({ stateCategory: 'completed' }).where(eq(tasks.id, blocker))
          )
        )

        return { blocker, task, integration: other.branch, revision, key: yield* keyOf(blocker) }
      })

    const builderOn = (task: string) => run(orchestrate(builder, { input: { branch: 'develop' }, taskId: task }))

    it.effect('misses the change while only the other plan’s branch has it, and has it once that lands', () =>
      Effect.gen(function* () {
        const { task, integration, revision, key } = yield* deliveredElsewhere()
        const { lease } = yield* builderOn(task)

        expect(yield* read(lease)).toMatchObject({
          status: 'read',
          repoBindingId,
          base: { branch: 'develop' },
          blockers: [{ key, integration, state: 'missing' }]
        })

        const before = host.branches.get('develop') ?? ''
        host.parents.set('develop-landed', [before, revision])
        host.branches.set('develop', 'develop-landed')

        expect(yield* read(lease)).toMatchObject({ blockers: [{ key, state: 'landed' }] })

        host.branches.set('develop', before)
      })
    )

    it.effect('finds a change the other plan’s delivery squashed, by the ChangeRequest that delivered it on', () =>
      Effect.gen(function* () {
        const { blocker, task, integration } = yield* deliveredElsewhere()
        const { lease } = yield* builderOn(task)
        const before = host.branches.get('develop') ?? ''
        const milestone = `milestone-${createId()}`

        yield* deliver(blocker, milestone, `squashed-${createId()}`, { source: integration, squashes: true })

        expect(yield* read(lease)).toMatchObject({ blockers: [{ state: 'missing' }] })

        yield* deliver(blocker, 'develop', `squashed-${createId()}`, { source: milestone, squashes: true })

        expect(yield* read(lease)).toMatchObject({ blockers: [{ integration, state: 'landed' }] })

        host.branches.set('develop', before)
      })
    )

    it.effect('takes no other ChangeRequest of the blocker, as for its docs, for the change it waits for', () =>
      Effect.gen(function* () {
        const { blocker, task } = yield* deliveredElsewhere()
        const { lease } = yield* builderOn(task)
        const before = host.branches.get('develop') ?? ''

        yield* deliver(blocker, 'develop', `docs-${createId()}`)

        expect(yield* read(lease)).toMatchObject({ blockers: [{ state: 'missing' }] })

        host.branches.set('develop', before)
      })
    )

    it.effect('misses a blocker until the base has each part that other plans delivered', () =>
      Effect.gen(function* () {
        const { blocker, task, integration, revision } = yield* deliveredElsewhere()
        const second = yield* integrationOf((yield* planOn(yield* newTask())).lease)
        const secondPart = `second-${createId()}`
        const { lease } = yield* builderOn(task)
        const before = host.branches.get('develop') ?? ''

        yield* deliver(blocker, second.branch, secondPart)
        host.parents.set('develop-second', [before, secondPart])
        host.branches.set('develop', 'develop-second')

        expect(yield* read(lease)).toMatchObject({
          blockers: [
            { integration, state: 'missing' },
            { integration: second.branch, state: 'landed' }
          ]
        })

        host.parents.set('develop-both', ['develop-second', revision])
        host.branches.set('develop', 'develop-both')

        expect(yield* read(lease)).toMatchObject({ blockers: [{ state: 'landed' }, { state: 'landed' }] })

        host.branches.set('develop', before)
      })
    )

    it.effect("reads the earlier Run's branch, or the commit, a Run starts from, not the branch it merges into", () =>
      Effect.gen(function* () {
        const { task, revision } = yield* deliveredElsewhere()
        const { runId, lease } = yield* builderOn(task)
        const before = host.branches.get('develop') ?? ''
        const pinned = 'c'.repeat(40)

        const startedAt = (headRevision: string) =>
          run(Effect.flatMap(KitmanDb, db => db.update(runs).set({ headRevision }).where(eq(runs.id, runId))))

        host.parents.set('develop-has-it', [before, revision])
        host.branches.set('develop', 'develop-has-it')
        host.branches.set('kitman/earlier', before)
        yield* startedAt('origin/kitman/earlier')

        expect(yield* read(lease)).toMatchObject({
          base: { branch: 'kitman/earlier', revision: before },
          madeFrom: { branch: 'develop', revision: 'develop-has-it' },
          start: 'own_work',
          blockers: [{ state: 'behind' }]
        })

        host.parents.set(pinned, [before])
        yield* startedAt(pinned)

        expect(yield* read(lease)).toMatchObject({
          base: { branch: 'develop', revision: pinned },
          madeFrom: { branch: 'develop', revision: 'develop-has-it' },
          start: 'own_work',
          blockers: [{ state: 'behind' }]
        })

        host.branches.set('develop', before)
      })
    )

    it.effect('says a plan waited for the commit it gave a Run it called, and only that plan', () =>
      Effect.gen(function* () {
        const { task } = yield* deliveredElsewhere()
        const plan = yield* planOn(yield* newTask())
        const own = yield* integrationOf(plan.lease)
        const { runId, lease } = yield* builderOn(task)
        const pinned = 'd'.repeat(40)

        const calledBy = (parentRunId: string | null) =>
          run(
            Effect.flatMap(KitmanDb, db =>
              db
                .update(runs)
                .set({ parentRunId, baseBranch: own.branch, headRevision: pinned })
                .where(eq(runs.id, runId))
            )
          )

        yield* calledBy(plan.runId)
        expect(yield* read(lease)).toMatchObject({ start: 'awaited', blockers: [{ state: 'missing' }] })

        yield* calledBy(null)
        expect(yield* read(lease)).toMatchObject({ start: 'own_work', blockers: [{ state: 'missing' }] })
      })
    )

    it.effect('reads the branch an epic branch is made from while no Build has made that yet', () =>
      Effect.gen(function* () {
        const { task } = yield* deliveredElsewhere()
        const { runId, lease } = yield* builderOn(task)

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db.update(runs).set({ baseBranch: 'feature/EPIC-1', baseBranchLayer: 'epic' }).where(eq(runs.id, runId))
          )
        )

        expect(yield* read(lease)).toMatchObject({ base: { branch: 'main' }, blockers: [{ state: 'missing' }] })

        host.branches.set('feature/EPIC-1', 'epic-1')

        expect(yield* read(lease)).toMatchObject({ base: { branch: 'feature/EPIC-1', revision: 'epic-1' } })
      })
    )

    it.effect('tells a plan whether its integration branch, or only the branch that is made from, has the change', () =>
      Effect.gen(function* () {
        const { task, revision } = yield* deliveredElsewhere()
        const { lease } = yield* planOn(yield* newTask())
        const own = yield* integrationOf(lease)
        const ticket = { taskId: task }
        const before = host.branches.get('develop') ?? ''

        expect(yield* read(lease, ticket)).toMatchObject({
          base: { branch: own.branch },
          madeFrom: { branch: 'develop' },
          blockers: [{ state: 'missing' }]
        })

        host.parents.set('develop-landed-2', [before, revision])
        host.branches.set('develop', 'develop-landed-2')

        expect(yield* read(lease, ticket)).toMatchObject({
          madeFrom: { branch: 'develop', revision: 'develop-landed-2' },
          blockers: [{ state: 'behind' }]
        })

        host.parents.set('own-caught-up', [own.revision, 'develop-landed-2'])
        host.branches.set(own.branch, 'own-caught-up')

        expect(yield* read(lease, ticket)).toMatchObject({ blockers: [{ state: 'landed' }] })

        host.branches.set('develop', before)

        expect(yield* read(lease, ticket)).toMatchObject({ blockers: [{ state: 'merged_in' }] })
      })
    )

    it.effect('has nothing to wait for from a blocker its own plan, or no plan, delivered', () =>
      Effect.gen(function* () {
        const [blocker, unplanned, task] = [yield* newTask(), yield* newTask(), yield* newTask()]
        const { lease } = yield* planOn(yield* newTask())
        const own = yield* integrationOf(lease)

        yield* block(blocker, task)
        yield* block(unplanned, task)
        yield* deliver(blocker, own.branch, `own-${createId()}`)
        yield* deliver(unplanned, `kitman/${createId()}`, `unplanned-${createId()}`)

        expect(yield* read(lease, { taskId: task })).toEqual({ status: 'none' })
      })
    )

    it.effect('counts a merge that took the change on until a revert takes it out', () =>
      Effect.gen(function* () {
        const { blocker, task, integration } = yield* deliveredElsewhere()
        const { lease } = yield* planOn(yield* newTask())
        const own = yield* integrationOf(lease)

        const again = yield* deliver(blocker, own.branch, `again-${createId()}`, {
          source: integration,
          squashes: true
        })

        expect(yield* read(lease, { taskId: task })).toMatchObject({ blockers: [{ state: 'merged_in' }] })

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .update(changeRequests)
              .set({ revertedAt: toDate(wallClockMillis()) })
              .where(eq(changeRequests.id, again))
          )
        )

        expect(yield* read(lease, { taskId: task })).toMatchObject({ blockers: [{ state: 'missing' }] })
      })
    )

    it.effect('names no blocker of a Team the Run cannot see', () =>
      Effect.gen(function* () {
        const hidden = `${id}-unseen`
        const blocker = `${id}-unseen-task`

        yield* run(
          Effect.gen(function* () {
            const db = yield* KitmanDb

            yield* seedTeam(db, { workspaceId, teamId: hidden, key: 'HID' })
            yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, hidden))
            yield* seedTask(db, { id: blocker, workspaceId, teamId: hidden, key: 'HID', number: 1 })
          })
        )

        const { task, integration } = yield* deliveredElsewhere(blocker)
        const { lease } = yield* builderOn(task)

        expect(yield* read(lease)).toMatchObject({ status: 'read', blockers: [{ integration, state: 'missing' }] })
        expect(yield* read(lease)).not.toHaveProperty('blockers.0.key')
      })
    )
  })

  describe("a plan's own integration branch", () => {
    const integration = (lease: ProgramLease) =>
      run(Effect.flatMap(HostEffects, effects => effects.integrationBranch(lease)))

    const planOn = (task: string) => run(orchestrate(planner, { input: { branch: 'develop' }, taskId: task }))

    const keyOf = (task: string) =>
      run(Effect.flatMap(KitmanDb, db => db.select({ key: tasks.taskKey }).from(tasks).where(eq(tasks.id, task)))).pipe(
        Effect.map(([row]) => row?.key ?? '')
      )

    it.effect('is made from the current base, never taken over from another Run of the same Task', () =>
      Effect.gen(function* () {
        const task = yield* newTask()
        const key = yield* keyOf(task)
        const earlier = yield* planOn(task)

        expect(yield* integration(earlier.lease)).toEqual({
          repoBindingId,
          branch: `kitman/${key}/integration`,
          revision: 'develop-1',
          created: true
        })

        host.branches.set('develop', 'develop-2')

        const later = yield* planOn(task)
        const own = `kitman/${key}/integration-${later.runId}`

        expect(yield* integration(later.lease)).toEqual({
          repoBindingId,
          branch: own,
          revision: 'develop-2',
          created: true
        })
        expect(yield* integration(later.lease)).toMatchObject({ branch: own, created: false })
        expect(yield* integration(earlier.lease)).toMatchObject({ branch: `kitman/${key}/integration`, created: false })

        const header = yield* run(
          Effect.flatMap(KitmanDb, db =>
            Effect.flatMap(db.select().from(runs).where(eq(runs.id, later.runId)), ([row]) =>
              row === undefined ? Effect.die('no Run') : runHeaderOf(db, row)
            )
          )
        )

        expect(header.integrationBranches).toEqual([
          {
            repoBindingId,
            repository: `acme-${id}/platform`,
            branch: own,
            baseBranch: 'develop',
            baseRevision: 'develop-2'
          }
        ])

        host.branches.set('develop', 'develop-1')
      })
    )

    it.effect('keeps the branch its own Child Runs already build on, made before Kitman recorded it', () =>
      Effect.gen(function* () {
        const task = yield* newTask()
        const key = yield* keyOf(task)
        const branch = `kitman/${key}/integration`
        const planned = yield* planOn(task)

        host.branches.set(branch, 'integration-before')

        const built = yield* run(orchestrate(builder, { input: { branch }, taskId: yield* newTask() }))

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db.update(runs).set({ parentRunId: planned.runId }).where(eq(runs.id, built.runId))
          )
        )

        expect(yield* integration(planned.lease)).toEqual({
          repoBindingId,
          branch,
          revision: 'integration-before',
          created: false
        })
      })
    )
  })

  describe('branch and changeRequest between two branches', () => {
    const land = () => run(orchestrate(lander))

    const makeBranch = (lease: ProgramLease, branch: string, from?: string) =>
      run(
        Effect.flatMap(HostEffects, effects =>
          effects.branch(lease, { branch, ...(from === undefined ? undefined : { from }) })
        )
      )

    const between = (lease: ProgramLease, step: string, source: string, target: string, title = 'Release') =>
      Effect.flatMap(HostEffects, effects =>
        effects.branchChangeRequest(lease, { step, title, body: `Delivers ${source}`, source, target })
      )

    const code = <A>(effect: Effect.Effect<A, Error, HostEffects>) =>
      run(Effect.flip(effect)).pipe(Effect.map(error => (error instanceof ApplicationError ? error.code : error)))

    it.effect('makes a named branch from another and returns its head, and again only returns it', () =>
      Effect.gen(function* () {
        const { lease } = yield* land()

        expect(yield* makeBranch(lease, 'release/1.0', 'develop')).toEqual({
          repoBindingId,
          branch: 'release/1.0',
          revision: 'develop-1',
          created: true
        })

        host.branches.set('release/1.0', 'release-2')

        expect(yield* makeBranch(lease, 'release/1.0', 'develop')).toEqual({
          repoBindingId,
          branch: 'release/1.0',
          revision: 'release-2',
          created: false
        })
        expect(yield* makeBranch(lease, 'release/1.1')).toMatchObject({ revision: 'main-1', created: true })
      })
    )

    it.effect('opens one ChangeRequest between two branches, which any Run of the Team finds again', () =>
      Effect.gen(function* () {
        host.branches.set('release/2.0', 'release-2.0-1')
        const first = yield* land()
        const second = yield* land()
        const before = host.opened.length

        const opened = yield* run(between(first.lease, 'deliver', 'release/2.0', 'main'))

        expect(opened).toMatchObject({ status: 'open', opened: true })
        expect(yield* run(between(first.lease, 'deliver', 'release/2.0', 'main'))).toEqual(opened)

        const found = yield* run(between(second.lease, 'deliver', 'release/2.0', 'main', 'Release 2.0'))

        expect(found).toEqual({ ...opened, opened: false })
        expect(host.opened.slice(before)).toMatchObject([
          { sourceBranch: 'release/2.0', targetBranch: 'main', title: 'Release 2.0' }
        ])

        const [recorded] = yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .select()
              .from(changeRequests)
              .where(eq(changeRequests.id, opened.status === 'open' ? opened.id : ''))
          )
        )

        expect(recorded).toMatchObject({
          teamId,
          sourceBranch: 'release/2.0',
          targetBranch: 'main',
          createdByActorId: `run:${first.runId}`
        })
      })
    )

    it.effect('opens another ChangeRequest between the branches once the one before it merged', () =>
      Effect.gen(function* () {
        const { lease } = yield* land()
        const before = host.opened.length

        host.branches.set('develop-7', 'develop-7-1')

        const first = yield* run(between(lease, 'deliver:1', 'develop-7', 'main'))

        if (first.status === 'open') host.merged.set(first.number, 'main-7')

        // As the forge's report of the merge records it.
        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .update(changeRequests)
              .set({ status: 'merged' })
              .where(eq(changeRequests.id, first.status === 'open' ? first.id : ''))
          )
        )
        host.branches.set('develop-7', 'develop-7-2')

        const second = yield* run(between(lease, 'deliver:2', 'develop-7', 'main'))

        expect(second).toMatchObject({ status: 'open', opened: true })
        expect(second.status === 'open' && first.status === 'open' && second.number !== first.number).toBe(true)
        expect(host.opened.length).toBe(before + 2)
      })
    )

    it.effect('returns nothing when the target has every commit of the source, opening none', () =>
      Effect.gen(function* () {
        const { lease } = yield* land()
        const before = host.opened.length

        host.branches.set('release/3.0', host.branches.get('main') ?? '')

        expect(yield* run(between(lease, 'deliver', 'release/3.0', 'main'))).toEqual({ status: 'nothing' })
        expect(host.opened.length).toBe(before)
      })
    )

    it.effect('leaves a ChangeRequest between the branches another Team holds as it is', () =>
      Effect.gen(function* () {
        const { runId, lease } = yield* land()
        const before = host.opened.length
        const now = toDate(wallClockMillis())
        const opsTeam = `${id}-release-ops`

        host.branches.set('release/4.0', 'release-4.0-1')

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            Effect.gen(function* () {
              yield* db
                .insert(teams)
                .values({ id: opsTeam, organizationId: workspaceId, name: 'Ops', createdAt: now, updatedAt: now })
              yield* db.insert(changeRequests).values({
                id: createId(),
                workspaceId,
                teamId: opsTeam,
                repoBindingId,
                provider: 'gitlab',
                host: 'gitlab.com',
                owner: `acme-${id}`,
                repositoryName: 'platform',
                providerRepositoryId: forgeRepositoryId,
                url: 'https://gitlab.com/acme/platform/-/merge_requests/400',
                externalId: '400',
                title: 'Ops release',
                sourceBranch: 'release/4.0',
                targetBranch: 'main',
                status: 'open',
                lastObservedAt: now,
                createdByActorType: 'agent',
                createdByActorId: 'run:ops-run',
                createdAt: now,
                updatedAt: now
              })
            })
          )
        )

        expect(yield* run(between(lease, 'deliver', 'release/4.0', 'main'))).toEqual({
          status: 'elsewhere',
          team: 'Ops'
        })
        expect(host.opened.length).toBe(before)
        expect(yield* run(effectsOf(runId))).toEqual([])
      })
    )

    /** A ChangeRequest opened on the forge from `source` into main, not through this Step: a person's has no marker. */
    const openedOnForge = (source: string, marker?: string) => {
      const number = String(host.opened.length + 1)

      const entry = {
        number,
        url: `https://gitlab.com/acme/platform/-/merge_requests/${number}`,
        sourceBranch: source,
        targetBranch: 'main',
        title: 'Their release',
        body: 'As they wrote it',
        ...(marker === undefined ? undefined : { marker })
      }

      host.opened.push(entry)

      return entry
    }

    const recordHeld = (held: { readonly teamId: string; readonly source: string; readonly number: string }) =>
      run(
        Effect.flatMap(KitmanDb, db =>
          Effect.gen(function* () {
            const now = toDate(wallClockMillis())
            const heldId = createId()

            yield* db.insert(changeRequests).values({
              id: heldId,
              workspaceId,
              teamId: held.teamId,
              repoBindingId,
              provider: 'gitlab',
              host: 'gitlab.com',
              owner: `acme-${id}`,
              repositoryName: 'platform',
              providerRepositoryId: forgeRepositoryId,
              url: `https://gitlab.com/acme/platform/-/merge_requests/${held.number}`,
              externalId: held.number,
              title: 'Their release',
              sourceBranch: held.source,
              targetBranch: 'main',
              status: 'open',
              lastObservedAt: now,
              createdByActorType: 'human',
              createdByActorId: 'user-1',
              createdAt: now,
              updatedAt: now
            })

            return heldId
          })
        )
      )

    it.effect('returns one a person opened between the branches as they wrote it, and records it', () =>
      Effect.gen(function* () {
        const { runId, lease } = yield* land()

        host.branches.set('release/7.0', 'release-7.0-1')
        const theirs = openedOnForge('release/7.0')
        const before = host.opened.length

        const found = yield* run(between(lease, 'deliver', 'release/7.0', 'main'))

        expect(found).toMatchObject({ status: 'open', number: theirs.number, url: theirs.url, opened: false })
        expect(host.opened.length).toBe(before)
        expect(theirs).toMatchObject({ title: 'Their release', body: 'As they wrote it' })
        expect(yield* run(effectsOf(runId))).toEqual([])

        const [recorded] = yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .select()
              .from(changeRequests)
              .where(eq(changeRequests.id, found.status === 'open' ? found.id : ''))
          )
        )

        expect(recorded).toMatchObject({
          teamId,
          title: 'Their release',
          createdByActorType: 'human',
          createdByActorId: 'provider:gitlab'
        })
      })
    )

    it.effect('returns one Kitman records in the Team that a person opened without rewriting it', () =>
      Effect.gen(function* () {
        const { lease } = yield* land()

        host.branches.set('release/8.0', 'release-8.0-1')
        const theirs = openedOnForge('release/8.0')
        const heldId = yield* recordHeld({ teamId, source: 'release/8.0', number: theirs.number })

        expect(yield* run(between(lease, 'deliver', 'release/8.0', 'main'))).toEqual({
          status: 'open',
          id: heldId,
          number: theirs.number,
          url: theirs.url,
          opened: false
        })
        expect(theirs).toMatchObject({ title: 'Their release', body: 'As they wrote it' })
      })
    )

    it.effect('names a Team the Workspace cannot see as a private Team', () =>
      Effect.gen(function* () {
        const { lease } = yield* land()
        const now = toDate(wallClockMillis())
        const hidden = `${id}-hidden`

        host.branches.set('release/9.0', 'release-9.0-1')

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db.insert(teams).values({
              id: hidden,
              organizationId: workspaceId,
              name: 'Secret',
              visibility: 'private',
              createdAt: now,
              updatedAt: now
            })
          )
        )
        yield* recordHeld({ teamId: hidden, source: 'release/9.0', number: openedOnForge('release/9.0').number })

        expect(yield* run(between(lease, 'deliver', 'release/9.0', 'main'))).toEqual({
          status: 'elsewhere',
          team: 'a private Team'
        })
      })
    )

    it.effect('leaves one another Team’s Run opened alone when Kitman has no record of it', () =>
      Effect.gen(function* () {
        const { runId, lease } = yield* land()

        host.branches.set('release/10.0', 'release-10.0-1')
        openedOnForge('release/10.0', 'another-teams-marker')
        const before = host.opened.length

        expect(yield* run(between(lease, 'deliver', 'release/10.0', 'main'))).toEqual({
          status: 'elsewhere',
          team: 'another Team'
        })
        expect(host.opened.length).toBe(before)
        expect(yield* run(effectsOf(runId))).toEqual([])
      })
    )

    it.effect('returns the one another Run of the Team opened just before it, which the forge refused', () =>
      Effect.gen(function* () {
        const { lease } = yield* land()
        const before = host.opened.length

        host.branches.set('release/11.0', 'release-11.0-1')
        host.behaviour.racedOpen = true

        const found = yield* run(between(lease, 'deliver', 'release/11.0', 'main'))

        expect(host.opened.slice(before)).toMatchObject([{ sourceBranch: 'release/11.0', title: 'Release' }])
        expect(found).toMatchObject({ status: 'open', number: host.opened[before]?.number })
      })
    )

    it.effect('a ChangeRequest between branches opened before a crash is the same one on the retry', () =>
      Effect.gen(function* () {
        const { runId, lease } = yield* land()
        const before = host.opened.length

        host.branches.set('release/5.0', 'release-5.0-1')
        host.behaviour.loseResponse = true
        yield* run(Effect.flip(between(lease, 'deliver', 'release/5.0', 'main')))
        host.behaviour.loseResponse = false

        expect(yield* run(effectsOf(runId))).toEqual([{ state: 'unknown' }])

        const retried = yield* run(between(lease, 'deliver', 'release/5.0', 'main'))

        expect(host.opened.slice(before)).toMatchObject([{ sourceBranch: 'release/5.0' }])
        expect(retried).toMatchObject({ status: 'open', url: host.opened[before]?.url, opened: true })
        expect(yield* run(effectsOf(runId))).toEqual([{ state: 'confirmed_applied' }])
      })
    )

    it.effect('refuses branch to a Run its Loop did not grant create_branch', () =>
      Effect.gen(function* () {
        const { lease } = yield* run(orchestrate(tidier))

        expect(
          yield* code(Effect.flatMap(HostEffects, effects => effects.branch(lease, { branch: 'release/6.0' })))
        ).toBe('capability_denied')
        expect(yield* code(between((yield* run(orchestrate(silent))).lease, 'deliver', 'a', 'main'))).toBe(
          'capability_denied'
        )
      })
    )
  })

  it.effect(
    "makes a Project's target branch from the default branch for a Run that starts from it, and its integration branch from that",
    () =>
      Effect.gen(function* () {
        const projectId = `${id}-target-project`
        const projectTaskId = `${id}-target-task`

        yield* run(
          Effect.gen(function* () {
            const db = yield* KitmanDb

            yield* db
              .insert(projects)
              .values({ id: projectId, workspaceId, name: '0.14.0', status: 'active', targetBranch: 'release/next' })
            yield* seedTask(db, {
              id: projectTaskId,
              workspaceId,
              teamId: `${id}-team`,
              key: 'ENG',
              number: 3,
              title: 'Release work'
            })
            yield* db.update(tasks).set({ missionId: projectId }).where(eq(tasks.id, projectTaskId))
          })
        )

        const { lease } = yield* run(orchestrate(planner, { taskId: projectTaskId }))

        const made = yield* run(
          Effect.flatMap(HostEffects, effects => effects.integrationBranch(lease, undefined, true))
        )

        expect(made).toEqual({ repoBindingId, branch: 'release/next', revision: 'main-1', created: true })

        const integration = yield* run(Effect.flatMap(HostEffects, effects => effects.integrationBranch(lease)))

        expect(integration).toEqual({
          repoBindingId,
          branch: 'kitman/ENG-3/integration',
          revision: 'main-1',
          created: true
        })

        const target = yield* run(Effect.flatMap(ProgramRunStore, store => store.integrationTarget(lease, undefined)))

        expect(target).toMatchObject({ sourceBranch: 'kitman/ENG-3/integration', targetBranch: 'release/next' })

        // A ticket's other repository gets the target branch too, made first from its own default branch.
        const otherRepoBindingId = `${id}-target-other-repo`

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db.insert(repoBindings).values({
              id: otherRepoBindingId,
              workspaceId,
              teamId: `${id}-team`,
              provider: 'gitlab',
              host: 'gitlab.com',
              owner: `acme-${id}`,
              name: 'web',
              defaultTargetBranch: 'trunk',
              createdAt: toDate(wallClockMillis()),
              updatedAt: toDate(wallClockMillis())
            })
          )
        )

        const elsewhere = yield* run(
          Effect.flatMap(ProgramRunStore, store => store.integrationTarget(lease, otherRepoBindingId))
        )

        expect(elsewhere).toMatchObject({
          repository: { repoBindingId: otherRepoBindingId },
          sourceBranch: 'kitman/ENG-3/integration',
          targetBranch: 'release/next',
          madeFirst: [{ branch: 'release/next', from: 'trunk' }]
        })

        // Its delivery there goes back into the target branch it was made from.
        const delivery = yield* run(
          Effect.flatMap(ProgramRunStore, store =>
            store.branchChangeRequestTarget(lease, {
              source: 'kitman/ENG-3/integration',
              repoBindingId: otherRepoBindingId
            })
          )
        )

        expect(delivery).toMatchObject({
          repository: { repoBindingId: otherRepoBindingId },
          sourceBranch: 'kitman/ENG-3/integration',
          targetBranch: 'release/next'
        })
      })
  )

  it.effect("never hands a Run its Mission's integration branch without the default branch's recent work", () =>
    Effect.gen(function* () {
      const missionId = `${id}-behind-mission`
      const missionTaskId = `${id}-behind-task`
      const branch = 'integration/behind'
      const defaultHead = host.branches.get('main') ?? 'main-1'

      yield* run(
        Effect.gen(function* () {
          const db = yield* KitmanDb

          yield* db
            .insert(projects)
            .values({ id: missionId, workspaceId, name: 'Behind', status: 'active', targetBranch: branch })
          yield* seedTask(db, {
            id: missionTaskId,
            workspaceId,
            teamId: `${id}-team`,
            key: 'ENG',
            number: 1709,
            title: 'Work on a branch left behind'
          })
          yield* db.update(tasks).set({ missionId }).where(eq(tasks.id, missionTaskId))
        })
      )

      host.parents.set('behind-work', [defaultHead])
      host.parents.set('main-recent', [defaultHead])
      host.branches.set(branch, 'behind-work')
      host.branches.set('main', 'main-recent')

      yield* Effect.gen(function* () {
        const { lease } = yield* run(orchestrate(planner, { taskId: missionTaskId }))

        // The Step may also hold the Run back until the branch is synced, so only a revision it hands over is judged.
        const handed = yield* run(
          Effect.flatMap(HostEffects, effects => effects.integrationBranch(lease, undefined, true)).pipe(Effect.option)
        )

        const lacking = Option.toArray(handed).filter(({ revision }) => !host.descends(revision, 'main-recent'))

        expect(lacking).toEqual([])
      }).pipe(Effect.ensuring(Effect.sync(() => host.branches.set('main', defaultHead))))
    })
  )

  describe("work that starts from a Mission's branch its base has moved past", () => {
    let number = 1710

    /** An active Mission whose branch lacks the default branch's work, with a Task in it. */
    const leftBehind = (branch: string, taskTarget?: string) =>
      Effect.gen(function* () {
        const missionId = createId()
        const missionTaskId = createId()

        yield* run(
          Effect.gen(function* () {
            const db = yield* KitmanDb

            yield* db
              .insert(projects)
              .values({ id: missionId, workspaceId, name: branch, status: 'active', targetBranch: branch })
            yield* seedTask(db, {
              id: missionTaskId,
              workspaceId,
              teamId,
              key: 'ENG',
              number: ++number,
              title: 'Work on a branch left behind'
            })
            yield* db
              .update(tasks)
              .set({ missionId, ...(taskTarget === undefined ? undefined : { targetBranch: taskTarget }) })
              .where(eq(tasks.id, missionTaskId))
          })
        )

        host.branches.set(branch, `${branch}-old`)

        return missionTaskId
      })

    const start = (lease: ProgramLease, repository?: string, base?: boolean) =>
      run(
        Effect.flatMap(HostEffects, effects => effects.integrationBranch(lease, repository, base)).pipe(Effect.result)
      )

    const held = (branch: string, base: string) => ({
      failure: { message: expect.stringContaining(`${branch} is behind ${base}`) }
    })

    it.effect('holds a Run given the branch as `branch` until it is up to date', () =>
      Effect.gen(function* () {
        const branch = 'integration/given'
        yield* leftBehind(branch)
        const { lease } = yield* run(orchestrate(builder, { input: { branch } }))

        expect(yield* start(lease, undefined, true)).toMatchObject(held(branch, 'main'))

        host.parents.set('given-synced', [`${branch}-old`, host.branches.get('main') ?? ''])
        host.branches.set(branch, 'given-synced')

        expect(yield* start(lease, undefined, true)).toMatchObject({ success: { branch, revision: 'given-synced' } })
      })
    )

    it.effect("makes no plan's integration branch from it, in its own repository or another", () =>
      Effect.gen(function* () {
        const branch = 'integration/planned'
        const other = `${id}-target-behind-repo`
        const missionTaskId = yield* leftBehind(branch)
        host.branches.set('trunk', 'trunk-1')

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db.insert(repoBindings).values({
              id: other,
              workspaceId,
              teamId,
              provider: 'gitlab',
              host: 'gitlab.com',
              owner: `acme-${id}`,
              name: 'behind-web',
              defaultTargetBranch: 'trunk',
              createdAt: toDate(wallClockMillis()),
              updatedAt: toDate(wallClockMillis())
            })
          )
        )

        const { lease } = yield* run(orchestrate(planner, { taskId: missionTaskId }))
        const given = yield* run(orchestrate(planner, { input: { branch } }))

        expect(yield* start(lease)).toMatchObject(held(branch, 'main'))
        expect(yield* start(lease, other)).toMatchObject(held(branch, 'trunk'))
        expect(yield* start(given.lease)).toMatchObject(held(branch, 'main'))
        expect([...host.branches.keys()].filter(name => name.includes(given.runId))).toEqual([])

        host.parents.set('planned-synced', [
          `${branch}-old`,
          host.branches.get('main') ?? '',
          host.branches.get('trunk') ?? ''
        ])
        host.branches.set(branch, 'planned-synced')

        expect(yield* start(lease, other)).toMatchObject({ success: { revision: 'planned-synced' } })
      })
    )

    it.effect("holds no Run that starts from its Task's own branch, such as a maintenance line", () =>
      Effect.gen(function* () {
        const missionTaskId = yield* leftBehind('integration/unrelated', 'release/1.x')
        host.branches.set('release/1.x', 'maintained-1')
        const { lease } = yield* run(orchestrate(planner, { taskId: missionTaskId }))

        expect(yield* start(lease, undefined, true)).toMatchObject({
          success: { branch: 'release/1.x', revision: 'maintained-1' }
        })
      })
    )
  })

  it.effect("integrates a taskless plan's other repositories on its Mission's target branch, made there first", () =>
    Effect.gen(function* () {
      const other = `${id}-target-mission-repo`
      const { runId, lease } = yield* run(orchestrate(planner))

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          Effect.gen(function* () {
            yield* db
              .update(runs)
              .set({ baseBranch: 'integration/inbox', baseBranchLayer: 'mission' })
              .where(eq(runs.id, runId))
            yield* db.insert(repoBindings).values({
              id: other,
              workspaceId,
              teamId: `${id}-team`,
              provider: 'gitlab',
              host: 'gitlab.com',
              owner: `acme-${id}`,
              name: 'mission-web',
              defaultTargetBranch: 'trunk',
              createdAt: toDate(wallClockMillis()),
              updatedAt: toDate(wallClockMillis())
            })
          })
        )
      )

      const target = (repository?: string, base?: boolean) =>
        run(Effect.flatMap(ProgramRunStore, store => store.integrationTarget(lease, repository, base)))

      // Kitman makes the Mission's branch before the Run's first Step, from the default branch.
      expect(yield* target(undefined, true)).toMatchObject({ sourceBranch: 'integration/inbox', targetBranch: 'main' })
      expect(yield* target()).toMatchObject({
        sourceBranch: `kitman/${runId}/integration`,
        targetBranch: 'integration/inbox'
      })
      expect(yield* target(other)).toMatchObject({
        targetBranch: 'integration/inbox',
        madeFirst: [{ branch: 'integration/inbox', from: 'trunk' }]
      })
    })
  )

  it.effect("makes a Milestone's target branch from its Project's, which it makes first from the default branch", () =>
    Effect.gen(function* () {
      const projectId = `${id}-milestone-project`
      const milestoneId = `${id}-milestone`
      const milestoneTaskId = `${id}-milestone-task`

      yield* run(
        Effect.gen(function* () {
          const db = yield* KitmanDb

          yield* db
            .insert(projects)
            .values({ id: projectId, workspaceId, name: '0.15.0', status: 'active', targetBranch: 'release/0.15' })
          yield* db.insert(milestones).values({
            id: milestoneId,
            missionId: projectId,
            name: 'First cut',
            position: 0,
            targetBranch: 'release/0.15-m1'
          })
          yield* seedTask(db, {
            id: milestoneTaskId,
            workspaceId,
            teamId: `${id}-team`,
            key: 'ENG',
            number: 4,
            title: 'Milestone work'
          })
          yield* db.update(tasks).set({ missionId: projectId, milestoneId }).where(eq(tasks.id, milestoneTaskId))
        })
      )

      const { lease } = yield* run(orchestrate(planner, { taskId: milestoneTaskId }))

      const target = yield* run(
        Effect.flatMap(ProgramRunStore, store => store.integrationTarget(lease, undefined, true))
      )

      expect(target).toMatchObject({
        sourceBranch: 'release/0.15-m1',
        targetBranch: 'release/0.15',
        madeFirst: [{ branch: 'release/0.15', from: 'main' }]
      })

      // The fake forge refuses a branch made from one that is missing, so the Project's is made first.
      const made = yield* run(Effect.flatMap(HostEffects, effects => effects.integrationBranch(lease, undefined, true)))

      expect(made).toEqual({ repoBindingId, branch: 'release/0.15-m1', revision: 'main-1', created: true })
    })
  )

  it.effect(
    "makes a Task's branch that is its Milestone's from the Project's, and nothing beneath a branch that exists",
    () =>
      Effect.gen(function* () {
        const projectId = `${id}-named-project`
        const milestoneId = `${id}-named-milestone`
        const namingTaskId = `${id}-naming-task`

        yield* run(
          Effect.gen(function* () {
            const db = yield* KitmanDb

            yield* db
              .insert(projects)
              .values({ id: projectId, workspaceId, name: '0.18.0', status: 'active', targetBranch: 'release/0.18' })
            yield* db.insert(milestones).values({
              id: milestoneId,
              missionId: projectId,
              name: 'Cut',
              position: 0,
              targetBranch: 'release/0.18-m1'
            })
            yield* seedTask(db, {
              id: namingTaskId,
              workspaceId,
              teamId: `${id}-team`,
              key: 'ENG',
              number: 5,
              title: "Names its Milestone's branch"
            })
            yield* db
              .update(tasks)
              .set({ missionId: projectId, milestoneId, targetBranch: 'release/0.18-m1' })
              .where(eq(tasks.id, namingTaskId))
          })
        )

        const { lease } = yield* run(orchestrate(planner, { taskId: namingTaskId }))

        const target = yield* run(
          Effect.flatMap(ProgramRunStore, store => store.integrationTarget(lease, undefined, true))
        )

        expect(target).toMatchObject({
          sourceBranch: 'release/0.18-m1',
          targetBranch: 'release/0.18',
          madeFirst: [{ branch: 'release/0.18', from: 'main' }]
        })

        // The Milestone's branch exists, so the Project's, which this Run never uses, is not made.
        host.branches.set('release/0.18-m1', 'release-0.18-m1-1')

        const made = yield* run(
          Effect.flatMap(HostEffects, effects => effects.integrationBranch(lease, undefined, true))
        )

        expect(made).toEqual({
          repoBindingId,
          branch: 'release/0.18-m1',
          revision: 'release-0.18-m1-1',
          created: false
        })
        expect(host.branches.has('release/0.18')).toBe(false)
      })
  )

  it.effect("makes only the layers beneath a Run's own `branch` before it, from the next layer's", () =>
    Effect.gen(function* () {
      const projectId = `${id}-input-project`
      const milestoneId = `${id}-input-milestone`
      const layeredTaskId = `${id}-input-task`

      yield* run(
        Effect.gen(function* () {
          const db = yield* KitmanDb

          yield* db
            .insert(projects)
            .values({ id: projectId, workspaceId, name: '0.19.0', status: 'active', targetBranch: 'release/0.19' })
          yield* db.insert(milestones).values({
            id: milestoneId,
            missionId: projectId,
            name: 'Cut',
            position: 0,
            targetBranch: 'release/0.19-m1'
          })
          yield* seedTask(db, {
            id: layeredTaskId,
            workspaceId,
            teamId: `${id}-team`,
            key: 'ENG',
            number: 6,
            title: 'Every layer named'
          })
          yield* db
            .update(tasks)
            .set({ missionId: projectId, milestoneId, targetBranch: 'release/1.x' })
            .where(eq(tasks.id, layeredTaskId))
        })
      )

      const targetOf = (branch: string) =>
        Effect.gen(function* () {
          const { lease } = yield* run(orchestrate(planner, { taskId: layeredTaskId, input: { branch } }))

          return yield* run(Effect.flatMap(ProgramRunStore, store => store.integrationTarget(lease, undefined, true)))
        })

      // The Project's branch is made from the default branch, with no layer above it made first.
      const ofProject = yield* targetOf('release/0.19')

      expect(ofProject).toMatchObject({ sourceBranch: 'release/0.19', targetBranch: 'main' })
      expect(ofProject).not.toHaveProperty('madeFirst')

      // The Milestone's needs only the Project's first, not the Task's own above it.
      expect(yield* targetOf('release/0.19-m1')).toMatchObject({
        sourceBranch: 'release/0.19-m1',
        targetBranch: 'release/0.19',
        madeFirst: [{ branch: 'release/0.19', from: 'main' }]
      })
    })
  )

  it.effect('merges a ChangeRequest once per Step, and reports a conflict without merging', () =>
    Effect.gen(function* () {
      const builds = yield* build()
      const opened = yield* run(openChangeRequest(builds.lease, 'change-request', 'Evidence'))
      const { runId, lease } = yield* plan()

      const merge = (step: string) =>
        run(Effect.flatMap(HostEffects, effects => effects.merge(lease, { step, changeRequestId: opened?.id ?? '' })))

      const status = () =>
        run(
          Effect.flatMap(KitmanDb, db =>
            db
              .select({ status: changeRequests.status })
              .from(changeRequests)
              .where(eq(changeRequests.id, opened?.id ?? ''))
          )
        ).pipe(Effect.map(([row]) => row?.status))

      host.conflicting.add(opened?.number ?? '')

      expect(yield* merge('merge:api')).toEqual({ status: 'conflict' })
      expect(yield* status()).toBe('open')

      host.conflicting.clear()
      const merged = yield* merge('merge:api:2')

      expect(merged).toEqual({ status: 'merged', revision: `develop-merged-${opened?.number}` })
      expect(yield* status()).toBe('merged')
      expect(yield* merge('merge:api:2')).toEqual(merged)
      expect(yield* run(effectsOf(runId))).toEqual([{ state: 'confirmed_applied' }, { state: 'confirmed_applied' }])
    })
  )

  // KIT-369: a person may fix the ChangeRequest by hand days after its merge failed, and then resume the Run.
  it.effect('merges again a Step whose merge failed more than a day before its Run was resumed', () =>
    Effect.gen(function* () {
      const builds = yield* build()
      const opened = yield* run(openChangeRequest(builds.lease, 'change-request', 'Evidence'))
      const { runId, lease } = yield* plan()
      const step = 'merge:resumed'

      const merge = run(
        Effect.exit(
          Effect.flatMap(HostEffects, effects => effects.merge(lease, { step, changeRequestId: opened?.id ?? '' }))
        )
      )

      const ofStep = and(eq(externalEffects.runId, runId), eq(externalEffects.stepKey, step))
      const now = toDate(wallClockMillis())

      host.behaviour.refuseMerge = true
      expect(Exit.isFailure(yield* merge)).toBe(true)
      host.behaviour.refuseMerge = false

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .update(externalEffects)
            .set({ availableAt: toDate(now.getTime() - 2 * day), executeBy: toDate(now.getTime() - day) })
            .where(ofStep)
        )
      )

      const expired = yield* merge

      expect(Exit.isFailure(expired) && Cause.squash(expired.cause)).toMatchObject({
        code: 'EXTERNAL_EFFECT_DEADLINE_EXPIRED'
      })

      yield* run(Effect.flatMap(KitmanDb, db => renewEffectWindows(db, runId, 'merge_change_request', [step], now)))

      expect(yield* merge).toEqual(Exit.succeed({ status: 'merged', revision: `develop-merged-${opened?.number}` }))
    })
  )

  // KIT-1060: GitLab merged a ticket's ChangeRequest and still answered the merge call with 403.
  it.effect('takes a merge the forge made and then refused with 403 or 405 as merged', () =>
    Effect.gen(function* () {
      for (const status of [403, 405]) {
        const builds = yield* build()
        const opened = yield* run(openChangeRequest(builds.lease, 'change-request', 'Evidence'))
        const { lease } = yield* plan()
        const number = opened?.number ?? ''

        host.behaviour.refuseLandedMerge = status

        const merged = yield* run(
          Effect.exit(
            Effect.flatMap(HostEffects, effects =>
              effects.merge(lease, { step: `merge:landed:${status}`, changeRequestId: opened?.id ?? '' })
            )
          )
        )

        host.behaviour.refuseLandedMerge = undefined

        expect(merged).toEqual(Exit.succeed({ status: 'merged', revision: host.merged.get(number) }))
        expect(
          yield* run(
            Effect.flatMap(KitmanDb, db =>
              db
                .select({ status: changeRequests.status })
                .from(changeRequests)
                .where(eq(changeRequests.id, opened?.id ?? ''))
            )
          )
        ).toEqual([{ status: 'merged' }])
      }
    })
  )

  it.effect('fails a merge the forge refused with 403 or 405 and did not make, with its refusal', () =>
    Effect.gen(function* () {
      for (const status of [403, 405]) {
        const builds = yield* build()
        const opened = yield* run(openChangeRequest(builds.lease, 'change-request', 'Evidence'))
        const { lease } = yield* plan()

        host.behaviour.refuseMergeWith = status

        const refused = yield* run(
          Effect.flip(
            Effect.flatMap(HostEffects, effects =>
              effects.merge(lease, { step: `merge:refused:${status}`, changeRequestId: opened?.id ?? '' })
            )
          )
        )

        host.behaviour.refuseMergeWith = undefined

        expect(refused.message).toContain(`GITLAB_HTTP_${status}`)
        expect(refused).not.toMatchObject({ code: 'effect_unconfirmed' })
        expect(host.merged.has(opened?.number ?? '')).toBe(false)
      }
    })
  )

  it.effect('leaves a refused merge unconfirmed while it cannot read whether the forge made it', () =>
    Effect.gen(function* () {
      const builds = yield* build()
      const opened = yield* run(openChangeRequest(builds.lease, 'change-request', 'Evidence'))
      const { lease } = yield* plan()

      host.behaviour.refuseLandedMerge = 403
      host.behaviour.unreadableMerge = true

      const merge = Effect.flatMap(HostEffects, effects =>
        effects.merge(lease, { step: 'merge:unread', changeRequestId: opened?.id ?? '' })
      )

      const unread = yield* run(Effect.flip(merge))

      host.behaviour.refuseLandedMerge = undefined
      host.behaviour.unreadableMerge = false

      expect(unread).toMatchObject({ code: 'effect_unconfirmed', recordedUnknown: true })
      expect(yield* run(merge)).toEqual({ status: 'merged', revision: host.merged.get(opened?.number ?? '') })
    })
  )

  it.effect('merges only the head that was checked, reporting one pushed since as moved', () =>
    Effect.gen(function* () {
      const builds = yield* build()
      const opened = yield* run(openChangeRequest(builds.lease, 'change-request', 'Evidence'))
      const { lease } = yield* plan()
      const number = opened?.number ?? ''

      const merge = (step: string, head: string) =>
        run(
          Effect.flatMap(HostEffects, effects =>
            effects.merge(lease, { step, changeRequestId: opened?.id ?? '', head })
          )
        )

      host.pipelines.set(number, { head: 'h2', jobs: [] })

      expect(yield* merge('merge:checked', 'h1')).toEqual({ status: 'moved', head: 'h2' })
      expect(host.merged.has(number)).toBe(false)
      expect(yield* merge('merge:checked:2', 'h2')).toEqual({ status: 'merged', revision: `develop-merged-${number}` })
    })
  )

  it.effect('reports a merge it finds of a head pushed since the one that was checked as moved', () =>
    Effect.gen(function* () {
      const builds = yield* build()
      const opened = yield* run(openChangeRequest(builds.lease, 'change-request', 'Evidence'))
      const { lease } = yield* plan()
      const number = opened?.number ?? ''

      const merge = Effect.flatMap(HostEffects, effects =>
        effects.merge(lease, { step: 'merge:found', changeRequestId: opened?.id ?? '', head: 'h1' })
      )

      host.pipelines.set(number, { head: 'h1', jobs: [] })
      host.behaviour.loseResponse = true
      expect(yield* run(Effect.flip(merge))).toMatchObject({ code: 'effect_unconfirmed' })
      host.behaviour.loseResponse = false

      // A person pushes h2 and merges it before the Step tries again.
      host.pipelines.set(number, { head: 'h2', jobs: [] })
      host.merged.set(number, 'merged-by-hand')

      expect(yield* run(merge)).toEqual({ status: 'moved', head: 'h2' })
    })
  )

  it.effect(
    'delivers the integration branch to its base as one ChangeRequest per repository, owned by the plan’s Task',
    () =>
      Effect.gen(function* () {
        const { lease } = yield* plan()
        const before = host.opened.length

        const deliver = Effect.flatMap(HostEffects, effects =>
          effects.perform(lease, {
            step: `deliver:${repoBindingId}`,
            effect: { kind: 'change_request', title: 'Single sign-on', body: 'Merged: api', integration: repoBindingId }
          })
        )

        const first = yield* run(deliver)

        expect(yield* run(deliver)).toEqual(first)
        expect(host.opened.slice(before)).toMatchObject([
          { sourceBranch: 'kitman/ENG-1/integration', targetBranch: 'develop' }
        ])

        const [recorded] = yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .select()
              .from(changeRequests)
              .where(eq(changeRequests.id, first?.id ?? ''))
          )
        )

        expect(recorded).toMatchObject({ targetBranch: 'develop' })
        expect(yield* linkedTasks(first?.id ?? '')).toEqual([taskId])
      })
  )

  it.effect("completes a plan ticket's Task once the plan's delivery takes its merge on to the default branch", () =>
    Effect.gen(function* () {
      const planned = yield* run(orchestrate(planner, { taskId }))
      const ticket = yield* newTask()
      const built = yield* run(orchestrate(builder, { input: { branch: 'kitman/ENG-1/integration' }, taskId: ticket }))

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.update(runs).set({ parentRunId: planned.runId }).where(eq(runs.id, built.runId))
        )
      )

      const merge = (step: string, changeRequest: string) =>
        run(
          Effect.flatMap(HostEffects, effects => effects.merge(planned.lease, { step, changeRequestId: changeRequest }))
        )

      const stateOf = () =>
        run(
          Effect.flatMap(KitmanDb, db =>
            db.select({ category: tasks.stateCategory }).from(tasks).where(eq(tasks.id, ticket))
          )
        ).pipe(Effect.map(([row]) => row?.category))

      const opened = yield* run(openChangeRequest(built.lease, 'change-request', 'Evidence'))

      expect(host.opened.at(-1)).toMatchObject({ targetBranch: 'kitman/ENG-1/integration' })
      expect(yield* merge('merge:ticket', opened?.id ?? '')).toMatchObject({ status: 'merged' })
      expect(yield* stateOf()).not.toBe('completed')

      const delivered = yield* run(
        Effect.flatMap(HostEffects, effects =>
          effects.perform(planned.lease, {
            step: `deliver:${repoBindingId}`,
            effect: { kind: 'change_request', title: 'Single sign-on', body: 'Merged: api', integration: repoBindingId }
          })
        )
      )

      expect(yield* linkedTasks(delivered?.id ?? '')).toEqual(expect.arrayContaining([taskId, ticket]))

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          Effect.gen(function* () {
            const [planTask] = yield* db.select({ missionId: tasks.missionId }).from(tasks).where(eq(tasks.id, taskId))

            if (planTask?.missionId == null) return

            yield* db.update(tasks).set({ missionId: planTask.missionId }).where(eq(tasks.id, ticket))
            yield* db.insert(missionDeliveryGrants).values({
              id: createId(),
              workspaceId,
              missionId: planTask.missionId,
              ceiling: 'merge',
              grantedByUserId: 'user-1',
              grantedAt: toDate(wallClockMillis())
            })
          })
        )
      )
      expect(yield* merge('merge:delivery', delivered?.id ?? '')).toMatchObject({ status: 'merged' })
      expect(yield* stateOf()).toBe('completed')
    })
  )

  const publish = (lease: ProgramLease, step: string) =>
    Effect.flatMap(HostEffects, effects =>
      effects.release(lease, { step, tag: `v1.4.0-${step}`, title: 'Release 1.4.0', notes: '- Faster totals' })
    )

  it.effect('tags the base branch head and publishes once per Run and Step, even when the answer was lost', () =>
    Effect.gen(function* () {
      const { runId, lease } = yield* run(orchestrate(releaser, { input: { branch: 'develop' } }))
      const before = host.released.length
      const head = host.branches.get('develop')

      host.behaviour.loseResponse = true
      const lost = yield* run(Effect.flip(publish(lease, 'tag')))
      host.behaviour.loseResponse = false

      expect(lost instanceof ApplicationError && lost.code).toBe('effect_unconfirmed')

      const published = yield* run(publish(lease, 'tag'))

      expect(published).toEqual({
        tag: 'v1.4.0-tag',
        revision: head,
        url: 'https://gitlab.com/acme/platform/-/releases/v1.4.0-tag'
      })
      expect(yield* run(publish(lease, 'tag'))).toEqual(published)
      expect(host.released.slice(before)).toHaveLength(1)
      expect(yield* run(effectsOf(runId))).toEqual([{ state: 'confirmed_applied' }])
    })
  )

  it.effect('leaves one Release record per tag it cuts, and records release.published for it once', () =>
    Effect.gen(function* () {
      const { runId, lease } = yield* run(orchestrate(releaser, { input: { branch: 'develop' } }))
      const head = host.branches.get('develop')

      const cut = (step: string) =>
        Effect.flatMap(HostEffects, effects =>
          effects.release(lease, {
            step,
            tag: 'v2.0.0-rc.1',
            title: 'Release 2.0.0-rc.1',
            notes: '- Release records',
            previousTag: 'v1.9.0'
          })
        )

      yield* run(cut('cut'))
      yield* run(cut('cut'))

      const recorded = yield* run(
        Effect.flatMap(KitmanDb, db => db.select().from(releaseRecords).where(eq(releaseRecords.runId, runId)))
      )

      expect(recorded).toEqual([
        expect.objectContaining({
          tag: 'v2.0.0-rc.1',
          version: '2.0.0-rc.1',
          prerelease: true,
          revision: head,
          branch: 'develop',
          previousTag: 'v1.9.0',
          notes: '- Release records',
          source: 'run',
          state: 'pending',
          squashed: false
        })
      ])
      expect(host.released.find(entry => entry.tag === 'v2.0.0-rc.1')).toMatchObject({ prerelease: true })

      const published = yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .select({ payload: eventLog.payloadJson })
            .from(eventLog)
            .where(and(eq(eventLog.eventType, 'release.published'), eq(eventLog.teamId, teamId)))
        )
      )

      expect(published.map(event => event.payload)).toContainEqual({
        releaseId: recorded[0]?.id,
        repoBindingId: recorded[0]?.repoBindingId,
        repository: `acme-${id}/platform`,
        tag: 'v2.0.0-rc.1',
        version: '2.0.0-rc.1',
        prerelease: true,
        revision: head,
        branch: 'develop',
        previousTag: 'v1.9.0'
      })
      expect(
        published.filter(event => RuntimeType.isJsonObject(event.payload) && event.payload.tag === 'v2.0.0-rc.1')
      ).toHaveLength(1)
    })
  )

  it.effect('records a landed Release on the branch it landed on, and whether the forge squashed it', () =>
    Effect.gen(function* () {
      const { runId, lease } = yield* run(orchestrate(releaser, { input: { branch: 'develop' } }))

      yield* run(
        Effect.flatMap(HostEffects, effects =>
          effects.release(lease, {
            step: 'landed',
            tag: 'v3.0.0',
            title: 'Release 3.0.0',
            notes: '- Landed',
            branch: 'main',
            squashed: true
          })
        )
      )

      const recorded = yield* run(
        Effect.flatMap(KitmanDb, db => db.select().from(releaseRecords).where(eq(releaseRecords.runId, runId)))
      )

      expect(recorded).toEqual([
        expect.objectContaining({ tag: 'v3.0.0', branch: 'main', squashed: true, adopted: false })
      ])
    })
  )

  it.effect("records a tag made by hand as the Run's Release, tagging and publishing nothing", () =>
    Effect.gen(function* () {
      const { runId, lease } = yield* run(orchestrate(releaser, { input: { branch: 'develop' } }))
      host.tags.set('v4.0.1', 'hand-tagged-1')
      const before = host.released.length

      const record = (step: string, tag: string, revision: string) =>
        Effect.flatMap(HostEffects, effects =>
          effects.recordRelease(lease, { step, tag, revision, title: tag, notes: 'Tagged by hand', branch: 'main' })
        )

      expect(yield* run(record('held', 'v4.0.1', 'hand-tagged-1'))).toEqual({
        tag: 'v4.0.1',
        revision: 'hand-tagged-1'
      })
      expect(yield* run(record('held', 'v4.0.1', 'hand-tagged-1'))).toEqual({
        tag: 'v4.0.1',
        revision: 'hand-tagged-1'
      })
      expect(host.released).toHaveLength(before)

      const recorded = yield* run(
        Effect.flatMap(KitmanDb, db => db.select().from(releaseRecords).where(eq(releaseRecords.runId, runId)))
      )

      expect(recorded).toEqual([
        expect.objectContaining({
          tag: 'v4.0.1',
          revision: 'hand-tagged-1',
          branch: 'main',
          notes: 'Tagged by hand',
          url: null,
          source: 'run',
          adopted: true
        })
      ])

      const missing = yield* run(Effect.flip(record('missing', 'v4.0.2', 'hand-tagged-1')))
      const elsewhere = yield* run(Effect.flip(record('elsewhere', 'v4.0.1', 'other-commit')))

      expect(missing).toMatchObject({ code: 'step_refused', message: expect.stringContaining('TAG_MISSING') })
      expect(elsewhere).toMatchObject({ code: 'step_refused', message: expect.stringContaining('TAG_ELSEWHERE') })
    })
  )

  it.effect(
    "records a tag a person released on the forge with its release's URL, title, notes and prerelease mark",
    () =>
      Effect.gen(function* () {
        const { runId, lease } = yield* run(orchestrate(releaser, { input: { branch: 'develop' } }))

        host.released.push({
          tag: 'v4.1.0',
          revision: 'hand-released-1',
          url: 'https://gitlab.com/acme/platform/-/releases/v4.1.0',
          title: 'Preview 4.1.0',
          notes: '- Shipped by hand',
          marker: 'a-person',
          prerelease: true
        })

        const recorded = yield* run(
          Effect.flatMap(HostEffects, effects =>
            effects.recordRelease(lease, {
              step: 'held',
              tag: 'v4.1.0',
              revision: 'hand-released-1',
              title: 'v4.1.0',
              notes: 'Tagged by hand'
            })
          )
        )

        expect(recorded).toEqual({
          tag: 'v4.1.0',
          revision: 'hand-released-1',
          url: 'https://gitlab.com/acme/platform/-/releases/v4.1.0'
        })

        const rows = yield* run(
          Effect.flatMap(KitmanDb, db => db.select().from(releaseRecords).where(eq(releaseRecords.runId, runId)))
        )

        expect(rows).toEqual([
          expect.objectContaining({
            tag: 'v4.1.0',
            url: recorded.url,
            title: 'Preview 4.1.0',
            notes: '- Shipped by hand',
            prerelease: true,
            branch: 'develop'
          })
        ])
      })
  )

  it.effect('preserves a Release a forge webhook already recorded when recordRelease adopts its tag', () =>
    Effect.gen(function* () {
      const { lease } = yield* run(orchestrate(releaser, { input: { branch: 'develop' } }))

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.transaction(tx =>
            recordReleaseIn(tx, {
              workspaceId,
              teamId: null,
              repoBindingId,
              tag: 'v4.2.0',
              title: 'Human release title',
              notes: '- Published by a person',
              url: 'https://github.com/acme/platform/releases/tag/v4.2.0',
              prerelease: true,
              publishedAt: toDate(wallClockMillis())
            })
          )
        )
      )

      host.tags.set('v4.2.0', 'webhook-tagged-1')

      expect(
        yield* run(
          Effect.flatMap(HostEffects, effects =>
            effects.recordRelease(lease, {
              step: 'held',
              tag: 'v4.2.0',
              revision: 'webhook-tagged-1',
              title: 'v4.2.0',
              notes: 'Fallback notes',
              branch: 'main'
            })
          )
        )
      ).toEqual({ tag: 'v4.2.0', revision: 'webhook-tagged-1' })

      const rows = yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .select()
            .from(releaseRecords)
            .where(and(eq(releaseRecords.repoBindingId, repoBindingId), eq(releaseRecords.tag, 'v4.2.0')))
        )
      )

      expect(rows).toEqual([
        expect.objectContaining({
          tag: 'v4.2.0',
          source: 'forge',
          adopted: true,
          runId: null,
          teamId: null,
          title: 'Human release title',
          notes: '- Published by a person',
          url: 'https://github.com/acme/platform/releases/tag/v4.2.0',
          prerelease: true,
          revision: 'webhook-tagged-1',
          branch: 'main'
        })
      ])
    })
  )

  it.effect('a forge effect left unconfirmed asks the program to wait, where a refusal fails its Step', () =>
    Effect.gen(function* () {
      const review = yield* run(orchestrate(reviewer))
      const built = yield* build()
      const release = yield* run(orchestrate(releaser, { input: { branch: 'develop' } }))

      host.behaviour.loseResponse = true
      const lostComment = yield* run(Effect.flip(post(review.lease, 'report', 'Kitman review: no findings.')))
      const lostChangeRequest = yield* run(Effect.flip(openChangeRequest(built.lease, 'change-request', 'Evidence')))
      const lostRelease = yield* run(Effect.flip(publish(release.lease, 'tag')))
      host.behaviour.loseResponse = false

      host.behaviour.unavailable = true
      const unavailable = yield* run(Effect.flip(post(review.lease, 'summary', 'Kitman review: 1 finding.')))
      host.behaviour.unavailable = false

      host.behaviour.refuse = true
      const rejected = yield* run(Effect.flip(post(review.lease, 'rejected', 'Kitman review: 2 findings.')))
      host.behaviour.refuse = false

      const elsewhere = yield* run(
        Effect.flip(
          Effect.flatMap(HostEffects, effects =>
            effects.perform(review.lease, {
              step: 'elsewhere',
              effect: { kind: 'post_comment', changeRequestId: 'elsewhere', body: 'hi' }
            })
          )
        )
      )

      expect(
        [lostComment, lostChangeRequest, lostRelease, unavailable].map(
          error => error instanceof ApplicationError && error.code
        )
      ).toEqual(['effect_unconfirmed', 'effect_unconfirmed', 'effect_unconfirmed', 'effect_unconfirmed'])
      expect(rejected).toMatchObject({ code: 'step_refused', message: expect.stringContaining('GITLAB_HTTP_403') })
      expect([rejected, elsewhere].map(refusedStep)).toEqual([true, true])
    })
  )

  it.effect('a ChangeRequest whose lookup GitLab answers with 503 or 429 waits for GitLab, not failing its Step', () =>
    Effect.gen(function* () {
      const built = yield* build()

      host.behaviour.lookupStatus = 503
      const down = yield* run(Effect.flip(openChangeRequest(built.lease, 'change-request', 'Evidence')))
      host.behaviour.lookupStatus = 429
      const limited = yield* run(Effect.flip(openChangeRequest(built.lease, 'rate-limited', 'Evidence')))
      host.behaviour.lookupStatus = undefined

      expect([down, limited]).toMatchObject([
        { code: 'effect_unconfirmed', recordedUnknown: true },
        { code: 'effect_unconfirmed', recordedUnknown: true }
      ])
    })
  )

  it.effect('every read and write of the forge waits for one that is down, and still fails on its refusal', () =>
    Effect.gen(function* () {
      const reads = (yield* run(orchestrate(conductor))).lease
      const merges = (yield* run(orchestrate(planner))).lease
      const branches = (yield* run(orchestrate(lander))).lease
      const approves = (yield* run(orchestrate(approver))).lease

      const tidies = yield* run(orchestrate(tidier, { input: { revision: 'abc1234' } }))
      yield* run(openChangeRequest(tidies.lease, 'change-request', 'Batch'))

      type Ask = (effects: HostEffects['Service']) => Effect.Effect<unknown, Error>

      const asked = {
        pipelineStatus: effects => effects.pipelineStatus(reads, { changeRequestId }),
        branchPipeline: effects => effects.branchPipeline(reads, { branch: 'main' }),
        mergeQueue: effects => effects.mergeQueue(reads, { changeRequestId }),
        reviewThreads: effects => effects.reviewThreads(reads, { changeRequestId }),
        openChangeRequests: effects => effects.openChangeRequests(reads, { authors: ['renovate-bot'] }),
        ownChangeRequests: effects => effects.ownChangeRequests(tidies.lease),
        integrationBranch: effects => effects.integrationBranch(merges),
        branch: effects => effects.branch(branches, { branch: 'release/down' }),
        enqueue: effects => effects.enqueue(merges, { step: 'enqueue', changeRequestId, head: 'abc' }),
        dequeue: effects => effects.dequeue(merges, { step: 'dequeue', changeRequestId }),
        closeChangeRequest: effects =>
          effects.closeChangeRequest(merges, { step: 'close', number: '123', head: 'abc', note: 'Landed' }),
        rerunPipeline: effects => effects.rerunPipeline(merges, { step: 'rerun', changeRequestId }),
        approveChangeRequest: effects =>
          effects.approveChangeRequest(approves, {
            step: 'approve',
            changeRequestId,
            head: 'a'.repeat(40),
            summary: 'No findings.'
          })
      } satisfies Record<string, Ask>

      const failures = (down: Error) =>
        Effect.gen(function* () {
          host.behaviour.down = down

          const failed = yield* Effect.forEach(Object.entries<Ask>(asked), ([name, ask]) =>
            Effect.map(run(Effect.flip(Effect.asVoid(Effect.flatMap(HostEffects, ask)))), error => [
              name,
              'code' in error ? error.code : error.message
            ])
          ).pipe(Effect.ensuring(Effect.sync(() => void (host.behaviour.down = undefined))))

          return Object.fromEntries(failed)
        })

      const all = (code: string) => Object.fromEntries(Object.keys(asked).map(name => [name, code]))

      expect(yield* failures(new ForgeProviderError('GITLAB_HTTP_502', 'GitLab answered 502'))).toEqual(
        all('effect_unconfirmed')
      )
      expect(
        yield* failures(
          Object.assign(new Error('GitLab token refresh got no answer'), { status: 503, code: 'forge_unavailable' })
        )
      ).toEqual(all('effect_unconfirmed'))
      expect(yield* failures(new ForgeProviderError('GITLAB_HTTP_404', 'GitLab answered 404'))).toEqual(
        all('GITLAB_HTTP_404')
      )
    })
  )

  it.effect('a post looked up while GitLab is down is retried once it is back, not made twice', () =>
    Effect.gen(function* () {
      const { runId, lease } = yield* run(orchestrate(reviewer))
      const before = host.posted.length
      const attempt = run(Effect.exit(post(lease, 'outage', 'Kitman review: 1 finding.')))

      host.behaviour.loseResponse = true
      const lost = yield* attempt
      host.behaviour.loseResponse = false

      host.behaviour.unavailable = true
      const lookedUpWhileDown = yield* attempt
      const whileReconciling = yield* attempt
      host.behaviour.unavailable = false

      expect(
        [lost, lookedUpWhileDown, whileReconciling].map(exit => Exit.isFailure(exit) && Cause.squash(exit.cause))
      ).toMatchObject([
        { code: 'effect_unconfirmed', recordedUnknown: true },
        { code: 'effect_unconfirmed', recordedUnknown: false },
        { code: 'effect_unconfirmed', recordedUnknown: false }
      ])

      // The program waits longer than the reconcile's 30-second reservation before it asks again.
      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .update(effectReservations)
            .set({ expiresAt: toDate(wallClockMillis() - 1_000) })
            .where(
              inArray(
                effectReservations.externalEffectId,
                db.select({ id: externalEffects.id }).from(externalEffects).where(eq(externalEffects.runId, runId))
              )
            )
        )
      )

      expect(Exit.isSuccess(yield* attempt)).toBe(true)
      expect(host.posted.slice(before)).toHaveLength(1)
      expect(yield* run(effectsOf(runId))).toEqual([{ state: 'confirmed_applied' }])
    })
  )

  it.effect(
    "reads a ChangeRequest's pipeline with failed jobs' log tails, else a reported result, and its open threads",
    () =>
      Effect.gen(function* () {
        const { runId, lease } = yield* run(orchestrate(conductor))

        const read = Effect.flatMap(HostEffects, effects => effects.pipelineStatus(lease, { changeRequestId }))

        yield* run(profileRead(runId, []))
        host.pipelines.set('123', {
          head: 'abc1234',
          jobs: [
            { name: 'build', status: 'success' },
            { name: 'test', status: 'failed', url: 'https://gitlab.com/acme/platform/-/jobs/9', logTail: 'FAIL x.test' }
          ]
        })
        host.commitChecks.set(host.branches.get('main') ?? '', [{ name: 'test', status: 'failed' }])
        expect(yield* run(read)).toEqual({
          head: 'abc1234',
          status: 'failed',
          source: 'forge',
          jobs: [
            { name: 'build', status: 'success' },
            { name: 'test', status: 'failed', url: 'https://gitlab.com/acme/platform/-/jobs/9', logTail: 'FAIL x.test' }
          ],
          // When it was read, so a wait since then ignores the state Events it superseded.
          readAt: expect.any(String),
          repository: repoBindingId,
          sourceBranch: 'fix/cache-key',
          targetBranch: 'main',
          // A failing pipeline carries the target's head and its checks, to tell the target's failure from its own.
          target: { branch: 'main', head: host.branches.get('main'), jobs: [{ name: 'test', status: 'failed' }] }
        })
        host.commitChecks.clear()

        // The forge ran nothing on this head; a pipeline run elsewhere reported its result.
        host.pipelines.set('123', { head: 'def5678', jobs: [] })
        expect(yield* run(read)).toEqual({
          head: 'def5678',
          status: 'none',
          source: 'forge',
          jobs: [],
          readAt: expect.any(String),
          repository: repoBindingId,
          sourceBranch: 'fix/cache-key',
          targetBranch: 'main'
        })

        // What the forge says of its merge state comes with the read, so a Loop syncs before it runs a pipeline.
        host.pipelines.set('123', { head: 'def5678', jobs: [], draft: true, conflicts: true, needsRebase: false })
        // With the target's head, so a Loop can tell a sync that did not settle it from a target that moved since.
        expect(yield* run(read)).toMatchObject({
          head: 'def5678',
          draft: true,
          conflicts: true,
          needsRebase: false,
          target: { branch: 'main', head: host.branches.get('main') }
        })
        // A branch behind its target comes with the target's head too, though the forge would merge it as it is.
        host.pipelines.set('123', { head: 'def5678', jobs: [], behind: true })
        expect(yield* run(read)).not.toHaveProperty('behind')
        expect(
          yield* run(
            Effect.flatMap(HostEffects, effects => effects.pipelineStatus(lease, { changeRequestId, behind: true }))
          )
        ).toMatchObject({ behind: true, target: { branch: 'main', head: host.branches.get('main') } })
        host.pipelines.set('123', { head: 'def5678', jobs: [] })

        yield* run(
          Effect.flatMap(EventService, service =>
            service.ingest({
              ingress: reportedPipelineIngress({
                workspaceId,
                teamId,
                changeRequestId,
                head: 'def5678',
                result: { status: 'success', jobs: [{ name: 'platform:verify-local', status: 'success' }] },
                actor: human,
                now: toDate(wallClockMillis())
              }),
              authorization: { workspaceId, teamId, actor: human, canWrite: true }
            })
          )
        )
        expect(yield* run(read)).toEqual({
          head: 'def5678',
          status: 'success',
          source: 'reported',
          jobs: [{ name: 'platform:verify-local', status: 'success' }],
          readAt: expect.any(String),
          repository: repoBindingId,
          sourceBranch: 'fix/cache-key',
          targetBranch: 'main'
        })

        host.reviews.set('123', [
          { id: 'd-1', path: 'src/a.ts', line: 4, comments: [{ author: 'ana', body: 'Name this better' }] }
        ])
        expect(
          yield* run(Effect.flatMap(HostEffects, effects => effects.reviewThreads(lease, { changeRequestId })))
        ).toEqual({
          threads: [{ id: 'd-1', path: 'src/a.ts', line: 4, comments: [{ author: 'ana', body: 'Name this better' }] }]
        })

        const denied = yield* run(orchestrate(reviewer))

        const refused = yield* run(
          Effect.flip(Effect.flatMap(HostEffects, effects => effects.pipelineStatus(denied.lease, { changeRequestId })))
        )

        expect(refused instanceof ApplicationError && refused.code).toBe('capability_denied')
      })
  )

  it.effect(
    "reads what a stopped landing waits on as its Mission's PM, leaving out what it may not or cannot read",
    () =>
      Effect.gen(function* () {
        const missionId = `${id}-landing-mission`
        const landedTaskId = `${id}-landing-task`
        const blockerId = `${id}-landing-blocker`
        const blockerNumber = taskNumber--
        const { runId, lease } = yield* run(orchestrate(conductor))
        const stranger = yield* run(orchestrate(conductor))

        yield* run(
          Effect.gen(function* () {
            const db = yield* KitmanDb
            const now = toDate(wallClockMillis())
            const key = 'ENG'

            yield* db.insert(projects).values({
              id: missionId,
              workspaceId,
              name: 'Landing',
              status: 'active',
              pmRunId: runId
            })
            yield* seedTask(db, { id: landedTaskId, workspaceId, teamId, key, number: taskNumber--, title: 'Lands' })
            yield* seedTask(db, { id: blockerId, workspaceId, teamId, key, number: blockerNumber, title: 'Fixes main' })
            yield* db.update(tasks).set({ missionId }).where(eq(tasks.id, landedTaskId))
            yield* db.update(runners).set({ reportedVersion: '0.186.0' }).where(eq(runners.id, runnerId))
            yield* db
              .update(runnerReplicas)
              .set({ lastHeartbeatAt: now, healthStatus: 'healthy' })
              .where(eq(runnerReplicas.id, replica))
          })
        )

        host.branches.set('fix/cache-key', 'c0ffee1')
        host.pipelines.set('123', { head: 'c0ffee1', jobs: [], behind: true })

        const read = (of: { readonly changeRequestId?: string; readonly blocker?: string }, as = lease) =>
          Effect.flatMap(HostEffects, effects => effects.landingGrounds(as, { missionId, taskId: landedTaskId, ...of }))

        expect(yield* run(read({ changeRequestId, blocker: `ENG-${blockerNumber}` }))).toEqual({
          readAt: expect.any(String),
          head: 'c0ffee1',
          baseHead: host.branches.get('main'),
          behind: true,
          runnerVersions: { oldest: '0.186.0', newest: '0.186.0' },
          blocker: { taskId: blockerId, done: false, closed: false, parked: false }
        })

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .update(tasks)
              .set({ stateId: seededStateId(teamId, 'Done'), stateCategory: 'completed' })
              .where(eq(tasks.id, blockerId))
          )
        )
        host.branches.delete('fix/cache-key')

        const later = yield* run(read({ changeRequestId, blocker: blockerId }))

        expect(later.blocker).toEqual({ taskId: blockerId, done: true, closed: true, parked: false })
        expect(later).not.toHaveProperty('head')

        const nowhere = yield* run(read({ changeRequestId: 'another', blocker: 'ENG-0' }))

        expect(nowhere).toEqual({
          readAt: expect.any(String),
          runnerVersions: { oldest: '0.186.0', newest: '0.186.0' }
        })

        const refused = yield* run(Effect.flip(read({ changeRequestId }, stranger.lease)))

        expect(refused instanceof ApplicationError && refused.code).toBe('not_the_pm')
      })
  )

  it.effect(
    'says whether the forge must pass its checks before a merge into the target, when asked and it can tell',
    () =>
      Effect.gen(function* () {
        const { lease } = yield* run(orchestrate(conductor))

        const read = run(
          Effect.flatMap(HostEffects, effects =>
            effects.pipelineStatus(lease, { changeRequestId, forgeChecksRequired: true })
          )
        )

        const unasked = run(Effect.flatMap(HostEffects, effects => effects.pipelineStatus(lease, { changeRequestId })))

        host.pipelines.set('123', { head: 'aaa0003', jobs: [] })
        host.requiresChecks.set('release/next', true)
        expect(yield* read).not.toHaveProperty('forgeChecksRequired')

        host.requiresChecks.set('main', true)
        expect(yield* read).toMatchObject({ forgeChecksRequired: true })
        expect(yield* unasked).not.toHaveProperty('forgeChecksRequired')

        host.behaviour.unreadRules = true
        expect(yield* read).not.toHaveProperty('forgeChecksRequired')
        host.behaviour.unreadRules = false

        host.requiresChecks.set('main', false)
        expect(yield* read).toMatchObject({ forgeChecksRequired: false })
        host.requiresChecks.clear()
      })
  )

  it.effect(
    "says which of a failing pipeline's checks the target does not require and which commits lack a sign-off",
    () =>
      Effect.gen(function* () {
        const { lease } = yield* run(orchestrate(conductor))
        const read = run(Effect.flatMap(HostEffects, effects => effects.pipelineStatus(lease, { changeRequestId })))
        const platform = { name: 'platform', status: 'success' } as const

        host.requiredChecks.set('main', ['platform'])
        host.unsignedCommits.set('aaa0004', ['c0c0f63d5'])
        host.pipelines.set('123', { head: 'aaa0004', jobs: [platform, { name: 'DCO', status: 'failed' }] })

        expect(yield* read).toMatchObject({
          status: 'failed',
          unrequired: { checks: ['DCO'], status: 'success' },
          missingSignOff: { checks: ['DCO'], commits: ['c0c0f63d5'] }
        })

        host.pipelines.set('123', { head: 'aaa0004', jobs: [platform] })
        const passing = yield* read
        expect(passing).not.toHaveProperty('unrequired')
        expect(passing).not.toHaveProperty('missingSignOff')
        host.requiredChecks.clear()
        host.unsignedCommits.clear()
      })
  )

  it.effect("names the repository's checks that read the target, so a Loop can run them when the target moves", () =>
    Effect.gen(function* () {
      const { runId, lease } = yield* run(orchestrate(conductor))
      const read = Effect.flatMap(HostEffects, effects => effects.pipelineStatus(lease, { changeRequestId }))

      yield* run(
        profileRead(runId, [
          {
            name: 'migration-history',
            command: 'bun run test:vitest packages/db/src/migration-history.test.ts',
            readsTarget: true
          },
          { name: 'lint', command: 'bun run lint' }
        ])
      )
      // A newer profile of another branch does not stand in for the target's.
      yield* run(profileRead(runId, [{ name: 'lint', command: 'bun run lint' }], 'release/next'))

      host.pipelines.set('123', { head: 'aaa0002', jobs: [{ name: 'build', status: 'success' }] })
      // Green and mergeable, it still names the target's head, so a push straight to the target shows on the next read.
      expect(yield* run(read)).toMatchObject({
        head: 'aaa0002',
        targetChecks: ['migration-history'],
        target: { branch: 'main', head: host.branches.get('main') }
      })

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .update(runVerifications)
            .set({ profileChecksJson: null })
            .where(eq(runVerifications.repoBindingId, repoBindingId))
        )
      )
      const without = yield* run(read)
      expect(without).not.toHaveProperty('targetChecks')
      expect(without).not.toHaveProperty('target')
    })
  )

  it.effect("says which target head no Runner has read the repository's checks at, until one has", () =>
    Effect.gen(function* () {
      const { runId, lease } = yield* run(orchestrate(conductor))
      const read = run(Effect.flatMap(HostEffects, effects => effects.pipelineStatus(lease, { changeRequestId })))
      const before = host.branches.get('main') ?? ''
      const pipeline = { name: 'platform-quality', command: 'scripts/check.sh', pipeline: true }
      const history = { name: 'history', command: 'bun run test:history', readsTarget: true }

      host.pipelines.set('123', { head: 'aaa0003', jobs: [] })
      yield* run(profileRead(runId, []))
      const known = yield* read

      host.branches.set('main', 'feed0002')
      const merged = yield* read

      yield* run(profileRead(runId, [pipeline, history]))
      const reread = yield* read

      host.branches.set('main', before)
      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .update(runVerifications)
            .set({ profileChecksJson: null })
            .where(eq(runVerifications.repoBindingId, repoBindingId))
        )
      )

      expect(known).not.toHaveProperty('profileUnread')
      expect(known).not.toHaveProperty('runnerChecks')
      expect(merged).toMatchObject({ profileUnread: 'feed0002' })
      expect(reread).toMatchObject({ runnerChecks: ['platform-quality'], targetChecks: ['history'] })
      expect(reread).not.toHaveProperty('profileUnread')
    })
  )

  it.effect(
    "names the repository's pipeline checks where the forge runs none, and reports a Run's verification of them",
    () =>
      Effect.gen(function* () {
        const { runId, lease } = yield* run(orchestrate(conductor))
        const head = 'aaa0001'
        const read = Effect.flatMap(HostEffects, effects => effects.pipelineStatus(lease, { changeRequestId }))

        const report = (verification: string, as = lease) =>
          Effect.flatMap(HostEffects, effects =>
            effects.reportPipeline(as, { step: `report:${verification}`, changeRequestId, verification })
          )

        const pipeline = { name: 'platform-quality', command: 'scripts/check.sh', pipeline: true }
        const profileChecksJson = [pipeline, { name: 'lint', command: 'bun run lint' }]

        yield* run(profileRead(runId, profileChecksJson))
        yield* run(profileRead(runId, [{ name: 'lint', command: 'bun run lint' }], 'release/next'))

        host.pipelines.set('123', { head, jobs: [] })
        expect(yield* run(read)).toEqual({
          head,
          status: 'none',
          source: 'forge',
          jobs: [],
          readAt: expect.any(String),
          repository: repoBindingId,
          sourceBranch: 'fix/cache-key',
          targetBranch: 'main',
          runnerChecks: ['platform-quality']
        })

        const verificationId = createId()

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            Effect.gen(function* () {
              yield* db.insert(runVerifications).values({
                id: verificationId,
                workspaceId,
                teamId,
                runId,
                repoBindingId,
                step: 'pipeline-run:1',
                deferredName: 'verify/pipeline-run:1',
                revision: head,
                checksJson: [{ name: pipeline.name, command: pipeline.command, pipeline: true }],
                profileChecksJson,
                profileBranch: 'main',
                status: 'completed',
                treeFingerprint: 'tree-aaa',
                resultJson: { revision: head.toUpperCase(), tree: 'tree-aaa', passed: false, checks: [] }
              })
              yield* db.insert(verificationEvidence).values({
                id: createId(),
                workspaceId,
                teamId,
                repoBindingId,
                treeFingerprint: 'tree-aaa',
                revision: head,
                name: pipeline.name,
                command: pipeline.command,
                status: 'failed',
                exitCode: 1,
                durationMs: 1000,
                outputTail: 'FAIL run-list.test.ts',
                verificationId
              })
            })
          )
        )

        expect(yield* run(report('pipeline-run:1'))).toEqual({ head, status: 'failed' })
        // The job's output reaches whoever reads the pipeline, as a forge job's log does.
        expect(yield* run(read)).toEqual({
          head,
          status: 'failed',
          source: 'reported',
          jobs: [
            {
              name: 'platform-quality',
              status: 'failed',
              logTail: '$ scripts/check.sh\nFAIL run-list.test.ts'
            }
          ],
          readAt: expect.any(String),
          repository: repoBindingId,
          sourceBranch: 'fix/cache-key',
          targetBranch: 'main',
          runnerChecks: ['platform-quality'],
          target: { branch: 'main', head: expect.any(String), jobs: [] }
        })

        const reportedBy = yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .select({ auth: eventLog.authJson })
              .from(eventLog)
              .where(
                and(
                  eq(eventLog.workspaceId, workspaceId),
                  eq(eventLog.eventType, 'change_request.pipeline'),
                  sql`${eventLog.payloadJson}->>'changeRequestId' = ${changeRequestId}`,
                  sql`${eventLog.payloadJson}->>'head' = ${head}`
                )
              )
          )
        )

        expect(reportedBy).toEqual([
          { auth: expect.objectContaining({ actor: expect.objectContaining({ actorId: `run:${runId}` }) }) }
        ])

        const missing = yield* run(Effect.flip(report('pipeline-run:2')))

        expect(missing instanceof ApplicationError && missing.code).toBe('step_refused')

        // A verification of other checks, or of the pipeline's name with another command, is not the pipeline.
        const otherChecks = [
          [{ name: 'lint', command: 'bun run lint' }],
          [{ name: pipeline.name, command: 'true', pipeline: true }],
          [
            { name: pipeline.name, command: pipeline.command, pipeline: true },
            { name: 'lint', command: 'bun run lint' }
          ]
        ]

        for (const [index, checksJson] of otherChecks.entries()) {
          const step = `not-pipeline:${index}`

          yield* run(
            Effect.flatMap(KitmanDb, db =>
              db.insert(runVerifications).values({
                id: createId(),
                workspaceId,
                teamId,
                runId,
                repoBindingId,
                step,
                deferredName: `verify/${step}`,
                revision: head,
                checksJson,
                profileChecksJson,
                profileBranch: 'main',
                status: 'completed',
                treeFingerprint: 'tree-aaa',
                resultJson: { revision: head, tree: 'tree-aaa', passed: true, checks: [] }
              })
            )
          )

          const notPipeline = yield* run(Effect.flip(report(step)))

          expect(notPipeline instanceof ApplicationError && notPipeline.message).toContain(
            "did not run exactly the repository's pipeline checks"
          )
        }

        // Nor is the pipeline of another branch's Profile, or of one read at no known branch.
        for (const profileBranch of ['release/next', null]) {
          const step = `other-branch:${profileBranch}`

          yield* run(
            Effect.flatMap(KitmanDb, db =>
              db.insert(runVerifications).values({
                id: createId(),
                workspaceId,
                teamId,
                runId,
                repoBindingId,
                step,
                deferredName: `verify/${step}`,
                revision: head,
                checksJson: [pipeline],
                profileChecksJson,
                profileBranch,
                status: 'completed',
                treeFingerprint: 'tree-aaa',
                resultJson: { revision: head, tree: 'tree-aaa', passed: true, checks: [] }
              })
            )
          )

          const otherBranch = yield* run(Effect.flip(report(step)))

          expect(otherBranch instanceof ApplicationError && otherBranch.message).toContain(
            "not from the ChangeRequest's target branch main"
          )
        }

        const denied = yield* run(orchestrate(reviewer))
        const refused = yield* run(Effect.flip(report('pipeline-run:1', denied.lease)))

        expect(refused instanceof ApplicationError && refused.code).toBe('capability_denied')

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .update(runVerifications)
              .set({ profileChecksJson: null })
              .where(eq(runVerifications.repoBindingId, repoBindingId))
          )
        )
      })
  )

  it.effect(
    "reports a failed pipeline check whose output fills the evidence's tail, keeping the command, the parallel commands that failed and the output's end",
    () =>
      Effect.gen(function* () {
        const { runId, lease } = yield* run(orchestrate(conductor))
        const head = 'aaa0042'
        const tree = 'tree-long-tail'

        const pipeline = { name: 'platform-quality', command: 'scripts/check.sh', pipeline: true }

        const header = 'Failed in parallel: `bun run test:ci-job` exited with code 1.'
        const outputTail = `${header}\n${`${'x'.repeat(3970)}\nFAIL 7 test files failed run-list`.slice(-4000)}`
        const verificationId = createId()

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            Effect.gen(function* () {
              yield* db.insert(runVerifications).values({
                id: verificationId,
                workspaceId,
                teamId,
                runId,
                repoBindingId,
                step: 'pipeline-run:long',
                deferredName: 'verify/pipeline-run:long',
                revision: head,
                checksJson: [pipeline],
                profileChecksJson: [pipeline],
                profileBranch: 'main',
                status: 'completed',
                treeFingerprint: tree,
                resultJson: { revision: head, tree, passed: false, checks: [] }
              })
              yield* db.insert(verificationEvidence).values({
                id: createId(),
                workspaceId,
                teamId,
                repoBindingId,
                treeFingerprint: tree,
                revision: head,
                name: pipeline.name,
                command: pipeline.command,
                status: 'failed',
                exitCode: 1,
                durationMs: 297_000,
                outputTail,
                verificationId
              })
            })
          )
        )

        host.pipelines.set('123', { head, jobs: [] })

        expect(
          yield* run(
            Effect.flatMap(HostEffects, effects =>
              effects.reportPipeline(lease, {
                step: 'report:pipeline-run:long',
                changeRequestId,
                verification: 'pipeline-run:long'
              })
            )
          )
        ).toEqual({ head, status: 'failed' })

        const read = yield* run(
          Effect.flatMap(HostEffects, effects => effects.pipelineStatus(lease, { changeRequestId }))
        )

        const logTail = read.jobs[0]?.logTail ?? ''

        expect(read).toMatchObject({ head, status: 'failed', source: 'reported' })
        expect(logTail.startsWith(`$ scripts/check.sh\n${header}\nxxx`)).toBe(true)
        expect(logTail.endsWith('FAIL 7 test files failed run-list')).toBe(true)
        expect(logTail.length).toBeLessThanOrEqual(1024)
      }).pipe(
        Effect.ensuring(
          run(
            Effect.flatMap(KitmanDb, db =>
              db
                .update(runVerifications)
                .set({ profileChecksJson: null })
                .where(eq(runVerifications.repoBindingId, repoBindingId))
            )
          ).pipe(Effect.orDie)
        )
      )
  )

  it.effect("lists a bot's open ChangeRequests on the Run's repository, and closes one with a note once", () =>
    Effect.gen(function* () {
      // Far from the numbers the fake forge gives the ChangeRequests Runs open, one after another.
      const bump = {
        number: '9007',
        title: 'Update effect to 4.1.0',
        body: 'x'.repeat(5000),
        url: 'https://gitlab.com/acme/platform/-/merge_requests/9007',
        author: 'renovate-bot',
        sourceBranch: 'renovate/effect',
        head: 'r7'
      }

      host.byAuthor.push(bump, { ...bump, number: '9008', author: 'ana' })

      const reading = yield* run(orchestrate(conductor))

      const listed = yield* run(
        Effect.flatMap(HostEffects, effects =>
          effects.openChangeRequests(reading.lease, { authors: ['renovate-bot', 'renovate-bot', 'dependabot'] })
        )
      )

      expect(listed).toEqual({ changeRequests: [{ ...bump, body: 'x'.repeat(4000) }] })

      const { lease } = yield* run(orchestrate(planner))
      const before = host.posted.length

      const close = (number: string, head: string) =>
        Effect.flatMap(HostEffects, effects =>
          effects.closeChangeRequest(lease, { step: `close:${number}`, number, head, note: 'Landed in !12' })
        )

      // The bot pushed again after the batch took r7: its new head landed nowhere.
      host.heads.set('9009', 'r8')
      expect(yield* run(close('9009', 'r7'))).toEqual({ closed: false, head: 'r8' })
      expect(host.closed.has('9009')).toBe(false)
      expect(host.posted.slice(before)).toEqual([])

      expect(yield* run(close('9007', 'r7'))).toEqual({ closed: true })
      expect(yield* run(close('9007', 'r7'))).toEqual({ closed: false })
      expect(host.posted.slice(before)).toMatchObject([{ number: '9007', body: 'Landed in !12' }])
      expect(host.closed.has('9007')).toBe(true)

      const refused = yield* run(
        Effect.flip(
          Effect.flatMap(HostEffects, effects =>
            effects.closeChangeRequest(reading.lease, { step: 'close', number: '9008', head: 'r7', note: 'No' })
          )
        )
      )

      expect(refused instanceof ApplicationError && refused.code).toBe('capability_denied')
    })
  )

  it.effect(
    'deletes the branch of a Run that drops its change, and tells its Delivery Owner why in place of its end',
    () =>
      Effect.gen(function* () {
        const { runId, lease } = yield* run(orchestrate(tidier))
        const branch = `kitman/run/${runId}`
        host.branches.set(branch, 'dropped')

        const discard = Effect.flatMap(HostEffects, effects =>
          effects.discardBranch(lease, { step: 'discarded', reason: 'It also changes checks.unit' })
        )

        const told = Effect.flatMap(KitmanDb, db =>
          db
            .select({
              kind: notifications.kind,
              cause: notifications.cause,
              reason: sql<string>`${notifications.payloadJson}->>'reason'`
            })
            .from(notifications)
            .where(eq(notifications.subjectId, runId))
        )

        expect(yield* run(discard)).toEqual({ deleted: true })
        expect(host.branches.has(branch)).toBe(false)
        expect(yield* run(discard)).toEqual({ deleted: false })

        yield* run(
          Effect.flatMap(ProgramRunStore, store =>
            store.finish(lease, { status: 'completed', output: { status: 'refused' } })
          )
        )
        expect(yield* run(told)).toEqual([
          { kind: 'run_finished', cause: 'discarded', reason: 'It also changes checks.unit' }
        ])
      })
  )

  it.effect("keeps a Task's branch, one a ChangeRequest is open from, and any for a Run not granted it", () =>
    Effect.gen(function* () {
      const refusedOf = (lease: ProgramLease) =>
        run(
          Effect.flip(
            Effect.flatMap(HostEffects, effects => effects.discardBranch(lease, { step: 'discarded', reason: 'No' }))
          )
        )

      const opens = yield* run(orchestrate(tidier))
      const branch = `kitman/run/${opens.runId}`
      host.branches.set(branch, 'kept')
      yield* run(
        Effect.flatMap(HostEffects, effects =>
          effects.perform(opens.lease, {
            step: 'change-request',
            effect: { kind: 'change_request', title: 'Tidy', body: 'One cleanup' }
          })
        )
      )
      expect((yield* refusedOf(opens.lease)).message).toContain(`is open from ${branch}`)
      expect(host.branches.get(branch)).toBe('kept')

      const onTask = yield* run(orchestrate(tidier, { taskId }))
      expect((yield* refusedOf(onTask.lease)).message).toContain('no branch of its own')

      const reads = yield* run(orchestrate(conductor))
      expect(yield* refusedOf(reads.lease)).toMatchObject({ code: 'capability_denied' })
    })
  )

  it.effect('reruns the failed jobs of a ChangeRequest or a tag for a Run granted merge_change_request, only', () =>
    Effect.gen(function* () {
      const rerun = (lease: ProgramLease) =>
        Effect.flatMap(HostEffects, effects => effects.rerunPipeline(lease, { step: 'rerun:1', changeRequestId }))

      const rerunTag = (lease: ProgramLease) =>
        Effect.flatMap(HostEffects, effects => effects.rerunPipeline(lease, { step: 'rerun:2', ref: 'v1.4.0' }))

      const { lease } = yield* run(orchestrate(planner))
      const before = host.reran.length

      expect(yield* run(rerun(lease))).toEqual({ head: 'head', pipelines: 1 })
      expect(yield* run(rerunTag(lease))).toEqual({ head: 'tagged', pipelines: 1 })
      yield* run(
        Effect.flatMap(HostEffects, effects =>
          effects.rerunPipeline(lease, { step: 'rerun:3', ref: 'v1.3.2', all: true })
        )
      )
      expect(host.reran.slice(before)).toEqual(['123', 'v1.4.0', 'v1.3.2 in full'])

      const reviewing = (yield* run(orchestrate(reviewer))).lease

      for (const refused of [yield* run(Effect.flip(rerun(reviewing))), yield* run(Effect.flip(rerunTag(reviewing)))])
        expect(refused instanceof ApplicationError && refused.code).toBe('capability_denied')
    })
  )

  it.effect('refuses a rerun the forge refused, naming what did not run, and waits on one it did not answer', () =>
    Effect.gen(function* () {
      const { lease } = yield* run(orchestrate(planner))

      const rerun = (
        answer: Error,
        request: { readonly changeRequestId: string } | { readonly ref: string; readonly all?: boolean }
      ) =>
        Effect.suspend(() => {
          host.behaviour.refuseRerun = answer

          return run(
            Effect.flip(
              Effect.flatMap(HostEffects, effects => effects.rerunPipeline(lease, { step: 'rerun', ...request }))
            )
          )
        }).pipe(Effect.ensuring(Effect.sync(() => (host.behaviour.refuseRerun = undefined))))

      const forbidden = new ForgeProviderError('GITHUB_HTTP_403', 'lacks the permission actions=write')
      const ofChangeRequest = yield* rerun(forbidden, { changeRequestId })

      expect(ofChangeRequest).toMatchObject({ code: 'step_refused' })
      expect(ofChangeRequest.message).toMatch(/failed jobs of ChangeRequest 123 of .*actions=write/)
      expect(yield* rerun(forbidden, { ref: 'v1.4.0' })).toMatchObject({
        code: 'step_refused',
        message: expect.stringContaining('the failed jobs of v1.4.0')
      })
      expect(yield* rerun(forbidden, { ref: 'v1.3.2', all: true })).toMatchObject({
        code: 'step_refused',
        message: expect.stringContaining('the pipeline of v1.3.2')
      })
      // An API refusal for want of support has a status, which a program would take for a lost lease.
      expect(
        yield* rerun(Object.assign(new Error('Gitea does not support it'), { status: 403 }), { changeRequestId })
      ).toMatchObject({ code: 'step_refused' })

      for (const code of [
        'EXTERNAL_EFFECT_UNKNOWN',
        'PROVIDER_UNAVAILABLE',
        'GITHUB_HTTP_429',
        'GITHUB_HTTP_502',
        'GITHUB_CHECKS_INCOMPLETE',
        'GITHUB_RUN_IN_PROGRESS',
        'MALFORMED_PROVIDER_RESPONSE'
      ])
        expect(yield* rerun(new ForgeProviderError(code, 'No answer'), { changeRequestId })).toMatchObject({
          code: 'effect_unconfirmed',
          recordedUnknown: false
        })
    })
  )

  it.effect("reads a branch's head and the forge's checks on it, and says when it has none", () =>
    Effect.gen(function* () {
      const { lease } = yield* run(orchestrate(conductor))
      const branch = 'kitman/train/main'
      const read = run(Effect.flatMap(HostEffects, effects => effects.branchPipeline(lease, { branch })))

      expect(yield* read).toMatchObject({ status: 'none', jobs: [] })
      host.branches.set(branch, 'train-1')
      expect(yield* read).toMatchObject({ head: 'train-1', status: 'none' })
      host.commitChecks.set('train-1', [
        { name: 'test', status: 'success' },
        { name: 'e2e', status: 'running' }
      ])
      expect(yield* read).toMatchObject({ head: 'train-1', status: 'running', readAt: expect.any(String) })
    })
  )

  it.effect("judges a branch's failing pipeline by the checks another branch requires, only when asked", () =>
    Effect.gen(function* () {
      const { lease } = yield* run(orchestrate(conductor))
      const branch = 'kitman/train/optional'

      const read = (requiredBy?: string) =>
        run(
          Effect.flatMap(HostEffects, effects =>
            effects.branchPipeline(lease, { branch, ...(requiredBy === undefined ? undefined : { requiredBy }) })
          )
        )

      host.requiredChecks.set('main', ['test'])
      host.branches.set(branch, 'train-optional')
      host.commitChecks.set('train-optional', [
        { name: 'test', status: 'success' },
        { name: 'e2e', status: 'failed' }
      ])

      expect(yield* read('main')).toMatchObject({
        status: 'failed',
        unrequired: { checks: ['e2e'], status: 'success' }
      })
      expect(yield* read('release')).not.toHaveProperty('unrequired')
      expect(yield* read()).not.toHaveProperty('unrequired')
      host.requiredChecks.clear()
    })
  )

  it.effect("finds the commit whose whole pipeline is green on a verification's forge now, and none without one", () =>
    Effect.gen(function* () {
      const { runId, lease } = yield* run(orchestrate(conductor))

      const claimed = yield* run(
        Effect.gen(function* () {
          const store = yield* ProgramRunStore

          yield* store.startVerification(lease, {
            step: 'gate',
            deferredName: 'verify/gate',
            revision: 'main',
            reuseProof: true
          })
          yield* store.suspend(lease)

          return yield* store.claimVerification({
            workspaceId,
            pool: 'compute',
            teamIds: [teamId],
            runnerId,
            runnerReplicaId: replica,
            capacitySlot: 'slot-1',
            idempotencyKey: createId(),
            readsProfiles: true
          })
        })
      )

      if (claimed === undefined || claimed.verification.runId !== runId)
        return yield* Effect.die('another verification was claimed')

      const verifying: ProgramLease = {
        workUnitId: claimed.verification.id,
        leaseOwnerId: runnerId,
        runnerReplicaId: replica,
        leaseId: claimed.unit.leaseId ?? '',
        attempt: claimed.verification.attempt,
        fencingToken: claimed.unit.fencingToken ?? '',
        capacitySlot: 'slot-1'
      }

      const green = (...revisions: readonly string[]) =>
        run(Effect.flatMap(HostEffects, effects => effects.greenRevision(verifying, revisions)))

      host.commitChecks.set('half', [
        { name: 'test', status: 'success' },
        { name: 'e2e', status: 'running' }
      ])
      host.commitChecks.set('red', [
        { name: 'test', status: 'success' },
        { name: 'e2e', status: 'failed' }
      ])
      host.commitChecks.set('skipped', [{ name: 'test', status: 'skipped' }])
      host.commitChecks.set('green', [
        { name: 'test', status: 'success' },
        { name: 'docs', status: 'skipped' }
      ])

      expect(yield* green('half', 'red', 'skipped', 'no pipeline')).toBeUndefined()
      expect(yield* green('half', 'green')).toBe('green')

      const lint = { name: 'lint', command: 'bun run lint' }

      yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.resolveChecks(verifying, { file: 'kitman.config.ts', checks: [lint] })
        )
      )

      /** The checks the gate runs at a tree whose commit has these checks on the forge. */
      const ranWith = (...checks: readonly CommitCheck[]) =>
        Effect.gen(function* () {
          host.commitChecks.set('merged', [...checks])
          const proof = yield* green('merged')

          const known = yield* run(
            Effect.flatMap(ProgramRunStore, store =>
              store.knownEvidence(verifying, [digestSha256('merged', 'hex')], { green: proof })
            )
          )

          return [lint.name].filter(name => !known.some(entry => entry.name === name))
        })

      const platform = (status: CommitCheck['status'], app = 'github-actions'): CommitCheck => ({
        name: 'platform',
        app,
        status
      })

      const reused: string[] = []
      const runs = [lint.name]

      expect(yield* ranWith(platform('success'), platform('running'))).toEqual(reused)
      expect(yield* ranWith(platform('running'), platform('success'))).toEqual(reused)
      expect(yield* ranWith(platform('success'), platform('canceled'))).toEqual(reused)
      expect(yield* ranWith(platform('success'), platform('skipped'))).toEqual(reused)

      expect(yield* ranWith(platform('success'), platform('failed'))).toEqual(runs)
      expect(yield* ranWith(platform('success'), platform('failed'), platform('running'))).toEqual(runs)
      expect(yield* ranWith(platform('success'), { ...platform('running'), name: 'desktop' })).toEqual(runs)
      expect(yield* ranWith(platform('success'), { ...platform('canceled'), name: 'desktop' })).toEqual(runs)
      expect(yield* ranWith(platform('success'), platform('running', 'another-app'))).toEqual(runs)

      host.behaviour.unreadRevision = 'merged'
      expect(yield* ranWith(platform('success'))).toEqual(runs)
      host.behaviour.unreadRevision = undefined
    })
  )

  it.effect('waits for a check that runs again on a commit it passed, for what Conductor lands by', () =>
    Effect.gen(function* () {
      const { lease } = yield* run(orchestrate(conductor))
      const branch = 'kitman/train/again'

      const rerunning: PipelineJob[] = [
        { name: 'platform', status: 'success' },
        { name: 'platform', status: 'running' }
      ]

      host.branches.set(branch, 'train-again')
      host.commitChecks.set('train-again', rerunning)
      host.pipelines.set('123', { head: 'train-again', jobs: rerunning })

      const train = yield* run(Effect.flatMap(HostEffects, effects => effects.branchPipeline(lease, { branch })))

      const landing = yield* run(
        Effect.flatMap(HostEffects, effects => effects.pipelineStatus(lease, { changeRequestId }))
      )

      host.pipelines.delete('123')
      expect(train).toMatchObject({ status: 'running', jobs: rerunning })
      expect(landing).toMatchObject({ status: 'running', jobs: rerunning })
    })
  )

  /** When Kitman last knew the ChangeRequest to enter its forge's merge queue, null while it is not in it. */
  const queuedAt = Effect.suspend(() =>
    run(
      Effect.flatMap(KitmanDb, db =>
        Effect.map(
          db
            .select({ at: changeRequests.mergeQueuedAt })
            .from(changeRequests)
            .where(eq(changeRequests.id, changeRequestId)),
          ([row]) => row?.at
        )
      )
    )
  )

  it.effect("records whether a ChangeRequest is in its forge's merge queue as each Step finds or leaves it", () =>
    Effect.gen(function* () {
      const { lease } = yield* run(orchestrate(conductor))
      const effects = yield* run(HostEffects)
      const read = run(effects.mergeQueue(lease, { changeRequestId }))

      host.enqueued.set('123', 'abc')
      yield* read
      expect(yield* queuedAt).toEqual(expect.any(Date))

      // The forge took it out.
      host.enqueued.delete('123')
      yield* read
      expect(yield* queuedAt).toBeNull()

      host.enqueued.set('123', 'abc')
      yield* read

      const merging = yield* run(orchestrate(planner))
      yield* run(effects.dequeue(merging.lease, { step: 'dequeue-recorded', changeRequestId }))
      expect(yield* queuedAt).toBeNull()
    })
  )

  it.effect("puts a ChangeRequest in its forge's merge queue for a Run granted merge_change_request, only", () =>
    Effect.gen(function* () {
      const enqueue = (lease: ProgramLease) =>
        Effect.flatMap(HostEffects, effects =>
          effects.enqueue(lease, { step: 'enqueue', changeRequestId, head: 'abc' })
        )

      const { lease } = yield* run(orchestrate(planner))

      expect(yield* run(enqueue(lease))).toEqual({ status: 'queued' })
      expect(host.enqueued.get('123')).toBe('abc')
      expect(yield* queuedAt).toEqual(expect.any(Date))

      const refused = yield* run(Effect.flip(enqueue((yield* run(orchestrate(reviewer))).lease)))

      expect(refused instanceof ApplicationError && refused.code).toBe('capability_denied')
    })
  )

  it.effect(
    "takes a ChangeRequest out of its forge's merge queue once a Step, and tells its own removal from others'",
    () =>
      Effect.gen(function* () {
        const { lease } = yield* run(orchestrate(planner))

        const dequeue = (step: string, by: ProgramLease = lease) =>
          Effect.flatMap(HostEffects, effects => effects.dequeue(by, { step, changeRequestId }))

        host.enqueued.set('123', 'abc')
        host.behaviour.loseResponse = true
        expect(yield* run(Effect.flip(dequeue('dequeue')))).toMatchObject({ code: 'effect_unconfirmed' })
        host.behaviour.loseResponse = false
        expect(host.enqueued.has('123')).toBe(false)
        expect(yield* run(dequeue('dequeue'))).toEqual({ status: 'dequeued' })

        // Queued again since, the same Step takes nothing out.
        host.enqueued.set('123', 'def')
        expect(yield* run(dequeue('dequeue'))).toEqual({ status: 'dequeued' })
        expect(host.enqueued.get('123')).toBe('def')

        host.enqueued.delete('123')
        expect(yield* run(dequeue('dequeue#2'))).toEqual({ status: 'left' })
        expect(yield* run(dequeue('dequeue#2'))).toEqual({ status: 'left' })

        // Someone else takes it out between the read of the queue and the removal.
        host.enqueued.set('123', 'def')
        host.behaviour.outsideDequeue = true
        expect(yield* run(dequeue('dequeue#3'))).toEqual({ status: 'left' })
        host.behaviour.outsideDequeue = false
        expect(yield* run(dequeue('dequeue#3'))).toEqual({ status: 'left' })

        // The queue let it go for its own reason while the answer was lost.
        host.enqueued.set('123', 'def')
        host.behaviour.loseResponse = true
        expect(yield* run(Effect.flip(dequeue('dequeue#4')))).toMatchObject({ code: 'effect_unconfirmed' })
        host.behaviour.loseResponse = false
        host.removals.set('123', 'failed_checks')
        expect(yield* run(dequeue('dequeue#4'))).toEqual({ status: 'left' })
        host.removals.delete('123')

        const refused = yield* run(Effect.flip(dequeue('dequeue', (yield* run(orchestrate(reviewer))).lease)))

        expect(refused instanceof ApplicationError && refused.code).toBe('capability_denied')
      })
  )

  const approve = (lease: ProgramLease, step: string, changeRequest: string, head: string) =>
    run(
      Effect.flatMap(HostEffects, effects =>
        effects.approveChangeRequest(lease, { step, changeRequestId: changeRequest, head, summary: 'No findings.' })
      )
    )

  const approvalsOf = (changeRequest: string) =>
    run(
      Effect.flatMap(KitmanDb, db =>
        Effect.all({
          reviews: db
            .select({
              reviewerActorId: changeRequestReviews.reviewerActorId,
              outcome: changeRequestReviews.outcome,
              headCommitSha: changeRequestReviews.headCommitSha
            })
            .from(changeRequestReviews)
            .where(eq(changeRequestReviews.changeRequestId, changeRequest)),
          events: db
            .select({ data: eventLog.payloadJson })
            .from(eventLog)
            .where(
              and(
                eq(eventLog.eventType, 'change_request.approval'),
                sql`${eventLog.payloadJson}->>'changeRequestId' = ${changeRequest}`
              )
            )
        })
      )
    )

  it.effect("records a Run's approval of the head it reviewed once, as the Event Conductor waits on", () =>
    Effect.gen(function* () {
      const { runId, lease } = yield* run(orchestrate(approver))
      const head = 'A'.repeat(40)

      const first = yield* approve(lease, 'approve', changeRequestId, head)
      expect(first).toEqual({ approved: true, reviewId: expect.any(String) })
      expect(yield* approve(lease, 'approve', changeRequestId, head)).toEqual(first)

      const { reviews, events } = yield* approvalsOf(changeRequestId)
      expect(reviews.filter(review => review.reviewerActorId === `run:${runId}`)).toEqual([
        { reviewerActorId: `run:${runId}`, outcome: 'approved', headCommitSha: 'a'.repeat(40) }
      ])
      expect(events).toEqual([
        { data: expect.objectContaining({ changeRequestId, head: 'a'.repeat(40), approved: true, source: 'kitman' }) }
      ])
    })
  )

  it.effect(
    "refuses a Run's approval of a change to the repository's kitman.config.ts, saying a person approves it",
    () =>
      Effect.gen(function* () {
        const { runId, lease } = yield* run(orchestrate(approver))
        const head = 'c'.repeat(40)

        host.changedPaths.set(head, ['kitman.config.ts', 'src/cache.ts'])
        host.texts.set(
          `main:kitman.config.ts`,
          "import { defineRepository } from '@kitman-sh/sdk/repository'\nexport default defineRepository({ extends: ['@acme/kitman-go@1.4.0'] })"
        )

        const refused = yield* approve(lease, 'approve-config', changeRequestId, head).pipe(
          Effect.ensuring(Effect.sync(() => host.changedPaths.delete(head)))
        )

        expect(refused).toEqual({
          approved: false,
          reason: expect.stringMatching(/kitman\.config\.ts.*only a person approves it/u)
        })

        const { reviews } = yield* approvalsOf(changeRequestId)
        expect(
          reviews.filter(review => review.headCommitSha === head && review.reviewerActorId === `run:${runId}`)
        ).toEqual([])
      })
  )

  /** A Review Child Run of `parent` that its `step` called, finished with `output` on `head`. */
  const reviewChild = (
    parent: string,
    step: string,
    head: string,
    output: JsonObject,
    files?: readonly string[],
    approved?: string
  ) =>
    run(
      Effect.flatMap(KitmanDb, db =>
        Effect.gen(function* () {
          const [row] = yield* db.select().from(runs).where(eq(runs.id, parent))

          if (row === undefined) return yield* Effect.die(`no Run ${parent}`)
          const childId = createId()

          yield* db.insert(runs).values({
            ...row,
            id: childId,
            ...reviewRole,
            status: 'completed',
            parentRunId: parent,
            parentDeferredName: `call/${step}`,
            branch: `kitman/run/${childId}`,
            inputJson: {
              base: 'origin/develop',
              head,
              ...(files === undefined ? undefined : { files }),
              ...(approved === undefined ? undefined : { approved })
            },
            outputJson: output
          })

          return childId
        })
      )
    )

  it.effect('refuses the approval of the Run that wrote the ChangeRequest, recording nothing', () =>
    Effect.gen(function* () {
      const builds = yield* build()
      const opened = yield* run(openChangeRequest(builds.lease, 'change-request', 'Evidence'))
      const own = opened?.id ?? ''

      const refused = yield* approve(builds.lease, 'approve', own, 'b'.repeat(40))
      expect(refused).toEqual({ approved: false, reason: expect.stringContaining('cannot approve its own work') })
      expect(yield* approvalsOf(own)).toEqual({ reviews: [], events: [] })

      const other = yield* run(orchestrate(approver))
      expect(yield* approve(other.lease, 'approve', own, 'b'.repeat(40))).toMatchObject({ approved: true })
    })
  )

  it.effect("records a Build's approval as its Review Child Run's, only when that Review passed on the head", () =>
    Effect.gen(function* () {
      const builds = yield* build()
      const opened = yield* run(openChangeRequest(builds.lease, 'change-request', 'Evidence'))
      const own = opened?.id ?? ''
      const head = 'f'.repeat(40)

      const byReview = (step: string, approvedHead = head) =>
        run(
          Effect.flatMap(HostEffects, effects =>
            effects.approveChangeRequest(builds.lease, {
              step: `approve:${step}`,
              changeRequestId: own,
              head: approvedHead,
              summary: 'Review passed.',
              review: step
            })
          )
        )

      yield* reviewChild(builds.runId, 'review:1', head, { blocking: true, findings: [] })
      yield* reviewChild(builds.runId, 'review:2', head, { blocking: false, scope: { met: false, unmet: ['B'] } })
      const passed = yield* reviewChild(builds.runId, 'review:3', head, { blocking: false, findings: [] })

      expect(yield* byReview('review:1')).toMatchObject({
        approved: false,
        reason: expect.stringContaining('did not pass')
      })
      expect(yield* byReview('review:2')).toMatchObject({ approved: false })
      expect(yield* byReview('review:3', 'e'.repeat(40))).toMatchObject({ approved: false })
      expect(yield* byReview('review:9')).toMatchObject({ approved: false })
      expect(yield* byReview('review:3')).toMatchObject({ approved: true })

      expect((yield* approvalsOf(own)).reviews).toEqual([
        { reviewerActorId: `run:${passed}`, outcome: 'approved', headCommitSha: head }
      ])
    })
  )

  it.effect(
    "approves on a Review given a Task's Out of scope list, directly or as a child, only for a ChangeRequest that delivers that Task",
    () =>
      Effect.gen(function* () {
        const builds = yield* build()
        const opened = yield* run(openChangeRequest(builds.lease, 'change-request', 'Evidence'))
        const own = opened?.id ?? ''
        const head = 'c'.repeat(40)
        const unrelated = yield* newTask()

        const byReview = (step: string) =>
          run(
            Effect.flatMap(HostEffects, effects =>
              effects.approveChangeRequest(builds.lease, {
                step: `approve:${step}`,
                changeRequestId: own,
                head,
                summary: 'Review passed.',
                review: step
              })
            )
          )

        const waiving = (step: string, task: string) =>
          Effect.flatMap(reviewChild(builds.runId, step, head, { blocking: false, findings: [] }), childId =>
            run(
              Effect.flatMap(KitmanDb, db =>
                db
                  .update(runs)
                  .set({ taskId: task, inputJson: { base: 'origin/develop', head, taskOutOfScope: ['SAML'] } })
                  .where(eq(runs.id, childId))
              )
            )
          )

        const delivered = (yield* linkedTasks(own))[0] ?? ''

        yield* waiving('review:1', unrelated)
        yield* waiving('review:2', delivered)

        expect(yield* byReview('review:1')).toMatchObject({
          approved: false,
          reason: expect.stringContaining('does not deliver')
        })
        expect(yield* byReview('review:2')).toMatchObject({ approved: true })

        // A Review approving directly is held to the ChangeRequest's Tasks, not to the Task it was started for.
        const direct = yield* run(orchestrate(approver))

        yield* setRun(direct.runId, {
          taskId: unrelated,
          inputJson: { changeRequestId: own, taskOutOfScope: ['SAML'] }
        })
        expect(yield* approve(direct.lease, 'approve:direct', own, head)).toMatchObject({
          approved: false,
          reason: expect.stringContaining('does not deliver')
        })

        yield* setRun(direct.runId, { taskId: delivered })
        expect(yield* approve(direct.lease, 'approve:direct-delivered', own, head)).toMatchObject({ approved: true })
      })
  )

  const syncedAt = toDate(wallClockMillis())

  /** A base sync Step of `runId` that completed with the Runner's catch-up report. */
  const synced = (runId: string, step: string, catchUp: JsonObject, base?: string) =>
    run(
      Effect.flatMap(KitmanDb, db =>
        db.insert(stepAttempts).values({
          id: createId(),
          workspaceId,
          teamId,
          runId,
          stepKey: step,
          sequence: 0,
          required: true,
          attempt: 1,
          status: 'completed',
          inputManifestJson: { manifestVersion: 1, assembledAt: syncedAt.toISOString(), entries: [] },
          executionJson: { agent: { id: 'implementer' }, metadata: {} },
          deferredName: `sync/${step}`,
          checkout: 'write',
          submittedOutputJson: {
            status: 'merged',
            settled: [],
            catchUp,
            ...(base === undefined ? undefined : { base })
          },
          completedAt: syncedAt,
          createdAt: syncedAt,
          updatedAt: syncedAt
        })
      )
    )

  it.effect(
    "carries an approval across a clean catch-up merge that left the branch's own diff as it was, and no other",
    () =>
      Effect.gen(function* () {
        const builds = yield* build()
        const opened = yield* run(openChangeRequest(builds.lease, 'change-request', 'Evidence'))
        const own = opened?.id ?? ''

        const [from, clean, changed, unapproved] = [
          '1'.repeat(40),
          '2'.repeat(40),
          '3'.repeat(40),
          '4'.repeat(40)
        ] as const

        const approving = yield* run(orchestrate(approver))
        const first = yield* approve(approving.lease, 'approve', own, from)

        if (!first.approved) return yield* Effect.die('not approved')

        const conducts = yield* run(orchestrate(approver))
        const report = { from, conflicted: [], rewritten: [], changed: [], truncated: false }
        yield* synced(conducts.runId, 'sync:1', { ...report, head: clean })
        yield* synced(conducts.runId, 'sync:2', { ...report, head: changed, changed: ['src/b.ts'] })
        yield* synced(conducts.runId, 'sync:3', { ...report, from: unapproved, head: clean })
        yield* synced(conducts.runId, 'sync:4', { ...report, head: clean, conflicted: ['src/a.ts'] })

        const carry = (sync: string, head: string = clean) =>
          run(
            Effect.flatMap(HostEffects, effects =>
              effects.approveChangeRequest(conducts.lease, {
                step: `carry:${sync}`,
                changeRequestId: own,
                head,
                summary: 'Merging develop in left the diff as it was.',
                carries: sync
              })
            )
          )

        expect(yield* carry('sync:2', changed)).toEqual({
          approved: false,
          reason: "The catch-up merge is not clean: the branch's own diff changed in src/b.ts"
        })
        expect(yield* carry('sync:3')).toMatchObject({
          approved: false,
          reason: `Nobody approved ${unapproved}, the head the catch-up merge started from`
        })
        expect(yield* carry('sync:4')).toMatchObject({
          approved: false,
          reason: expect.stringContaining('settled conflicts in src/a.ts')
        })
        expect(yield* carry('sync:1', changed)).toMatchObject({
          approved: false,
          reason: expect.stringContaining('not')
        })
        expect(yield* carry('sync:9')).toMatchObject({
          approved: false,
          reason: expect.stringContaining('no catch-up report')
        })

        const carried = yield* carry('sync:1')
        expect(carried).toEqual({ approved: true, reviewId: expect.any(String) })
        expect(yield* carry('sync:1')).toEqual(carried)

        const { reviews, events } = yield* approvalsOf(own)
        // The same reviewer approves the new head, so readiness counts it as it counted theirs.
        expect(reviews).toEqual([
          { reviewerActorId: `run:${approving.runId}`, outcome: 'approved', headCommitSha: from },
          { reviewerActorId: `run:${approving.runId}`, outcome: 'approved', headCommitSha: clean }
        ])
        expect(events).toContainEqual({
          data: expect.objectContaining({ head: clean, approved: true, carries: first.reviewId })
        })
      })
  )

  it.effect(
    "carries only a person's approval across a catch-up merge onto a change to the repository's kitman.config.ts",
    () =>
      Effect.gen(function* () {
        const builds = yield* build()
        const opened = yield* run(openChangeRequest(builds.lease, 'change-request', 'Evidence'))
        const own = opened?.id ?? ''

        const [byRun, byPerson, caughtUp] = ['5'.repeat(40), '6'.repeat(40), '7'.repeat(40)] as const

        const approving = yield* run(orchestrate(approver))
        const first = yield* approve(approving.lease, 'approve', own, byRun)

        if (!first.approved) return yield* Effect.die('not approved')

        const now = yield* run(currentDate)
        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db.insert(changeRequestReviews).values({
              id: `${own}:person`,
              workspaceId,
              teamId,
              changeRequestId: own,
              reviewerActorType: 'human',
              reviewerActorId: 'user-1',
              outcome: 'approved',
              headCommitSha: byPerson,
              summary: 'Approved.',
              providerActionRefsJson: [],
              createdAt: now,
              updatedAt: now
            })
          )
        )

        const conducts = yield* run(orchestrate(approver))
        const report = { conflicted: [], rewritten: [], changed: [], truncated: false, head: caughtUp }
        yield* synced(conducts.runId, 'sync:run', { ...report, from: byRun })
        yield* synced(conducts.runId, 'sync:person', { ...report, from: byPerson })

        host.changedPaths.set(caughtUp, ['kitman.config.ts'])
        host.texts.set(
          `${caughtUp}:kitman.config.ts`,
          "export default defineRepository({ checks: { test: 'bun test' } })"
        )

        const carry = (sync: string) =>
          run(
            Effect.flatMap(HostEffects, effects =>
              effects.approveChangeRequest(conducts.lease, {
                step: `carry:${sync}`,
                changeRequestId: own,
                head: caughtUp,
                summary: 'Merging main in left the diff as it was.',
                carries: sync
              })
            )
          ).pipe(Effect.ensuring(Effect.sync(() => host.changedPaths.delete(caughtUp))))

        expect(yield* carry('sync:run')).toEqual({
          approved: false,
          reason: expect.stringMatching(/kitman\.config\.ts.*only a person approves it/u)
        })

        host.changedPaths.set(caughtUp, ['kitman.config.ts'])
        expect(yield* carry('sync:person')).toEqual({ approved: true, reviewId: expect.any(String) })

        const { reviews } = yield* approvalsOf(own)
        expect(reviews.filter(review => review.headCommitSha === caughtUp)).toEqual([
          { reviewerActorId: 'user-1', outcome: 'approved', headCommitSha: caughtUp }
        ])
      })
  )

  describe('approved revisions', () => {
    /** A branch of its own, made from a commit already in `main`, so nothing unreviewed lies under it. */
    const collecting = (name: string) => {
      const branch = `${id}-${name}`
      const base = `${branch}-base`
      const main = host.branches.get('main') ?? 'main-1'

      host.branches.set(branch, base)
      host.parents.set(main, [...(host.parents.get(main) ?? []), base])

      return branch
    }

    /** A ChangeRequest into `branch` at `head`, approved there by a Review unless `approved` is false. */
    const into = (branch: string, head: string, approved = true) =>
      Effect.gen(function* () {
        const builds = yield* run(orchestrate(builder, { input: { branch }, taskId: yield* newTask() }))
        const opened = yield* run(openChangeRequest(builds.lease, 'change-request', 'Evidence'))
        const number = opened?.number ?? ''
        const changeRequest = opened?.id ?? ''
        host.pipelines.set(number, { head, jobs: [] })

        if (!approved) return { number, changeRequest, approval: undefined }
        const approving = yield* run(orchestrate(approver))
        const approval = yield* approve(approving.lease, 'approve', changeRequest, head)

        if (!approval.approved) return yield* Effect.die('not approved')

        return { number, changeRequest, approval: approval.reviewId, reviewer: `run:${approving.runId}` }
      })

    const mergeIn = (changeRequest: string, rebasing?: { readonly head: string }) =>
      Effect.gen(function* () {
        const { lease } = yield* plan()

        return yield* run(
          Effect.flatMap(HostEffects, effects =>
            effects.merge(lease, {
              step: `merge:${changeRequest}`,
              changeRequestId: changeRequest,
              ...(rebasing === undefined ? undefined : { head: rebasing.head, rebase: true })
            })
          )
        )
      })

    /** Opens the ChangeRequest from `branch` into `main` at the branch's head, or finds it again there. */
    const deliver = (branch: string, step = 'deliver', by?: { readonly lease: ProgramLease }) =>
      Effect.gen(function* () {
        const { lease } = by ?? (yield* run(orchestrate(lander)))
        const head = host.branches.get(branch) ?? ''
        const known = host.opened.find(entry => entry.sourceBranch === branch && entry.targetBranch === 'main')
        host.pipelines.set(known?.number ?? String(host.opened.length + 1), { head, jobs: [] })

        const opened = yield* run(
          Effect.flatMap(HostEffects, effects =>
            effects.branchChangeRequest(lease, {
              step,
              title: 'Release',
              body: `Delivers ${branch}`,
              source: branch,
              target: 'main'
            })
          )
        )

        if (opened.status !== 'open') return yield* Effect.die('not opened')

        return { id: opened.id, head }
      })

    /** A Review's approval of a ChangeRequest at `head`, which the fake forge names with no full SHA. */
    const reviewed = (changeRequest: string, head: string, reviewer = 'run:review') =>
      Effect.gen(function* () {
        const now = yield* run(currentDate)
        const reviewId = `${changeRequest}:${head}:reviewed`

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db.insert(changeRequestReviews).values({
              id: reviewId,
              workspaceId,
              teamId,
              changeRequestId: changeRequest,
              reviewerActorType: 'agent',
              reviewerActorId: reviewer,
              outcome: 'approved',
              headCommitSha: head,
              summary: 'A Review passed.',
              providerActionRefsJson: [],
              createdAt: now,
              updatedAt: now
            })
          )
        )

        return reviewId
      })

    const approvedHead = (changeRequest: string) =>
      run(Effect.flatMap(ProgramRunStore, store => store.approvedHead({ workspaceId, changeRequestId: changeRequest })))

    const summaries = (changeRequest: string) =>
      run(
        Effect.flatMap(KitmanDb, db =>
          db
            .select({ summary: changeRequestReviews.summary })
            .from(changeRequestReviews)
            .where(eq(changeRequestReviews.changeRequestId, changeRequest))
        )
      ).pipe(Effect.map(rows => rows.map(row => row.summary)))

    it.effect(
      'approves a ChangeRequest opened later at the merge of approved heads, naming the approvals it carries',
      () =>
        Effect.gen(function* () {
          const branch = collecting('collects')
          const first = yield* into(branch, 'a1'.repeat(20))
          expect(yield* mergeIn(first.changeRequest)).toMatchObject({ status: 'merged' })
          const firstMerge = host.branches.get(branch)
          const second = yield* into(branch, 'a2'.repeat(20))
          yield* mergeIn(second.changeRequest)

          const delivered = yield* deliver(branch)
          const { reviews, events } = yield* approvalsOf(delivered.id)

          // The reviewer of the last head that merged approves it, with no Review Run of its own.
          expect(reviews).toEqual([
            { reviewerActorId: second.reviewer, outcome: 'approved', headCommitSha: delivered.head }
          ])
          expect(events).toEqual([
            {
              data: expect.objectContaining({
                head: delivered.head,
                approved: true,
                source: 'kitman',
                carries: second.approval
              })
            }
          ])
          const [summary] = yield* summaries(delivered.id)
          expect(summary).toContain(first.approval)
          expect(summary).toContain(second.approval)
          expect(yield* approvedHead(delivered.id)).toBe(delivered.head)

          // A request for changes on that head supersedes it, and finding the ChangeRequest again does not approve it anew.
          const now = yield* run(currentDate)
          yield* run(
            Effect.flatMap(KitmanDb, db =>
              db.insert(changeRequestReviews).values({
                id: `${delivered.id}:changes`,
                workspaceId,
                teamId,
                changeRequestId: delivered.id,
                reviewerActorType: 'human',
                reviewerActorId: 'user-1',
                outcome: 'changes_requested',
                headCommitSha: delivered.head,
                summary: 'Not this.',
                providerActionRefsJson: [],
                createdAt: toDate(now.getTime() + 1_000),
                updatedAt: toDate(now.getTime() + 1_000)
              })
            )
          )
          yield* deliver(branch, 'deliver:again')
          expect((yield* approvalsOf(delivered.id)).events).toHaveLength(1)
          // What changed since the first merge is what a Review reads now.
          expect(yield* approvedHead(delivered.id)).toBe(firstMerge)
        })
    )

    it.effect(
      'sends the approval Event again when finding the ChangeRequest again, should the first send be lost',
      () =>
        Effect.gen(function* () {
          const branch = collecting('lost-event')
          const delivered = yield* deliver(branch)
          const approved = yield* into(branch, 'a3'.repeat(20))
          yield* mergeIn(approved.changeRequest)
          const merge = host.branches.get(branch) ?? ''
          const now = yield* run(currentDate)

          // The approval a call cut off after recording it left, with no Event.
          yield* run(
            Effect.flatMap(KitmanDb, db =>
              db.insert(changeRequestReviews).values({
                id: `inherited:${delivered.id}:${merge}`,
                workspaceId,
                teamId,
                changeRequestId: delivered.id,
                reviewerActorType: 'agent',
                reviewerActorId: approved.reviewer ?? '',
                outcome: 'approved',
                headCommitSha: merge,
                summary: 'Recorded before the Event was lost.',
                providerActionRefsJson: [],
                createdAt: now,
                updatedAt: now
              })
            )
          )
          expect((yield* approvalsOf(delivered.id)).events).toEqual([])

          yield* deliver(branch, 'deliver:again')

          expect((yield* approvalsOf(delivered.id)).events).toEqual([
            { data: expect.objectContaining({ head: merge, carries: approved.approval }) }
          ])
        })
    )

    it.effect('carries nothing over a merge of an unapproved head until a Review approves a head above it', () =>
      Effect.gen(function* () {
        const branch = collecting('unapproved')
        const approved = yield* into(branch, 'b1'.repeat(20))
        yield* mergeIn(approved.changeRequest)
        const approvedMerge = host.branches.get(branch)
        const unapproved = yield* into(branch, 'b2'.repeat(20), false)
        yield* mergeIn(unapproved.changeRequest)
        const above = yield* into(branch, 'b3'.repeat(20))
        yield* mergeIn(above.changeRequest)

        const delivered = yield* deliver(branch)

        // Its head is unapproved; the last approved revision under it is, so a Review reads only what changed since.
        expect(yield* approvedHead(delivered.id)).toBe(approvedMerge)
        expect((yield* approvalsOf(delivered.id)).events).toEqual([])

        yield* reviewed(delivered.id, delivered.head)

        const next = yield* into(branch, 'b4'.repeat(20))
        yield* mergeIn(next.changeRequest)
        const moved = yield* deliver(branch, 'deliver:moved')
        expect(yield* approvedHead(delivered.id)).toBe(moved.head)

        // A squash or rebase lands no merge commit, so nothing ties it to the head that was reviewed.
        const rebased = yield* into(branch, 'b5'.repeat(20))
        host.linear.add(rebased.number)
        yield* mergeIn(rebased.changeRequest)
        const landed = yield* deliver(branch, 'deliver:rebased')
        expect(yield* approvedHead(delivered.id)).toBe(moved.head)
        expect(landed.head).not.toBe(moved.head)
      })
    )

    it.effect(
      'leaves a pushed head unapproved, with the approved merge under it as the head a Review reads since',
      () =>
        Effect.gen(function* () {
          const branch = collecting('pushed')
          const approved = yield* into(branch, 'c1'.repeat(20))
          yield* mergeIn(approved.changeRequest)
          const merge = host.branches.get(branch) ?? ''
          const push = `${branch}-push`
          host.parents.set(push, [merge])
          host.branches.set(branch, push)

          const delivered = yield* deliver(branch)

          expect(yield* approvedHead(delivered.id)).toBe(merge)
          expect((yield* approvalsOf(delivered.id)).events).toEqual([])
        })
    )

    it.effect('reads since the approved merge under a push of several commits', () =>
      Effect.gen(function* () {
        const branch = collecting('pushes')
        const approved = yield* into(branch, 'c2'.repeat(20))
        yield* mergeIn(approved.changeRequest)
        const merge = host.branches.get(branch) ?? ''
        let below = merge

        for (const push of [1, 2, 3, 4, 5]) {
          const commit = `${branch}-push-${push}`
          host.parents.set(commit, [below])
          below = commit
        }

        host.branches.set(branch, below)

        const delivered = yield* deliver(branch)

        expect(yield* approvedHead(delivered.id)).toBe(merge)
      })
    )

    it.effect('stops looking for the approved revision under a head past eight pushed commits', () =>
      Effect.gen(function* () {
        const branch = collecting('long-push')
        const approved = yield* into(branch, 'c9'.repeat(20))
        yield* mergeIn(approved.changeRequest)
        let below = host.branches.get(branch) ?? ''

        for (const push of [1, 2, 3, 4, 5, 6, 7, 8, 9]) {
          const commit = `${branch}-push-${push}`
          host.parents.set(commit, [below])
          below = commit
        }

        host.branches.set(branch, below)

        const delivered = yield* deliver(branch)

        expect(yield* approvedHead(delivered.id)).toBeUndefined()
      })
    )

    it.effect('stops looking for the approved revision under a head past three pushes between approved merges', () =>
      Effect.gen(function* () {
        const branch = collecting('breaks')
        const first = yield* into(branch, 'c3'.repeat(20))
        yield* mergeIn(first.changeRequest)

        for (const push of [1, 2, 3, 4]) {
          const commit = `${branch}-push-${push}`
          host.parents.set(commit, [host.branches.get(branch) ?? ''])
          host.branches.set(branch, commit)
          const above = yield* into(branch, `c${3 + push}`.repeat(20))
          yield* mergeIn(above.changeRequest)
        }

        const delivered = yield* deliver(branch)

        expect(yield* approvedHead(delivered.id)).toBeUndefined()
      })
    )

    it.effect('carries no approval another ChangeRequest has at the head that merged', () =>
      Effect.gen(function* () {
        const elsewhere = collecting('elsewhere')
        const branch = collecting('cross')
        const head = 'd1'.repeat(20)
        yield* into(elsewhere, head)
        const unapproved = yield* into(branch, head, false)
        yield* mergeIn(unapproved.changeRequest)

        const delivered = yield* deliver(branch)

        expect((yield* approvalsOf(delivered.id)).reviews).toEqual([])
        expect(yield* approvedHead(delivered.id)).toBeUndefined()
      })
    )

    it.effect('approves no head on an approval of it into another branch than the one it delivers to', () =>
      Effect.gen(function* () {
        const elsewhere = collecting('target')
        const head = 'd2'.repeat(20)
        yield* into(elsewhere, head)
        const branch = `${id}-same-head`
        host.branches.set(branch, head)

        const delivered = yield* deliver(branch)

        expect((yield* approvalsOf(delivered.id)).reviews).toEqual([])
      })
    )

    it.effect('keeps the reviewer of the newest approval it carries that did not write the ChangeRequest', () =>
      Effect.gen(function* () {
        const branch = collecting('independent')
        const landing = yield* run(orchestrate(lander))
        const independent = yield* into(branch, 'e1'.repeat(20))
        yield* mergeIn(independent.changeRequest)
        const own = yield* into(branch, 'e2'.repeat(20), false)
        yield* reviewed(own.changeRequest, 'e2'.repeat(20), `run:${landing.runId}`)
        yield* mergeIn(own.changeRequest)

        const delivered = yield* deliver(branch, 'deliver', landing)
        const { reviews, events } = yield* approvalsOf(delivered.id)

        expect(reviews).toEqual([
          { reviewerActorId: independent.reviewer, outcome: 'approved', headCommitSha: delivered.head }
        ])
        expect(events).toEqual([{ data: expect.objectContaining({ carries: independent.approval }) }])
      })
    )

    it.effect('approves nothing when every approval it carries is by the Run that opened the ChangeRequest', () =>
      Effect.gen(function* () {
        const branch = collecting('author')
        const landing = yield* run(orchestrate(lander))
        const own = yield* into(branch, 'e3'.repeat(20), false)
        yield* reviewed(own.changeRequest, 'e3'.repeat(20), `run:${landing.runId}`)
        yield* mergeIn(own.changeRequest)

        const delivered = yield* deliver(branch, 'deliver', landing)

        expect(yield* approvalsOf(delivered.id)).toEqual({ reviews: [], events: [] })
      })
    )

    it.effect('carries the approval a catch-up merge carried, so merges after it still carry', () =>
      Effect.gen(function* () {
        const branch = collecting('caught-up')
        const caughtUp = yield* into(branch, 'f1'.repeat(20))
        const head = 'f2'.repeat(20)
        host.pipelines.set(caughtUp.number, { head, jobs: [] })
        const carried = yield* reviewed(caughtUp.changeRequest, head, caughtUp.reviewer)
        yield* mergeIn(caughtUp.changeRequest)
        const after = yield* into(branch, 'f3'.repeat(20))
        yield* mergeIn(after.changeRequest)

        const delivered = yield* deliver(branch)
        const [summary] = yield* summaries(delivered.id)

        expect(yield* approvedHead(delivered.id)).toBe(delivered.head)
        expect(summary).toContain(carried)
        expect(summary).toContain(after.approval)
      })
    )

    it.effect("carries a Build's approval across the rebase the forge made to merge it, as Plan merges", () =>
      Effect.gen(function* () {
        const branch = collecting('rebased')
        const built = 'ab'.repeat(20)
        const build = yield* into(branch, built)
        const rebased = 'ac'.repeat(20)
        host.rebasedTo.set(build.number, rebased)

        expect(yield* mergeIn(build.changeRequest, { head: built })).toMatchObject({ status: 'merged' })
        const delivered = yield* deliver(branch)

        expect((yield* approvalsOf(build.changeRequest)).reviews).toContainEqual({
          reviewerActorId: build.reviewer,
          outcome: 'approved',
          headCommitSha: rebased
        })
        expect(yield* approvedHead(delivered.id)).toBe(delivered.head)
      })
    )

    it.effect('carries no approval to a head pushed and merged on the forge before Plan merged it', () =>
      Effect.gen(function* () {
        const branch = collecting('merged-elsewhere')
        const built = 'ae'.repeat(20)
        const build = yield* into(branch, built)
        const pushed = 'af'.repeat(20)
        const revision = `${branch}-merged-by-hand`
        host.pipelines.set(build.number, { head: pushed, jobs: [] })
        host.parents.set(revision, [host.branches.get(branch) ?? '', pushed])
        host.branches.set(branch, revision)
        host.merged.set(build.number, revision)

        expect(yield* mergeIn(build.changeRequest, { head: built })).toMatchObject({ status: 'merged', revision })
        const delivered = yield* deliver(branch)

        expect((yield* approvalsOf(build.changeRequest)).reviews).not.toContainEqual(
          expect.objectContaining({ headCommitSha: pushed })
        )
        expect(yield* approvedHead(delivered.id)).toBeUndefined()
      })
    )

    it.effect('approves an open ChangeRequest whose head moved onto a merge before the merge was recorded', () =>
      Effect.gen(function* () {
        const branch = collecting('moved')
        const delivered = yield* deliver(branch)
        expect(yield* approvedHead(delivered.id)).toBeUndefined()
        const build = yield* into(branch, 'ad'.repeat(20))
        const revision = `${branch}-merged-${build.number}`

        // The forge's Event of the moved head, handled before the merge's.
        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .update(changeRequests)
              .set({
                providerMetadataJson: sql`jsonb_set(${changeRequests.providerMetadataJson}, '{headCommitSha}', ${JSON.stringify(revision)}::jsonb)`
              })
              .where(eq(changeRequests.id, delivered.id))
          )
        )
        yield* mergeIn(build.changeRequest)

        expect(yield* approvedHead(delivered.id)).toBe(revision)
        expect((yield* approvalsOf(delivered.id)).events).toEqual([
          { data: expect.objectContaining({ head: revision, carries: build.approval }) }
        ])
      })
    )

    it.effect('gives the approval it recorded again while it stands, so its Event is sent again', () =>
      Effect.gen(function* () {
        const branch = collecting('again')
        const build = yield* into(branch, 'ae'.repeat(20))
        yield* mergeIn(build.changeRequest)
        const delivered = yield* deliver(branch)
        const { lease } = yield* run(orchestrate(lander))

        const inherit = run(
          Effect.flatMap(ProgramRunStore, store =>
            store.inheritApproval(
              lease,
              { changeRequestId: delivered.id, head: delivered.head },
              {
                branchHead: branch => Effect.succeed(host.branches.get(branch) ?? null),
                contains: (revision, ancestor) => Effect.succeed(host.descends(revision, ancestor)),
                parents: revision => Effect.succeed(host.parents.get(revision) ?? [])
              }
            )
          )
        )

        expect(yield* inherit).toMatchObject({ head: true, revision: delivered.head, carries: build.approval })
        expect((yield* approvalsOf(delivered.id)).events).toHaveLength(1)
      })
    )

    it.effect('counts a head looked at once a look its forge cuts off began, but not one its forge failed', () =>
      Effect.gen(function* () {
        const branch = collecting('looked')
        const approved = yield* into(branch, 'a9'.repeat(20))
        yield* mergeIn(approved.changeRequest)
        // Its walk asks the forge whether the commit the merge joined is in the target.
        const delivered = yield* deliver(branch)
        const { lease } = yield* run(orchestrate(lander))

        const walkedHead = (earlier: string | null) =>
          run(
            Effect.flatMap(KitmanDb, db =>
              db.update(changeRequests).set({ walkedHead: earlier }).where(eq(changeRequests.id, delivered.id))
            )
          )

        const looked = run(
          Effect.map(
            Effect.flatMap(KitmanDb, db =>
              db
                .select({ walkedHead: changeRequests.walkedHead })
                .from(changeRequests)
                .where(eq(changeRequests.id, delivered.id))
            ),
            ([row]) => row?.walkedHead
          )
        )

        const inherit = (read: Effect.Effect<never, ForgeProviderError>) =>
          run(
            Effect.flatMap(ProgramRunStore, store =>
              store
                .inheritApproval(
                  lease,
                  { changeRequestId: delivered.id, head: delivered.head },
                  { branchHead: () => read, contains: () => read, parents: () => read }
                )
                .pipe(Effect.timeout('2 seconds'), Effect.ignore)
            )
          )

        yield* walkedHead(null)
        yield* inherit(Effect.never)
        expect(yield* looked).toBe(delivered.head.toLowerCase())

        const failing = Effect.fail(new ForgeProviderError('PROVIDER_UNAVAILABLE', 'GitLab provider is unavailable'))
        yield* walkedHead('earlier')
        yield* inherit(failing)
        expect(yield* looked).toBe('earlier')

        yield* walkedHead(delivered.head.toLowerCase())
        yield* inherit(failing)
        expect(yield* looked).toBeNull()
      })
    )

    it.effect('approves a head above a merge recorded after the head was looked at', () =>
      Effect.gen(function* () {
        const branch = collecting('late-merge')
        const lower = yield* into(branch, 'b1'.repeat(20))
        yield* mergeIn(lower.changeRequest)

        const mergeRevision = (revision: string | null) =>
          run(
            Effect.flatMap(KitmanDb, db =>
              db
                .update(changeRequests)
                .set({ mergeRevision: revision })
                .where(eq(changeRequests.id, lower.changeRequest))
            )
          )

        const lowerMerge = host.branches.get(branch) ?? ''
        // Its merge not yet recorded, as when the forge's Event of it was lost.
        yield* mergeRevision(null)
        const upper = yield* into(branch, 'b2'.repeat(20))
        yield* mergeIn(upper.changeRequest)
        const delivered = yield* deliver(branch)
        expect(yield* approvedHead(delivered.id)).toBeUndefined()
        // The forge's Event of the head, as an open ChangeRequest a merge looks at is one Kitman observed.
        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .update(changeRequests)
              .set({ providerMetadataJson: { headCommitSha: delivered.head } })
              .where(eq(changeRequests.id, delivered.id))
          )
        )

        yield* mergeRevision(lowerMerge)
        const { lease } = yield* plan()

        yield* run(
          Effect.flatMap(ProgramRunStore, store =>
            store.inheritOnMerge(lease, lower.changeRequest, {
              branchHead: branch => Effect.succeed(host.branches.get(branch) ?? null),
              contains: (revision, ancestor) => Effect.succeed(host.descends(revision, ancestor)),
              parents: revision => Effect.succeed(host.parents.get(revision) ?? [])
            })
          )
        )

        expect(yield* approvedHead(delivered.id)).toBe(delivered.head)
      })
    )

    it.effect(
      'reads since the last approved merge under an unapproved one, however many approved merges are above it',
      () =>
        Effect.gen(function* () {
          const branch = collecting('since')
          const first = yield* into(branch, '1a'.repeat(20))
          yield* mergeIn(first.changeRequest)
          const approvedMerge = host.branches.get(branch)
          const unapproved = yield* into(branch, '1b'.repeat(20), false)
          yield* mergeIn(unapproved.changeRequest)

          for (const head of ['1c', '1d', '1e', '1f']) {
            const above = yield* into(branch, head.repeat(20))
            yield* mergeIn(above.changeRequest)
          }

          const delivered = yield* deliver(branch)

          expect(yield* approvedHead(delivered.id)).toBe(approvedMerge)
          expect((yield* approvalsOf(delivered.id)).events).toEqual([])
        })
    )
  })

  it.effect(
    'approves on a Review of only the files a catch-up merge settled, when the head it merged from was approved',
    () =>
      Effect.gen(function* () {
        const builds = yield* build()
        const opened = yield* run(openChangeRequest(builds.lease, 'change-request', 'Evidence'))
        const own = opened?.id ?? ''
        const [from, head, unapproved] = ['5'.repeat(40), '6'.repeat(40), '7'.repeat(40)] as const

        const approving = yield* run(orchestrate(approver))
        const first = yield* approve(approving.lease, 'approve', own, from)

        if (!first.approved) return yield* Effect.die('not approved')

        const conducts = yield* run(orchestrate(approver))
        const report = { from, head, conflicted: ['src/a.ts'], rewritten: ['mig/2.sql'], truncated: false }
        yield* synced(conducts.runId, 'sync:1', { ...report, changed: ['mig/2.sql', 'src/a.ts'] })
        yield* synced(conducts.runId, 'sync:2', { ...report, changed: ['src/a.ts', 'src/b.ts'] })
        yield* synced(conducts.runId, 'sync:3', { ...report, from: unapproved, changed: ['src/a.ts'] })

        const passing = { blocking: false, findings: [] }
        const both = ['src/a.ts', 'mig/2.sql']
        yield* reviewChild(conducts.runId, 'review:1', head, passing, ['src/a.ts'])
        yield* reviewChild(conducts.runId, 'review:2', head, passing, both)
        yield* reviewChild(conducts.runId, 'review:3', head, passing, both)
        yield* reviewChild(conducts.runId, 'review:4', head, passing, both)
        const passed = yield* reviewChild(conducts.runId, 'review:5', head, passing, both)
        yield* reviewChild(conducts.runId, 'review:6', head, passing)

        const byReview = (review: string, carries?: string) =>
          run(
            Effect.flatMap(HostEffects, effects =>
              effects.approveChangeRequest(conducts.lease, {
                step: `approve:${review}`,
                changeRequestId: own,
                head,
                summary: 'The files passed.',
                review,
                ...(carries === undefined ? undefined : { carries })
              })
            )
          )

        expect(yield* byReview('review:1', 'sync:1')).toMatchObject({
          approved: false,
          reason: expect.stringContaining('did not read mig/2.sql')
        })
        expect(yield* byReview('review:2')).toMatchObject({
          approved: false,
          reason: expect.stringContaining('no approval covers the rest')
        })
        expect(yield* byReview('review:3', 'sync:2')).toMatchObject({
          approved: false,
          reason: expect.stringContaining('own diff in src/b.ts')
        })
        expect(yield* byReview('review:4', 'sync:3')).toMatchObject({
          approved: false,
          reason: `Nobody approved ${unapproved}, the head the catch-up merge started from`
        })
        expect(Exit.isFailure(yield* Effect.exit(byReview('review:6', 'sync:1')))).toBe(true)
        expect(yield* byReview('review:5', 'sync:1')).toEqual({ approved: true, reviewId: expect.any(String) })

        const { reviews, events } = yield* approvalsOf(own)
        expect(reviews).toEqual([
          { reviewerActorId: `run:${approving.runId}`, outcome: 'approved', headCommitSha: from },
          { reviewerActorId: `run:${passed}`, outcome: 'approved', headCommitSha: head }
        ])
        expect(events).toContainEqual({
          data: expect.objectContaining({ head, approved: true, carries: first.reviewId })
        })
      })
  )

  it.effect(
    'approves on a Review of only what changed since an approved head, and reads that head as the approved one',
    () =>
      Effect.gen(function* () {
        const builds = yield* build()
        const opened = yield* run(openChangeRequest(builds.lease, 'change-request', 'Evidence'))
        const own = opened?.id ?? ''
        const [approved, head, unapproved] = ['8'.repeat(40), '9'.repeat(40), '0'.repeat(40)] as const

        const conducts = yield* run(orchestrate(conductor))

        const readApproved = run(
          Effect.flatMap(HostEffects, effects => effects.pipelineStatus(conducts.lease, { changeRequestId: own }))
        ).pipe(Effect.map(read => read.approved))

        expect(yield* readApproved).toBeUndefined()

        const approving = yield* run(orchestrate(approver))
        const first = yield* approve(approving.lease, 'approve', own, approved)

        if (!first.approved) return yield* Effect.die('not approved')
        expect(yield* readApproved).toBe(approved)

        const reviews = yield* run(orchestrate(approver))
        const passing = { blocking: false, findings: [] }
        yield* reviewChild(reviews.runId, 'head-review:1', head, passing, undefined, unapproved)
        const passed = yield* reviewChild(reviews.runId, 'head-review:2', head, passing, undefined, approved)

        const byReview = (review: string) =>
          run(
            Effect.flatMap(HostEffects, effects =>
              effects.approveChangeRequest(reviews.lease, {
                step: `head-approve:${review}`,
                changeRequestId: own,
                head,
                summary: 'What changed since passed.',
                review
              })
            )
          )

        expect(yield* byReview('head-review:1')).toMatchObject({
          approved: false,
          reason: expect.stringContaining(`read only what changed since ${unapproved}, which nobody approved`)
        })
        expect(yield* byReview('head-review:2')).toEqual({ approved: true, reviewId: expect.any(String) })
        expect(yield* readApproved).toBe(head)

        // A later comment on the older approved head, and an approval of no head, leave the newest approved head.
        const later = toDate(wallClockMillis() + 60_000)

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db.insert(changeRequestReviews).values(
              [
                { outcome: 'commented' as const, headCommitSha: approved },
                { outcome: 'approved' as const, headCommitSha: null }
              ].map(review => ({
                id: createId(),
                workspaceId,
                teamId,
                changeRequestId: own,
                reviewerActorType: 'human' as const,
                reviewerActorId: 'user-1',
                ...review,
                summary: 'Looked again',
                createdAt: later,
                updatedAt: later
              }))
            )
          )
        )
        expect(yield* readApproved).toBe(head)

        // A person approving the same head on the forge leaves Kitman's approval standing.
        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db.insert(changeRequestReviews).values({
              id: createId(),
              workspaceId,
              teamId,
              changeRequestId: own,
              reviewerActorType: null,
              reviewerActorId: null,
              outcome: 'approved',
              headCommitSha: head,
              summary: 'Approved on GitHub',
              createdAt: toDate(wallClockMillis() + 120_000),
              updatedAt: toDate(wallClockMillis() + 120_000)
            })
          )
        )
        expect(yield* readApproved).toBe(head)

        const recorded = yield* approvalsOf(own)
        expect(recorded.reviews).toContainEqual({
          reviewerActorId: `run:${passed}`,
          outcome: 'approved',
          headCommitSha: head
        })
        expect(recorded.events).toContainEqual({
          data: expect.objectContaining({ head, approved: true, carries: first.reviewId })
        })
      })
  )

  it.effect(
    'reads a Review any Run called that passed the whole change at the head, and approves the head with it',
    () =>
      Effect.gen(function* () {
        const builds = yield* build()
        const opened = yield* run(openChangeRequest(builds.lease, 'change-request', 'Evidence'))
        const own = opened?.id ?? ''
        const [head, other, requested] = ['5'.repeat(40), '6'.repeat(40), '7'.repeat(40)] as const
        const passing = { blocking: false, findings: [] }

        yield* reviewChild(builds.runId, 'review:1', head, { blocking: true, findings: [] })
        const part = yield* reviewChild(builds.runId, 'review:2', head, passing, ['a.ts'])
        yield* reviewChild(builds.runId, 'review:3', other, passing)
        const passed = yield* reviewChild(builds.runId, 'review:4', head, { ...passing, scope: { met: true } })
        const notRun = ['e2e: not configured']

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .update(runs)
              .set({ inputJson: { base: 'abc', head, notRun } })
              .where(eq(runs.id, passed))
          )
        )

        yield* synced(builds.runId, 'sync:1', { from: other, head: other }, 'abc')

        // A Review on the ChangeRequest's branch diffing against a commit no base sync merged in may skip its commits.
        const partway = yield* reviewChild(builds.runId, 'review:partway', head, passing)

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .update(runs)
              .set({ inputJson: { base: other, head } })
              .where(eq(runs.id, partway))
          )
        )

        const conducts = yield* run(orchestrate(approver))

        // A Run off the ChangeRequest's branch diffing against a commit the target may not hold covers too little.
        const elsewhere = yield* reviewChild(conducts.runId, 'review:elsewhere', head, passing)

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .update(runs)
              .set({ inputJson: { base: 'abc', head } })
              .where(eq(runs.id, elsewhere))
          )
        )

        // Newer Reviews that passed nothing whole do not hide the one that did.
        for (let index = 0; index < 21; index++)
          yield* reviewChild(builds.runId, `review:part-${index}`, head, passing, ['a.ts'])

        // A Review that saw a check fail on the head, given by its caller or verified itself, did not pass it.
        const failedOutput = yield* reviewChild(builds.runId, 'review:failed-output', head, {
          ...passing,
          failing: ['test']
        })

        const failedInput = yield* reviewChild(builds.runId, 'review:failed-input', head, passing)

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .update(runs)
              .set({ inputJson: { base: 'origin/develop', head, failing: ['test'] } })
              .where(eq(runs.id, failedInput))
          )
        )

        host.pipelines.set(opened?.number ?? '', { head, jobs: [] })

        const read = run(
          Effect.flatMap(HostEffects, effects => effects.pipelineStatus(conducts.lease, { changeRequestId: own }))
        )

        expect((yield* read).reviewed).toEqual({ review: passed, notRun })

        const reusing = (step: string, reuses: string, approvedHead = head) =>
          run(
            Effect.flatMap(HostEffects, effects =>
              effects.approveChangeRequest(conducts.lease, {
                step,
                changeRequestId: own,
                head: approvedHead,
                summary: 'Reuses a passed Review.',
                reuses
              })
            )
          )

        expect(yield* reusing('reuse:0', elsewhere)).toMatchObject({
          approved: false,
          reason: expect.stringContaining('may not cover the whole change')
        })

        const mixed = yield* run(
          Effect.flip(
            Effect.flatMap(HostEffects, effects =>
              effects.approveChangeRequest(conducts.lease, {
                step: 'reuse:mixed',
                changeRequestId: own,
                head,
                summary: 'Reuses and carries.',
                reuses: passed,
                carries: 'sync:1'
              })
            )
          )
        )

        expect(mixed instanceof ApplicationError && mixed.code).toBe('invalid_input')
        expect(yield* reusing('reuse:partway', partway)).toMatchObject({
          approved: false,
          reason: expect.stringContaining('may not cover the whole change')
        })

        for (const [step, failed] of [
          ['reuse:failed-output', failedOutput],
          ['reuse:failed-input', failedInput]
        ] as const)
          expect(yield* reusing(step, failed)).toMatchObject({
            approved: false,
            reason: expect.stringContaining('saw test fail on')
          })
        expect(yield* reusing('reuse:1', part)).toMatchObject({
          approved: false,
          reason: expect.stringContaining('read only part of the change')
        })
        expect(yield* reusing('reuse:2', passed, other)).toMatchObject({ approved: false })
        expect(yield* reusing('reuse:3', builds.runId)).toMatchObject({
          approved: false,
          reason: expect.stringContaining('no Review')
        })
        expect(yield* reusing('reuse:4', passed)).toEqual({ approved: true, reviewId: expect.any(String) })

        const read2 = yield* read
        expect(read2.approved).toBe(head)
        expect(read2.reviewed).toBeUndefined()
        expect((yield* approvalsOf(own)).reviews).toEqual([
          { reviewerActorId: `run:${passed}`, outcome: 'approved', headCommitSha: head }
        ])

        // A request for changes on a head after its Review passed leaves that Review unused.
        const late = yield* reviewChild(builds.runId, 'review:5', requested, passing)

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db.insert(changeRequestReviews).values({
              id: createId(),
              workspaceId,
              teamId,
              changeRequestId: own,
              reviewerActorType: 'human',
              reviewerActorId: 'user-1',
              outcome: 'changes_requested',
              headCommitSha: requested,
              summary: 'Not this',
              createdAt: toDate(wallClockMillis()),
              updatedAt: toDate(wallClockMillis())
            })
          )
        )
        host.pipelines.set(opened?.number ?? '', { head: requested, jobs: [] })

        expect((yield* read).reviewed).toBeUndefined()
        expect(yield* reusing('reuse:5', late, requested)).toMatchObject({
          approved: false,
          reason: expect.stringContaining('Changes were requested')
        })
      })
  )

  const setRun = (runId: string, values: Partial<typeof runs.$inferInsert>) =>
    run(Effect.flatMap(KitmanDb, db => db.update(runs).set(values).where(eq(runs.id, runId))))

  const passing = { blocking: false, findings: [] }

  const blockedOn = (file: string) => ({
    blocking: true,
    findings: [{ id: `${file}:1`, severity: 'blocker', file, line: 1, detail: 'Unsafe', seats: ['quality'] }]
  })

  /** A completed Review Child Run of `parent` given `input` besides its base and head. */
  const reviewGiven = (parent: string, step: string, head: string, output: JsonObject, input: JsonObject) =>
    Effect.gen(function* () {
      const review = yield* reviewChild(parent, step, head, output)

      yield* setRun(review, {
        inputJson: { base: 'origin/develop', head, ...input },
        createdAt: toDate(wallClockMillis())
      })

      return review
    })

  const approveWith = (
    lease: ProgramLease,
    changeRequest: string,
    head: string,
    by: { readonly review: string; readonly carries?: string } | { readonly reuses: string }
  ) =>
    run(
      Effect.flatMap(HostEffects, effects =>
        effects.approveChangeRequest(lease, {
          step: `approve:${'review' in by ? by.review : by.reuses}`,
          changeRequestId: changeRequest,
          head,
          summary: 'The fix passed.',
          ...by
        })
      )
    )

  const onlyTheFix = { approved: false, reason: expect.stringContaining('read only') }

  /** A revision no other test here reads: Reviews of it count across the Team's Runs. */
  const revision = (prefix: string) => prefix.padEnd(40, '0')

  it.effect(
    'approves on a Review of only a fix when the Reviews it follows up read the whole change, and else not',
    () =>
      Effect.gen(function* () {
        const builds = yield* build()
        const opened = yield* run(openChangeRequest(builds.lease, 'change-request', 'Evidence'))
        const own = opened?.id ?? ''
        const [first, second, head] = [revision('c11'), revision('c12'), revision('c13')] as const
        const [alone, unmet, approved] = [revision('c14'), revision('c15'), revision('c16')] as const
        const { findings } = blockedOn('src/a.ts')

        // A base no sync merged in still counts for the Build's own Reviews, as for its Reviews of the whole change.
        yield* reviewGiven(builds.runId, 'review:1', first, blockedOn('src/a.ts'), { base: 'pinned' })
        yield* reviewGiven(builds.runId, 'review:2', second, blockedOn('src/a.ts'), {
          reviewed: first,
          earlier: findings
        })
        yield* reviewGiven(builds.runId, 'review:3', head, passing, { reviewed: second, earlier: findings })
        yield* reviewGiven(builds.runId, 'review:dropped', head, passing, { reviewed: second, earlier: [] })
        yield* reviewGiven(builds.runId, 'review:earlier', head, passing, { earlier: findings })
        yield* reviewGiven(builds.runId, 'review:branch', head, passing, { reviewed: 'feature' })
        yield* reviewGiven(builds.runId, 'review:unread', head, passing, { reviewed: revision('c17') })
        yield* reviewGiven(builds.runId, 'review:alone', alone, passing, { reviewed: alone })
        yield* reviewGiven(builds.runId, 'review:empty', head, passing, { earlier: [] })

        yield* reviewGiven(builds.runId, 'review:unmet', unmet, { ...passing, scope: { met: false, unmet: ['B'] } }, {})
        yield* reviewGiven(builds.runId, 'review:unjudged', head, passing, { reviewed: unmet })
        yield* reviewGiven(
          builds.runId,
          'review:judged',
          head,
          { ...passing, scope: { met: true, unmet: [] } },
          { reviewed: unmet }
        )

        for (const review of ['dropped', 'earlier', 'branch', 'unread', 'unjudged'])
          expect(yield* approveWith(builds.lease, own, head, { review: `review:${review}` })).toMatchObject(onlyTheFix)

        expect(yield* approveWith(builds.lease, own, alone, { review: 'review:alone' })).toMatchObject(onlyTheFix)

        for (const review of ['3', 'empty', 'judged'])
          expect(yield* approveWith(builds.lease, own, head, { review: `review:${review}` })).toMatchObject({
            approved: true
          })

        // An approval of the head the fix starts from covers the rest.
        const approving = yield* run(orchestrate(approver))
        yield* reviewGiven(builds.runId, 'review:approved', alone, passing, { reviewed: approved })

        expect(yield* approveWith(builds.lease, own, alone, { review: 'review:approved' })).toMatchObject(onlyTheFix)
        expect(yield* approve(approving.lease, 'approve', own, approved)).toMatchObject({ approved: true })
        expect(yield* approveWith(builds.lease, own, alone, { review: 'review:approved' })).toMatchObject({
          approved: true
        })
      })
  )

  it.effect(
    "covers a fix with an earlier Review, or advertises a passed one, only when its Out of scope list is a delivered Task's",
    () =>
      Effect.gen(function* () {
        const builds = yield* build()
        const opened = yield* run(openChangeRequest(builds.lease, 'change-request', 'Evidence'))
        const own = opened?.id ?? ''
        const [first, head, passedHead] = [revision('c51'), revision('c52'), revision('c53')] as const
        const unrelated = yield* newTask()
        const delivered = (yield* linkedTasks(own))[0] ?? ''

        const whole = yield* reviewGiven(builds.runId, 'review:whole', first, passing, { taskOutOfScope: ['SAML'] })
        yield* setRun(whole, { taskId: unrelated })
        yield* reviewGiven(builds.runId, 'review:fix', head, passing, { reviewed: first })

        expect(yield* approveWith(builds.lease, own, head, { review: 'review:fix' })).toMatchObject(onlyTheFix)

        yield* setRun(whole, { taskId: delivered })
        expect(yield* approveWith(builds.lease, own, head, { review: 'review:fix' })).toMatchObject({ approved: true })

        // A newer Review judged by another Task's list hides no older one that may approve.
        const older = yield* reviewGiven(builds.runId, 'review:older', passedHead, passing, {})

        const newer = yield* reviewGiven(builds.runId, 'review:newer', passedHead, passing, {
          taskOutOfScope: ['SAML']
        })

        yield* setRun(older, { completedAt: toDate(wallClockMillis() - 60_000) })
        yield* setRun(newer, { taskId: unrelated, completedAt: toDate(wallClockMillis()) })

        const conducts = yield* run(orchestrate(approver))
        host.pipelines.set(opened?.number ?? '', { head: passedHead, jobs: [] })

        const status = yield* run(
          Effect.flatMap(HostEffects, effects => effects.pipelineStatus(conducts.lease, { changeRequestId: own }))
        )

        expect(status.reviewed).toEqual({ review: older })
        expect(yield* approveWith(conducts.lease, own, passedHead, { reuses: newer })).toMatchObject({
          approved: false,
          reason: expect.stringContaining('does not deliver')
        })
      })
  )

  it.effect('reuses no Review of only a fix that no other covers, whoever started it, nor lets it approve itself', () =>
    Effect.gen(function* () {
      const builds = yield* build()
      const opened = yield* run(openChangeRequest(builds.lease, 'change-request', 'Evidence'))
      const own = opened?.id ?? ''
      const [first, head, elsewhere] = [revision('c21'), revision('c22'), revision('c23')] as const
      const { findings } = blockedOn('src/a.ts')
      const conducts = yield* run(orchestrate(approver))

      yield* reviewGiven(builds.runId, 'review:1', first, blockedOn('src/a.ts'), {})
      yield* reviewGiven(builds.runId, 'review:elsewhere', elsewhere, passing, { base: 'pinned' })

      const started = yield* reviewGiven(builds.runId, 'review:started', head, passing, { reviewed: first })
      const onElsewhere = yield* reviewGiven(builds.runId, 'review:on', head, passing, { reviewed: elsewhere })
      yield* setRun(started, { parentRunId: null, parentDeferredName: null })

      host.pipelines.set(opened?.number ?? '', { head, jobs: [] })

      const read = run(
        Effect.flatMap(HostEffects, effects => effects.pipelineStatus(conducts.lease, { changeRequestId: own }))
      )

      expect((yield* read).reviewed).toBeUndefined()

      for (const reuses of [started, onElsewhere])
        expect(yield* approveWith(conducts.lease, own, head, { reuses })).toMatchObject(onlyTheFix)

      const reviews = yield* run(orchestrate(approver))
      yield* setRun(reviews.runId, { ...reviewRole, inputJson: { changeRequestId: own, reviewed: first } })

      expect(yield* approve(reviews.lease, 'approve', own, head)).toMatchObject(onlyTheFix)

      const passed = yield* reviewGiven(builds.runId, 'review:2', head, passing, { reviewed: first, earlier: findings })

      expect((yield* read).reviewed).toEqual({ review: passed })
      expect(yield* approveWith(conducts.lease, own, head, { reuses: passed })).toMatchObject({ approved: true })
    })
  )

  // A Fix here Build is known by its Input, whatever the Step that called it is named.
  it.effect.each(['call/fix', 'call/followedUp/fix', 'call/repair'])(
    "approves on a Review of a Fix here Build's fix, as the Review that called it read the whole change, from %s",
    parentDeferredName =>
      Effect.gen(function* () {
        const builds = yield* build()
        const opened = yield* run(openChangeRequest(builds.lease, 'change-request', 'Evidence'))
        const own = opened?.id ?? ''
        const [first, head] = [revision('c31'), revision('c32')] as const

        const caller = yield* reviewChild(builds.runId, 'caller', first, {})

        const readAs = (inputJson: JsonObject) =>
          setRun(caller, {
            status: 'running',
            outputJson: null,
            parentRunId: null,
            parentDeferredName: null,
            inputJson
          })

        const fixes = yield* run(orchestrate(approver))

        const fixedAt = (reviewed: string) =>
          setRun(fixes.runId, {
            parentRunId: caller,
            parentDeferredName,
            inputJson: { changeRequestId: own, reviewed }
          })

        yield* reviewGiven(fixes.runId, 'review:1', head, passing, { reviewed: first })
        const byReview = approveWith(fixes.lease, own, head, { review: 'review:1' })

        yield* readAs({ changeRequestId: own })
        yield* fixedAt(revision('c39'))
        expect(yield* byReview).toMatchObject(onlyTheFix)

        yield* fixedAt(first)
        yield* readAs({ changeRequestId: 'another' })
        expect(yield* byReview).toMatchObject(onlyTheFix)

        yield* readAs({ changeRequestId: own, reviewed: revision('c38') })
        expect(yield* byReview).toMatchObject(onlyTheFix)

        yield* readAs({ changeRequestId: own })
        expect(yield* byReview).toMatchObject({ approved: true })

        // A Build from it the review called to open another ChangeRequest is given no head it reviewed.
        yield* setRun(fixes.runId, {
          parentRunId: caller,
          parentDeferredName: 'call/fix',
          inputJson: { words: 'Fix what the review found' }
        })
        expect(yield* approveWith(fixes.lease, own, head, { review: 'review:1' })).toMatchObject(onlyTheFix)
      })
  )

  it.effect(
    'takes a Run by its role, not its Loop id: of any Loop that declares review, or of a Review built before roles',
    () =>
      Effect.gen(function* () {
        const builds = yield* build()
        const opened = yield* run(openChangeRequest(builds.lease, 'change-request', 'Evidence'))
        const own = opened?.id ?? ''
        const head = revision('c61')
        const conducts = yield* run(orchestrate(approver))

        const passedBy = (loop: typeof reviewer) =>
          Effect.gen(function* () {
            const { runId } = yield* run(orchestrate(loop))

            yield* setRun(runId, {
              status: 'completed',
              repoBindingId,
              inputJson: { base: 'origin/develop', head },
              outputJson: passing
            })

            return runId
          })

        const declared = yield* passedBy(secondOpinion)
        const beforeRoles = yield* passedBy(unroledReview)
        const byIdAlone = yield* passedBy(unroledReview)
        yield* setRun(byIdAlone, { role: null })

        expect((yield* runRow(declared))?.role).toBe('review')
        expect((yield* runRow(beforeRoles))?.role).toBe('review')
        expect((yield* runRow(conducts.runId))?.role).toBeNull()

        expect(yield* approveWith(conducts.lease, own, head, { reuses: byIdAlone })).toMatchObject({
          approved: false,
          reason: expect.stringContaining('no Review')
        })

        for (const reuses of [declared, beforeRoles])
          expect(yield* approveWith(conducts.lease, own, head, { reuses })).toMatchObject({ approved: true })

        const [first, fixed] = [revision('c62'), revision('c63')] as const
        const caller = (yield* run(orchestrate(unroledReview))).runId
        yield* setRun(caller, { status: 'running', inputJson: { changeRequestId: own } })

        const fixes = yield* run(orchestrate(approver))
        yield* setRun(fixes.runId, {
          parentRunId: caller,
          parentDeferredName: 'call/fix',
          inputJson: { changeRequestId: own, reviewed: first }
        })
        yield* reviewGiven(fixes.runId, 'review:fix', fixed, passing, { reviewed: first })

        const fixedHere = approveWith(fixes.lease, own, fixed, { review: 'review:fix' })
        expect(yield* fixedHere).toMatchObject({ approved: true })

        yield* setRun(caller, { role: null })
        expect(yield* fixedHere).toMatchObject(onlyTheFix)
      })
  )

  it.effect('approves on a Review of a fix of merged files when the head the merge started from was approved', () =>
    Effect.gen(function* () {
      const builds = yield* build()
      const opened = yield* run(openChangeRequest(builds.lease, 'change-request', 'Evidence'))
      const own = opened?.id ?? ''
      const [from, merged, again, head] = [revision('c41'), revision('c42'), revision('c43'), revision('c44')] as const
      const { findings } = blockedOn('src/a.ts')
      const conducts = yield* run(orchestrate(approver))
      const report = { rewritten: [], truncated: false }
      const handedBack = { reviewed: again, earlier: findings }
      const byReview = (review: string) => approveWith(builds.lease, own, head, { review })

      yield* synced(conducts.runId, 'sync:1', {
        ...report,
        from,
        head: merged,
        conflicted: ['src/a.ts'],
        changed: ['src/a.ts']
      })
      yield* synced(conducts.runId, 'sync:2', { ...report, from: merged, head: again, conflicted: [], changed: [] })
      const files = yield* reviewChild(conducts.runId, 'review:1', again, blockedOn('src/a.ts'), ['src/a.ts'])
      yield* reviewGiven(builds.runId, 'review:1', head, passing, handedBack)

      expect(yield* byReview('review:1')).toMatchObject(onlyTheFix)

      const approving = yield* run(orchestrate(approver))
      yield* approve(approving.lease, 'approve', own, from)

      const readAs = (input: JsonObject) =>
        setRun(files, { inputJson: { base: 'origin/develop', head: again, ...input } })

      for (const input of [{ files: ['src/b.ts'] }, { files: ['src/a.ts'], since: from }]) {
        yield* readAs(input)
        expect(yield* byReview('review:1')).toMatchObject(onlyTheFix)
      }

      yield* readAs({ files: ['src/a.ts'], since: again })
      expect(yield* byReview('review:1')).toMatchObject({ approved: true })
    })
  )

  it.effect('refuses an approval to a Run its Loop did not grant approve_change_request', () =>
    Effect.gen(function* () {
      const { lease } = yield* run(orchestrate(reviewer))

      const refused = yield* run(
        Effect.flip(
          Effect.flatMap(HostEffects, effects =>
            effects.approveChangeRequest(lease, {
              step: 'approve',
              changeRequestId,
              head: 'c'.repeat(40),
              summary: 'x'
            })
          )
        )
      )

      expect(refused instanceof ApplicationError && refused.code).toBe('capability_denied')
    })
  )

  it.effect('refuses to release for a Run its Loop did not grant publish_release', () =>
    Effect.gen(function* () {
      const { lease } = yield* run(orchestrate(reviewer))
      const refused = yield* run(Effect.flip(publish(lease, 'tag')))
      host.tags.set('v5.0.0', 'refused-1')

      const recorded = yield* run(
        Effect.flip(
          Effect.flatMap(HostEffects, effects =>
            effects.recordRelease(lease, {
              step: 'held',
              tag: 'v5.0.0',
              revision: 'refused-1',
              title: 'v5.0.0',
              notes: ''
            })
          )
        )
      )

      expect([refused, recorded].map(error => error instanceof ApplicationError && error.code)).toEqual([
        'capability_denied',
        'capability_denied'
      ])
    })
  )

  it.effect("records a Run's deploy once per Step, and deployTarget then reads what the target runs", () =>
    Effect.gen(function* () {
      const { runId, lease } = yield* run(orchestrate(releaser))
      const target = `${id}-production`

      const deployTarget = () => run(Effect.flatMap(ProgramRunStore, store => store.deployTarget(lease, target)))

      const record = (step: string, tag: string, status: 'deployed' | 'failed') =>
        run(
          Effect.flatMap(ProgramRunStore, store =>
            store.recordDeploy(lease, { step, target, tag, revision: `${tag}-sha`, status })
          )
        )

      expect(yield* deployTarget()).toEqual({ target, order: [] })

      const deployed = yield* record('deploy', 'v7.0.0', 'deployed')
      const again = yield* record('deploy', 'v7.0.0', 'deployed')

      expect(again).toEqual(deployed)
      expect(deployed).toMatchObject({ repoBindingId, target, tag: 'v7.0.0', source: 'run', runId })
      expect(yield* deployTarget()).toEqual({
        target,
        running: { tag: 'v7.0.0', revision: 'v7.0.0-sha', since: deployed.deployedAt },
        order: []
      })

      yield* record('deploy:next', 'v7.1.0', 'failed')
      expect((yield* deployTarget()).running?.tag).toBe('v7.0.0')

      const listing = (deployTargetsJson: string[]) =>
        run(
          Effect.flatMap(KitmanDb, db =>
            db.update(repoBindings).set({ deployTargetsJson }).where(eq(repoBindings.id, repoBindingId))
          )
        )

      yield* listing(['staging', target])
      expect((yield* deployTarget()).order).toEqual(['staging', target])
      yield* listing([])

      const promotesBy = (layer: { readonly teamId?: string; readonly missionId?: string }, promote: boolean) =>
        run(
          Effect.flatMap(KitmanDb, db =>
            db
              .insert(loopInputDefaults)
              .values({ workspaceId, ...layer, loopSlug: 'deploy', valuesJson: { promote }, changedByUserId: 'user-1' })
          )
        )

      yield* promotesBy({}, true)
      expect((yield* deployTarget()).promotes).toBe(true)
      yield* promotesBy({ teamId }, false)
      expect(yield* deployTarget()).not.toHaveProperty('promotes')
      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.delete(loopInputDefaults).where(eq(loopInputDefaults.workspaceId, workspaceId))
        )
      )

      const finished = yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .select({ payload: eventLog.payloadJson })
            .from(eventLog)
            .where(and(eq(eventLog.workspaceId, workspaceId), eq(eventLog.eventType, 'deploy.finished')))
            .orderBy(eventLog.occurredAt)
        )
      )

      expect(finished.map(event => event.payload)).toEqual([
        expect.objectContaining({ target, tag: 'v7.0.0', status: 'deployed', revision: 'v7.0.0-sha' }),
        expect.objectContaining({ target, tag: 'v7.1.0', status: 'failed' })
      ])
    })
  )

  it.effect(
    "liveBranches lists open Projects' and Milestones' branches and released branches, past the merged ChangeRequest's own",
    () =>
      Effect.gen(function* () {
        const { lease } = yield* run(orchestrate(conductor, { fresh: true }))
        const merged = `${id}-live-merged`
        const at = (minutes: number) => toDate(Date.UTC(2026, 10, 1, 0, minutes))

        const liveBranches = (changeRequest: string) =>
          run(Effect.flatMap(ProgramRunStore, store => store.liveBranches(lease, changeRequest)))

        yield* run(
          Effect.gen(function* () {
            const db = yield* KitmanDb
            const now = at(0)

            const changeRequest = (row: {
              readonly id: string
              readonly source: string
              readonly target: string
              readonly mergedAt: Date
              readonly status?: 'open'
            }) => ({
              id: row.id,
              workspaceId,
              teamId,
              repoBindingId,
              provider: 'gitlab' as const,
              host: 'gitlab.com',
              owner: `acme-${id}`,
              repositoryName: 'platform',
              providerRepositoryId: '42',
              url: `https://gitlab.com/acme/platform/-/merge_requests/${row.id}`,
              externalId: row.id,
              title: row.id,
              sourceBranch: row.source,
              targetBranch: row.target,
              status: row.status ?? ('merged' as const),
              mergeRevision: row.status === undefined ? `${row.id}-sha` : null,
              mergedAt: row.status === undefined ? row.mergedAt : null,
              lastObservedAt: row.mergedAt,
              createdByActorType: 'human' as const,
              createdByActorId: 'user-1',
              createdAt: row.mergedAt,
              updatedAt: row.mergedAt
            })

            yield* db.insert(changeRequests).values([
              changeRequest({ id: merged, source: 'fix/live', target: 'main', mergedAt: at(30) }),
              changeRequest({ id: `${id}-live-back`, source: 'release/0.9', target: 'main', mergedAt: at(20) }),
              changeRequest({
                id: `${id}-live-into-release`,
                source: 'fix/old',
                target: 'release/0.9',
                mergedAt: at(30)
              }),
              changeRequest({
                id: `${id}-live-into-project`,
                source: 'fix/next',
                target: 'project/open',
                mergedAt: at(30)
              }),
              changeRequest({
                id: `${id}-live-into-maint`,
                source: 'fix/maint',
                target: 'maint/2.x',
                mergedAt: at(30)
              }),
              changeRequest({
                id: `${id}-live-into-integration`,
                source: 'fix/part',
                target: 'integration/x',
                mergedAt: at(30)
              }),
              changeRequest({
                id: `${id}-live-integration`,
                source: 'integration/x',
                target: 'main',
                mergedAt: at(30),
                status: 'open'
              })
            ])

            yield* db.insert(teams).values({
              id: `${id}-live-secret`,
              organizationId: workspaceId,
              name: 'Secret',
              visibility: 'private',
              createdAt: now,
              updatedAt: now
            })

            const project = (suffix: string, status: 'active' | 'canceled', visibility: 'workspace' | 'private') => ({
              id: `${id}-live-${suffix}`,
              workspaceId,
              name: `Project ${suffix}`,
              status,
              visibility,
              targetBranch: `project/${suffix}`,
              createdAt: now,
              updatedAt: now
            })

            yield* db
              .insert(projects)
              .values([
                project('open', 'active', 'workspace'),
                project('hidden', 'active', 'private'),
                project('canceled', 'canceled', 'workspace'),
                project('elsewhere', 'active', 'workspace')
              ])

            yield* db.insert(milestones).values([
              {
                id: `${id}-live-rc`,
                missionId: `${id}-live-open`,
                name: 'RC',
                position: 0,
                targetBranch: 'milestone/rc',
                createdAt: now,
                updatedAt: now
              },
              {
                id: `${id}-live-done`,
                missionId: `${id}-live-open`,
                name: 'Done',
                position: 1,
                targetBranch: 'milestone/done',
                createdAt: now,
                updatedAt: now
              }
            ])

            const task = (number: number, scope: { projectId: string; milestoneId?: string }, done = false) =>
              Effect.gen(function* () {
                const task = `${id}-live-task-${number}`

                yield* seedTask(db, {
                  id: task,
                  workspaceId,
                  teamId,
                  key: 'ENG',
                  number,
                  title: task,
                  ...(done ? { state: 'Done' as const } : undefined)
                })
                yield* db
                  .update(tasks)
                  .set({
                    missionId: scope.projectId,
                    milestoneId: scope.milestoneId ?? null,
                    repoBindingId: number === 44 ? null : repoBindingId
                  })
                  .where(eq(tasks.id, task))
              })

            yield* task(40, { projectId: `${id}-live-open`, milestoneId: `${id}-live-rc` })
            yield* task(41, { projectId: `${id}-live-open`, milestoneId: `${id}-live-done` }, true)
            yield* task(42, { projectId: `${id}-live-hidden` })
            yield* task(43, { projectId: `${id}-live-canceled` })
            // In no repository: the Team names no default one here.
            yield* task(44, { projectId: `${id}-live-elsewhere` })

            const release = (tag: string, branch: string, publishedAt: Date) => ({
              id: `${id}-live-release-${tag}`,
              workspaceId,
              teamId,
              repoBindingId,
              tag: `${id}-${tag}`,
              version: tag,
              prerelease: false,
              branch,
              source: 'run' as const,
              // Read already, so no test that reads pending Releases' contents meets these.
              state: 'read' as const,
              publishedAt,
              createdAt: now,
              updatedAt: now
            })

            yield* db
              .insert(releaseRecords)
              .values([
                release('1.0.0', 'release/1.x', at(5)),
                release('1.1.0', 'release/1.x', at(10)),
                release('0.9.1', 'release/0.9', at(15)),
                release('2.0.0', 'main', at(25)),
                release('3.0.0', 'fix/live', at(25)),
                { ...release('4.0.0', 'release/secret', at(25)), teamId: `${id}-live-secret` }
              ])
          })
        )

        // Other tests here cut Releases in the same repository, such as from develop.
        const ours = new Set([
          'milestone/rc',
          'milestone/done',
          'project/open',
          'project/hidden',
          'project/canceled',
          'project/elsewhere',
          'release/1.x',
          'release/0.9',
          'main',
          'fix/live',
          'release/secret',
          'maint/2.x',
          'integration/x'
        ])

        const live = yield* liveBranches(merged)

        // The private Project and the private Team's Release are not for the Run's readers.
        expect({ branches: live.branches.filter(found => ours.has(found.branch)) }).toEqual({
          branches: [
            { branch: 'milestone/rc', source: 'milestone', name: 'RC' },
            { branch: 'project/open', source: 'mission', name: 'Project open' },
            { branch: 'release/1.x', source: 'release', name: `${id}-1.1.0` }
          ]
        })

        const refused = yield* run(
          Effect.flatMap(ProgramRunStore, store => store.liveBranches(lease, changeRequestId)).pipe(Effect.flip)
        )

        expect(refused).toMatchObject({
          code: 'step_refused',
          message: `ChangeRequest ${changeRequestId} is not merged`
        })

        const releasing = yield* run(orchestrate(releaser, { fresh: true }))

        expect(
          yield* run(
            Effect.flatMap(ProgramRunStore, store => store.liveBranches(releasing.lease, merged)).pipe(Effect.flip)
          )
        ).toMatchObject({ code: 'capability_denied' })

        // The default branch has Releases too, but no branch it left: a merge into a released branch does not offer it.
        expect({
          branches: (yield* liveBranches(`${id}-live-into-release`)).branches.filter(found => ours.has(found.branch))
        }).toEqual({
          branches: [
            { branch: 'fix/live', source: 'release', name: `${id}-3.0.0` },
            { branch: 'milestone/rc', source: 'milestone', name: 'RC' },
            { branch: 'project/open', source: 'mission', name: 'Project open' },
            { branch: 'release/1.x', source: 'release', name: `${id}-1.1.0` }
          ]
        })

        // A branch with no Release yet that nothing takes on is where the change ends: the others still need it.
        expect({
          branches: (yield* liveBranches(`${id}-live-into-maint`)).branches.filter(found => ours.has(found.branch))
        }).toEqual({
          branches: [
            { branch: 'fix/live', source: 'release', name: `${id}-3.0.0` },
            { branch: 'milestone/rc', source: 'milestone', name: 'RC' },
            { branch: 'project/open', source: 'mission', name: 'Project open' },
            { branch: 'release/0.9', source: 'release', name: `${id}-0.9.1` },
            { branch: 'release/1.x', source: 'release', name: `${id}-1.1.0` }
          ]
        })

        // A Project's branch, or one with its own open ChangeRequest, takes its merges on.
        expect(yield* liveBranches(`${id}-live-into-project`)).toEqual({ branches: [] })
        expect(yield* liveBranches(`${id}-live-into-integration`)).toEqual({ branches: [] })
      })
  )

  it.effect("a Run's Deploy wakes a wait on its deploy.finished, and keeps its tag and revision trimmed", () =>
    Effect.gen(function* () {
      const target = `${id}-awaited`
      const waiter = yield* run(orchestrate(reviewer, { fresh: true }))
      const now = wallClockMillis()

      const waiting = () => run(Effect.flatMap(ProgramRunStore, store => store.waiting(waiter.runId)))

      yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.awaitEvent(waiter.lease, {
            step: 'deployed',
            deferredName: 'wait_for/deployed',
            event: 'deploy.finished',
            filter: { target, tag: 'v8.0.0', revision: 'v8-sha' },
            startedAt: toDate(now),
            timeoutAt: toDate(now + 60_000)
          })
        )
      )
      expect(yield* waiting()).toHaveLength(1)

      const { lease } = yield* run(orchestrate(releaser, { fresh: true }))

      yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.recordDeploy(lease, {
            step: 'deploy',
            target,
            tag: ' v8.0.0\n',
            revision: 'v8-sha\n',
            status: 'deployed'
          })
        )
      )

      expect(yield* waiting()).toEqual([])
    })
  )

  it.effect('refuses to record a deploy for a Run its Loop did not grant publish_release', () =>
    Effect.gen(function* () {
      const { lease } = yield* run(orchestrate(reviewer))

      const refused = yield* run(
        Effect.flip(
          Effect.flatMap(ProgramRunStore, store =>
            store.recordDeploy(lease, { step: 'deploy', target: 'production', tag: 'v1.0.0', status: 'deployed' })
          )
        )
      )

      expect(refused instanceof ApplicationError && refused.code).toBe('capability_denied')
    })
  )

  const sha = (name: string) => Buffer.from(name).toString('hex').padEnd(40, '0').slice(0, 40)

  const web: SurfaceDefinition = {
    name: 'web',
    address: 'http://localhost:$PORT',
    up: { command: 'serve' },
    capture: { module: './capture.ts' },
    ports: ['PORT'],
    secrets: [],
    variants: { wide: { width: 1440 }, narrow: { width: 390 } },
    postgres: false,
    paths: ['apps/web/**'],
    guide: 'apps/web/DESIGN.md',
    skills: ['browse']
  }

  const admin: SurfaceDefinition = { ...web, name: 'admin', secrets: ['QA_PASSWORD'], guide: 'apps/admin/GUIDE.md' }

  const missingGuide = { surface: 'admin', path: 'apps/admin/GUIDE.md', message: 'It is not there' }

  const claimant = {
    workspaceId,
    teamIds: [teamId],
    runnerId,
    runnerReplicaId: replica,
    personalOwnerUserId: 'user-1',
    leaseDurationSeconds: 60
  }

  /** Runs a `surfaces` Step of a Run with no Task, on a Runner that reads `web` and `admin` at `main`'s head. */
  const described = Effect.gen(function* () {
    const store = yield* ProgramRunStore
    const { runId, lease } = yield* orchestrate(looker, { fresh: true })
    const baseCommit = host.branches.get('main') ?? ''

    yield* store.startVerification(lease, {
      step: 'surfaces',
      deferredName: 'surfaces/surfaces',
      surfaces: { kind: 'describe' }
    })
    yield* store.suspend(lease)

    const before = yield* store.claimVerification({
      ...claimant,
      pool: 'io',
      capacitySlot: 'slot-2',
      idempotencyKey: createId()
    })

    if (before?.verification.runId === runId)
      return yield* Effect.die('a Runner that brings up no Surfaces claimed the read of them')

    const claimed = yield* store.claimVerification({
      ...claimant,
      pool: 'io',
      capacitySlot: 'slot-2',
      idempotencyKey: createId(),
      bringsUpSurfaces: true
    })

    if (claimed?.verification.runId !== runId) return yield* Effect.die('the read of Surfaces was not claimed')

    yield* store.completeVerification(
      {
        workUnitId: claimed.verification.id,
        leaseOwnerId: runnerId,
        runnerReplicaId: replica,
        leaseId: claimed.unit.leaseId ?? '',
        attempt: claimed.verification.attempt,
        fencingToken: claimed.unit.fencingToken ?? '',
        capacitySlot: 'slot-2'
      },
      {
        status: 'completed',
        evidence: {
          head: { revision: baseCommit, tree: sha('tree'), checks: [] },
          surfaces: {
            kind: 'described',
            baseCommit,
            surfaces: [
              { definition: web, guide: { path: 'apps/web/DESIGN.md', text: '# Web' } },
              { definition: admin, guide: null }
            ],
            problems: [missingGuide]
          }
        }
      }
    )

    const [settled] = yield* (yield* KitmanDb)
      .select({ result: runVerifications.resultJson })
      .from(runVerifications)
      .where(eq(runVerifications.runId, runId))

    return { runId, baseCommit, result: settled?.result }
  })

  /** Gives an agent Step of the Run `refs`, and claims it on a Runner that brings Surfaces up. */
  const looking = (runId: string, refs: readonly SurfaceRef[]) =>
    Effect.gen(function* () {
      const store = yield* ProgramRunStore

      const next = () => store.claimOrchestration({ ...claimant, capacitySlot: 'slot-1', idempotencyKey: createId() })

      let orchestration = yield* next()

      // On a slow host the lease of an earlier test's Run may have run out, which puts that Run first.
      for (let tries = 0; tries < 20 && orchestration !== undefined && orchestration.runId !== runId; tries++) {
        yield* store.suspend(leaseOf(orchestration))
        orchestration = yield* next()
      }

      if (orchestration?.runId !== runId) return yield* Effect.die('the Run does not go on')

      const { stepAttemptId } = yield* store.startAgentStep(leaseOf(orchestration), {
        step: 'look',
        deferredName: 'agent_work/look',
        role: 'reviewer',
        agentId: 'agent-reviewer',
        prompt: 'Look at it',
        outputSchema: { type: 'object' },
        surfaces: refs
      })

      yield* store.suspend(leaseOf(orchestration))

      const claim = (bringsUpSurfaces: boolean) =>
        store.claimAgentStep({
          ...claimant,
          pool: 'io',
          capacitySlot: 'slot-3',
          idempotencyKey: createId(),
          harnesses: ['pi'],
          defaultHarness: 'pi',
          sandboxBackends: ['host'],
          readsProfiles: true,
          bringsUpSurfaces
        })

      const before = yield* claim(false)

      if (before?.attempt.id === stepAttemptId)
        return yield* Effect.die('a Runner that brings up no Surfaces claimed the agent Step')

      const claimed = yield* claim(true)

      if (claimed?.attempt.id !== stepAttemptId) return yield* Effect.die('the agent Step was not claimed')

      const lease: ProgramLease = {
        workUnitId: stepAttemptId,
        leaseOwnerId: runnerId,
        runnerReplicaId: replica,
        leaseId: claimed.unit.leaseId ?? '',
        attempt: claimed.attempt.attempt,
        fencingToken: claimed.unit.fencingToken ?? '',
        capacitySlot: 'slot-3'
      }

      return { lease, launch: claimed.attempt.launchJson }
    })

  const mainAt = (name: string) => Effect.sync(() => host.branches.set('main', sha(name)))

  it.effect("describes the repository's Surfaces at the target branch head for a Run with no Task", () =>
    Effect.gen(function* () {
      yield* mainAt('described')

      const { runId, baseCommit, result } = yield* run(described)

      expect(baseCommit).toBe(sha('described'))
      expect(yield* run(runRow(runId))).toMatchObject({ taskId: null })
      expect(result).toEqual({
        binding: { repoBindingId, baseCommit },
        surfaces: [
          {
            name: 'web',
            paths: ['apps/web/**'],
            guide: { path: 'apps/web/DESIGN.md', text: '# Web' },
            variants: ['wide', 'narrow'],
            hasCapture: true,
            skills: ['browse'],
            definitionDigest: surfaceDefinitionDigest(web)
          },
          {
            name: 'admin',
            paths: ['apps/web/**'],
            guide: null,
            variants: ['wide', 'narrow'],
            hasCapture: true,
            skills: ['browse'],
            definitionDigest: surfaceDefinitionDigest(admin)
          }
        ],
        problems: [missingGuide]
      })
    })
  )

  it.effect('gives an agent Step the approved definition of its Surface, and lists its skills', () =>
    Effect.gen(function* () {
      yield* mainAt('approved')

      const { runId, baseCommit } = yield* run(described)

      // The target branch moves on; the commit the Surface was read at stays on it.
      host.branches.set('main', sha('later'))
      host.parents.set(sha('later'), [baseCommit])

      const ref: SurfaceRef = {
        name: 'web',
        repoBindingId,
        baseCommit,
        definitionDigest: surfaceDefinitionDigest(web),
        commit: sha('head')
      }

      const { lease, launch } = yield* run(looking(runId, [ref]))

      expect(launch).toMatchObject({ surfaces: [ref], skills: ['browse'] })

      const approved = (asked: SurfaceRef, under = lease) =>
        run(Effect.exit(Effect.flatMap(HostEffects, effects => effects.approvedSurface(under, asked))))

      const refusal = (asked: SurfaceRef, under = lease) =>
        Effect.map(approved(asked, under), exit => {
          const error = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined

          return error instanceof ApplicationError ? { code: error.code, message: error.message } : undefined
        })

      expect(yield* approved(ref)).toEqual(Exit.succeed(web))

      const other = 'f'.repeat(64)
      const mismatch = yield* refusal({ ...ref, definitionDigest: other })

      expect(mismatch?.code).toBe('SurfaceDefinitionMismatch')
      expect(mismatch?.message).toContain('Surface web')
      expect(mismatch?.message).toContain(other)
      expect(mismatch?.message).toContain(surfaceDefinitionDigest(web))

      expect((yield* refusal({ ...ref, repoBindingId: 'another-repo' }))?.code).toBe('SurfaceBindingRefused')
      expect((yield* refusal({ ...ref, baseCommit: sha('head') }))?.code).toBe('SurfaceCommitRefused')
      expect((yield* refusal({ ...ref, name: 'gone' }))?.code).toBe('SurfaceNotDescribed')

      expect(yield* approved({ ...ref, name: 'admin', definitionDigest: surfaceDefinitionDigest(admin) })).toEqual(
        Exit.succeed(admin)
      )

      expect((yield* refusal(ref, { ...lease, fencingToken: '0' }))?.code).toBe('stale_lease')
    })
  )

  it.effect('fails a surfaces Step of a Run with no repository, saying so', () =>
    Effect.gen(function* () {
      const { runId, lease } = yield* run(orchestrate(looker, { fresh: true }))

      yield* run(Effect.flatMap(KitmanDb, db => db.update(runs).set({ repoBindingId: null }).where(eq(runs.id, runId))))

      const refused = yield* run(
        Effect.flip(
          Effect.flatMap(ProgramRunStore, store =>
            store.startVerification(lease, {
              step: 'surfaces',
              deferredName: 'surfaces/surfaces',
              surfaces: { kind: 'describe' }
            })
          )
        )
      )

      expect(refused.message).toBe('The Run has no repository to read Surfaces of')
    })
  )
})
