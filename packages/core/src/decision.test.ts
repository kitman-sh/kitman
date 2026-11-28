import { guard } from './schema'
import { describe, expect, test } from 'vitest'
import { Decision, DecisionChange, DecisionChangeOperations, DecisionStatuses } from './index'

describe('Decision contracts', () => {
  test('defines first-class durable Decision records', () => {
    const validator = guard(Decision)

    expect(DecisionStatuses).toEqual(['active', 'superseded', 'deprecated'])
    expect(
      validator({
        id: 'decision-1',
        workspaceId: 'workspace-1',
        scopeType: 'team',
        scopeId: 'team-1',
        title: 'Use Loop terminology',
        status: 'active',
        decision: 'Use Loop as the canonical automation primitive.',
        rationale: 'Loop describes repeatable orchestration precisely.',
        alternatives: ['Keep prior terminology'],
        consequences: ['Docs and APIs use Loop for new primitives'],
        sourceProposalId: 'proposal-1',
        sourceTaskId: 'task-1',
        approvedByActorType: 'human',
        approvedByActorId: 'user-1',
        createdAt: '2026-06-08T12:00:00.000Z',
        updatedAt: '2026-06-08T12:00:00.000Z'
      })
    ).toBe(true)
  })

  test('defines Decision changes for Proposal payload adapters', () => {
    const validator = guard(DecisionChange)

    expect(DecisionChangeOperations).toEqual(['create', 'update', 'supersede', 'deprecate'])
    expect(
      validator({
        operation: 'supersede',
        decisionId: 'decision-1',
        expectedStatus: 'active',
        decision: {
          title: 'Use ContextPack layers',
          decision: 'ContextPacks are layered launch context plus references.',
          rationale: 'Agents need bounded launch context with retrieval references.',
          alternatives: ['Inline all context'],
          consequences: ['ContextPack generation stores structured included IDs']
        }
      })
    ).toBe(true)
  })
})
