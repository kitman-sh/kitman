import { describe, expect, it } from '@effect/vitest'
import { digestLimits, digestRuns, type ReadEntry } from './transcript-digest'

const entry = (stepAttemptId: string, sequence: number, overrides: Partial<ReadEntry> = {}): ReadEntry => ({
  stepAttemptId,
  sequence,
  kind: 'tool_result',
  text: 'x'.repeat(2_000),
  error: false,
  ...overrides
})

/** 50 Runs of 2,000 entries with 2,000-character tool output each: about 200 MB read in full. */
const overCap = Array.from({ length: 50 }, (_, run) => ({
  runId: `run-${run}`,
  entries: Array.from({ length: 2_000 }, (_, index) =>
    entry(`run-${run}-attempt-${Math.floor(index / 500)}`, (index % 500) + 1)
  )
}))

describe('Transcript digest', () => {
  it('keeps an over-cap read within its budget, every Run and attempt in it', () => {
    const digest = digestRuns(overCap, 180_000, digestLimits)

    expect(Buffer.byteLength(JSON.stringify(digest))).toBeLessThanOrEqual(180_000)
    expect(digest).toHaveLength(50)

    for (const run of digest) expect(new Set(run.entries.map(kept => kept.stepAttemptId)).size).toBe(4)
  })

  it('covers each attempt from start to end and cuts tool output hard', () => {
    const [run] = digestRuns(overCap.slice(0, 1), 20_000, digestLimits)
    const entries = run?.entries ?? []

    for (const attempt of [0, 1, 2, 3]) {
      const sequences = entries
        .filter(kept => kept.stepAttemptId === `run-0-attempt-${attempt}`)
        .map(kept => kept.sequence)

      expect(sequences[0]).toBe(1)
      expect(sequences.at(-1)).toBe(500)
      expect(sequences.some(sequence => sequence > 200 && sequence < 300)).toBe(true)
    }

    expect(run?.omitted).toBe(2_000 - entries.length)
    expect(Math.max(...entries.map(kept => kept.text.length))).toBeLessThanOrEqual(digestLimits.toolResult)
  })

  it('keeps an error in the middle of a long attempt, with more of its text', () => {
    const entries = Array.from({ length: 400 }, (_, index) =>
      entry('attempt', index + 1, index === 233 ? { error: true, text: `E${'r'.repeat(1_000)}` } : {})
    )

    const [run] = digestRuns([{ runId: 'run', entries }], 4_000, digestLimits)
    const kept = run?.entries.find(found => found.sequence === 234)

    expect(kept?.text).toHaveLength(digestLimits.error)
  })

  it('counts the entries a sampled read never fetched as left out', () => {
    const sampled = [1, 2, 250, 499, 500].map(sequence => entry('attempt', sequence, { attemptEntries: 500 }))
    const [run] = digestRuns([{ runId: 'run', entries: sampled }], 10_000, digestLimits)

    expect(run?.entries).toHaveLength(5)
    expect(run?.omitted).toBe(495)
  })

  it('keeps every entry of a short Run whole, within its limits', () => {
    const entries = [entry('attempt', 1, { kind: 'tool_call', text: 'bun test' }), entry('attempt', 2, { text: 'ok' })]

    expect(digestRuns([{ runId: 'run', entries }], 10_000, digestLimits)).toEqual([
      {
        runId: 'run',
        entries: [
          { stepAttemptId: 'attempt', sequence: 1, kind: 'tool_call', text: 'bun test' },
          { stepAttemptId: 'attempt', sequence: 2, kind: 'tool_result', text: 'ok' }
        ]
      }
    ])
  })
})
