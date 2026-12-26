import { describe, expect, it } from 'vitest'
import * as Schema from 'effect/Schema'
import {
  closesScope,
  releasesOn,
  ReleaseTriggerUpdate,
  releaseVersion,
  resolveReleaseTrigger,
  withMissionFallback
} from './release-trigger'

describe('resolveReleaseTrigger', () => {
  it('takes the most specific layer that sets one', () => {
    expect(resolveReleaseTrigger({ mission: 'mission', team: 'milestone', workspace: 'merge' })).toEqual({
      trigger: 'mission',
      layer: 'mission'
    })
    expect(resolveReleaseTrigger({ mission: null, team: 'milestone', workspace: 'merge' })).toEqual({
      trigger: 'milestone',
      layer: 'team'
    })
    expect(resolveReleaseTrigger({ run: 'merge', mission: 'milestone', team: 'mission' })).toEqual({
      trigger: 'merge',
      layer: 'run'
    })
  })

  it('falls back to the Workspace, which releases on each merge until it says otherwise', () => {
    expect(resolveReleaseTrigger({})).toEqual({ trigger: 'merge', layer: 'workspace' })
    expect(resolveReleaseTrigger({ workspace: 'mission' })).toEqual({ trigger: 'mission', layer: 'workspace' })
  })
})

describe('withMissionFallback', () => {
  it('releases a Task in no Project on merge under a milestone or project trigger, keeping what was set', () => {
    const fellBack = withMissionFallback({ trigger: 'milestone', layer: 'workspace' }, false)

    expect(fellBack).toEqual({
      trigger: 'milestone',
      layer: 'workspace',
      fallback: { trigger: 'merge', reason: 'no_mission' }
    })
    expect(releasesOn(fellBack)).toBe('merge')
    expect(releasesOn(withMissionFallback({ trigger: 'mission', layer: 'team' }, false))).toBe('merge')
  })

  it('keeps the trigger for a Task in a Project, under manual or drain, and when the Run set its own', () => {
    expect(withMissionFallback({ trigger: 'milestone', layer: 'team' }, true)).toEqual({
      trigger: 'milestone',
      layer: 'team'
    })
    expect(releasesOn(withMissionFallback({ trigger: 'manual', layer: 'workspace' }, false))).toBe('manual')
    expect(releasesOn(withMissionFallback({ trigger: 'drain', layer: 'workspace' }, false))).toBe('drain')
    expect(releasesOn(withMissionFallback({ trigger: 'milestone', layer: 'run' }, false))).toBe('milestone')
  })
})

describe('ReleaseTriggerUpdate', () => {
  const takes = Schema.is(ReleaseTriggerUpdate)

  it('takes a longest wait with drain only, from a minute to a week', () => {
    expect(takes({ trigger: 'drain' })).toBe(true)
    expect(takes({ trigger: 'drain', maxWaitMinutes: 30 })).toBe(true)
    expect(takes({ trigger: 'merge', maxWaitMinutes: 30 })).toBe(false)
    expect(takes({ trigger: null, maxWaitMinutes: 30 })).toBe(false)
    expect(takes({ trigger: 'drain', maxWaitMinutes: 0 })).toBe(false)
    expect(takes({ trigger: 'drain', maxWaitMinutes: 10_081 })).toBe(false)
  })
})

describe('releaseVersion', () => {
  it('releases the Project’s full semver version', () => {
    expect(releaseVersion('0.11.0')).toBe('0.11.0')
    expect(releaseVersion(' v1.2.3 ')).toBe('v1.2.3')
  })

  it('releases the full semver version a Project’s name starts with, before its title', () => {
    expect(releaseVersion('0.11.0 - Loop stability')).toBe('0.11.0')
    expect(releaseVersion('0.11.0: Loop stability')).toBe('0.11.0')
    expect(releaseVersion('0.11.0—Loop stability')).toBe('0.11.0')
  })

  it('leaves the version to the release when the Project is not named by a full semver', () => {
    expect(releaseVersion('Q3 launch')).toBeUndefined()
    expect(releaseVersion('0.11')).toBeUndefined()
    expect(releaseVersion('0.11.0.1')).toBeUndefined()
    expect(releaseVersion('0.11.0-rc.1')).toBeUndefined()
  })
})

describe('closesScope', () => {
  it('is closed once every Task is completed, canceled or duplicate, with one completed', () => {
    expect(closesScope(['completed', 'canceled', 'duplicate'])).toBe(true)
    expect(closesScope(['completed', 'started'])).toBe(false)
  })

  it('ships nothing when no Task in it completed', () => {
    expect(closesScope(['canceled', 'duplicate'])).toBe(false)
    expect(closesScope([])).toBe(false)
  })
})
