import { describe, expect, test } from 'vitest'
import { initiativeRollup } from './index'

describe('Initiative rollup', () => {
  test("weights its Projects' progress by their Task counts and counts its Projects in each health", () => {
    const rollup = initiativeRollup([
      { progress: { completed: 2, total: 4 }, health: 'at_risk' },
      { progress: { completed: 1, total: 1 }, health: 'at_risk' },
      { progress: { completed: 0, total: 0 } }
    ])

    expect(rollup).toEqual({
      progress: { completed: 3, total: 5 },
      health: { off_track: 0, at_risk: 2, on_track: 0, no_update: 1 }
    })
  })

  test('counts each Project once, by its latest health', () => {
    expect(
      initiativeRollup([
        { progress: { completed: 0, total: 3 }, health: 'off_track' },
        { progress: { completed: 3, total: 3 }, health: 'on_track' }
      ]).health
    ).toEqual({ off_track: 1, at_risk: 0, on_track: 1, no_update: 0 })
  })

  test('reports 0 of 0 and no Projects in any health when it groups none', () => {
    expect(initiativeRollup([])).toEqual({
      progress: { completed: 0, total: 0 },
      health: { off_track: 0, at_risk: 0, on_track: 0, no_update: 0 }
    })
  })
})
