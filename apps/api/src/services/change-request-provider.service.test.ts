import { decodeJsonStringSync, encodeJsonStringSync, encodeUnknownJsonStringSync } from '@kitman/core/json'
import { silentNotifications, stillTasks } from '../notifications.test-support'
import { toDate, wallClockMillis } from '@kitman/core/time'
import * as Cause from 'effect/Cause'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import { hmacSha256 } from '@kitman/core/crypto'
import { EventService, ApplicationError } from '@kitman/application'
import { LiveEventTypes, type LiveEvent, type TriggerIngress } from '@kitman/core'
import {
  changeRequestReviews,
  changeRequestTasks,
  changeRequestObservations,
  changeRequests,
  integrations,
  liveEvents,
  repoBindings,
  taskLinks,
  tasks,
  teams
} from '@kitman/db'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import { describe, expect, it } from '@effect/vitest'
import { Db } from '../infra/db'
import { CredentialEncryptionService, type EncryptedCredentialPayload } from './credential-encryption.service'
import { LiveEventService } from './live-event.service'
import {
  ChangeRequestProviderService,
  ChangeRequestProviderServiceLive,
  changeRequestWatchEvents,
  type ChangeRequestProviderWebhookInput
} from './change-request-provider.service'
import { Notifications, TaskKeys, TaskProgress } from '@kitman/tasks/application'
import { TaskId, TaskNotFound } from '@kitman/tasks/domain'
import { taskRowFixture } from '../test/task-fixtures'
import { recorded, recordedDelivery } from '../forge-gateway/replay.test-support'

const now = toDate('2026-06-07T12:00:00.000Z')

const encryptedPayload: EncryptedCredentialPayload = {
  version: 1,
  algorithm: 'AES-256-GCM',
  iv: 'iv',
  ciphertext: 'ciphertext'
}

type FakeSelectRow =
  | typeof integrations.$inferSelect
  | typeof changeRequests.$inferSelect
  | typeof repoBindings.$inferSelect
  | typeof taskLinks.$inferSelect
  | typeof tasks.$inferSelect
  | typeof changeRequestTasks.$inferSelect
  | { readonly id: string }

function integrationRow(overrides: Partial<typeof integrations.$inferSelect> = {}): typeof integrations.$inferSelect {
  return {
    id: 'integration-1',
    workspaceId: 'ws-1',
    provider: 'gitlab',
    connectionKey: 'default',
    status: 'connected',
    encryptedCredentialsJson: encryptedPayload,
    settingsJson: { host: 'gitlab.com' },
    connectedAt: now,
    disconnectedAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides
  }
}

function changeRequestRow(
  overrides: Partial<typeof changeRequests.$inferSelect> = {}
): typeof changeRequests.$inferSelect {
  return {
    id: 'cr-1',
    workspaceId: 'ws-1',
    teamId: 'team-1',
    stepAttemptId: 'step-attempt-1',
    repoBindingId: 'repo-1',
    provider: 'gitlab',
    host: 'gitlab.com',
    owner: 'acme/kitman',
    repositoryName: 'platform',
    providerRepositoryId: 'repository-1',
    url: 'https://gitlab.com/acme/kitman/platform/-/merge_requests/7',
    externalId: '7',
    title: 'Old title',
    sourceBranch: 'feature/old',
    targetBranch: 'master',
    status: 'open',
    draft: false,
    providerMetadataJson: {},
    lastObservedAt: now,
    createdByActorType: 'human',
    createdByActorId: 'user-1',
    createdAt: now,
    updatedAt: now,
    ...overrides
  }
}

function linkRow(
  overrides: Partial<typeof changeRequestTasks.$inferSelect> = {}
): typeof changeRequestTasks.$inferSelect {
  return {
    changeRequestId: 'cr-1',
    taskId: 'task-1',
    workspaceId: 'ws-1',
    linkedByActorType: 'human',
    linkedByActorId: 'user-1',
    unlinkedAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides
  }
}

function repoBindingRow(overrides: Partial<typeof repoBindings.$inferSelect> = {}): typeof repoBindings.$inferSelect {
  return {
    id: 'repo-1',
    workspaceId: 'ws-1',
    teamId: 'team-1',
    provider: 'github',
    host: 'github.com',
    owner: 'acme',
    name: 'platform',
    repositoryUrl: 'https://github.com/acme/platform.git',
    pathPrefix: null,
    defaultTargetBranch: 'master',
    expectedBranch: null,
    expectedCommitSha: null,
    credentialRefsJson: [{ kind: 'none' }],
    status: 'active',
    webhookJson: null,
    encryptedWebhookSecretJson: null,
    createdAt: now,
    updatedAt: now,
    ...overrides
  }
}

function taskLinkRow(overrides: Partial<typeof taskLinks.$inferSelect> = {}): typeof taskLinks.$inferSelect {
  return {
    id: 'link-1',
    workspaceId: 'ws-1',
    taskId: 'task-1',
    kind: 'merge_request',
    url: 'https://github.com/acme/platform/pull/42',
    title: 'PR #42',
    provider: 'github',
    externalId: '42',
    metadataJson: {},
    createdByActorType: 'human',
    createdByActorId: 'user-1',
    createdAt: now,
    ...overrides
  }
}

function taskRow(overrides: Partial<typeof tasks.$inferSelect> = {}): typeof tasks.$inferSelect {
  return taskRowFixture({
    id: 'task-1',
    taskKey: 'KIT-1',
    workspaceId: 'ws-1',
    teamId: 'team-1',
    title: 'Owner Task',
    description: null,
    acceptanceCriteriaJson: [],
    createdAt: now,
    updatedAt: now,
    ...overrides
  })
}

function queryParamValues<ValueType>(value: ValueType, seen = new WeakSet<object>()): string[] {
  if (!RuntimeType.isObject(value) || value === null || seen.has(value)) return []
  seen.add(value)

  // An `inArray` list is a plain array of params.
  if (Array.isArray(value)) return value.flatMap(item => queryParamValues(item, seen))
  const ownValue = Object.getOwnPropertyDescriptor(value, 'value')?.value
  const values = RuntimeType.isString(ownValue) ? [ownValue] : []
  const queryChunks = Object.getOwnPropertyDescriptor(value, 'queryChunks')?.value

  if (!Array.isArray(queryChunks)) return values

  return [...values, ...queryChunks.flatMap(chunk => queryParamValues(chunk, seen))]
}

/** The bare strings a `sql` template interpolates, which `queryParamValues` leaves out. */
function sqlStrings<ValueType>(value: ValueType, seen = new WeakSet<object>()): string[] {
  if (RuntimeType.isString(value)) return [value]

  if (!RuntimeType.isObject(value) || value === null || seen.has(value)) return []
  seen.add(value)
  const queryChunks = Object.getOwnPropertyDescriptor(value, 'queryChunks')?.value

  return Array.isArray(queryChunks) ? queryChunks.flatMap(chunk => sqlStrings(chunk, seen)) : []
}

function createDb(input: {
  readonly integration?: typeof integrations.$inferSelect
  readonly integrations?: readonly (typeof integrations.$inferSelect)[]
  readonly changes?: readonly (typeof changeRequests.$inferSelect)[]
  readonly liveEvents?: readonly { readonly id: string }[]
  readonly repoBindings?: readonly (typeof repoBindings.$inferSelect)[]
  readonly taskLinks?: readonly (typeof taskLinks.$inferSelect)[]
  readonly tasks?: readonly (typeof tasks.$inferSelect)[]
  /** The ChangeRequests' Task links; cr-1 delivers task-1 when left out. Inserted links land here. */
  readonly links?: (typeof changeRequestTasks.$inferSelect)[]
  readonly insertedObservations?: object[]
  /** Reviews inserted, keyed by id as their primary key keys them. */
  readonly insertedReviews?: Map<string, typeof changeRequestReviews.$inferInsert>
  readonly updatedChanges?: Partial<typeof changeRequests.$inferInsert>[]
  readonly requireTargetedChangeRequestLookup?: boolean
  readonly readTables?: unknown[]
}) {
  const changeRows = [...(input.changes ?? [])]
  const linkRows = input.links ?? [linkRow()]

  const rowsFor = <TableType>(table: TableType): FakeSelectRow[] => {
    if (table === integrations)
      return [...(input.integrations ?? (input.integration === undefined ? [] : [input.integration]))]

    if (table === changeRequests) return changeRows

    if (table === liveEvents) return [...(input.liveEvents ?? [])]

    if (table === repoBindings) return [...(input.repoBindings ?? [])]

    if (table === taskLinks) return [...(input.taskLinks ?? [])]

    if (table === tasks) return [...(input.tasks ?? [taskRow()])]

    if (table === changeRequestTasks) return linkRows

    if (table === teams) return ['team-1', 'team-2', 'team-3'].map(id => ({ id, visibility: 'workspace' as const }))

    return []
  }

  const dbCore = {
    select: () => ({
      from: <TableType>(table: TableType) => ({
        where: <ConditionType>(condition: ConditionType) => {
          input.readTables?.push(table)

          const selectedRows = () => {
            if (table === changeRequests && input.requireTargetedChangeRequestLookup === true) {
              const firstChange = changeRows[0]

              if (firstChange === undefined) return []
              const values = queryParamValues(condition)

              const required = [
                firstChange.workspaceId,
                firstChange.provider,
                firstChange.host,
                firstChange.owner,
                firstChange.repositoryName,
                firstChange.providerRepositoryId,
                firstChange.externalId
              ]

              if (!required.every(value => values.includes(value)))
                throw new Error('ChangeRequest lookup must include provider identity filters')
            }

            const rows = rowsFor(table)

            const values = queryParamValues(condition)

            // A lookup by provider identity, not by id: only the repository it names.
            if (table === changeRequests && values.length > 1)
              return rows.filter(row => 'providerRepositoryId' in row && values.includes(row.providerRepositoryId))

            // The Tasks the ChangeRequests named deliver, unlinked ones left out.
            if (table === changeRequestTasks)
              return rows.filter(
                row => 'unlinkedAt' in row && row.unlinkedAt === null && values.includes(row.changeRequestId)
              )

            return rows
          }

          return Object.assign(Effect.sync(selectedRows), {
            limit: (limit: number) => Effect.sync(() => selectedRows().slice(0, limit)),
            orderBy: () => Effect.sync(selectedRows)
          })
        }
      })
    }),
    update: <TableType>(table: TableType) => ({
      set: (values: Partial<typeof changeRequests.$inferInsert>) => ({
        where: () => ({
          returning: () => {
            if (table !== changeRequests) return Effect.succeed([])
            input.updatedChanges?.push(values)

            // New rows, so a row read before the update still shows what it was.
            const updated = changeRows.map(row =>
              Object.assign({ ...row }, values, { updatedAt: values.updatedAt ?? row.updatedAt })
            )

            changeRows.splice(0, changeRows.length, ...updated)

            return Effect.succeed(updated)
          }
        })
      })
    }),
    insert: <TableType>(table: TableType) => ({
      values: (
        values:
          | typeof changeRequests.$inferInsert
          | typeof changeRequestTasks.$inferInsert
          | typeof changeRequestReviews.$inferInsert
      ) => ({
        onConflictDoNothing: () => {
          if (table === changeRequestObservations) {
            input.insertedObservations?.push(values)

            return Effect.void
          }

          if (table === changeRequestReviews) {
            // SAFETY: test double; only the members this test exercises are provided.
            const review = values as typeof changeRequestReviews.$inferInsert

            const added = input.insertedReviews?.has(review.id) === false

            if (added) input.insertedReviews?.set(review.id, review)

            return { returning: () => Effect.succeed(added ? [{ id: review.id }] : []) }
          }

          if (table === changeRequestTasks) {
            // SAFETY: test double; only the members this test exercises are provided.
            const link = values as typeof changeRequestTasks.$inferInsert

            const known = linkRows.some(
              row => row.changeRequestId === link.changeRequestId && row.taskId === link.taskId
            )

            const row = linkRow({ changeRequestId: link.changeRequestId, taskId: link.taskId })

            if (!known) linkRows.push(row)

            return { returning: () => Effect.succeed(known ? [] : [row]) }
          }

          if (table !== changeRequests) return Effect.void
          const inserted = changeRequestRow()
          Object.assign(inserted, values)
          changeRows.push(inserted)

          return { returning: () => Effect.succeed([inserted]) }
        }
      })
    })
  }

  return {
    ...dbCore,
    // Only reviews are deleted: those whose provider refs a param of the condition names.
    delete: <TableType>(table: TableType) => ({
      where: <ConditionType>(condition: ConditionType) => ({
        returning: () =>
          Effect.sync(() => {
            if (table !== changeRequestReviews || input.insertedReviews === undefined) return []
            const values = sqlStrings(condition).filter(value => value.startsWith('['))

            const removed = [...input.insertedReviews.values()].filter(review =>
              values.some(value =>
                review.providerActionRefsJson?.some(ref => value.includes(`"externalId":"${ref.externalId}"`))
              )
            )

            for (const review of removed) input.insertedReviews.delete(review.id)

            return removed.map(review => ({ id: review.id }))
          })
      })
    }),
    transaction: <A>(run: (tx: typeof dbCore) => Effect.Effect<A, Error>) => run(dbCore)
  }
}

type ProviderWebhookOverrides = { readonly [field: string]: JsonValue }

function gitlabPayload(overrides: ProviderWebhookOverrides = {}) {
  return {
    object_kind: 'merge_request',
    event_type: 'merge_request',
    project: {
      id: 'repository-1',
      path_with_namespace: 'acme/kitman/platform',
      web_url: 'https://gitlab.com/acme/kitman/platform'
    },
    object_attributes: {
      action: 'open',
      iid: 7,
      title: 'Add safe feature',
      url: 'https://gitlab.com/acme/kitman/platform/-/merge_requests/7',
      source_branch: 'feature/safe',
      target_branch: 'master',
      state: 'opened',
      draft: false,
      merge_status: 'can_be_merged',
      detailed_merge_status: 'checking',
      description: 'diff --git a/secret b/secret',
      last_commit: { id: '562e173be03b8ff2efb05345d12df18815438a4b' }
    },
    labels: [{ title: 'enhancement' }],
    ...overrides
  }
}

function githubPayload(overrides: ProviderWebhookOverrides = {}) {
  return {
    action: 'synchronize',
    number: 42,
    repository: {
      id: 'repository-1',
      full_name: 'acme/platform',
      html_url: 'https://github.com/acme/platform'
    },
    pull_request: {
      number: 42,
      html_url: 'https://github.com/acme/platform/pull/42',
      title: 'Refresh provider metadata',
      state: 'open',
      draft: false,
      merged: false,
      mergeable: true,
      mergeable_state: 'clean',
      head: { ref: 'feature/provider-metadata', sha: 'abcdef1234567890abcdef1234567890abcdef12' },
      base: { ref: 'master', sha: '1111111234567890abcdef1234567890abcdef12' },
      labels: [{ name: 'review' }]
    },
    ...overrides
  }
}

function webhookBody<PayloadType>(payload: PayloadType) {
  const bodyText = JSON.stringify(payload)

  return { bodyBytes: new TextEncoder().encode(bodyText), bodyText, payload }
}

function gitlabHeaders(
  overrides: Partial<ChangeRequestProviderWebhookInput['headers']> = {}
): ChangeRequestProviderWebhookInput['headers'] {
  return { eventName: 'Merge Request Hook', gitlabSecretToken: 'gitlab-webhook-secret', ...overrides }
}

function githubHeaders(
  body: ReturnType<typeof webhookBody>,
  secret = 'github-webhook-secret'
): ChangeRequestProviderWebhookInput['headers'] {
  return {
    eventName: 'pull_request',
    signatureSha256: `sha256=${hmacSha256(secret, body.bodyBytes, 'hex')}`
  }
}

function createService(input: {
  readonly db: unknown
  /** The Task each key names, any key it has had. */
  readonly taskKeys?: Readonly<Record<string, string>>
  readonly events?: LiveEvent[]
  readonly ingresses?: TriggerIngress[]
  readonly decryptedCredentials?: JsonObject
  readonly progress?: typeof TaskProgress.Service
}) {
  const events = input.events ?? []
  const ingresses = input.ingresses ?? []

  const context = Context.empty().pipe(
    // SAFETY: test double; only the members this test exercises are provided.
    Context.add(Db, input.db as never),
    Context.add(
      TaskKeys,
      TaskKeys.of({
        resolve: (_workspaceId, key) => {
          const taskId = input.taskKeys?.[key]

          return taskId === undefined
            ? Effect.fail(new TaskNotFound({ taskId: key }))
            : Effect.succeed({ taskId: TaskId.make(taskId), key })
        }
      })
    ),
    Context.add(
      CredentialEncryptionService,
      CredentialEncryptionService.of({
        encryptJson: () => Effect.fail(new ApplicationError('not_used', 'not used')),
        decryptJson: () => Effect.succeed(input.decryptedCredentials ?? { webhookSecret: 'gitlab-webhook-secret' })
      })
    ),
    Context.add(
      LiveEventService,
      LiveEventService.of({
        append: event =>
          Effect.sync(() => {
            const liveEvent = event
            events.push(liveEvent)

            return liveEvent
          }),
        replay: () => Effect.succeed([]),
        withTransaction: operation =>
          operation({
            // SAFETY: test double; only the members this test exercises are provided.
            db: input.db as never,
            append: event =>
              Effect.sync(() => {
                const liveEvent = event
                events.push(liveEvent)

                return liveEvent
              }),
            appendMany: batch =>
              Effect.sync(() => {
                events.push(...batch)

                return batch
              })
          })
      })
    ),
    Context.add(
      EventService,
      EventService.of({
        ingest: input =>
          Effect.sync(() => {
            ingresses.push(input.ingress)

            return { event: input.ingress.event, starts: [{ loop: 'review', runId: 'run-1' }] }
          })
      })
    ),
    Context.add(Notifications, silentNotifications),
    Context.add(TaskProgress, input.progress ?? stillTasks)
  )

  return Effect.runPromise(
    ChangeRequestProviderService.pipe(Effect.provide(ChangeRequestProviderServiceLive), Effect.provide(context))
  )
}

describe('ChangeRequestProviderService', () => {
  it.effect('normalizes GitLab merge request webhooks into safe ChangeRequest updates and Loop dispatches', () =>
    Effect.gen(function* () {
      const events: LiveEvent[] = []
      const ingresses: TriggerIngress[] = []
      const updatedChanges: Partial<typeof changeRequests.$inferInsert>[] = []

      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({ integration: integrationRow(), changes: [changeRequestRow()], updatedChanges }),
          events,
          ingresses
        })
      )

      const payload = gitlabPayload()

      const receipt = yield* service.receiveWebhook({
        workspaceId: 'ws-1',
        provider: 'gitlab',
        host: 'gitlab.com',
        headers: gitlabHeaders({ deliveryId: 'delivery-1' }),
        ...webhookBody(payload)
      })

      expect(receipt).toMatchObject({
        provider: 'gitlab',
        eventName: 'Merge Request Hook',
        deliveryId: 'delivery-1',
        normalizedEvent: 'change_request_opened',
        changeRequestCount: 1,
        admittedLoopDispatchCount: 1
      })
      expect(updatedChanges[0]).toMatchObject({
        title: 'Add safe feature',
        sourceBranch: 'feature/safe',
        targetBranch: 'master',
        status: 'open',
        draft: false,
        providerMetadataJson: {
          headCommitSha: '562e173be03b8ff2efb05345d12df18815438a4b',
          labels: ['enhancement'],
          mergeable: true,
          mergeState: 'checking'
        }
      })
      expect(events[0]).toMatchObject({
        type: LiveEventTypes.ChangeRequestOpened,
        subject: 'cr-1',
        data: { changeRequestId: 'cr-1', provider: 'gitlab', externalId: '7', mergeState: 'checking' }
      })
      expect(encodeUnknownJsonStringSync(events[0])).not.toContain('diff --git')
      expect(encodeUnknownJsonStringSync(events[0])).not.toContain('description')
      expect(ingresses.map(ingress => ingress.event.eventType)).toEqual([
        'change_request_opened',
        'change_request.mergeable'
      ])
      expect(ingresses[0]).toMatchObject({
        event: {
          sourceKind: 'webhook',
          eventType: 'change_request_opened',
          subject: { kind: 'change_request', id: 'cr-1' },
          payload: {
            data: {
              feedback: {
                sourceSha: '562e173be03b8ff2efb05345d12df18815438a4b',
                bot: false,
                codeChanging: false
              }
            }
          }
        }
      })

      yield* service.receiveWebhook({
        workspaceId: 'ws-1',
        provider: 'gitlab',
        host: 'gitlab.com',
        headers: gitlabHeaders({ deliveryId: 'delivery-behind' }),
        ...webhookBody(
          gitlabPayload({
            object_attributes: { ...payload.object_attributes, action: 'update', detailed_merge_status: 'need_rebase' }
          })
        )
      })

      // A branch behind its target is not mergeable, though GitLab still says `can_be_merged`.
      expect(updatedChanges.at(-1)?.providerMetadataJson).toMatchObject({ mergeable: false, mergeState: 'need_rebase' })
    })
  )

  it.effect("checks a Kitman-made GitLab webhook's own secret in place of the connection's", () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() =>
        createService({ db: createDb({ integration: integrationRow(), changes: [changeRequestRow()] }) })
      )

      const receive = (token: string) =>
        service.receiveWebhook({
          workspaceId: 'ws-1',
          provider: 'gitlab',
          host: 'gitlab.com',
          bindingWebhookSecret: 'binding-secret',
          headers: gitlabHeaders({ gitlabSecretToken: token }),
          ...webhookBody(gitlabPayload())
        })

      expect(yield* receive('binding-secret')).toMatchObject({ changeRequestCount: 1 })
      expect(Cause.squash(yield* Effect.flip(Effect.sandbox(receive('gitlab-webhook-secret'))))).toMatchObject({
        message: 'GitLab webhook secret token is invalid'
      })
    })
  )

  it.effect('does not correlate a GitLab webhook when the immutable project identity differs', () =>
    Effect.gen(function* () {
      const updatedChanges: Partial<typeof changeRequests.$inferInsert>[] = []

      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({ integration: integrationRow(), changes: [changeRequestRow()], updatedChanges })
        })
      )

      const base = gitlabPayload()
      const payload = { ...base, project: { ...base.project, id: 'repository-2' } }

      const receipt = yield* service.receiveWebhook({
        workspaceId: 'ws-1',
        provider: 'gitlab',
        host: 'gitlab.com',
        headers: gitlabHeaders(),
        ...webhookBody(payload)
      })

      expect(receipt).toMatchObject({ changeRequestCount: 0, admittedLoopDispatchCount: 0 })
      expect(updatedChanges).toEqual([])
    })
  )

  it.effect('rejects GitLab merge-request webhooks without an immutable project identity', () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() => createService({ db: createDb({ integration: integrationRow() }) }))
      const base = gitlabPayload()
      const payload = { ...base, project: { path_with_namespace: base.project.path_with_namespace } }

      expect(
        Cause.squash(
          yield* Effect.flip(
            Effect.sandbox(
              service.receiveWebhook({
                workspaceId: 'ws-1',
                provider: 'gitlab',
                host: 'gitlab.com',
                headers: gitlabHeaders(),
                ...webhookBody(payload)
              })
            )
          )
        )
      ).toMatchObject({ message: expect.stringContaining('missing required shallow fields') })
    })
  )

  it.effect('rejects ambiguous GitLab webhook connections before accepting provider data', () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({
            integrations: [integrationRow(), integrationRow({ id: 'integration-2', connectionKey: 'secondary' })]
          })
        })
      )

      expect(
        Cause.squash(
          yield* Effect.flip(
            Effect.sandbox(
              service.receiveWebhook({
                workspaceId: 'ws-1',
                provider: 'gitlab',
                host: 'gitlab.com',
                headers: gitlabHeaders(),
                ...webhookBody(gitlabPayload())
              })
            )
          )
        )
      ).toMatchObject({ message: expect.stringContaining('connection is ambiguous') })
    })
  )

  it.effect('normalizes GitLab approval changes without replacing the merge-request snapshot', () =>
    Effect.gen(function* () {
      const updatedChanges: Partial<typeof changeRequests.$inferInsert>[] = []

      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({ integration: integrationRow(), changes: [changeRequestRow()], updatedChanges })
        })
      )

      const base = gitlabPayload()

      const payload = {
        ...base,
        object_attributes: {
          ...base.object_attributes,
          action: 'approved',
          updated_at: '2026-08-14T12:05:00.000Z'
        }
      }

      yield* service.receiveWebhook({
        workspaceId: 'ws-1',
        provider: 'gitlab',
        host: 'gitlab.com',
        headers: gitlabHeaders(),
        ...webhookBody(payload)
      })

      expect(updatedChanges[0]?.providerMetadataJson).toMatchObject({
        reviewState: 'approved',
        reviewHeadCommitSha: '562e173be03b8ff2efb05345d12df18815438a4b'
      })
    })
  )

  it.effect('normalizes GitLab pipeline state against the merge request head', () =>
    Effect.gen(function* () {
      const updatedChanges: Partial<typeof changeRequests.$inferInsert>[] = []

      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({ integration: integrationRow(), changes: [changeRequestRow()], updatedChanges })
        })
      )

      const payload = {
        object_kind: 'pipeline',
        project: { id: 'repository-1', path_with_namespace: 'acme/kitman/platform' },
        merge_request: {
          iid: 7,
          url: 'https://gitlab.com/acme/kitman/platform/-/merge_requests/7'
        },
        object_attributes: {
          status: 'success',
          sha: '562e173be03b8ff2efb05345d12df18815438a4b',
          finished_at: '2026-08-14T12:00:00.000Z'
        }
      }

      const receipt = yield* service.receiveWebhook({
        workspaceId: 'ws-1',
        provider: 'gitlab',
        host: 'gitlab.com',
        headers: gitlabHeaders({ eventName: 'Pipeline Hook' }),
        ...webhookBody(payload)
      })

      expect(receipt).toMatchObject({ normalizedEvent: 'change_request_checks_changed', changeRequestCount: 1 })
      expect(updatedChanges[0]?.providerMetadataJson).toMatchObject({
        checkState: 'success',
        checkHeadCommitSha: '562e173be03b8ff2efb05345d12df18815438a4b',
        checkObservedAt: '2026-08-14T12:00:00.000Z'
      })
    })
  )

  it.effect('normalizes GitLab merge-request discussion state without persisting note content', () =>
    Effect.gen(function* () {
      const updatedChanges: Partial<typeof changeRequests.$inferInsert>[] = []

      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({ integration: integrationRow(), changes: [changeRequestRow()], updatedChanges })
        })
      )

      const payload = {
        object_kind: 'note',
        project: { id: 'repository-1', path_with_namespace: 'acme/kitman/platform' },
        merge_request: {
          iid: 7,
          url: 'https://gitlab.com/acme/kitman/platform/-/merge_requests/7',
          last_commit: { id: '562e173be03b8ff2efb05345d12df18815438a4b' }
        },
        object_attributes: {
          noteable_type: 'MergeRequest',
          note: 'diff --git a/private b/private',
          resolvable: true,
          resolved: true,
          updated_at: '2026-08-14T12:10:00.000Z'
        }
      }

      yield* service.receiveWebhook({
        workspaceId: 'ws-1',
        provider: 'gitlab',
        host: 'gitlab.com',
        headers: gitlabHeaders({ eventName: 'Note Hook' }),
        ...webhookBody(payload)
      })

      expect(updatedChanges[0]?.providerMetadataJson).toMatchObject({
        reviewState: 'discussion_resolved',
        reviewHeadCommitSha: '562e173be03b8ff2efb05345d12df18815438a4b'
      })
      expect(encodeUnknownJsonStringSync(updatedChanges)).not.toContain('diff --git')
    })
  )

  it.effect('turns GitLab pipeline, approval and note deliveries into Events a Loop can wait on', () =>
    Effect.gen(function* () {
      const ingresses: TriggerIngress[] = []
      const head = '562e173be03b8ff2efb05345d12df18815438a4b'
      const mergeRequest = { iid: 7, url: 'https://gitlab.com/acme/kitman/platform/-/merge_requests/7' }
      const project = { id: 'repository-1', path_with_namespace: 'acme/kitman/platform' }

      const service = yield* Effect.promise(() =>
        createService({ db: createDb({ integration: integrationRow(), changes: [changeRequestRow()] }), ingresses })
      )

      const deliver = (eventName: string, payload: JsonObject) =>
        service.receiveWebhook({
          workspaceId: 'ws-1',
          provider: 'gitlab',
          host: 'gitlab.com',
          headers: gitlabHeaders({ eventName }),
          ...webhookBody(payload)
        })

      yield* deliver('Pipeline Hook', {
        object_kind: 'pipeline',
        project,
        merge_request: mergeRequest,
        object_attributes: { status: 'failed', sha: head, finished_at: '2026-08-14T12:00:00.000Z' }
      })

      const base = gitlabPayload()

      yield* deliver('Merge Request Hook', {
        ...base,
        object_attributes: { ...base.object_attributes, action: 'approved', updated_at: '2026-08-14T12:05:00.000Z' }
      })
      yield* deliver('Note Hook', {
        object_kind: 'note',
        project,
        merge_request: { ...mergeRequest, last_commit: { id: head } },
        object_attributes: {
          noteable_type: 'MergeRequest',
          resolvable: true,
          resolved: false,
          updated_at: '2026-08-14T12:10:00.000Z'
        }
      })

      const watched = ingresses.filter(ingress => ingress.event.eventType.startsWith('change_request.'))

      expect(watched.map(ingress => [ingress.event.eventType, ingress.event.payload.data])).toEqual([
        [
          'change_request.pipeline',
          {
            changeRequestId: 'cr-1',
            head,
            status: 'failed',
            passed: false,
            source: 'forge',
            linked: true,
            taskId: 'task-1'
          }
        ],
        [
          'change_request.approval',
          {
            changeRequestId: 'cr-1',
            head,
            approved: true,
            state: 'approved',
            approvalId: expect.stringMatching(/^change_request\.approval:/)
          }
        ],
        ['change_request.mergeable', { changeRequestId: 'cr-1', head, mergeable: true, mergeState: 'checking' }],
        ['change_request.comment', { changeRequestId: 'cr-1', head, state: 'discussion_open' }]
      ])
      expect(new Set(watched.map(ingress => ingress.event.deduplication.keyDigest)).size).toBe(watched.length)
    })
  )

  it.effect('restates a GitLab approval redelivered without a delivery id as the same Event', () =>
    Effect.gen(function* () {
      const ingresses: TriggerIngress[] = []

      const service = yield* Effect.promise(() =>
        createService({ db: createDb({ integration: integrationRow(), changes: [changeRequestRow()] }), ingresses })
      )

      const base = gitlabPayload()

      const approval = webhookBody({
        ...base,
        object_attributes: { ...base.object_attributes, action: 'approved', updated_at: '2026-08-14T12:05:00.000Z' }
      })

      const deliver = service.receiveWebhook({
        workspaceId: 'ws-1',
        provider: 'gitlab',
        host: 'gitlab.com',
        headers: gitlabHeaders(),
        ...approval
      })

      yield* deliver
      yield* deliver

      const approvals = ingresses.filter(ingress => ingress.event.eventType === 'change_request.approval')

      expect(approvals).toHaveLength(2)
      expect(approvals[1]?.event.id).not.toBe(approvals[0]?.event.id)
      expect(approvals[1]?.event.deduplication).toEqual(approvals[0]?.event.deduplication)
      expect(approvals[1]?.event.payload).toEqual(approvals[0]?.event.payload)
    })
  )

  it.effect("turns a GitHub check suite and review into Events, and leaves one check run's result alone", () =>
    Effect.gen(function* () {
      const ingresses: TriggerIngress[] = []
      const head = 'abcdef1234567890abcdef1234567890abcdef12'

      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({
            integration: integrationRow({ provider: 'github', settingsJson: { host: 'github.com' } }),
            changes: [
              changeRequestRow({
                provider: 'github',
                host: 'github.com',
                owner: 'acme',
                repositoryName: 'platform',
                externalId: '42',
                url: 'https://github.com/acme/platform/pull/42',
                providerMetadataJson: { headCommitSha: head }
              })
            ]
          }),
          decryptedCredentials: { webhookSecret: 'github-webhook-secret' },
          ingresses
        })
      )

      const deliver = (eventName: string, deliveryId: string, payload: JsonObject) => {
        const body = webhookBody(payload)

        return service.receiveWebhook({
          workspaceId: 'ws-1',
          provider: 'github',
          headers: { ...githubHeaders(body), eventName, deliveryId },
          ...body
        })
      }

      const repository = { id: 'repository-1', full_name: 'acme/platform' }

      yield* deliver('check_run', 'run-1', {
        action: 'completed',
        repository,
        check_run: { conclusion: 'failure', head_sha: head, pull_requests: [{ number: 42 }] }
      })
      yield* deliver('check_suite', 'suite-1', {
        action: 'completed',
        repository,
        check_suite: { conclusion: 'success', head_sha: head, pull_requests: [{ number: 42 }] }
      })
      yield* deliver(
        'pull_request_review',
        'review-1',
        githubPayload({ action: 'submitted', review: { state: 'changes_requested' } })
      )

      expect(
        ingresses.flatMap(ingress =>
          ingress.event.eventType.startsWith('change_request.')
            ? [[ingress.event.eventType, ingress.event.payload.data]]
            : []
        )
      ).toEqual([
        [
          'change_request.pipeline',
          expect.objectContaining({ changeRequestId: 'cr-1', head, status: 'success', passed: true })
        ],
        ['change_request.approval', expect.objectContaining({ head, approved: false, state: 'changes_requested' })],
        ['change_request.mergeable', expect.objectContaining({ head })],
        ['change_request.comment', expect.objectContaining({ head, state: 'changes_requested' })]
      ])
    })
  )

  it.effect('normalizes GitHub pull request webhooks through the shared metadata shape', () =>
    Effect.gen(function* () {
      const updatedChanges: Partial<typeof changeRequests.$inferInsert>[] = []

      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({
            integration: integrationRow({ provider: 'github', settingsJson: { host: 'github.com' } }),
            changes: [
              changeRequestRow({
                provider: 'github',
                host: 'github.com',
                owner: 'acme',
                externalId: '42',
                url: 'https://github.com/acme/platform/pull/42'
              })
            ],
            updatedChanges
          }),
          decryptedCredentials: { webhookSecret: 'github-webhook-secret' }
        })
      )

      const payload = githubPayload()
      const body = webhookBody(payload)

      const receipt = yield* service.receiveWebhook({
        workspaceId: 'ws-1',
        provider: 'github',
        headers: { ...githubHeaders(body), deliveryId: 'delivery-2' },
        ...body
      })

      expect(receipt).toMatchObject({
        provider: 'github',
        eventName: 'pull_request',
        normalizedEvent: 'change_request_updated',
        changeRequestCount: 1
      })
      expect(updatedChanges[0]).toMatchObject({
        title: 'Refresh provider metadata',
        sourceBranch: 'feature/provider-metadata',
        targetBranch: 'master',
        status: 'open',
        draft: false,
        providerMetadataJson: {
          headCommitSha: 'abcdef1234567890abcdef1234567890abcdef12',
          baseCommitSha: '1111111234567890abcdef1234567890abcdef12',
          labels: ['review'],
          mergeable: true,
          mergeState: 'clean'
        }
      })
    })
  )

  it.effect('attaches a known GitHub pull request to exactly one TaskLink owner', () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({
            integration: integrationRow({ provider: 'github', settingsJson: { host: 'github.com' } }),
            changes: [],
            repoBindings: [repoBindingRow()],
            taskLinks: [taskLinkRow()]
          }),
          decryptedCredentials: { webhookSecret: 'github-webhook-secret' }
        })
      )

      const body = webhookBody(githubPayload({ action: 'opened' }))

      const receipt = yield* service.receiveWebhook({
        workspaceId: 'ws-1',
        provider: 'github',
        headers: { ...githubHeaders(body), deliveryId: 'delivery-auto-attach' },
        ...body
      })

      expect(receipt).toMatchObject({
        normalizedEvent: 'change_request_opened',
        changeRequestCount: 1,
        admittedLoopDispatchCount: 1
      })
    })
  )

  it.effect('attaches a GitHub pull request to the Task its branch names, in a repository no Team owns', () =>
    Effect.gen(function* () {
      const insertedObservations: object[] = []

      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({
            integration: integrationRow({ provider: 'github', settingsJson: { host: 'github.com' } }),
            changes: [],
            repoBindings: [repoBindingRow({ teamId: null })],
            tasks: [taskRow({ id: 'task-2', taskKey: 'KIT-2' })],
            insertedObservations
          }),
          taskKeys: { 'KIT-2': 'task-2' },
          decryptedCredentials: { webhookSecret: 'github-webhook-secret' }
        })
      )

      const base = githubPayload()

      const body = webhookBody({
        ...base,
        action: 'opened',
        pull_request: { ...base.pull_request, head: { ...base.pull_request.head, ref: 'kitman/KIT-2/run-1' } }
      })

      const receipt = yield* service.receiveWebhook({
        workspaceId: 'ws-1',
        provider: 'github',
        headers: githubHeaders(body),
        ...body
      })

      expect(receipt).toMatchObject({ changeRequestCount: 1 })
      expect(insertedObservations[0]).toMatchObject({ teamId: 'team-1' })
    })
  )

  it.effect('records GitHub review and check summaries without replacing the pull request snapshot', () =>
    Effect.gen(function* () {
      const updatedChanges: Partial<typeof changeRequests.$inferInsert>[] = []

      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({
            integration: integrationRow({ provider: 'github', settingsJson: { host: 'github.com' } }),
            changes: [
              changeRequestRow({
                provider: 'github',
                host: 'github.com',
                owner: 'acme',
                repositoryName: 'platform',
                externalId: '42',
                url: 'https://github.com/acme/platform/pull/42',
                providerMetadataJson: { headCommitSha: 'abcdef1234567890abcdef1234567890abcdef12' }
              })
            ],
            updatedChanges
          }),
          decryptedCredentials: { webhookSecret: 'github-webhook-secret' }
        })
      )

      const reviewBody = webhookBody(githubPayload({ action: 'submitted', review: { state: 'approved' } }))
      yield* service.receiveWebhook({
        workspaceId: 'ws-1',
        provider: 'github',
        headers: { ...githubHeaders(reviewBody), eventName: 'pull_request_review', deliveryId: 'review-1' },
        ...reviewBody
      })

      const checkBody = webhookBody({
        action: 'completed',
        repository: { id: 'repository-1', full_name: 'acme/platform' },
        check_run: {
          conclusion: 'success',
          head_sha: 'abcdef1234567890abcdef1234567890abcdef12',
          pull_requests: [{ number: 42 }]
        }
      })

      const receipt = yield* service.receiveWebhook({
        workspaceId: 'ws-1',
        provider: 'github',
        headers: { ...githubHeaders(checkBody), eventName: 'check_run', deliveryId: 'check-1' },
        ...checkBody
      })

      expect(updatedChanges[0]?.providerMetadataJson).toMatchObject({
        reviewState: 'approved',
        reviewHeadCommitSha: 'abcdef1234567890abcdef1234567890abcdef12'
      })
      expect(updatedChanges[1]).toMatchObject({
        title: 'Refresh provider metadata',
        sourceBranch: 'feature/provider-metadata',
        targetBranch: 'master',
        providerMetadataJson: {
          headCommitSha: 'abcdef1234567890abcdef1234567890abcdef12',
          reviewState: 'approved',
          reviewHeadCommitSha: 'abcdef1234567890abcdef1234567890abcdef12',
          checkHeadCommitSha: 'abcdef1234567890abcdef1234567890abcdef12',
          checkState: 'success'
        }
      })
      expect(receipt.normalizedEvent).toBe('change_request_checks_changed')
    })
  )

  it.effect('records a GitHub approval against the commit reviewed, not the head the pull request has moved to', () =>
    Effect.gen(function* () {
      const updatedChanges: Partial<typeof changeRequests.$inferInsert>[] = []
      const reviewed = '1111111111111111111111111111111111111111'

      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({
            integration: integrationRow({ provider: 'github', settingsJson: { host: 'github.com' } }),
            changes: [
              changeRequestRow({
                provider: 'github',
                host: 'github.com',
                owner: 'acme',
                repositoryName: 'platform',
                externalId: '42',
                url: 'https://github.com/acme/platform/pull/42',
                providerMetadataJson: { headCommitSha: 'abcdef1234567890abcdef1234567890abcdef12' }
              })
            ],
            updatedChanges
          }),
          decryptedCredentials: { webhookSecret: 'github-webhook-secret' }
        })
      )

      const reviewBody = webhookBody(
        githubPayload({ action: 'submitted', review: { state: 'approved', commit_id: reviewed } })
      )

      yield* service.receiveWebhook({
        workspaceId: 'ws-1',
        provider: 'github',
        headers: { ...githubHeaders(reviewBody), eventName: 'pull_request_review', deliveryId: 'review-2' },
        ...reviewBody
      })

      expect(updatedChanges[0]?.providerMetadataJson).toMatchObject({
        reviewState: 'approved',
        reviewHeadCommitSha: reviewed
      })
    })
  )

  describe("a person's review on the forge", () => {
    const head = 'abcdef1234567890abcdef1234567890abcdef12'
    const reviewed = '1111111111111111111111111111111111111111'

    const githubReviews = (
      reviews: readonly ProviderWebhookOverrides[],
      options: { readonly settingsJson?: JsonObject; readonly deliveryId?: string } = {}
    ) =>
      Effect.gen(function* () {
        const insertedReviews = new Map<string, typeof changeRequestReviews.$inferInsert>()
        const events: LiveEvent[] = []

        const service = yield* Effect.promise(() =>
          createService({
            db: createDb({
              integration: integrationRow({
                provider: 'github',
                settingsJson: { host: 'github.com', ...options.settingsJson }
              }),
              changes: [
                changeRequestRow({
                  provider: 'github',
                  host: 'github.com',
                  owner: 'acme',
                  repositoryName: 'platform',
                  externalId: '42',
                  url: 'https://github.com/acme/platform/pull/42',
                  providerMetadataJson: { headCommitSha: head }
                })
              ],
              insertedReviews
            }),
            events,
            decryptedCredentials: { webhookSecret: 'github-webhook-secret' }
          })
        )

        for (const [index, review] of reviews.entries()) {
          const body = webhookBody(githubPayload({ action: 'submitted', review }))

          for (const deliveryId of [`${options.deliveryId ?? 'review'}-${index}`, `review-redelivered-${index}`])
            yield* service.receiveWebhook({
              workspaceId: 'ws-1',
              provider: 'github',
              headers: { ...githubHeaders(body), eventName: 'pull_request_review', deliveryId },
              ...body
            })
        }

        return { reviews: [...insertedReviews.values()], events }
      })

    const githubReview = (
      review: ProviderWebhookOverrides,
      options: { readonly settingsJson?: JsonObject; readonly deliveryId?: string } = {}
    ) => Effect.map(githubReviews([review], options), recorded => recorded.reviews)

    it.effect('records a GitHub approval by a person as a review of the commit reviewed, once', () =>
      Effect.gen(function* () {
        const reviews = yield* githubReview({
          id: 9001,
          state: 'approved',
          commit_id: reviewed,
          submitted_at: '2026-06-07T11:00:00Z',
          user: { id: 77, login: 'grace', type: 'User' }
        })

        expect(reviews).toEqual([
          expect.objectContaining({
            workspaceId: 'ws-1',
            teamId: 'team-1',
            changeRequestId: 'cr-1',
            reviewerActorType: null,
            reviewerActorId: null,
            outcome: 'approved',
            headCommitSha: reviewed,
            createdAt: toDate('2026-06-07T11:00:00.000Z'),
            providerActionRefsJson: [
              expect.objectContaining({
                kind: 'provider_approval',
                provider: 'github',
                host: 'github.com',
                externalId: '9001'
              })
            ]
          })
        ])
      })
    )

    it.effect('records a GitHub request for changes by a person', () =>
      Effect.gen(function* () {
        const reviews = yield* githubReview({
          id: 9002,
          state: 'changes_requested',
          commit_id: head,
          user: { id: 77, login: 'grace', type: 'User' }
        })

        expect(reviews).toEqual([
          expect.objectContaining({
            outcome: 'changes_requested',
            headCommitSha: head,
            providerActionRefsJson: [expect.objectContaining({ kind: 'provider_change_request' })]
          })
        ])
      })
    )

    it.effect("records no review by a bot, by Kitman's own forge account, or one that decides nothing", () =>
      Effect.gen(function* () {
        const byBot = yield* githubReview({
          id: 9003,
          state: 'approved',
          user: { id: 78, login: 'kitman[bot]', type: 'Bot' }
        })

        const byKitman = yield* githubReview(
          { id: 9004, state: 'approved', user: { id: 79, login: 'kitman-reviewer', type: 'User' } },
          { settingsJson: { externalAccountId: '79' } }
        )

        const commented = yield* githubReview({
          id: 9005,
          state: 'commented',
          user: { id: 77, login: 'grace', type: 'User' }
        })

        const nobody = yield* githubReview({ id: 9006, state: 'approved' })

        expect({ byBot, byKitman, commented, nobody }).toEqual({ byBot: [], byKitman: [], commented: [], nobody: [] })
      })
    )

    it.effect('records a GitLab approval by a person against the head it approved, and removes it on unapproval', () =>
      Effect.gen(function* () {
        const insertedReviews = new Map<string, typeof changeRequestReviews.$inferInsert>()

        const service = yield* Effect.promise(() =>
          createService({
            db: createDb({ integration: integrationRow(), changes: [changeRequestRow()], insertedReviews })
          })
        )

        const base = gitlabPayload()

        const deliver = (action: string, updatedAt: string) =>
          service.receiveWebhook({
            workspaceId: 'ws-1',
            provider: 'gitlab',
            host: 'gitlab.com',
            headers: gitlabHeaders(),
            ...webhookBody({
              ...base,
              user: { id: 12, username: 'grace' },
              object_attributes: { ...base.object_attributes, action, updated_at: updatedAt }
            })
          })

        yield* deliver('approved', '2026-08-14T12:05:00.000Z')

        expect([...insertedReviews.values()]).toEqual([
          expect.objectContaining({
            reviewerActorType: null,
            outcome: 'approved',
            headCommitSha: '562e173be03b8ff2efb05345d12df18815438a4b',
            providerActionRefsJson: [
              expect.objectContaining({
                kind: 'provider_approval',
                provider: 'gitlab',
                host: 'gitlab.com',
                externalId: 'user:12'
              })
            ]
          })
        ])

        yield* deliver('unapproved', '2026-08-14T12:06:00.000Z')

        expect([...insertedReviews.values()]).toEqual([])
      })
    )

    it.effect('removes a GitHub review its reviewer had dismissed, and keeps their other reviews', () =>
      Effect.gen(function* () {
        const grace = { id: 77, login: 'grace', type: 'User' }

        const { reviews } = yield* githubReviews([
          { id: 9101, state: 'approved', commit_id: reviewed, user: grace },
          { id: 9102, state: 'changes_requested', commit_id: head, user: grace },
          { id: 9101, state: 'dismissed', commit_id: reviewed, user: grace }
        ])

        expect(reviews).toEqual([
          expect.objectContaining({
            outcome: 'changes_requested',
            providerActionRefsJson: [expect.objectContaining({ externalId: '9102' })]
          })
        ])
      })
    )

    it.effect("records the owner's review on a GitHub App installed on their personal account", () =>
      Effect.gen(function* () {
        const reviews = yield* githubReview(
          { id: 9201, state: 'approved', commit_id: head, user: { id: 79, login: 'owner', type: 'User' } },
          { settingsJson: { authKind: 'github_app', externalAccountId: '79' } }
        )

        expect(reviews).toEqual([expect.objectContaining({ outcome: 'approved', headCommitSha: head })])
      })
    )

    it.effect('tells live readers once when a review is recorded or withdrawn', () =>
      Effect.gen(function* () {
        const grace = { id: 77, login: 'grace', type: 'User' }

        const { events } = yield* githubReviews([
          { id: 9301, state: 'approved', commit_id: head, user: grace },
          { id: 9301, state: 'dismissed', commit_id: head, user: grace }
        ])

        expect(events.filter(event => event.type === LiveEventTypes.ChangeRequestReviewRecorded)).toEqual([
          expect.objectContaining({ subject: 'cr-1', workspaceid: 'ws-1', data: { changeRequestId: 'cr-1' } }),
          expect.objectContaining({ subject: 'cr-1', workspaceid: 'ws-1', data: { changeRequestId: 'cr-1' } })
        ])
      })
    )
  })

  it.effect('attaches no unrelated GitHub pull request, and links every Task its TaskLinks name, however many', () =>
    Effect.gen(function* () {
      const linked: (typeof changeRequestTasks.$inferSelect)[] = []

      const run = (
        links: readonly (typeof taskLinks.$inferSelect)[],
        linkedTasks?: readonly (typeof tasks.$inferSelect)[]
      ) =>
        Effect.gen(function* () {
          const service = yield* Effect.promise(() =>
            createService({
              db: createDb({
                integration: integrationRow({ provider: 'github', settingsJson: { host: 'github.com' } }),
                changes: [],
                repoBindings: [
                  repoBindingRow(),
                  repoBindingRow({ id: 'repo-2', teamId: 'team-2' }),
                  repoBindingRow({ id: 'repo-3', teamId: 'team-3' })
                ],
                taskLinks: links,
                links: linked,
                ...(linkedTasks === undefined ? undefined : { tasks: linkedTasks })
              }),
              decryptedCredentials: { webhookSecret: 'github-webhook-secret' }
            })
          )

          const body = webhookBody(githubPayload({ action: 'opened' }))

          return yield* service.receiveWebhook({
            workspaceId: 'ws-1',
            provider: 'github',
            headers: githubHeaders(body),
            ...body
          })
        })

      expect(yield* run([])).toMatchObject({
        changeRequestCount: 0,
        admittedLoopDispatchCount: 0
      })
      expect(
        yield* run(
          [
            taskLinkRow(),
            taskLinkRow({ id: 'link-2', taskId: 'task-2' }),
            taskLinkRow({ id: 'link-3', taskId: 'task-3' })
          ],
          [taskRow(), taskRow({ id: 'task-2', teamId: 'team-2' }), taskRow({ id: 'task-3', teamId: 'team-3' })]
        )
      ).toMatchObject({ changeRequestCount: 1 })
      expect(linked.map(link => link.taskId)).toEqual(['task-1', 'task-2', 'task-3'])
    })
  )

  it.effect.each(['feature/KIT-2', 'kit-2-ship-it', 'kit-2-take-step-2'])(
    "links both the TaskLink's Task and the Task branch %s names",
    ref =>
      Effect.gen(function* () {
        const linked: (typeof changeRequestTasks.$inferSelect)[] = []

        const service = yield* Effect.promise(() =>
          createService({
            db: createDb({
              integration: integrationRow({ provider: 'github', settingsJson: { host: 'github.com' } }),
              changes: [],
              repoBindings: [repoBindingRow()],
              taskLinks: [taskLinkRow({ taskId: 'task-1' })],
              tasks: [taskRow(), taskRow({ id: 'task-2', taskKey: 'KIT-2' })],
              links: linked
            }),
            taskKeys: { 'KIT-2': 'task-2' },
            decryptedCredentials: { webhookSecret: 'github-webhook-secret' }
          })
        )

        const base = githubPayload()

        const body = webhookBody({
          ...base,
          action: 'opened',
          pull_request: { ...base.pull_request, head: { ...base.pull_request.head, ref } }
        })

        const receipt = yield* service.receiveWebhook({
          workspaceId: 'ws-1',
          provider: 'github',
          headers: githubHeaders(body),
          ...body
        })

        expect(receipt).toMatchObject({ changeRequestCount: 1 })
        expect(linked.map(link => link.taskId)).toEqual(['task-1', 'task-2'])
      })
  )

  it.effect.each([
    { branch: 'feature/KIT-1', owner: 'its current key' },
    { branch: 'feature/ENG-142', owner: 'a key it had before' }
  ])('links the Task once when its TaskLink and branch both name it, by $owner', ({ branch }) =>
    Effect.gen(function* () {
      const linked: (typeof changeRequestTasks.$inferSelect)[] = []

      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({
            integration: integrationRow({ provider: 'github', settingsJson: { host: 'github.com' } }),
            changes: [],
            repoBindings: [repoBindingRow()],
            taskLinks: [taskLinkRow({ taskId: 'task-1' })],
            tasks: [taskRow()],
            links: linked
          }),
          taskKeys: { 'KIT-1': 'task-1', 'ENG-142': 'task-1' },
          decryptedCredentials: { webhookSecret: 'github-webhook-secret' }
        })
      )

      const base = githubPayload()

      const body = webhookBody({
        ...base,
        action: 'opened',
        pull_request: { ...base.pull_request, head: { ...base.pull_request.head, ref: branch } }
      })

      const receipt = yield* service.receiveWebhook({
        workspaceId: 'ws-1',
        provider: 'github',
        headers: { ...githubHeaders(body), deliveryId: `delivery-${branch}` },
        ...body
      })

      expect(receipt).toMatchObject({ changeRequestCount: 1 })
      expect(linked.map(link => link.taskId)).toEqual(['task-1'])
    })
  )

  it.effect('links the Task a branch names by a key it had before, beside the TaskLink’s', () =>
    Effect.gen(function* () {
      const linked: (typeof changeRequestTasks.$inferSelect)[] = []

      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({
            integration: integrationRow({ provider: 'github', settingsJson: { host: 'github.com' } }),
            changes: [],
            repoBindings: [repoBindingRow()],
            taskLinks: [taskLinkRow({ taskId: 'task-1' })],
            tasks: [taskRow(), taskRow({ id: 'task-2', taskKey: 'PLT-2' })],
            links: linked
          }),
          taskKeys: { 'PLT-2': 'task-2', 'ENG-7': 'task-2' },
          decryptedCredentials: { webhookSecret: 'github-webhook-secret' }
        })
      )

      const base = githubPayload()

      const body = webhookBody({
        ...base,
        action: 'opened',
        pull_request: { ...base.pull_request, head: { ...base.pull_request.head, ref: 'feature/ENG-7' } }
      })

      yield* service.receiveWebhook({ workspaceId: 'ws-1', provider: 'github', headers: githubHeaders(body), ...body })

      expect(linked.map(link => link.taskId)).toEqual(['task-1', 'task-2'])
    })
  )

  describe('a Task key in a merge request title', () => {
    const gitlabBinding = repoBindingRow({
      provider: 'gitlab',
      host: 'gitlab.com',
      owner: 'acme/kitman',
      name: 'platform',
      repositoryUrl: 'https://gitlab.com/acme/kitman/platform.git'
    })

    const titled = (title: string) =>
      gitlabPayload({
        object_attributes: { ...gitlabPayload().object_attributes, title, source_branch: 'name/fix-retries' }
      })

    it.effect('records the ChangeRequest linked to the Task the title names, on a branch naming none', () =>
      Effect.gen(function* () {
        const links: (typeof changeRequestTasks.$inferSelect)[] = []

        const service = yield* Effect.promise(() =>
          createService({
            db: createDb({
              integration: integrationRow(),
              changes: [],
              repoBindings: [gitlabBinding],
              tasks: [taskRow({ id: 'task-45', taskKey: 'KIT-45' })],
              links
            }),
            taskKeys: { 'KIT-45': 'task-45' }
          })
        )

        const receipt = yield* service.receiveWebhook({
          workspaceId: 'ws-1',
          provider: 'gitlab',
          headers: gitlabHeaders(),
          ...webhookBody(titled('KIT-45: Fix retries'))
        })

        expect(receipt).toMatchObject({ changeRequestCount: 1 })
        expect(links).toEqual([expect.objectContaining({ taskId: 'task-45', unlinkedAt: null })])
      })
    )

    it.effect('links nothing for a key that names no Task, and still records the delivery', () =>
      Effect.gen(function* () {
        const links: (typeof changeRequestTasks.$inferSelect)[] = []

        const service = yield* Effect.promise(() =>
          createService({
            db: createDb({
              integration: integrationRow(),
              changes: [changeRequestRow()],
              repoBindings: [gitlabBinding],
              links
            }),
            taskKeys: { 'KIT-45': 'task-45' }
          })
        )

        const receipt = yield* service.receiveWebhook({
          workspaceId: 'ws-1',
          provider: 'gitlab',
          headers: gitlabHeaders(),
          ...webhookBody(titled('NOPE-9: Fix retries'))
        })

        expect(receipt).toMatchObject({ changeRequestCount: 1 })
        expect(links).toEqual([])
      })
    )

    it.effect('does not link again a Task a person unlinked', () =>
      Effect.gen(function* () {
        const links = [linkRow({ taskId: 'task-45', unlinkedAt: now })]

        const service = yield* Effect.promise(() =>
          createService({
            db: createDb({
              integration: integrationRow(),
              changes: [changeRequestRow()],
              repoBindings: [gitlabBinding],
              tasks: [taskRow({ id: 'task-45', taskKey: 'KIT-45' })],
              links
            }),
            taskKeys: { 'KIT-45': 'task-45' }
          })
        )

        const receipt = yield* service.receiveWebhook({
          workspaceId: 'ws-1',
          provider: 'gitlab',
          headers: gitlabHeaders(),
          ...webhookBody(titled('KIT-45: Fix retries'))
        })

        expect(receipt).toMatchObject({ changeRequestCount: 1 })
        expect(links).toEqual([expect.objectContaining({ taskId: 'task-45', unlinkedAt: now })])
      })
    )
  })

  it.effect('ignores out-of-order GitHub snapshots instead of regressing state or duplicating activity', () =>
    Effect.gen(function* () {
      const updatedChanges: Partial<typeof changeRequests.$inferInsert>[] = []
      const insertedObservations: object[] = []

      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({
            integration: integrationRow({ provider: 'github', settingsJson: { host: 'github.com' } }),
            changes: [
              changeRequestRow({
                provider: 'github',
                host: 'github.com',
                owner: 'acme',
                repositoryName: 'platform',
                externalId: '42',
                url: 'https://github.com/acme/platform/pull/42',
                status: 'merged',
                providerMetadataJson: { snapshotObservedAt: '2026-06-08T12:00:00.000Z' }
              })
            ],
            updatedChanges,
            insertedObservations
          }),
          decryptedCredentials: { webhookSecret: 'github-webhook-secret' }
        })
      )

      const base = githubPayload()

      const body = webhookBody({
        ...base,
        action: 'reopened',
        pull_request: { ...base.pull_request, updated_at: '2026-06-07T12:00:00.000Z' }
      })

      const receipt = yield* service.receiveWebhook({
        workspaceId: 'ws-1',
        provider: 'github',
        headers: { ...githubHeaders(body), deliveryId: 'stale-delivery' },
        ...body
      })

      expect(updatedChanges).toEqual([])
      expect(insertedObservations).toHaveLength(1)
      expect(insertedObservations[0]).toMatchObject({
        changeRequestId: 'cr-1',
        status: 'open',
        safeEvidenceJson: { late: true }
      })
      expect(receipt).toMatchObject({ changeRequestCount: 1, admittedLoopDispatchCount: 0 })
    })
  )

  it.effect('records late GitLab snapshots without regressing terminal state or dispatching activity', () =>
    Effect.gen(function* () {
      const updatedChanges: Partial<typeof changeRequests.$inferInsert>[] = []
      const insertedObservations: object[] = []

      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({
            integration: integrationRow(),
            changes: [
              changeRequestRow({
                status: 'merged',
                providerMetadataJson: { snapshotObservedAt: '2026-08-14T13:00:00.000Z' }
              })
            ],
            updatedChanges,
            insertedObservations
          })
        })
      )

      const base = gitlabPayload()

      const payload = {
        ...base,
        object_attributes: {
          ...base.object_attributes,
          action: 'reopen',
          state: 'opened',
          updated_at: '2026-08-14T12:00:00.000Z'
        }
      }

      const receipt = yield* service.receiveWebhook({
        workspaceId: 'ws-1',
        provider: 'gitlab',
        host: 'gitlab.com',
        headers: gitlabHeaders({ deliveryId: 'late-gitlab-delivery' }),
        ...webhookBody(payload)
      })

      expect(updatedChanges).toEqual([])
      expect(insertedObservations[0]).toMatchObject({
        changeRequestId: 'cr-1',
        status: 'open',
        safeEvidenceJson: { late: true }
      })
      expect(receipt).toMatchObject({ changeRequestCount: 1, admittedLoopDispatchCount: 0 })
    })
  )

  it.effect('keeps a ChangeRequest watched, but never links again or moves a Task a person unlinked', () =>
    Effect.gen(function* () {
      const milestones: unknown[] = []
      const linked = [linkRow({ unlinkedAt: now })]
      const ingresses: TriggerIngress[] = []

      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({
            integration: integrationRow({ provider: 'github', settingsJson: { host: 'github.com' } }),
            changes: [
              changeRequestRow({
                provider: 'github',
                host: 'github.com',
                owner: 'acme',
                repositoryName: 'platform',
                externalId: '42',
                url: 'https://github.com/acme/platform/pull/42'
              })
            ],
            repoBindings: [repoBindingRow()],
            taskLinks: [taskLinkRow({ taskId: 'task-1' })],
            links: linked
          }),
          ingresses,
          progress: TaskProgress.of({
            applyMilestone: input => Effect.sync(() => (milestones.push(input), true))
          }),
          decryptedCredentials: { webhookSecret: 'github-webhook-secret' }
        })
      )

      const base = githubPayload()

      const body = webhookBody({
        ...base,
        action: 'closed',
        pull_request: { ...base.pull_request, state: 'closed', merged: true }
      })

      const receipt = yield* service.receiveWebhook({
        workspaceId: 'ws-1',
        provider: 'github',
        headers: { ...githubHeaders(body), deliveryId: 'after-unlink' },
        ...body
      })

      expect(receipt).toMatchObject({ changeRequestCount: 1 })
      expect(ingresses.length).toBeGreaterThan(0)
      expect(linked).toEqual([expect.objectContaining({ taskId: 'task-1', unlinkedAt: now })])
      expect(milestones).toEqual([])
    })
  )

  it.effect('queries ChangeRequests by provider identity instead of scanning a workspace', () =>
    Effect.gen(function* () {
      const updatedChanges: Partial<typeof changeRequests.$inferInsert>[] = []

      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({
            integration: integrationRow(),
            changes: [changeRequestRow()],
            updatedChanges,
            requireTargetedChangeRequestLookup: true
          })
        })
      )

      const payload = gitlabPayload()

      const receipt = yield* service.receiveWebhook({
        workspaceId: 'ws-1',
        provider: 'gitlab',
        host: 'gitlab.com',
        headers: gitlabHeaders(),
        ...webhookBody(payload)
      })

      expect(receipt.changeRequestCount).toBe(1)
      expect(updatedChanges).toHaveLength(1)
    })
  )

  it.effect('verifies configured GitHub webhook signatures without storing secrets or raw payloads', () =>
    Effect.gen(function* () {
      const body = webhookBody(githubPayload())
      const goodSignature = `sha256=${hmacSha256('webhook-secret', body.bodyBytes, 'hex')}`
      const events: LiveEvent[] = []

      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({
            integration: integrationRow({
              provider: 'github',
              settingsJson: { host: 'github.com' },
              encryptedCredentialsJson: encryptedPayload
            }),
            changes: [
              changeRequestRow({
                provider: 'github',
                host: 'github.com',
                owner: 'acme',
                externalId: '42',
                url: 'https://github.com/acme/platform/pull/42'
              })
            ]
          }),
          events,
          decryptedCredentials: { webhookSecret: 'webhook-secret' }
        })
      )

      expect(
        Cause.squash(
          yield* Effect.flip(
            Effect.sandbox(
              service.receiveWebhook({
                workspaceId: 'ws-1',
                provider: 'github',
                headers: { eventName: 'pull_request', signatureSha256: 'sha256=bad' },
                ...body
              })
            )
          )
        )
      ).toMatchObject({ message: expect.stringContaining('signature') })
      expect(events).toEqual([])

      const receipt = yield* service.receiveWebhook({
        workspaceId: 'ws-1',
        provider: 'github',
        headers: { eventName: 'pull_request', signatureSha256: goodSignature },
        ...body
      })

      expect(receipt.changeRequestCount).toBe(1)
      expect(encodeJsonStringSync(receipt)).not.toContain('webhook-secret')
      expect(encodeJsonStringSync(receipt)).not.toContain(body.bodyText)
    })
  )

  it.effect('rejects provider webhooks when integration credentials are not configured', () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({
            integration: integrationRow({ encryptedCredentialsJson: null }),
            changes: [changeRequestRow()]
          })
        })
      )

      const payload = gitlabPayload()

      expect(
        Cause.squash(
          yield* Effect.flip(
            Effect.sandbox(
              service.receiveWebhook({
                workspaceId: 'ws-1',
                provider: 'gitlab',
                headers: gitlabHeaders(),
                ...webhookBody(payload)
              })
            )
          )
        )
      ).toMatchObject({ message: expect.stringContaining('credentials') })
    })
  )

  it.effect('rejects unsafe provider metadata extracted from hostile webhook payloads', () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({ integration: integrationRow(), changes: [changeRequestRow()] })
        })
      )

      const payload = gitlabPayload({ labels: [{ title: 'diff --git a/file b/file' }] })
      expect(
        Cause.squash(
          yield* Effect.flip(
            Effect.sandbox(
              service.receiveWebhook({
                workspaceId: 'ws-1',
                provider: 'gitlab',
                headers: gitlabHeaders(),
                ...webhookBody(payload)
              })
            )
          )
        )
      ).toMatchObject({ message: expect.stringContaining('provider metadata') })
    })
  )

  it.effect('rejects provider URLs that do not match the provider change request path', () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({ integration: integrationRow(), changes: [changeRequestRow()] })
        })
      )

      const payload = gitlabPayload({
        object_attributes: {
          ...gitlabPayload().object_attributes,
          url: 'https://gitlab.com/acme/kitman/platform/-/merge_requests/999'
        }
      })

      expect(
        Cause.squash(
          yield* Effect.flip(
            Effect.sandbox(
              service.receiveWebhook({
                workspaceId: 'ws-1',
                provider: 'gitlab',
                headers: gitlabHeaders(),
                ...webhookBody(payload)
              })
            )
          )
        )
      ).toMatchObject({ message: expect.stringContaining('URL path') })
    })
  )

  it.effect('rejects provider URLs with query or fragment content before storage', () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({ integration: integrationRow(), changes: [changeRequestRow()] })
        })
      )

      const payload = gitlabPayload({
        object_attributes: {
          ...gitlabPayload().object_attributes,
          url: 'https://gitlab.com/acme/kitman/platform/-/merge_requests/7?token=abc123'
        }
      })

      expect(
        Cause.squash(
          yield* Effect.flip(
            Effect.sandbox(
              service.receiveWebhook({
                workspaceId: 'ws-1',
                provider: 'gitlab',
                headers: gitlabHeaders(),
                ...webhookBody(payload)
              })
            )
          )
        )
      ).toMatchObject({ message: expect.stringContaining('query') })
    })
  )

  it.effect('rejects provider URLs with an unconfigured port', () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({ integration: integrationRow(), changes: [changeRequestRow()] })
        })
      )

      const payload = gitlabPayload({
        object_attributes: {
          ...gitlabPayload().object_attributes,
          url: 'https://gitlab.com:444/acme/kitman/platform/-/merge_requests/7'
        }
      })

      expect(
        Cause.squash(
          yield* Effect.flip(
            Effect.sandbox(
              service.receiveWebhook({
                workspaceId: 'ws-1',
                provider: 'gitlab',
                headers: gitlabHeaders(),
                ...webhookBody(payload)
              })
            )
          )
        )
      ).toMatchObject({ message: expect.stringContaining('host') })
    })
  )

  it.effect('rejects unsafe provider-derived stored strings before updating a ChangeRequest', () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({ integration: integrationRow(), changes: [changeRequestRow()] })
        })
      )

      const payload = gitlabPayload({
        object_attributes: { ...gitlabPayload().object_attributes, title: 'Diff --Git a/file b/file' }
      })

      expect(
        Cause.squash(
          yield* Effect.flip(
            Effect.sandbox(
              service.receiveWebhook({
                workspaceId: 'ws-1',
                provider: 'gitlab',
                headers: gitlabHeaders(),
                ...webhookBody(payload)
              })
            )
          )
        )
      ).toMatchObject({ message: expect.stringContaining('title') })
    })
  )

  it.effect('accepts ordinary titles and branches that use words found in code', () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({ integration: integrationRow(), changes: [changeRequestRow()] })
        })
      )

      const payload = gitlabPayload({
        object_attributes: {
          ...gitlabPayload().object_attributes,
          title: 'Import tasks from GitLab where the API token or secret expires, then let class select',
          source_branch: 'fix/task-sync'
        }
      })

      const receipt = yield* service.receiveWebhook({
        workspaceId: 'ws-1',
        provider: 'gitlab',
        headers: gitlabHeaders(),
        ...webhookBody(payload)
      })

      expect(receipt).toMatchObject({ changeRequestCount: 1 })
    })
  )

  it.effect('skips ChangeRequest update and workflow trigger for a repeated provider delivery ID', () =>
    Effect.gen(function* () {
      const updatedChanges: Partial<typeof changeRequests.$inferInsert>[] = []
      const ingresses: TriggerIngress[] = []

      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({
            integration: integrationRow(),
            changes: [changeRequestRow()],
            liveEvents: [{ id: 'provider-webhook:gitlab:cr-1:delivery-1' }],
            updatedChanges
          }),
          ingresses
        })
      )

      const payload = gitlabPayload()

      const receipt = yield* service.receiveWebhook({
        workspaceId: 'ws-1',
        provider: 'gitlab',
        host: 'gitlab.com',
        headers: gitlabHeaders({ deliveryId: 'delivery-1' }),
        ...webhookBody(payload)
      })

      expect(receipt).toMatchObject({ changeRequestCount: 1, admittedLoopDispatchCount: 0 })
      expect(updatedChanges).toEqual([])
      expect(ingresses).toEqual([])
    })
  )
})

describe('forged webhook deliveries', () => {
  const signingKey = Buffer.from('standard-webhooks-signing-key').toString('base64')

  const standardSignature = (key: string, body: ReturnType<typeof webhookBody>, timestamp: string) =>
    `v1,${hmacSha256(Buffer.from(key, 'base64'), [`msg-1.${timestamp}.`, body.bodyBytes], 'base64')}`

  const deliver = (
    provider: 'github' | 'gitlab',
    credentials: JsonObject,
    headers: ChangeRequestProviderWebhookInput['headers']
  ) =>
    Effect.gen(function* () {
      const events: LiveEvent[] = []
      const ingresses: TriggerIngress[] = []
      const updatedChanges: Partial<typeof changeRequests.$inferInsert>[] = []
      const readTables: unknown[] = []

      const change =
        provider === 'github'
          ? changeRequestRow({
              provider: 'github',
              host: 'github.com',
              owner: 'acme',
              externalId: '42',
              url: 'https://github.com/acme/platform/pull/42'
            })
          : changeRequestRow()

      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({
            integration: integrationRow({ provider, settingsJson: { host: `${provider}.com` } }),
            changes: [change],
            updatedChanges,
            readTables
          }),
          events,
          ingresses,
          decryptedCredentials: credentials
        })
      )

      const body = webhookBody(provider === 'github' ? githubPayload() : gitlabPayload())

      const outcome = yield* Effect.exit(service.receiveWebhook({ workspaceId: 'ws-1', provider, headers, ...body }))

      return { outcome, events, ingresses, updatedChanges, readTables }
    })

  const refused = (delivered: Effect.Success<ReturnType<typeof deliver>>) => {
    expect(Exit.isFailure(delivered.outcome)).toBe(true)
    expect(delivered.events).toEqual([])
    expect(delivered.ingresses).toEqual([])
    expect(delivered.updatedChanges).toEqual([])
    expect(delivered.readTables).not.toContain(changeRequests)
    expect(delivered.readTables).not.toContain(repoBindings)
  }

  it.effect('refuses a GitHub delivery with a wrong or missing signature, and admits a signed one', () =>
    Effect.gen(function* () {
      const credentials = { webhookSecret: 'github-webhook-secret' }
      const body = webhookBody(githubPayload())

      refused(yield* deliver('github', credentials, { eventName: 'pull_request', signatureSha256: 'sha256=bad' }))
      refused(yield* deliver('github', credentials, { eventName: 'pull_request' }))
      refused(yield* deliver('github', credentials, githubHeaders(body, 'another-secret')))

      const signed = yield* deliver('github', credentials, githubHeaders(body))

      expect(Exit.isSuccess(signed.outcome) ? signed.outcome.value : undefined).toMatchObject({ changeRequestCount: 1 })
    })
  )

  it.effect('refuses a GitLab delivery with a wrong or missing token, and admits the right one', () =>
    Effect.gen(function* () {
      const credentials = { webhookSecret: 'gitlab-webhook-secret' }

      refused(yield* deliver('gitlab', credentials, gitlabHeaders({ gitlabSecretToken: 'guessed' })))
      refused(yield* deliver('gitlab', credentials, { eventName: 'Merge Request Hook' }))

      const signed = yield* deliver('gitlab', credentials, gitlabHeaders())

      expect(Exit.isSuccess(signed.outcome) ? signed.outcome.value : undefined).toMatchObject({ changeRequestCount: 1 })
    })
  )

  it.effect('refuses a GitLab delivery with a wrong Standard Webhooks signature, and admits a signed one', () =>
    Effect.gen(function* () {
      const credentials = { webhookSigningToken: `whsec_${signingKey}` }
      const body = webhookBody(gitlabPayload())
      const timestamp = String(Math.floor(wallClockMillis() / 1000))

      const headers = (signature: string) => ({
        eventName: 'Merge Request Hook',
        gitlabWebhookId: 'msg-1',
        gitlabWebhookTimestamp: timestamp,
        gitlabWebhookSignature: signature
      })

      const forgedKey = Buffer.from('forged-key').toString('base64')
      refused(yield* deliver('gitlab', credentials, headers(standardSignature(forgedKey, body, timestamp))))
      refused(yield* deliver('gitlab', credentials, { eventName: 'Merge Request Hook' }))

      const signed = yield* deliver('gitlab', credentials, headers(standardSignature(signingKey, body, timestamp)))

      expect(Exit.isSuccess(signed.outcome) ? signed.outcome.value : undefined).toMatchObject({ changeRequestCount: 1 })
    })
  )
})

describe('Forgejo deliveries', () => {
  const secret = 'binding-webhook-secret'
  const pull = recorded('forgejo', 'create-pull')[0]?.response.body
  const forgejoPull = RuntimeType.isJsonObject(pull) ? pull : {}

  const forgejoChange = changeRequestRow({
    provider: 'forgejo',
    host: 'codeberg.org',
    owner: 'forges-fixtures',
    repositoryName: 'forges-fixtures',
    providerRepositoryId: 'forges-fixtures/forges-fixtures',
    externalId: '92',
    url: 'https://codeberg.org/forges-fixtures/forges-fixtures/pulls/92',
    sourceBranch: 'forges-fixtures/20261017151708-1',
    targetBranch: 'main'
  })

  const deliver = (
    headers: Readonly<Record<string, string>>,
    body: string,
    links: (typeof changeRequestTasks.$inferSelect)[] = [linkRow()]
  ) =>
    Effect.gen(function* () {
      const events: LiveEvent[] = []
      const updatedChanges: Partial<typeof changeRequests.$inferInsert>[] = []
      const milestones: unknown[] = []

      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({
            integration: integrationRow({
              provider: 'forgejo',
              settingsJson: { host: 'codeberg.org', baseUrl: 'https://codeberg.org', authKind: 'access_token' }
            }),
            changes: [forgejoChange],
            updatedChanges,
            links
          }),
          events,
          decryptedCredentials: { accessToken: 'forgejo-token' },
          progress: TaskProgress.of({
            applyMilestone: input => Effect.sync(() => (milestones.push(input), true))
          })
        })
      )

      const outcome = yield* Effect.exit(
        service.receiveWebhook({
          workspaceId: 'ws-1',
          connectionId: 'integration-1',
          bindingWebhookSecret: secret,
          provider: 'forgejo',
          host: 'codeberg.org',
          headers: { native: headers },
          bodyBytes: new TextEncoder().encode(body),
          bodyText: body,
          payload: decodeJsonStringSync(body)
        })
      )

      return { outcome, events, updatedChanges, milestones }
    })

  it.effect("refuses a delivery whose signature does not verify against the binding's webhook secret", () =>
    Effect.gen(function* () {
      const delivery = recordedDelivery('forgejo')
      const delivered = yield* deliver(delivery.headers, delivery.body)

      expect(Exit.isFailure(delivered.outcome) ? Cause.squash(delivered.outcome.cause) : undefined).toMatchObject({
        status: 403,
        message: 'Forgejo webhook signature is invalid'
      })
      expect(delivered.updatedChanges).toEqual([])
      expect(delivered.milestones).toEqual([])
    })
  )

  const mergedBody = encodeUnknownJsonStringSync({
    action: 'closed',
    number: 92,
    pull_request: { ...forgejoPull, state: 'closed', merged: true },
    repository: RuntimeType.isJsonObject(forgejoPull.base) ? forgejoPull.base.repo : undefined,
    sender: forgejoPull.user
  })

  const mergedHeaders = {
    'x-forgejo-event': 'pull_request',
    'x-forgejo-delivery': 'forgejo-delivery-1',
    'x-forgejo-signature': hmacSha256(secret, [mergedBody], 'hex'),
    'content-type': 'application/json'
  }

  it.effect('moves every Task a merged ChangeRequest delivers, and none that was unlinked', () =>
    Effect.gen(function* () {
      const delivered = yield* deliver(mergedHeaders, mergedBody, [
        linkRow(),
        linkRow({ taskId: 'task-2' }),
        linkRow({ taskId: 'task-3', unlinkedAt: now })
      ])

      expect(delivered.milestones).toEqual([
        expect.objectContaining({ taskId: 'task-1', milestone: 'merged' }),
        expect.objectContaining({ taskId: 'task-2', milestone: 'merged' })
      ])
    })
  )

  it.effect('records a merge of a ChangeRequest that delivers no Task, and moves no Task', () =>
    Effect.gen(function* () {
      const delivered = yield* deliver(mergedHeaders, mergedBody, [])

      expect(delivered.updatedChanges[0]).toMatchObject({ status: 'merged' })
      expect(delivered.milestones).toEqual([])
    })
  )

  it.effect('moves the Task as its Team maps a merged ChangeRequest when Forgejo reports the merge', () =>
    Effect.gen(function* () {
      const body = mergedBody
      const delivered = yield* deliver(mergedHeaders, body)

      expect(Exit.isSuccess(delivered.outcome) ? delivered.outcome.value : delivered.outcome).toMatchObject({
        provider: 'forgejo',
        normalizedEvent: 'change_request_merged',
        changeRequestCount: 1
      })
      expect(delivered.updatedChanges[0]).toMatchObject({
        status: 'merged',
        sourceBranch: 'forges-fixtures/20261017151708-1',
        targetBranch: 'main',
        providerMetadataJson: { headCommitSha: '6c3e336b464c3a1756ed1a32af424c4ea3b6ea6a' }
      })
      expect(delivered.milestones).toEqual([expect.objectContaining({ taskId: 'task-1', milestone: 'merged' })])
    })
  )
})

describe('changeRequestWatchEvents', () => {
  it('ends every wait on a ChangeRequest that closed or merged, and says which', () => {
    const watched = (status: 'open' | 'closed' | 'merged') =>
      changeRequestWatchEvents(
        { id: 'cr-1', providerMetadataJson: { headCommitSha: 'h1' }, repoBindingId: 'repo-1', targetBranch: 'main' },
        { providerMetadata: {}, status }
      )

    expect(watched('open')).toEqual([])
    expect(
      changeRequestWatchEvents(
        { id: 'cr-1', providerMetadataJson: { headCommitSha: 'h2' }, repoBindingId: 'repo-1', targetBranch: 'main' },
        {
          providerMetadata: { headCommitSha: 'h2', reviewState: 'approved', reviewHeadCommitSha: 'h1' },
          status: 'open'
        }
      )
    ).toContainEqual({
      type: 'change_request.approval',
      data: { changeRequestId: 'cr-1', head: 'h1', approved: true, state: 'approved' }
    })
    expect(watched('closed')).toEqual([
      {
        type: 'change_request.closed',
        data: { changeRequestId: 'cr-1', head: 'h1', merged: false, repository: 'repo-1', targetBranch: 'main' }
      }
    ])
    expect(watched('merged')).toEqual([
      {
        type: 'change_request.closed',
        data: { changeRequestId: 'cr-1', head: 'h1', merged: true, repository: 'repo-1', targetBranch: 'main' }
      }
    ])
  })
})
