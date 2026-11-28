import * as Effect from 'effect/Effect'
import type { DeliveryOperationRequest, GitHubDeliveryExpectation } from '@kitman/core'
import { describe, expect, test, it } from '@effect/vitest'
import { ForgeClient } from './client'
import { executeDelivery, lookupDelivery } from './delivery'
import { DeliveryForge, managedDescription } from './forge'
import { forgeProvider } from './provider'

const request = {
  deliveryAttemptId: 'attempt-1',
  idempotencyKey: 'KIT-128:check:1',
  operation: 'publish_check',
  name: 'Kitman verification',
  status: 'completed',
  conclusion: 'success',
  title: 'Verification passed',
  summary: 'All declared commands passed.'
} satisfies DeliveryOperationRequest

const expectation = {
  operation: 'publish_check_run',
  deliveryOperation: 'publish_check',
  repositoryId: '42',
  host: 'github.example.test',
  sourceBranch: 'feature/KIT-128',
  sourceSha: 'b'.repeat(40),
  effectMarker: 'effect-1'
} satisfies GitHubDeliveryExpectation

describe('GitHub delivery operations', () => {
  test('creates descriptions entirely inside its managed marker block', () => {
    expect(managedDescription('', 'effect-1', 'Safe summary.')).toBe(
      '<!-- kitman-managed:effect-1:start -->\nSafe summary.\n<!-- kitman-managed:effect-1:end -->'
    )
  })

  it.effect('executes and reconciles through one normalized operation interface', () =>
    Effect.gen(function* () {
      const checkRun = { id: 12, name: 'Kitman verification', head_sha: 'b'.repeat(40), external_id: 'effect-1' }

      const provider = forgeProvider(
        { forge: 'github', host: 'github.example.test', token: 'secret', installation: true },
        (url, init) =>
          Promise.resolve(
            Response.json(
              init?.method === 'POST'
                ? checkRun
                : new URL(url).pathname.endsWith('/status')
                  ? { state: 'pending', statuses: [] }
                  : { total_count: 1, check_runs: [checkRun] }
            )
          )
      )

      const input = {
        forge: new DeliveryForge(new ForgeClient(provider, { owner: 'acme', name: 'kitman', id: '42' }), '9'),
        request,
        expectation,
        policy: {
          verification: {
            commandProfileDigest: 'c'.repeat(64),
            requiredChecks: ['build'],
            freshnessSeconds: 3600,
            bindSourceSha: true,
            bindTargetSha: true,
            missingCheck: 'block' as const,
            staleCheck: 'block' as const
          }
        }
      }

      expect(yield* executeDelivery(input)).toMatchObject({
        operation: 'publish_check_run',
        sourceSha: 'b'.repeat(40),
        effectMarker: 'effect-1',
        providerObjectId: '12'
      })
      expect(yield* lookupDelivery(input)).toMatchObject({
        operation: 'publish_check_run',
        sourceSha: 'b'.repeat(40),
        effectMarker: 'effect-1',
        providerObjectId: '12'
      })
    })
  )
})
