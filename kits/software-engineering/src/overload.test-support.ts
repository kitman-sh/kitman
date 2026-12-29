import type { VerifyResult } from '@kitman-sh/sdk/loop'

/**
 * `result` as a Runner of 24 cores gave it at a 1 minute load of `load`, its failed checks doing nothing but time out.
 * `aloneAt` is the load an isolated run ended at.
 */
export const timedOutAt = (
  load: number,
  result: VerifyResult,
  { aloneAt, machineCores }: { readonly aloneAt?: number; readonly machineCores?: number } = {}
): VerifyResult => {
  const at = (load: number) => ({
    at: '2026-12-24T00:00:00.000Z',
    loadAverage: [load, load, load],
    freeMemoryMb: 2_000,
    otherWork: { verifications: 5, agentSteps: 2, programs: 0 }
  })

  return {
    ...result,
    checks: result.checks.map(check => (check.status === 'failed' ? { ...check, timedOut: true as const } : check)),
    environment: {
      cores: 24,
      ...(machineCores === undefined ? undefined : { machineCores }),
      totalMemoryMb: 31_000,
      isolated: aloneAt !== undefined,
      started: at(load),
      finished: at(aloneAt ?? load)
    }
  }
}
