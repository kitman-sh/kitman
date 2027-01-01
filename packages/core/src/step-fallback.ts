import type { SkippedChoice, StepFallback } from './loop'

export const skippedReasonWords: Record<SkippedChoice['reason'], string> = {
  not_on_runner: 'not on this Runner',
  no_toolless_mode: 'does not support tool-less sandboxed mode',
  out_of_quota: 'out of quota',
  rate_limited: 'rate limited',
  login_refused: 'login refused',
  failed_to_start: 'failed to start',
  harness_error: 'stopped in its error state'
}

const choiceWords = (
  choice: Pick<StepFallback, 'model' | 'effort'> & { readonly harness?: string },
  unnamedModel: string
) =>
  [
    choice.harness ?? 'the Runner’s default Harness',
    choice.model ?? unnamedModel,
    ...(choice.effort === undefined ? [] : [`${choice.effort} effort`])
  ].join(' · ')

export const stepFallbackWords = (fallback: StepFallback) =>
  `Fallback: ${choiceWords(fallback, 'model not reported')}. First choice ${choiceWords(fallback.firstChoice, 'its Harness’s default model')}: ${skippedReasonWords[fallback.firstChoice.reason]}`
