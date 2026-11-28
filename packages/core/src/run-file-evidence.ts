import type { RunEvidence } from './loop'
import type { RunFileView } from './run-file'

type StepFiles = { readonly step: string; readonly files: readonly RunFileView[] }

export type RunFileEvidence = {
  /** Kitman's recordings under the check that cites them; one no check cites sits under its Step alone. */
  readonly recorded: readonly (StepFiles & { readonly check?: string })[]
  /** Check files Kitman didn't keep, each with its reason. */
  readonly missing: readonly RunFileView[]
  /** What the agent attached: its claim, never evidence. */
  readonly onScreen: readonly RunFileView[]
  readonly kept: readonly StepFiles[]
}

const byStep = (files: readonly RunFileView[]) =>
  [...new Set(files.map(file => file.step))].map(step => ({ step, files: files.filter(file => file.step === step) }))

/** A Run's kept files by who made them, so that only what Kitman recorded can count as evidence. */
export const runFileEvidence = (input: {
  readonly files: readonly RunFileView[]
  readonly checks: readonly Pick<RunEvidence, 'step' | 'name' | 'fileIds'>[]
}): RunFileEvidence => {
  const files = input.files.toSorted((left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt))
  const available = files.filter(file => file.status === 'available')
  const recordings = available.filter(file => file.madeBy === 'check')

  const cited = input.checks.flatMap(check => {
    const ids = new Set(check.fileIds ?? [])
    const of = recordings.filter(file => ids.has(file.id))

    return of.length === 0 ? [] : [{ step: check.step, check: check.name, files: of }]
  })

  const citedIds = new Set(cited.flatMap(group => group.files.map(file => file.id)))

  return {
    recorded: [...cited, ...byStep(recordings.filter(file => !citedIds.has(file.id)))],
    missing: files.filter(file => file.madeBy === 'check' && (file.status === 'refused' || file.status === 'rejected')),
    onScreen: available.filter(file => file.madeBy === 'agent'),
    kept: byStep(available.filter(file => file.madeBy === 'program'))
  }
}
