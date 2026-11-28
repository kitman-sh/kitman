import { describe, expect, test } from 'vitest'
import { isPrerelease, newerKitmanVersion, releaseChannelOffers } from './release-channel'

describe('newerKitmanVersion', () => {
  test.each([
    ['1.1.0+build.1', '1.0.0-rc.1'],
    ['1.1.0-rc.2', '1.1.0-rc.1+build.1'],
    ['1.1.0', '1.1.0-rc.1+build.1'],
    ['1.0.0-rc.10', '1.0.0-rc.9']
  ])('orders %s after %s', (candidate, running) => {
    expect(newerKitmanVersion(candidate, running)).toBe(true)
    expect(newerKitmanVersion(running, candidate)).toBe(false)
  })

  test('ignores build metadata', () => {
    expect(newerKitmanVersion('1.1.0+build.2', '1.1.0+build.1')).toBe(false)
    expect(newerKitmanVersion('1.1.0-rc.1+b', '1.1.0-rc.1')).toBe(false)
  })
})

test('a release with build metadata is no prerelease, and both channels offer it', () => {
  expect(isPrerelease('1.1.0+build.1')).toBe(false)
  expect(isPrerelease('1.1.0-rc.1+build.1')).toBe(true)
  expect(releaseChannelOffers('stable', '1.1.0+build.1')).toBe(true)
  expect(releaseChannelOffers('next', '1.1.0-rc.1+build.1')).toBe(true)
  expect(releaseChannelOffers('next', '0.12.0-rc.5-2-g9610768a')).toBe(false)
})
