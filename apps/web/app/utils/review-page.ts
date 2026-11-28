import type { ChangeRequest, ChangeRequestChangedFile, ChangeRequestFiles, Run, RunShow } from '@kitman/core'
import { ForgeLabels } from '@kitman/core/browser'
import * as RuntimeType from '@kitman/core/runtime-type'
import { trustPanel } from '@kitman/core/trust-panel'
import type { TrustStatus } from '@kitman/core/trust-panel'
import { runFindings } from './run-page'
import type { RunStatusGlyph, RunStatusRole } from './run-status'

export type ReviewSection = 'said' | 'gaps' | 'files' | 'findings' | 'history'

export type ReviewFiles =
  | { readonly kind: 'loading' }
  | { readonly kind: 'listed'; readonly files: readonly ChangeRequestChangedFile[]; readonly more: boolean }
  | { readonly kind: 'on_forge'; readonly label: string; readonly url: string }

/** Each trust row's glyph and colour role; a claim is drawn like evidence still to come. */
export const trustGlyphs: Record<TrustStatus, { readonly glyph: RunStatusGlyph; readonly role: RunStatusRole }> = {
  failed: { glyph: 'cross', role: 'failed' },
  partial: { glyph: 'check-dot', role: 'blocked-partial' },
  unproved: { glyph: 'clock', role: 'neutral' },
  verified: { glyph: 'check', role: 'done' },
  claims: { glyph: 'clock', role: 'neutral' }
}

const working: readonly Run['status'][] = ['pending', 'running', 'blocked']

const forgeNames: Record<ChangeRequest['provider'], string> = { ...ForgeLabels, generic_git: 'the forge' }

const stringsOf = (output: RunShow['steps'][number]['output'], field: string) => {
  const json = output === undefined ? undefined : RuntimeType.toJsonValue(output)
  const value = RuntimeType.isJsonObject(json) ? json[field] : undefined

  if (RuntimeType.isString(value)) return [value]

  return Array.isArray(value) ? value.filter(RuntimeType.isString) : []
}

const filesOf = (files: ChangeRequestFiles | undefined): ReviewFiles => {
  if (files === undefined) return { kind: 'loading' }

  return files.files === undefined
    ? { kind: 'on_forge', label: `Open on ${files.forge}`, url: files.url }
    : { kind: 'listed', files: files.files, more: files.more === true }
}

/** The Review page: what the agent says, its open gaps before what it changed, the trust panel and what a person can do. */
export const reviewView = (input: {
  readonly shown: RunShow
  readonly task?: { readonly taskKey?: string; readonly title: string; readonly acceptanceCriteria: readonly string[] }
  readonly changeRequest?: ChangeRequest
  readonly files?: ChangeRequestFiles
}) => {
  const { shown, changeRequest } = input
  const trust = trustPanel({ shown, acceptanceCriteria: input.task?.acceptanceCriteria ?? [], changeRequest })
  const merged = changeRequest?.status === 'merged'
  const running = working.includes(shown.run.status)
  const forge = changeRequest === undefined ? 'the forge' : forgeNames[changeRequest.provider]

  return {
    header: {
      ...(input.task?.taskKey === undefined ? undefined : { taskKey: input.task.taskKey }),
      ...(input.task === undefined ? undefined : { taskTitle: input.task.title }),
      agent: `${shown.header.loopTitle} agent`,
      title: changeRequest?.title ?? shown.header.changeRequest?.title ?? shown.header.loopTitle
    },
    said: {
      summaries: shown.steps.flatMap(step => stringsOf(step.output, 'summary')),
      claims: shown.steps.flatMap(step => stringsOf(step.output, 'claims'))
    },
    sections: [
      'said',
      ...(trust.gaps.length > 0 ? ['gaps' as const] : []),
      'files',
      'findings',
      'history'
    ] satisfies ReviewSection[],
    gaps: trust.gaps,
    trust,
    files: filesOf(input.files),
    findings: runFindings(shown.findings),
    merged,
    actions: {
      ask: running && !merged,
      requestChanges: !running && !merged && changeRequest !== undefined,
      ...(changeRequest === undefined || merged
        ? undefined
        : {
            merge: {
              label: `Approve and merge on ${forge}`,
              href: changeRequest.url,
              description: `Opens the ChangeRequest on ${forge}`
            }
          })
    }
  }
}

export type ReviewView = ReturnType<typeof reviewView>
