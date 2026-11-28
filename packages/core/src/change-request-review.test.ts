import type * as Schema from 'effect/Schema'
import { guard, jsonSchema } from './schema'
import type { JsonValue } from './runtime-type'
import { describe, expect, test } from 'vitest'
import {
  ChangeRequestReview,
  ChangeRequestReviewDetail,
  ChangeRequestReviewList,
  ChangeRequestReviewOutcome,
  ChangeRequestReviewOutcomes,
  ChangeRequestReviewProviderActionKind,
  ChangeRequestReviewProviderActionKinds,
  ChangeRequestReviewProviderActionRef,
  ChangeRequestReviewSafeMetadata,
  ChangeRequestReviewSafeSummary,
  type ChangeRequestReview as ChangeRequestReviewValue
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

function changeRequestReview(overrides: Partial<ChangeRequestReviewValue> = {}): ChangeRequestReviewValue {
  const timestamp = new Date('2026-06-01T00:00:00.000Z').toISOString()

  return {
    id: 'crr-1',
    workspaceId: 'ws-1',
    teamId: 'team-1',
    changeRequestId: 'cr-1',
    sessionId: 'session-1',
    stepAttemptId: 'step-attempt-1',
    reviewerActorType: 'agent',
    reviewerActorId: 'agent-1',
    outcome: 'changes_requested',
    summary: 'Requested changes because the implementation misses the archive state.',
    providerActionRefs: [
      {
        kind: 'provider_change_request',
        provider: 'github',
        host: 'github.com',
        externalId: 'review-42',
        url: 'https://github.com/acme/acme/pull/42#pullrequestreview-42',
        submittedAt: timestamp,
        metadata: { positionCount: 2, providerState: 'changes_requested' }
      }
    ],
    createdAt: timestamp,
    updatedAt: timestamp,
    ...overrides
  }
}

describe('ChangeRequestReview core contracts', () => {
  test('defines first-class review record fields and required links', () => {
    const properties = schemaProperties(ChangeRequestReview)

    expect(Object.keys(properties)).toEqual([
      'id',
      'workspaceId',
      'teamId',
      'changeRequestId',
      'sessionId',
      'stepAttemptId',
      'reviewerActorType',
      'reviewerActorId',
      'outcome',
      'headCommitSha',
      'summary',
      'providerActionRefs',
      'createdAt',
      'updatedAt'
    ])
    expect(requiredFields(ChangeRequestReview)).toEqual(
      expect.arrayContaining([
        'id',
        'workspaceId',
        'changeRequestId',
        'outcome',
        'summary',
        'providerActionRefs',
        'createdAt',
        'updatedAt'
      ])
    )
    expect(requiredFields(ChangeRequestReview)).not.toContain('teamId')
    expect(requiredFields(ChangeRequestReview)).not.toEqual(
      expect.arrayContaining(['sessionId', 'stepAttemptId', 'reviewerActorType', 'reviewerActorId'])
    )

    for (const field of [
      'rawCode',
      'sourceCode',
      'rawSource',
      'rawDiff',
      'providerPayload',
      'providerCommentBody',
      'rawLog',
      'token'
    ]) {
      expect(Object.keys(properties)).not.toContain(field)
    }
  })

  test('defines review outcome and provider action kind enum values', () => {
    const outcomeValidator = guard(ChangeRequestReviewOutcome)
    const actionKindValidator = guard(ChangeRequestReviewProviderActionKind)

    expect(ChangeRequestReviewOutcomes).toEqual(['approved', 'changes_requested', 'commented', 'needs_human', 'failed'])
    expect(ChangeRequestReviewProviderActionKinds).toEqual([
      'provider_review',
      'provider_comment',
      'provider_approval',
      'provider_change_request'
    ])

    for (const outcome of ChangeRequestReviewOutcomes) expect(outcomeValidator(outcome)).toBe(true)

    for (const kind of ChangeRequestReviewProviderActionKinds) expect(actionKindValidator(kind)).toBe(true)
    expect(outcomeValidator('skipped')).toBe(false)
    expect(actionKindValidator('provider_payload')).toBe(false)
  })

  test('defines provider action refs as safe metadata references only', () => {
    const actionRefValidator = guard(ChangeRequestReviewProviderActionRef)
    const metadataValidator = guard(ChangeRequestReviewSafeMetadata)

    expect(Object.keys(schemaProperties(ChangeRequestReviewProviderActionRef))).toEqual([
      'kind',
      'provider',
      'host',
      'externalId',
      'url',
      'submittedAt',
      'metadata'
    ])
    expect(requiredFields(ChangeRequestReviewProviderActionRef)).toEqual(['kind', 'provider', 'host', 'externalId'])
    expect(
      actionRefValidator({
        kind: 'provider_comment',
        provider: 'github',
        host: 'github.com',
        externalId: 'comment-1',
        url: 'https://github.com/org/repo/pull/1#discussion_r1'
      })
    ).toBe(true)
    expect(
      actionRefValidator({
        kind: 'provider_comment',
        provider: 'gitlab',
        host: 'gitlab.com',
        externalId: 'note-1',
        metadata: { noteCount: 3, providerState: 'commented' }
      })
    ).toBe(true)
    expect(
      actionRefValidator({
        kind: 'provider_comment',
        provider: 'github',
        host: 'github.com',
        externalId: 'diff --git a/file b/file'
      })
    ).toBe(false)
    expect(
      actionRefValidator({
        kind: 'provider_comment',
        provider: 'github',
        host: 'github.com',
        externalId: 'raw provider comment body'
      })
    ).toBe(false)
    expect(
      actionRefValidator({
        kind: 'provider_comment',
        provider: 'github',
        host: 'github.com',
        externalId: 'ghp_secret'
      })
    ).toBe(false)
    expect(
      actionRefValidator({
        kind: 'provider_comment',
        provider: 'github',
        host: 'github.com',
        externalId: 'sk-secretvalue'
      })
    ).toBe(false)
    expect(
      actionRefValidator({
        kind: 'provider_comment',
        provider: 'github',
        host: 'github.com',
        externalId: 'glpat-secret'
      })
    ).toBe(false)
    expect(
      actionRefValidator({
        kind: 'provider_comment',
        provider: 'github',
        host: 'github.com',
        externalId: 'comment-1',
        url: 'https://github.com/org/repo/pull/1?token=ghp_secret'
      })
    ).toBe(false)
    expect(
      actionRefValidator({
        kind: 'provider_comment',
        provider: 'github',
        host: 'github.com',
        externalId: 'comment-1',
        url: 'https://github.com/org/repo/pull/1\ntoken=ghp_secret'
      })
    ).toBe(false)
    expect(
      actionRefValidator({
        kind: 'provider_comment',
        provider: 'github',
        host: 'github.com',
        externalId: 'comment-1',
        body: 'provider comment body'
      })
    ).toBe(false)
    expect(
      actionRefValidator({
        kind: 'provider_review',
        provider: 'github',
        host: 'github.com',
        externalId: 'review-1',
        rawPayload: { state: 'approved' }
      })
    ).toBe(false)
    expect(
      actionRefValidator({
        kind: 'provider_comment',
        provider: 'github',
        host: 'github.com',
        externalId: 'comment-1',
        metadata: { providerCommentBody: 'raw provider comment body' }
      })
    ).toBe(false)
    expect(
      actionRefValidator({
        kind: 'provider_comment',
        provider: 'github',
        host: 'github.com',
        externalId: 'comment-1',
        metadata: { rawCode: 'export const leak = true' }
      })
    ).toBe(false)
    expect(
      actionRefValidator({
        kind: 'provider_comment',
        provider: 'github',
        host: 'github.com',
        externalId: 'comment-1',
        metadata: { body: 'raw provider comment text from GitHub' }
      })
    ).toBe(false)
    expect(metadataValidator({ providerState: 'approved', threadCount: 4, blocking: false })).toBe(true)
    expect(metadataValidator({ rawDiff: 'diff --git a/file b/file' })).toBe(false)
    expect(metadataValidator({ source: 'export const leak = true' })).toBe(false)
    expect(metadataValidator({ comments: ['provider comment body'] })).toBe(false)
    expect(metadataValidator({ rawLog: 'terminal output' })).toBe(false)
    expect(metadataValidator({ providerPayload: { state: 'approved' } })).toBe(false)
    expect(metadataValidator({ token: 'ghp_secret' })).toBe(false)
    expect(metadataValidator({ note: 'Bearer abc.def.ghi' })).toBe(false)
    expect(metadataValidator({ providerState: 'password=hunter2' })).toBe(false)
    expect(metadataValidator({ providerStatus: 'token=abc123' })).toBe(false)
    expect(metadataValidator({ providerState: 'secret=abc123' })).toBe(false)
  })

  test('accepts safe summaries and rejects raw source, diff, log, and secret-like summary text', () => {
    const summaryValidator = guard(ChangeRequestReviewSafeSummary)

    expect(summaryValidator('Approved after verifying the acceptance criteria and tests.')).toBe(true)
    expect(summaryValidator('```ts\nexport const raw = true\n```')).toBe(false)
    expect(summaryValidator('const raw = true;')).toBe(false)
    expect(summaryValidator("def leak(): return open('/etc/passwd').read()")).toBe(false)
    expect(summaryValidator('SELECT * FROM users WHERE id = 1;')).toBe(false)
    expect(summaryValidator('fn main() { println!("hi"); }')).toBe(false)
    expect(summaryValidator('diff --git a/file b/file')).toBe(false)
    expect(summaryValidator('terminal log: stderr shows a failure')).toBe(false)
    expect(summaryValidator('Use token ghp_secret to call provider API.')).toBe(false)
  })

  test('accepts safe review list and detail responses while rejecting raw content fields', () => {
    const recordValidator = guard(ChangeRequestReview)
    const listValidator = guard(ChangeRequestReviewList)
    const detailValidator = guard(ChangeRequestReviewDetail)

    const {
      sessionId: _sessionId,
      stepAttemptId: _stepAttemptId,
      reviewerActorType: _reviewerActorType,
      reviewerActorId: _reviewerActorId,
      ...withoutOptionalLinks
    } = changeRequestReview()

    expect(recordValidator(changeRequestReview())).toBe(true)
    expect(recordValidator(withoutOptionalLinks)).toBe(true)
    expect(recordValidator({ ...changeRequestReview(), rawSource: 'export const leak = true' })).toBe(false)
    expect(recordValidator({ ...changeRequestReview(), sourceCode: 'export const leak = true' })).toBe(false)
    expect(recordValidator({ ...changeRequestReview(), providerPayload: { state: 'approved' } })).toBe(false)
    expect(recordValidator({ ...changeRequestReview(), rawLog: 'terminal output' })).toBe(false)
    expect(recordValidator({ ...changeRequestReview(), secret: 'sk-secretvalue' })).toBe(false)
    expect(
      recordValidator({
        ...changeRequestReview(),
        providerActionRefs: [
          { ...changeRequestReview().providerActionRefs[0], providerCommentBody: 'raw provider comment body' }
        ]
      })
    ).toBe(false)
    expect(listValidator({ items: [changeRequestReview()], nextCursor: 'cursor-1' })).toBe(true)
    expect(listValidator({ items: [changeRequestReview()], rawLogs: 'agent logs' })).toBe(false)
    expect(detailValidator({ changeRequestReview: changeRequestReview() })).toBe(true)
    expect(
      detailValidator({ changeRequestReview: { ...changeRequestReview(), comments: ['provider comment body'] } })
    ).toBe(false)
  })
})
