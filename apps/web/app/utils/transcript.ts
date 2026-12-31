import type { AgentEvent, TranscriptEntry } from '@kitman/core'
import {
  commandOutOfMemoryLine,
  LiveEventTypes,
  loginOnlyProvidersIgnoredLine,
  loginRemovedLine,
  noWebSearchLine,
  openNetworkIgnoredLine,
  privateHostsIgnoredLine,
  refusedNetworkHostText,
  terminalOpenedLine
} from '@kitman/core/browser'
import type { JsonValue } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import { BrowserRequestError } from './browser-request'

export interface TranscriptModel {
  /** Unique by sequence, oldest first. */
  readonly entries: readonly TranscriptEntry[]
  /** Whether the view keeps the newest entry in sight. */
  readonly following: boolean
}

export const emptyTranscript: TranscriptModel = { entries: [], following: true }

export const withEntries = (model: TranscriptModel, entries: readonly TranscriptEntry[]): TranscriptModel => {
  const bySequence = new Map(model.entries.map(held => [held.sequence, held]))

  for (const arrived of entries) bySequence.set(arrived.sequence, arrived)

  return { ...model, entries: [...bySequence.values()].sort((left, right) => left.sequence - right.sequence) }
}

export const newestSequence = (model: TranscriptModel) => model.entries.at(-1)?.sequence ?? 0

/** The `after` to read when a live event announces new entries of the shown attempt; nothing when they are held. */
export const liveFetchAfter = (
  model: TranscriptModel,
  event: { readonly type: string; readonly data: unknown },
  shown: { readonly runId: string; readonly stepAttemptId: string }
) => {
  const data = RuntimeType.toJsonValue(event.data)

  if (event.type !== LiveEventTypes.RunTranscriptAppended || !RuntimeType.isJsonObject(data)) return undefined

  const { runId, stepAttemptId, sequence } = data

  if (runId !== shown.runId || stepAttemptId !== shown.stepAttemptId || !RuntimeType.isNumber(sequence))
    return undefined

  const newest = newestSequence(model)

  return sequence > newest ? newest : undefined
}

export const scrolled = (model: TranscriptModel, atNewest: boolean): TranscriptModel => ({
  ...model,
  following: atNewest
})

export const jumpedToLatest = (model: TranscriptModel): TranscriptModel => ({ ...model, following: true })

type Row<Kind extends string, Fields> = { readonly kind: Kind; readonly key: number; readonly at: string } & Fields

export type TranscriptRow =
  | Row<'message', { readonly role: 'assistant' | 'user'; readonly text: string }>
  | Row<
      'tool',
      {
        readonly name: string
        readonly summary: string
        readonly detail: string
        readonly result?: { readonly output: string; readonly isError: boolean }
      }
    >
  | Row<'output', { readonly output: string; readonly isError: boolean }>
  | Row<'file', { readonly path: string; readonly change: 'read' | 'changed' }>
  | Row<'question', { readonly text: string; readonly answer?: string }>
  | Row<'answer', { readonly text: string }>
  | Row<'steer', { readonly text: string }>
  | Row<'secret_refused', { readonly reference?: string; readonly host: string; readonly reason: string }>
  | Row<'command_out_of_memory', { readonly text: string }>
  | Row<'network_host_refused', { readonly text: string }>
  | Row<'no_web_search', { readonly text: string }>
  | Row<'private_hosts_ignored', { readonly text: string }>
  | Row<'open_network_ignored', { readonly text: string }>
  | Row<'login_removed', { readonly text: string }>
  | Row<'login_only_providers_ignored', { readonly text: string }>
  | Row<'terminal_opened', { readonly text: string }>
  | Row<'harness_error', { readonly text: string }>
  | Row<'lifecycle', { readonly label: string }>

const lifecycleLabels = {
  started: 'Session started',
  resumed: 'Session resumed',
  parked: 'Session parked until its Question closes',
  finished: 'Session finished',
  failed: 'Session failed',
  canceled: 'Session canceled'
} as const satisfies Record<Extract<AgentEvent, { kind: 'lifecycle' }>['state'], string>

const summaryFields = ['command', 'path', 'file_path', 'pattern', 'query', 'url']

const toolSummary = (args: JsonValue) => {
  if (RuntimeType.isJsonObject(args)) {
    const named = summaryFields.map(field => args[field]).find(RuntimeType.isString)

    if (named !== undefined) return named
  }

  return JSON.stringify(args)
}

/** Folds each tool result into its call and each answer into the Question before it. */
export const transcriptRows = (entries: readonly TranscriptEntry[]): readonly TranscriptRow[] => {
  const rows: TranscriptRow[] = []
  const calls = new Map<string, number>()

  for (const { sequence: key, createdAt: at, event } of entries) {
    switch (event.kind) {
      case 'message':
        rows.push({ kind: 'message', key, at, role: event.role, text: event.text })
        break
      case 'tool_call':
        calls.set(event.callId, rows.length)
        rows.push({
          kind: 'tool',
          key,
          at,
          name: event.name,
          summary: toolSummary(RuntimeType.toJsonValue(event.arguments)),
          detail: JSON.stringify(event.arguments, null, 2)
        })
        break
      case 'tool_result': {
        const index = calls.get(event.callId)
        const call = index === undefined ? undefined : rows[index]
        const result = { output: event.output, isError: event.isError ?? false }

        if (index !== undefined && call?.kind === 'tool') rows[index] = { ...call, result }
        else rows.push({ kind: 'output', key, at, ...result })

        break
      }

      case 'file':
        rows.push({ kind: 'file', key, at, path: event.path, change: event.change })
        break
      case 'question':
        rows.push({ kind: 'question', key, at, text: event.text })
        break
      case 'answer': {
        const index = rows.findLastIndex(row => row.kind === 'question')
        const question = rows[index]

        if (question?.kind === 'question' && question.answer === undefined)
          rows[index] = { ...question, answer: event.text }
        else rows.push({ kind: 'answer', key, at, text: event.text })

        break
      }

      case 'steer':
        rows.push({ kind: 'steer', key, at, text: event.text })
        break
      case 'secret_refused':
        rows.push({
          kind: 'secret_refused',
          key,
          at,
          ...(event.reference === undefined ? undefined : { reference: event.reference }),
          host: event.host,
          reason: event.reason
        })
        break
      case 'command_out_of_memory':
        rows.push({ kind: 'command_out_of_memory', key, at, text: commandOutOfMemoryLine(event) })
        break
      case 'network_host_refused':
        rows.push({ kind: 'network_host_refused', key, at, text: refusedNetworkHostText(event) })
        break
      case 'no_web_search':
        rows.push({ kind: 'no_web_search', key, at, text: noWebSearchLine(event) })
        break
      case 'private_hosts_ignored':
        rows.push({ kind: 'private_hosts_ignored', key, at, text: privateHostsIgnoredLine(event) })
        break
      case 'open_network_ignored':
        rows.push({ kind: 'open_network_ignored', key, at, text: openNetworkIgnoredLine(event) })
        break
      case 'login_removed':
        rows.push({ kind: 'login_removed', key, at, text: loginRemovedLine })
        break
      case 'login_only_providers_ignored':
        rows.push({ kind: 'login_only_providers_ignored', key, at, text: loginOnlyProvidersIgnoredLine(event) })
        break
      case 'terminal_opened':
        rows.push({ kind: 'terminal_opened', key, at, text: terminalOpenedLine(event) })
        break
      case 'harness_error':
        rows.push({ kind: 'harness_error', key, at, text: event.text })
        break
      case 'lifecycle':
        rows.push({ kind: 'lifecycle', key, at, label: lifecycleLabels[event.state] })
        break
    }
  }

  return rows
}

export const transcriptRefusal = (error: Error | null, repository: string | undefined) =>
  error instanceof BrowserRequestError && error.kind === 'forbidden'
    ? `You can see this Run’s progress but not its Transcript, because you can’t read ${repository === undefined ? 'its repository' : `the repository ${repository}`}.`
    : undefined
