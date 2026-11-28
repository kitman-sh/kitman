import { Atom } from '@effect/atom-vue'
import type { TranscriptRetention } from '@kitman/core'
import { kitmanRuntime, withApi } from './kitman-atoms'

export type RetentionDraft = { readonly keep: 'run' | 'days'; readonly days: string }

export const retentionDraft = (retention: TranscriptRetention): RetentionDraft =>
  retention.days === null ? { keep: 'run', days: '' } : { keep: 'days', days: String(retention.days) }

export const retentionFromDraft = (
  draft: RetentionDraft
): { readonly ok: true; readonly value: TranscriptRetention } | { readonly ok: false; readonly error: string } => {
  if (draft.keep === 'run') return { ok: true, value: { days: null } }

  const days = draft.days.trim()

  return /^[1-9]\d*$/.test(days)
    ? { ok: true, value: { days: Number(days) } }
    : { ok: false, error: 'Enter a whole number of days, 1 or more.' }
}

export const transcriptRetentionAtom = Atom.family((workspaceId: string) =>
  kitmanRuntime.atom(withApi(api => api.getTranscriptRetention(workspaceId)))
)

export const setTranscriptRetentionAtom = kitmanRuntime.fn(
  (input: { readonly workspaceId: string; readonly retention: TranscriptRetention }) =>
    withApi(api => api.setTranscriptRetention(input.workspaceId, input.retention))
)
