import { describe, expect, test } from 'vitest'
import { teamChange } from './team-settings'

const team = { name: 'Platform', key: 'PLT', description: 'Builds things', visibility: 'workspace' as const }

describe('Team settings', () => {
  test('sends only what changed, a closed Team as private', () => {
    expect(teamChange(team, { ...team, name: ' Platform ', visibility: 'private' })).toEqual({ visibility: 'private' })
    expect(teamChange({ ...team, visibility: 'private' }, team)).toEqual({ visibility: 'workspace' })
    expect(teamChange(team, { ...team, key: 'PLA', description: '' })).toEqual({ key: 'PLA', description: '' })
    expect(teamChange(team, team)).toEqual({})
  })
})
