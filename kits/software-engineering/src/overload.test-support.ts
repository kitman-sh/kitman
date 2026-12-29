import type { VerifyResult } from '@kitman-sh/sdk/loop'

/** `result` as a Runner of 24 cores gave it at a 1 minute load of `load`, its failed checks doing nothing but time out. */
export const timedOutAt = (load: number, result: VerifyResult): VerifyResult => {
  const busy = {
    at: '2026-12-24T00:00:00.000Z',
    loadAverage: [load, load, load],
    freeMemoryMb: 2_000,
    otherWork: { verifications: 5, agentSteps: 2, programs: 0 }
  }

  return {
    ...result,
    checks: result.checks.map(check => (check.status === 'failed' ? { ...check, timedOut: true as const } : check)),
    environment: { cores: 24, totalMemoryMb: 31_000, isolated: false, started: busy, finished: busy }
  }
}
