import { type EmbeddingSliceText } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { runArtifacts } from '@kitman/db'
import {
  ALLOWED_RUN_OUTPUT_ARTIFACT_KINDS,
  isAllowedRunOutputArtifactKind,
  RUN_ARTIFACT_PARENT_TYPE,
  RUN_OUTPUT_SOURCE_TYPE
} from '@kitman/db/embeddings'
import { and, asc, eq, gt, inArray } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { EmbeddingSourceKindHandler } from './embedding-work-units'
import { splitMarkdownSections } from './task-embedding-source'

export {
  ALLOWED_RUN_OUTPUT_ARTIFACT_KINDS,
  isAllowedRunOutputArtifactKind,
  RUN_ARTIFACT_PARENT_TYPE,
  RUN_OUTPUT_SOURCE_TYPE,
  type AllowedRunOutputArtifactKind
} from '@kitman/db/embeddings'

export const RUN_OUTPUT_SLICER_VERSION = 'run-output-v1'

export const RUN_OUTPUT_ENUMERATE_PAGE_SIZE = 200

export interface RunOutputSliceInput {
  readonly title: string
  readonly text: string
}

export interface RunOutputSliceResult {
  readonly slicerVersion: string
  readonly contentHash: string
  readonly slices: readonly EmbeddingSliceText[]
}

const sliceContentHash = (slicerVersion: string, text: string): string =>
  digestSha256(JSON.stringify([slicerVersion, text]), 'hex')

/** Computes the source-level content hash from the slicer version and ordered slice metadata and texts. */
export const computeRunOutputContentHash = (
  slicerVersion: string,
  slices: readonly Pick<EmbeddingSliceText, 'sliceKind' | 'sliceId' | 'text'>[]
): string =>
  digestSha256(
    JSON.stringify([slicerVersion, ...slices.map(slice => [slice.sliceKind, slice.sliceId, slice.text])]),
    'hex'
  )

/** Slices an allowed Run artifact's `title` and Markdown-sectioned `text`. */
export const sliceRunOutputContent = (
  input: RunOutputSliceInput,
  slicerVersion: string = RUN_OUTPUT_SLICER_VERSION
): RunOutputSliceResult => {
  const slices: EmbeddingSliceText[] = []
  const title = input.title.replaceAll('\r\n', '\n').replaceAll('\r', '\n').trim()

  if (title.length > 0) {
    slices.push({
      sliceKind: 'title',
      sliceId: 'title',
      contentHash: sliceContentHash(slicerVersion, title),
      text: title
    })
  }

  const sections = splitMarkdownSections(input.text)

  for (const [index, section] of sections.entries()) {
    slices.push({
      sliceKind: 'section',
      sliceId: `section:${index}`,
      contentHash: sliceContentHash(slicerVersion, section),
      text: section
    })
  }

  return {
    slicerVersion,
    contentHash: computeRunOutputContentHash(slicerVersion, slices),
    slices
  }
}

export interface RunOutputEmbeddingSourceOptions {
  readonly slicerVersion?: string | undefined
  readonly pageSize?: number | undefined
}

/** Creates the `run_output` embedding source registry handler for explicitly allowed `run_artifacts` kinds only. */
export const makeRunOutputEmbeddingSource = (options?: RunOutputEmbeddingSourceOptions): EmbeddingSourceKindHandler => {
  const slicerVersion = options?.slicerVersion ?? RUN_OUTPUT_SLICER_VERSION
  const pageSize = options?.pageSize ?? RUN_OUTPUT_ENUMERATE_PAGE_SIZE

  return {
    kind: RUN_OUTPUT_SOURCE_TYPE,
    read: (tx, sourceId) =>
      Effect.gen(function* () {
        const [row] = yield* tx
          .select({
            id: runArtifacts.id,
            teamId: runArtifacts.teamId,
            kind: runArtifacts.kind,
            title: runArtifacts.title,
            text: runArtifacts.text
          })
          .from(runArtifacts)
          .where(eq(runArtifacts.id, sourceId))
          .limit(1)

        if (row === undefined) return { status: 'missing' as const }

        const parent = { parentType: RUN_ARTIFACT_PARENT_TYPE, parentId: row.id }

        if (!isAllowedRunOutputArtifactKind(row.kind)) {
          return {
            status: 'found' as const,
            effectiveTeamId: null,
            eligible: false,
            parent,
            slices: []
          }
        }

        const sliced = sliceRunOutputContent({ title: row.title, text: row.text }, slicerVersion)

        return {
          status: 'found' as const,
          effectiveTeamId: row.teamId,
          eligible: true,
          parent,
          slicerVersion: sliced.slicerVersion,
          contentHash: sliced.contentHash,
          slices: sliced.slices
        }
      }),
    enumerate: (tx, workspaceId, after) =>
      Effect.gen(function* () {
        const allowedKinds = [...ALLOWED_RUN_OUTPUT_ARTIFACT_KINDS]

        const rows = yield* tx
          .select({ id: runArtifacts.id })
          .from(runArtifacts)
          .where(
            after === undefined
              ? and(eq(runArtifacts.workspaceId, workspaceId), inArray(runArtifacts.kind, allowedKinds))
              : and(
                  eq(runArtifacts.workspaceId, workspaceId),
                  inArray(runArtifacts.kind, allowedKinds),
                  gt(runArtifacts.id, after)
                )
          )
          .orderBy(asc(runArtifacts.id))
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

export const runOutputEmbeddingSource: EmbeddingSourceKindHandler = makeRunOutputEmbeddingSource()
