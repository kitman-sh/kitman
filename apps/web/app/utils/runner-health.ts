import type { Runner } from '@kitman/core'
import { onboardingPath } from '~~/shared/types/auth-session'

export interface RunnerHealth {
  readonly label: string
  readonly detail: string
  readonly tone: 'success' | 'warning' | 'error' | 'neutral'
  readonly to: string
}

/** The sidebar's summary of the Runners a person can use; a disabled Runner is not one. */
export function runnerHealth(runners: readonly Runner[]): RunnerHealth {
  const usable = runners.filter(runner => runner.status === 'active')

  if (usable.length === 0)
    return {
      label: 'No Runner',
      detail: 'Nothing is running. Pair your machine',
      tone: 'neutral',
      to: `${onboardingPath}?step=machine`
    }

  const count = (kind: Runner['state']['kind']) => usable.filter(runner => runner.state.kind === kind).length
  const online = count('online')
  const offline = count('offline')
  const attention = count('needs_attention')

  if (online === usable.length)
    return { label: 'All Runners online', detail: `${online} online`, tone: 'success', to: '/runners' }

  return {
    label: attention > 0 ? `${attention} need${attention === 1 ? 's' : ''} attention` : `${offline} offline`,
    detail: [
      `${online} online`,
      offline > 0 ? `${offline} offline` : '',
      attention > 0 ? `${attention} need attention` : ''
    ]
      .filter(Boolean)
      .join(' · '),
    tone: online === 0 || attention > 0 ? 'error' : 'warning',
    to: '/runners'
  }
}
