import { type EmbeddingSliceText } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { memories } from '@kitman/db'
import { resolveMemoryEffectiveTeamIn } from '@kitman/db/embeddings'
import { and, asc, eq, gt } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { EmbeddingSourceKindHandler } from './embedding-work-units'

export const MEMORY_SOURCE_TYPE = 'memory'

export const MEMORY_SLICER_VERSION = 'memory-v1'

export const MEMORY_ENUMERATE_PAGE_SIZE = 200

export interface MemorySliceResult {
  readonly slicerVersion: string
  readonly contentHash: string
  readonly slices: readonly EmbeddingSliceText[]
}

const sliceContentHash = (slicerVersion: string, text: string): string =>
  digestSha256(JSON.stringify([slicerVersion, text]), 'hex')

/** Computes the source-level content hash from the slicer version and ordered slice metadata and texts. */
export const computeMemoryContentHash = (
  slicerVersion: string,
  slices: readonly Pick<EmbeddingSliceText, 'sliceKind' | 'sliceId' | 'text'>[]
): string =>
  digestSha256(
    JSON.stringify([slicerVersion, ...slices.map(slice => [slice.sliceKind, slice.sliceId, slice.text])]),
    'hex'
  )

/** Slices a Memory as a single body slice (`memories` stores content only, with no title column). */
export const sliceMemoryContent = (
  content: string,
  slicerVersion: string = MEMORY_SLICER_VERSION
): MemorySliceResult => {
  const text = content.replaceAll('\r\n', '\n').replaceAll('\r', '\n').trim()

  const slices: EmbeddingSliceText[] =
    text.length === 0
      ? []
      : [
          {
            sliceKind: 'body',
            sliceId: 'body',
            contentHash: sliceContentHash(slicerVersion, text),
            text
          }
        ]

  return {
    slicerVersion,
    contentHash: computeMemoryContentHash(slicerVersion, slices),
    slices
  }
}

export interface MemoryEmbeddingSourceOptions {
  readonly slicerVersion?: string | undefined
  readonly pageSize?: number | undefined
}

/** Creates the `memory` embedding source registry handler (accepted Memory only, fail-closed on private subjects). */
export const makeMemoryEmbeddingSource = (options?: MemoryEmbeddingSourceOptions): EmbeddingSourceKindHandler => {
  const slicerVersion = options?.slicerVersion ?? MEMORY_SLICER_VERSION
  const pageSize = options?.pageSize ?? MEMORY_ENUMERATE_PAGE_SIZE

  return {
    kind: MEMORY_SOURCE_TYPE,
    read: (tx, sourceId) =>
      Effect.gen(function* () {
        const [row] = yield* tx
          .select({
            id: memories.id,
            workspaceId: memories.workspaceId,
            scopeType: memories.scopeType,
            scopeId: memories.scopeId,
            content: memories.content,
            status: memories.status
          })
          .from(memories)
          .where(eq(memories.id, sourceId))
          .limit(1)

        if (row === undefined) return { status: 'missing' as const }

        const parent = { parentType: MEMORY_SOURCE_TYPE, parentId: row.id }

        if (row.status !== 'accepted') {
          return {
            status: 'found' as const,
            effectiveTeamId: null,
            eligible: false,
            parent,
            slices: []
          }
        }

        const resolved = yield* resolveMemoryEffectiveTeamIn(tx, row.workspaceId, row.scopeType, row.scopeId)

        if (!resolved.eligible) {
          return {
            status: 'found' as const,
            effectiveTeamId: null,
            eligible: false,
            parent,
            slices: []
          }
        }

        const sliced = sliceMemoryContent(row.content, slicerVersion)

        return {
          status: 'found' as const,
          effectiveTeamId: resolved.effectiveTeamId,
          eligible: true,
          parent,
          slicerVersion: sliced.slicerVersion,
          contentHash: sliced.contentHash,
          slices: sliced.slices
        }
      }),
    enumerate: (tx, workspaceId, after) =>
      Effect.gen(function* () {
        const rows = yield* tx
          .select({ id: memories.id })
          .from(memories)
          .where(
            after === undefined
              ? and(eq(memories.workspaceId, workspaceId), eq(memories.status, 'accepted'))
              : and(eq(memories.workspaceId, workspaceId), eq(memories.status, 'accepted'), gt(memories.id, after))
          )
          .orderBy(asc(memories.id))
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

export const memoryEmbeddingSource: EmbeddingSourceKindHandler = makeMemoryEmbeddingSource()
