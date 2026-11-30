import type { Me } from '@kitman/core'
import { describe, expect, test } from 'vitest'
import { buildGlobalSearchGroups, staticGlobalSearchCandidates, type GlobalSearchCandidate } from './global-search'

const admin = {
  actorType: 'human',
  actorId: 'user-1',
  userId: 'user-1',
  credentialType: 'human_session',
  workspaceRole: 'admin'
} satisfies Me

const candidates: GlobalSearchCandidate[] = [
  {
    id: 'task-1',
    kind: 'task',
    title: 'Fix blocked task',
    subtitle: 'High priority',
    to: '/tasks/task-1',
    keywords: ['dependency']
  },
  {
    id: 'runner-1',
    kind: 'runner',
    title: 'Local runner',
    subtitle: 'healthy',
    to: '/runners',
    keywords: ['capacity']
  },
  ...staticGlobalSearchCandidates(true)
]

describe('global search helpers', () => {
  test('groups matching results by product surface', () => {
    expect(buildGlobalSearchGroups({ candidates, query: 'runner', me: admin })).toMatchObject([
      {
        label: 'Runners',
        results: [{ title: 'Local runner' }]
      },
      {
        label: 'Settings',
        results: [{ title: 'Settings' }]
      }
    ])
  })

  test('keeps every result the API matched, so each loaded page adds rows', () => {
    const tasks = Array.from({ length: 30 }, (_, index) => ({
      id: `task-${index}`,
      kind: 'task' as const,
      title: `Task ${index}`,
      subtitle: 'Backlog',
      to: `/work/tasks/PLA-${index}`
    }))

    const groups = buildGlobalSearchGroups({ matched: tasks, candidates, query: 'runner', me: admin })

    expect(groups.map(group => [group.label, group.results.length])).toEqual([
      ['Tasks', 30],
      ['Runners', 1],
      ['Settings', 1]
    ])
  })
})
