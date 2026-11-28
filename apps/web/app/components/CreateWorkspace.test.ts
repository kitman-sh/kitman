import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'

const source = readFileSync(new URL('./CreateWorkspace.vue', import.meta.url), 'utf8')

const dashboard = readFileSync(new URL('../layouts/dashboard.vue', import.meta.url), 'utf8')

describe('Create Workspace', () => {
  test('is offered where a signed-in person has no Workspace', () => {
    expect(dashboard).toContain(`<CreateWorkspace v-if="scopeBoundaryState === 'empty'"`)
  })

  test('asks only for a name, creates the Workspace and opens it', () => {
    expect(source).toContain('label="Create Workspace"')
    expect(source).toContain('.createWorkspace({ name: name.value.trim() })')
    expect(source).toContain('contextSwitcher.switchWorkspace(workspace.id)')
    expect(source).not.toContain('slug')
  })
})
