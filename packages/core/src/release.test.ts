import { describe, expect, it } from 'vitest'
import { previousPrereleaseTag, previousFullTag, releasedBefore, tagVersion, versionContains } from './release'

describe('releasedBefore', () => {
  const [monday, tuesday] = [new Date('2026-12-21T00:00:00Z'), new Date('2026-12-22T00:00:00Z')]

  it('goes by version, whichever was published first, as a patch of an older line is', () => {
    const patch = { tag: 'v1.2.5', publishedAt: tuesday }
    const minor = { tag: '1.3.0', publishedAt: monday }

    expect(releasedBefore(patch, minor)).toBe(true)
    expect(releasedBefore(minor, patch)).toBe(false)
    expect(releasedBefore({ tag: '1.3.0-rc.1', publishedAt: tuesday }, minor)).toBe(true)
    expect(releasedBefore(minor, minor)).toBe(false)
  })

  it('goes by when each was published where the versions do not compare', () => {
    for (const [first, last] of [
      ['nightly-b', 'nightly-a'],
      ['api-2.0.0', 'web-1.0.0']
    ] as const) {
      expect(releasedBefore({ tag: first, publishedAt: monday }, { tag: last, publishedAt: tuesday })).toBe(true)
      expect(releasedBefore({ tag: last, publishedAt: tuesday }, { tag: first, publishedAt: monday })).toBe(false)
    }
  })
})

describe('versionContains', () => {
  it("holds for the tag's Release and later ones, never an earlier one or one that is not semver", () => {
    expect(versionContains('0.12.3', '0.12.3')).toBe(true)
    expect(versionContains('0.13.0', 'v0.12.3')).toBe(true)
    expect(versionContains('0.12.2', '0.12.3')).toBe(false)
    expect(versionContains('0.12.3', 'nightly')).toBe(false)
  })
})

describe('tagVersion', () => {
  it('reads the version past a prefix, and a semver prerelease part as a prerelease', () => {
    expect(tagVersion('v1.3.0')).toEqual({ prefix: 'v', version: '1.3.0', prerelease: false })
    expect(tagVersion('0.14.0-rc.2')).toEqual({ prefix: '', version: '0.14.0-rc.2', prerelease: true })
    expect(tagVersion('release-2.0.0-beta.1+build.5')).toEqual({
      prefix: 'release-',
      version: '2.0.0-beta.1+build.5',
      prerelease: true
    })
    expect(tagVersion('2026.11.23')).toEqual({ prefix: '', version: '2026.11.23', prerelease: false })
    expect(tagVersion('nightly')).toEqual({ prefix: '', version: 'nightly', prerelease: false })
  })
})

describe('previousFullTag', () => {
  const tags = ['v1.2.0', 'v1.10.0', 'v1.3.0-rc.1', 'v1.2.9', '1.9.0', 'v2.0.0']

  it('is the highest full version below the tag with its prefix', () => {
    expect(previousFullTag('v1.10.1', tags)).toBe('v1.10.0')
    expect(previousFullTag('v1.3.0', tags)).toBe('v1.2.9')
    expect(previousFullTag('v1.3.0-rc.2', tags)).toBe('v1.2.9')
    expect(previousFullTag('v1.2.0', tags)).toBeUndefined()
  })

  it('counts a tag with no prefix and one with `v` alike, as the Runner reads versions', () => {
    expect(previousFullTag('1.0.0', ['v0.9.1', 'v0.9.0'])).toBe('v0.9.1')
    expect(previousFullTag('v1.0.0', ['0.9.0'])).toBe('0.9.0')
    expect(previousFullTag('1.0.0', ['release-0.9.0'])).toBeUndefined()
  })
})

describe('previousPrereleaseTag', () => {
  it('is the highest earlier prerelease of the same version', () => {
    const tags = ['0.14.0-rc.1', '0.14.0-rc.10', '0.14.0-rc.2', '0.13.0-rc.9', '0.14.0', 'v0.14.0-rc.3']

    expect(previousPrereleaseTag('0.14.0-rc.11', tags)).toBe('0.14.0-rc.10')
    expect(previousPrereleaseTag('0.14.0-rc.2', tags)).toBe('0.14.0-rc.1')
    expect(previousPrereleaseTag('0.14.0-rc.1', tags)).toBeUndefined()
    expect(previousPrereleaseTag('0.14.0', tags)).toBeUndefined()
  })
})
