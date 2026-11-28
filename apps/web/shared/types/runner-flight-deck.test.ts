import type { RunnerFlightDeckRunnerDiagnostics } from '@kitman/core'
import { describe, expect, test } from 'vitest'
import {
  flightDeckCleanupSummary,
  flightDeckEnvironmentSummary,
  flightDeckElapsedSummary,
  flightDeckEvidenceSummary,
  flightDeckLifecycleActionSummary,
  flightDeckQuotaSummary,
  flightDeckStatusTone,
  flightDeckTrustSummary
} from './runner-flight-deck'

function diagnostics(overrides: Partial<RunnerFlightDeckRunnerDiagnostics> = {}) {
  return {
    readiness: {
      status: 'blocked' as const,
      reasons: ['signed_preflight_evidence_unavailable'],
      nextActions: ['preflight']
    },
    claimability: {
      status: 'not_claimable' as const,
      reasons: ['signed_preflight_acceptance_required'],
      nextActions: ['verify']
    },
    trust: {
      status: 'unknown' as const,
      enrollment: 'unknown' as const,
      preflight: 'unknown' as const,
      blockers: ['signed_preflight_evidence_unavailable']
    },
    environment: {
      status: 'unknown' as const,
      sandboxPosture: 'unknown' as const,
      cacheStatus: 'unknown' as const,
      warmCacheHits: 0,
      warmCacheMisses: 0,
      blockers: ['canonical_environment_snapshot_unavailable']
    },
    quota: {
      status: 'unknown' as const,
      freshness: 'unknown' as const,
      evidenceGrade: 'none' as const,
      blockers: ['quota_evidence_unknown']
    },
    cleanup: {
      status: 'unknown' as const,
      knownResourceClasses: 0,
      unknownResourceClasses: 1,
      blockers: ['cleanup_evidence_unknown']
    },
    lifecycle: {
      enrollment: 'unknown' as const,
      rotation: 'unknown' as const,
      revocation: 'unknown' as const,
      update: 'blocked' as const,
      rollback: 'blocked' as const,
      actions: [
        { kind: 'drain' as const, allowed: false, reason: 'Signed lifecycle control authority is unavailable.' },
        { kind: 'rotate' as const, allowed: false, reason: 'Enrollment evidence is unavailable for key rotation.' },
        { kind: 'revoke' as const, allowed: false, reason: 'Control-plane revocation capability is unavailable.' },
        { kind: 'update' as const, allowed: false, reason: 'No certified replacement artifact is available.' },
        { kind: 'rollback' as const, allowed: false, reason: 'No exact certified rollback target is available.' }
      ]
    },
    ...overrides
  } satisfies RunnerFlightDeckRunnerDiagnostics
}

describe('runner flight deck helpers', () => {
  test('never treats unknown evidence as healthy', () => {
    expect(flightDeckStatusTone('unknown')).toBe('warning')
    expect(flightDeckStatusTone('unavailable')).toBe('error')
    expect(flightDeckTrustSummary(diagnostics().trust)).toContain('unavailable')
    expect(flightDeckTrustSummary({ ...diagnostics().trust, enrollment: 'pending_enrollment' })).toContain('pending')
    expect(flightDeckTrustSummary({ ...diagnostics().trust, enrollment: 'lost_host' })).toContain('lost')
    expect(flightDeckQuotaSummary(diagnostics().quota)).toContain('unknown')
    expect(flightDeckCleanupSummary(diagnostics().cleanup)).toContain('unknown')
  })

  test('summarizes environment posture and cache evidence without unsafe details', () => {
    expect(flightDeckEnvironmentSummary(diagnostics().environment)).toContain(
      'Canonical environment snapshot unavailable'
    )
    expect(
      flightDeckEnvironmentSummary({
        ...diagnostics().environment,
        status: 'blocked',
        sandboxBackend: 'docker',
        sandboxPosture: 'unknown',
        cacheStatus: 'unknown'
      })
    ).toContain('Canonical environment blocked')
    expect(
      flightDeckEnvironmentSummary({
        ...diagnostics().environment,
        status: 'resolved',
        sandboxBackend: 'docker',
        sandboxPosture: 'verified',
        cacheStatus: 'hit',
        warmCacheHits: 2
      })
    ).toBe('docker · verified · cache hit (2)')
    expect(flightDeckEnvironmentSummary(diagnostics().environment)).not.toMatch(/\/(?:home|tmp|etc)\//)
  })

  test('formats elapsed time and safe evidence refs without artifact URLs', () => {
    expect(flightDeckElapsedSummary(0)).toBe('0s')
    expect(flightDeckElapsedSummary(125)).toBe('2m 5s')
    expect(flightDeckElapsedSummary(undefined)).toBe('unknown')
    expect(
      flightDeckEvidenceSummary([
        { kind: 'run', id: 'run-1' },
        { kind: 'work_unit', id: 'unit-1' }
      ])
    ).toBe('run:run-1 · work unit:unit-1')
    expect(flightDeckEvidenceSummary(undefined)).toBe('none')
    expect(flightDeckEvidenceSummary([{ kind: 'work_unit', id: 'https://unsafe.example/raw.log' }])).not.toContain(
      'raw.log'
    )
  })

  test('exposes disabled lifecycle actions with their safe reason', () => {
    const action = diagnostics().lifecycle.actions.find(item => item.kind === 'rollback')

    if (action === undefined) throw new Error('Expected rollback lifecycle action')
    expect(flightDeckLifecycleActionSummary(action)).toBe(
      'Rollback unavailable: No exact certified rollback target is available.'
    )
  })
})
