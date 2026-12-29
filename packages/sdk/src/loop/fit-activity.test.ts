import { describe, expect, it } from '@effect/vitest'
import type { ProjectActivityResult } from './activities'
import { activityMaxBytes, fitActivity } from './fit-activity'

const bytes = (value: ProjectActivityResult) => new TextEncoder().encode(JSON.stringify(value)).byteLength

/** Activity newest first: Run 0, change 0 and a Run's highest sequence are the newest. */
const activity = (size: { runs: number; entries: number; changes: number; text?: string }): ProjectActivityResult => ({
  mission: { id: 'mission-1', name: 'Launch' },
  runs: Array.from({ length: size.runs }, (_, run) => ({
    runId: `run-${run}`,
    loopId: 'build',
    status: 'failed',
    taskKey: `KIT-${run}`,
    taskTitle: 'Rate-limit the API',
    summary: 'verify failed',
    entries: Array.from({ length: size.entries }, (_entry, index) => ({
      stepAttemptId: `run-${run}-implement`,
      sequence: size.entries - index,
      kind: 'tool_result',
      text: size.text ?? 'x'.repeat(2000)
    }))
  })),
  taskChanges: Array.from({ length: size.changes }, (_, change) => ({
    taskKey: `KIT-${change}`,
    title: 'Rate-limit the API',
    change: 'Moved to Done',
    at: '2026-12-20T00:00:00.000Z'
  }))
})

describe('fitActivity', () => {
  it('leaves short activity as it is, with nothing said to be left out', () => {
    const short = activity({ runs: 3, entries: 4, changes: 5, text: '429 from staging' })

    expect(fitActivity(short)).toEqual(short)
  })

  it('keeps the newest of a large Mission within its bytes and counts the rest', () => {
    const large = activity({ runs: 400, entries: 200, changes: 3000 })
    const fitted = fitActivity(large)

    expect(bytes(fitted)).toBeLessThanOrEqual(activityMaxBytes)
    expect(fitted.runs.length).toBeGreaterThan(10)
    expect(fitted.taskChanges.length).toBeGreaterThan(50)
    expect(fitted.runs.map(run => run.runId)).toEqual(large.runs.slice(0, fitted.runs.length).map(run => run.runId))
    expect(fitted.taskChanges).toEqual(large.taskChanges.slice(0, fitted.taskChanges.length))
    expect(fitted.runs[0]?.entries[0]?.sequence).toBe(200)

    const keptEntries = fitted.runs.reduce((sum, run) => sum + run.entries.length, 0)

    expect(fitted.omitted).toEqual({
      runs: 400 - fitted.runs.length,
      taskChanges: 3000 - fitted.taskChanges.length,
      entries: fitted.runs.length * 200 - keptEntries
    })
  })

  it('holds its bytes for text that takes several bytes a character, without splitting one', () => {
    const fitted = fitActivity(activity({ runs: 50, entries: 200, changes: 200, text: '🚀'.repeat(1000) }))

    expect(bytes(fitted)).toBeLessThanOrEqual(activityMaxBytes)
    expect(JSON.stringify(fitted)).not.toContain('\\ud83d')
  })

  it('counts the older entries of the Runs it keeps, and of no other', () => {
    const short = activity({ runs: 2, entries: 1, changes: 0, text: '429 from staging' })

    expect(fitActivity(short, [5, 3]).omitted).toEqual({ runs: 0, taskChanges: 0, entries: 8 })

    const large = activity({ runs: 1000, entries: 0, changes: 0 })

    const fitted = fitActivity(
      large,
      large.runs.map(() => 5)
    )

    expect(fitted.runs.length).toBeLessThan(1000)
    expect(fitted.omitted).toEqual({
      runs: 1000 - fitted.runs.length,
      taskChanges: 0,
      entries: 5 * fitted.runs.length
    })
  })

  it('adds to what an earlier read left out, and changes nothing it already fitted', () => {
    const once = fitActivity({
      ...activity({ runs: 50, entries: 200, changes: 200 }),
      omitted: { runs: 7, taskChanges: 1000, entries: 0 }
    })

    expect(once.omitted?.runs).toBe(7 + 50 - once.runs.length)
    expect(once.omitted?.taskChanges).toBe(1000 + 200 - once.taskChanges.length)
    expect(fitActivity(once)).toEqual(once)
  })
})
