import type {
  RunnerFlightDeckClaimability,
  RunnerFlightDeckCleanup,
  RunnerFlightDeckEvidenceRef,
  RunnerFlightDeckEnvironment,
  RunnerFlightDeckLifecycleAction,
  RunnerFlightDeckQuota,
  RunnerFlightDeckReadiness,
  RunnerFlightDeckTrust
} from '@kitman/core'
import type { RunnerTone } from './runner-operations'

export function flightDeckStatusTone(status: string): RunnerTone {
  if (
    ['ready', 'resolved', 'verified', 'available', 'clean', 'claimable', 'accepted', 'enrolled', 'active'].includes(
      status
    )
  ) {
    return 'success'
  }

  if (['degraded', 'waiting', 'pending', 'stale', 'miss'].includes(status)) return 'warning'

  if (
    ['blocked', 'blocked_manual', 'not_claimable', 'unavailable', 'incomplete', 'revoked', 'expired'].includes(status)
  ) {
    return 'error'
  }

  return 'warning'
}

export function flightDeckReadinessSummary(readiness: RunnerFlightDeckReadiness): string {
  if (readiness.status === 'ready') return 'Ready for admitted work.'

  if (readiness.status === 'degraded') return 'Ready with operator attention required.'

  if (readiness.status === 'blocked') return readiness.reasons[0] ?? 'Readiness is blocked.'

  return 'Readiness is unknown; claims fail closed.'
}

export function flightDeckClaimabilitySummary(claimability: RunnerFlightDeckClaimability): string {
  if (claimability.status === 'claimable') return 'Claimable under the current snapshot and fence.'

  if (claimability.status === 'not_claimable') return claimability.reasons[0] ?? 'Runner cannot claim work.'

  return 'Claimability is unknown; no work is admitted.'
}

export function flightDeckTrustSummary(trust: RunnerFlightDeckTrust): string {
  if (trust.status === 'verified' && trust.preflight === 'accepted') return 'Signed preflight accepted.'

  if (trust.enrollment === 'pending_enrollment') return 'Runner enrollment is pending; claims fail closed.'

  if (trust.enrollment === 'lost_host') return 'Runner host is lost; claims are fenced.'

  if (trust.status === 'revoked' || trust.enrollment === 'revoked' || trust.preflight === 'revoked')
    return 'Runner trust is revoked; claims are fenced.'

  if (trust.preflight === 'expired' || trust.status === 'stale')
    return 'Signed preflight is stale or expired; reverify before claiming.'

  return 'Signed preflight unavailable; claims fail closed.'
}

export function flightDeckEnvironmentSummary(environment: RunnerFlightDeckEnvironment): string {
  const backend = environment.sandboxBackend ?? 'backend unknown'
  let cache = `cache ${environment.cacheStatus}`

  if (environment.cacheStatus === 'hit') cache = `cache hit (${environment.warmCacheHits})`
  else if (environment.cacheStatus === 'miss') cache = `cache miss (${environment.warmCacheMisses})`
  const observed = `${backend} · ${environment.sandboxPosture} · ${cache}`

  if (environment.status === 'blocked') return `Canonical environment blocked; setup is blocked · ${observed}`

  if (environment.status === 'stale') return `Canonical environment is stale; setup is blocked · ${observed}`

  if (environment.status === 'unknown')
    return `Canonical environment snapshot unavailable; setup is blocked · ${observed}`

  const source = environment.sourceMode === undefined ? '' : `${environment.sourceMode} · `

  return `${source}${observed}`
}

export function flightDeckQuotaSummary(quota: RunnerFlightDeckQuota): string {
  if (quota.status === 'available' && quota.freshness === 'fresh' && quota.evidenceGrade === 'authoritative') {
    return 'Authoritative quota reported · fresh.'
  }

  if (quota.status === 'waiting') return 'Quota wait pending fresh revalidation.'

  if (quota.status === 'blocked_manual') return `Quota blocked: ${quota.reason ?? 'manual remediation required.'}`

  return 'Quota unknown; never treated as available.'
}

export function flightDeckCleanupSummary(cleanup: RunnerFlightDeckCleanup): string {
  if (cleanup.status === 'clean' && cleanup.unknownResourceClasses === 0) return 'Cleanup verified clean.'

  if (cleanup.status === 'pending') return 'Cleanup pending; retain the blocker until verified.'

  if (cleanup.status === 'incomplete') return 'Cleanup incomplete; future verified claims are blocked.'

  return 'Cleanup unknown; never rendered as healthy.'
}

export function flightDeckElapsedSummary(seconds: number | undefined): string {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return 'unknown'
  const wholeSeconds = Math.floor(seconds)
  const minutes = Math.floor(wholeSeconds / 60)
  const remainder = wholeSeconds % 60

  if (minutes === 0) return `${remainder}s`

  return `${minutes}m ${remainder}s`
}

export function flightDeckEvidenceSummary(refs: readonly RunnerFlightDeckEvidenceRef[] | undefined): string {
  if (refs === undefined || refs.length === 0) return 'none'

  const safeRefs = refs.map(ref => {
    const unsafeId =
      ref.id.length > 240 ||
      !/^[A-Za-z0-9._:@-]+$/u.test(ref.id) ||
      /\b(?:raw|log|source|diff|secret|token|password|credential|authorization|transcript|stdout|stderr|path|url|uri)\b/iu.test(
        ref.id
      )

    const id = unsafeId ? 'redacted' : ref.id
    const label = ref.kind.replaceAll('_', ' ')

    return `${label}:${id}`
  })

  return safeRefs.join(' · ')
}

export function flightDeckLifecycleActionSummary(action: RunnerFlightDeckLifecycleAction): string {
  const label = action.kind.charAt(0).toUpperCase() + action.kind.slice(1)

  return action.allowed ? `${label} available.` : `${label} unavailable: ${action.reason}`
}
