import { AtomRegistry } from '@effect/atom-vue'
import type { Memory, Proposal, TranscriptSearchHit } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import { it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { describe, expect, test } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from './kitman-atoms'
import { highlighted, knowledgeProposalsAtom, knowledgeTab, memoryRows, transcriptResults } from './knowledge'

const memory = (overrides: Partial<Memory>): Memory => ({
  id: 'memory-1',
  workspaceId: 'ws-1',
  scopeType: 'team',
  scopeId: 'team-1',
  kind: 'rule',
  content: 'Use TestClock in timing tests',
  status: 'accepted',
  confidence: 'medium',
  createdByActorType: 'human',
  createdByActorId: 'ada',
  createdAt: '2026-10-20T10:00:00.000Z',
  updatedAt: '2026-10-20T10:00:00.000Z',
  ...overrides
})

const names = {
  person: (id: string) => ({ ada: 'Ada Lovelace' })[id],
  scope: (scope: Pick<Memory, 'scopeType' | 'scopeId'>) =>
    scope.scopeType === 'team' ? 'kitman/platform' : `${scope.scopeType} ${scope.scopeId}`
}

const hit = (overrides: Partial<TranscriptSearchHit> = {}): TranscriptSearchHit => ({
  runId: 'run-1',
  loop: 'build',
  task: { id: 'task-1', key: 'KIT-142', title: 'Fix the timing test' },
  stepAttemptId: 'attempt-2',
  node: 'fix-1',
  step: 'fix',
  attempt: 2,
  agent: 'builder',
  ranAt: '2026-10-25T14:25:00.000Z',
  sequence: 7,
  matches: 3,
  excerpt: 'The Timing test flaked again',
  ...overrides
})

describe('Knowledge tabs', () => {
  test('open on Memory, and on the tab the URL names', () => {
    expect(knowledgeTab({})).toBe('memory')
    expect(knowledgeTab({ tab: 'transcripts' })).toBe('transcripts')
    expect(knowledgeTab({ tab: 'context-packs' })).toBe('memory')
  })
})

describe('Memory review', () => {
  test('puts proposals first, newest first, then accepted Memory, each saying where it came from', () => {
    const rows = memoryRows(
      [
        memory({ id: 'known', status: 'accepted' }),
        memory({
          id: 'older',
          status: 'proposed',
          content: 'Seed jitter with a fixed random source',
          createdByActorType: 'agent',
          createdByActorId: 'builder',
          sourceType: 'run',
          sourceId: 'run-9',
          createdAt: '2026-10-21T10:00:00.000Z'
        }),
        memory({ id: 'newer', status: 'proposed', createdByActorId: 'grace', createdAt: '2026-10-22T10:00:00.000Z' })
      ],
      names
    )

    expect(rows.map(row => [row.id, row.from, row.run])).toEqual([
      ['newer', 'Proposed by someone', undefined],
      ['older', 'Proposed by an agent in a Run', '/runs/run-9'],
      ['known', 'Added by Ada Lovelace', undefined]
    ])
    expect(rows.map(row => row.scope)).toEqual(['kitman/platform', 'kitman/platform', 'kitman/platform'])
  })

  test('names each review action with the Memory it acts on, and offers none on accepted Memory', () => {
    const [proposed, accepted] = memoryRows(
      [
        memory({ id: 'p', status: 'proposed', content: `Never retry ${'a very long sentence '.repeat(6)}` }),
        memory({ id: 'a', status: 'accepted' })
      ],
      names
    )

    expect(proposed?.actions).toEqual({
      accept: 'Accept Memory: Never retry a very long sentence a very long sentence a…',
      edit: 'Edit Memory: Never retry a very long sentence a very long sentence a…',
      reject: 'Reject Memory: Never retry a very long sentence a very long sentence a…'
    })
    expect(accepted?.actions).toBeUndefined()
  })

  test('narrows to one scope, each Memory named for what it is about', () => {
    const remembered = [
      memory({ id: 'everyone', scopeType: 'workspace', scopeId: 'ws-1' }),
      memory({ id: 'web-repo', scopeType: 'repository', scopeId: 'repo-1' }),
      memory({ id: 'build', scopeType: 'loop', scopeId: 'build' }),
      memory({ id: 'team', scopeType: 'team', scopeId: 'team-1' })
    ]

    expect(memoryRows(remembered, names, 'repository').map(row => [row.id, row.scope])).toEqual([
      ['web-repo', 'repository repo-1']
    ])
    expect(memoryRows(remembered, names, 'loop').map(row => row.id)).toEqual(['build'])
    expect(memoryRows(remembered, names).map(row => row.id)).toEqual(['everyone', 'web-repo', 'build', 'team'])
  })
})

describe('Memory owners', () => {
  test('offers a move only for Memory of the Workspace or a Team, naming its Team', () => {
    const rows = memoryRows(
      [
        memory({ id: 'workspace', scopeType: 'workspace', scopeId: 'ws-1', createdAt: '2026-10-23T10:00:00.000Z' }),
        memory({ id: 'team', createdAt: '2026-10-22T10:00:00.000Z' }),
        memory({ id: 'task', scopeType: 'task', scopeId: 'task-1' })
      ],
      names
    )

    expect(rows.map(row => [row.id, row.owner])).toEqual([
      ['workspace', { team: undefined }],
      ['team', { team: 'team-1' }],
      ['task', undefined]
    ])
  })
})

describe('Transcript search', () => {
  test('announces how many Transcripts match, and opens each Run page at its matching entry', () => {
    const results = transcriptResults({ total: 3, items: [hit(), hit({ task: undefined, attempt: 1 })] }, 'timing')

    expect(results.announcement).toBe('3 Transcripts mention “timing”. Showing the newest 2.')
    expect(results.rows.map(row => [row.title, row.to])).toEqual([
      ['KIT-142 · fix, attempt 2', '/runs/run-1?step=fix-1&attempt=attempt-2&at=7'],
      ['build · fix', '/runs/run-1?step=fix-1&attempt=attempt-2&at=7']
    ])
    expect(results.rows[0]?.facts).toEqual(['builder', '3 matches'])
  })

  test('says when nothing matches', () => {
    expect(transcriptResults({ total: 0, items: [] }, 'flaky').announcement).toBe('No Transcripts mention “flaky”.')
    expect(transcriptResults({ total: 1, items: [hit()] }, 'flaky').announcement).toBe('1 Transcript mentions “flaky”.')
  })

  test('marks every match in an excerpt whatever its case', () => {
    expect(highlighted('The Timing test, the timing', 'timing')).toEqual([
      { text: 'The ', match: false },
      { text: 'Timing', match: true },
      { text: ' test, the ', match: false },
      { text: 'timing', match: true }
    ])
  })
})

const proposal = (id: string, createdAt: string, teamId?: string): Proposal => ({
  id,
  workspaceId: 'ws-1',
  ...(teamId === undefined ? undefined : { teamId }),
  target: { type: 'task' },
  title: `Proposal ${id}`,
  summary: 'A new Task.',
  status: 'proposed',
  riskLevel: 'low',
  approvalPolicy: {
    mode: 'require_other_team_member',
    requireDifferentApprover: false,
    autonomousAgentApprovalAllowed: false,
    deniedViolationCodes: []
  },
  proposedByActorType: 'agent',
  proposedByActorId: 'run:run-1',
  createdAt,
  updatedAt: createdAt
})

describe('Knowledge Proposals', () => {
  const read = (teamId: string) =>
    Effect.gen(function* () {
      const asked: string[] = []

      const fetchFake = (input: RequestInfo | URL) => {
        const url = new URL(input instanceof Request ? input.url : input)

        asked.push(url.pathname)

        const items = url.pathname.endsWith('/workspaces/ws-1/proposals')
          ? [proposal('retrospective', '2026-10-24T09:00:00.000Z')]
          : [proposal('team', '2026-10-25T09:00:00.000Z', 'team-1')]

        return Promise.resolve(new Response(encodeJsonStringSync({ items })))
      }

      const registry = AtomRegistry.make({
        initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
      })

      const shown = yield* AtomRegistry.getResult(registry, knowledgeProposalsAtom('ws-1')(teamId), {
        suspendOnWaiting: true
      })

      return { asked, ids: shown.items.map(item => item.id) }
    })

  it.effect("shows a Retrospective's Task Proposals, which belong to no Team, before a Team is chosen", () =>
    Effect.gen(function* () {
      expect(yield* read('')).toEqual({ asked: ['/v1/workspaces/ws-1/proposals'], ids: ['retrospective'] })
    })
  )

  it.effect("adds the chosen Team's Proposals, newest first", () =>
    Effect.gen(function* () {
      expect((yield* read('team-1')).ids).toEqual(['team', 'retrospective'])
    })
  )
})
