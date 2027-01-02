import { ApplicationError } from '@kitman/application'
import { standard, standardSchemaV1 } from '@kitman/core/schema'
import * as Schema from 'effect/Schema'
import { ValidationError } from 'elysia'
import { describe, expect, test } from 'vitest'
import { toApiError } from './http-error'
import { errorStatus, isDeliberate, validationMessage } from './error-status'

describe('errorStatus', () => {
  test.each([
    ['secret_missing', 400],
    ['personal_runner_missing', 400],
    ['validation_failed', 400],
    ['no_harness_for_step', 400],
    ['verification_is_command', 400],
    ['task_not_found', 404],
    ['team_not_found', 404],
    ['loop_not_published', 404],
    ['stale_lease', 409],
    ['change_request_repository_mismatch', 409],
    ['effect_unconfirmed', 503],
    ['not_the_pm', 403],
    ['question_rating_not_addressee', 403],
    ['question_not_pm_interruption', 400],
    ['question_not_answered', 400],
    ['child_run_settled', 409],
    ['feedback_confirm_refused', 409],
    ['feedback_confirm_pending', 409],
    ['feedback_evidence_private', 409],
    ['question_addressee_refused', 400],
    ['question_responder_refused', 403],
    ['feedback_sending_off', 503],
    ['mission_not_planned', 409],
    ['mission_has_no_gate', 409],
    ['repo_binding_not_found', 404],
    ['pm_turn_not_open', 400],
    ['pm_reason_required', 400],
    ['pm_recommendation_required', 400],
    ['invalid_similar_input', 400],
    ['cursor_expired', 409],
    ['run_not_admitted', 500]
  ])('answers the application error %s with %i', (code, status) => {
    expect(errorStatus(new ApplicationError(code, 'refused'))).toBe(status)
  })
})

describe('isDeliberate', () => {
  test.each([
    'no_person',
    'task_branch_busy',
    'task_run_unsettled',
    'epic_landing',
    'change_request_not_open',
    'secret_undecryptable',
    'secret_key_missing',
    'unsafe_external_effect_data',
    'conflict',
    'EFFECT_RESERVATION_ALREADY_HELD',
    'SAFE_RETRY_PROHIBITED',
    'EXTERNAL_EFFECT_DEADLINE_EXPIRED',
    'kit_setup_digest_mismatch'
  ])('keeps the text of %s, a refusal that answers 500', code => {
    const refusal = new ApplicationError(code, 'A reason for the reader')

    expect(errorStatus(refusal)).toBe(500)
    expect(isDeliberate(refusal)).toBe(true)
  })

  test('counts any failure with a status of its own', () => {
    expect(isDeliberate(new ApplicationError('not_found', 'Not found'))).toBe(true)
  })

  test.each([
    'agent_unresolved',
    'asset_storage_failed',
    'invalid_timestamp',
    'durability_unavailable',
    'PROVIDER_UNAVAILABLE',
    'PROVIDER_OPERATION_MISMATCH',
    'DELIVERY_POLICY_INVALID',
    'CREDENTIAL_ENCRYPTION_FAILED',
    'EXTERNAL_EFFECT_TRANSITION_FAILED',
    'EXTERNAL_EFFECT_UPDATE_FAILED'
  ])('leaves out %s, whose text can be a driver or a stored value speaking', code => {
    expect(isDeliberate(new ApplicationError(code, 'Failed query: select 1'))).toBe(false)
  })

  test('leaves out a failure Kitman did not write', () => {
    expect(isDeliberate(new Error('Failed query: select 1'))).toBe(false)
    expect(isDeliberate(toApiError(new Error('Failed query: select 1')))).toBe(false)
  })
})

describe('validationMessage', () => {
  const Body = standardSchemaV1(
    Schema.Struct({ title: Schema.String, labels: Schema.optionalKey(Schema.Array(Schema.String)) })
  )

  /** Elysia decides this once, at import, from NODE_ENV, so a test builds its production message by hand. */
  function productionFailure<Value>(value: Value) {
    const error = new ValidationError('body', Body, value)
    error.message = JSON.stringify({ type: 'validation', on: 'body', found: value })

    return error
  }

  test.each([
    [{}, 'Invalid body field title: Missing key'],
    [{ title: 1 }, 'Invalid body field title: Expected string'],
    [{ title: 'Ship', labels: [1] }, 'Invalid body field labels.0: Expected string'],
    ['Ship', 'Invalid body: Expected object']
  ])('names the field and what was expected for %j, where production drops both', (value, message) => {
    expect(validationMessage(productionFailure(value))).toBe(message)
  })

  test('keeps a refusal in place of the message, which would quote the value', () => {
    const refusing = standard(Schema.Struct({ title: Schema.String }), { refused: 'That value is refused.' })

    expect(validationMessage(new ValidationError('body', refusing, {}))).toBe('That value is refused.')
  })
})
