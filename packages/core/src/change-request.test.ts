import type * as Schema from 'effect/Schema'
import { guard, jsonSchema } from './schema'
import type { JsonValue } from './runtime-type'
import { describe, expect, test } from 'vitest'
import {
  ChangeRequest,
  ChangeRequestDetail,
  ChangeRequestList,
  ChangeRequestProviderMetadata,
  ChangeRequestProviderRef,
  ChangeRequestStatus,
  ChangeRequestStatuses,
  evaluateChangeRequestReadiness,
  type ChangeRequest as ChangeRequestValue
} from './index'

type SchemaProperties = { readonly [field: string]: JsonValue }

function schemaProperties(schema: Schema.Top) {
  // SAFETY: these contracts are Structs, whose JSON Schema is an object schema.
  return (jsonSchema(schema).properties ?? {}) as SchemaProperties
}

function requiredFields(schema: Schema.Top) {
  // SAFETY: as above.
  return (jsonSchema(schema).required ?? []) as readonly string[]
}

function changeRequest(overrides: Partial<ChangeRequestValue> = {}): ChangeRequestValue {
  const timestamp = new Date('2026-06-01T00:00:00.000Z').toISOString()

  return {
    id: 'cr-1',
    workspaceId: 'ws-1',
    teamId: 'team-1',
    taskIds: ['task-1'],
    stepAttemptId: 'step-attempt-1',
    repoBindingId: 'repo-1',
    provider: 'github',
    host: 'github.com',
    owner: 'acme',
    repositoryName: 'acme',
    providerRepositoryId: 'repository-1',
    url: 'https://github.com/acme/acme/pull/42',
    externalId: '42',
    title: 'Add ChangeRequest core contracts',
    sourceBranch: 'kitman/crw-001',
    targetBranch: 'main',
    status: 'open',
    draft: false,
    providerMetadata: {
      headCommitSha: 'abcdef1',
      baseCommitSha: '1234567',
      labels: ['agent-authored'],
      mergeable: true,
      mergeState: 'clean',
      checkState: 'passing',
      reviewState: 'approved',
      snapshotObservedAt: timestamp,
      reviewObservedAt: timestamp,
      checkObservedAt: timestamp
    },
    lastObservedAt: timestamp,
    createdByActorType: 'agent',
    createdByActorId: 'agent-1',
    createdAt: timestamp,
    updatedAt: timestamp,
    ...overrides
  }
}

describe('ChangeRequest core contracts', () => {
  test('requires every provider and Kitman gate on the current head SHA', () => {
    const item = changeRequest({
      providerMetadata: {
        headCommitSha: 'abcdef1234567890',
        reviewHeadCommitSha: 'abcdef1234567890',
        checkHeadCommitSha: 'abcdef1234567890',
        reviewState: 'approved',
        checkState: 'success',
        mergeable: true,
        mergeState: 'clean'
      },
      lastObservedAt: '2026-06-01T11:55:00.000Z'
    })

    const ready = evaluateChangeRequestReadiness({
      changeRequest: item,
      taskAcceptanceCriteria: [['Verified behavior']],
      verificationCommands: ['bun test'],
      reviews: [
        {
          outcome: 'approved',
          reviewerActorType: 'human',
          reviewerActorId: 'reviewer-2',
          headCommitSha: 'abcdef1234567890'
        }
      ],
      connection: { connected: true, credentialConfigured: true, capabilities: ['change_request_read'] },
      now: new Date('2026-06-01T12:00:00.000Z')
    })

    expect(ready).toMatchObject({
      state: 'ready',
      freshness: 'current',
      permissionState: 'ready',
      reasons: [],
      delivery: 'gated'
    })

    const fullAuto = evaluateChangeRequestReadiness({
      changeRequest: item,
      taskAcceptanceCriteria: [['Verified behavior']],
      verificationCommands: ['bun test'],
      reviews: [],
      connection: { connected: true, credentialConfigured: true, capabilities: ['change_request_read'] },
      delivery: 'auto',
      now: new Date('2026-06-01T12:00:00.000Z')
    })

    expect(fullAuto).toMatchObject({ state: 'blocked', delivery: 'auto' })

    const movedHead = evaluateChangeRequestReadiness({
      changeRequest: {
        ...item,
        providerMetadata: { ...item.providerMetadata, headCommitSha: '1111111234567890' }
      },
      taskAcceptanceCriteria: [['Verified behavior']],
      verificationCommands: ['bun test'],
      reviews: [
        {
          outcome: 'approved',
          reviewerActorType: 'human',
          reviewerActorId: 'reviewer-2',
          headCommitSha: 'abcdef1234567890'
        }
      ],
      connection: { connected: true, credentialConfigured: true, capabilities: ['change_request_read'] },
      now: new Date('2026-06-01T12:00:00.000Z')
    })

    expect(movedHead).toMatchObject({
      state: 'blocked',
      gates: { providerChecks: { ready: false }, providerReview: { ready: false }, independence: { ready: false } }
    })
  })

  test('takes a passing pipeline reported for the head only when the forge ran none, from a Team member who is not its author', () => {
    const head = 'abcdef1234567890'

    const operator = { actorType: 'human', actorId: 'operator-1' } as const

    const checks = (
      checkState: string,
      reportedPipeline?: NonNullable<Parameters<typeof evaluateChangeRequestReadiness>[0]['reportedPipeline']>
    ) =>
      evaluateChangeRequestReadiness({
        changeRequest: changeRequest({
          providerMetadata: { headCommitSha: head, checkHeadCommitSha: head, checkState }
        }),
        taskAcceptanceCriteria: [],
        verificationCommands: ['bun test'],
        reviews: [],
        connection: { connected: true, credentialConfigured: true, capabilities: ['change_request_read'] },
        ...(reportedPipeline === undefined ? undefined : { reportedPipeline }),
        now: new Date('2026-06-01T12:00:00.000Z')
      }).gates

    expect(checks('none').providerChecks.ready).toBe(false)
    expect(checks('none', { head, status: 'success', reportedBy: operator })).toMatchObject({
      providerChecks: { ready: true },
      verification: { ready: true }
    })
    expect(
      checks('none', { head: 'ABCDEF1234567890', status: 'success', reportedBy: operator }).providerChecks.ready
    ).toBe(true)
    expect(
      checks('none', { head: '1111111234567890', status: 'success', reportedBy: operator }).providerChecks.ready
    ).toBe(false)
    expect(checks('none', { head, status: 'failed', reportedBy: operator }).providerChecks.ready).toBe(false)

    const author = { actorType: changeRequest().createdByActorType, actorId: changeRequest().createdByActorId }

    expect(checks('none', { head, status: 'success' }).providerChecks.ready).toBe(false)
    expect(checks('none', { head, status: 'success', reportedBy: author }).providerChecks.ready).toBe(false)
    expect(
      checks('none', { head, status: 'success', reportedBy: { actorType: 'agent', actorId: 'runner-agent-1' } })
        .providerChecks.ready
    ).toBe(false)

    const forgeStates = [
      'pending',
      'running',
      'failure',
      'failed',
      'timed_out',
      'action_required',
      'startup_failure',
      'canceled',
      'cancelled',
      'error'
    ]

    expect(
      forgeStates.filter(
        forgeState => checks(forgeState, { head, status: 'success', reportedBy: operator }).providerChecks.ready
      )
    ).toEqual([])
  })

  test("takes as the independent approval a person's or another Run's approval of the head, never its author's", () => {
    const head = 'abcdef1234567890abcdef1234567890abcdef12'
    const author = { actorType: 'agent', actorId: 'run:build-1' } as const

    const independent = (review: {
      readonly reviewerActorType: 'human' | 'delegated_agent' | 'agent'
      readonly reviewerActorId: string
      readonly headCommitSha?: string
      readonly outcome?: string
    }) =>
      evaluateChangeRequestReadiness({
        changeRequest: changeRequest({
          providerMetadata: { headCommitSha: head },
          createdByActorType: author.actorType,
          createdByActorId: author.actorId
        }),
        taskAcceptanceCriteria: [],
        verificationCommands: [],
        reviews: [{ outcome: 'approved', headCommitSha: head, ...review }],
        connection: { connected: true, credentialConfigured: true, capabilities: ['change_request_read'] },
        now: new Date('2026-06-01T12:00:00.000Z')
      }).gates.independence.ready

    expect(independent({ reviewerActorType: 'human', reviewerActorId: 'user-2' })).toBe(true)
    expect(
      independent({ reviewerActorType: 'human', reviewerActorId: 'user-2', headCommitSha: head.toUpperCase() })
    ).toBe(true)
    expect(independent({ reviewerActorType: 'agent', reviewerActorId: 'run:review-1' })).toBe(true)

    // Not of the head, not an approval, by the author, or by an agent or delegated tool no Run vouches for.
    expect(independent({ reviewerActorType: 'human', reviewerActorId: 'user-2', headCommitSha: '1'.repeat(40) })).toBe(
      false
    )
    expect(independent({ reviewerActorType: 'human', reviewerActorId: 'user-2', outcome: 'commented' })).toBe(false)
    expect(independent({ reviewerActorType: author.actorType, reviewerActorId: author.actorId })).toBe(false)
    expect(independent({ reviewerActorType: 'agent', reviewerActorId: 'runner-agent-1' })).toBe(false)
    expect(independent({ reviewerActorType: 'delegated_agent', reviewerActorId: 'tool-1' })).toBe(false)
  })

  test('holds every Task it delivers to its acceptance criteria, and a ChangeRequest with none to none', () => {
    const gate = (taskAcceptanceCriteria: readonly (readonly string[])[]) =>
      evaluateChangeRequestReadiness({
        changeRequest: changeRequest(),
        taskAcceptanceCriteria,
        verificationCommands: ['bun test'],
        reviews: [],
        connection: { connected: true, credentialConfigured: true, capabilities: ['change_request_read'] },
        now: new Date('2026-06-01T12:00:00.000Z')
      }).gates.taskAcceptance.ready

    expect(gate([])).toBe(true)
    expect(gate([['Verified behavior'], ['Docs updated']])).toBe(true)
    expect(gate([['Verified behavior'], []])).toBe(false)
  })

  test('marks draft and overdue observations as not ready', () => {
    const result = evaluateChangeRequestReadiness({
      changeRequest: changeRequest({ draft: true, lastObservedAt: '2026-06-01T11:44:59.000Z' }),
      taskAcceptanceCriteria: [['Verified behavior']],
      verificationCommands: ['bun test'],
      reviews: [],
      connection: { connected: false, credentialConfigured: false, capabilities: [] },
      now: new Date('2026-06-01T12:00:00.000Z')
    })

    expect(result).toMatchObject({ state: 'stale', freshness: 'stale', permissionState: 'missing' })
    expect(result.gates.providerProtection.ready).toBe(false)
  })

  test('defines first-class ChangeRequest record fields and required references', () => {
    const properties = schemaProperties(ChangeRequest)

    expect(Object.keys(properties)).toEqual([
      'id',
      'workspaceId',
      'teamId',
      'taskIds',
      'stepAttemptId',
      'repoBindingId',
      'provider',
      'host',
      'owner',
      'repositoryName',
      'providerRepositoryId',
      'url',
      'externalId',
      'title',
      'sourceBranch',
      'targetBranch',
      'status',
      'draft',
      'providerMetadata',
      'mergeRevision',
      'lastObservedAt',
      'createdByActorType',
      'createdByActorId',
      'createdAt',
      'updatedAt'
    ])
    expect(requiredFields(ChangeRequest)).toEqual(
      expect.arrayContaining([
        'id',
        'workspaceId',
        'taskIds',
        'repoBindingId',
        'provider',
        'host',
        'owner',
        'repositoryName',
        'providerRepositoryId',
        'url',
        'externalId',
        'title',
        'sourceBranch',
        'targetBranch',
        'status',
        'draft',
        'lastObservedAt',
        'createdByActorType',
        'createdByActorId',
        'createdAt',
        'updatedAt'
      ])
    )
    expect(requiredFields(ChangeRequest)).not.toContain('teamId')
    expect(requiredFields(ChangeRequest)).not.toContain('providerMetadata')
    expect(requiredFields(ChangeRequest)).not.toContain('stepAttemptId')

    for (const field of ['rawDiff', 'diff', 'rawSource', 'source', 'comments', 'rawLog', 'logs', 'token']) {
      expect(Object.keys(properties)).not.toContain(field)
    }
  })

  test('defines the ChangeRequest status enum values', () => {
    const validator = guard(ChangeRequestStatus)

    expect(ChangeRequestStatuses).toEqual(['draft', 'open', 'closed', 'merged'])
    expect(validator('draft')).toBe(true)
    expect(validator('open')).toBe(true)
    expect(validator('closed')).toBe(true)
    expect(validator('merged')).toBe(true)
    expect(validator('changes_requested')).toBe(false)
  })

  test('relates a ChangeRequest to any number of Tasks, none included', () => {
    const validator = guard(ChangeRequest)

    expect(validator(changeRequest({ taskIds: [] }))).toBe(true)
    expect(validator(changeRequest({ taskIds: ['task-1', 'task-2'] }))).toBe(true)
  })

  test('defines provider refs and safe provider metadata without raw provider content', () => {
    const refValidator = guard(ChangeRequestProviderRef)
    const metadataValidator = guard(ChangeRequestProviderMetadata)

    expect(requiredFields(ChangeRequestProviderRef)).toEqual([
      'provider',
      'host',
      'owner',
      'repositoryName',
      'providerRepositoryId',
      'url',
      'externalId'
    ])
    expect(Object.keys(schemaProperties(ChangeRequestProviderRef))).toEqual([
      'provider',
      'host',
      'owner',
      'repositoryName',
      'providerRepositoryId',
      'url',
      'externalId'
    ])
    expect(Object.keys(schemaProperties(ChangeRequestProviderMetadata))).toEqual([
      'headCommitSha',
      'baseCommitSha',
      'bodyDigest',
      'labels',
      'mergeable',
      'conflicts',
      'forked',
      'mergeState',
      'checkState',
      'reviewState',
      'reviewHeadCommitSha',
      'checkHeadCommitSha',
      'snapshotObservedAt',
      'reviewObservedAt',
      'checkObservedAt',
      'reconciliationState'
    ])
    expect(
      refValidator({
        provider: 'github',
        host: 'github.com',
        owner: 'acme',
        repositoryName: 'acme',
        providerRepositoryId: 'repository-1',
        url: 'https://github.com/acme/acme/pull/42',
        externalId: '42'
      })
    ).toBe(true)

    for (const provider of ['bitbucket', 'azure-devops', 'gitea'])
      expect(
        refValidator({
          provider,
          host: 'forge.example',
          owner: 'acme',
          repositoryName: 'acme',
          providerRepositoryId: 'repository-1',
          url: 'https://forge.example/acme/acme/pull-requests/42',
          externalId: '42'
        })
      ).toBe(true)
    expect(
      refValidator({
        provider: 'sourcehut',
        host: 'git.sr.ht',
        owner: 'acme',
        repositoryName: 'acme',
        providerRepositoryId: 'repository-1',
        url: 'https://git.sr.ht/~acme/acme',
        externalId: '42'
      })
    ).toBe(false)
    expect(
      refValidator({
        provider: 'github',
        host: 'github.com',
        owner: 'acme',
        repositoryName: 'acme',
        providerRepositoryId: 'repository-1',
        url: 'https://github.com/acme/acme/pull/42',
        externalId: '42',
        rawPayload: {}
      })
    ).toBe(false)
    expect(
      metadataValidator({
        headCommitSha: 'abcdef1',
        labels: ['needs-review'],
        mergeable: false,
        checkState: 'pending'
      })
    ).toBe(true)
    expect(metadataValidator({ headCommitSha: 'not a sha' })).toBe(false)
    expect(metadataValidator({ labels: ['provider comment body'] })).toBe(false)
    expect(metadataValidator({ labels: ['ghp_secret'] })).toBe(false)
    expect(metadataValidator({ labels: ['Diff --Git a/file b/file'] })).toBe(false)
    expect(metadataValidator({ labels: ['RAW_LOG'] })).toBe(false)
    expect(metadataValidator({ labels: ['api_key'] })).toBe(false)
    expect(metadataValidator({ labels: ['private-key'] })).toBe(false)
    expect(metadataValidator({ mergeState: 'diff --git a/file b/file' })).toBe(false)
    expect(metadataValidator({ checkState: 'token=abc123' })).toBe(false)
    expect(metadataValidator({ rawDiff: 'diff --git a/file b/file' })).toBe(false)
    expect(metadataValidator({ comments: ['provider comment body'] })).toBe(false)
    expect(metadataValidator({ rawLog: 'terminal output' })).toBe(false)
  })

  test('accepts safe list and detail responses while rejecting raw content fields', () => {
    const recordValidator = guard(ChangeRequest)
    const listValidator = guard(ChangeRequestList)
    const detailValidator = guard(ChangeRequestDetail)
    const { providerMetadata: _providerMetadata, ...withoutProviderMetadata } = changeRequest()

    expect(recordValidator(changeRequest())).toBe(true)
    expect(recordValidator(withoutProviderMetadata)).toBe(true)
    expect(recordValidator({ ...changeRequest(), rawDiff: 'diff --git a/file b/file' })).toBe(false)
    expect(recordValidator({ ...changeRequest(), providerMetadata: { rawSource: 'export const secret = true' } })).toBe(
      false
    )
    expect(listValidator({ items: [changeRequest()], nextCursor: 'cursor-1' })).toBe(true)
    expect(listValidator({ items: [changeRequest()], rawLogs: 'agent logs' })).toBe(false)
    expect(detailValidator({ changeRequest: changeRequest() })).toBe(true)
    expect(detailValidator({ changeRequest: { ...changeRequest(), comments: ['provider comment body'] } })).toBe(false)
  })
})
