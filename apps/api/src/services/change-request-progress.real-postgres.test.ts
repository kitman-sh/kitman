import { afterAll, describe, expect, it } from '@effect/vitest'
import { EventService, ReleaseRecords } from '@kitman/application'
import { createId, LiveEventTypes, type TriggerIngress } from '@kitman/core'
import { hmacSha256 } from '@kitman/core/crypto'
import { isJsonObject, type JsonValue } from '@kitman/core/runtime-type'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  changeRequestReviews,
  changeRequests,
  changeRequestTasks,
  integrations,
  liveEvents as storedLiveEvents,
  members,
  notifications,
  organizations,
  questions,
  repoBindings,
  runMessageObservations,
  runMessages,
  runs,
  stepAttempts,
  taskLinks,
  users
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { Notifications, TaskCommands, TaskQueries, TeamCommands, TeamQueries } from '@kitman/tasks/application'
import { UserId, type NotificationKind, type Task } from '@kitman/tasks/domain'
import { TasksLive } from '@kitman/tasks/infrastructure'
import { and, getTableColumns, eq, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import type { ActorContext } from '../auth/actor-context'
import { ForgeClient } from '../forge-gateway/client'
import { DeliveryForge } from '../forge-gateway/forge'
import { forgeProvider, type ForgeAccess } from '../forge-gateway/provider'
import { documented, recorded, replay } from '../forge-gateway/replay.test-support'
import { Db, DbLive } from '../infra/db'
import { ChangeRequestProviderService, ChangeRequestProviderServiceLive } from './change-request-provider.service'
import { ChangeRequestService, ChangeRequestServiceLive, type ChangeRequestUpdateInput } from './change-request.service'
import { ForgeConnectionServiceLive } from './forge-connection.service'
import { HostResolver } from './forge-http'
import { CredentialEncryptionService } from './credential-encryption.service'
import { AppConfig } from '../infra/config'
import { LiveEventFanoutNoop } from './live-event-fanout.service'
import { LiveEventService, LiveEventServiceLive } from './live-event.service'
import { WorkspaceAccessService } from './workspace-access.service'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `cr-progress-${process.pid}-${wallClockMillis()}-${createId()}`

const webhookSecret = 'github-webhook-secret'

const privateKey = Effect.promise(() =>
  crypto.subtle
    .generateKey(
      { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
      true,
      ['sign']
    )
    .then(pair => crypto.subtle.exportKey('pkcs8', pair.privateKey))
).pipe(
  Effect.map(
    pkcs8 => `-----BEGIN PRIVATE KEY-----\n${Buffer.from(pkcs8).toString('base64')}\n-----END PRIVATE KEY-----`
  ),
  Effect.cached,
  Effect.runSync
)

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

const database = DbLive.pipe(Layer.provide(client))

const tasks = TasksLive.pipe(Layer.provide(client))

const access = Layer.succeed(
  WorkspaceAccessService,
  WorkspaceAccessService.of({ requireWorkspaceMember: () => Effect.succeed({ workspaceRole: 'owner' }) })
)

const credentials = Layer.succeed(
  CredentialEncryptionService,
  CredentialEncryptionService.of({
    encryptJson: () => Effect.die('not used'),
    decryptJson: () => Effect.map(privateKey, pem => ({ webhookSecret, privateKey: pem, accessToken: 'forge-token' }))
  })
)

/** The Events the webhooks admitted, in order. */
const admitted: TriggerIngress[] = []

const events = Layer.succeed(
  EventService,
  EventService.of({
    ingest: input =>
      Effect.sync(() => {
        admitted.push(input.ingress)

        return { event: input.ingress.event, starts: [] }
      })
  })
)

const liveEvents = LiveEventServiceLive.pipe(Layer.provide(Layer.mergeAll(database, access, LiveEventFanoutNoop)))

// SAFETY: a pasted GitHub App connection reads no deployment config.
const connections = ForgeConnectionServiceLive.pipe(
  Layer.provide(Layer.mergeAll(database, credentials, Layer.succeed(AppConfig, {} as never)))
)

const services = Layer.mergeAll(ChangeRequestProviderServiceLive, ChangeRequestServiceLive).pipe(
  Layer.provide(
    Layer.mergeAll(
      database,
      tasks,
      access,
      credentials,
      events,
      liveEvents,
      connections,
      Layer.succeed(ReleaseRecords)({
        readPending: Effect.succeed({ read: 0, failed: 0 }),
        record: () => Effect.undefined,
        recordPublished: () => Effect.undefined
      })
    )
  )
)

/** Every URL the fake forges were asked for. */
const forgeReads: string[] = []

// GitHub is answered through the runtime, not a stubbed global: under `isolate: false` an earlier file in the worker can
// have read `fetch` first, and FetchHttpClient keeps the first one it reads.
const githubFetch: typeof globalThis.fetch = Object.assign(
  (request: RequestInfo | URL) => {
    const url = request instanceof Request ? request.url : String(request)
    forgeReads.push(url)
    const answer = url.startsWith('https://gitlab.com/') ? gitlab(url) : github(url)

    return Promise.resolve(
      answer === undefined ? new Response('not found', { status: 404 }) : Response.json(answer, { status: 200 })
    )
  },
  { preconnect: () => undefined }
)

const runtime = ManagedRuntime.make(
  Layer.mergeAll(services, database, tasks, liveEvents).pipe(
    Layer.provideMerge(Layer.succeed(FetchHttpClient.Fetch, githubFetch)),
    // The forges' hosts resolve to a public address, never through a DNS the test may not have.
    Layer.provideMerge(Layer.succeed(HostResolver, () => Effect.succeed(['93.184.215.14'])))
  )
)

type Services = Layer.Success<typeof services | typeof database | typeof tasks | typeof liveEvents>

const run = <A, E>(effect: Effect.Effect<A, E, Services>) => Effect.promise(() => runtime.runPromise(effect))

/** The head pull request #45 merged at, the merge commit it left, and the commit of `master` that merged onto. */
const approvedRevisions = { head: 'a5'.repeat(20), merge: '45'.repeat(20), onto: 'b0'.repeat(20) }

/** What GitHub answers about pull request #44 when Kitman reconciles it: merged. */
const github = (url: string) => {
  if (url.endsWith('/access_tokens')) return { token: 'installation-token', permissions: {} }

  if (url.endsWith(`/commits/${approvedRevisions.merge}`))
    return {
      sha: approvedRevisions.merge,
      commit: { message: 'Merge #45', author: {}, committer: {} },
      parents: [{ sha: approvedRevisions.onto }, { sha: approvedRevisions.head }]
    }

  // The commit #45 merged onto is in `master`.
  if (url.includes(`/compare/${approvedRevisions.onto}...1111111234567890abcdef1234567890abcdef12`))
    return { ahead_by: 0, behind_by: 0, merge_base_commit: { sha: approvedRevisions.onto }, commits: [], files: [] }

  // Pull request #47 merged as `approvedRevisions.merge`, and #48 open at that merge.
  if (url.endsWith('/pulls/47') || url.endsWith('/pulls/48')) {
    const merged = url.endsWith('/pulls/47')

    return {
      title: 'Ship it',
      state: merged ? 'closed' : 'open',
      merged,
      draft: false,
      body: null,
      mergeable: true,
      mergeable_state: 'clean',
      ...(merged ? { merge_commit_sha: approvedRevisions.merge } : undefined),
      head: merged
        ? { ref: 'feature/KIT-9-KIT-10', sha: approvedRevisions.head }
        : { ref: 'feature/KIT-9', sha: approvedRevisions.merge },
      base: merged
        ? { ref: 'feature/KIT-9', sha: approvedRevisions.onto }
        : { ref: 'master', sha: '1111111234567890abcdef1234567890abcdef12' }
    }
  }

  if (url.endsWith('/pulls/44'))
    return {
      title: 'Reconciled',
      state: 'closed',
      merged: true,
      draft: false,
      body: null,
      mergeable: true,
      mergeable_state: 'clean',
      merge_commit_sha: '4444444444444444444444444444444444444444',
      head: { ref: 'feature/reconciled', sha: 'abcdef1234567890abcdef1234567890abcdef12' },
      base: { ref: 'master', sha: '1111111234567890abcdef1234567890abcdef12' }
    }

  if (url.includes('/check-runs')) return { check_runs: [] }

  if (url.includes('/status?')) return { state: 'pending', statuses: [] }

  if (url.includes('/reviews') || url.includes('/comments?') || url.includes('/rules/branches/')) return []

  if (url.endsWith('/branches/master'))
    return { name: 'master', commit: { sha: '1111111234567890abcdef1234567890abcdef12' }, protected: false }

  if (url.endsWith('/branches/feature/KIT-9'))
    return { name: 'feature/KIT-9', commit: { sha: approvedRevisions.merge }, protected: false }
}

/**
 * What GitLab answers about merge request !627 when Kitman reconciles it: open, mergeable and green at its head; about
 * !628, merged into an integration branch deleted since; and about !547, fast-forwarded, so it names no merge commit;
 * and about !629, merged with neither a merge commit nor a word on squashing.
 */
const gitlab = (url: string) => {
  const head = '3685f5ca4ea9578f058958cd85637be0b610911a'

  if (url.includes('/merge_requests/547'))
    return {
      iid: 547,
      title: 'Ship it',
      state: 'merged',
      draft: false,
      description: null,
      sha: 'abcdef1234567890abcdef1234567890abcdef12',
      merge_commit_sha: null,
      squash: false,
      squash_on_merge: false,
      squash_commit_sha: null,
      source_branch: 'feature/build',
      target_branch: 'main'
    }

  if (url.includes('/merge_requests/629'))
    return {
      iid: 629,
      title: 'Merged with no commit of its own',
      state: 'merged',
      draft: false,
      description: null,
      sha: head,
      merge_commit_sha: null,
      merged_at: '2020-05-06T07:08:09.000Z',
      source_branch: 'feature/build',
      target_branch: 'main'
    }

  if (url.includes('/merge_requests/628'))
    return {
      iid: 628,
      title: 'Merged into an integration branch',
      state: 'merged',
      draft: false,
      description: null,
      sha: head,
      merge_commit_sha: '6666666666666666666666666666666666666666',
      merged_at: '2020-05-06T07:08:09.000Z',
      squash: false,
      squash_commit_sha: null,
      source_branch: 'feature/KIT-1-KIT-2',
      target_branch: 'feature/KIT-1'
    }

  if (url.includes('/merge_requests/627/approval'))
    return { approved: false, approvals_left: 1, approved_by: [], rules_left: [] }

  if (url.includes('/merge_requests/627'))
    return {
      iid: 627,
      title: 'Choose when Release runs',
      state: 'opened',
      draft: false,
      description: null,
      sha: head,
      source_branch: 'feature/build',
      target_branch: 'main',
      has_conflicts: false,
      detailed_merge_status: 'mergeable',
      head_pipeline: { id: 1, sha: head, status: 'success' }
    }

  if (url.includes('/repository/branches/main'))
    return { name: 'main', commit: { id: '2dfa01ee483a94a833f02141ab1a4647f3ca9a50' } }
}

/** A Workspace with a GitHub connection and RepoBinding, a Team, and a Task Ada created and Bob is assigned. */
const workspace = (name: string) =>
  run(
    Effect.gen(function* () {
      const db = yield* Db
      const workspaceId = `${id}-${name}`
      const ada = UserId.make(`${workspaceId}-ada`)
      const bob = UserId.make(`${workspaceId}-bob`)
      const now = toDate(wallClockMillis())

      yield* db.insert(organizations).values({ id: workspaceId, name, slug: workspaceId, createdAt: now })

      for (const person of [ada, bob]) {
        yield* db.insert(users).values({ id: person, name: person, email: `${person}@example.com` })
        yield* db.insert(members).values({
          id: `${person}-member`,
          organizationId: workspaceId,
          userId: person,
          role: 'owner',
          createdAt: now
        })
      }

      yield* db.insert(integrations).values({
        id: `${workspaceId}-github`,
        workspaceId,
        provider: 'github',
        encryptedCredentialsJson: { version: 1, algorithm: 'AES-256-GCM', iv: 'iv', ciphertext: 'ciphertext' },
        settingsJson: { host: 'github.com', authKind: 'github_app', appId: '1', installationId: '2' },
        connectedAt: now,
        createdAt: now,
        updatedAt: now
      })

      const actor = { type: 'human' as const, id: ada }
      const team = yield* (yield* TeamCommands).createFirstTeam({ workspaceId, name, member: ada, actor })
      const teamId = team.id

      yield* db.insert(repoBindings).values({
        id: `${workspaceId}-repo`,
        workspaceId,
        teamId,
        provider: 'github',
        host: 'github.com',
        owner: 'acme',
        name: 'platform',
        repositoryUrl: 'https://github.com/acme/platform.git',
        defaultTargetBranch: 'master',
        createdAt: now,
        updatedAt: now
      })

      const task = yield* (yield* TaskCommands).create({
        workspaceId,
        teamId: team.id,
        title: 'Ship it',
        assigneeId: bob,
        origin: { kind: 'manual' },
        actor
      })

      return { workspaceId, teamId, ada, bob, task }
    })
  )

const mergeCommit = '2222222234567890abcdef1234567890abcdef12'

const pullRequest = (input: {
  readonly number: number
  readonly branch: string
  readonly merged?: boolean
  readonly repositoryId?: number
  readonly updatedAt?: string
  /** Named by GitHub in the delivery of a merge, and of a review of what merged. */
  readonly mergedAt?: string
  readonly reviewed?: boolean
}) => {
  const body = JSON.stringify({
    action: input.reviewed === true ? 'submitted' : input.merged === true ? 'closed' : 'opened',
    ...(input.reviewed === true ? { review: { id: 1, state: 'commented', user: { id: 7, type: 'User' } } } : undefined),
    number: input.number,
    repository: {
      id: input.repositoryId ?? 'repository-1',
      full_name: 'acme/platform',
      html_url: 'https://github.com/acme/platform'
    },
    pull_request: {
      number: input.number,
      html_url: `https://github.com/acme/platform/pull/${input.number}`,
      title: 'Ship it',
      state: input.merged === true ? 'closed' : 'open',
      draft: false,
      // GitHub leaves `merged` out of a review's delivery.
      ...(input.reviewed === true ? undefined : { merged: input.merged === true }),
      ...(input.mergedAt === undefined ? undefined : { merged_at: input.mergedAt, merge_commit_sha: mergeCommit }),
      ...(input.updatedAt === undefined ? undefined : { updated_at: input.updatedAt }),
      head: { ref: input.branch, sha: 'abcdef1234567890abcdef1234567890abcdef12' },
      base: { ref: 'master', sha: '1111111234567890abcdef1234567890abcdef12' }
    }
  })

  return { bodyText: body, bodyBytes: new TextEncoder().encode(body), payload: JSON.parse(body) }
}

const deliver = (workspaceId: string, body: ReturnType<typeof pullRequest>, eventName = 'pull_request') =>
  run(
    Effect.flatMap(ChangeRequestProviderService, service =>
      service.receiveWebhook({
        workspaceId,
        provider: 'github',
        headers: {
          eventName,
          deliveryId: createId(),
          signatureSha256: `sha256=${hmacSha256(webhookSecret, body.bodyBytes, 'hex')}`
        },
        ...body
      })
    )
  )

const webhookBody = (payload: JsonValue) => {
  const body = JSON.stringify(payload)

  return { bodyText: body, bodyBytes: new TextEncoder().encode(body), payload: JSON.parse(body) }
}

/** What a Run records its ChangeRequest under, read through the real forge client. */
const repositoryIdOnForge = (
  config: Omit<ForgeAccess, 'token'>,
  repository: { readonly owner: string; readonly name: string },
  answers: ReturnType<typeof replay>['fetch']
) =>
  new DeliveryForge(
    new ForgeClient(forgeProvider({ ...config, token: 'forge-token' }, answers), repository),
    'kitman'
  ).repositoryId()

/** A Run's open ChangeRequest on a forge the Workspace connected, as `recordChangeRequest` writes it. */
const recordedByRun = (input: {
  readonly workspaceId: string
  readonly teamId: string
  readonly provider: 'github' | 'gitlab' | 'forgejo'
  readonly host: string
  readonly owner: string
  readonly name: string
  readonly providerRepositoryId: string
  readonly externalId: string
}) =>
  run(
    Effect.gen(function* () {
      const db = yield* Db
      const changeRequestId = createId()
      const now = toDate(wallClockMillis())
      const repoBindingId = `${input.workspaceId}-${input.provider === 'github' ? '' : `${input.provider}-`}repo`

      if (input.provider !== 'github') {
        yield* db.insert(integrations).values({
          id: `${input.workspaceId}-${input.provider}`,
          workspaceId: input.workspaceId,
          provider: input.provider,
          encryptedCredentialsJson: { version: 1, algorithm: 'AES-256-GCM', iv: 'iv', ciphertext: 'ciphertext' },
          settingsJson: { host: input.host, baseUrl: `https://${input.host}`, authKind: 'access_token' },
          connectedAt: now,
          createdAt: now,
          updatedAt: now
        })
        yield* db.insert(repoBindings).values({
          id: repoBindingId,
          workspaceId: input.workspaceId,
          teamId: input.teamId,
          provider: input.provider,
          host: input.host,
          owner: input.owner,
          name: input.name,
          repositoryUrl: `https://${input.host}/${input.owner}/${input.name}.git`,
          defaultTargetBranch: 'main',
          createdAt: now,
          updatedAt: now
        })
      }

      yield* db.insert(changeRequests).values({
        id: changeRequestId,
        workspaceId: input.workspaceId,
        teamId: input.teamId,
        repoBindingId,
        provider: input.provider,
        host: input.host,
        owner: input.owner,
        repositoryName: input.name,
        providerRepositoryId: input.providerRepositoryId,
        url: `https://${input.host}/${input.owner}/${input.name}/pulls/${input.externalId}`,
        externalId: input.externalId,
        title: 'Ship it',
        sourceBranch: 'feature/build',
        targetBranch: 'main',
        status: 'open',
        lastObservedAt: now,
        createdByActorType: 'agent',
        createdByActorId: `run:${input.workspaceId}-run`,
        createdAt: now,
        updatedAt: now
      })

      return changeRequestId
    })
  )

/** The ChangeRequest with that number, once for each Task it delivers. */
const changeRequestOf = (workspaceId: string, number: number) =>
  run(
    Effect.flatMap(Db, db =>
      db
        .select({ ...getTableColumns(changeRequests), taskId: changeRequestTasks.taskId })
        .from(changeRequests)
        .leftJoin(changeRequestTasks, eq(changeRequestTasks.changeRequestId, changeRequests.id))
        .where(and(eq(changeRequests.workspaceId, workspaceId), eq(changeRequests.externalId, String(number))))
    )
  )

/** How often the Workspace's Tasks were announced as having other deliveries. */
const deliveriesAnnounced = (workspaceId: string) =>
  run(
    Effect.flatMap(Db, db =>
      db.$count(
        storedLiveEvents,
        and(
          eq(storedLiveEvents.workspaceId, workspaceId),
          eq(storedLiveEvents.type, LiveEventTypes.TaskDeliveryChanged)
        )
      )
    )
  )

const moves = (workspaceId: string, task: Task) =>
  run(
    Effect.gen(function* () {
      const queries = yield* TaskQueries
      const history = yield* queries.history({ workspaceId, taskId: task.id })
      const team = yield* (yield* TeamQueries).get({ workspaceId, teamId: task.teamId })

      return history.items.flatMap(({ change, cause }) =>
        change.event === 'TaskStateChanged'
          ? [{ to: team.states.find(state => state.id === change.toStateId)?.name, cause }]
          : []
      )
    })
  )

const told = (workspaceId: string, kind: NotificationKind) =>
  run(
    Effect.flatMap(Db, db =>
      db
        .select({ to: notifications.recipientUserId, cause: notifications.cause, resolvedAt: notifications.resolvedAt })
        .from(notifications)
        .where(and(eq(notifications.workspaceId, workspaceId), eq(notifications.kind, kind)))
    )
  )

contract('ChangeRequest observations move their Task on Postgres', () => {
  afterAll(() => runtime.dispose())

  it.effect('moves the Task as a webhook merges its ChangeRequest, resolving the review its Run was waiting on', () =>
    Effect.gen(function* () {
      const { workspaceId, teamId, ada, bob, task } = yield* workspace('Merged')
      const runId = `${workspaceId}-run`
      const changeRequestId = createId()
      const now = toDate(wallClockMillis())

      yield* run(
        Effect.gen(function* () {
          yield* (yield* Db).insert(changeRequests).values({
            id: changeRequestId,
            workspaceId,
            teamId,
            repoBindingId: `${workspaceId}-repo`,
            provider: 'github',
            host: 'github.com',
            owner: 'acme',
            repositoryName: 'platform',
            providerRepositoryId: 'repository-1',
            url: 'https://github.com/acme/platform/pull/42',
            externalId: '42',
            title: 'Ship it',
            sourceBranch: 'feature/build',
            targetBranch: 'master',
            status: 'open',
            lastObservedAt: now,
            createdByActorType: 'agent',
            createdByActorId: `run:${runId}`,
            createdAt: now,
            updatedAt: now
          })
          yield* (yield* Db).insert(changeRequestTasks).values({
            changeRequestId,
            taskId: task.id,
            workspaceId,
            linkedByActorType: 'agent',
            linkedByActorId: `run:${runId}`
          })
          yield* (yield* Notifications).notify({
            workspaceId,
            subject: { kind: 'run', id: runId },
            kind: 'review_ready',
            cause: 'completed:1',
            payload: { loopTitle: 'Build' },
            deliveryOwner: ada
          })
        })
      )

      yield* deliver(workspaceId, pullRequest({ number: 42, branch: 'feature/build', merged: true }))
      yield* deliver(workspaceId, pullRequest({ number: 42, branch: 'feature/build', merged: true }))

      expect(yield* moves(workspaceId, task)).toEqual([
        { to: 'Done', cause: { kind: 'change_request', changeRequestId, milestone: 'merged' } }
      ])
      expect(yield* deliveriesAnnounced(workspaceId)).toBe(1)
      expect((yield* told(workspaceId, 'review_ready')).map(row => row.resolvedAt !== null)).toEqual([true])
      expect((yield* told(workspaceId, 'change_request_update')).map(row => row.to).toSorted()).toEqual(
        [ada, bob].toSorted()
      )
    })
  )

  /**
   * Pull request #45 approved at `approvedRevisions.head` into `feature/KIT-9`, and #46 delivering that into `master`;
   * #47 and #48, which the forge answers for, `answered`.
   */
  const approvedRevisionWorkspace = (name: string, answered = false) =>
    Effect.gen(function* () {
      const { workspaceId, teamId, ada } = yield* workspace(name)
      const now = toDate(wallClockMillis())

      const changeRequest = (number: number, sourceBranch: string, targetBranch: string) => ({
        id: createId(),
        workspaceId,
        teamId,
        repoBindingId: `${workspaceId}-repo`,
        provider: 'github' as const,
        host: 'github.com',
        owner: 'acme',
        repositoryName: 'platform',
        providerRepositoryId: 'repository-1',
        url: `https://github.com/acme/platform/pull/${number}`,
        externalId: String(number),
        title: 'Ship it',
        sourceBranch,
        targetBranch,
        status: 'open' as const,
        lastObservedAt: now,
        createdByActorType: 'agent' as const,
        createdByActorId: `run:${workspaceId}-run`,
        createdAt: now,
        updatedAt: now
      })

      const [workNumber, deliveryNumber] = answered ? [47, 48] : [45, 46]
      const work = changeRequest(workNumber, 'feature/KIT-9-KIT-10', 'feature/KIT-9')
      const delivery = changeRequest(deliveryNumber, 'feature/KIT-9', 'master')

      yield* run(
        Effect.gen(function* () {
          const db = yield* Db
          yield* db.insert(changeRequests).values([work, delivery])
          yield* db.insert(changeRequestReviews).values({
            id: `${work.id}:approved`,
            workspaceId,
            teamId,
            changeRequestId: work.id,
            reviewerActorType: 'human',
            reviewerActorId: 'user-2',
            outcome: 'approved',
            headCommitSha: approvedRevisions.head,
            summary: 'Approved.',
            providerActionRefsJson: [],
            createdAt: now,
            updatedAt: now
          })
        })
      )

      const pull = (input: {
        readonly number: number
        readonly action: string
        readonly source: string
        readonly target: string
        readonly head: string
        readonly merged?: string
      }) =>
        webhookBody({
          action: input.action,
          number: input.number,
          repository: {
            id: 'repository-1',
            full_name: 'acme/platform',
            html_url: 'https://github.com/acme/platform'
          },
          pull_request: {
            number: input.number,
            html_url: `https://github.com/acme/platform/pull/${input.number}`,
            title: 'Ship it',
            state: input.merged === undefined ? 'open' : 'closed',
            draft: false,
            merged: input.merged !== undefined,
            ...(input.merged === undefined ? undefined : { merge_commit_sha: input.merged }),
            head: { ref: input.source, sha: input.head },
            base: { ref: input.target, sha: approvedRevisions.onto }
          }
        })

      const merged = pull({
        number: workNumber,
        action: 'closed',
        source: work.sourceBranch,
        target: work.targetBranch,
        head: approvedRevisions.head,
        merged: approvedRevisions.merge
      })

      const delivering = (action: string, head: string) =>
        pull({ number: deliveryNumber, action, source: delivery.sourceBranch, target: 'master', head })

      const reviews = run(
        Effect.flatMap(Db, db =>
          db
            .select({
              reviewer: changeRequestReviews.reviewerActorId,
              outcome: changeRequestReviews.outcome,
              head: changeRequestReviews.headCommitSha,
              summary: changeRequestReviews.summary
            })
            .from(changeRequestReviews)
            .where(eq(changeRequestReviews.changeRequestId, delivery.id))
        )
      )

      const approvals = () =>
        admitted.flatMap(({ event }) =>
          event.eventType === 'change_request.approval' && event.subject?.id === delivery.id ? [event.payload.data] : []
        )

      const person: ActorContext = { actorType: 'human', actorId: ada, userId: ada }

      return { workspaceId, work, delivery, merged, delivering, reviews, approvals, person }
    })

  it.effect('approves a pull request opened at the merge commit of an approved one, as the approval Event', () =>
    Effect.gen(function* () {
      const { workspaceId, work, merged, delivering, reviews, approvals } =
        yield* approvedRevisionWorkspace('Approved revisions')

      const { head, merge } = approvedRevisions

      yield* deliver(workspaceId, merged)

      expect(yield* changeRequestOf(workspaceId, 45)).toMatchObject([
        { mergeRevision: merge, mergedOnto: approvedRevisions.onto, mergedHead: head }
      ])

      yield* deliver(workspaceId, delivering('opened', merge))

      expect(yield* reviews).toEqual([
        {
          reviewer: 'user-2',
          outcome: 'approved',
          head: merge,
          summary: expect.stringContaining(`${work.id}:approved`)
        }
      ])
      expect(approvals()).toEqual([
        expect.objectContaining({ head: merge, approved: true, source: 'kitman', carries: `${work.id}:approved` })
      ])
    })
  )

  it.effect('approves an open pull request whose head moved onto the merge before the merge Event came', () =>
    Effect.gen(function* () {
      const { workspaceId, work, merged, delivering, reviews, approvals } = yield* approvedRevisionWorkspace(
        'Approved revisions, head first'
      )

      const { merge } = approvedRevisions

      yield* deliver(workspaceId, delivering('synchronize', merge))
      expect(yield* reviews).toEqual([])

      yield* deliver(workspaceId, merged)

      expect(yield* reviews).toMatchObject([{ reviewer: 'user-2', outcome: 'approved', head: merge }])
      expect(approvals()).toEqual([expect.objectContaining({ head: merge, carries: `${work.id}:approved` })])
    })
  )

  it.effect('sends the approval Event of a head again when its webhook comes again after the send was lost', () =>
    Effect.gen(function* () {
      const { workspaceId, work, delivery, merged, delivering, approvals } = yield* approvedRevisionWorkspace(
        'Approved revisions, lost Event'
      )

      const { merge } = approvedRevisions
      yield* deliver(workspaceId, merged)
      const now = toDate(wallClockMillis())

      // A webhook cut off after recording the approval, before its Event.
      yield* run(
        Effect.gen(function* () {
          const db = yield* Db
          yield* db
            .update(changeRequests)
            .set({ providerMetadataJson: { headCommitSha: merge } })
            .where(eq(changeRequests.id, delivery.id))
          yield* db.insert(changeRequestReviews).values({
            id: `inherited:${delivery.id}:${merge}`,
            workspaceId,
            teamId: delivery.teamId,
            changeRequestId: delivery.id,
            reviewerActorType: 'human',
            reviewerActorId: 'user-2',
            outcome: 'approved',
            headCommitSha: merge,
            summary: 'Recorded before the Event was lost.',
            providerActionRefsJson: [],
            createdAt: now,
            updatedAt: now
          })
        })
      )

      yield* deliver(workspaceId, delivering('synchronize', merge))

      expect(approvals()).toEqual([expect.objectContaining({ head: merge, carries: `${work.id}:approved` })])
    })
  )

  it.effect('approves a head reconciliation observed before its webhook came', () =>
    Effect.gen(function* () {
      const { workspaceId, work, delivery, merged, delivering, reviews, approvals } = yield* approvedRevisionWorkspace(
        'Approved revisions, reconciled first'
      )

      const { merge } = approvedRevisions
      yield* deliver(workspaceId, merged)

      // As the reconciliation sweep leaves it: the forge's head stored, with no look for an approved revision.
      yield* run(
        Effect.flatMap(Db, db =>
          db
            .update(changeRequests)
            .set({ providerMetadataJson: { headCommitSha: merge } })
            .where(eq(changeRequests.id, delivery.id))
        )
      )

      yield* deliver(workspaceId, delivering('synchronize', merge))

      expect(yield* reviews).toMatchObject([{ reviewer: 'user-2', outcome: 'approved', head: merge }])
      expect(approvals()).toEqual([expect.objectContaining({ head: merge, carries: `${work.id}:approved` })])
    })
  )

  it.effect('approves on a person’s refresh a head reconciliation observed before any webhook of it', () =>
    Effect.gen(function* () {
      const { workspaceId, work, delivery, merged, reviews, approvals, person } = yield* approvedRevisionWorkspace(
        'Approved revisions, refreshed',
        true
      )

      const { merge } = approvedRevisions
      yield* deliver(workspaceId, merged)

      // As the reconciliation sweep leaves it: the forge's head stored, with no look for an approved revision.
      yield* run(
        Effect.flatMap(Db, db =>
          db
            .update(changeRequests)
            .set({ providerMetadataJson: { headCommitSha: merge }, updatedAt: toDate(wallClockMillis()) })
            .where(eq(changeRequests.id, delivery.id))
        )
      )

      yield* run(Effect.flatMap(ChangeRequestService, service => service.refresh(person, delivery.id)))

      expect(yield* reviews).toMatchObject([{ reviewer: 'user-2', outcome: 'approved', head: merge }])
      expect(approvals()).toEqual([expect.objectContaining({ head: merge, carries: `${work.id}:approved` })])
    })
  )

  it.effect('approves a head looked at before reconciliation recorded the merge it is', () =>
    Effect.gen(function* () {
      const { workspaceId, work, delivering, reviews, approvals } = yield* approvedRevisionWorkspace(
        'Approved revisions, merge reconciled',
        true
      )

      const { merge } = approvedRevisions
      yield* deliver(workspaceId, delivering('synchronize', merge))
      expect(yield* reviews).toEqual([])

      // #47's merged webhook was lost; the sweep, which takes the oldest due ChangeRequests, records its merge.
      const observed = toDate(0)

      yield* run(
        Effect.flatMap(Db, db =>
          db
            .update(changeRequests)
            .set({ lastObservedAt: observed, updatedAt: observed })
            .where(eq(changeRequests.id, work.id))
        )
      )
      yield* run(Effect.flatMap(ChangeRequestService, service => service.reconcileDue))
      expect(yield* changeRequestOf(workspaceId, 47)).toMatchObject([{ status: 'merged', mergeRevision: merge }])

      yield* deliver(workspaceId, delivering('synchronize', merge))

      expect(yield* reviews).toMatchObject([{ reviewer: 'user-2', outcome: 'approved', head: merge }])
      expect(approvals()).toEqual([expect.objectContaining({ head: merge, carries: `${work.id}:approved` })])
    })
  )

  it.effect('approves a head looked at before a lookup recorded the merge it is', () =>
    Effect.gen(function* () {
      const { workspaceId, work, delivering, reviews, approvals } = yield* approvedRevisionWorkspace(
        'Approved revisions, merge looked up',
        true
      )

      const { merge } = approvedRevisions
      yield* deliver(workspaceId, delivering('synchronize', merge))
      expect(yield* reviews).toEqual([])

      // #47 merged with no revision recorded, as before Kitman kept them, so the sweep asks the forge for it.
      const observed = toDate(0)

      yield* run(
        Effect.flatMap(Db, db =>
          db
            .update(changeRequests)
            .set({
              status: 'merged',
              providerMetadataJson: { headCommitSha: approvedRevisions.head },
              lastObservedAt: observed,
              updatedAt: observed
            })
            .where(eq(changeRequests.id, work.id))
        )
      )
      yield* run(Effect.flatMap(ChangeRequestService, service => service.reconcileDue))
      expect(yield* changeRequestOf(workspaceId, 47)).toMatchObject([{ status: 'merged', mergeRevision: merge }])

      yield* deliver(workspaceId, delivering('synchronize', merge))

      expect(yield* reviews).toMatchObject([{ reviewer: 'user-2', outcome: 'approved', head: merge }])
      expect(approvals()).toEqual([expect.objectContaining({ head: merge, carries: `${work.id}:approved` })])
    })
  )

  it.effect('reads no forge again for a head whose inherited approval a request for changes superseded', () =>
    Effect.gen(function* () {
      const { workspaceId, delivery, merged, delivering, approvals } = yield* approvedRevisionWorkspace(
        'Approved revisions, superseded'
      )

      const { merge } = approvedRevisions
      yield* deliver(workspaceId, merged)
      const now = toDate(wallClockMillis())

      // An approval whose Event was lost, then a request for changes on that head.
      yield* run(
        Effect.flatMap(Db, db =>
          db.insert(changeRequestReviews).values(
            (['approved', 'changes_requested'] as const).map((outcome, index) => ({
              id: outcome === 'approved' ? `inherited:${delivery.id}:${merge}` : `${delivery.id}:changes`,
              workspaceId,
              teamId: delivery.teamId,
              changeRequestId: delivery.id,
              reviewerActorType: 'human' as const,
              reviewerActorId: outcome === 'approved' ? 'user-2' : 'user-3',
              outcome,
              headCommitSha: merge,
              summary: outcome,
              providerActionRefsJson: [],
              createdAt: toDate(now.getTime() + index * 1_000),
              updatedAt: toDate(now.getTime() + index * 1_000)
            }))
          )
        )
      )

      yield* deliver(workspaceId, delivering('synchronize', merge))
      const read = forgeReads.length
      yield* deliver(workspaceId, delivering('synchronize', merge))

      expect(forgeReads.slice(read).filter(url => url.includes('/compare/') || url.includes('/branches/'))).toEqual([])
      expect(approvals()).toEqual([])
    })
  )

  it.effect('merges the row a Run recorded on GitHub, under the id repositoryId reads', () =>
    Effect.gen(function* () {
      const { workspaceId, teamId } = yield* workspace('Run on GitHub')

      const providerRepositoryId = yield* repositoryIdOnForge(
        { forge: 'github', host: 'github.com' },
        { owner: 'acme', name: 'platform' },
        replay(
          documented('GET', 'https://api.github.com/repos/acme/platform', 200, {
            id: 1296269,
            name: 'platform',
            full_name: 'acme/platform',
            owner: { login: 'acme' },
            default_branch: 'master'
          })
        ).fetch
      )

      expect(providerRepositoryId).toBe('1296269')

      const changeRequestId = yield* recordedByRun({
        workspaceId,
        teamId,
        provider: 'github',
        host: 'github.com',
        owner: 'acme',
        name: 'platform',
        providerRepositoryId,
        externalId: '51'
      })

      yield* deliver(
        workspaceId,
        pullRequest({ number: 51, branch: 'feature/build', merged: true, repositoryId: 1296269 })
      )

      expect(yield* changeRequestOf(workspaceId, 51)).toMatchObject([{ id: changeRequestId, status: 'merged' }])
    })
  )

  it.effect('merges the row a Run recorded on GitLab, under the id repositoryId reads', () =>
    Effect.gen(function* () {
      const { workspaceId, teamId } = yield* workspace('Run on GitLab')
      const owner = 'acme/kitman'

      const providerRepositoryId = yield* repositoryIdOnForge(
        { forge: 'gitlab', host: 'gitlab.com' },
        { owner, name: 'platform' },
        replay(
          documented('GET', 'https://gitlab.com/api/v4/projects/acme%2Fkitman%2Fplatform', 200, {
            id: 82188766,
            path_with_namespace: 'acme/kitman/platform',
            default_branch: 'main'
          })
        ).fetch
      )

      const changeRequestId = yield* recordedByRun({
        workspaceId,
        teamId,
        provider: 'gitlab',
        host: 'gitlab.com',
        owner,
        name: 'platform',
        providerRepositoryId,
        externalId: '547'
      })

      yield* run(
        Effect.flatMap(ChangeRequestProviderService, service =>
          service.receiveWebhook({
            workspaceId,
            provider: 'gitlab',
            headers: { eventName: 'Merge Request Hook', gitlabSecretToken: webhookSecret, deliveryId: createId() },
            ...webhookBody({
              object_kind: 'merge_request',
              event_type: 'merge_request',
              project: {
                id: 82188766,
                path_with_namespace: 'acme/kitman/platform',
                web_url: 'https://gitlab.com/acme/kitman/platform'
              },
              object_attributes: {
                action: 'merge',
                iid: 547,
                title: 'Ship it',
                url: 'https://gitlab.com/acme/kitman/platform/-/merge_requests/547',
                source_branch: 'feature/build',
                target_branch: 'main',
                state: 'merged',
                draft: false,
                last_commit: { id: 'abcdef1234567890abcdef1234567890abcdef12' }
              }
            })
          })
        )
      )

      // The hook names no commit, so the revision is GitLab's answer for the merge request: its head, fast-forwarded.
      expect(yield* changeRequestOf(workspaceId, 547)).toMatchObject([
        { id: changeRequestId, status: 'merged', mergeRevision: 'abcdef1234567890abcdef1234567890abcdef12' }
      ])
    })
  )

  it.effect('merges the row a Run recorded on Forgejo, whose webhooks name the repository by its path', () =>
    Effect.gen(function* () {
      const { workspaceId, teamId } = yield* workspace('Run on Forgejo')
      const repository = { owner: 'forges-fixtures', name: 'forges-fixtures' }
      const secret = 'binding-webhook-secret'
      const pull = recorded('forgejo', 'create-pull')[0]?.response.body
      const forgejoPull = isJsonObject(pull) ? pull : {}

      const providerRepositoryId = yield* repositoryIdOnForge(
        { forge: 'forgejo', host: 'codeberg.org', baseUrl: 'https://codeberg.org' },
        repository,
        replay().fetch
      )

      const changeRequestId = yield* recordedByRun({
        workspaceId,
        teamId,
        provider: 'forgejo',
        host: 'codeberg.org',
        ...repository,
        providerRepositoryId,
        externalId: '92'
      })

      const body = webhookBody({
        action: 'closed',
        number: 92,
        pull_request: { ...forgejoPull, state: 'closed', merged: true },
        repository: (isJsonObject(forgejoPull.base) ? forgejoPull.base.repo : undefined) ?? null,
        sender: forgejoPull.user ?? null
      })

      yield* run(
        Effect.flatMap(ChangeRequestProviderService, service =>
          service.receiveWebhook({
            workspaceId,
            bindingWebhookSecret: secret,
            provider: 'forgejo',
            host: 'codeberg.org',
            headers: {
              native: {
                'x-forgejo-event': 'pull_request',
                'x-forgejo-delivery': createId(),
                'x-forgejo-signature': hmacSha256(secret, [body.bodyText], 'hex'),
                'content-type': 'application/json'
              }
            },
            ...body
          })
        )
      )

      expect(yield* changeRequestOf(workspaceId, 92)).toMatchObject([{ id: changeRequestId, status: 'merged' }])
    })
  )

  it.effect('attaches a ChangeRequest a person opened on a branch named with the Task’s key, and moves the Task', () =>
    Effect.gen(function* () {
      const { workspaceId, task } = yield* workspace('Branch')
      const branch = `bob/${task.key.toLowerCase()}-fix`

      yield* deliver(workspaceId, pullRequest({ number: 43, branch }))
      const [attached] = yield* changeRequestOf(workspaceId, 43)

      expect(attached).toMatchObject({ taskId: task.id, createdByActorType: 'human', status: 'open' })

      yield* deliver(workspaceId, pullRequest({ number: 43, branch, merged: true }))

      const cause = (milestone: string) => ({ kind: 'change_request', changeRequestId: attached?.id, milestone })

      expect(yield* moves(workspaceId, task)).toEqual([
        { to: 'In Review', cause: cause('change_request_opened') },
        { to: 'Done', cause: cause('merged') }
      ])
    })
  )

  it.effect('tells open pages of what a webhook or a review changes of a ChangeRequest', () =>
    Effect.gen(function* () {
      const { workspaceId, ada, task } = yield* workspace('Live')
      const branch = `bob/${task.key.toLowerCase()}-live`
      const actor: ActorContext = { actorType: 'human', actorId: ada, userId: ada }
      const { currentWebHeadCursor, replayWeb } = yield* run(LiveEventService)

      if (currentWebHeadCursor === undefined || replayWeb === undefined) throw new Error('No browser can follow along')
      const afterCursor = yield* run(currentWebHeadCursor)

      yield* deliver(workspaceId, pullRequest({ number: 61, branch }))
      yield* deliver(workspaceId, pullRequest({ number: 61, branch, reviewed: true }), 'pull_request_review')
      const [changeRequest] = yield* changeRequestOf(workspaceId, 61)

      if (changeRequest === undefined) throw new Error('No ChangeRequest was attached')

      yield* run(
        Effect.flatMap(ChangeRequestService, service =>
          service.recordReview(actor, changeRequest.id, { outcome: 'commented', summary: 'Reviewed.' })
        )
      )
      yield* deliver(workspaceId, pullRequest({ number: 61, branch, merged: true }))

      const page = yield* run(
        replayWeb(actor, { scope: { kind: 'workspace', workspaceId }, afterCursor, limit: 1_000 })
      )

      const ofChangeRequest = page.events.filter(event => event.type.includes('.change_request.'))

      expect(page).not.toHaveProperty('readAgain')
      expect(ofChangeRequest.map(event => event.type)).toEqual([
        LiveEventTypes.ChangeRequestOpened,
        LiveEventTypes.ChangeRequestUpdated,
        LiveEventTypes.ChangeRequestReviewRecorded,
        LiveEventTypes.ChangeRequestMerged
      ])

      for (const { data } of ofChangeRequest)
        expect(data).toMatchObject({ kind: 'change_request', changeRequestId: changeRequest.id })
    })
  )

  it.effect('attaches a ChangeRequest by its own link where other repositories’ links share its number', () =>
    Effect.gen(function* () {
      const { workspaceId, ada, task } = yield* workspace('Linked')

      // Links to the same number in other repositories come first, as an unordered read could return them.
      yield* run(
        Effect.flatMap(Db, db =>
          db.insert(taskLinks).values(
            ['first-other', 'second-other', 'platform'].map(repository => ({
              id: `${workspaceId}-${repository}-link`,
              workspaceId,
              taskId: task.id,
              kind: 'merge_request',
              url: `https://github.com/acme/${repository}/pull/45`,
              provider: 'github',
              externalId: '45',
              metadataJson: {},
              createdByActorType: 'human',
              createdByActorId: ada,
              createdAt: toDate(wallClockMillis())
            }))
          )
        )
      )

      yield* deliver(workspaceId, pullRequest({ number: 45, branch: 'feature/no-key' }))

      expect(yield* changeRequestOf(workspaceId, 45)).toEqual([expect.objectContaining({ taskId: task.id })])
    })
  )

  it.effect('applies a merge that reconciliation observes once, however often it reconciles', () =>
    Effect.gen(function* () {
      const { workspaceId, ada, bob, task } = yield* workspace('Reconciled')
      const branch = `bob/${task.key.toLowerCase()}-reconciled`

      yield* deliver(workspaceId, pullRequest({ number: 44, branch }))
      const [opened] = yield* changeRequestOf(workspaceId, 44)

      if (opened === undefined) return yield* Effect.die('no ChangeRequest')
      const actor: ActorContext = { actorType: 'human', actorId: ada, userId: ada }

      for (const _ of [1, 2])
        yield* run(Effect.flatMap(ChangeRequestService, service => service.refresh(actor, opened.id)))

      expect((yield* moves(workspaceId, task)).map(move => move.to)).toEqual(['In Review', 'Done'])

      const merged = (yield* told(workspaceId, 'change_request_update')).filter(row => row.cause.endsWith(':merged'))

      expect(merged.map(row => row.to).toSorted()).toEqual([ada, bob].toSorted())

      const [row] = yield* changeRequestOf(workspaceId, 44)

      expect(row?.mergedAfter).toEqual(opened.mergedAfter)
      expect(opened.mergedAfter).toEqual(opened.lastObservedAt)
      expect(yield* deliveriesAnnounced(workspaceId)).toBe(1)
    })
  )

  it.effect(
    'bounds a webhook’s merge by the last report that it had not merged, not by one that says nothing of it',
    () =>
      Effect.gen(function* () {
        const { workspaceId, task } = yield* workspace('Bounded')
        const branch = `bob/${task.key.toLowerCase()}-bounded`
        const mergedAfter = Effect.map(changeRequestOf(workspaceId, 49), ([row]) => row?.mergedAfter?.toISOString())

        yield* deliver(workspaceId, pullRequest({ number: 49, branch, updatedAt: '2026-11-01T10:00:00Z' }))
        expect(yield* mergedAfter).toBe('2026-11-01T10:00:00.000Z')

        yield* deliver(workspaceId, pullRequest({ number: 49, branch, updatedAt: '2026-11-02T10:00:00Z' }))
        expect(yield* mergedAfter).toBe('2026-11-02T10:00:00.000Z')

        yield* deliver(
          workspaceId,
          webhookBody({
            action: 'completed',
            repository: { id: 'repository-1', full_name: 'acme/platform' },
            check_suite: {
              conclusion: 'success',
              head_sha: 'abcdef1234567890abcdef1234567890abcdef12',
              updated_at: '2026-11-03T10:00:00Z',
              pull_requests: [{ number: 49 }]
            }
          }),
          'check_suite'
        )

        const [checked] = yield* changeRequestOf(workspaceId, 49)

        expect(checked?.providerMetadataJson.checkState).toBe('success')
        expect(yield* mergedAfter).toBe('2026-11-02T10:00:00.000Z')

        for (const updatedAt of ['2026-11-04T10:00:00Z', '2026-11-05T10:00:00Z'])
          yield* deliver(workspaceId, pullRequest({ number: 49, branch, merged: true, updatedAt }))

        expect(yield* mergedAfter).toBe('2026-11-02T10:00:00.000Z')
        expect(yield* deliveriesAnnounced(workspaceId)).toBe(1)
      })
  )

  it.effect('knows no bound where a ChangeRequest is first reported merged', () =>
    Effect.gen(function* () {
      const { workspaceId, task } = yield* workspace('First merged')

      yield* deliver(workspaceId, pullRequest({ number: 50, branch: `bob/${task.key.toLowerCase()}`, merged: true }))

      expect(yield* changeRequestOf(workspaceId, 50)).toEqual([
        expect.objectContaining({ status: 'merged', mergedAfter: null })
      ])
    })
  )

  it.effect('bounds a ChangeRequest first reported merged by when GitHub says it merged', () =>
    Effect.gen(function* () {
      const { workspaceId, task } = yield* workspace('Merge dated')
      const branch = `bob/${task.key.toLowerCase()}`
      const merge = { merged: true, updatedAt: '2026-11-05T10:00:00Z', mergedAt: '2026-11-03T10:00:00Z' }

      yield* deliver(workspaceId, pullRequest({ number: 51, branch, ...merge }))

      expect(yield* changeRequestOf(workspaceId, 51)).toEqual([
        expect.objectContaining({ status: 'merged', mergedAfter: toDate('2026-11-03T10:00:00Z') })
      ])

      // One known not to have merged keeps the report that said so.
      yield* deliver(workspaceId, pullRequest({ number: 52, branch, updatedAt: '2026-11-02T10:00:00Z' }))
      yield* deliver(workspaceId, pullRequest({ number: 52, branch, ...merge }))

      expect(yield* changeRequestOf(workspaceId, 52)).toEqual([
        expect.objectContaining({ status: 'merged', mergedAfter: toDate('2026-11-02T10:00:00Z') })
      ])
    })
  )

  it.effect('reads a merge its review reports as one, not as closed since', () =>
    Effect.gen(function* () {
      const { workspaceId, task } = yield* workspace('Reviewed merge')
      const branch = `bob/${task.key.toLowerCase()}-reviewed`

      yield* deliver(workspaceId, pullRequest({ number: 53, branch, updatedAt: '2026-11-01T10:00:00Z' }))
      yield* deliver(
        workspaceId,
        pullRequest({
          number: 53,
          branch,
          merged: true,
          reviewed: true,
          updatedAt: '2026-11-09T10:00:00Z',
          mergedAt: '2026-11-03T10:00:00Z'
        }),
        'pull_request_review'
      )

      expect(yield* changeRequestOf(workspaceId, 53)).toEqual([
        expect.objectContaining({
          status: 'merged',
          mergeRevision: mergeCommit,
          mergedAfter: toDate('2026-11-01T10:00:00Z')
        })
      ])
      expect((yield* moves(workspaceId, task)).map(move => move.to)).toEqual(['In Review', 'Done'])
      expect(yield* deliveriesAnnounced(workspaceId)).toBe(1)
    })
  )

  it.effect('never bounds a merge past now, whatever a clock running ahead reports', () =>
    Effect.gen(function* () {
      const { workspaceId, task } = yield* workspace('Ahead')
      const branch = `bob/${task.key.toLowerCase()}-ahead`
      const bound = Effect.map(changeRequestOf(workspaceId, 54), ([row]) => row?.mergedAfter?.getTime())
      const ahead = '2099-01-01T00:00:00.000Z'

      yield* deliver(workspaceId, pullRequest({ number: 54, branch, updatedAt: ahead }))
      expect(yield* bound).toBeLessThanOrEqual(wallClockMillis())

      yield* deliver(workspaceId, pullRequest({ number: 55, branch, merged: true, updatedAt: ahead, mergedAt: ahead }))

      const [merged] = yield* changeRequestOf(workspaceId, 55)

      expect(merged?.status).toBe('merged')
      expect(merged?.mergedAfter?.getTime()).toBeLessThanOrEqual(wallClockMillis())
    })
  )

  it.effect('bounds a merge the API reports by what it was told, and announces what it changes of a merged one', () =>
    Effect.gen(function* () {
      const { workspaceId, teamId, ada, task } = yield* workspace('Through the API')
      const actor: ActorContext = { actorType: 'human', actorId: ada, userId: ada }
      const stepAttemptId = `${workspaceId}-attempt`

      yield* run(
        Effect.gen(function* () {
          const db = yield* Db

          yield* db.execute(sql`INSERT INTO runs (id, workspace_id, team_id, task_id, loop_id, trigger_json, state_json, resource_version, claimable)
            VALUES (${`${workspaceId}-run`}, ${workspaceId}, ${teamId}, ${task.id}, 'build', '{}', '{}', 1, false)`)
          yield* db.execute(sql`INSERT INTO step_attempts
              (id, workspace_id, team_id, task_id, run_id, step_key, sequence, attempt, required, input_manifest_json, execution_json)
            VALUES (${stepAttemptId}, ${workspaceId}, ${teamId}, ${task.id}, ${`${workspaceId}-run`}, 'build', 1, 1, true, '{}', '{}')`)
        })
      )

      const create = (number: number, status: 'open' | 'merged', lastObservedAt: string) =>
        run(
          Effect.flatMap(ChangeRequestService, service =>
            service.create(actor, teamId, {
              taskId: task.id,
              stepAttemptId,
              repoBindingId: `${workspaceId}-repo`,
              provider: 'github',
              host: 'github.com',
              owner: 'acme',
              repositoryName: 'platform',
              providerRepositoryId: 'repository-1',
              url: `https://github.com/acme/platform/pull/${number}`,
              externalId: String(number),
              title: 'Ship it',
              sourceBranch: `feature/${number}`,
              targetBranch: 'master',
              status,
              lastObservedAt
            })
          )
        )

      const update = (changeRequestId: string, input: ChangeRequestUpdateInput) =>
        run(Effect.flatMap(ChangeRequestService, service => service.update(actor, changeRequestId, input)))

      const mergedAfter = (number: number) =>
        Effect.map(changeRequestOf(workspaceId, number), ([row]) => row?.mergedAfter?.toISOString())

      yield* create(61, 'open', '2026-11-01T10:00:00.000Z')
      expect(yield* mergedAfter(61)).toBe('2026-11-01T10:00:00.000Z')
      yield* create(61, 'open', '2026-11-02T10:00:00.000Z')
      expect(yield* mergedAfter(61)).toBe('2026-11-02T10:00:00.000Z')
      yield* create(61, 'merged', '2026-11-03T10:00:00.000Z')
      expect(yield* mergedAfter(61)).toBe('2026-11-02T10:00:00.000Z')
      expect(yield* deliveriesAnnounced(workspaceId)).toBe(1)

      const changeRequest = yield* create(62, 'open', '2026-11-01T10:00:00.000Z')

      yield* update(changeRequest.id, { title: 'Ship it soon', lastObservedAt: '2026-11-04T10:00:00.000Z' })
      expect(yield* mergedAfter(62)).toBe('2026-11-01T10:00:00.000Z')
      yield* update(changeRequest.id, { status: 'draft', lastObservedAt: '2026-11-05T10:00:00.000Z' })
      expect(yield* mergedAfter(62)).toBe('2026-11-05T10:00:00.000Z')
      expect(yield* deliveriesAnnounced(workspaceId)).toBe(1)

      yield* update(changeRequest.id, { status: 'merged', lastObservedAt: '2026-11-06T10:00:00.000Z' })
      expect(yield* mergedAfter(62)).toBe('2026-11-05T10:00:00.000Z')
      expect(yield* deliveriesAnnounced(workspaceId)).toBe(2)

      yield* update(changeRequest.id, { title: 'Shipped' })
      yield* update(changeRequest.id, { url: 'https://github.com/acme/platform/pull/62/files' })
      yield* update(changeRequest.id, { targetBranch: 'next' })
      expect(yield* deliveriesAnnounced(workspaceId)).toBe(5)

      // Nothing a delivery shows.
      yield* update(changeRequest.id, { sourceBranch: 'feature/renamed' })
      expect(yield* deliveriesAnnounced(workspaceId)).toBe(5)

      yield* update(changeRequest.id, { status: 'closed' })
      expect(yield* deliveriesAnnounced(workspaceId)).toBe(6)

      // A clock running ahead bounds it by now.
      const ahead = '2099-01-01T00:00:00.000Z'
      const early = yield* create(63, 'open', ahead)

      for (const report of [
        Effect.void,
        create(63, 'open', ahead),
        update(early.id, { status: 'draft', lastObservedAt: ahead })
      ]) {
        yield* report
        expect(toDate((yield* mergedAfter(63)) ?? ahead).getTime()).toBeLessThanOrEqual(wallClockMillis())
      }
    })
  )

  it.effect('lists a Run’s ChangeRequests, those its Step Attempts opened', () =>
    Effect.gen(function* () {
      const { workspaceId, teamId, ada, task } = yield* workspace('Run list')
      const now = toDate(wallClockMillis())

      yield* run(
        Effect.gen(function* () {
          const db = yield* Db

          for (const name of ['first', 'second']) {
            const runId = `${workspaceId}-${name}`

            // Typed JSON columns hold a Run's trigger and state; this list reads neither.
            yield* db.execute(sql`INSERT INTO runs (id, workspace_id, team_id, task_id, loop_id, trigger_json, state_json, resource_version, claimable)
              VALUES (${runId}, ${workspaceId}, ${teamId}, ${task.id}, 'build', '{}', '{}', 1, false)`)
            yield* db.execute(sql`INSERT INTO step_attempts
                (id, workspace_id, team_id, task_id, run_id, step_key, sequence, attempt, required, input_manifest_json, execution_json)
              VALUES (${`${runId}-attempt`}, ${workspaceId}, ${teamId}, ${task.id}, ${runId}, 'build', 1, 1, true, '{}', '{}')`)
          }

          for (const [number, attempt] of [
            [51, `${workspaceId}-first-attempt`],
            [52, `${workspaceId}-second-attempt`],
            [53, null]
          ] as const) {
            yield* db.insert(changeRequests).values({
              id: `${workspaceId}-${number}`,
              workspaceId,
              teamId,
              stepAttemptId: attempt,
              repoBindingId: `${workspaceId}-repo`,
              provider: 'github',
              host: 'github.com',
              owner: 'acme',
              repositoryName: 'platform',
              providerRepositoryId: 'repository-1',
              url: `https://github.com/acme/platform/pull/${number}`,
              externalId: String(number),
              title: 'Ship it',
              sourceBranch: `feature/${number}`,
              targetBranch: 'master',
              status: 'open',
              lastObservedAt: now,
              createdByActorType: 'agent',
              createdByActorId: 'test'
            })
            yield* db.insert(changeRequestTasks).values({
              changeRequestId: `${workspaceId}-${number}`,
              taskId: task.id,
              workspaceId,
              linkedByActorType: 'agent',
              linkedByActorId: 'test'
            })
          }
        })
      )

      const actor: ActorContext = { actorType: 'human', actorId: ada, userId: ada }

      const listed = (runId?: string) =>
        run(
          Effect.flatMap(ChangeRequestService, service =>
            service.list(actor, teamId, runId === undefined ? {} : { runId })
          )
        ).pipe(Effect.map(page => page.items.map(item => item.externalId).toSorted()))

      expect(yield* listed(`${workspaceId}-first`)).toEqual(['51'])
      expect(yield* listed()).toEqual(['51', '52', '53'])
    })
  )

  it.effect('refreshes a GitLab ChangeRequest whose readiness snapshot is due, as one a Conductor waits on', () =>
    Effect.gen(function* () {
      const { workspaceId, teamId } = yield* workspace('Due on GitLab')

      const changeRequestId = yield* recordedByRun({
        workspaceId,
        teamId,
        provider: 'gitlab',
        host: 'gitlab.com',
        owner: 'acme/kitman',
        name: 'platform',
        providerRepositoryId: '82188766',
        externalId: '627'
      })

      // reconcileDue takes the oldest due ChangeRequests in the database, which other files' and earlier runs' rows share.
      const observed = toDate(0)

      yield* run(
        Effect.flatMap(Db, db =>
          db
            .update(changeRequests)
            .set({ lastObservedAt: observed, updatedAt: observed })
            .where(eq(changeRequests.id, changeRequestId))
        )
      )

      yield* run(Effect.flatMap(ChangeRequestService, service => service.reconcileDue))

      const [row] = yield* run(
        Effect.flatMap(Db, db => db.select().from(changeRequests).where(eq(changeRequests.id, changeRequestId)))
      )

      expect(row?.lastObservedAt.getTime()).toBeGreaterThan(observed.getTime())
      expect(row?.mergedAfter).toEqual(row?.lastObservedAt)
      expect(row?.providerMetadataJson).toMatchObject({
        headCommitSha: '3685f5ca4ea9578f058958cd85637be0b610911a',
        mergeable: true
      })
    })
  )

  it.effect(
    'gives a ChangeRequest that merged before Kitman kept merge revisions its revision when it reconciles',
    () =>
      Effect.gen(function* () {
        const { workspaceId, teamId, ada } = yield* workspace('Merged before')

        const changeRequestId = yield* recordedByRun({
          workspaceId,
          teamId,
          provider: 'github',
          host: 'github.com',
          owner: 'acme',
          name: 'platform',
          providerRepositoryId: 'repository-1',
          externalId: '44'
        })

        // reconcileDue takes the oldest due ChangeRequests in the database, which other files' and earlier runs' rows share.
        const observed = toDate(0)

        yield* run(
          Effect.flatMap(Db, db =>
            db
              .update(changeRequests)
              .set({ status: 'merged', lastObservedAt: observed, updatedAt: observed })
              .where(eq(changeRequests.id, changeRequestId))
          )
        )

        yield* run(Effect.flatMap(ChangeRequestService, service => service.reconcileDue))

        const actor: ActorContext = { actorType: 'human', actorId: ada, userId: ada }
        const shown = yield* run(Effect.flatMap(ChangeRequestService, service => service.get(actor, changeRequestId)))

        expect(shown).toMatchObject({ status: 'merged', mergeRevision: '4444444444444444444444444444444444444444' })
        // Only the revision is written, so a long-merged ChangeRequest does not list as just updated.
        expect(shown.updatedAt).toBe(observed.toISOString())
        expect(yield* deliveriesAnnounced(workspaceId)).toBe(1)
      })
  )

  it.effect('gives a merged GitLab ChangeRequest its revision though the branch it merged into is gone', () =>
    Effect.gen(function* () {
      const { workspaceId, teamId } = yield* workspace('Merged into a deleted branch')

      const changeRequestId = yield* recordedByRun({
        workspaceId,
        teamId,
        provider: 'gitlab',
        host: 'gitlab.com',
        owner: 'acme/kitman',
        name: 'platform',
        providerRepositoryId: '82188766',
        externalId: '628'
      })

      const observed = toDate(Date.UTC(2021, 0, 1))

      yield* run(
        Effect.flatMap(Db, db =>
          db
            .update(changeRequests)
            .set({ status: 'merged', lastObservedAt: observed, updatedAt: observed })
            .where(eq(changeRequests.id, changeRequestId))
        )
      )

      yield* run(Effect.flatMap(ChangeRequestService, service => service.reconcileDue))

      const [row] = yield* run(
        Effect.flatMap(Db, db => db.select().from(changeRequests).where(eq(changeRequests.id, changeRequestId)))
      )

      expect(row?.mergeRevision).toBe('6666666666666666666666666666666666666666')
      // It merged when GitLab says, before Kitman observed it merged.
      expect(row?.mergedAt).toEqual(toDate('2020-05-06T07:08:09.000Z'))
    })
  )

  it.effect('records a GitLab ChangeRequest first seen long after it merged as merged when GitLab says', () =>
    Effect.gen(function* () {
      const { workspaceId, teamId, task } = yield* workspace('Named after it merged')

      yield* recordedByRun({
        workspaceId,
        teamId,
        provider: 'gitlab',
        host: 'gitlab.com',
        owner: 'acme/kitman',
        name: 'platform',
        providerRepositoryId: '82188766',
        externalId: '547'
      })

      yield* run(
        Effect.flatMap(ChangeRequestProviderService, service =>
          service.receiveWebhook({
            workspaceId,
            provider: 'gitlab',
            headers: { eventName: 'Merge Request Hook', gitlabSecretToken: webhookSecret, deliveryId: createId() },
            ...webhookBody({
              object_kind: 'merge_request',
              event_type: 'merge_request',
              project: {
                id: 82188766,
                path_with_namespace: 'acme/kitman/platform',
                web_url: 'https://gitlab.com/acme/kitman/platform'
              },
              object_attributes: {
                action: 'update',
                iid: 628,
                title: `${task.key} Merged into an integration branch`,
                url: 'https://gitlab.com/acme/kitman/platform/-/merge_requests/628',
                source_branch: 'feature/KIT-1-KIT-2',
                target_branch: 'feature/KIT-1',
                state: 'merged',
                draft: false,
                merge_commit_sha: '6666666666666666666666666666666666666666',
                last_commit: { id: '3685f5ca4ea9578f058958cd85637be0b610911a' }
              }
            })
          })
        )
      )

      expect(yield* changeRequestOf(workspaceId, 628)).toMatchObject([
        { status: 'merged', taskId: task.id, mergedAt: toDate('2020-05-06T07:08:09.000Z') }
      ])
    })
  )

  const gitlabHook = (workspaceId: string, iid: number, attributes: { readonly [field: string]: JsonValue }) =>
    run(
      Effect.flatMap(ChangeRequestProviderService, service =>
        service.receiveWebhook({
          workspaceId,
          provider: 'gitlab',
          headers: { eventName: 'Merge Request Hook', gitlabSecretToken: webhookSecret, deliveryId: createId() },
          ...webhookBody({
            object_kind: 'merge_request',
            event_type: 'merge_request',
            project: {
              id: 82188766,
              path_with_namespace: 'acme/kitman/platform',
              web_url: 'https://gitlab.com/acme/kitman/platform'
            },
            object_attributes: {
              url: `https://gitlab.com/acme/kitman/platform/-/merge_requests/${iid}`,
              iid,
              source_branch: 'feature/late',
              target_branch: 'main',
              state: 'merged',
              draft: false,
              merge_commit_sha: mergeCommit,
              last_commit: { id: '3685f5ca4ea9578f058958cd85637be0b610911a' },
              ...attributes
            }
          })
        })
      )
    )

  const onGitlab = (workspaceId: string, teamId: string, externalId: string) =>
    recordedByRun({
      workspaceId,
      teamId,
      provider: 'gitlab',
      host: 'gitlab.com',
      owner: 'acme/kitman',
      name: 'platform',
      providerRepositoryId: '82188766',
      externalId
    })

  it.effect('dates a merge by its own delivery where a later edit came first, and replays nothing else of it', () =>
    Effect.gen(function* () {
      const { workspaceId, teamId, task } = yield* workspace('Merge delivered late')

      yield* onGitlab(workspaceId, teamId, '630')

      // GitLab does not answer for it, so the edit leaves when Kitman received it.
      yield* gitlabHook(workspaceId, 630, {
        action: 'update',
        title: `${task.key} Renamed since`,
        updated_at: '2020-05-07T07:08:09Z'
      })

      const [edited] = yield* changeRequestOf(workspaceId, 630)

      expect(edited).toMatchObject({ status: 'merged', mergeRevision: mergeCommit, mergedAt: edited?.updatedAt })

      const moved = (yield* moves(workspaceId, task)).length

      yield* gitlabHook(workspaceId, 630, {
        action: 'merge',
        title: `${task.key} As it merged`,
        updated_at: '2020-05-06T07:08:09Z'
      })

      expect(yield* changeRequestOf(workspaceId, 630)).toEqual([
        { ...edited, mergedAt: toDate('2020-05-06T07:08:09.000Z') }
      ])
      expect((yield* moves(workspaceId, task)).length).toBe(moved)
    })
  )

  it.effect('bounds no merge by when GitLab last updated what it merged', () =>
    Effect.gen(function* () {
      const { workspaceId, teamId, task } = yield* workspace('First seen merging')

      yield* onGitlab(workspaceId, teamId, '547')
      yield* gitlabHook(workspaceId, 631, {
        action: 'merge',
        title: `${task.key} Merged`,
        updated_at: '2020-05-06T07:08:09Z'
      })

      expect(yield* changeRequestOf(workspaceId, 631)).toMatchObject([
        { status: 'merged', mergedAfter: null, mergedAt: toDate('2020-05-06T07:08:09.000Z') }
      ])
    })
  )

  it.effect('records when a ChangeRequest merged where its forge names no revision it merged as', () =>
    Effect.gen(function* () {
      const { workspaceId, teamId } = yield* workspace('Merged with no commit')

      const changeRequestId = yield* recordedByRun({
        workspaceId,
        teamId,
        provider: 'gitlab',
        host: 'gitlab.com',
        owner: 'acme/kitman',
        name: 'platform',
        providerRepositoryId: '82188766',
        externalId: '629'
      })

      const observed = toDate(Date.UTC(2021, 0, 1))

      yield* run(
        Effect.flatMap(Db, db =>
          db
            .update(changeRequests)
            .set({ status: 'merged', lastObservedAt: observed, updatedAt: observed })
            .where(eq(changeRequests.id, changeRequestId))
        )
      )

      yield* run(Effect.flatMap(ChangeRequestService, service => service.reconcileDue))

      expect(yield* changeRequestOf(workspaceId, 629)).toMatchObject([
        {
          mergeRevision: null,
          mergeRevisionLookups: 1,
          mergedAt: toDate('2020-05-06T07:08:09.000Z'),
          updatedAt: observed
        }
      ])
    })
  )

  it.effect('stops asking for the revision of a merged ChangeRequest its forge cannot answer for', () =>
    Effect.gen(function* () {
      const { workspaceId, teamId } = yield* workspace('Merged unanswered')

      const changeRequestId = yield* recordedByRun({
        workspaceId,
        teamId,
        provider: 'github',
        host: 'github.com',
        owner: 'acme',
        name: 'platform',
        providerRepositoryId: 'repository-1',
        externalId: '45'
      })

      const observed = toDate(0)

      yield* run(
        Effect.flatMap(Db, db =>
          db
            .update(changeRequests)
            .set({ status: 'merged', lastObservedAt: observed, updatedAt: observed })
            .where(eq(changeRequests.id, changeRequestId))
        )
      )

      // Each pass comes once the last ask is a reconciliation interval old.
      for (let pass = 0; pass < 4; pass += 1) {
        yield* run(Effect.flatMap(ChangeRequestService, service => service.reconcileDue))
        yield* run(
          Effect.flatMap(Db, db =>
            db
              .update(changeRequests)
              .set({ mergeRevisionAskedAt: observed, updatedAt: observed })
              .where(eq(changeRequests.id, changeRequestId))
          )
        )
      }

      const [row] = yield* run(
        Effect.flatMap(Db, db => db.select().from(changeRequests).where(eq(changeRequests.id, changeRequestId)))
      )

      expect(row).toMatchObject({ mergeRevision: null, mergeRevisionLookups: 3, updatedAt: observed })
    })
  )

  it.effect('keeps asking, a reconciliation interval apart, for a revision its forge could not be reached for', () =>
    Effect.gen(function* () {
      const { workspaceId, teamId } = yield* workspace('Merged while the forge was unreachable')

      const changeRequestId = yield* recordedByRun({
        workspaceId,
        teamId,
        provider: 'github',
        host: 'github.com',
        owner: 'acme',
        name: 'platform',
        providerRepositoryId: 'repository-1',
        externalId: '44'
      })

      const observed = toDate(0)

      const connected = (status: 'connected' | 'disconnected') =>
        run(
          Effect.flatMap(Db, db =>
            db
              .update(integrations)
              .set({ status })
              .where(eq(integrations.id, `${workspaceId}-github`))
          )
        )

      const reconciled = () =>
        Effect.gen(function* () {
          yield* run(Effect.flatMap(ChangeRequestService, service => service.reconcileDue))

          const [row] = yield* run(
            Effect.flatMap(Db, db => db.select().from(changeRequests).where(eq(changeRequests.id, changeRequestId)))
          )

          return row
        })

      yield* run(
        Effect.flatMap(Db, db =>
          db
            .update(changeRequests)
            .set({ status: 'merged', lastObservedAt: observed, updatedAt: observed })
            .where(eq(changeRequests.id, changeRequestId))
        )
      )
      yield* connected('disconnected')

      const unreachable = yield* reconciled()

      expect(unreachable).toMatchObject({ mergeRevision: null, mergeRevisionLookups: 0, mergeRevisionFailures: 1 })
      const askedAt = unreachable?.mergeRevisionAskedAt

      expect(askedAt).toBeInstanceOf(Date)

      yield* connected('connected')

      // The next pass is too soon to ask again.
      expect(yield* reconciled()).toMatchObject({ mergeRevision: null, mergeRevisionAskedAt: askedAt })

      yield* run(
        Effect.flatMap(Db, db =>
          db
            .update(changeRequests)
            .set({ mergeRevisionAskedAt: observed, updatedAt: observed })
            .where(eq(changeRequests.id, changeRequestId))
        )
      )

      expect(yield* reconciled()).toMatchObject({
        mergeRevision: '4444444444444444444444444444444444444444',
        mergeRevisionLookups: 0,
        updatedAt: observed
      })
    })
  )

  it.effect('waits longer after each failed ask for a revision, and stops after eight', () =>
    Effect.gen(function* () {
      const { workspaceId, teamId } = yield* workspace('Merged where the forge keeps failing')

      const changeRequestId = yield* recordedByRun({
        workspaceId,
        teamId,
        provider: 'github',
        host: 'github.com',
        owner: 'acme',
        name: 'platform',
        providerRepositoryId: 'repository-1',
        externalId: '44'
      })

      const observed = toDate(0)
      const minutesAgo = (minutes: number) => toDate(wallClockMillis() - minutes * 60 * 1_000)

      const reconciledAfter = (update: Partial<typeof changeRequests.$inferInsert>) =>
        Effect.gen(function* () {
          yield* run(
            Effect.flatMap(Db, db =>
              db.update(changeRequests).set(update).where(eq(changeRequests.id, changeRequestId))
            )
          )
          yield* run(Effect.flatMap(ChangeRequestService, service => service.reconcileDue))

          const [row] = yield* run(
            Effect.flatMap(Db, db => db.select().from(changeRequests).where(eq(changeRequests.id, changeRequestId)))
          )

          return row
        })

      yield* run(
        Effect.flatMap(Db, db =>
          db
            .update(integrations)
            .set({ status: 'disconnected' })
            .where(eq(integrations.id, `${workspaceId}-github`))
        )
      )

      expect(yield* reconciledAfter({ status: 'merged', lastObservedAt: observed, updatedAt: observed })).toMatchObject(
        { mergeRevisionFailures: 1, mergeRevisionLookups: 0 }
      )

      // After one failure the next ask waits two reconciliation intervals.
      expect(yield* reconciledAfter({ mergeRevisionAskedAt: minutesAgo(20) })).toMatchObject({
        mergeRevisionFailures: 1
      })
      expect(yield* reconciledAfter({ mergeRevisionAskedAt: minutesAgo(31) })).toMatchObject({
        mergeRevisionFailures: 2
      })

      expect(yield* reconciledAfter({ mergeRevisionFailures: 7, mergeRevisionAskedAt: observed })).toMatchObject({
        mergeRevisionFailures: 8
      })
      expect(yield* reconciledAfter({ mergeRevisionAskedAt: observed, updatedAt: observed })).toMatchObject({
        mergeRevision: null,
        mergeRevisionFailures: 8,
        mergeRevisionAskedAt: observed,
        updatedAt: observed
      })
    })
  )

  it.effect('asks for a revision never asked for before those its forge keeps failing to give', () =>
    Effect.gen(function* () {
      const failing = yield* workspace('Merged where the forge is gone')
      const { workspaceId, teamId } = yield* workspace('Merged and never asked')
      const observed = toDate(0)

      yield* run(
        Effect.flatMap(Db, db =>
          Effect.gen(function* () {
            yield* db
              .update(integrations)
              .set({ status: 'disconnected' })
              .where(eq(integrations.id, `${failing.workspaceId}-github`))
            yield* db.insert(changeRequests).values(
              Array.from({ length: 25 }, (_, index) => ({
                id: `${failing.workspaceId}-cr-${index}`,
                workspaceId: failing.workspaceId,
                teamId: failing.teamId,
                repoBindingId: `${failing.workspaceId}-repo`,
                provider: 'github' as const,
                host: 'github.com',
                owner: 'acme',
                repositoryName: 'platform',
                providerRepositoryId: 'repository-1',
                url: `https://github.com/acme/platform/pull/${1_000 + index}`,
                externalId: String(1_000 + index),
                title: 'Ship it',
                sourceBranch: `feature/${index}`,
                targetBranch: 'master',
                status: 'merged' as const,
                mergeRevisionFailures: 1,
                mergeRevisionAskedAt: observed,
                lastObservedAt: observed,
                createdByActorType: 'agent' as const,
                createdByActorId: `run:${failing.workspaceId}-run`,
                createdAt: observed,
                updatedAt: observed
              }))
            )
          })
        )
      )

      const changeRequestId = yield* recordedByRun({
        workspaceId,
        teamId,
        provider: 'github',
        host: 'github.com',
        owner: 'acme',
        name: 'platform',
        providerRepositoryId: 'repository-1',
        externalId: '44'
      })

      yield* run(
        Effect.flatMap(Db, db =>
          db
            .update(changeRequests)
            .set({ status: 'merged', lastObservedAt: toDate(1_000), updatedAt: observed })
            .where(eq(changeRequests.id, changeRequestId))
        )
      )

      yield* run(Effect.flatMap(ChangeRequestService, service => service.reconcileDue))

      const [row] = yield* run(
        Effect.flatMap(Db, db => db.select().from(changeRequests).where(eq(changeRequests.id, changeRequestId)))
      )

      expect(row?.mergeRevision).toBe('4444444444444444444444444444444444444444')
    })
  )

  it.effect('settles a Run’s approval Question when a person reviews on its page, but not when an agent does', () =>
    Effect.gen(function* () {
      const { workspaceId, teamId, ada, bob } = yield* workspace('Approval Question')
      const head = '0123456789abcdef0123456789abcdef01234567'
      const changeRequestId = `${workspaceId}-cr`
      const runId = `${workspaceId}-run`
      const waitId = `${runId}:approval/wait_for/approved`
      const person: ActorContext = { actorType: 'human', actorId: ada, userId: ada }

      const agent: ActorContext = {
        actorType: 'delegated_agent',
        actorId: `${workspaceId}-tool`,
        delegatedByUserId: bob,
        toolName: 'codex',
        workspaceId
      }

      yield* run(
        Effect.flatMap(Db, db =>
          Effect.gen(function* () {
            yield* db.insert(changeRequests).values({
              id: changeRequestId,
              workspaceId,
              teamId,
              repoBindingId: `${workspaceId}-repo`,
              provider: 'github',
              host: 'github.com',
              owner: 'acme',
              repositoryName: 'platform',
              providerRepositoryId: 'repository-1',
              url: 'https://github.com/acme/platform/pull/63',
              externalId: '63',
              title: 'Ship it',
              sourceBranch: 'feature/63',
              targetBranch: 'master',
              status: 'open',
              providerMetadataJson: { headCommitSha: head },
              lastObservedAt: toDate(wallClockMillis()),
              createdByActorType: 'agent',
              createdByActorId: `run:${runId}`
            })
            yield* db.insert(runs).values({
              id: runId,
              workspaceId,
              teamId,
              loopId: 'build',
              resourceVersion: 1,
              claimable: false,
              status: 'running',
              triggerJson: {
                event: 'manual.requested',
                eventId: runId,
                occurredAt: toDate(wallClockMillis()).toISOString(),
                metadata: {}
              },
              stateJson: { stepStates: [], resultMetadata: {} }
            })
            yield* db.insert(questions).values({
              id: `${workspaceId}-question`,
              workspaceId,
              teamId,
              runId,
              stepKey: 'wait_for/approved',
              waitId,
              prompt: 'Approve Ship it at 01234567?',
              deferredName: 'approval/wait_for/approved',
              contract: 'decision',
              decisionOptionsJson: [
                { id: 'approve', label: 'Approve', consequence: 'Approves its head.' },
                { id: 'request_changes', label: 'Request changes', consequence: 'Asks for changes.' }
              ],
              decisionRecommendationJson: { option: 'approve', why: 'Its checks pass.' },
              humanOnly: true,
              approvesChangeRequestId: changeRequestId,
              approvesHeadCommitSha: head,
              responderPolicyJson: { eligibleMemberIds: [bob], allowWorkspaceAdmins: true }
            })
          })
        )
      )

      const asked = run(
        Effect.flatMap(Db, db =>
          db
            .select({
              status: questions.status,
              resolutionOutcome: questions.resolutionOutcome,
              answer: questions.answerJson
            })
            .from(questions)
            .where(eq(questions.runId, runId))
        )
      )

      const review = (actor: ActorContext, outcome: 'approved' | 'changes_requested') =>
        run(
          Effect.flatMap(ChangeRequestService, service =>
            service.recordReview(actor, changeRequestId, { outcome, summary: 'Reviewed.', headCommitSha: head })
          )
        )

      yield* review(agent, 'changes_requested')
      expect(yield* asked).toEqual([{ status: 'open', resolutionOutcome: null, answer: null }])

      yield* review(person, 'approved')
      expect(yield* asked).toEqual([
        {
          status: 'answered',
          resolutionOutcome: 'answered_elsewhere',
          answer: expect.objectContaining({ value: 'approve', answeredByUserId: ada })
        }
      ])
    })
  )

  it.effect('records a review’s comments in order, with where each stands', () =>
    Effect.gen(function* () {
      const { workspaceId, teamId, ada } = yield* workspace('Review comments')
      const head = '0123456789abcdef0123456789abcdef01234567'
      const changeRequestId = `${workspaceId}-cr`

      yield* run(
        Effect.flatMap(Db, db =>
          db.insert(changeRequests).values({
            id: changeRequestId,
            workspaceId,
            teamId,
            repoBindingId: `${workspaceId}-repo`,
            provider: 'github',
            host: 'github.com',
            owner: 'acme',
            repositoryName: 'platform',
            providerRepositoryId: 'repository-1',
            url: 'https://github.com/acme/platform/pull/61',
            externalId: '61',
            title: 'Ship it',
            sourceBranch: 'feature/61',
            targetBranch: 'master',
            status: 'open',
            providerMetadataJson: { headCommitSha: head },
            lastObservedAt: toDate(wallClockMillis()),
            createdByActorType: 'agent',
            createdByActorId: 'run:run-61'
          })
        )
      )

      const actor: ActorContext = { actorType: 'human', actorId: ada, userId: ada }

      const listed = yield* run(
        Effect.gen(function* () {
          const service = yield* ChangeRequestService

          const review = yield* service.recordReview(actor, changeRequestId, {
            outcome: 'changes_requested',
            summary: 'Requested changes in 2 comments.',
            headCommitSha: head,
            comments: [
              { path: 'src/a.ts', side: 'head', startLine: 14, endLine: 12, headCommitSha: head, body: 'Rename it.' },
              { path: 'src/b.ts', side: 'base', startLine: 3, endLine: 3, headCommitSha: head, body: 'Keep it.' }
            ]
          })

          yield* service.recordReviewDelivery(actor, review.id, { runId: 'run-61', messageIds: ['message-61'] })

          const [first] = (yield* service.listReviewComments(actor, changeRequestId)).items

          if (first === undefined) return yield* Effect.die('no comment listed')

          yield* service.resolveReviewComment(actor, changeRequestId, first.id, true)

          return {
            delivery: (yield* service.reviewDelivery(actor, changeRequestId, review.id)).delivery,
            items: (yield* service.listReviewComments(actor, changeRequestId, { reviewId: review.id })).items
          }
        })
      )

      expect(listed.delivery).toEqual({ state: 'queued', runId: 'run-61' })
      expect(listed.items).toMatchObject([
        {
          path: 'src/a.ts',
          side: 'head',
          startLine: 12,
          endLine: 14,
          body: 'Rename it.',
          status: { state: 'resolved', runId: 'run-61' }
        },
        {
          path: 'src/b.ts',
          side: 'base',
          startLine: 3,
          endLine: 3,
          body: 'Keep it.',
          status: { state: 'queued', runId: 'run-61' }
        }
      ])
    })
  )
  it.effect(
    'lists a request for changes without comments that reached no agent, and takes it for sending again once, however many ask at once',
    () =>
      Effect.gen(function* () {
        const { workspaceId, teamId, ada } = yield* workspace('Review redelivery')
        const head = '0123456789abcdef0123456789abcdef01234567'
        const changeRequestId = `${workspaceId}-cr`

        yield* run(
          Effect.flatMap(Db, db =>
            db.insert(changeRequests).values({
              id: changeRequestId,
              workspaceId,
              teamId,
              repoBindingId: `${workspaceId}-repo`,
              provider: 'github',
              host: 'github.com',
              owner: 'acme',
              repositoryName: 'platform',
              providerRepositoryId: 'repository-1',
              url: 'https://github.com/acme/platform/pull/62',
              externalId: '62',
              title: 'Ship it',
              sourceBranch: 'feature/62',
              targetBranch: 'master',
              status: 'open',
              providerMetadataJson: { headCommitSha: head },
              lastObservedAt: toDate(wallClockMillis()),
              createdByActorType: 'agent',
              createdByActorId: 'run:run-62'
            })
          )
        )

        const actor: ActorContext = { actorType: 'human', actorId: ada, userId: ada }

        const result = yield* run(
          Effect.gen(function* () {
            const service = yield* ChangeRequestService

            const review = yield* service.recordReview(actor, changeRequestId, {
              outcome: 'changes_requested',
              summary: 'Requested changes.',
              headCommitSha: head
            })

            const commented = yield* service.recordReview(actor, changeRequestId, {
              outcome: 'commented',
              summary: 'Looks fine.',
              headCommitSha: head
            })

            yield* service.recordReviewDelivery(actor, review.id, { runId: 'run-62', error: 'The Run settled' })
            const listed = yield* service.listReviewComments(actor, changeRequestId)

            const claimed = (reviewId: string) =>
              service
                .claimReviewDelivery(actor, changeRequestId, reviewId)
                .pipe(Effect.match({ onSuccess: () => 'claimed', onFailure: error => error.message }))

            const claims = yield* Effect.forEach([1, 2, 3], () => claimed(review.id), { concurrency: 'unbounded' })

            return {
              notDelivered: listed.notDelivered,
              reviewId: review.id,
              claims,
              delivery: (yield* service.reviewDelivery(actor, changeRequestId, review.id)).delivery,
              comment: yield* claimed(commented.id)
            }
          })
        )

        expect(result.notDelivered).toEqual([{ reviewId: result.reviewId, reason: 'The Run settled' }])
        expect([...result.claims].sort()).toEqual([
          'The note is already queued for an agent',
          'The note is already queued for an agent',
          'claimed'
        ])
        expect(result.delivery).toEqual({ state: 'queued' })
        expect(result.comment).toBe('Only a request for changes is sent to a Run')
      })
  )

  it.effect(
    'names the commit the Run that read the note pushed after reading it, and a note a settled Run never read as not delivered',
    () =>
      Effect.gen(function* () {
        const { workspaceId, teamId, ada } = yield* workspace('Review delivery')
        const head = '0123456789abcdef0123456789abcdef01234567'
        const before = 'b'.repeat(40)
        const fix = 'c'.repeat(40)
        const changeRequestId = `${workspaceId}-cr`
        const reader = `${workspaceId}-run`
        const settled = `${workspaceId}-settled`
        const at = (minutes: number) => toDate(wallClockMillis() - 60 * 60_000 + minutes * 60_000)
        const actor: ActorContext = { actorType: 'human', actorId: ada, userId: ada }

        const attempt = (id: string, runId: string, minutes: number, revision: string) => ({
          id,
          workspaceId,
          teamId,
          runId,
          stepKey: id,
          sequence: minutes,
          required: true,
          attempt: 1,
          // SAFETY: nothing here reads the attempt's manifest or execution.
          inputManifestJson: {} as never,
          // SAFETY: as above.
          executionJson: {} as never,
          status: 'completed' as const,
          revision,
          createdAt: at(minutes),
          updatedAt: at(minutes)
        })

        const message = (id: string, runId: string) => ({
          id,
          workspaceId,
          teamId,
          rootRunId: runId,
          senderJson: { actorType: 'human' as const, actorId: ada },
          recipientJson: { kind: 'branch_writers', id: runId },
          type: 'instruction' as const,
          streamKey: 'steer',
          sequence: 1,
          payloadJson: { type: 'instruction' as const, instruction: 'Fix it', authority: 'operator' as const },
          delivery: 'queued' as const,
          idempotencyKey: id
        })

        yield* run(
          Effect.flatMap(Db, db =>
            Effect.gen(function* () {
              yield* db.insert(changeRequests).values({
                id: changeRequestId,
                workspaceId,
                teamId,
                repoBindingId: `${workspaceId}-repo`,
                provider: 'github',
                host: 'github.com',
                owner: 'acme',
                repositoryName: 'platform',
                providerRepositoryId: 'repository-1',
                url: 'https://github.com/acme/platform/pull/62',
                externalId: '62',
                title: 'Ship it',
                sourceBranch: 'feature/62',
                targetBranch: 'master',
                status: 'open',
                providerMetadataJson: { headCommitSha: head },
                lastObservedAt: toDate(wallClockMillis()),
                createdByActorType: 'agent',
                createdByActorId: `run:${reader}`
              })

              for (const [id, status] of [
                [reader, 'running'],
                [settled, 'completed']
              ] as const)
                yield* db.insert(runs).values({
                  id,
                  workspaceId,
                  teamId,
                  loopId: 'build',
                  resourceVersion: 1,
                  claimable: false,
                  status,
                  triggerJson: {
                    event: 'manual.requested',
                    eventId: id,
                    occurredAt: at(0).toISOString(),
                    metadata: {}
                  },
                  stateJson: { stepStates: [], resultMetadata: {} }
                })

              yield* db
                .insert(stepAttempts)
                .values([
                  attempt(`${reader}-earlier`, reader, 1, before),
                  attempt(`${reader}-reading`, reader, 2, head),
                  attempt(`${reader}-fixing`, reader, 3, fix)
                ])
              yield* db
                .insert(runMessages)
                .values([message(`${reader}-note`, reader), message(`${settled}-note`, settled)])
              yield* db.insert(runMessageObservations).values({
                id: `${reader}-read`,
                workspaceId,
                messageId: `${reader}-note`,
                kind: 'delivered',
                actorJson: { kind: 'step_brief', stepAttemptId: `${reader}-reading` }
              })
            })
          )
        )

        const statuses = yield* run(
          Effect.gen(function* () {
            const service = yield* ChangeRequestService

            const review = (runId: string) =>
              Effect.gen(function* () {
                const recorded = yield* service.recordReview(actor, changeRequestId, {
                  outcome: 'changes_requested',
                  summary: 'Requested changes in 1 comment.',
                  headCommitSha: head,
                  comments: [
                    { path: 'src/a.ts', side: 'head', startLine: 1, endLine: 1, headCommitSha: head, body: 'Fix.' }
                  ]
                })

                yield* service.recordReviewDelivery(actor, recorded.id, { runId, messageIds: [`${runId}-note`] })

                return (yield* service.listReviewComments(actor, changeRequestId, { reviewId: recorded.id })).items[0]
                  ?.status
              })

            return { read: yield* review(reader), unread: yield* review(settled) }
          })
        )

        expect(statuses.read).toEqual({ state: 'sent', runId: reader, pushed: fix })
        expect(statuses.unread).toEqual({
          state: 'not_delivered',
          runId: settled,
          reason: 'The Run settled before an agent read the note'
        })
      })
  )
})
