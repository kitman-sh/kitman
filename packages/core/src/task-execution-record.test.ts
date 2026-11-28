import { guard } from './schema'
import { describe, expect, test } from 'vitest'
import { TaskExecutionRecord, TaskExecutionRecordEntryKinds } from './task-execution-record'

function requiredItem<T>(items: readonly T[], label: string): T {
  const item = items[0]

  if (item === undefined) throw new Error(`Missing test fixture item: ${label}`)

  return item
}

describe('Task execution record contract', () => {
  test('defines the canonical safe execution entry kinds', () => {
    expect(TaskExecutionRecordEntryKinds).toEqual([
      'session',
      'run',
      'step_attempt',
      'question',
      'task_thread_entry',
      'artefact',
      'task_action'
    ])
  })

  test('rejects raw content fields on thread evidence', () => {
    const validator = guard(TaskExecutionRecord)

    const threadEntry = {
      id: 'thread-1',
      kind: 'note',
      createdAt: '2026-08-03T00:00:00.000Z'
    } as const

    const record = {
      taskId: 'task-1',
      items: [
        {
          id: 'thread-1',
          taskId: 'task-1',
          occurredAt: '2026-08-03T00:00:00.000Z',
          kind: 'task_thread_entry',
          threadEntry
        }
      ],
      pageInfo: { limit: 20, hasNextPage: false },
      freshness: { generatedAt: '2026-08-03T00:00:00.000Z', isComplete: true, redactedEntryCount: 0 }
    }

    expect(validator(record)).toBe(true)
    expect(
      validator({
        ...record,
        items: [
          {
            ...requiredItem(record.items, 'thread entry'),
            threadEntry: { ...threadEntry, content: 'do not expose raw task content' }
          }
        ]
      })
    ).toBe(false)
  })

  test('rejects prompts, answers, and runtime metadata from execution entries', () => {
    const validator = guard(TaskExecutionRecord)

    const record = {
      taskId: 'task-1',
      items: [
        {
          id: 'question-1',
          taskId: 'task-1',
          occurredAt: '2026-08-03T00:00:00.000Z',
          kind: 'question',
          question: {
            id: 'question-1',
            runId: 'run-1',
            stepKey: 'review',
            status: 'open',
            createdAt: '2026-08-03T00:00:00.000Z',
            updatedAt: '2026-08-03T00:00:00.000Z'
          }
        }
      ],
      pageInfo: { limit: 20, hasNextPage: false },
      freshness: { generatedAt: '2026-08-03T00:00:00.000Z', isComplete: true, redactedEntryCount: 0 }
    }

    expect(validator(record)).toBe(true)
    expect(
      validator({
        ...record,
        items: [
          {
            ...requiredItem(record.items, 'loop question'),
            question: {
              ...requiredItem(record.items, 'loop question').question,
              prompt: 'do not expose raw prompts'
            }
          }
        ]
      })
    ).toBe(false)
  })

  test('exposes only the frozen safe input manifest for step provenance', () => {
    const validator = guard(TaskExecutionRecord)

    const attempt = {
      id: 'attempt-1',
      sessionId: 'session-1',
      runId: 'run-1',
      stepSnapshotId: 'snapshot-1',
      stepKey: 'implement',
      sequence: 0,
      attempt: 1,
      status: 'pending',
      inputManifest: {
        manifestVersion: 1,
        assembledAt: '2026-08-03T00:00:00.000Z',
        entries: [
          {
            kind: 'context_pack',
            sourceId: 'context-pack-1',
            sourceScope: { kind: 'task', id: 'task-1' },
            inclusionReason: 'Task execution context',
            resolvedAt: '2026-08-03T00:00:00.000Z',
            appliedToStepKey: 'implement',
            availability: { kind: 'available', inspectRef: { kind: 'context_pack', id: 'context-pack-1' } },
            sourceVersion: '1'
          }
        ]
      },
      execution: {},
      reviewEvidence: [],
      createdAt: '2026-08-03T00:00:00.000Z',
      updatedAt: '2026-08-03T00:00:00.000Z'
    }

    const record = {
      taskId: 'task-1',
      items: [
        {
          id: 'attempt-1',
          taskId: 'task-1',
          occurredAt: '2026-08-03T00:00:00.000Z',
          kind: 'step_attempt',
          stepAttempt: attempt
        }
      ],
      pageInfo: { limit: 20, hasNextPage: false },
      freshness: { generatedAt: '2026-08-03T00:00:00.000Z', isComplete: true, redactedEntryCount: 0 }
    }

    expect(validator(record)).toBe(true)
    expect(
      validator({
        ...record,
        items: [
          {
            ...requiredItem(record.items, 'step attempt'),
            stepAttempt: {
              ...attempt,
              output: {
                summary: 'Sandbox completed.',
                refs: [],
                metadata: {
                  runtime: {
                    kind: 'runtime_execution',
                    sandbox: 'docker@1',
                    selectedCapabilities: 'filesystem_isolation,network_isolation',
                    policyHash: 'a'.repeat(64),
                    materializingAt: '2026-08-03T00:00:01.000Z',
                    teardownAt: '2026-08-03T00:01:00.000Z'
                  }
                }
              }
            }
          }
        ]
      })
    ).toBe(true)
    expect(
      validator({
        ...record,
        items: [
          {
            ...requiredItem(record.items, 'step attempt'),
            stepAttempt: { ...attempt, inputManifest: { ...attempt.inputManifest, content: 'protected' } }
          }
        ]
      })
    ).toBe(false)
  })

  test('keeps task actions linkable without exposing audit metadata', () => {
    const validator = guard(TaskExecutionRecord)

    const record = {
      taskId: 'task-1',
      items: [
        {
          id: 'task-action-1',
          taskId: 'task-1',
          occurredAt: '2026-08-03T00:00:00.000Z',
          kind: 'task_action',
          taskAction: { id: 'audit-1', action: 'task_updated', actorType: 'human', actorId: 'user-1' }
        }
      ],
      pageInfo: { limit: 20, hasNextPage: false },
      freshness: { generatedAt: '2026-08-03T00:00:00.000Z', isComplete: true, redactedEntryCount: 0 }
    }

    expect(validator(record)).toBe(true)
    expect(
      validator({
        ...record,
        items: [
          {
            ...requiredItem(record.items, 'task action'),
            taskAction: { ...requiredItem(record.items, 'task action').taskAction, metadata: { protected: true } }
          }
        ]
      })
    ).toBe(false)
  })

  test('allows only identifier links between canonical execution evidence', () => {
    const validator = guard(TaskExecutionRecord)

    const record = {
      taskId: 'task-1',
      items: [
        {
          id: 'attempt-1',
          taskId: 'task-1',
          occurredAt: '2026-08-03T00:00:00.000Z',
          links: {
            sessionId: 'session-1',
            runId: 'run-1',
            stepAttemptId: 'attempt-1',
            questionId: 'question-1',
            taskThreadEntryId: 'thread-1',
            artefactId: 'artefact-1',
            taskActionId: 'audit-1'
          },
          kind: 'task_action',
          taskAction: { id: 'audit-1', action: 'task_updated', actorType: 'human', actorId: 'user-1' }
        }
      ],
      pageInfo: { limit: 20, hasNextPage: false },
      freshness: { generatedAt: '2026-08-03T00:00:00.000Z', isComplete: true, redactedEntryCount: 0 }
    }

    expect(validator(record)).toBe(true)
    expect(
      validator({
        ...record,
        items: [
          {
            ...requiredItem(record.items, 'task action links'),
            links: { ...requiredItem(record.items, 'task action links').links, rawTranscript: 'protected' }
          }
        ]
      })
    ).toBe(false)
  })
})
