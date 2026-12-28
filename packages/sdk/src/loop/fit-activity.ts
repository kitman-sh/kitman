import type { ProjectActivityResult } from './activities'
import { cutText, jsonBytes, leadingWithin } from './fit'

/** The bytes of activity a Mission Update is written from, whatever the Mission's size. */
export const activityMaxBytes = 64 * 1024

/** The least bytes of entries a Run gets while any are left, so the newest Runs keep some however many there are. */
const leastEntriesBytes = 2 * 1024

const longest = { title: 200, change: 200, summary: 500, entry: 300 } as const

const inShort = (read: ProjectActivityResult): ProjectActivityResult => ({
  ...read,
  runs: read.runs.map(run => ({
    ...run,
    ...(run.taskTitle === undefined ? undefined : { taskTitle: cutText(run.taskTitle, longest.title) }),
    ...(run.summary === undefined ? undefined : { summary: cutText(run.summary, longest.summary) }),
    entries: run.entries.map(entry => ({ ...entry, text: cutText(entry.text, longest.entry) }))
  })),
  taskChanges: read.taskChanges.map(change => ({
    ...change,
    title: cutText(change.title, longest.title),
    change: cutText(change.change, longest.change)
  }))
})

const mostOmitted = {
  runs: Number.MAX_SAFE_INTEGER,
  taskChanges: Number.MAX_SAFE_INTEGER,
  entries: Number.MAX_SAFE_INTEGER
}

const fitted = (read: ProjectActivityResult): ProjectActivityResult => {
  const short = inShort(read)

  if (jsonBytes(short) <= activityMaxBytes) return short

  const taskChanges = leadingWithin(short.taskChanges, activityMaxBytes / 4)

  const headers = leadingWithin(
    short.runs.map(run => ({ ...run, entries: [] })),
    activityMaxBytes / 2
  )

  const around = jsonBytes({ ...short, runs: [], taskChanges: [], omitted: mostOmitted })
  let left = activityMaxBytes - around - taskChanges.used - headers.used
  let entriesOmitted = 0

  const runs = short.runs.slice(0, headers.kept.length).map((run, index) => {
    const entries = leadingWithin(
      run.entries,
      Math.min(left, Math.max(leastEntriesBytes, Math.floor(left / (headers.kept.length - index))))
    )

    left -= entries.used
    entriesOmitted += run.entries.length - entries.kept.length

    return { ...run, entries: entries.kept }
  })

  return {
    ...short,
    runs,
    taskChanges: taskChanges.kept,
    omitted: {
      runs: (read.omitted?.runs ?? 0) + short.runs.length - runs.length,
      taskChanges: (read.omitted?.taskChanges ?? 0) + short.taskChanges.length - taskChanges.kept.length,
      entries: (read.omitted?.entries ?? 0) + entriesOmitted
    }
  }
}

/**
 * A Mission's activity in short, within `activityMaxBytes`: its long texts cut, then the newest Task changes and Runs,
 * then the newest Transcript entries of each of those Runs, counting in `omitted` what it left out. It takes activity
 * newest first, and leaves what it already fitted as it is.
 */
// SAFETY: it only cuts strings and leaves items out, so what comes back is of the type that went in.
export const fitActivity = <Read extends ProjectActivityResult>(read: Read): Read => fitted(read) as Read
