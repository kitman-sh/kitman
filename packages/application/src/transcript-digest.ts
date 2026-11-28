/** One Transcript entry as read for a digest, its text already cut to the read's widest limit. */
export type ReadEntry = {
  readonly stepAttemptId: string
  readonly sequence: number
  readonly kind: string
  readonly text: string
  /** A failed tool call, a refused secret or a failed agent session. */
  readonly error: boolean
  /** How many entries its step attempt has, when the read sampled them; the entries read otherwise. */
  readonly attemptEntries?: number
}

export type DigestEntry = {
  readonly stepAttemptId: string
  readonly sequence: number
  readonly kind: string
  readonly text: string
}

/** A Run's entries as a digest keeps them, by step attempt in the order read. */
export type RunDigest = {
  readonly entries: readonly DigestEntry[]
  /** Entries the digest left out. */
  readonly omitted?: number
}

/** How long each kind of entry's text may be; tool output is cut hardest, errors least. */
export type TextLimits = { readonly toolResult: number; readonly error: number; readonly other: number }

export const digestLimits: TextLimits = { toolResult: 160, error: 400, other: 240 }

const bytes = <A extends object>(value: A) => Buffer.byteLength(JSON.stringify(value))

const cut = (text: string, limit: number) => (text.length <= limit ? text : `${text.slice(0, limit - 1)}…`)

const limitOf = (entry: ReadEntry, limits: TextLimits) =>
  entry.error ? limits.error : entry.kind === 'tool_result' ? limits.toolResult : limits.other

/** Indices 0..n-1, coarsest spread first: a prefix of the order samples the whole range from start to end. */
const spreadOrder = (n: number) => {
  const order: number[] = []
  const seen = new Set<number>()
  let step = 1

  while (step * 2 < n) step *= 2

  for (; step >= 1; step /= 2)
    for (let index = 0; index < n; index += step)
      if (!seen.has(index)) {
        seen.add(index)
        order.push(index)
      }

  return order
}

/**
 * One step attempt's entries within `budget` bytes: its start and end, then its errors, then entries spread evenly
 * across it, so a long attempt keeps where it began as well as where it ended.
 */
const digestAttempt = (entries: readonly ReadEntry[], budget: number, limits: TextLimits) => {
  const trimmed = entries.map((entry): DigestEntry => ({
    stepAttemptId: entry.stepAttemptId,
    sequence: entry.sequence,
    kind: entry.kind,
    text: cut(entry.text, limitOf(entry, limits))
  }))

  const ends = [0, 1, 2, entries.length - 1, entries.length - 2, entries.length - 3]
  const errors = entries.flatMap((entry, index) => (entry.error ? [index] : []))

  const priority = [...new Set([...ends, ...errors, ...spreadOrder(entries.length)])].filter(
    index => index >= 0 && index < entries.length
  )

  const kept = new Set<number>()
  let used = 0

  for (const index of priority) {
    const entry = trimmed[index]
    const size = entry === undefined ? 0 : bytes(entry) + 1

    if (used + size > budget) continue
    kept.add(index)
    used += size
  }

  const read = Math.max(entries.length, entries[0]?.attemptEntries ?? 0)

  return { entries: trimmed.filter((_, index) => kept.has(index)), omitted: read - kept.size }
}

/** A Run's entries within `budget` bytes, shared out per step attempt in the order read. */
export const digestRun = (entries: readonly ReadEntry[], budget: number, limits: TextLimits): RunDigest => {
  const attempts = new Map<string, ReadEntry[]>()

  for (const entry of entries) {
    const attempt = attempts.get(entry.stepAttemptId)

    if (attempt === undefined) attempts.set(entry.stepAttemptId, [entry])
    else attempt.push(entry)
  }

  const all = [...attempts.values()]
  // An attempt that needs less than its share leaves the rest to the attempts after it.
  let left = budget
  let omitted = 0
  const kept: DigestEntry[] = []

  for (const [index, attempt] of all.entries()) {
    const digest = digestAttempt(attempt, Math.floor(left / (all.length - index)), limits)

    kept.push(...digest.entries)
    omitted += digest.omitted
    left -= bytes(digest.entries)
  }

  return { entries: kept, ...(omitted === 0 ? undefined : { omitted }) }
}

/** Runs' entries within `budget` bytes in all, shared out per Run; a Run that needs less leaves the rest to the others. */
export const digestRuns = <R extends { readonly entries: readonly ReadEntry[] }>(
  runs: readonly R[],
  budget: number,
  limits: TextLimits
) => {
  type Digest = Omit<R, 'entries'> & RunDigest

  const digests: Digest[] = Array.from({ length: runs.length })

  const smallestFirst = runs.map((run, index) => ({ run, index, size: bytes(run) })).sort((a, b) => a.size - b.size)

  // The array's brackets, and a comma after each Run.
  let left = budget - 2 - runs.length

  smallestFirst.forEach(({ run: { entries, ...run }, index }, position) => {
    const share = Math.floor(left / (runs.length - position))
    const header = bytes({ ...run, entries: [], omitted: 1_000_000 })
    const made: Digest = { ...run, ...digestRun(entries, Math.max(0, share - header), limits) }

    left -= bytes(made)
    digests[index] = made
  })

  return digests
}
