import { describe, expect, test } from 'vitest'
import { architecturesBuilding, buildArchitectureOf, platformsBuiltOn } from './build-platform'

describe('which architecture builds a platform', () => {
  test('its own, and with emulation amd64 for arm64 alone', () => {
    expect(architecturesBuilding('linux/arm64', false)).toEqual(['arm64'])
    expect(architecturesBuilding('linux/arm64', true)).toEqual(['arm64', 'amd64'])
    expect(architecturesBuilding('linux/amd64', false)).toEqual(['amd64'])
    expect(architecturesBuilding('linux/amd64', true)).toEqual(['amd64'])

    expect(platformsBuiltOn('amd64', false)).toEqual(['linux/amd64'])
    expect(platformsBuiltOn('amd64', true)).toEqual(['linux/amd64', 'linux/arm64'])
    expect(platformsBuiltOn('arm64', true)).toEqual(['linux/arm64'])
  })

  test('is named as Docker names it, and none for a processor Kitman builds nothing on', () => {
    expect(['x64', 'arm64', 'riscv64'].map(buildArchitectureOf)).toEqual(['amd64', 'arm64', undefined])
  })
})
