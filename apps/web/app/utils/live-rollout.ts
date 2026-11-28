export const LiveWebProjectionFlag = 'kitman_live_web_projection_enabled'

export const LiveWebProjectionOwner = 'Web Platform'

export type LiveWebProjectionConfig = {
  readonly kitmanLiveEnabled?: boolean
  readonly kitmanLiveWebProjectionEnabled?: boolean
}

export function liveWebProjectionRollout(config: LiveWebProjectionConfig) {
  return {
    enabled: config.kitmanLiveEnabled !== false && config.kitmanLiveWebProjectionEnabled !== false,
    owner: LiveWebProjectionOwner,
    flag: LiveWebProjectionFlag
  } as const
}
