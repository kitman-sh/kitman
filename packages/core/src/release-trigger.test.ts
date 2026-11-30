import { describe, expect, it } from 'vitest'
import { closesScope, releasesOn, releaseVersion, resolveReleaseTrigger, withProjectFallback } from './release-trigger'

describe('resolveReleaseTrigger', () => {
  it('takes the most specific layer that sets one', () => {
    expect(resolveReleaseTrigger({ project: 'project', team: 'milestone', workspace: 'merge' })).toEqual({
      trigger: 'project',
      layer: 'project'
    })
    expect(resolveReleaseTrigger({ project: null, team: 'milestone', workspace: 'merge' })).toEqual({
      trigger: 'milestone',
      layer: 'team'
    })
    expect(resolveReleaseTrigger({ run: 'merge', project: 'milestone', team: 'project' })).toEqual({
      trigger: 'merge',
      layer: 'run'
    })
  })

  it('falls back to the Workspace, which releases on each merge until it says otherwise', () => {
    expect(resolveReleaseTrigger({})).toEqual({ trigger: 'merge', layer: 'workspace' })
    expect(resolveReleaseTrigger({ workspace: 'project' })).toEqual({ trigger: 'project', layer: 'workspace' })
  })
})

describe('withProjectFallback', () => {
  it('releases a Task in no Project on merge under a milestone or project trigger, keeping what was set', () => {
    const fellBack = withProjectFallback({ trigger: 'milestone', layer: 'workspace' }, false)

    expect(fellBack).toEqual({
      trigger: 'milestone',
      layer: 'workspace',
      fallback: { trigger: 'merge', reason: 'no_project' }
    })
    expect(releasesOn(fellBack)).toBe('merge')
    expect(releasesOn(withProjectFallback({ trigger: 'project', layer: 'team' }, false))).toBe('merge')
  })

  it('keeps the trigger for a Task in a Project, under manual, and when the Run set its own', () => {
    expect(withProjectFallback({ trigger: 'milestone', layer: 'team' }, true)).toEqual({
      trigger: 'milestone',
      layer: 'team'
    })
    expect(releasesOn(withProjectFallback({ trigger: 'manual', layer: 'workspace' }, false))).toBe('manual')
    expect(releasesOn(withProjectFallback({ trigger: 'milestone', layer: 'run' }, false))).toBe('milestone')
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
