import { type EmbeddingSliceText } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { runArtifacts } from '@kitman/db'
import {
  extractReviewFindingsFromData,
  formatReviewFindingSourceId,
  MAX_EMBEDDING_SOURCE_ID_LENGTH,
  parseReviewFindingSourceId,
  REVIEW_FINDING_ARTIFACT_KIND,
  REVIEW_FINDING_SOURCE_TYPE,
  RUN_ARTIFACT_PARENT_TYPE
} from '@kitman/db/embeddings'
import { and, asc, eq, gt } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { EmbeddingSourceKindHandler } from './embedding-work-units'

export {
  extractReviewFindingsFromData,
  formatReviewFindingSourceId,
  parseReviewFindingSourceId,
  REVIEW_FINDING_ARTIFACT_KIND,
  REVIEW_FINDING_SOURCE_TYPE,
  type ExtractedReviewFinding
} from '@kitman/db/embeddings'

export const REVIEW_FINDING_SLICER_VERSION = 'review-finding-v1'

export const REVIEW_FINDING_ENUMERATE_PAGE_SIZE = 200

export interface ReviewFindingSliceResult {
  readonly slicerVersion: string
  readonly contentHash: string
  readonly slices: readonly EmbeddingSliceText[]
}

const sliceContentHash = (slicerVersion: string, text: string): string =>
  digestSha256(JSON.stringify([slicerVersion, text]), 'hex')

/** Computes the source-level content hash from the slicer version and ordered slice metadata and texts. */
export const computeReviewFindingContentHash = (
  slicerVersion: string,
  slices: readonly Pick<EmbeddingSliceText, 'sliceKind' | 'sliceId' | 'text'>[]
): string =>
  digestSha256(
    JSON.stringify([slicerVersion, ...slices.map(slice => [slice.sliceKind, slice.sliceId, slice.text])]),
    'hex'
  )

/** Slices one Review finding as a single detail slice. */
export const sliceReviewFindingContent = (
  detail: string,
  slicerVersion: string = REVIEW_FINDING_SLICER_VERSION
): ReviewFindingSliceResult => {
  const text = detail.replaceAll('\r\n', '\n').replaceAll('\r', '\n').trim()

  const slices: EmbeddingSliceText[] =
    text.length === 0
      ? []
      : [
          {
            sliceKind: 'detail',
            sliceId: 'detail',
            contentHash: sliceContentHash(slicerVersion, text),
            text
          }
        ]

  return {
    slicerVersion,
    contentHash: computeReviewFindingContentHash(slicerVersion, slices),
    slices
  }
}

export interface ReviewFindingEmbeddingSourceOptions {
  readonly slicerVersion?: string | undefined
  readonly pageSize?: number | undefined
}

/** Creates the `review_finding` embedding source registry handler (one source per `data.findings` entry). */
export const makeReviewFindingEmbeddingSource = (
  options?: ReviewFindingEmbeddingSourceOptions
): EmbeddingSourceKindHandler => {
  const slicerVersion = options?.slicerVersion ?? REVIEW_FINDING_SLICER_VERSION
  const pageSize = options?.pageSize ?? REVIEW_FINDING_ENUMERATE_PAGE_SIZE

  return {
    kind: REVIEW_FINDING_SOURCE_TYPE,
    read: (tx, sourceId) =>
      Effect.gen(function* () {
        const parsed = parseReviewFindingSourceId(sourceId)

        if (parsed === undefined) return { status: 'missing' as const }

        const [row] = yield* tx
          .select({
            id: runArtifacts.id,
            teamId: runArtifacts.teamId,
            kind: runArtifacts.kind,
            dataJson: runArtifacts.dataJson
          })
          .from(runArtifacts)
          .where(eq(runArtifacts.id, parsed.artifactId))
          .limit(1)

        if (row === undefined) return { status: 'missing' as const }

        const parent = { parentType: RUN_ARTIFACT_PARENT_TYPE, parentId: row.id }

        if (row.kind !== REVIEW_FINDING_ARTIFACT_KIND) {
          return {
            status: 'found' as const,
            effectiveTeamId: null,
            eligible: false,
            parent,
            slices: []
          }
        }

        const finding = extractReviewFindingsFromData(row.dataJson).find(entry => entry.id === parsed.findingId)

        if (finding === undefined) return { status: 'missing' as const }

        const sliced = sliceReviewFindingContent(finding.detail, slicerVersion)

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
        const rows = yield* tx
          .select({ id: runArtifacts.id, dataJson: runArtifacts.dataJson })
          .from(runArtifacts)
          .where(
            after === undefined
              ? and(eq(runArtifacts.workspaceId, workspaceId), eq(runArtifacts.kind, REVIEW_FINDING_ARTIFACT_KIND))
              : and(
                  eq(runArtifacts.workspaceId, workspaceId),
                  eq(runArtifacts.kind, REVIEW_FINDING_ARTIFACT_KIND),
                  gt(runArtifacts.id, after)
                )
          )
          .orderBy(asc(runArtifacts.id))
          .limit(pageSize + 1)

        const page = rows.slice(0, pageSize)

        const ids = page.flatMap(row =>
          extractReviewFindingsFromData(row.dataJson).flatMap(finding => {
            const sourceId = formatReviewFindingSourceId(row.id, finding.id)

            return sourceId.length <= MAX_EMBEDDING_SOURCE_ID_LENGTH ? [sourceId] : []
          })
        )

        const lastArtifact = page.at(-1)

        return {
          ids,
          ...(rows.length > pageSize && lastArtifact !== undefined ? { nextAfter: lastArtifact.id } : undefined)
        }
      })
  }
}

export const reviewFindingEmbeddingSource: EmbeddingSourceKindHandler = makeReviewFindingEmbeddingSource()
