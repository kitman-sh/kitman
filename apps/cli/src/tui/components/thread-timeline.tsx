import * as RuntimeType from '@kitman/core/runtime-type'
import type { TaskThreadEntry, TaskThreadEntrySessionSummary } from '@kitman/core'
import { ScrollableLinesPanel, type PanelLine } from './scrollable-panel'

type ThreadTimelineProps = {
  readonly entries: readonly TaskThreadEntry[]
  readonly focused?: boolean | undefined
  readonly flexGrow?: number | undefined
  readonly flexShrink?: number | undefined
  readonly minHeight?: number | `${number}%` | undefined
  readonly scrollOffset?: number | undefined
  readonly visibleLineCount?: number | undefined
}

export function sourceSessionLabel(session: TaskThreadEntrySessionSummary) {
  const owner = session.agentName ?? session.actorType
  const model = session.modelName ?? session.modelId
  const parts = [owner]

  if (session.runtimeProfile) parts.push(session.runtimeProfile)

  if (session.modelProvider && model) parts.push(`${session.modelProvider}/${model}`)
  else if (model) parts.push(model)

  return parts.join(' | ')
}

function answeredQuestionIds(entries: readonly TaskThreadEntry[]) {
  return new Set(
    entries.flatMap(entry => (entry.kind === 'answer' && entry.replyToEntryId ? [entry.replyToEntryId] : []))
  )
}

export function openQuestionIds(entries: readonly TaskThreadEntry[]) {
  const answered = answeredQuestionIds(entries)

  return entries.flatMap(entry => (entry.kind === 'question' && !answered.has(entry.id) ? [entry.id] : []))
}

function actorLabel(entry: TaskThreadEntry) {
  const owner = entry.sourceSession?.agentName ?? entry.actorType
  const delegated = entry.delegatedByUserId === undefined ? '' : ` delegated-by:${entry.delegatedByUserId}`

  return `${owner}:${entry.actorId}${delegated}`
}

function compactTimestamp(value: string) {
  return value.slice(0, 16).replace('T', ' ')
}

function entryKindLabel(entry: TaskThreadEntry, openQuestions: ReadonlySet<string>) {
  return `${entry.kind.toUpperCase()}${openQuestions.has(entry.id) ? ' [open]' : ''}`
}

function entryLines(entry: TaskThreadEntry, openQuestions: ReadonlySet<string>) {
  return [
    `${entryKindLabel(entry, openQuestions)} | ${actorLabel(entry)} | ${compactTimestamp(entry.createdAt)}`,
    openQuestions.has(entry.id) ? 'Open question needs answer.' : undefined,
    entry.replyToEntryId ? 'reply' : undefined,
    entry.sourceSession ? sourceSessionLabel(entry.sourceSession) : undefined,
    ...entry.content.split('\n')
  ].filter((line): line is string => RuntimeType.isString(line) && line.length > 0)
}

function timelineLines(entries: readonly TaskThreadEntry[], openQuestions: ReadonlySet<string>): readonly PanelLine[] {
  return entries.flatMap((entry, index) => [
    ...(index === 0 ? [] : [{ text: '' }]),
    ...entryLines(entry, openQuestions).map(line => ({
      text: line,
      ...(openQuestions.has(entry.id) ? { fg: '#FACC15' } : undefined)
    }))
  ])
}

export function ThreadTimeline(props: ThreadTimelineProps) {
  const openQuestions = () => new Set(openQuestionIds(props.entries))

  return (
    <ScrollableLinesPanel
      title="Thread"
      focused={props.focused}
      flexGrow={props.flexGrow}
      flexShrink={props.flexShrink}
      minHeight={props.minHeight}
      lines={timelineLines(props.entries, openQuestions())}
      scrollOffset={props.scrollOffset}
      visibleLineCount={props.visibleLineCount ?? 10}
      emptyText="No thread entries yet."
    />
  )
}
