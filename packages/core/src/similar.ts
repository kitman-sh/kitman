import * as Schema from 'effect/Schema'
import { Id } from './common'

/** Source kinds served by `similar()`. */
export const SimilarKinds = [
  'task',
  'memory',
  'decision',
  'run_output',
  'review_finding',
  'kitman_feedback',
  'doc'
] as const

export const SimilarKind = Schema.Literals(SimilarKinds)

export type SimilarKind = (typeof SimilarKind)['Type']

export const SimilarModes = ['hybrid', 'lexical_only'] as const

export const SimilarMode = Schema.Literals(SimilarModes)

export type SimilarMode = (typeof SimilarMode)['Type']

export const SimilarLexicalReasons = ['no_embedder', 'no_vectors', 'opted_out', 'no_runner', 'timed_out'] as const

export const SimilarLexicalReason = Schema.Literals(SimilarLexicalReasons)

export type SimilarLexicalReason = (typeof SimilarLexicalReason)['Type']

export const SimilarMatchedByValues = ['lexical', 'vector', 'both'] as const

export const SimilarMatchedBy = Schema.Literals(SimilarMatchedByValues)

export type SimilarMatchedBy = (typeof SimilarMatchedBy)['Type']

export const SimilarCallSites = [
  'search',
  'related',
  'create_dialog',
  'task_suggestions',
  'classifier',
  'dedupe'
] as const

export const SimilarCallSite = Schema.Literals(SimilarCallSites)

export type SimilarCallSite = (typeof SimilarCallSite)['Type']

export const SimilarActorTypes = ['human', 'delegated_agent', 'agent'] as const

export const SimilarActorType = Schema.Literals(SimilarActorTypes)

export type SimilarActorType = (typeof SimilarActorType)['Type']

export const SimilarImpressionUnit = Schema.Struct({
  kind: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
  id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240))
})

export type SimilarImpressionUnit = (typeof SimilarImpressionUnit)['Type']

export const SimilarImpressionRef = Schema.Struct({
  kind: SimilarKind,
  id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
  rank: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
})

export type SimilarImpressionRef = (typeof SimilarImpressionRef)['Type']

/** Matches Global Search's default page size. */
export const SimilarDefaultLimit = 24

/** Matches Global Search's maximum page size. */
export const SimilarMaxLimit = 50

/** Reciprocal Rank Fusion constant weighting rank positions; not a cutoff. */
export const SimilarRrfK = 60

/** Fixed candidate depth read from each leg on every page: `2 * maxLimit + k = 160`. */
export const SimilarLegDepth = 2 * SimilarMaxLimit + SimilarRrfK

/** Maximum Task title length (240) + separator (1) + Task template/description text ceiling (20_000). */
export const SimilarMaxTextLength = 240 + 1 + 20_000

export const SimilarScope = Schema.Union([
  Schema.Literal('workspace'),
  Schema.Struct({
    teamId: Id
  })
])

export type SimilarScope = (typeof SimilarScope)['Type']

export const SimilarToSource = Schema.Struct({
  kind: SimilarKind,
  id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240))
})

export type SimilarToSource = (typeof SimilarToSource)['Type']

export const SimilarToText = Schema.Struct({
  text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(SimilarMaxTextLength))
})

export type SimilarToText = (typeof SimilarToText)['Type']

export const SimilarTo = Schema.Union([SimilarToSource, SimilarToText])

export type SimilarTo = (typeof SimilarTo)['Type']

/** Optional retrieval filter supported by the `review_finding` kind. */
export const SimilarFilter = Schema.Struct({
  repoBindingId: Schema.optionalKey(Id),
  excludeRootRunId: Schema.optionalKey(Id)
})

export type SimilarFilter = (typeof SimilarFilter)['Type']

export const SimilarInput = Schema.Struct({
  scope: SimilarScope,
  to: SimilarTo,
  kinds: Schema.Array(SimilarKind).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(SimilarKinds.length),
    Schema.isUnique()
  ),
  filter: Schema.optionalKey(SimilarFilter),
  limit: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(SimilarMaxLimit))
  ),
  cursor: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4_096))),
  callSite: Schema.optionalKey(SimilarCallSite),
  unit: Schema.optionalKey(SimilarImpressionUnit),
  arm: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)))
})

export type SimilarInput = (typeof SimilarInput)['Type']

export const SimilarOwner = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('workspace')
  }),
  Schema.Struct({
    kind: Schema.Literal('team'),
    teamId: Id
  })
])

export type SimilarOwner = (typeof SimilarOwner)['Type']

/** A ranked reference returned by `similar()`. Carries no similarity score or distance. */
export const SimilarItem = Schema.Struct({
  kind: SimilarKind,
  id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
  title: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
  owner: SimilarOwner,
  link: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)),
  matchedBy: SimilarMatchedBy,
  rank: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
})

export type SimilarItem = (typeof SimilarItem)['Type']

export const SimilarPageInfo = Schema.Union([
  Schema.Struct({
    limit: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(SimilarMaxLimit)),
    hasNextPage: Schema.Literal(false)
  }),
  Schema.Struct({
    limit: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(SimilarMaxLimit)),
    hasNextPage: Schema.Literal(true),
    nextCursor: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4_096))
  })
])

export type SimilarPageInfo = (typeof SimilarPageInfo)['Type']

/** Response returned by `similar()`. Never exposes similarity scores or distances. */
export const SimilarResult = Schema.Union([
  Schema.Struct({
    items: Schema.Array(SimilarItem).check(Schema.isMaxLength(SimilarMaxLimit)),
    mode: Schema.Literal('hybrid'),
    pageInfo: SimilarPageInfo,
    impressionId: Schema.optionalKey(Id)
  }),
  Schema.Struct({
    items: Schema.Array(SimilarItem).check(Schema.isMaxLength(SimilarMaxLimit)),
    mode: Schema.Literal('lexical_only'),
    lexicalReason: SimilarLexicalReason,
    pageInfo: SimilarPageInfo,
    impressionId: Schema.optionalKey(Id)
  })
])

export type SimilarResult = (typeof SimilarResult)['Type']

export const SimilarClickRef = Schema.Struct({
  kind: SimilarKind,
  id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240))
})

export type SimilarClickRef = (typeof SimilarClickRef)['Type']

export const SimilarClickInput = Schema.Struct({
  impressionId: Id,
  ref: SimilarClickRef,
  rank: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
})

export type SimilarClickInput = (typeof SimilarClickInput)['Type']

export const SimilarClickRecord = Schema.Struct({
  id: Id,
  workspaceId: Id,
  impressionId: Id,
  actorType: SimilarActorType,
  actorId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
  refKind: SimilarKind,
  refId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
  rank: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  createdAt: Schema.String
})

export type SimilarClickRecord = (typeof SimilarClickRecord)['Type']

export const SimilarClickResult = Schema.Struct({
  click: SimilarClickRecord,
  recorded: Schema.Boolean
})

export type SimilarClickResult = (typeof SimilarClickResult)['Type']

/** Fate values returned by the `findingFates` host step for earlier review findings. */
export const FindingFateValues = ['dismissed', 'fixed', 'open', 'unknown', 'not-found'] as const

export const FindingFate = Schema.Literals(FindingFateValues)

export type FindingFate = (typeof FindingFate)['Type']

export const FindingFatesRequest = Schema.Struct({
  refs: Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)))
})

export type FindingFatesRequest = (typeof FindingFatesRequest)['Type']

export const FindingFateEntry = Schema.Struct({
  ref: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
  fate: FindingFate
})

export type FindingFateEntry = (typeof FindingFateEntry)['Type']

export const FindingFatesResult = Schema.Struct({
  fates: Schema.Array(FindingFateEntry)
})

export type FindingFatesResult = (typeof FindingFatesResult)['Type']
