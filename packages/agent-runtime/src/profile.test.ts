import { describe, expect, test } from '@effect/vitest'
import { listBuiltInLaunchProfiles } from './profile'

describe('launch profiles', () => {
  test('lists the built-in harnesses with Pi still unverified', () => {
    expect(listBuiltInLaunchProfiles().map(profile => [profile.id, profile.command])).toEqual([
      ['opencode', 'opencode'],
      ['claude-code', 'claude'],
      ['codex', 'codex'],
      ['pi', 'pi']
    ])
    expect(listBuiltInLaunchProfiles().find(profile => profile.id === 'pi')?.verification.invocation).toBe('unverified')
  })
})
