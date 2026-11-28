import { describe, expect, test } from '@effect/vitest'
import { publicOperationDescriptors } from '@kitman-sh/sdk/operations'
import { findCodeModeSkill, renderSkillsIndex } from './code-mode-skills'
import { readDoc } from './docs/docs-search'

describe('scope-tasks', () => {
  test('is listed beside execute', () => {
    expect(renderSkillsIndex()).toContain('- `execute`')
    expect(renderSkillsIndex()).toContain('- `scope-tasks`')
  })

  test('returns how to scope a Task, as the docs have it', () => {
    const body = findCodeModeSkill('scope-tasks')?.body ?? ''
    const guide = readDoc({ path: 'scope-tasks' })

    for (const rule of ['one Promise', '200k', 'Out of scope', 'line numbers', 'blockers', 'File Tasks'])
      expect(body).toContain(rule)
    expect('text' in guide && body.includes(guide.text)).toBe(true)
  })

  test('is what creating a Task points to', () => {
    const create = publicOperationDescriptors.find(
      ({ namespacePath }) => namespacePath.join('.') === 'teamTasks.create'
    )

    expect(create?.summary).toContain("skills({ name: 'scope-tasks' })")
  })
})
