import type { RunnerHostCause } from '@kitman/core/runner-host-cause'

/** The reasons an agent Step's backend fails or refuses it with when its Runner's host cannot sandbox it. */
const sandboxReasons: ReadonlySet<string> = new Set([
  'sandbox_unavailable',
  'sandbox_required',
  'herdr_unavailable',
  'sandbox_container_unavailable',
  'secret_proxy_unavailable'
])

/** The host cause a backend's own failure reason names, as an outcome carries it; none for a failure of the work. */
export const hostCauseOfReason = (reason: string | undefined): { readonly hostCause?: RunnerHostCause } =>
  reason !== undefined && sandboxReasons.has(reason) ? { hostCause: 'sandbox' } : {}
