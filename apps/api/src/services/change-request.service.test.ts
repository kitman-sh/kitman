import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import { Notifications, TaskProgress } from '@kitman/tasks/application'
import { silentNotifications, stillTasks } from '../notifications.test-support'
import { toDate, wallClockDate } from '@kitman/core/time'
import { ApplicationError } from '@kitman/application'
import * as Cause from 'effect/Cause'
import { type LiveEvent } from '@kitman/core'
import {
  changeRequestReviews,
  changeRequests,
  changeRequestTasks,
  events,
  integrations,
  stepAttempts,
  teamDeliverySettings,
  teams,
  repoBindings,
  runVerifications,
  tasks,
  workSessions,
  agents,
  type taskThreadEntries
} from '@kitman/db'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { describe, expect, it } from '@effect/vitest'
import type { ActorContext } from '../auth/actor-context'
import { Db } from '../infra/db'
import { LiveEventService } from './live-event.service'
import {
  ChangeRequestService,
  ChangeRequestServiceLive,
  reconcileBackoffDelayMs,
  type ChangeRequestCreateInput
} from './change-request.service'
import { ForgeConnectionService } from './forge-connection.service'
import { CredentialEncryptionService } from './credential-encryption.service'
import { RunService, type RunServiceValue } from './run.service'
import { WorkspaceAccessService } from './workspace-access.service'
import { objectProperty, queryChunks, stringChunk } from '../test/fake-sql'
import { ForbiddenError } from '../http-error'
import { taskRowFixture } from '../test/task-fixtures'

/** The target branch's head the forge last reported. */
const targetHead = '1234567890abcdef1234567890abcdef12345678'

const actor: ActorContext = { actorType: 'human', actorId: 'user-1', userId: 'user-1' }

const now = toDate('2026-06-07T12:00:00.000Z')

type FakeSelectRow =
  | {
      readonly repoBindingId: string
      readonly profileBranch: string
      readonly checks: readonly { readonly name: string; readonly command: string }[]
    }
  | TeamRow
  | typeof tasks.$inferSelect
  | typeof stepAttempts.$inferSelect
  | typeof teamDeliverySettings.$inferSelect
  | typeof repoBindings.$inferSelect
  | typeof changeRequests.$inferSelect
  | typeof changeRequestReviews.$inferSelect
  | typeof changeRequestTasks.$inferSelect
  | typeof integrations.$inferSelect
  | typeof workSessions.$inferSelect
  | Pick<typeof agents.$inferSelect, 'id' | 'userId'>
  | ReportedPipelineEventRow

type FakeEqCheck = { readonly column: unknown; readonly value: unknown }

type TeamRow = { readonly id: string; readonly workspaceId: string; readonly name: string }

function teamRow(overrides: Partial<TeamRow> = {}): TeamRow {
  return { id: 'team-1', workspaceId: 'ws-1', name: 'Team One', ...overrides }
}

function integrationRow(overrides: Partial<typeof integrations.$inferSelect> = {}): typeof integrations.$inferSelect {
  return {
    id: 'integration-1',
    workspaceId: 'ws-1',
    provider: 'gitlab',
    connectionKey: 'default',
    status: 'connected',
    encryptedCredentialsJson: { version: 1, algorithm: 'AES-256-GCM', iv: 'iv', ciphertext: 'ciphertext' },
    settingsJson: { host: 'gitlab.com', authKind: 'oauth', scopes: ['read_api'] },
    connectedAt: now,
    disconnectedAt: null,
    makesRunnerTokens: null,
    runnerTokenNoticeDue: false,
    runnerTokenGraceEndsAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides
  }
}

function taskRow(overrides: Partial<typeof tasks.$inferSelect> = {}): typeof tasks.$inferSelect {
  return taskRowFixture({
    id: 'task-1',
    taskKey: 'KIT-1',
    workspaceId: 'ws-1',
    teamId: 'team-1',
    title: 'Implement feature',
    description: null,
    acceptanceCriteriaJson: [],
    createdAt: now,
    updatedAt: now,
    ...overrides
  })
}

function stepAttemptRow(overrides: Partial<typeof stepAttempts.$inferSelect> = {}): typeof stepAttempts.$inferSelect {
  return {
    captureJson: null,
    id: 'step-attempt-1',
    workspaceId: 'ws-1',
    teamId: 'team-1',
    taskId: 'task-1',
    sessionId: 'session-1',
    runId: 'run-1',
    stepKey: 'implementation',
    sequence: 1,
    required: true,
    attempt: 1,
    retryOfAttemptId: null,
    waitingFor: null,
    deferredName: null,
    checkout: null,
    repoBindingId: null,
    branch: null,
    baseRevision: null,
    revision: null,
    launchJson: null,
    choiceRecordJson: null,
    submittedOutputJson: null,
    status: 'completed',
    // SAFETY: test double; only the members this test exercises are provided.
    inputManifestJson: {} as never,
    // SAFETY: test double; only the members this test exercises are provided.
    executionJson: {} as never,
    outputJson: null,
    briefJson: null,
    outputRejections: 0,
    failureSummary: null,
    reviewEvidenceJson: [],
    terminalIdempotencyKey: null,
    deadlineAt: null,
    tokensReported: null,
    inputTokens: null,
    outputTokens: null,
    cachedTokens: null,
    tokensLease: null,
    startedAt: now,
    completedAt: now,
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
    provider: 'gitlab',
    host: 'gitlab.com',
    owner: 'acme/kitman',
    name: 'platform',
    repositoryUrl: 'https://gitlab.com/acme/kitman/platform.git',
    pathPrefix: null,
    defaultTargetBranch: 'master',
    expectedBranch: null,
    expectedCommitSha: null,
    credentialRefsJson: [{ kind: 'none' }],
    status: 'active',
    webhookJson: null,
    encryptedWebhookSecretJson: null,
    runnerFetchTokenRefusedAt: null,
    runnerPushTokenRefusedAt: null,
    deployTargetsJson: [],
    deployTargetRunnersJson: {},
    deployNeedsSshAgent: false,
    subscriptionsBlocked: null,
    projectPlatform: null,
    surfaceOfferJson: null,
    readinessReadingJson: null,
    createdAt: now,
    updatedAt: now,
    ...overrides
  }
}

function teamDeliverySettingsRow(
  overrides: Partial<typeof teamDeliverySettings.$inferSelect> = {}
): typeof teamDeliverySettings.$inferSelect {
  return {
    teamId: 'team-1',
    workspaceId: 'ws-1',
    defaultRepoBindingId: 'repo-1',
    delivery: 'gated',
    agentsStateScope: false,
    releaseTrigger: null,
    drainMaxWaitMinutes: null,
    deliveryTarget: null,
    standardBranchTemplate: 'feature/{taskKey}',
    epicBranchTemplate: 'feature/{epicTaskKey}',
    isolatedChildBranchTemplate: 'feature/{epicTaskKey}-{taskKey}',
    hoursPerPriorityLevel: 1,
    revision: 1,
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
    title: 'Add feature',
    sourceBranch: 'feature/add-feature',
    targetBranch: 'master',
    status: 'open',
    draft: false,
    providerMetadataJson: {},
    mergeRevision: null,
    mergeRevisionLookups: 0,
    mergeRevisionFailures: 0,
    mergeRevisionAskedAt: null,
    mergedAt: null,
    mergeQueuedAt: null,
    mergedAfter: null,
    revertedAt: null,
    revertedByRevision: null,
    mergedOnto: null,
    mergedHead: null,
    walkedHead: null,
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

function changeRequestReviewRow(
  overrides: Partial<typeof changeRequestReviews.$inferSelect> = {}
): typeof changeRequestReviews.$inferSelect {
  return {
    id: 'review-1',
    workspaceId: 'ws-1',
    teamId: 'team-1',
    changeRequestId: 'cr-1',
    sessionId: null,
    stepAttemptId: null,
    reviewerActorType: 'human',
    reviewerActorId: 'reviewer-2',
    outcome: 'approved',
    headCommitSha: null,
    summary: 'Independent approval.',
    providerActionRefsJson: [],
    deliveryRunId: null,
    deliveryMessageIds: null,
    deliveryError: null,
    createdAt: now,
    updatedAt: now,
    ...overrides
  }
}

function createInput(overrides: Partial<ChangeRequestCreateInput> = {}): ChangeRequestCreateInput {
  return {
    taskId: 'task-1',
    stepAttemptId: 'step-attempt-1',
    repoBindingId: 'repo-1',
    provider: 'gitlab',
    host: 'gitlab.com',
    owner: 'acme/kitman',
    repositoryName: 'platform',
    providerRepositoryId: 'repository-1',
    url: 'https://gitlab.com/acme/kitman/platform/-/merge_requests/7',
    externalId: '7',
    title: 'Add feature',
    sourceBranch: 'feature/add-feature',
    targetBranch: 'master',
    status: 'open',
    providerMetadata: { headCommitSha: 'abcdef1', mergeable: true },
    lastObservedAt: '2026-06-07T12:00:00.000Z',
    ...overrides
  }
}

function collectEqChecks<ConditionType>(condition: ConditionType, checks: FakeEqCheck[] = []): readonly FakeEqCheck[] {
  const chunks = queryChunks(condition)

  if (!chunks) return checks

  for (let index = 0; index < chunks.length - 2; index += 1) {
    if (stringChunk(chunks[index + 1]) === ' = ')
      checks.push({ column: chunks[index], value: objectProperty(chunks[index + 2], 'value') })
  }

  for (const chunk of chunks) collectEqChecks(chunk, checks)

  return checks
}

function rowProperty(row: FakeSelectRow, key: string) {
  return objectProperty(row, key)
}

function matchesEqCheck(row: FakeSelectRow, check: FakeEqCheck) {
  if (check.column === teams.id) return rowProperty(row, 'id') === check.value

  if (check.column === tasks.id) return rowProperty(row, 'id') === check.value

  if (check.column === tasks.workspaceId) return rowProperty(row, 'workspaceId') === check.value

  if (check.column === tasks.teamId) return rowProperty(row, 'teamId') === check.value

  if (check.column === stepAttempts.id) return rowProperty(row, 'id') === check.value

  if (check.column === stepAttempts.teamId) return rowProperty(row, 'teamId') === check.value

  if (check.column === stepAttempts.taskId) return rowProperty(row, 'taskId') === check.value

  if (check.column === teamDeliverySettings.teamId) return rowProperty(row, 'teamId') === check.value

  if (check.column === teamDeliverySettings.workspaceId) return rowProperty(row, 'workspaceId') === check.value

  if (check.column === repoBindings.id) return rowProperty(row, 'id') === check.value

  if (check.column === repoBindings.teamId) return rowProperty(row, 'teamId') === check.value

  if (check.column === repoBindings.workspaceId) return rowProperty(row, 'workspaceId') === check.value

  if (check.column === repoBindings.status) return rowProperty(row, 'status') === check.value

  if (check.column === repoBindings.provider) return rowProperty(row, 'provider') === check.value

  if (check.column === repoBindings.host) return rowProperty(row, 'host') === check.value

  if (check.column === repoBindings.owner) return rowProperty(row, 'owner') === check.value

  if (check.column === repoBindings.name) return rowProperty(row, 'name') === check.value

  if (check.column === changeRequests.id) return rowProperty(row, 'id') === check.value

  if (check.column === changeRequests.workspaceId) return rowProperty(row, 'workspaceId') === check.value

  if (check.column === changeRequests.teamId) return rowProperty(row, 'teamId') === check.value

  if (check.column === changeRequestTasks.changeRequestId) return rowProperty(row, 'changeRequestId') === check.value

  if (check.column === changeRequestTasks.taskId) return rowProperty(row, 'taskId') === check.value

  if (check.column === changeRequests.provider) return rowProperty(row, 'provider') === check.value

  if (check.column === changeRequests.host) return rowProperty(row, 'host') === check.value

  if (check.column === changeRequests.owner) return rowProperty(row, 'owner') === check.value

  if (check.column === changeRequests.repositoryName) return rowProperty(row, 'repositoryName') === check.value

  if (check.column === changeRequests.externalId) return rowProperty(row, 'externalId') === check.value

  if (check.column === changeRequests.status) return rowProperty(row, 'status') === check.value

  if (check.column === integrations.workspaceId) return rowProperty(row, 'workspaceId') === check.value

  if (check.column === integrations.provider) return rowProperty(row, 'provider') === check.value

  if (check.column === integrations.status) return rowProperty(row, 'status') === check.value

  if (check.column === changeRequestReviews.changeRequestId) return rowProperty(row, 'changeRequestId') === check.value

  if (check.column === workSessions.id) return rowProperty(row, 'id') === check.value

  if (check.column === workSessions.taskId) return rowProperty(row, 'taskId') === check.value

  if (check.column === events.workspaceId) return rowProperty(row, 'workspaceId') === check.value

  if (check.column === events.eventType) return rowProperty(row, 'eventType') === check.value

  if (check.column === events.dedupeScope) return rowProperty(row, 'dedupeScope') === check.value

  if (check.column === agents.id) return rowProperty(row, 'id') === check.value

  if (check.column === runVerifications.repoBindingId) return rowProperty(row, 'repoBindingId') === check.value

  if (check.column === runVerifications.profileBranch) return rowProperty(row, 'profileBranch') === check.value

  if (check.column === agents.userId) return rowProperty(row, 'userId') === check.value

  throw new Error('Unsupported fake DB predicate')
}

function matchesWhere<ConditionType>(row: FakeSelectRow, condition: ConditionType) {
  const checks = collectEqChecks(condition)

  if (checks.length === 0) return true

  return checks.every(check => matchesEqCheck(row, check))
}

type ReportedPipelinePayload = {
  readonly changeRequestId: string
  readonly head: string
  readonly status: 'success' | 'failed' | 'canceled'
  readonly source: 'reported'
  readonly jobs: readonly []
}

type ReportedPipelineReport = {
  readonly data: ReportedPipelinePayload
  readonly reportedBy: { readonly actorType: 'human' | 'agent'; readonly actorId: string }
}

type ReportedPipelineEventRow = {
  readonly workspaceId: string
  readonly eventType: string
  readonly dedupeScope: string
  readonly data: ReportedPipelinePayload
  readonly auth: { readonly mode: 'actor'; readonly actor: ReportedPipelineReport['reportedBy'] }
}

function createDb(input: {
  readonly changes?: readonly (typeof changeRequests.$inferSelect)[]
  readonly deliverySettings?: typeof teamDeliverySettings.$inferSelect
  readonly insertedChanges?: (typeof changeRequests.$inferInsert)[]
  readonly insertedReviews?: (typeof changeRequestReviews.$inferInsert)[]
  readonly insertedThreadEntries?: (typeof taskThreadEntries.$inferInsert)[]
  readonly links?: (typeof changeRequestTasks.$inferSelect)[]
  readonly tasks?: readonly (typeof tasks.$inferSelect)[]
  readonly integrations?: readonly (typeof integrations.$inferSelect)[]
  readonly reviews?: readonly (typeof changeRequestReviews.$inferSelect)[]
  readonly verificationCommands?: readonly string[]
  /** The branch the Repository Profile naming `verificationCommands` was read at; the ChangeRequest's target by default. */
  readonly profileBranch?: string
  readonly reportedPipelines?: readonly ReportedPipelineReport[]
  readonly agents?: readonly { readonly id: string; readonly userId: string }[]
}) {
  const changeRows = [...(input.changes ?? [])]
  const reviewRows: (typeof changeRequestReviews.$inferSelect)[] = [...(input.reviews ?? [])]
  const linkRows = input.links ?? [linkRow()]

  const rowsFor = <TableType>(table: TableType): FakeSelectRow[] => {
    if (table === teams) return [teamRow()]

    if (table === tasks) return [...(input.tasks ?? [taskRow()])]

    if (table === stepAttempts) return [stepAttemptRow()]

    if (table === teamDeliverySettings) return input.deliverySettings ? [input.deliverySettings] : []

    if (table === repoBindings) return [repoBindingRow()]

    if (table === changeRequests) return changeRows

    if (table === changeRequestReviews) return reviewRows

    if (table === changeRequestTasks) return linkRows

    if (table === integrations) return [...(input.integrations ?? [])]

    if (table === runVerifications)
      return input.verificationCommands === undefined
        ? []
        : [
            {
              repoBindingId: 'repo-1',
              profileBranch: input.profileBranch ?? 'master',
              checks: input.verificationCommands.map((command, index) => ({ name: `check-${index}`, command }))
            }
          ]

    if (table === workSessions) return []

    if (table === agents) return [...(input.agents ?? [])]

    if (table === events)
      return (input.reportedPipelines ?? []).map(({ data, reportedBy }) => ({
        workspaceId: 'ws-1',
        eventType: 'change_request.pipeline',
        dedupeScope: `change_request:${data.changeRequestId}:reported_pipeline`,
        data,
        auth: { mode: 'actor', actor: reportedBy }
      }))

    return []
  }

  const queryRows = <TableType, ConditionType>(table: TableType, condition: ConditionType) =>
    rowsFor(table).filter(row => matchesWhere(row, condition))

  const dbCore = {
    selectDistinctOn: () => ({
      from: <TableType>(table: TableType) => ({
        where: () => ({ orderBy: () => Effect.sync(() => rowsFor(table)) })
      })
    }),
    select: () => ({
      from: <TableType>(table: TableType) => ({
        where: <ConditionType>(condition: ConditionType) => {
          const selectedRows = () => queryRows(table, condition)

          return Object.assign(Effect.succeed(selectedRows()), {
            limit: (limit: number) => Effect.succeed(selectedRows().slice(0, limit)),
            orderBy: () =>
              Object.assign(Effect.sync(selectedRows), {
                limit: (limit: number) => Effect.succeed(selectedRows().slice(0, limit))
              })
          })
        }
      })
    }),
    insert: <TableType>(table: TableType) => ({
      values: (
        values:
          | typeof changeRequests.$inferInsert
          | typeof changeRequestReviews.$inferInsert
          | typeof taskThreadEntries.$inferInsert
          | typeof changeRequestTasks.$inferInsert
          | readonly (typeof taskThreadEntries.$inferInsert)[]
      ) => {
        const linked = () => {
          // SAFETY: test double; only the members this test exercises are provided.
          const link = values as typeof changeRequestTasks.$inferInsert

          if (linkRows.some(row => row.changeRequestId === link.changeRequestId && row.taskId === link.taskId))
            return []

          const row = linkRow({ changeRequestId: link.changeRequestId, taskId: link.taskId })
          linkRows.push(row)

          return [row]
        }

        const returning = (): Effect.Effect<readonly object[]> => {
          if (table === changeRequestTasks) return Effect.sync(linked)

          if (table === changeRequests) {
            // SAFETY: test double; only the members this test exercises are provided.
            const changeValues = values as typeof changeRequests.$inferInsert
            input.insertedChanges?.push(changeValues)

            const row = Object.assign(changeRequestRow(), changeValues, {
              id: changeValues.id ?? 'cr-inserted',
              providerMetadataJson: changeValues.providerMetadataJson ?? {},
              draft: changeValues.draft ?? false
            })

            changeRows.push(row)

            return Effect.succeed([row])
          }

          if (table === changeRequestReviews) {
            // SAFETY: test double; only the members this test exercises are provided.
            const reviewValues = values as typeof changeRequestReviews.$inferInsert
            input.insertedReviews?.push(reviewValues)

            const row: typeof changeRequestReviews.$inferSelect = {
              id: reviewValues.id ?? 'review-inserted',
              workspaceId: reviewValues.workspaceId ?? 'ws-1',
              teamId: reviewValues.teamId ?? 'team-1',
              changeRequestId: reviewValues.changeRequestId ?? 'cr-1',
              sessionId: reviewValues.sessionId ?? null,
              stepAttemptId: reviewValues.stepAttemptId ?? null,
              reviewerActorType: reviewValues.reviewerActorType ?? null,
              reviewerActorId: reviewValues.reviewerActorId ?? null,
              outcome: reviewValues.outcome ?? 'commented',
              headCommitSha: reviewValues.headCommitSha ?? null,
              summary: reviewValues.summary ?? 'Review completed safely',
              providerActionRefsJson: reviewValues.providerActionRefsJson ?? [],
              deliveryRunId: null,
              deliveryMessageIds: null,
              deliveryError: null,
              createdAt: reviewValues.createdAt ?? now,
              updatedAt: reviewValues.updatedAt ?? now
            }

            reviewRows.push(row)

            return Effect.succeed([row])
          }

          // SAFETY: test double; only the members this test exercises are provided.
          const entries = Array.isArray(values) ? values : [values as typeof taskThreadEntries.$inferInsert]
          input.insertedThreadEntries?.push(...entries)

          return Effect.succeed([{ id: 'thread-entry-1' }])
        }

        return Object.assign(
          Effect.suspend(() => returning()),
          { returning, onConflictDoNothing: () => Object.assign(Effect.suspend(returning), { returning }) }
        )
      }
    }),
    update: <TableType>(table: TableType) => ({
      set: (values: Partial<typeof changeRequests.$inferInsert>) => ({
        where: <ConditionType>(condition: ConditionType) =>
          Object.assign(Effect.succeed([]), {
            returning: () => {
              // SAFETY: test double; only the members this test exercises are provided.
              const rows = queryRows(table, condition) as (typeof changeRequests.$inferSelect)[]
              const updated = rows.map(row => Object.assign(row, values))

              return Effect.succeed(updated)
            }
          })
      })
    })
  }

  return {
    ...dbCore,
    transaction: <A>(run: (tx: typeof dbCore) => Effect.Effect<A, Error>) => run(dbCore)
  }
}

function createService<DbType>(
  db: DbType,
  events: LiveEvent[] = [],
  member = true,
  workspaceRole = 'member',
  runService?: RunServiceValue
) {
  const context = Context.empty().pipe(
    // SAFETY: test double; only the members this test exercises are provided.
    Context.add(Db, db as never),
    Context.add(
      CredentialEncryptionService,
      CredentialEncryptionService.of({
        encryptJson: () => Effect.fail(new ApplicationError('not_used', 'not used')),
        decryptJson: () => Effect.succeed({ privateKey: 'not-used-in-service-tests' })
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
            db: db as never,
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
      WorkspaceAccessService,
      WorkspaceAccessService.of({
        requireWorkspaceMember: () =>
          member ? Effect.succeed({ workspaceRole }) : Effect.fail(new ForbiddenError('Workspace membership required'))
      })
    ),
    Context.add(Notifications, silentNotifications),
    Context.add(TaskProgress, stillTasks),
    // SAFETY: these tests never reach a forge.
    Context.add(ForgeConnectionService, {} as never)
  )

  const service = ChangeRequestService.pipe(Effect.provide(ChangeRequestServiceLive), Effect.provide(context))

  return Effect.runPromise(
    runService === undefined ? service : service.pipe(Effect.provideService(RunService, runService))
  )
}

describe('ChangeRequestServiceLive', () => {
  it.effect('creates ChangeRequests only when provider identity matches the RepoBinding and URL', () =>
    Effect.gen(function* () {
      const insertedChanges: (typeof changeRequests.$inferInsert)[] = []
      const service = yield* Effect.promise(() => createService(createDb({ insertedChanges })))

      const created = yield* service.create(actor, 'team-1', createInput())

      expect(created).toMatchObject({
        teamId: 'team-1',
        taskIds: ['task-1'],
        stepAttemptId: 'step-attempt-1',
        repoBindingId: 'repo-1',
        externalId: '7'
      })
      expect(insertedChanges[0]).toMatchObject({
        provider: 'gitlab',
        host: 'gitlab.com',
        owner: 'acme/kitman',
        repositoryName: 'platform'
      })
      expect(
        Cause.squash(
          yield* Effect.flip(Effect.sandbox(service.create(actor, 'team-1', createInput({ externalId: '8' }))))
        )
      ).toMatchObject({ message: expect.stringContaining('external ID') })
      expect(
        Cause.squash(
          yield* Effect.flip(
            Effect.sandbox(
              service.create(
                actor,
                'team-1',
                createInput({ url: 'https://gitlab.com/acme/kitman/platform/some/path/merge_requests/7' })
              )
            )
          )
        )
      ).toMatchObject({ message: expect.stringContaining('provider change request URL') })
      expect(
        Cause.squash(
          yield* Effect.flip(
            Effect.sandbox(
              service.create(
                actor,
                'team-1',
                createInput({ url: 'https://gitlab.com/acme/kitman/platform/%E0%A4%A/merge_requests/7' })
              )
            )
          )
        )
      ).toMatchObject({ message: expect.stringContaining('percent-encoding') })
      expect(
        Cause.squash(
          yield* Effect.flip(Effect.sandbox(service.create(actor, 'team-1', createInput({ owner: 'other-owner' }))))
        )
      ).toMatchObject({ message: expect.stringContaining('RepoBinding') })
    })
  )

  it.effect('updates an existing ChangeRequest when delivery repeats the same provider identity', () =>
    Effect.gen(function* () {
      const insertedChanges: (typeof changeRequests.$inferInsert)[] = []
      const existing = changeRequestRow({ title: 'Old title', stepAttemptId: 'old-attempt' })
      const service = yield* Effect.promise(() => createService(createDb({ changes: [existing], insertedChanges })))

      const delivered = yield* service.create(actor, 'team-1', createInput({ title: 'Current title' }))

      expect(delivered).toMatchObject({ id: existing.id, title: 'Current title', stepAttemptId: 'step-attempt-1' })
      expect(insertedChanges).toEqual([])
    })
  )

  it.effect('inherits the Team default RepoBinding when create omits an override', () =>
    Effect.gen(function* () {
      const insertedChanges: (typeof changeRequests.$inferInsert)[] = []

      const service = yield* Effect.promise(() =>
        createService(createDb({ deliverySettings: teamDeliverySettingsRow(), insertedChanges }))
      )

      const { repoBindingId: _explicitRepoBindingId, ...input } = createInput()

      const created = yield* service.create(actor, 'team-1', input)

      expect(created.repoBindingId).toBe('repo-1')
      expect(insertedChanges[0]?.repoBindingId).toBe('repo-1')
    })
  )

  it.effect("requires membership of the Team's Workspace before reading or writing ChangeRequests", () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() => createService(createDb({ changes: [changeRequestRow()] }), [], false))

      expect(Cause.squash(yield* Effect.flip(Effect.sandbox(service.get(actor, 'cr-1'))))).toMatchObject({
        message: expect.stringContaining('Workspace membership required')
      })
      expect(Cause.squash(yield* Effect.flip(Effect.sandbox(service.linkTask(actor, 'cr-1', 'task-2'))))).toMatchObject(
        { message: expect.stringContaining('Workspace membership required') }
      )
      expect(
        Cause.squash(yield* Effect.flip(Effect.sandbox(service.unlinkTask(actor, 'cr-1', 'task-1'))))
      ).toMatchObject({ message: expect.stringContaining('Workspace membership required') })
      expect(
        Cause.squash(yield* Effect.flip(Effect.sandbox(service.create(actor, 'team-1', createInput()))))
      ).toMatchObject({ message: expect.stringContaining('Workspace membership required') })
    })
  )

  it.effect('updates only safe provider metadata and validates changed provider refs', () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() => createService(createDb({ changes: [changeRequestRow()] })))

      const updated = yield* service.update(actor, 'cr-1', {
        status: 'merged',
        providerMetadata: { checkState: 'passed' }
      })

      expect(updated).toMatchObject({
        taskIds: ['task-1'],
        status: 'merged',
        providerMetadata: { checkState: 'passed' }
      })
      expect(
        Cause.squash(
          yield* Effect.flip(
            // SAFETY: test double; only the members this test exercises are provided.
            Effect.sandbox(service.update(actor, 'cr-1', { providerMetadata: { rawDiff: 'diff --git a b' } as never }))
          )
        )
      ).toMatchObject({ message: expect.stringContaining('providerMetadata') })
      expect(
        Cause.squash(
          yield* Effect.flip(
            Effect.sandbox(
              service.update(actor, 'cr-1', {
                url: 'https://gitlab.com/acme/kitman/platform/-/merge_requests/8'
              })
            )
          )
        )
      ).toMatchObject({ message: expect.stringContaining('external ID') })
    })
  )

  it.effect('teams readiness only when provider and independent Kitman evidence agree on the current head', () =>
    Effect.gen(function* () {
      const headSha = 'abcdef1234567890abcdef1234567890abcdef12'

      const service = yield* Effect.promise(() =>
        createService(
          createDb({
            changes: [
              changeRequestRow({
                lastObservedAt: wallClockDate(),
                providerMetadataJson: {
                  headCommitSha: headSha,
                  baseCommitSha: targetHead,
                  reviewHeadCommitSha: headSha,
                  checkHeadCommitSha: headSha,
                  reviewState: 'approved',
                  checkState: 'success',
                  mergeable: true,
                  mergeState: 'clean'
                }
              })
            ],
            tasks: [taskRow({ acceptanceCriteriaJson: ['Verified behavior'] })],
            verificationCommands: ['bun test'],
            integrations: [integrationRow()],
            reviews: [changeRequestReviewRow({ headCommitSha: headSha })]
          })
        )
      )

      const readiness = yield* service.getReadiness(actor, 'cr-1')

      expect(readiness).toMatchObject({
        state: 'ready',
        headCommitSha: headSha,
        freshness: 'current',
        permissionState: 'ready',
        reasons: []
      })
    })
  )

  it.effect("takes its checks only from the Repository Profile read at its target branch's current head", () =>
    Effect.gen(function* () {
      const headSha = 'abcdef1234567890abcdef1234567890abcdef12'

      const verification = (input: { readonly profileBranch?: string; readonly targetHead?: string }) =>
        Effect.promise(() =>
          createService(
            createDb({
              changes: [
                changeRequestRow({
                  lastObservedAt: wallClockDate(),
                  providerMetadataJson: {
                    headCommitSha: headSha,
                    ...(input.targetHead === undefined ? undefined : { baseCommitSha: input.targetHead }),
                    reviewHeadCommitSha: headSha,
                    checkHeadCommitSha: headSha,
                    reviewState: 'approved',
                    checkState: 'success',
                    mergeable: true,
                    mergeState: 'clean'
                  }
                })
              ],
              verificationCommands: ['bun test'],
              ...(input.profileBranch === undefined ? undefined : { profileBranch: input.profileBranch }),
              integrations: [integrationRow()],
              reviews: [changeRequestReviewRow({ headCommitSha: headSha })]
            })
          )
        ).pipe(
          Effect.flatMap(service => service.getReadiness(actor, 'cr-1')),
          Effect.map(readiness => readiness.gates.verification.ready)
        )

      expect(yield* verification({ targetHead })).toBe(true)
      // A profile another branch declared names none of the checks of a ChangeRequest into master.
      expect(yield* verification({ targetHead, profileBranch: 'release/next' })).toBe(false)
      // Without the target's current head, no profile is known to be current.
      expect(yield* verification({})).toBe(false)
    })
  )

  it.effect("says whether its Team's delivery merges a ready ChangeRequest by itself or waits for a person", () =>
    Effect.gen(function* () {
      const delivery = (deliverySettings?: typeof teamDeliverySettings.$inferSelect) =>
        Effect.promise(() =>
          createService(
            createDb({
              changes: [changeRequestRow({ lastObservedAt: wallClockDate() })],
              integrations: [integrationRow()],
              ...(deliverySettings === undefined ? undefined : { deliverySettings })
            })
          )
        ).pipe(
          Effect.flatMap(service => service.getReadiness(actor, 'cr-1')),
          Effect.map(readiness => readiness.delivery)
        )

      expect(yield* delivery(teamDeliverySettingsRow({ delivery: 'auto' }))).toBe('auto')
      expect(yield* delivery(teamDeliverySettingsRow({ delivery: 'gated' }))).toBe('gated')
      expect(yield* delivery()).toBe('gated')
    })
  )

  it.effect('holds the independence gate shut for an approval of an earlier head', () =>
    Effect.gen(function* () {
      const headSha = 'abcdef1234567890abcdef1234567890abcdef12'

      const service = yield* Effect.promise(() =>
        createService(
          createDb({
            changes: [
              changeRequestRow({ lastObservedAt: wallClockDate(), providerMetadataJson: { headCommitSha: headSha } })
            ],
            integrations: [integrationRow()],
            reviews: [changeRequestReviewRow({ headCommitSha: '1'.repeat(40) })]
          })
        )
      )

      expect((yield* service.getReadiness(actor, 'cr-1')).gates.independence).toEqual({
        ready: false,
        reason: 'An independent Kitman approval of the current head is required.'
      })
    })
  )

  it.effect('teams readiness on a GitLab api-scoped connection from a pipeline reported for the head', () =>
    Effect.gen(function* () {
      const headSha = '071c1f76abcdef1234567890abcdef1234567890'

      const metadata = {
        headCommitSha: headSha,
        baseCommitSha: targetHead,
        reviewHeadCommitSha: headSha,
        checkHeadCommitSha: headSha,
        reviewState: 'approved',
        checkState: 'none',
        mergeable: true,
        mergeState: 'mergeable'
      }

      const readiness = (reportedPipelines: readonly ReportedPipelineReport[]) =>
        Effect.promise(() =>
          createService(
            createDb({
              changes: [changeRequestRow({ lastObservedAt: wallClockDate(), providerMetadataJson: metadata })],
              tasks: [taskRow({ acceptanceCriteriaJson: ['Verified behavior'] })],
              verificationCommands: ['bun test'],
              integrations: [
                integrationRow({ settingsJson: { host: 'gitlab.com', authKind: 'gitlab_oauth', scopes: ['api'] } })
              ],
              reviews: [changeRequestReviewRow({ headCommitSha: headSha })],
              reportedPipelines
            })
          )
        ).pipe(Effect.flatMap(service => service.getReadiness(actor, 'cr-1')))

      expect(yield* readiness([])).toMatchObject({
        state: 'blocked',
        permissionState: 'ready',
        gates: { capability: { ready: true }, providerChecks: { ready: false } }
      })

      const passed = (changeRequestId: string, actorId: string): ReportedPipelineReport => ({
        data: { changeRequestId, head: headSha, status: 'success', source: 'reported', jobs: [] },
        reportedBy: { actorType: 'human', actorId }
      })

      expect(yield* readiness([passed('cr-1', 'operator-1')])).toMatchObject({
        state: 'ready',
        permissionState: 'ready',
        reasons: []
      })
      expect((yield* readiness([passed('cr-2', 'operator-1')])).gates.providerChecks.ready).toBe(false)
      expect((yield* readiness([passed('cr-1', 'user-1')])).gates.providerChecks.ready).toBe(false)
      expect(
        (yield* readiness([{ ...passed('cr-1', 'agent-1'), reportedBy: { actorType: 'agent', actorId: 'agent-1' } }]))
          .gates.providerChecks.ready
      ).toBe(false)
    })
  )

  it.effect("takes a person's words as written, code and links included, and refuses only a secret in them", () =>
    Effect.gen(function* () {
      const insertedReviews: (typeof changeRequestReviews.$inferInsert)[] = []

      const service = yield* Effect.promise(() =>
        createService(createDb({ changes: [changeRequestRow()], insertedReviews }), [])
      )

      const words =
        "Don't read the budget from the row where it resets: keep `const budget = policy.maxAttempts`.\nSee https://gitlab.com/acme/kitman/platform/-/issues/12\n" +
        'The retry budget must survive a Runner restart. '.repeat(30)

      expect(
        yield* service.recordReview(actor, 'cr-1', { outcome: 'changes_requested', summary: words })
      ).toMatchObject({
        outcome: 'changes_requested',
        summary: words
      })

      const refused = Cause.squash(
        yield* Effect.flip(
          Effect.sandbox(
            service.recordReview(actor, 'cr-1', {
              outcome: 'changes_requested',
              summary: 'Use ghp_abcdefghijklmnopqrstuvwxyz0123456789 to call it.'
            })
          )
        )
      )

      expect(refused).toMatchObject({ message: 'Remove the credential from your words and send them again' })
      expect(insertedReviews.map(review => review.summary)).toEqual([words])
    })
  )

  it.effect('pins an approval to the head it names, and any other review to the head Kitman last saw', () =>
    Effect.gen(function* () {
      const insertedReviews: (typeof changeRequestReviews.$inferInsert)[] = []
      const seen = 'ABCDEF1234567890ABCDEF1234567890ABCDEF12'

      const service = yield* Effect.promise(() =>
        createService(
          createDb({
            changes: [
              changeRequestRow({
                providerMetadataJson: { headCommitSha: seen },
                createdByActorType: 'agent',
                createdByActorId: 'run:build-1'
              })
            ],
            insertedReviews
          })
        )
      )

      const commented = yield* service.recordReview(actor, 'cr-1', { outcome: 'commented', summary: 'Looks right.' })

      const earlier = yield* service.recordReview(actor, 'cr-1', {
        outcome: 'approved',
        summary: 'Looks right.',
        headCommitSha: '1'.repeat(40)
      })

      // A later push must not turn an approval into one of a commit nobody read.
      const unnamed = Cause.squash(
        yield* Effect.flip(
          Effect.sandbox(service.recordReview(actor, 'cr-1', { outcome: 'approved', summary: 'Looks right.' }))
        )
      )

      expect(commented.headCommitSha).toBe(seen.toLowerCase())
      expect(earlier.headCommitSha).toBe('1'.repeat(40))
      expect(unnamed).toMatchObject({ message: 'An approval names the head it reviewed in headCommitSha' })
    })
  )

  it.effect('takes an approval only from a person who did not open the ChangeRequest, through no tool of theirs', () =>
    Effect.gen(function* () {
      const insertedReviews: (typeof changeRequestReviews.$inferInsert)[] = []
      const head = 'a'.repeat(40)

      const service = yield* Effect.promise(() =>
        createService(
          createDb({
            changes: [
              changeRequestRow({ createdByActorType: 'agent', createdByActorId: 'run:build-1' }),
              changeRequestRow({
                id: 'cr-2',
                createdByActorType: 'delegated_agent',
                createdByActorId: 'tool-of-user-2'
              }),
              changeRequestRow({ id: 'cr-3', createdByActorType: 'human', createdByActorId: 'user-2' })
            ],
            agents: [{ id: 'tool-of-user-2', userId: 'user-2' }],
            insertedReviews
          })
        )
      )

      const approve = (reviewer: ActorContext, changeRequestId: string) =>
        service.recordReview(reviewer, changeRequestId, {
          outcome: 'approved',
          summary: 'Reviewed the head.',
          headCommitSha: head
        })

      const refusal = (reviewer: ActorContext, changeRequestId: string) =>
        Effect.map(Effect.flip(Effect.sandbox(approve(reviewer, changeRequestId))), cause =>
          String(Cause.squash(cause))
        )

      const person: ActorContext = { actorType: 'human', actorId: 'user-2', userId: 'user-2' }

      // A Step's Code Mode acts on a person's delegated credential, so it looks like that person's own tool.
      const tool: ActorContext = {
        actorType: 'delegated_agent',
        actorId: 'tool-1',
        delegatedByUserId: 'user-2',
        toolName: 'OpenCode'
      }

      const agent: ActorContext = { actorType: 'agent', actorId: 'runner-agent-1', agentId: 'runner-agent-1' }

      expect(yield* refusal(tool, 'cr-1')).toContain('Only a person can approve')
      expect(yield* refusal(agent, 'cr-1')).toContain('Only a person can approve')
      expect(yield* refusal(person, 'cr-2')).toContain('You cannot approve a ChangeRequest you opened')
      expect(yield* refusal(person, 'cr-3')).toContain('You cannot approve a ChangeRequest you opened')
      expect(insertedReviews).toEqual([])

      expect(yield* approve(person, 'cr-1')).toMatchObject({ outcome: 'approved', headCommitSha: head })
      expect((yield* approve(actor, 'cr-2')).reviewerActorId).toBe('user-1')

      // A tool can still say what it found.
      expect(
        (yield* service.recordReview(tool, 'cr-1', {
          outcome: 'changes_requested',
          summary: 'The key ignores locale.'
        })).outcome
      ).toBe('changes_requested')
    })
  )

  it.effect("tells each reader of a ChangeRequest's readiness whether they may approve its head, and why not", () =>
    Effect.gen(function* () {
      const head = 'a'.repeat(40)

      const service = yield* Effect.promise(() =>
        createService(
          createDb({
            changes: [
              changeRequestRow({
                createdByActorType: 'agent',
                createdByActorId: 'run:build-1',
                providerMetadataJson: { headCommitSha: head }
              }),
              changeRequestRow({
                id: 'cr-2',
                createdByActorType: 'delegated_agent',
                createdByActorId: 'tool-of-user-2',
                providerMetadataJson: { headCommitSha: head }
              }),
              changeRequestRow({ id: 'cr-3', providerMetadataJson: { headCommitSha: 'abcdef1' } })
            ],
            agents: [{ id: 'tool-of-user-2', userId: 'user-2' }]
          })
        )
      )

      const person: ActorContext = { actorType: 'human', actorId: 'user-2', userId: 'user-2' }

      const tool: ActorContext = {
        actorType: 'delegated_agent',
        actorId: 'tool-1',
        delegatedByUserId: 'user-2',
        toolName: 'OpenCode'
      }

      const approval = (reader: ActorContext, changeRequestId: string) =>
        Effect.map(service.getReadiness(reader, changeRequestId), readiness => readiness.approval)

      expect(yield* approval(person, 'cr-1')).toEqual({ allowed: true })
      expect(yield* approval(tool, 'cr-1')).toEqual({
        allowed: false,
        reason: expect.stringContaining('Only a person can approve')
      })
      expect(yield* approval(person, 'cr-2')).toEqual({
        allowed: false,
        reason: 'You cannot approve a ChangeRequest you opened',
        opened: true
      })
      expect(yield* approval(person, 'cr-3')).toEqual({
        allowed: false,
        reason: expect.stringContaining('full head commit')
      })
    })
  )

  it.effect('records ChangeRequestReviews with safe thread and live metadata', () =>
    Effect.gen(function* () {
      const insertedReviews: (typeof changeRequestReviews.$inferInsert)[] = []
      const insertedThreadEntries: (typeof taskThreadEntries.$inferInsert)[] = []
      const events: LiveEvent[] = []

      const service = yield* Effect.promise(() =>
        createService(
          createDb({
            changes: [changeRequestRow({ createdByActorType: 'agent', createdByActorId: 'run:build-1' })],
            insertedReviews,
            insertedThreadEntries
          }),
          events
        )
      )

      const review = yield* service.recordReview(actor, 'cr-1', {
        outcome: 'approved',
        summary: 'Review approved safely.',
        headCommitSha: 'a'.repeat(40),
        providerActionRefs: [
          {
            kind: 'provider_approval',
            provider: 'gitlab',
            host: 'gitlab.com',
            externalId: 'approval-1',
            url: 'https://gitlab.com/acme/kitman/platform/-/merge_requests/7'
          }
        ]
      })

      expect(review).toMatchObject({
        changeRequestId: 'cr-1',
        outcome: 'approved',
        providerActionRefs: [expect.objectContaining({ kind: 'provider_approval' })]
      })
      expect(insertedReviews).toHaveLength(1)
      expect(insertedThreadEntries[0]?.kind).toBe('change_request_review')
      expect(insertedThreadEntries[0]?.metadataJson).toEqual(
        expect.objectContaining({ changeRequestId: 'cr-1', outcome: 'approved', providerActionCount: 1 })
      )
      expect(encodeUnknownJsonStringSync(insertedThreadEntries[0]?.metadataJson)).not.toContain('provider_approval')
      expect(events[0]).toMatchObject({
        type: 'dev.kitman.change_request.review.recorded.v1',
        data: { kind: 'change_request', changeRequestId: 'cr-1' }
      })
      expect(
        Cause.squash(
          yield* Effect.flip(
            Effect.sandbox(
              service.recordReview(
                { actorType: 'delegated_agent', actorId: 'agent-1', delegatedByUserId: 'user-1', toolName: 'review' },
                'cr-1',
                { outcome: 'commented', summary: 'diff --git a b' }
              )
            )
          )
        )
      ).toMatchObject({ message: expect.stringContaining('summary') })
      expect(
        Cause.squash(
          yield* Effect.flip(
            Effect.sandbox(
              service.recordReview(actor, 'cr-1', {
                outcome: 'commented',
                summary: 'Review commented safely.',
                providerActionRefs: [
                  { kind: 'provider_comment', provider: 'github', host: 'github.com', externalId: 'comment-1' }
                ]
              })
            )
          )
        )
      ).toMatchObject({ message: expect.stringContaining('provider must match') })
      expect(
        Cause.squash(
          yield* Effect.flip(
            Effect.sandbox(
              service.recordReview(actor, 'cr-1', {
                outcome: 'commented',
                summary: 'Review commented safely.',
                providerActionRefs: [
                  {
                    kind: 'provider_comment',
                    provider: 'gitlab',
                    host: 'gitlab.com',
                    externalId: 'comment-1',
                    url: 'https://github.com/acme/kitman/platform/pull/7'
                  }
                ]
              })
            )
          )
        )
      ).toMatchObject({ message: expect.stringContaining('url host') })
      expect(
        Cause.squash(
          yield* Effect.flip(
            Effect.sandbox(
              service.recordReview(actor, 'cr-1', {
                outcome: 'commented',
                summary: 'Review commented safely.',
                providerActionRefs: [
                  {
                    kind: 'provider_comment',
                    provider: 'gitlab',
                    host: 'gitlab.com',
                    externalId: 'comment-1',
                    url: 'https://user:pass@gitlab.com/acme/kitman/platform/-/merge_requests/7'
                  }
                ]
              })
            )
          )
        )
      ).toMatchObject({ message: expect.stringContaining('credentials') })
    })
  )

  it.effect('computes bounded exponential backoff for repeated reconciliation failures', () =>
    Effect.sync(() => {
      expect(reconcileBackoffDelayMs(1)).toBe(120_000)
      expect(reconcileBackoffDelayMs(2)).toBe(240_000)
      expect(reconcileBackoffDelayMs(3)).toBe(480_000)
      expect(reconcileBackoffDelayMs(10)).toBe(6 * 60 * 60 * 1_000)
    })
  )
})
