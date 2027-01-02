export const RunDisplayStates = [
  'queued',
  'running',
  'paused',
  'needs_you',
  'blocked',
  'failed',
  'stopped',
  'succeeded',
  'partial'
] as const

export type RunDisplayState = (typeof RunDisplayStates)[number]
