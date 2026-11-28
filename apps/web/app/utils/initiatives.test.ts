import type { Initiative } from '@kitman-sh/sdk/effect'
import { describe, expect, it } from 'vitest'
import { initiativeCard } from './initiatives'

const growth: Initiative = {
  id: 'growth',
  name: 'Growth',
  status: 'active',
  progress: { completed: 3, total: 5 },
  health: { off_track: 1, at_risk: 0, on_track: 2, no_update: 1 },
  projects: [
    { id: 'launch', name: 'Launch', status: 'active', progress: { completed: 2, total: 4 }, health: 'on_track' },
    { id: 'docs', name: 'Docs', status: 'planned', targetDate: '2026-12-01', progress: { completed: 0, total: 0 } }
  ],
  visibility: 'workspace',
  memberIds: [],
  revision: 1
}

describe('the Initiative card', () => {
  it('fills its meter with the rolled-up progress', () => {
    expect(initiativeCard(growth).meter).toEqual({ value: 60, label: '60%' })
    expect(initiativeCard({ ...growth, progress: { completed: 0, total: 0 } }).meter).toEqual({ value: 0, label: '0%' })
  })

  it('shows health chips off track, then at risk, then on track, leaving out empty counts and Projects with no update', () => {
    expect(initiativeCard(growth).health).toEqual([
      { health: 'off_track', label: '1 off track', color: 'error' },
      { health: 'on_track', label: '2 on track', color: 'success' }
    ])
    expect(
      initiativeCard({ ...growth, health: { off_track: 0, at_risk: 3, on_track: 0, no_update: 0 } }).health
    ).toEqual([{ health: 'at_risk', label: '3 at risk', color: 'warning' }])
  })

  it('gives each Project a row linking to it, with its health in words and its own progress', () => {
    expect(initiativeCard(growth).projects).toEqual([
      {
        id: 'launch',
        name: 'Launch',
        to: '/projects/launch',
        health: { label: 'On track', color: 'success' },
        meter: { value: 50, label: '50%' }
      },
      {
        id: 'docs',
        name: 'Docs',
        to: '/projects/docs',
        health: { label: 'No update', color: 'neutral' },
        meter: { value: 0, label: '0%' },
        targetDate: '2026-12-01'
      }
    ])
  })
})
