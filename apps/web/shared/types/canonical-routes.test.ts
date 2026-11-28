import { describe, expect, test } from 'vitest'
import { taskPath } from './canonical-routes'

describe('canonical routes', () => {
  test('sends a Task to its own page, by id or key', () => {
    expect(taskPath('ENG-1')).toBe('/work/tasks/ENG-1')
    expect(taskPath('task/part?view')).toBe('/work/tasks/task%2Fpart%3Fview')
  })
})
