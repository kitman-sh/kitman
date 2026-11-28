import type { ChangeRequestReviewCommentDraft, ReviewCommentSide, ReviewCommentStatus } from '@kitman/core'
import { digest, type DiffFile } from './change-request-diff'

/** A line range selected in @pierre/diffs, which names its sides `deletions` and `additions`. */
export type SelectedLines = {
  readonly start: number
  readonly end: number
  readonly side?: 'deletions' | 'additions'
  readonly endSide?: 'deletions' | 'additions'
}

export type CommentAnchor = Omit<ChangeRequestReviewCommentDraft, 'body'>

const hunkHeader = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/u

/** Each line a patch shows, by side and line number. */
const patchLines = (patch: string) => {
  const lines = new Map<string, string>()
  let base = 0
  let head = 0
  let inHunk = false

  for (const line of patch.split('\n')) {
    const header = line.match(hunkHeader)

    if (header !== null) {
      base = Number(header[1])
      head = Number(header[2])
      inHunk = true
    } else if (!inHunk || line.startsWith('\\')) continue
    else if (line.startsWith('-')) lines.set(`base:${base++}`, line.slice(1))
    else if (line.startsWith('+')) lines.set(`head:${head++}`, line.slice(1))
    else if (line.startsWith(' ')) {
      lines.set(`base:${base++}`, line.slice(1))
      lines.set(`head:${head++}`, line.slice(1))
    }
  }

  return lines
}

/** A digest of the lines `side` shows from `start` to `end`; undefined when the diff does not show them all. */
const digestOf = (file: Pick<DiffFile, 'patch'>, side: ReviewCommentSide, start: number, end: number) => {
  if (file.patch === undefined) return undefined
  const lines = patchLines(file.patch)
  const text: string[] = []

  for (let line = start; line <= end; line++) {
    const shown = lines.get(`${side}:${line}`)

    if (shown === undefined) return undefined
    text.push(shown)
  }

  return digest(text.join('\n'))
}

/** Where a comment on `selected` lines of `file` sits; undefined for a selection across both sides. */
export const anchorFor = (
  file: DiffFile,
  selected: SelectedLines,
  headCommitSha: string
): CommentAnchor | undefined => {
  if (selected.endSide !== undefined && selected.side !== undefined && selected.endSide !== selected.side)
    return undefined

  const side = selected.side === 'deletions' ? 'base' : 'head'
  const startLine = Math.min(selected.start, selected.end)
  const endLine = Math.max(selected.start, selected.end)
  const linesDigest = digestOf(file, side, startLine, endLine)

  return {
    path: file.path,
    side,
    startLine,
    endLine,
    headCommitSha,
    ...(linesDigest === undefined ? undefined : { linesDigest })
  }
}

/** Whether a later head changed the lines a comment is on, or took them out of the diff. */
export const isOutdated = (comment: CommentAnchor, file: DiffFile | undefined, head: string | undefined) => {
  if (head === undefined || head.toLowerCase() === comment.headCommitSha.toLowerCase()) return false

  if (file === undefined || comment.linesDigest === undefined) return true

  return digestOf(file, comment.side, comment.startLine, comment.endLine) !== comment.linesDigest
}

export type ShownCommentState = ReviewCommentStatus['state'] | 'addressed'

/**
 * Addressed only on evidence for this comment: the Run that read it pushed a commit after reading it, and the lines
 * the comment is on have changed since it was written. A push that left them alone keeps it Sent.
 */
export const shownState = (status: ReviewCommentStatus, outdated: boolean): ShownCommentState =>
  status.state === 'sent' && status.pushed !== undefined && outdated ? 'addressed' : status.state

export const commentStatusLabel = (status: ReviewCommentStatus, outdated: boolean) => {
  switch (shownState(status, outdated)) {
    case 'sent':
      return 'Sent'
    case 'addressed':
      return `Addressed in ${status.pushed?.slice(0, 7) ?? 'a later commit'}`
    case 'resolved':
      return 'Resolved'
    case 'queued':
      return 'Queued for the agent'
    case 'not_delivered':
      return 'Not delivered'
    case 'not_sent':
      return 'Comment'
  }
}

export const linesLabel = (comment: Pick<CommentAnchor, 'side' | 'startLine' | 'endLine'>) =>
  `${comment.startLine === comment.endLine ? `Line ${comment.startLine}` : `Lines ${comment.startLine}–${comment.endLine}`} ${comment.side === 'head' ? 'new' : 'old'}`

/** Whether a comment's status may still change without the reader doing anything. */
export const awaitingAgent = (status: ReviewCommentStatus) =>
  status.state === 'queued' || (status.state === 'sent' && status.pushed === undefined && status.settled !== true)

/** A comment as a diff file shows it: pending ones have no status yet. */
export type FileComment = CommentAnchor & {
  readonly key: string
  readonly body: string
  readonly id?: string
  readonly status?: ReviewCommentStatus
  readonly outdated: boolean
}
