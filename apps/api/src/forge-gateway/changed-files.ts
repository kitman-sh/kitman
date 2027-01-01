import * as Effect from 'effect/Effect'
import type { ChangeRequestChangedFile, RunDiffStatFile } from '@kitman/core'
import type { ChangedFile } from 'forges'

/** The most of one file's patch the Review page shows. */
export const patchLimit = 20_000

/** The forge's changed files in Kitman's terms, saying which patches it omitted and which Kitman cut short. */
export const changedFiles = (files: readonly ChangedFile[]): ChangeRequestChangedFile[] =>
  files.map(file => {
    const counts = {
      ...(file.previousPath === undefined ? undefined : { previousPath: file.previousPath }),
      ...(file.additions === undefined ? undefined : { additions: file.additions }),
      ...(file.deletions === undefined ? undefined : { deletions: file.deletions })
    }

    const base = { path: file.path, status: file.status, ...counts }

    if (file.isBinary === true) return { ...base, patchState: 'binary' }

    if (file.patch === undefined) return { ...base, patchState: 'omitted' }

    return file.patch.length > patchLimit
      ? { ...base, patch: file.patch.slice(0, patchLimit), patchState: 'truncated' }
      : { ...base, patch: file.patch, patchState: 'shown' }
  })

/** Converts a forge comparison's changed files into diff stat entries, flagging truncation or missing line counts. */
export const diffStatFromFiles = (
  files: readonly ChangedFile[],
  options: { readonly truncated?: boolean | undefined; readonly limit?: number | undefined } = {}
) => {
  const limit = options.limit ?? 300
  const truncated = options.truncated === true || files.length >= limit

  return {
    files: files.slice(0, limit).map((file): RunDiffStatFile => ({
      path: file.path,
      added: file.additions ?? null,
      removed: file.deletions ?? null
    })),
    truncated
  }
}

/** Lists the files, naming the head they were read at only when the branch held still across the read. */
export const filesAtHead = <Listed extends object, E, R>(read: {
  readonly head: Effect.Effect<string | undefined, E, R>
  readonly files: Effect.Effect<Listed, E, R>
}) =>
  Effect.gen(function* () {
    const before = yield* read.head
    const listed = yield* read.files
    const after = yield* read.head

    return before !== undefined && before === after ? { ...listed, headSha: after } : listed
  })
