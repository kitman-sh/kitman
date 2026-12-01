import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'

const source = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')

const emptyStates = (path: string) => source(path).match(/<UEmpty[\s\S]*?\/>/gu) ?? []

describe('empty states with a next step', () => {
  test.each([
    './knowledge/KnowledgeMemory.vue',
    './knowledge/KnowledgeProposals.vue',
    './knowledge/KnowledgeDecisions.vue',
    './knowledge/KnowledgeTranscripts.vue',
    './tasks/MyRuns.vue',
    './tasks/MyTaskList.vue',
    './tasks/SavedViewTasks.vue',
    '../pages/marketplace/index.vue'
  ])('%s offers an action', path => {
    const found = emptyStates(path)

    expect(found).not.toHaveLength(0)

    for (const empty of found) expect(empty).toContain(':actions=')
  })
})
