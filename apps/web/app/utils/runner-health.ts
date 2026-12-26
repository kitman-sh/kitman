import type { Runner } from '@kitman/core'
import { onboardingPath } from '~~/shared/types/auth-session'

export interface RunnerHealth {
  readonly label: string
  readonly detail: string
  /** The label and detail together, for where only one line shows. */
  readonly summary: string
  readonly tone: 'success' | 'warning' | 'error' | 'neutral'
  readonly to: string
}

const withProblems = (count: number) => (count > 0 ? ` (${count} with a problem)` : '')

/**
 * The sidebar's summary of the Runners a person can use; a disabled Runner is not one. A Runner that needs attention
 * is online with a problem while the control plane says it heartbeats.
 */
export function runnerHealth(runners: readonly Runner[]): RunnerHealth {
  const usable = runners.filter(runner => runner.status === 'active')

  if (usable.length === 0)
    return {
      label: 'No Runner',
      detail: 'Nothing is running. Pair your machine',
      summary: 'No Runner. Nothing is running. Pair your machine',
      tone: 'neutral',
      to: `${onboardingPath}?step=machine`
    }

  const attention = usable.flatMap(runner => (runner.state.kind === 'needs_attention' ? [runner.state] : []))
  const attentionOnline = attention.filter(state => state.online === true).length
  const online = usable.filter(runner => runner.state.kind === 'online').length + attentionOnline
  const offline = usable.length - online

  if (online === usable.length && attention.length === 0)
    return {
      label: 'All Runners online',
      detail: `${online} online`,
      summary: `All Runners online: ${online} online`,
      tone: 'success',
      to: '/runners'
    }

  if (attention.length === 0)
    return {
      label: `${offline} offline`,
      detail: `${online} online`,
      summary: `${offline} offline, ${online} online`,
      tone: online === 0 ? 'error' : 'warning',
      to: '/runners'
    }

  const label = `${attention.length} need${attention.length === 1 ? 's' : ''} attention`

  const detail = [
    `${online} online${withProblems(attentionOnline)}`,
    offline > 0 ? `${offline} offline${withProblems(attention.length - attentionOnline)}` : ''
  ]
    .filter(Boolean)
    .join(' · ')

  return {
    label,
    detail,
    summary: `${label}: ${detail}`,
    tone: 'error',
    to: '/runners'
  }
}
