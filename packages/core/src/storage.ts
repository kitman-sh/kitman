import * as Schema from 'effect/Schema'

const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'] as const

export const formatBytes = (bytes: number) => {
  const exponent = Math.min(units.length - 1, Math.floor(Math.log(Math.max(bytes, 1)) / Math.log(1024)))

  return `${Number((bytes / 1024 ** exponent).toFixed(1))} ${units[exponent]}`
}

/** How Settings and every refusal word each storage limit. */
export const storageLimitWords = {
  quota: (quotaBytes: number) => `${formatBytes(quotaBytes)} in all`,
  file: (fileBytes: number) => `${formatBytes(fileBytes)} per file`,
  run: (filesPerRun: number) => `${filesPerRun} files per Run`
}

export const maxRunFileRetentionDays = 3650

export const RunFileRetentionDays = Schema.NullOr(
  Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(maxRunFileRetentionDays))
)

const StoredFiles = Schema.Struct({ files: Schema.Int, bytes: Schema.Int })

/**
 * Where the Run Files the quota counts are: kept on top-level Runs, kept on child Runs (which the Runs list leaves out),
 * and held for uploads not finished yet. Refused, rejected, removed and expired files count for nothing.
 */
export const RunFileStorageBreakdown = Schema.Struct({
  topLevelRuns: StoredFiles,
  childRuns: StoredFiles,
  uploading: StoredFiles
})

export type RunFileStorageBreakdown = typeof RunFileStorageBreakdown.Type

/** Where the counted Run File bytes are, in the words Settings and the CLI show. */
export const runFileStorageWords = (breakdown: RunFileStorageBreakdown) =>
  [
    `${formatBytes(breakdown.topLevelRuns.bytes)} in ${breakdown.topLevelRuns.files} files on top-level Runs`,
    `${formatBytes(breakdown.childRuns.bytes)} in ${breakdown.childRuns.files} files on child Runs, which the Runs list leaves out`,
    `${formatBytes(breakdown.uploading.bytes)} held for ${breakdown.uploading.files} uploads not finished yet`
  ] as const

/** What a Workspace stores against its quota, in used and reserved bytes, and how long it keeps Run Files. */
export const WorkspaceStorageSettings = Schema.Struct({
  usedBytes: Schema.Int,
  /** Null when the deployment sets no quota. */
  quotaBytes: Schema.NullOr(Schema.Int),
  byPurpose: Schema.Struct({ runFile: Schema.Int, taskAsset: Schema.Int, checkpoint: Schema.Int }),
  limits: Schema.Struct({ fileBytes: Schema.Int, filesPerRun: Schema.Int }),
  runFiles: Schema.optionalKey(RunFileStorageBreakdown),
  /** Null keeps Run Files as long as their Run. */
  runFileRetentionDays: RunFileRetentionDays
})

export type WorkspaceStorageSettings = typeof WorkspaceStorageSettings.Type

export const WorkspaceStorageUpdate = Schema.Struct({ runFileRetentionDays: RunFileRetentionDays })

export type WorkspaceStorageUpdate = typeof WorkspaceStorageUpdate.Type

/** The settings saved, and how many available Run Files they expire. */
export const WorkspaceStorageSaved = Schema.Struct({ ...WorkspaceStorageSettings.fields, willExpire: Schema.Int })

export type WorkspaceStorageSaved = typeof WorkspaceStorageSaved.Type
