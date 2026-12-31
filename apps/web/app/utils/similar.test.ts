import type { SimilarItem, SimilarResult } from '@kitman/core'
import { describe, expect, test } from 'vitest'
import { similarResultRow } from './command-palette'
import {
  dedupeRelatedItems,
  hasSearchWords,
  mergeSimilarPages,
  RelatedWorkGroupLabel,
  similarOwnerLabel
} from './similar'

const teams = [{ id: 'team-1', name: 'Platform' }]

const taskItem: SimilarItem = {
  kind: 'task',
  id: 'task-1',
  title: 'Retry webhook deliveries',
  owner: { kind: 'team', teamId: 'team-1' },
  link: '/work/tasks/PLA-142',
  matchedBy: 'both',
  rank: 1
}

const memoryItem: SimilarItem = {
  kind: 'memory',
  id: 'mem-1',
  title: 'Always verify webhook signatures before retrying.',
  owner: { kind: 'workspace' },
  link: '/knowledge?tab=memory#memory-mem-1',
  matchedBy: 'vector',
  rank: 2
}

const decisionItem: SimilarItem = {
  kind: 'decision',
  id: 'dec-1',
  title: 'Use exponential backoff for webhooks',
  owner: { kind: 'team', teamId: 'team-2' },
  link: '/knowledge?tab=decisions#decision-dec-1',
  matchedBy: 'lexical',
  rank: 3
}

describe('similar helpers', () => {
  test('detects whether a query has words', () => {
    expect(hasSearchWords('')).toBe(false)
    expect(hasSearchWords('   ')).toBe(false)
    expect(hasSearchWords('... --- !?')).toBe(false)
    expect(hasSearchWords('PLA-142')).toBe(true)
    expect(hasSearchWords('retry webhooks')).toBe(true)
  })

  test('labels owners using Team names or Workspace', () => {
    expect(similarOwnerLabel({ kind: 'workspace' }, teams)).toBe('Workspace')
    expect(similarOwnerLabel({ kind: 'team', teamId: 'team-1' }, teams)).toBe('Platform')
    expect(similarOwnerLabel({ kind: 'team', teamId: 'team-missing' }, teams)).toBe('Team')
  })

  test('merges paged results and keeps the latest mode and cursor metadata', () => {
    const first: SimilarResult = {
      items: [taskItem, memoryItem],
      mode: 'hybrid',
      pageInfo: { limit: 24, hasNextPage: true, nextCursor: 'cursor-1' }
    }

    const second: SimilarResult = {
      items: [memoryItem, decisionItem],
      mode: 'lexical_only',
      lexicalReason: 'timed_out',
      pageInfo: { limit: 24, hasNextPage: false }
    }

    expect(mergeSimilarPages([first, second])).toEqual({
      items: [taskItem, memoryItem, decisionItem],
      mode: 'lexical_only',
      lexicalReason: 'timed_out',
      pageInfo: { limit: 24, hasNextPage: false }
    })
  })

  test('dedupes Tasks already present in navigation results by id or link', () => {
    const byLink: SimilarItem = { ...taskItem, id: 'task-other', link: '/work/tasks/PLA-142' }
    const distinct: SimilarItem = { ...taskItem, id: 'task-2', link: '/work/tasks/PLA-200' }

    expect(
      dedupeRelatedItems(
        [taskItem, byLink, distinct, memoryItem, decisionItem],
        new Set(['task-1']),
        new Set(['/work/tasks/PLA-142'])
      )
    ).toEqual([distinct, memoryItem, decisionItem])
  })

  test('builds a Related work palette row with kind, title, and owner', () => {
    expect(similarResultRow(taskItem, teams)).toEqual({
      id: 'similar:task:task-1',
      group: RelatedWorkGroupLabel,
      label: 'Retry webhook deliveries',
      detail: 'Task · Platform',
      icon: 'i-lucide-circle-dot',
      keys: [],
      run: { kind: 'go', to: '/work/tasks/PLA-142' }
    })
    expect(similarResultRow(memoryItem, teams).detail).toBe('Memory · Workspace')
    expect(similarResultRow(decisionItem, teams).detail).toBe('Decision · Team')
  })
})
