import { describe, expect, test } from 'vitest'
import { getTableConfig } from 'drizzle-orm/pg-core'
import { teamDeliverySettings, tasks } from './kitman'

describe('TaskKey and Team delivery persistence', () => {
  test('enforces one immutable-looking TaskKey namespace per Workspace', () => {
    const indexes = getTableConfig(tasks).indexes
    expect(indexes.find(index => index.config.name === 'tasks_workspace_task_key_uidx')?.config.unique).toBe(true)
  })

  test('persists one delivery settings record per Team', () => {
    expect(teamDeliverySettings.teamId.primary).toBe(true)
  })
})
