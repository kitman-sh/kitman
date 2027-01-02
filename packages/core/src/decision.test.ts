import * as Schema from 'effect/Schema'
import { guard } from './schema'
import { describe, expect, test } from 'vitest'
import {
  Decision,
  DecisionChange,
  DecisionChangeOperations,
  DecisionKinds,
  DecisionScopeTypes,
  DecisionStatuses,
  PmAnswerKinds,
  recordsDecision,
  type DecisionChosenBy,
  type DecisionKind,
  type Precedent
} from './index'

const baseDecision = {
  id: 'decision-1',
  workspaceId: 'workspace-1',
  scopeType: 'mission' as const,
  scopeId: 'mission-1',
  title: 'Which branch should the release land on?',
  status: 'active' as const,
  decision: 'Integration branch',
  rationale: 'Matches Mission policy.',
  alternatives: [],
  consequences: [],
  questionId: 'question-1',
  choice: { optionId: 'integration', label: 'Integration branch' },
  chosenBy: { person: 'user-1' } as const,
  writeBacks: [],
  approvedByActorType: 'human' as const,
  approvedByActorId: 'user-1',
  createdAt: '2026-06-08T12:00:00.000Z',
  updatedAt: '2026-06-08T12:00:00.000Z'
}

describe('Decision contracts', () => {
  test('defines first-class durable Decision records', () => {
    const validator = guard(Decision)

    expect(DecisionStatuses).toEqual(['active', 'superseded', 'deprecated'])
    expect(DecisionScopeTypes).toContain('mission')
    expect(DecisionScopeTypes).toContain('vision')
    expect(PmAnswerKinds).toEqual(['routine', 'taste'])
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

  test('decodes every Precedent variant, every DecisionKind, and every chosenBy, and refuses unknown Precedent', () => {
    const decode = Schema.decodeUnknownSync(Decision)

    const precedents: readonly Precedent[] = [
      { decision: 'decision-prior' },
      { tasteMemory: 'memory-1' },
      { guide: { repoBindingId: 'repo-1', path: 'docs/ui.md', section: 'Buttons' } },
      { mission: { missionId: 'mission-1', part: 'problem' } },
      { mission: { missionId: 'mission-1', part: 'promise' } },
      { mission: { missionId: 'mission-1', part: 'scope' } }
    ]

    for (const precedent of precedents) {
      expect(decode({ ...baseDecision, precedent }).precedent).toEqual(precedent)
    }

    const kinds: readonly DecisionKind[] = [
      'mission_scope',
      'irreversible',
      'person_approval',
      'deadline',
      'taste',
      'direction',
      'routine'
    ]

    expect(new Set(DecisionKinds)).toEqual(new Set(kinds))

    for (const kind of kinds) {
      expect(decode({ ...baseDecision, kind }).kind).toBe(kind)
    }

    const choosers: readonly DecisionChosenBy[] = [
      { person: 'user-1' },
      { pm: { runId: 'pm-run-1' } },
      { pm: { runId: 'pm-run-1', level: 'mission' } },
      { pm: { runId: 'pm-run-1', level: 'vision' } },
      { unanswered: true },
      { auto: true }
    ]

    for (const chosenBy of choosers) {
      expect(decode({ ...baseDecision, chosenBy }).chosenBy).toEqual(chosenBy)
    }

    expect(decode({ ...baseDecision, replacesDecisionId: 'decision-0' }).replacesDecisionId).toBe('decision-0')
    expect(decode({ ...baseDecision, choice: { label: 'Drafted answer' } }).choice).toEqual({
      label: 'Drafted answer'
    })

    const unknownPrecedents = [
      { adr: '0121' },
      { decision: '' },
      { guide: { repoBindingId: 'repo-1', path: 'docs/ui.md' } },
      { mission: { missionId: 'mission-1', part: 'target_date' } }
    ]

    for (const precedent of unknownPrecedents) {
      expect(() => decode({ ...baseDecision, precedent })).toThrow(/.+/u)
    }
  })

  test('skips recording Decisions for Questions carrying an overturns marker', () => {
    expect(recordsDecision({})).toBe(true)
    expect(recordsDecision({ overturns: undefined })).toBe(true)
    expect(recordsDecision({ overturns: null })).toBe(true)
    expect(recordsDecision({ overturns: 'decision-1' })).toBe(false)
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
