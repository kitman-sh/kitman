import { afterAll, describe, expect, it } from '@effect/vitest'
import { EventService } from '@kitman/application'
import { createId } from '@kitman/core'
import { hmacSha256 } from '@kitman/core/crypto'
import { isJsonObject, type JsonValue } from '@kitman/core/runtime-type'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  changeRequests,
  changeRequestTasks,
  integrations,
  members,
  notifications,
  organizations,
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
import { ChangeRequestService, ChangeRequestServiceLive } from './change-request.service'
import { ForgeConnectionServiceLive } from './forge-connection.service'
import { HostResolver } from './forge-http'
import { CredentialEncryptionService } from './credential-encryption.service'
import { AppConfig } from '../infra/config'
import { LiveEventFanoutNoop } from './live-event-fanout.service'
import { LiveEventServiceLive } from './live-event.service'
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

const events = Layer.succeed(
  EventService,
  EventService.of({ ingest: input => Effect.succeed({ event: input.ingress.event, starts: [] }) })
)

const liveEvents = LiveEventServiceLive.pipe(Layer.provide(Layer.mergeAll(database, access, LiveEventFanoutNoop)))

// SAFETY: a pasted GitHub App connection reads no deployment config.
const connections = ForgeConnectionServiceLive.pipe(
  Layer.provide(Layer.mergeAll(database, credentials, Layer.succeed(AppConfig, {} as never)))
)

const services = Layer.mergeAll(ChangeRequestProviderServiceLive, ChangeRequestServiceLive).pipe(
  Layer.provide(Layer.mergeAll(database, tasks, access, credentials, events, liveEvents, connections))
)

// GitHub is answered through the runtime, not a stubbed global: under `isolate: false` an earlier file in the worker can
// have read `fetch` first, and FetchHttpClient keeps the first one it reads.
const githubFetch: typeof globalThis.fetch = Object.assign(
  (request: RequestInfo | URL) => {
    const url = request instanceof Request ? request.url : String(request)
    const answer = url.startsWith('https://gitlab.com/') ? gitlab(url) : github(url)

    return Promise.resolve(
      answer === undefined ? new Response('not found', { status: 404 }) : Response.json(answer, { status: 200 })
    )
  },
  { preconnect: () => undefined }
)

const runtime = ManagedRuntime.make(
  Layer.mergeAll(services, database, tasks).pipe(
    Layer.provideMerge(Layer.succeed(FetchHttpClient.Fetch, githubFetch)),
    // The forges' hosts resolve to a public address, never through a DNS the test may not have.
    Layer.provideMerge(Layer.succeed(HostResolver, () => Effect.succeed(['93.184.215.14'])))
  )
)

type Services = Layer.Success<typeof services> | Layer.Success<typeof database> | Layer.Success<typeof tasks>

const run = <A, E>(effect: Effect.Effect<A, E, Services>) => Effect.promise(() => runtime.runPromise(effect))

/** What GitHub answers about pull request #44 when Kitman reconciles it: merged. */
const github = (url: string) => {
  if (url.endsWith('/access_tokens')) return { token: 'installation-token', permissions: {} }

  if (url.endsWith('/pulls/44'))
    return {
      title: 'Reconciled',
      state: 'closed',
      merged: true,
      draft: false,
      body: null,
      mergeable: true,
      mergeable_state: 'clean',
      head: { ref: 'feature/reconciled', sha: 'abcdef1234567890abcdef1234567890abcdef12' },
      base: { ref: 'master', sha: '1111111234567890abcdef1234567890abcdef12' }
    }

  if (url.includes('/check-runs')) return { check_runs: [] }

  if (url.includes('/status?')) return { state: 'pending', statuses: [] }

  if (url.includes('/reviews') || url.includes('/comments?') || url.includes('/rules/branches/')) return []

  if (url.endsWith('/branches/master'))
    return { name: 'master', commit: { sha: '1111111234567890abcdef1234567890abcdef12' }, protected: false }
}

/** What GitLab answers about merge request !627 when Kitman reconciles it: open, mergeable and green at its head. */
const gitlab = (url: string) => {
  const head = '3685f5ca4ea9578f058958cd85637be0b610911a'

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

const pullRequest = (input: {
  readonly number: number
  readonly branch: string
  readonly merged?: boolean
  readonly repositoryId?: number
}) => {
  const body = JSON.stringify({
    action: input.merged === true ? 'closed' : 'opened',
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
      merged: input.merged === true,
      head: { ref: input.branch, sha: 'abcdef1234567890abcdef1234567890abcdef12' },
      base: { ref: 'master', sha: '1111111234567890abcdef1234567890abcdef12' }
    }
  })

  return { bodyText: body, bodyBytes: new TextEncoder().encode(body), payload: JSON.parse(body) }
}

const deliver = (workspaceId: string, body: ReturnType<typeof pullRequest>) =>
  run(
    Effect.flatMap(ChangeRequestProviderService, service =>
      service.receiveWebhook({
        workspaceId,
        provider: 'github',
        headers: {
          eventName: 'pull_request',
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
      expect((yield* told(workspaceId, 'review_ready')).map(row => row.resolvedAt !== null)).toEqual([true])
      expect((yield* told(workspaceId, 'change_request_update')).map(row => row.to).toSorted()).toEqual(
        [ada, bob].toSorted()
      )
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

      expect(yield* changeRequestOf(workspaceId, 547)).toMatchObject([{ id: changeRequestId, status: 'merged' }])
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

  it.effect('refreshes a GitLab ChangeRequest whose readiness snapshot is due, as one a Shepherd waits on', () =>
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
      expect(row?.providerMetadataJson).toMatchObject({
        headCommitSha: '3685f5ca4ea9578f058958cd85637be0b610911a',
        mergeable: true
      })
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
