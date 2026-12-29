import type { RunFileList, RunFileView, WorkspaceStorageSettings } from '@kitman/core'
import {
  formatBytes,
  isRunFileRefusalReason,
  LiveEventTypes,
  runFileRefusalWords,
  runFileTryWords,
  storageLimitWords
} from '@kitman/core/browser'
import * as RuntimeType from '@kitman/core/runtime-type'
import { kitmanTimestamp } from '~~/shared/types/date-format'

export type RunFileFilter = 'all' | RunFileView['kind']

export type RunFileMakerFilter = 'all' | RunFileView['madeBy']

export const runFileFilters = [
  { value: 'all', label: 'All' },
  { value: 'image', label: 'Images' },
  { value: 'video', label: 'Videos' },
  { value: 'html', label: 'Previews' },
  { value: 'text', label: 'Logs' },
  { value: 'other', label: 'Other' }
] as const satisfies readonly { readonly value: RunFileFilter; readonly label: string }[]

export const runFileMakers = {
  agent: {
    label: 'Attached by the agent',
    short: 'Agent',
    subject: 'the agent',
    means:
      'The Step’s agent captured this and attached it. Treat it as a claim; Kitman checked only that the bytes match what the agent declared.'
  },
  program: {
    label: 'Kept by the Loop',
    short: 'Loop',
    subject: 'the Loop',
    means: 'The Loop’s program wrote this with file(). It records what the program computed.'
  },
  check: {
    label: 'Recorded by Kitman',
    short: 'Kitman',
    subject: 'Kitman’s check',
    means: 'Recorded by Kitman while it ran this check. This is evidence, not the agent’s word.'
  }
} as const satisfies Record<RunFileView['madeBy'], Record<'label' | 'short' | 'subject' | 'means', string>>

const kindNames = {
  image: 'screenshot',
  video: 'video',
  html: 'preview',
  text: 'log',
  other: 'file'
} as const satisfies Record<RunFileView['kind'], string>

/** A kept file has no `line`; every other state says what happened to it, and mostly why. */
export type FileState = {
  readonly tone: 'kept' | 'uploading' | 'not-kept' | 'gone'
  readonly line?: string
  /** The exact time behind a date in the line, for its tooltip. */
  readonly exact?: string
  readonly why?: string
}

type StateContext = { readonly storage?: WorkspaceStorageSettings | undefined }

const capitalized = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}`

const freeSpace = 'Workspace admins can free space in Settings › Storage.'

const refusal = (file: RunFileView, storage: WorkspaceStorageSettings | undefined) => {
  if (file.reason !== undefined && isRunFileRefusalReason(file.reason) && file.limit !== undefined) {
    const words = `${runFileRefusalWords({ reason: file.reason, limit: file.limit, actual: file.actual })}.`

    return file.reason === 'quota' ? `${words} ${freeSpace}` : words
  }

  switch (file.reason) {
    case 'quota':
      return storage?.quotaBytes == null
        ? `Workspace storage is full. ${freeSpace}`
        : `Workspace storage is full: ${formatBytes(storage.usedBytes)} of ${formatBytes(storage.quotaBytes)} used. ${freeSpace}`
    case 'too_large':
      return storage === undefined
        ? `Over the per-file limit: ${formatBytes(file.byteSize)}.`
        : `Over ${storageLimitWords.file(storage.limits.fileBytes)}: ${formatBytes(file.byteSize)}.`
    case 'too_many':
      return storage === undefined
        ? 'Over the limit of files per Run.'
        : `Over ${storageLimitWords.run(storage.limits.filesPerRun)}.`
    case 'name_taken':
      return 'The Step already kept a different file under this name.'
    default:
      return 'Kitman keeps images, videos, HTML, text, logs, PDFs and archives as Run Files; structured data belongs in an Output or an artifact.'
  }
}

/** Why a file expired early: the Workspace's storage was full, and a newer file needed its room. */
const prunedReason = 'pruned'

const prunedWhy =
  'Removed to make room for a newer file once the Workspace’s storage was full. The oldest files of settled Runs go first.'

/** What a file's tile and viewer say about its status; a kept file says nothing. */
export const fileState = (file: RunFileView, context: StateContext): FileState => {
  const maker = runFileMakers[file.madeBy]

  switch (file.status) {
    case 'available':
      return { tone: 'kept' }
    case 'uploading':
      return {
        tone: 'uploading',
        line: `Uploading · ${formatBytes(file.byteSize)}`,
        why: `${capitalized(maker.subject)} is uploading it. It appears here once Kitman has checked it.`
      }
    case 'refused':
      return { tone: 'not-kept', line: 'Not kept', why: refusal(file, context.storage) }
    case 'rejected':
      return {
        tone: 'not-kept',
        line: 'Not kept',
        why:
          file.reason === 'discarded'
            ? 'The Run settled before its upload finished, so Kitman discarded it.'
            : `Its bytes didn’t match the size and digest ${maker.subject} declared, so Kitman deleted them.`
      }
    case 'removing':
    case 'removed': {
      if (file.reason === prunedReason && file.removedBy === undefined)
        return { tone: 'gone', line: 'Expiring', why: prunedWhy }

      const removed = kitmanTimestamp(file.removedAt)

      return {
        tone: 'gone',
        line: `Removed by ${file.removedBy ?? 'someone'}, ${removed.label}`,
        ...(removed.exact === undefined ? undefined : { exact: removed.exact }),
        ...(file.reason === undefined ? undefined : { why: `“${file.reason}”` })
      }
    }

    case 'expired': {
      const expired = kitmanTimestamp(file.removedAt, { style: 'date' })

      return {
        tone: 'gone',
        line: `Expired ${expired.label}`,
        ...(expired.exact === undefined ? undefined : { exact: expired.exact }),
        why: file.reason === prunedReason ? prunedWhy : 'Removed with the Workspace’s retention for Run files.'
      }
    }
  }
}

export type ShownFile = RunFileView & {
  readonly state: FileState
  /** The tile's accessible name: its name, kind, maker and size. */
  readonly label: string
}

export const shownFile = (file: RunFileView, context: StateContext): ShownFile => ({
  ...file,
  state: fileState(file, context),
  label: [
    file.name,
    kindNames[file.kind],
    runFileMakers[file.madeBy].label.toLowerCase(),
    formatBytes(file.byteSize),
    ...runFileTryWords(file)
  ].join(', ')
})

const isGone = (file: RunFileView) =>
  file.status === 'removing' || file.status === 'removed' || file.status === 'expired'

const isKept = (file: RunFileView) => file.status === 'available'

const oldestFirst = (files: readonly RunFileView[]) =>
  files.toSorted((left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt))

/** A Step's captioned screenshots in the order they were kept, when there is more than one. */
export const walkthroughOf = (files: readonly ShownFile[]) => {
  const captioned = files.filter(file => file.kind === 'image' && isKept(file) && file.caption !== undefined)

  return captioned.length > 1 ? captioned : []
}

export const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`

const lockedDetail =
  'Seeing them takes read access to the Run’s repository, the same access diffs and Transcripts take, because screenshots and logs can show source.'

export type RunFilesView =
  | { readonly state: 'locked'; readonly title: string; readonly detail: string }
  | { readonly state: 'empty'; readonly title: string; readonly detail: string }
  | {
      readonly state: 'files'
      readonly summary: string
      readonly chips: readonly {
        readonly value: RunFileFilter
        readonly label: string
        readonly count: number
        /** A kind the Run kept no file of, so it has nothing to filter to. */
        readonly disabled: boolean
      }[]
      readonly quota?: { readonly title: string; readonly detail: string }
      readonly removed: readonly ShownFile[]
      readonly groups: readonly {
        readonly step: string
        readonly files: readonly ShownFile[]
        readonly walkthrough: readonly ShownFile[]
      }[]
    }

/** The Run page's Files: grouped by Step, filtered by kind, with counts of what each kind kept. */
export const runFilesView = (
  list: RunFileList,
  options: {
    readonly filter: RunFileFilter
    readonly maker?: RunFileMakerFilter
    readonly storage?: WorkspaceStorageSettings | undefined
  }
): RunFilesView => {
  if ('count' in list)
    return { state: 'locked', title: `This Run kept ${plural(list.count, 'file')}`, detail: lockedDetail }

  if (list.files.length === 0)
    return {
      state: 'empty',
      title: 'No files yet',
      detail:
        'Agents attach screenshots, recordings and previews as they work, and Kitman’s checks keep what they record. Files appear here as each Step adds them.'
    }

  const context = { storage: options.storage }
  const files = oldestFirst(list.files)
  const kept = files.filter(isKept)
  const uploading = files.filter(file => file.status === 'uploading').length
  const gone = files.filter(isGone)

  const shown = files.filter(
    file =>
      (options.filter === 'all' || file.kind === options.filter) &&
      (options.maker === undefined || options.maker === 'all' || file.madeBy === options.maker)
  )

  const steps = [...new Set(shown.filter(file => !isGone(file)).map(file => file.step))]
  const overQuota = files.filter(file => file.status === 'refused' && file.reason === 'quota').length

  return {
    state: 'files',
    summary: [
      gone.length
        ? `${plural(kept.length, 'file')} kept · ${gone.length} removed`
        : `${plural(kept.length, 'file')} from ${plural(new Set(kept.map(file => file.step)).size, 'Step')} · ${formatBytes(kept.reduce((sum, file) => sum + file.byteSize, 0))}`,
      ...(uploading ? [`${uploading} uploading`] : [])
    ].join(' · '),
    chips: runFileFilters.map(chip => {
      const count = chip.value === 'all' ? kept.length : kept.filter(file => file.kind === chip.value).length

      return { ...chip, count, disabled: count === 0 }
    }),
    ...(overQuota === 0
      ? undefined
      : {
          quota: {
            title: `${plural(overQuota, 'file')} wasn’t kept: Workspace storage is full`,
            detail: `The Workspace uses ${
              options.storage?.quotaBytes == null
                ? 'all its storage'
                : `${formatBytes(options.storage.usedBytes)} of ${formatBytes(options.storage.quotaBytes)}`
            }. Free space by shortening how long Run files are kept, or ask your Workspace admin.`
          }
        }),
    removed: shown.filter(isGone).map(file => shownFile(file, context)),
    groups: steps.map(step => {
      const stepFiles = shown.filter(file => file.step === step && !isGone(file)).map(file => shownFile(file, context))

      return {
        step,
        files: stepFiles,
        walkthrough: options.filter === 'all' || options.filter === 'image' ? walkthroughOf(stepFiles) : []
      }
    })
  }
}

export type StepFilesView =
  | { readonly state: 'locked'; readonly aside: string; readonly title: string }
  | { readonly state: 'empty'; readonly aside: string; readonly title: string }
  | {
      readonly state: 'files'
      readonly aside: string
      readonly files: readonly ShownFile[]
      readonly walkthrough: readonly ShownFile[]
      /** Files earlier or later attempts of the Step kept, which another attempt shows. */
      readonly otherAttempts: number
    }

/** The Step view's Files: the shown attempt's files and the Step's own, oldest first. */
export const stepFilesView = (
  list: RunFileList,
  options: {
    readonly step: string
    readonly attemptId?: string | undefined
    readonly storage?: WorkspaceStorageSettings | undefined
  }
): StepFilesView => {
  if ('count' in list)
    return {
      state: 'locked',
      aside: 'Needs repository access',
      title: `${plural(list.count, 'file')}. Seeing them takes read access to the Run’s repository.`
    }

  const ofStep = oldestFirst(list.files.filter(file => file.step === options.step && !isGone(file)))

  const ofAttempt = (file: RunFileView) =>
    options.attemptId === undefined || file.stepAttemptId === undefined || file.stepAttemptId === options.attemptId

  const files = ofStep.filter(ofAttempt).map(file => shownFile(file, { storage: options.storage }))
  const kept = files.filter(isKept).length
  const uploading = files.filter(file => file.status === 'uploading').length

  if (files.length === 0) return { state: 'empty', aside: '0', title: 'This Step kept no files.' }

  return {
    state: 'files',
    aside: uploading === 0 ? String(kept) : kept === 0 ? `${uploading} uploading` : `${kept} · ${uploading} uploading`,
    files,
    walkthrough: walkthroughOf(files),
    otherAttempts: ofStep.length - files.length
  }
}

const announced = {
  uploading: 'is uploading',
  available: 'is kept',
  refused: 'wasn’t kept',
  rejected: 'wasn’t kept',
  removing: 'was removed',
  removed: 'was removed',
  expired: 'expired'
} as const satisfies Record<RunFileView['status'], string>

/** What a live region says about the files whose status changed between two reads. */
export const fileAnnouncements = (before: readonly RunFileView[], after: readonly RunFileView[]) => {
  const was = new Map(before.map(file => [file.id, announced[file.status]]))

  return after.flatMap(file => {
    const now = announced[file.status]

    return was.get(file.id) === now ? [] : [`${file.name} ${now}.`]
  })
}

export const isRunFileChange = (event: { readonly type: string; readonly data: unknown }, runId: string) =>
  event.type === LiveEventTypes.RunFileChanged &&
  RuntimeType.isObject(event.data) &&
  event.data !== null &&
  'runId' in event.data &&
  event.data.runId === runId
