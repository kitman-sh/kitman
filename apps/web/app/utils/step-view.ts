import type { RunDisplayState, RunGraphNode, SkippedChoice } from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import { skippedReasonWords } from '@kitman/core/step-fallback'
import { formatKitmanDate } from '~~/shared/types/date-format'
import type { ReadView } from './kitman-atoms'
import { elapsed } from './run-page'

export type StepSection = 'question' | 'files' | 'progress' | 'output' | 'checks' | 'child' | 'brief' | 'steer'

export type StepAttemptSummary = RunGraphNode['attempts'][number]

export const stepSections = (node: RunGraphNode, has: { readonly brief: boolean }): readonly StepSection[] => {
  switch (node.kind) {
    case 'agent':
      return [
        'files',
        'progress',
        ...(node.status === 'running' ? (['steer'] as const) : []),
        'output',
        ...(has.brief ? (['brief'] as const) : [])
      ]
    case 'check':
      return ['checks', 'files']
    case 'question':
      return ['question']
    case 'child':
      return ['child']
    case 'activity':
      return ['files']
    case 'wait':
      return []
  }
}

export const briefView = <B>(
  attempts: ReadView<{ readonly items: readonly { readonly id: string; readonly brief?: B }[] }>,
  attemptId: string | undefined
): ReadView<B> | undefined => {
  if (attempts.state === 'loading') return undefined

  if (attempts.state === 'failed') return attempts

  const brief = attempts.value.items.find(candidate => candidate.id === attemptId)?.brief

  if (brief !== undefined)
    return attempts.state === 'stale'
      ? { state: 'stale', value: brief, message: attempts.message }
      : { state: 'ready', value: brief, refreshing: attempts.refreshing }

  return attempts.state === 'stale' ? { state: 'failed', message: attempts.message } : undefined
}

/** What the attempt passed over to launch what it did, one line each. */
export const skippedChoiceLines = (
  attempts: ReadView<{
    readonly items: readonly { readonly id: string; readonly skippedChoices?: readonly SkippedChoice[] }[]
  }>,
  attemptId: string | undefined
) => {
  if (attempts.state === 'loading' || attempts.state === 'failed') return []

  const skipped = attempts.value.items.find(candidate => candidate.id === attemptId)?.skippedChoices ?? []

  return skipped.map(
    choice =>
      `Skipped ${[choice.harness ?? 'the Runner’s default Harness', choice.model, choice.effort].filter(Boolean).join(' · ')}: ${skippedReasonWords[choice.reason]}${choice.until === undefined ? '' : `, held until ${formatKitmanDate(choice.until)}`}`
  )
}

/** The attempt the Step view opens on: the failed one when the Run failed, else the newest. */
export const firstAttempt = (attempts: readonly StepAttemptSummary[], runState: RunDisplayState) =>
  (runState === 'failed' ? attempts.findLast(attempt => attempt.status === 'failed') : undefined) ?? attempts.at(-1)

/** The agent Step the Run's Live tab shows: the running one, else the one that ran last. */
export const liveStep = (columns: readonly (readonly RunGraphNode[])[]) => {
  const agents = columns.flat().filter(node => node.kind === 'agent' && node.attempts.length > 0)

  return agents.findLast(node => node.status === 'running') ?? agents.at(-1)
}

const kindLines: Record<RunGraphNode['kind'], string> = {
  agent: 'Agent Step',
  check: 'Check: runs the repository’s approved verifications',
  question: 'Question for a person',
  child: 'Child Run',
  wait: 'Wait for a time or an event',
  activity: 'Activity of the Loop program'
}

export const stepKindLine = (node: RunGraphNode) => {
  if (node.kind === 'agent' && node.agent !== undefined) return `${kindLines.agent} · ${node.agent.id}`

  if (node.child !== undefined) return `Child Run of the ${node.child.loopTitle} Loop`

  return kindLines[node.kind]
}

export const stepFacts = (node: RunGraphNode, recorded: { readonly revision?: string | undefined }, now: Date) => {
  const { agent } = node
  const until = node.endedAt === undefined ? now : new Date(node.endedAt)
  const duration = elapsed(until.getTime() - Date.parse(node.startedAt))

  return [
    ...(agent === undefined ? [] : [{ label: 'Agent', value: agent.id }]),
    ...(agent?.harness === undefined
      ? []
      : [{ label: 'Harness', value: [agent.harness, agent.model].filter(RuntimeType.isString).join(' · ') }]),
    ...(node.kind !== 'agent' ? [] : [{ label: 'Runner', value: agent?.runner?.name ?? 'Not claimed yet' }]),
    { label: 'Started', at: node.startedAt },
    ...(node.endedAt === undefined ? [] : [{ label: 'Ended', at: node.endedAt }]),
    { label: 'Duration', value: node.endedAt === undefined ? `${duration} so far` : duration },
    ...(recorded.revision === undefined ? [] : [{ label: 'Revision', value: recorded.revision }])
  ]
}
