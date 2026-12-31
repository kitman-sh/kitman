import { shownMissionStatus } from '@kitman/core/mission-status.test-support'
import type { Vision } from '@kitman-sh/sdk/effect'
import { describe, expect, it } from 'vitest'
import { visionCard } from './visions'

const growth: Vision = {
  id: 'growth',
  name: 'Growth',
  status: 'active',
  progress: { completed: 3, total: 5 },
  health: { off_track: 1, at_risk: 0, on_track: 2, no_update: 1 },
  projects: [
    {
      id: 'launch',
      name: 'Launch',
      status: 'active',
      progress: { completed: 2, total: 4 },
      health: 'on_track',
      projectedStatus: shownMissionStatus('active', { completed: 2, total: 4 })
    },
    {
      id: 'docs',
      name: 'Docs',
      status: 'planned',
      targetDate: '2026-12-01',
      progress: { completed: 0, total: 0 },
      projectedStatus: shownMissionStatus('planned', { completed: 0, total: 0 })
    }
  ],
  removedVisionLinks: [],
  visibility: 'workspace',
  memberIds: [],
  revision: 1
}

describe('the Vision card', () => {
  it('fills its meter with the rolled-up progress, saying it counts Tasks', () => {
    expect(visionCard(growth).meter).toEqual({ value: 60, label: '60%', counts: '3 of 5 Tasks done' })
    expect(visionCard({ ...growth, progress: { completed: 0, total: 0 } }).meter).toEqual({
      value: 0,
      label: '0%',
      counts: '0 of 0 Tasks done'
    })
  })

  it('shows no meter for a Vision with no Missions', () => {
    expect(visionCard({ ...growth, projects: [], progress: { completed: 0, total: 0 } }).meter).toBeUndefined()
  })

  it('links to its own page', () => {
    expect(visionCard({ ...growth, id: 'growth 2' }).to).toBe('/visions/growth%202')
  })

  it('shows health chips off track, then at risk, then on track, leaving out empty counts and Missions with no update', () => {
    expect(visionCard(growth).health).toEqual([
      { health: 'off_track', label: '1 off track', color: 'error' },
      { health: 'on_track', label: '2 on track', color: 'success' }
    ])
    expect(visionCard({ ...growth, health: { off_track: 0, at_risk: 3, on_track: 0, no_update: 0 } }).health).toEqual([
      { health: 'at_risk', label: '3 at risk', color: 'warning' }
    ])
  })

  it('gives each Mission a row linking to it, with its health in words and its own progress', () => {
    expect(visionCard(growth).projects).toEqual([
      {
        id: 'launch',
        name: 'Launch',
        to: '/missions/launch',
        health: { label: 'On track', color: 'success' },
        meter: { value: 50, label: '50%' }
      },
      {
        id: 'docs',
        name: 'Docs',
        to: '/missions/docs',
        health: { label: 'No update', color: 'neutral' },
        meter: { value: 0, label: '0%' },
        targetDate: '2026-12-01'
      }
    ])
  })
})
