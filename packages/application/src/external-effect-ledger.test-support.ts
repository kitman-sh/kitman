import { ApplicationError } from './errors'
import * as Effect from 'effect/Effect'
import type { ExternalEffectLedgerValue } from './external-effect-ledger'

const unusedLedgerOperation = () =>
  Effect.fail(new ApplicationError('TEST_LEDGER_UNCONFIGURED', 'ExternalEffectLedger test operation is not configured'))

export function externalEffectLedger(overrides: Partial<ExternalEffectLedgerValue>): ExternalEffectLedgerValue {
  return {
    prepareEffect: unusedLedgerOperation,
    prepareIntent: unusedLedgerOperation,
    getEffect: unusedLedgerOperation,
    getIntent: unusedLedgerOperation,
    reserveEffect: unusedLedgerOperation,
    reserveIntent: unusedLedgerOperation,
    beginEffectExecution: unusedLedgerOperation,
    beginIntentExecution: unusedLedgerOperation,
    recordEffectApplied: unusedLedgerOperation,
    recordEffectAbsent: unusedLedgerOperation,
    markEffectUnknown: unusedLedgerOperation,
    beginEffectReconciliation: unusedLedgerOperation,
    recordEffectLookup: unusedLedgerOperation,
    prepareRetry: unusedLedgerOperation,
    manualDisposition: unusedLedgerOperation,
    settleIntentApplied: unusedLedgerOperation,
    markIntentRetryable: unusedLedgerOperation,
    markIntentUnknown: unusedLedgerOperation,
    blockIntent: unusedLedgerOperation,
    reclaimExpired: unusedLedgerOperation,
    reclaimExpiredIntent: unusedLedgerOperation,
    ...overrides
  }
}
