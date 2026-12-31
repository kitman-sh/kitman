import { type EmbeddingSliceText } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import type { JsonValue } from '@kitman/core/runtime-type'
import { kitmanFeedback } from '@kitman/db'
import { and, asc, eq, gt, isNotNull, sql } from 'drizzle-orm'
import * as Config from 'effect/Config'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import type * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import type { EmbeddingSourceKindHandler } from './embedding-work-units'

export const KITMAN_FEEDBACK_SOURCE_TYPE = 'kitman_feedback'

export const KITMAN_FEEDBACK_SLICER_VERSION = 'kitman_feedback-v1'

export const KITMAN_FEEDBACK_ENUMERATE_PAGE_SIZE = 200

export interface FeedbackDestination {
  readonly workspaceId: string
  readonly teamId: string
}

/** Reads `KITMAN_FEEDBACK_WORKSPACE_ID` and `KITMAN_FEEDBACK_TEAM_ID`; both must be set together or neither. */
export const feedbackDestinationConfig: Config.Config<Option.Option<FeedbackDestination>> = Config.all({
  workspaceId: Config.String('KITMAN_FEEDBACK_WORKSPACE_ID').pipe(
    Config.withDefault(''),
    Config.map(value => value.trim())
  ),
  teamId: Config.String('KITMAN_FEEDBACK_TEAM_ID').pipe(
    Config.withDefault(''),
    Config.map(value => value.trim())
  )
}).pipe(
  Config.mapEffect(({ workspaceId, teamId }) => {
    if (Boolean(workspaceId) !== Boolean(teamId)) {
      return Effect.fail(
        new Config.ConfigError(
          new ConfigProvider.SourceError({
            message: 'KITMAN_FEEDBACK_WORKSPACE_ID and KITMAN_FEEDBACK_TEAM_ID are set together'
          })
        )
      )
    }

    return workspaceId ? Effect.succeedSome({ workspaceId, teamId }) : Effect.succeedNone
  })
)

const FeedbackTextPayload = Schema.Struct({ text: Schema.String })

/**
 * Extracts only the person's own text from a Kitman Feedback payload.
 * Agent bugs (which carry structured Run evidence only and no `text`) and blank texts return `undefined`.
 */
export const extractFeedbackPersonText = (payload: JsonValue | null | undefined): string | undefined => {
  if (!Schema.is(FeedbackTextPayload)(payload)) return undefined

  const normalized = payload.text.replaceAll('\r\n', '\n').replaceAll('\r', '\n').trim()

  return normalized.length > 0 ? normalized : undefined
}

export interface KitmanFeedbackSliceResult {
  readonly slicerVersion: string
  readonly contentHash: string
  readonly slices: readonly EmbeddingSliceText[]
}

const sliceContentHash = (slicerVersion: string, text: string): string =>
  digestSha256(JSON.stringify([slicerVersion, text]), 'hex')

/** Computes the source-level content hash from the slicer version and ordered slice metadata and texts. */
export const computeKitmanFeedbackContentHash = (
  slicerVersion: string,
  slices: readonly Pick<EmbeddingSliceText, 'sliceKind' | 'sliceId' | 'text'>[]
): string =>
  digestSha256(
    JSON.stringify([slicerVersion, ...slices.map(slice => [slice.sliceKind, slice.sliceId, slice.text])]),
    'hex'
  )

/** Slices a person's Kitman Feedback text as a single `body` slice. */
export const sliceKitmanFeedbackContent = (
  text: string,
  slicerVersion: string = KITMAN_FEEDBACK_SLICER_VERSION
): KitmanFeedbackSliceResult => {
  const normalized = text.replaceAll('\r\n', '\n').replaceAll('\r', '\n').trim()

  const slices: EmbeddingSliceText[] =
    normalized.length === 0
      ? []
      : [
          {
            sliceKind: 'body',
            sliceId: 'body',
            contentHash: sliceContentHash(slicerVersion, normalized),
            text: normalized
          }
        ]

  return {
    slicerVersion,
    contentHash: computeKitmanFeedbackContentHash(slicerVersion, slices),
    slices
  }
}

export interface KitmanFeedbackEmbeddingSourceOptions {
  readonly destination: FeedbackDestination | undefined
  readonly slicerVersion?: string | undefined
  readonly pageSize?: number | undefined
}

/**
 * Creates the `kitman_feedback` embedding source registry handler.
 * - Embeds only the person's own text of each item (agent bugs without text are ineligible).
 * - Effective Team is the destination Team; parent is the Feedback item itself.
 * - Enumerates only for the destination Workspace so forwarding/customer instances never embed Feedback.
 */
export const makeKitmanFeedbackEmbeddingSource = (
  options: KitmanFeedbackEmbeddingSourceOptions
): EmbeddingSourceKindHandler => {
  const slicerVersion = options.slicerVersion ?? KITMAN_FEEDBACK_SLICER_VERSION
  const pageSize = options.pageSize ?? KITMAN_FEEDBACK_ENUMERATE_PAGE_SIZE

  return {
    kind: KITMAN_FEEDBACK_SOURCE_TYPE,
    read: (tx, sourceId) =>
      Effect.gen(function* () {
        const [row] = yield* tx
          .select({
            id: kitmanFeedback.id,
            payload: kitmanFeedback.payload
          })
          .from(kitmanFeedback)
          .where(eq(kitmanFeedback.id, sourceId))
          .limit(1)

        if (row === undefined) return { status: 'missing' as const }

        const parent = { parentType: KITMAN_FEEDBACK_SOURCE_TYPE, parentId: row.id }

        if (options.destination === undefined) {
          return {
            status: 'found' as const,
            effectiveTeamId: null,
            eligible: false,
            parent,
            slices: []
          }
        }

        const personText = extractFeedbackPersonText(row.payload)

        if (personText === undefined) {
          return {
            status: 'found' as const,
            effectiveTeamId: null,
            eligible: false,
            parent,
            slices: []
          }
        }

        const sliced = sliceKitmanFeedbackContent(personText, slicerVersion)

        return {
          status: 'found' as const,
          effectiveTeamId: options.destination.teamId,
          eligible: true,
          parent,
          slicerVersion: sliced.slicerVersion,
          contentHash: sliced.contentHash,
          slices: sliced.slices
        }
      }),
    enumerate: (tx, workspaceId, after) =>
      Effect.gen(function* () {
        if (options.destination === undefined || workspaceId !== options.destination.workspaceId) {
          return { ids: [] }
        }

        const eligible = and(
          isNotNull(kitmanFeedback.taskId),
          sql`jsonb_typeof(${kitmanFeedback.payload}->'text') = 'string'`
        )

        const rows = yield* tx
          .select({ id: kitmanFeedback.id })
          .from(kitmanFeedback)
          .where(after === undefined ? eligible : and(eligible, gt(kitmanFeedback.id, after)))
          .orderBy(asc(kitmanFeedback.id))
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
