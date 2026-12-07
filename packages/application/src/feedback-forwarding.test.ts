import { describe, expect, it } from '@effect/vitest'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import { DefaultFeedbackIntakeUrl, feedbackIntakeUrlConfig } from './feedback-forwarding'

const intakeUrlOf = (env: Record<string, string>) =>
  feedbackIntakeUrlConfig.parse(ConfigProvider.fromUnknown(env)).pipe(Effect.result, Effect.runSync)

describe('feedbackIntakeUrlConfig', () => {
  it('defaults to Kitman’s cloud API, turns off with none, and drops a trailing slash', () => {
    expect(intakeUrlOf({})).toMatchObject({ success: Option.some(DefaultFeedbackIntakeUrl) })
    expect(intakeUrlOf({ KITMAN_FEEDBACK_INTAKE_URL: '' })).toMatchObject({
      success: Option.some(DefaultFeedbackIntakeUrl)
    })
    expect(intakeUrlOf({ KITMAN_FEEDBACK_INTAKE_URL: ' none ' })).toMatchObject({ success: Option.none() })
    expect(intakeUrlOf({ KITMAN_FEEDBACK_INTAKE_URL: 'https://intake.example.test/' })).toMatchObject({
      success: Option.some('https://intake.example.test')
    })
  })

  it.each(['   ', 'intake.example.test', 'ftp://intake.example.test'])('refuses %j', value => {
    expect(intakeUrlOf({ KITMAN_FEEDBACK_INTAKE_URL: value })._tag).toBe('Failure')
  })
})
