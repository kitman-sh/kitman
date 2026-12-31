/** A single file's line counts in a Run diff stat; null when the forge omitted that count. */
export interface RunDiffStatFile {
  readonly path: string
  readonly added: number | null
  readonly removed: number | null
}

/** A Run's persisted diff stat against its base at one head SHA. */
export interface RunDiffStat {
  readonly runId: string
  readonly baseSha: string
  readonly headSha: string
  readonly files: readonly RunDiffStatFile[]
  readonly complete: boolean
  readonly at: Date
}

/** What the forge gateway returns for a Run diff stat comparison. */
export interface RunDiffStatListing {
  readonly baseSha: string
  readonly files: readonly RunDiffStatFile[]
  readonly truncated?: boolean | undefined
}

export type RunDiffStatJobStatus = 'pending' | 'done' | 'failed'

const diffStatShaPattern = /^[0-9a-f]{7,64}$/i

/** Returns a normalized lowercase commit SHA, or undefined for branch/ref strings such as `origin/main`. */
export function normalizeDiffStatSha(value: string | null | undefined): string | undefined {
  if (value === null || value === undefined) return undefined
  const trimmed = value.trim().toLowerCase()

  return diffStatShaPattern.test(trimmed) ? trimmed : undefined
}
