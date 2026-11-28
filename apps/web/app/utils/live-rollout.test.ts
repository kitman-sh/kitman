import { describe, expect, test } from 'vitest'
import { liveWebProjectionRollout } from './live-rollout'

describe('live Web projection rollout', () => {
  test('defaults on and records the Web Platform release owner', () => {
    expect(liveWebProjectionRollout({})).toEqual({
      enabled: true,
      owner: 'Web Platform',
      flag: 'kitman_live_web_projection_enabled'
    })
  })

  test('honors the projection kill switch without changing HTTP availability', () => {
    expect(liveWebProjectionRollout({ kitmanLiveWebProjectionEnabled: false }).enabled).toBe(false)
  })

  test('keeps the legacy transport flag as a backward-compatible emergency disablement', () => {
    expect(
      liveWebProjectionRollout({
        kitmanLiveEnabled: false,
        kitmanLiveWebProjectionEnabled: true
      }).enabled
    ).toBe(false)
  })
})
