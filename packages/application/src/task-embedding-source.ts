import { type EmbeddingSliceText } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { tasks } from '@kitman/db'
import { and, asc, eq, gt } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { EmbeddingSourceKindHandler } from './embedding-work-units'

export const TASK_SOURCE_TYPE = 'task'

export const SLICER_VERSION = 'task-v1'

export const TASK_ENUMERATE_PAGE_SIZE = 200

export interface TaskSliceInput {
  readonly title: string
  readonly promise?: string | null | undefined
  readonly description?: string | null | undefined
  readonly acceptanceCriteria: readonly string[]
}

export interface TaskSliceResult {
  readonly slicerVersion: string
  readonly contentHash: string
  readonly slices: readonly EmbeddingSliceText[]
}

const headingPattern = /^#{1,6}[ \t]+\S/

const fencePattern = /^[ \t]{0,3}(`{3,}(?=[^`]*$)|~{3,})/

const sliceContentHash = (slicerVersion: string, text: string): string =>
  digestSha256(JSON.stringify([slicerVersion, text]), 'hex')

/** Computes the source-level content hash from the slicer version and ordered slice metadata and texts. */
export const computeTaskContentHash = (
  slicerVersion: string,
  slices: readonly Pick<EmbeddingSliceText, 'sliceKind' | 'sliceId' | 'text'>[]
): string =>
  digestSha256(
    JSON.stringify([slicerVersion, ...slices.map(slice => [slice.sliceKind, slice.sliceId, slice.text])]),
    'hex'
  )

/** Splits Markdown text into heading sections if any heading exists outside code fences, else paragraphs. */
export const splitMarkdownSections = (rawDescription: string): readonly string[] => {
  const normalized = rawDescription.replaceAll('\r\n', '\n').replaceAll('\r', '\n').trim()

  if (normalized.length === 0) return []

  const lines = normalized.split('\n')

  let fence: { readonly char: string; readonly length: number } | undefined
  let hasHeading = false

  for (const line of lines) {
    const match = fencePattern.exec(line)

    if (match !== null) {
      const marker = match[1]

      if (marker !== undefined) {
        if (fence === undefined) fence = { char: marker[0] ?? '`', length: marker.length }
        else if (
          marker[0] === fence.char &&
          marker.length >= fence.length &&
          /^[ \t]*$/.test(line.slice(match[0].length))
        )
          fence = undefined
      }

      continue
    }

    if (fence === undefined && headingPattern.test(line)) {
      hasHeading = true
      break
    }
  }

  const sections: string[] = []
  let buffer: string[] = []

  const flush = () => {
    const text = buffer.join('\n').trim()

    buffer = []

    if (text.length > 0) sections.push(text)
  }

  fence = undefined

  for (const line of lines) {
    const match = fencePattern.exec(line)

    if (match !== null) {
      const marker = match[1]

      if (marker !== undefined) {
        if (fence === undefined) fence = { char: marker[0] ?? '`', length: marker.length }
        else if (
          marker[0] === fence.char &&
          marker.length >= fence.length &&
          /^[ \t]*$/.test(line.slice(match[0].length))
        )
          fence = undefined
      }

      buffer.push(line)
      continue
    }

    if (fence === undefined && hasHeading && headingPattern.test(line)) {
      flush()
      buffer.push(line)
      continue
    }

    if (fence === undefined && !hasHeading && /^[ \t]*$/.test(line)) {
      flush()
      continue
    }

    buffer.push(line)
  }

  flush()

  return sections
}

/** Slices a Task's title, Promise, description, and acceptance criteria with stable slice IDs. */
export const sliceTaskContent = (input: TaskSliceInput, slicerVersion: string = SLICER_VERSION): TaskSliceResult => {
  const slices: EmbeddingSliceText[] = []

  const title = input.title.trim()
  const promise = input.promise?.trim() ?? ''
  const titleText = promise.length > 0 ? `${title}\n${promise}` : title

  if (titleText.length > 0) {
    slices.push({
      sliceKind: 'title',
      sliceId: 'title',
      contentHash: sliceContentHash(slicerVersion, titleText),
      text: titleText
    })
  }

  if (input.description !== undefined && input.description !== null) {
    const sections = splitMarkdownSections(input.description)

    for (const [index, section] of sections.entries()) {
      const sliceId = `description:${index}`

      slices.push({
        sliceKind: 'description',
        sliceId,
        contentHash: sliceContentHash(slicerVersion, section),
        text: section
      })
    }
  }

  let criterionIndex = 0

  for (const rawCriterion of input.acceptanceCriteria) {
    const criterion = rawCriterion.trim()

    if (criterion.length === 0) continue

    const sliceId = `criterion:${criterionIndex}`

    criterionIndex += 1

    slices.push({
      sliceKind: 'criterion',
      sliceId,
      contentHash: sliceContentHash(slicerVersion, criterion),
      text: criterion
    })
  }

  return {
    slicerVersion,
    contentHash: computeTaskContentHash(slicerVersion, slices),
    slices
  }
}

export interface TaskEmbeddingSourceOptions {
  readonly slicerVersion?: string | undefined
  readonly pageSize?: number | undefined
}

/** Creates the `task` embedding source registry handler. */
export const makeTaskEmbeddingSource = (options?: TaskEmbeddingSourceOptions): EmbeddingSourceKindHandler => {
  const slicerVersion = options?.slicerVersion ?? SLICER_VERSION
  const pageSize = options?.pageSize ?? TASK_ENUMERATE_PAGE_SIZE

  return {
    kind: TASK_SOURCE_TYPE,
    read: (tx, sourceId) =>
      Effect.gen(function* () {
        const [row] = yield* tx
          .select({
            id: tasks.id,
            teamId: tasks.teamId,
            title: tasks.title,
            promise: tasks.promise,
            description: tasks.description,
            acceptanceCriteriaJson: tasks.acceptanceCriteriaJson
          })
          .from(tasks)
          .where(eq(tasks.id, sourceId))
          .limit(1)

        if (row === undefined) return { status: 'missing' as const }

        const sliced = sliceTaskContent(
          {
            title: row.title,
            promise: row.promise,
            description: row.description,
            acceptanceCriteria: row.acceptanceCriteriaJson
          },
          slicerVersion
        )

        return {
          status: 'found' as const,
          effectiveTeamId: row.teamId,
          eligible: true,
          parent: { parentType: TASK_SOURCE_TYPE, parentId: row.id },
          slicerVersion: sliced.slicerVersion,
          contentHash: sliced.contentHash,
          slices: sliced.slices
        }
      }),
    enumerate: (tx, workspaceId, after) =>
      Effect.gen(function* () {
        const rows = yield* tx
          .select({ id: tasks.id })
          .from(tasks)
          .where(
            after === undefined
              ? eq(tasks.workspaceId, workspaceId)
              : and(eq(tasks.workspaceId, workspaceId), gt(tasks.id, after))
          )
          .orderBy(asc(tasks.id))
          .limit(pageSize + 1)

        const page = rows.slice(0, pageSize)
        const ids = page.map(row => row.id)
        const last = ids.at(-1)

        return {
          ids,
          ...(rows.length > pageSize && last !== undefined ? { nextAfter: last } : undefined)
        }
      })
  }
}

export const taskEmbeddingSource: EmbeddingSourceKindHandler = makeTaskEmbeddingSource()
