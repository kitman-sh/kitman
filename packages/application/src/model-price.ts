import {
  canonicalJson,
  canonicalPriceModelId,
  ChoiceRecord,
  computeAttemptPriceUsd,
  createId,
  MODEL_PRICE_CATALOGUE_VERSION,
  ModelPriceCatalogue,
  resolveAttemptPriceLookup,
  resolveCatalogueModelPrice,
  resolveEffectiveModelPrice,
  type ModelPriceFields,
  type ModelPriceHistory,
  type ModelPriceHistoryQuery,
  type ModelPriceList,
  type ModelPriceListItem,
  type ModelPriceListQuery,
  type ModelPriceOverride,
  type ModelPriceOverrideCandidate,
  type ModelPriceOverrideInput,
  type ModelPriceOverrideRevision,
  type ModelPriceShow,
  type ModelPriceShowQuery,
  type ModelProfileOwner,
  type PriceUsdAttribution,
  type SignalAttribution
} from '@kitman/core'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import { currentDate } from '@kitman/core/time'
import {
  modelPriceOverrideRevisions,
  modelPriceOverrides,
  modelProfiles,
  type ModelPriceOverrideRevisionRow,
  type ModelPriceOverrideRow
} from '@kitman/db'
import { replaceSignalHeadIn, type SignalDb, type SignalValueInput } from '@kitman/db/signals'
import { and, asc, desc, eq, inArray, isNull, or, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import type { KitmanDbValue } from './db'
import { ApplicationError, ApplicationNotFoundError } from './errors'
import type { Transaction } from './program-run/agent-step-unit'

type Reader = KitmanDbValue | Transaction

const decodeChoiceRecord = Schema.decodeUnknownOption(ChoiceRecord)

const ownerOfRow = (row: { readonly workspaceId: string; readonly teamId: string | null }): ModelProfileOwner => ({
  workspaceId: row.workspaceId,
  ...(row.teamId === null ? undefined : { teamId: row.teamId })
})

const pricesOfRow = (row: {
  readonly inputUsdPerMillion: number | null
  readonly outputUsdPerMillion: number | null
  readonly cacheUsdPerMillion: number | null
}): ModelPriceFields => ({
  ...(row.inputUsdPerMillion === null ? undefined : { input: row.inputUsdPerMillion }),
  ...(row.outputUsdPerMillion === null ? undefined : { output: row.outputUsdPerMillion }),
  ...(row.cacheUsdPerMillion === null ? undefined : { cache: row.cacheUsdPerMillion })
})

const toOverride = (row: ModelPriceOverrideRow, profileName?: string): ModelPriceOverride => ({
  id: row.id,
  owner: ownerOfRow(row),
  ...(row.profileId === null ? undefined : { profileId: row.profileId }),
  ...(profileName === undefined ? undefined : { profileName }),
  ...(row.harness === null ? undefined : { harness: row.harness }),
  model: row.model,
  prices: pricesOfRow(row),
  revision: row.revision,
  currentRevisionId: row.currentRevisionId,
  createdBy: row.createdBy,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString()
})

const toOverrideRevision = (row: ModelPriceOverrideRevisionRow, profileName?: string): ModelPriceOverrideRevision => ({
  id: row.id,
  overrideId: row.overrideId,
  owner: ownerOfRow(row),
  ...(row.profileId === null ? undefined : { profileId: row.profileId }),
  ...(profileName === undefined ? undefined : { profileName }),
  ...(row.harness === null ? undefined : { harness: row.harness }),
  model: row.model,
  prices: pricesOfRow(row),
  revision: row.revision,
  createdBy: row.createdBy,
  createdAt: row.createdAt.toISOString()
})

const normalizeHarness = (harness: string | undefined): string | undefined => {
  const trimmed = harness?.trim().toLowerCase()

  return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed
}

/**
 * Picks the single best override row for a given `(isTeam, isProfile)` layer, preferring an exact
 * harness match over a harness-agnostic (`harness IS NULL`) override, then most recently updated.
 */
const pickBestOverrideRow = (
  rows: readonly ModelPriceOverrideRow[],
  predicate: (row: ModelPriceOverrideRow) => boolean,
  harness: string | undefined
): ModelPriceOverrideRow | undefined => {
  const matching = rows.filter(predicate)

  if (matching.length === 0) return undefined

  if (harness !== undefined) {
    const exactHarness = matching.find(row => row.harness?.toLowerCase() === harness)

    if (exactHarness !== undefined) return exactHarness
  }

  return matching.find(row => row.harness === null) ?? matching[0]
}

const buildOverrideCandidates = (input: {
  readonly rows: readonly ModelPriceOverrideRow[]
  readonly teamId?: string | undefined
  readonly profileId?: string | undefined
  readonly harness?: string | undefined
  readonly modelKeys: ReadonlySet<string>
}): ModelPriceOverrideCandidate[] => {
  const normalizedHarness = normalizeHarness(input.harness)

  const harnessMatches = (row: ModelPriceOverrideRow) =>
    row.harness === null || normalizedHarness === undefined || row.harness.toLowerCase() === normalizedHarness

  const modelMatches = (row: ModelPriceOverrideRow) =>
    row.profileId === null && input.modelKeys.has(row.model.toLowerCase()) && harnessMatches(row)

  const profileMatches = (row: ModelPriceOverrideRow) =>
    input.profileId !== undefined && row.profileId === input.profileId && harnessMatches(row)

  const ordered: {
    readonly layer: Exclude<ModelPriceOverrideCandidate['layer'], 'catalogue'>
    readonly row: ModelPriceOverrideRow | undefined
  }[] = [
    {
      layer: 'team_profile',
      row:
        input.teamId === undefined || input.profileId === undefined
          ? undefined
          : pickBestOverrideRow(
              input.rows,
              row => row.teamId === input.teamId && profileMatches(row),
              normalizedHarness
            )
    },
    {
      layer: 'team_model',
      row:
        input.teamId === undefined
          ? undefined
          : pickBestOverrideRow(input.rows, row => row.teamId === input.teamId && modelMatches(row), normalizedHarness)
    },
    {
      layer: 'workspace_profile',
      row:
        input.profileId === undefined
          ? undefined
          : pickBestOverrideRow(input.rows, row => row.teamId === null && profileMatches(row), normalizedHarness)
    },
    {
      layer: 'workspace_model',
      row: pickBestOverrideRow(input.rows, row => row.teamId === null && modelMatches(row), normalizedHarness)
    }
  ]

  const result: ModelPriceOverrideCandidate[] = []

  for (const entry of ordered) {
    if (entry.row !== undefined) {
      result.push({
        layer: entry.layer,
        revisionId: entry.row.currentRevisionId,
        prices: pricesOfRow(entry.row)
      })
    }
  }

  return result
}

const resolveProfileByNameIn = (
  db: Reader,
  owner: ModelProfileOwner,
  profileName: string
): Effect.Effect<
  { readonly id: string; readonly name: string; readonly harness: string; readonly model: string },
  Error
> =>
  Effect.gen(function* () {
    const trimmed = profileName.trim()

    if (trimmed.length === 0) {
      return yield* new ApplicationError('invalid_model_price', 'Profile name must not be empty.')
    }

    const candidates = yield* db
      .select({
        id: modelProfiles.id,
        name: modelProfiles.name,
        harness: modelProfiles.harness,
        model: modelProfiles.model,
        teamId: modelProfiles.teamId
      })
      .from(modelProfiles)
      .where(
        and(
          eq(modelProfiles.workspaceId, owner.workspaceId),
          eq(modelProfiles.name, trimmed),
          isNull(modelProfiles.deletedAt),
          owner.teamId === undefined
            ? isNull(modelProfiles.teamId)
            : or(eq(modelProfiles.teamId, owner.teamId), isNull(modelProfiles.teamId))
        )
      )

    const picked =
      (owner.teamId === undefined ? undefined : candidates.find(row => row.teamId === owner.teamId)) ??
      candidates.find(row => row.teamId === null)

    if (picked === undefined) {
      return yield* new ApplicationNotFoundError(`Model Profile "${trimmed}" not found.`)
    }

    return { id: picked.id, name: picked.name, harness: picked.harness, model: picked.model }
  })

const modelLookupKeys = (harness: string | undefined, rawModel: string): ReadonlySet<string> => {
  const keys = new Set<string>()
  const trimmed = rawModel.trim()

  if (trimmed.length > 0) keys.add(trimmed.toLowerCase())
  const entry = resolveCatalogueModelPrice(harness, trimmed)

  if (entry !== undefined) {
    keys.add(entry.model.toLowerCase())
    keys.add(entry.id.toLowerCase())

    for (const alias of entry.aliases) keys.add(alias.toLowerCase())
  }

  return keys
}

const loadProfileNamesIn = (db: Reader, workspaceId: string, profileIds: readonly string[]) =>
  Effect.gen(function* () {
    const unique = [...new Set(profileIds)]

    if (unique.length === 0) return new Map<string, string>()

    const rows = yield* db
      .select({ id: modelProfiles.id, name: modelProfiles.name })
      .from(modelProfiles)
      .where(and(eq(modelProfiles.workspaceId, workspaceId), inArray(modelProfiles.id, unique)))

    return new Map(rows.map(row => [row.id, row.name]))
  })

const loadCandidateOverrideRowsIn = (
  db: Reader,
  input: {
    readonly workspaceId: string
    readonly teamId?: string | undefined
    readonly profileId?: string | undefined
    readonly modelKeys?: ReadonlySet<string> | undefined
  }
): Effect.Effect<readonly ModelPriceOverrideRow[], Error> => {
  const scopeFilter =
    input.teamId === undefined
      ? isNull(modelPriceOverrides.teamId)
      : or(isNull(modelPriceOverrides.teamId), eq(modelPriceOverrides.teamId, input.teamId))

  const targetFilter =
    input.profileId !== undefined && input.modelKeys !== undefined && input.modelKeys.size > 0
      ? or(
          eq(modelPriceOverrides.profileId, input.profileId),
          inArray(sql`lower(${modelPriceOverrides.model})`, [...input.modelKeys])
        )
      : input.profileId !== undefined
        ? eq(modelPriceOverrides.profileId, input.profileId)
        : input.modelKeys !== undefined && input.modelKeys.size > 0
          ? inArray(sql`lower(${modelPriceOverrides.model})`, [...input.modelKeys])
          : undefined

  return db
    .select()
    .from(modelPriceOverrides)
    .where(
      targetFilter === undefined
        ? and(eq(modelPriceOverrides.workspaceId, input.workspaceId), scopeFilter)
        : and(eq(modelPriceOverrides.workspaceId, input.workspaceId), scopeFilter, targetFilter)
    )
    .orderBy(desc(modelPriceOverrides.updatedAt), desc(modelPriceOverrides.id))
}

/**
 * Lists shipped catalogue models with effective prices for the Workspace (or Team, overlaying Team overrides),
 * plus any custom model overrides not present in the shipped catalogue.
 */
export const listModelPrices = (
  db: Reader,
  owner: ModelProfileOwner,
  query: Pick<ModelPriceListQuery, 'harness'> = {}
): Effect.Effect<ModelPriceList, Error> =>
  Effect.gen(function* () {
    const filterHarness = normalizeHarness(query.harness)

    const rows = yield* loadCandidateOverrideRowsIn(db, {
      workspaceId: owner.workspaceId,
      teamId: owner.teamId
    })

    const items: ModelPriceListItem[] = []
    const coveredKeys = new Set<string>()

    for (const entry of ModelPriceCatalogue) {
      if (filterHarness !== undefined && entry.harness.toLowerCase() !== filterHarness) continue

      const modelKeys = modelLookupKeys(entry.harness, entry.model)

      for (const key of modelKeys) coveredKeys.add(`${entry.harness.toLowerCase()}\0${key}`)
      coveredKeys.add(`\0${entry.model.toLowerCase()}`)

      const overrideCandidates = buildOverrideCandidates({
        rows,
        teamId: owner.teamId,
        harness: entry.harness,
        modelKeys
      })

      const effective = resolveEffectiveModelPrice({
        harness: entry.harness,
        model: entry.model,
        overrides: overrideCandidates
      })

      items.push({
        id: entry.id,
        harness: entry.harness,
        model: entry.model,
        aliases: entry.aliases,
        ...(entry.contextWindow === undefined ? undefined : { contextWindow: entry.contextWindow }),
        asOf: entry.asOf,
        source: entry.source,
        catalogueVersion: effective.catalogueVersion,
        effective: effective.fields,
        hasOverrides: overrideCandidates.length > 0
      })
    }

    // Include custom model-scoped overrides whose model is not in the shipped catalogue.
    const seenCustom = new Set<string>()

    for (const row of rows) {
      if (row.profileId !== null) continue
      const rowHarness = row.harness?.toLowerCase() ?? ''

      if (filterHarness !== undefined && rowHarness.length > 0 && rowHarness !== filterHarness) continue

      if (
        coveredKeys.has(`${rowHarness}\0${row.model.toLowerCase()}`) ||
        coveredKeys.has(`\0${row.model.toLowerCase()}`)
      )
        continue

      const customKey = `${rowHarness}\0${row.model.toLowerCase()}`

      if (seenCustom.has(customKey)) continue
      seenCustom.add(customKey)

      const modelKeys = modelLookupKeys(row.harness ?? undefined, row.model)

      const overrideCandidates = buildOverrideCandidates({
        rows,
        teamId: owner.teamId,
        harness: row.harness ?? undefined,
        modelKeys
      })

      const effective = resolveEffectiveModelPrice({
        harness: row.harness ?? undefined,
        model: row.model,
        overrides: overrideCandidates
      })

      items.push({
        harness: row.harness ?? 'any',
        model: row.model,
        aliases: [],
        catalogueVersion: effective.catalogueVersion,
        effective: effective.fields,
        hasOverrides: true
      })
    }

    return {
      workspaceId: owner.workspaceId,
      ...(owner.teamId === undefined ? undefined : { teamId: owner.teamId }),
      catalogueVersion: MODEL_PRICE_CATALOGUE_VERSION,
      items
    }
  })

/**
 * Shows the catalogue entry (if any), effective per-field prices with source provenance,
 * and active matching overrides for a model (optionally scoped to a Harness or Model Profile).
 */
export const showModelPrice = (
  db: Reader,
  owner: ModelProfileOwner,
  model: string,
  query: Pick<ModelPriceShowQuery, 'harness' | 'profile'> = {}
): Effect.Effect<ModelPriceShow, Error> =>
  Effect.gen(function* () {
    const trimmedModel = model.trim()

    if (trimmedModel.length === 0) {
      return yield* new ApplicationError('invalid_model_price', 'Model id must not be empty.')
    }

    const profile = query.profile === undefined ? undefined : yield* resolveProfileByNameIn(db, owner, query.profile)

    const harness = normalizeHarness(query.harness) ?? normalizeHarness(profile?.harness)
    const catalogueEntry = resolveCatalogueModelPrice(harness, trimmedModel)
    const canonicalModel = canonicalPriceModelId(harness, trimmedModel)
    const modelKeys = modelLookupKeys(harness, trimmedModel)

    const rows = yield* loadCandidateOverrideRowsIn(db, {
      workspaceId: owner.workspaceId,
      teamId: owner.teamId,
      profileId: profile?.id,
      modelKeys
    })

    const relevantRows = rows.filter(row => {
      if (row.profileId !== null) return profile !== undefined && row.profileId === profile.id

      if (!modelKeys.has(row.model.toLowerCase())) return false

      if (row.harness === null || harness === undefined) return true

      return row.harness.toLowerCase() === harness
    })

    const profileNames = yield* loadProfileNamesIn(
      db,
      owner.workspaceId,
      relevantRows.flatMap(row => (row.profileId === null ? [] : [row.profileId]))
    )

    const overrideCandidates = buildOverrideCandidates({
      rows: relevantRows,
      teamId: owner.teamId,
      profileId: profile?.id,
      harness,
      modelKeys
    })

    const effective = resolveEffectiveModelPrice({
      harness,
      model: trimmedModel,
      overrides: overrideCandidates
    })

    return {
      workspaceId: owner.workspaceId,
      ...(owner.teamId === undefined ? undefined : { teamId: owner.teamId }),
      ...(harness === undefined ? undefined : { harness }),
      model: trimmedModel,
      canonicalModel,
      ...(profile === undefined ? undefined : { profileId: profile.id, profileName: profile.name }),
      catalogueVersion: effective.catalogueVersion,
      ...(catalogueEntry === undefined ? undefined : { catalogue: catalogueEntry }),
      effective: effective.fields,
      overrides: relevantRows.map(row =>
        toOverride(row, row.profileId === null ? undefined : profileNames.get(row.profileId))
      )
    }
  })

/**
 * Sets (creates or updates as a new immutable revision) a Workspace or Team price override
 * for a model or Model Profile. Any field may be 0 (e.g. subscriptions); omitted fields are
 * stored as null so they inherit from the next layer.
 */
export const setModelPriceOverride = (
  db: KitmanDbValue,
  owner: ModelProfileOwner,
  model: string,
  input: Omit<ModelPriceOverrideInput, 'teamId'> & { readonly userId: string }
): Effect.Effect<ModelPriceShow, Error> =>
  Effect.gen(function* () {
    const trimmedModel = model.trim()

    if (trimmedModel.length === 0) {
      return yield* new ApplicationError('invalid_model_price', 'Model id must not be empty.')
    }

    if (input.input === undefined && input.output === undefined && input.cache === undefined) {
      return yield* new ApplicationError(
        'invalid_model_price',
        'Provide at least one price field: input, output, or cache (USD per 1M tokens).'
      )
    }

    for (const [label, value] of [
      ['input', input.input],
      ['output', input.output],
      ['cache', input.cache]
    ] as const) {
      if (value !== undefined && (!Number.isFinite(value) || value < 0)) {
        return yield* new ApplicationError(
          'invalid_model_price',
          `${label} price must be a finite non-negative number.`
        )
      }
    }

    const now = yield* currentDate

    yield* db.transaction(tx =>
      Effect.gen(function* () {
        const profile =
          input.profile === undefined ? undefined : yield* resolveProfileByNameIn(tx, owner, input.profile)

        const harness =
          normalizeHarness(input.harness) ?? (profile === undefined ? undefined : normalizeHarness(profile.harness))

        const canonicalModel = canonicalPriceModelId(harness, trimmedModel)

        // Serialize concurrent first-time creates for the same scope key so FOR UPDATE cannot miss an uninserted row.
        const scopeLockKey = `model_price_override:${encodeUnknownJsonStringSync([
          owner.workspaceId,
          owner.teamId ?? null,
          canonicalModel,
          harness ?? null,
          profile?.id ?? null
        ])}`

        yield* tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${scopeLockKey}, 0))`)

        const matchWhere = and(
          eq(modelPriceOverrides.workspaceId, owner.workspaceId),
          owner.teamId === undefined
            ? isNull(modelPriceOverrides.teamId)
            : eq(modelPriceOverrides.teamId, owner.teamId),
          eq(modelPriceOverrides.model, canonicalModel),
          harness === undefined ? isNull(modelPriceOverrides.harness) : eq(modelPriceOverrides.harness, harness),
          profile === undefined ? isNull(modelPriceOverrides.profileId) : eq(modelPriceOverrides.profileId, profile.id)
        )

        const [existing] = yield* tx.select().from(modelPriceOverrides).where(matchWhere).limit(1).for('update')

        const revisionId = createId()

        if (existing === undefined) {
          const overrideId = createId()

          yield* tx.insert(modelPriceOverrides).values({
            id: overrideId,
            workspaceId: owner.workspaceId,
            teamId: owner.teamId ?? null,
            profileId: profile?.id ?? null,
            harness: harness ?? null,
            model: canonicalModel,
            inputUsdPerMillion: input.input ?? null,
            outputUsdPerMillion: input.output ?? null,
            cacheUsdPerMillion: input.cache ?? null,
            revision: 1,
            currentRevisionId: revisionId,
            createdBy: input.userId,
            createdAt: now,
            updatedAt: now
          })

          yield* tx.insert(modelPriceOverrideRevisions).values({
            id: revisionId,
            overrideId,
            workspaceId: owner.workspaceId,
            teamId: owner.teamId ?? null,
            profileId: profile?.id ?? null,
            harness: harness ?? null,
            model: canonicalModel,
            inputUsdPerMillion: input.input ?? null,
            outputUsdPerMillion: input.output ?? null,
            cacheUsdPerMillion: input.cache ?? null,
            revision: 1,
            createdBy: input.userId,
            createdAt: now
          })

          return
        }

        const nextRevision = existing.revision + 1

        yield* tx.insert(modelPriceOverrideRevisions).values({
          id: revisionId,
          overrideId: existing.id,
          workspaceId: owner.workspaceId,
          teamId: owner.teamId ?? null,
          profileId: profile?.id ?? null,
          harness: harness ?? null,
          model: canonicalModel,
          inputUsdPerMillion: input.input ?? null,
          outputUsdPerMillion: input.output ?? null,
          cacheUsdPerMillion: input.cache ?? null,
          revision: nextRevision,
          createdBy: input.userId,
          createdAt: now
        })

        yield* tx
          .update(modelPriceOverrides)
          .set({
            inputUsdPerMillion: input.input ?? null,
            outputUsdPerMillion: input.output ?? null,
            cacheUsdPerMillion: input.cache ?? null,
            revision: nextRevision,
            currentRevisionId: revisionId,
            createdBy: input.userId,
            updatedAt: now
          })
          .where(eq(modelPriceOverrides.id, existing.id))
      })
    )

    return yield* showModelPrice(db, owner, trimmedModel, {
      ...(input.harness === undefined ? undefined : { harness: input.harness }),
      ...(input.profile === undefined ? undefined : { profile: input.profile })
    })
  })

/** Lists immutable revision history for price overrides matching a model (and optional Harness/Profile) within an Owner. */
export const modelPriceHistory = (
  db: Reader,
  owner: ModelProfileOwner,
  model: string,
  query: Pick<ModelPriceHistoryQuery, 'harness' | 'profile'> = {}
): Effect.Effect<ModelPriceHistory, Error> =>
  Effect.gen(function* () {
    const trimmedModel = model.trim()

    if (trimmedModel.length === 0) {
      return yield* new ApplicationError('invalid_model_price', 'Model id must not be empty.')
    }

    const profile = query.profile === undefined ? undefined : yield* resolveProfileByNameIn(db, owner, query.profile)

    const harness = normalizeHarness(query.harness) ?? normalizeHarness(profile?.harness)
    const canonicalModel = canonicalPriceModelId(harness, trimmedModel)
    const modelKeys = modelLookupKeys(harness, trimmedModel)

    const rows = yield* db
      .select()
      .from(modelPriceOverrideRevisions)
      .where(
        and(
          eq(modelPriceOverrideRevisions.workspaceId, owner.workspaceId),
          owner.teamId === undefined
            ? isNull(modelPriceOverrideRevisions.teamId)
            : eq(modelPriceOverrideRevisions.teamId, owner.teamId),
          profile === undefined
            ? inArray(sql`lower(${modelPriceOverrideRevisions.model})`, [...modelKeys])
            : and(
                eq(modelPriceOverrideRevisions.profileId, profile.id),
                inArray(sql`lower(${modelPriceOverrideRevisions.model})`, [...modelKeys])
              ),
          harness === undefined
            ? undefined
            : or(isNull(modelPriceOverrideRevisions.harness), eq(modelPriceOverrideRevisions.harness, harness))
        )
      )
      .orderBy(
        asc(modelPriceOverrideRevisions.createdAt),
        asc(modelPriceOverrideRevisions.revision),
        asc(modelPriceOverrideRevisions.id)
      )

    const profileNames = yield* loadProfileNamesIn(
      db,
      owner.workspaceId,
      rows.flatMap(row => (row.profileId === null ? [] : [row.profileId]))
    )

    return {
      workspaceId: owner.workspaceId,
      ...(owner.teamId === undefined ? undefined : { teamId: owner.teamId }),
      model: trimmedModel,
      canonicalModel,
      ...(harness === undefined ? undefined : { harness }),
      ...(profile === undefined ? undefined : { profileId: profile.id, profileName: profile.name }),
      items: rows.map(row =>
        toOverrideRevision(row, row.profileId === null ? undefined : profileNames.get(row.profileId))
      )
    }
  })

export interface AttemptPriceSource {
  readonly id: string
  readonly workspaceId: string
  readonly teamId: string | null
  readonly choiceRecordJson: ChoiceRecord | null
  readonly launchJson?: { readonly harness?: string | null; readonly ranModel?: string | null } | null | undefined
  readonly tokensReported: boolean | null
  readonly inputTokens: number | null
  readonly outputTokens: number | null
  readonly cachedTokens: number | null
  readonly completedAt: Date | null
}

const samePriceAttribution = (a: SignalAttribution | null, b: PriceUsdAttribution): boolean => {
  if (a === null) return false

  return canonicalJson(a) === canonicalJson(b)
}

/**
 * Resolves the effective price and emits or supersedes the `price.usd` Signal for a StepAttempt.
 * Records per-field source layers (`team_profile`, `team_model`, `workspace_profile`, `workspace_model`, `catalogue`)
 * and override revision id or catalogue version in `attributionJson`.
 */
export const emitOrSupersedeAttemptPriceSignalIn = (
  tx: SignalDb,
  attempt: AttemptPriceSource,
  at: Date,
  source: string
): Effect.Effect<boolean, Error> =>
  Effect.gen(function* () {
    const decoded = decodeChoiceRecord(attempt.choiceRecordJson)
    const record = Option.isSome(decoded) ? decoded.value : undefined
    const chosen = record?.claim?.chosen
    const chosenCandidate = record?.claim === undefined ? undefined : record.candidates[record.claim.chosenIndex]

    const lookup = resolveAttemptPriceLookup({
      chosenHarness: chosen?.harness,
      chosenModel: chosen?.model,
      chosenCandidateSource: chosenCandidate?.source,
      launchHarness: attempt.launchJson?.harness ?? undefined,
      launchRanModel: attempt.launchJson?.ranModel ?? undefined
    })

    const modelKeys =
      lookup.requestedModel === undefined ? new Set<string>() : modelLookupKeys(lookup.harness, lookup.requestedModel)

    const overrideRows =
      lookup.requestedModel === undefined && lookup.profileId === undefined
        ? []
        : yield* loadCandidateOverrideRowsIn(tx, {
            workspaceId: attempt.workspaceId,
            teamId: attempt.teamId ?? undefined,
            profileId: lookup.profileId,
            modelKeys
          })

    const overrideCandidates = buildOverrideCandidates({
      rows: overrideRows,
      teamId: attempt.teamId ?? undefined,
      profileId: lookup.profileId,
      harness: lookup.harness,
      modelKeys
    })

    const effective = resolveEffectiveModelPrice({
      harness: lookup.harness,
      model: lookup.requestedModel,
      overrides: overrideCandidates
    })

    const computed = computeAttemptPriceUsd({
      lookupSource: lookup.lookupSource,
      harness: lookup.harness,
      requestedModel: lookup.requestedModel,
      profileId: lookup.profileId,
      profileRevision: lookup.profileRevision,
      tokensReported: attempt.tokensReported,
      inputTokens: attempt.inputTokens,
      outputTokens: attempt.outputTokens,
      cachedTokens: attempt.cachedTokens,
      effective
    })

    const value: SignalValueInput =
      computed.status === 'priced' ? { kind: 'number', value: computed.usd } : { kind: 'unknown' }

    return yield* replaceSignalHeadIn(
      tx,
      {
        workspaceId: attempt.workspaceId,
        teamId: attempt.teamId,
        subjectKind: 'attempt',
        subjectId: attempt.id,
        name: 'price.usd',
        value,
        unit: computed.status === 'priced' ? 'usd' : undefined,
        at,
        source,
        key: attempt.id,
        attributionJson: computed.attribution
      },
      active => {
        if (active.valueKind !== value.kind) return true

        if (value.kind === 'number' && active.valueNumber !== value.value) return true

        return !samePriceAttribution(active.attributionJson, computed.attribution)
      }
    )
  })
