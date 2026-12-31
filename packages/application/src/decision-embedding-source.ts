import { type DecisionStatus, type EmbeddingSliceText } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { decisions } from '@kitman/db'
import { resolveDecisionEffectiveTeamIn } from '@kitman/db/embeddings'
import { and, asc, eq, gt } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { EmbeddingSourceKindHandler } from './embedding-work-units'

export const DECISION_SOURCE_TYPE = 'decision'

export const DECISION_SLICER_VERSION = 'decision-v1'

export const DECISION_ENUMERATE_PAGE_SIZE = 200

export interface DecisionSliceInput {
  readonly status: DecisionStatus
  readonly title: string
  readonly decision: string
  readonly rationale: string
  readonly alternatives: readonly string[]
  readonly consequences: readonly string[]
}

export interface DecisionSliceResult {
  readonly slicerVersion: string
  readonly contentHash: string
  readonly slices: readonly EmbeddingSliceText[]
}

const normalizeText = (value: string): string => value.replaceAll('\r\n', '\n').replaceAll('\r', '\n').trim()

const sliceContentHash = (slicerVersion: string, text: string): string =>
  digestSha256(JSON.stringify([slicerVersion, text]), 'hex')

/** Computes the source-level content hash from the slicer version and ordered slice metadata and texts. */
export const computeDecisionContentHash = (
  slicerVersion: string,
  slices: readonly Pick<EmbeddingSliceText, 'sliceKind' | 'sliceId' | 'text'>[]
): string =>
  digestSha256(
    JSON.stringify([slicerVersion, ...slices.map(slice => [slice.sliceKind, slice.sliceId, slice.text])]),
    'hex'
  )

/** Slices a Decision by section (`title` with status, `decision`, `rationale`, `alternatives`, `consequences`). */
export const sliceDecisionContent = (
  input: DecisionSliceInput,
  slicerVersion: string = DECISION_SLICER_VERSION
): DecisionSliceResult => {
  const slices: EmbeddingSliceText[] = []

  const pushSlice = (sliceKind: string, sliceId: string, rawText: string) => {
    const text = normalizeText(rawText)

    if (text.length === 0) return

    slices.push({
      sliceKind,
      sliceId,
      contentHash: sliceContentHash(slicerVersion, text),
      text
    })
  }

  // Include status in the title slice so state changes alter contentHash and re-embed instead of skipping as unchanged.
  const title = normalizeText(input.title)
  const titleText = title.length > 0 ? `${title}\nStatus: ${input.status}` : `Status: ${input.status}`
  pushSlice('title', 'title', titleText)
  pushSlice('decision', 'decision', input.decision)
  pushSlice('rationale', 'rationale', input.rationale)

  let alternativeIndex = 0

  for (const rawAlternative of input.alternatives) {
    const text = normalizeText(rawAlternative)

    if (text.length === 0) continue

    pushSlice('alternative', `alternative:${alternativeIndex}`, text)
    alternativeIndex += 1
  }

  let consequenceIndex = 0

  for (const rawConsequence of input.consequences) {
    const text = normalizeText(rawConsequence)

    if (text.length === 0) continue

    pushSlice('consequence', `consequence:${consequenceIndex}`, text)
    consequenceIndex += 1
  }

  return {
    slicerVersion,
    contentHash: computeDecisionContentHash(slicerVersion, slices),
    slices
  }
}

export interface DecisionEmbeddingSourceOptions {
  readonly slicerVersion?: string | undefined
  readonly pageSize?: number | undefined
}

/** Creates the `decision` embedding source registry handler (every Decision state). */
export const makeDecisionEmbeddingSource = (options?: DecisionEmbeddingSourceOptions): EmbeddingSourceKindHandler => {
  const slicerVersion = options?.slicerVersion ?? DECISION_SLICER_VERSION
  const pageSize = options?.pageSize ?? DECISION_ENUMERATE_PAGE_SIZE

  return {
    kind: DECISION_SOURCE_TYPE,
    read: (tx, sourceId) =>
      Effect.gen(function* () {
        const [row] = yield* tx
          .select({
            id: decisions.id,
            workspaceId: decisions.workspaceId,
            scopeType: decisions.scopeType,
            scopeId: decisions.scopeId,
            status: decisions.status,
            title: decisions.title,
            decision: decisions.decision,
            rationale: decisions.rationale,
            alternativesJson: decisions.alternativesJson,
            consequencesJson: decisions.consequencesJson
          })
          .from(decisions)
          .where(eq(decisions.id, sourceId))
          .limit(1)

        if (row === undefined) return { status: 'missing' as const }

        const parent = { parentType: DECISION_SOURCE_TYPE, parentId: row.id }
        const resolved = yield* resolveDecisionEffectiveTeamIn(tx, row.workspaceId, row.scopeType, row.scopeId)

        if (!resolved.eligible) {
          return {
            status: 'found' as const,
            effectiveTeamId: null,
            eligible: false,
            parent,
            slices: []
          }
        }

        const sliced = sliceDecisionContent(
          {
            status: row.status,
            title: row.title,
            decision: row.decision,
            rationale: row.rationale,
            alternatives: row.alternativesJson,
            consequences: row.consequencesJson
          },
          slicerVersion
        )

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
          .select({ id: decisions.id })
          .from(decisions)
          .where(
            after === undefined
              ? eq(decisions.workspaceId, workspaceId)
              : and(eq(decisions.workspaceId, workspaceId), gt(decisions.id, after))
          )
          .orderBy(asc(decisions.id))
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

export const decisionEmbeddingSource: EmbeddingSourceKindHandler = makeDecisionEmbeddingSource()
