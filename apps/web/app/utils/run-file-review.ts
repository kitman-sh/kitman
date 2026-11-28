import type { RunEvidence, RunFileList, RunFileView, WorkspaceStorageSettings } from '@kitman/core'
import { runFileEvidence } from '@kitman/core/run-file-evidence'
import { plural, shownFile, type ShownFile } from './run-files'

type Mark = 'before' | 'after'

const markOf = (text: string | undefined): Mark | undefined => {
  const word = text?.toLowerCase().match(/(?:^|[^a-z])(before|after)(?:[^a-z]|$)/u)?.[1]

  return word === 'before' || word === 'after' ? word : undefined
}

const marked = (file: RunFileView) => markOf(file.name) ?? markOf(file.caption)

/** The latest Step whose screenshots include one marked before and one marked after. */
const pairOf = (images: readonly RunFileView[]) =>
  [...new Set(images.map(image => image.step))]
    .flatMap(step => {
      const ofStep = images.filter(image => image.step === step)
      const before = ofStep.find(image => marked(image) === 'before')
      const after = ofStep.find(image => marked(image) === 'after')

      return before === undefined || after === undefined ? [] : [{ before: before.id, after: after.id, step }]
    })
    .at(-1)

export type ReviewFilesView =
  | { readonly state: 'locked' | 'empty'; readonly title: string; readonly detail: string }
  | {
      readonly state: 'files'
      /** Any two kept screenshots can be compared; a before and after pair opens first. */
      readonly compare?: {
        readonly images: readonly ShownFile[]
        readonly pair?: { readonly before: string; readonly after: string; readonly step: string }
      }
      readonly recorded: readonly {
        readonly step: string
        readonly check?: string
        readonly files: readonly ShownFile[]
      }[]
      readonly missing: readonly ShownFile[]
      readonly onScreen: readonly ShownFile[]
      readonly kept: readonly { readonly step: string; readonly files: readonly ShownFile[] }[]
    }

/** A Run's files as a reviewer weighs them: Kitman's recordings as evidence, the agent's as its claim. */
export const reviewFilesView = (
  list: RunFileList,
  options: {
    readonly checks: readonly Pick<RunEvidence, 'step' | 'name' | 'fileIds'>[]
    readonly storage?: WorkspaceStorageSettings | undefined
  }
): ReviewFilesView => {
  if ('count' in list)
    return {
      state: 'locked',
      title: `This Run kept ${plural(list.count, 'file')}`,
      detail: 'Seeing them takes read access to the Run’s repository, the same access diffs and Transcripts take.'
    }

  const sorted = runFileEvidence({ files: list.files, checks: options.checks })
  const shown = (file: RunFileView) => shownFile(file, { storage: options.storage })

  const groups = <G extends { readonly files: readonly RunFileView[] }>(of: readonly G[]) =>
    of.map(group => ({ ...group, files: group.files.map(shown) }))

  const images = [
    ...sorted.onScreen,
    ...sorted.kept.flatMap(group => group.files),
    ...sorted.recorded.flatMap(group => group.files)
  ]
    .filter(file => file.kind === 'image')
    .toSorted((left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt))

  if (sorted.recorded.length + sorted.missing.length + sorted.onScreen.length + sorted.kept.length === 0)
    return {
      state: 'empty',
      title: 'No screenshots or recordings',
      detail: 'The agent attached none and no check recorded any. Judge this change by its diff and checks.'
    }

  const pair = pairOf(images)

  return {
    state: 'files',
    ...(images.length < 2
      ? undefined
      : { compare: { images: images.map(shown), ...(pair === undefined ? undefined : { pair }) } }),
    recorded: groups(sorted.recorded),
    missing: sorted.missing.map(shown),
    onScreen: sorted.onScreen.map(shown),
    kept: groups(sorted.kept)
  }
}
