import type { EmbeddingSliceText } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { CarriedKit, KitDeclarations } from '@kitman/core/kit-declarations'
import { SetupArchive } from '@kitman/core/kit-setup'
import { currentDate } from '@kitman/core/time'
import { contextEmbeddings, docSections, embedders, embeddingSources, kitBundles, kits, kitVersions } from '@kitman/db'
import {
  deleteAndCancelSourcesIn,
  enqueueEmbeddingSourcesIn,
  lockTeamsForShareIn,
  type EmbeddingDb,
  type EnqueueEmbeddingSourceInput
} from '@kitman/db/embeddings'
import { and, asc, eq, gt, inArray, isNull, ne, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import type { KitmanDbValue } from './db'
import type { EmbeddingSourceKindHandler } from './embedding-work-units'
import type { Transaction } from './program-journal'
import { splitMarkdownSections } from './task-embedding-source'

export const DOC_SOURCE_TYPE = 'doc'

export const DOC_PARENT_TYPE_GUIDE = 'doc'

export const DOC_PARENT_TYPE_KIT = 'kit'

export const DOC_SLICER_VERSION = 'doc-v1'

export const DOC_ENUMERATE_PAGE_SIZE = 200

export const DEFAULT_KITMAN_VERSION = '0.0.0-dev'

const DOC_INSERT_CHUNK_SIZE = 200

const GUIDES_ORIGIN = 'https://kitman.sh/docs'

const decodeSetupArchive = Schema.decodeUnknownOption(Schema.fromJsonString(SetupArchive))

const decodeKitDeclarations = Schema.decodeUnknownOption(KitDeclarations)

const decodeCarried = Schema.decodeUnknownOption(Schema.Array(CarriedKit))

const textDecoder = new TextDecoder()

/** Minimal shape of a shipped Kitman guide or SDK declaration section. */
export interface GuideDocInput {
  readonly path: string
  readonly title: string
  readonly link: string
  readonly text: string
}

/** Materializable row for `doc_sections` (without generated `search` column). */
export interface PreparedDocSection {
  readonly id: string
  readonly workspaceId: string
  readonly ownerTeamId: string | null
  readonly sourceKind: 'guide' | 'kit'
  readonly docKey: string
  readonly parentType: string
  readonly parentId: string
  readonly kitId: string | null
  readonly kitVersionId: string | null
  readonly kitmanVersion: string | null
  readonly title: string
  readonly link: string
  readonly body: string
  readonly contentHash: string
  readonly slicerVersion: string
}

const normalizeText = (value: string): string => value.replaceAll('\r\n', '\n').replaceAll('\r', '\n').trim()

/** Deterministic per-Workspace id for a Kitman guide section (always <= 46 chars). */
export const guideDocSectionId = (workspaceId: string, path: string): string =>
  `doc-g-${digestSha256(JSON.stringify([workspaceId, path]), 'hex').slice(0, 40)}`

/** Deterministic per-Workspace, per-Kit-version id for a Kit doc section (always <= 46 chars). */
export const kitDocSectionId = (workspaceId: string, kitVersionId: string, sectionKey: string): string =>
  `doc-k-${digestSha256(JSON.stringify([workspaceId, kitVersionId, sectionKey]), 'hex').slice(0, 40)}`

/** Computes the content hash of a doc section from its slicer version, title, and body. */
export const computeDocSectionContentHash = (slicerVersion: string, title: string, body: string): string => {
  const text = buildDocSliceText(title, body)

  return digestSha256(JSON.stringify([slicerVersion, text]), 'hex')
}

const buildDocSliceText = (title: string, body: string): string => {
  const normalizedTitle = normalizeText(title)
  const normalizedBody = normalizeText(body)

  if (normalizedTitle.length === 0) return normalizedBody

  if (normalizedBody.length === 0) return normalizedTitle

  return `${normalizedTitle}\n${normalizedBody}`
}

const guideDocLink = (guide: GuideDocInput): string => {
  if (guide.link === GUIDES_ORIGIN) return '/knowledge/docs'

  if (guide.link.startsWith(`${GUIDES_ORIGIN}/`)) {
    return `/knowledge/docs/${guide.link.slice(GUIDES_ORIGIN.length + 1)}`
  }

  return guide.link
}

export const kitDocLink = (teamId: string | null, teamKey?: string | null): string => {
  if (teamId === null) return '/marketplace'

  const trimmedKey = teamKey?.trim() ?? ''

  return trimmedKey.length === 0 ? '/work/teams' : `/work/teams/${encodeURIComponent(trimmedKey)}`
}

const readUtf8File = (archive: SetupArchive, filePath: string): string | undefined => {
  if (!Object.hasOwn(archive.files, filePath)) return undefined

  const file = archive.files[filePath]

  if (file === undefined || !('utf8' in file)) return undefined

  return file.utf8
}

const compareMarkdownPaths = (skillSource: string) => (left: string, right: string) => {
  const skillMd = skillSource === '' ? 'SKILL.md' : `${skillSource}/SKILL.md`
  const leftIsSkill = left === skillMd || left === skillSource
  const rightIsSkill = right === skillMd || right === skillSource

  if (leftIsSkill !== rightIsSkill) return leftIsSkill ? -1 : 1

  return left < right ? -1 : left > right ? 1 : 0
}

/** Extracts normalized, per-section Kit doc rows (Loop descriptions, Agent instructions, setup instructions, skills). */
export const extractKitDocSections = (input: {
  readonly workspaceId: string
  readonly ownerTeamId: string | null
  readonly kitId: string
  readonly kitName: string
  readonly kitVersionId: string
  readonly declarations: KitDeclarations
  readonly archives: ReadonlyMap<string, SetupArchive>
  readonly slicerVersion?: string | undefined
}): readonly PreparedDocSection[] => {
  const slicerVersion = input.slicerVersion ?? DOC_SLICER_VERSION
  const link = kitDocLink(input.ownerTeamId)
  const sections: PreparedDocSection[] = []
  const seenIds = new Set<string>()

  const pushSection = (sectionKey: string, title: string, rawBody: string) => {
    const normalizedTitle = normalizeText(title)
    const normalizedBody = normalizeText(rawBody)

    if (normalizedTitle.length === 0 && normalizedBody.length === 0) return

    const id = kitDocSectionId(input.workspaceId, input.kitVersionId, sectionKey)

    if (seenIds.has(id)) return
    seenIds.add(id)

    const docKey = `${input.kitVersionId}:${sectionKey}`

    sections.push({
      id,
      workspaceId: input.workspaceId,
      ownerTeamId: input.ownerTeamId,
      sourceKind: 'kit',
      docKey,
      parentType: DOC_PARENT_TYPE_KIT,
      parentId: input.kitId,
      kitId: input.kitId,
      kitVersionId: input.kitVersionId,
      kitmanVersion: null,
      title: normalizedTitle || input.kitName,
      link,
      body: normalizedBody,
      contentHash: computeDocSectionContentHash(slicerVersion, normalizedTitle || input.kitName, normalizedBody),
      slicerVersion
    })
  }

  // 1. Loop descriptions
  const sortedLoops = [...input.declarations.loops].toSorted((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))

  for (const loop of sortedLoops) {
    const description = normalizeText(loop.description ?? '')
    const title = `${input.kitName} › Loop: ${loop.title || loop.id}`

    if (description.length === 0) continue

    const parts = splitMarkdownSections(description)

    if (parts.length <= 1) {
      pushSection(`loop:${loop.id}`, title, parts[0] ?? description)
    } else {
      for (const [index, part] of parts.entries()) {
        pushSection(`loop:${loop.id}:${index}`, title, part)
      }
    }
  }

  // 2. Agent instructions
  const sortedAgents = Object.entries(input.declarations.agents).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))

  for (const [agentId, agent] of sortedAgents) {
    const instructions = normalizeText(agent.instructions ?? '')

    if (instructions.length === 0) continue

    const parts = splitMarkdownSections(instructions)
    const title = `${input.kitName} › Agent: ${agentId}`

    for (const [index, part] of parts.entries()) {
      pushSection(`agent:${agentId}:instructions:${index}`, title, part)
    }
  }

  // 3. Setup archive instructions & skills (from carried Kits, or from any provided archives in digest order)
  const carried = input.declarations.carried ?? []

  const archiveEntries: readonly { readonly label: string; readonly archive: SetupArchive }[] =
    carried.length > 0
      ? carried.flatMap(entry => {
          const archive = input.archives.get(entry.setup)

          return archive === undefined ? [] : [{ label: entry.name, archive }]
        })
      : [...input.archives.entries()]
          .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([, archive]) => ({ label: input.kitName, archive }))

  const seenDigests = new Set<string>()

  for (const { label, archive } of archiveEntries) {
    const digestKey = `${label}\0${archive.setup.instructions ?? ''}\0${(archive.setup.skills ?? []).map(s => s.name).join(',')}`

    if (seenDigests.has(digestKey)) continue
    seenDigests.add(digestKey)

    if (archive.setup.instructions !== undefined) {
      const instructionsText = readUtf8File(archive, archive.setup.instructions)

      if (instructionsText !== undefined) {
        const parts = splitMarkdownSections(instructionsText)
        const title = `${label} › Instructions`

        for (const [index, part] of parts.entries()) {
          pushSection(`setup:${label}:instructions:${index}`, title, part)
        }
      }
    }

    const sortedSkills = [...(archive.setup.skills ?? [])].toSorted((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0
    )

    for (const skill of sortedSkills) {
      if (skill.source.kind !== 'local_path') continue

      const skillPath = skill.source.path
      const sourcePrefix = skillPath.endsWith('/') ? skillPath : `${skillPath}/`

      const mdPaths = Object.keys(archive.files)
        .filter(
          filePath =>
            (filePath === skillPath || filePath.startsWith(sourcePrefix)) && filePath.toLowerCase().endsWith('.md')
        )
        .toSorted(compareMarkdownPaths(skillPath))

      for (const mdPath of mdPaths) {
        const content = readUtf8File(archive, mdPath)

        if (content === undefined) continue

        const relPath = mdPath === skillPath ? (mdPath.split('/').at(-1) ?? mdPath) : mdPath.slice(sourcePrefix.length)

        const parts = splitMarkdownSections(content)

        const title =
          relPath === 'SKILL.md' ? `${label} › Skill: ${skill.name}` : `${label} › Skill: ${skill.name} › ${relPath}`

        for (const [index, part] of parts.entries()) {
          pushSection(`skill:${skill.name}:${relPath}:${index}`, title, part)
        }
      }
    }
  }

  return sections
}

const insertDocSectionsIn = (
  db: EmbeddingDb,
  rows: readonly PreparedDocSection[],
  now: Date
): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const sortedRows = rows.toSorted((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))

    for (let offset = 0; offset < sortedRows.length; offset += DOC_INSERT_CHUNK_SIZE) {
      const chunk = sortedRows.slice(offset, offset + DOC_INSERT_CHUNK_SIZE)

      yield* db
        .insert(docSections)
        .values(
          chunk.map(row => ({
            ...row,
            updatedAt: now
          }))
        )
        .onConflictDoUpdate({
          target: docSections.id,
          set: {
            ownerTeamId: sql`excluded.owner_team_id`,
            docKey: sql`excluded.doc_key`,
            parentType: sql`excluded.parent_type`,
            parentId: sql`excluded.parent_id`,
            kitId: sql`excluded.kit_id`,
            kitVersionId: sql`excluded.kit_version_id`,
            kitmanVersion: sql`excluded.kitman_version`,
            title: sql`excluded.title`,
            link: sql`excluded.link`,
            body: sql`excluded.body`,
            contentHash: sql`excluded.content_hash`,
            slicerVersion: sql`excluded.slicer_version`,
            updatedAt: sql`excluded.updated_at`
          }
        })
    }
  })

const readSetupArchivesIn = (
  db: EmbeddingDb,
  digests: readonly string[]
): Effect.Effect<ReadonlyMap<string, SetupArchive>, Error> =>
  Effect.gen(function* () {
    const uniqueDigests = [...new Set(digests)]

    if (uniqueDigests.length === 0) return new Map()

    const rows = yield* db
      .select({ digest: kitBundles.digest, bundle: kitBundles.bundle })
      .from(kitBundles)
      .where(inArray(kitBundles.digest, uniqueDigests))

    const archives = new Map<string, SetupArchive>()

    for (const row of rows) {
      const decoded = decodeSetupArchive(textDecoder.decode(row.bundle))

      if (Option.isSome(decoded)) {
        archives.set(row.digest, decoded.value)
      }
    }

    return archives
  })

export interface ReplaceKitDocSectionsInput {
  readonly kit: Pick<typeof kits.$inferSelect, 'id' | 'workspaceId' | 'teamId' | 'name' | 'layer'>
  readonly version: Pick<typeof kitVersions.$inferSelect, 'id' | 'setupDigests'>
  readonly declarations: KitDeclarations
  readonly slicerVersion?: string | undefined
  readonly now?: Date | undefined
}

export interface ReplaceKitDocSectionsResult {
  readonly inserted: number
  readonly deleted: number
}

/**
 * Replaces a non-personal Kit installation's `doc_sections` and embedding sources inside the caller's transaction:
 * - Personal-layer installs are ignored (no rows inserted, updated, deleted, or enqueued).
 * - Removes the previous version's `embedding_sources`, `context_embeddings`, and `doc_sections` in the same tx.
 * - Inserts the new version's `doc_sections` and enqueues them in `embedding_sources` in the same tx.
 */
export const replaceKitDocSectionsIn = (
  tx: EmbeddingDb,
  input: ReplaceKitDocSectionsInput
): Effect.Effect<ReplaceKitDocSectionsResult, Error> =>
  Effect.gen(function* () {
    if (input.kit.layer === 'personal') {
      return { inserted: 0, deleted: 0 }
    }

    const now = input.now ?? (yield* currentDate)

    // Maintain lock order: teams (FOR SHARE) -> work_units -> embedding_sources -> context_embeddings.
    if (input.kit.teamId !== null) {
      yield* lockTeamsForShareIn(tx, input.kit.workspaceId, [input.kit.teamId])
    }

    // Cancel any leased embedding work units and remove previous version's sources and vectors before deleting doc_sections.
    yield* deleteAndCancelSourcesIn(
      tx,
      and(
        eq(embeddingSources.workspaceId, input.kit.workspaceId),
        eq(embeddingSources.parentType, DOC_PARENT_TYPE_KIT),
        eq(embeddingSources.parentId, input.kit.id)
      ),
      and(
        eq(contextEmbeddings.workspaceId, input.kit.workspaceId),
        eq(contextEmbeddings.parentType, DOC_PARENT_TYPE_KIT),
        eq(contextEmbeddings.parentId, input.kit.id)
      ),
      now
    )

    const deletedRows = yield* tx
      .delete(docSections)
      .where(and(eq(docSections.workspaceId, input.kit.workspaceId), eq(docSections.kitId, input.kit.id)))
      .returning({ id: docSections.id })

    const carriedDigests = Option.match(decodeCarried(input.declarations.carried ?? []), {
      onNone: (): readonly string[] => [],
      onSome: items => items.map(item => item.setup)
    })

    const archives = yield* readSetupArchivesIn(tx, [...input.version.setupDigests, ...carriedDigests])

    const sections = extractKitDocSections({
      workspaceId: input.kit.workspaceId,
      ownerTeamId: input.kit.teamId,
      kitId: input.kit.id,
      kitName: input.kit.name,
      kitVersionId: input.version.id,
      declarations: input.declarations,
      archives,
      slicerVersion: input.slicerVersion
    })

    if (sections.length === 0) {
      return { inserted: 0, deleted: deletedRows.length }
    }

    yield* insertDocSectionsIn(tx, sections, now)

    const enqueueInputs: EnqueueEmbeddingSourceInput[] = sections.map(section => ({
      workspaceId: section.workspaceId,
      sourceType: DOC_SOURCE_TYPE,
      sourceId: section.id,
      parentType: section.parentType,
      parentId: section.parentId,
      ownerTeamId: section.ownerTeamId,
      now
    }))

    yield* enqueueEmbeddingSourcesIn(tx, enqueueInputs)

    return { inserted: sections.length, deleted: deletedRows.length }
  })

export interface SyncWorkspaceGuideDocsInput {
  readonly workspaceId: string
  readonly guides: readonly GuideDocInput[]
  readonly kitmanVersion?: string | undefined
  readonly slicerVersion?: string | undefined
  readonly now?: Date | undefined
}

export interface SyncWorkspaceGuideDocsResult {
  readonly changed: boolean
  readonly versionChanged: boolean
  readonly enqueued: number
  readonly deleted: number
}

/**
 * Syncs Kitman guides for a single Workspace (`workspace_id` NOT NULL, `owner_team_id` NULL):
 * - When the running `kitmanVersion` changes, updates all guide rows and re-enqueues every guide
 *   (unchanged ones are skipped at claim time via matching `content_hash`).
 * - Removed guides are deleted along with their `embedding_sources` and `context_embeddings`.
 * - When every guide already matches `kitmanVersion`, `doc_key`, and `content_hash`, does nothing.
 */
export const syncWorkspaceGuideDocsIn = (
  tx: EmbeddingDb,
  input: SyncWorkspaceGuideDocsInput
): Effect.Effect<SyncWorkspaceGuideDocsResult, Error> =>
  Effect.gen(function* () {
    const version = (input.kitmanVersion ?? '').trim() || DEFAULT_KITMAN_VERSION
    const slicerVersion = input.slicerVersion ?? DOC_SLICER_VERSION
    const now = input.now ?? (yield* currentDate)

    const expected: PreparedDocSection[] = []
    const seenPaths = new Set<string>()

    for (const guide of input.guides) {
      const path = guide.path.trim()

      if (path.length === 0 || seenPaths.has(path)) continue

      const title = normalizeText(guide.title)
      const body = normalizeText(guide.text)

      if (title.length === 0 && body.length === 0) continue

      seenPaths.add(path)
      const id = guideDocSectionId(input.workspaceId, path)

      expected.push({
        id,
        workspaceId: input.workspaceId,
        ownerTeamId: null,
        sourceKind: 'guide',
        docKey: path,
        parentType: DOC_PARENT_TYPE_GUIDE,
        parentId: id,
        kitId: null,
        kitVersionId: null,
        kitmanVersion: version,
        title: title || path,
        link: guideDocLink(guide),
        body,
        contentHash: computeDocSectionContentHash(slicerVersion, title || path, body),
        slicerVersion
      })
    }

    const existingRows = yield* tx
      .select({
        id: docSections.id,
        docKey: docSections.docKey,
        kitmanVersion: docSections.kitmanVersion,
        contentHash: docSections.contentHash,
        slicerVersion: docSections.slicerVersion
      })
      .from(docSections)
      .where(and(eq(docSections.workspaceId, input.workspaceId), eq(docSections.sourceKind, 'guide')))

    const existingByKey = new Map(existingRows.map(row => [row.docKey, row]))
    const expectedKeys = new Set(expected.map(row => row.docKey))

    const versionChanged = existingRows.some(row => row.kitmanVersion !== version)

    const removedIds = existingRows.filter(row => !expectedKeys.has(row.docKey)).map(row => row.id)

    const toUpsert: PreparedDocSection[] = []
    const toEnqueue: PreparedDocSection[] = []

    for (const row of expected) {
      const existing = existingByKey.get(row.docKey)

      if (
        existing === undefined ||
        existing.kitmanVersion !== version ||
        existing.contentHash !== row.contentHash ||
        existing.slicerVersion !== row.slicerVersion
      ) {
        toUpsert.push(row)
      }

      if (
        versionChanged ||
        existing === undefined ||
        existing.kitmanVersion !== version ||
        existing.contentHash !== row.contentHash ||
        existing.slicerVersion !== row.slicerVersion
      ) {
        toEnqueue.push(row)
      }
    }

    if (removedIds.length === 0 && toUpsert.length === 0 && toEnqueue.length === 0) {
      return { changed: false, versionChanged: false, enqueued: 0, deleted: 0 }
    }

    if (removedIds.length > 0) {
      yield* deleteAndCancelSourcesIn(
        tx,
        and(
          eq(embeddingSources.workspaceId, input.workspaceId),
          eq(embeddingSources.sourceType, DOC_SOURCE_TYPE),
          inArray(embeddingSources.sourceId, removedIds)
        ),
        and(
          eq(contextEmbeddings.workspaceId, input.workspaceId),
          eq(contextEmbeddings.sourceType, DOC_SOURCE_TYPE),
          inArray(contextEmbeddings.sourceId, removedIds)
        ),
        now
      )

      yield* tx
        .delete(docSections)
        .where(and(eq(docSections.workspaceId, input.workspaceId), inArray(docSections.id, removedIds)))
    }

    if (toUpsert.length > 0) {
      yield* insertDocSectionsIn(tx, toUpsert, now)
    }

    if (toEnqueue.length > 0) {
      yield* enqueueEmbeddingSourcesIn(
        tx,
        toEnqueue.map(section => ({
          workspaceId: section.workspaceId,
          sourceType: DOC_SOURCE_TYPE,
          sourceId: section.id,
          parentType: section.parentType,
          parentId: section.parentId,
          ownerTeamId: null,
          now
        }))
      )
    }

    return {
      changed: true,
      versionChanged,
      enqueued: toEnqueue.length,
      deleted: removedIds.length
    }
  })

/**
 * Ensures any non-personal Kit installations in `workspaceId` whose current version has no `doc_sections` yet
 * (for example, Kits installed before `doc_sections` existed) are materialized and enqueued.
 */
const syncMissingKitDocsForWorkspaceIn = (
  tx: Transaction,
  workspaceId: string,
  slicerVersion: string,
  now?: Date
): Effect.Effect<number, Error> =>
  Effect.gen(function* () {
    const missing = yield* tx
      .select({
        kitId: kits.id,
        workspaceId: kits.workspaceId,
        teamId: kits.teamId,
        name: kits.name,
        layer: kits.layer,
        versionId: kitVersions.id,
        setupDigests: kitVersions.setupDigests,
        declarationsJson: kitVersions.declarationsJson
      })
      .from(kits)
      .innerJoin(kitVersions, and(eq(kitVersions.kitId, kits.id), sql`${kitVersions.status} = 'current'`))
      .leftJoin(
        docSections,
        and(eq(docSections.workspaceId, workspaceId), eq(docSections.kitVersionId, kitVersions.id))
      )
      .where(and(eq(kits.workspaceId, workspaceId), ne(kits.layer, 'personal'), isNull(docSections.id)))

    let synced = 0

    for (const row of missing) {
      const declarations = decodeKitDeclarations(row.declarationsJson)

      if (Option.isNone(declarations)) continue

      const result = yield* replaceKitDocSectionsIn(tx, {
        kit: {
          id: row.kitId,
          workspaceId: row.workspaceId,
          teamId: row.teamId,
          name: row.name,
          layer: row.layer
        },
        version: {
          id: row.versionId,
          setupDigests: row.setupDigests
        },
        declarations: declarations.value,
        slicerVersion,
        now
      })

      synced += result.inserted
    }

    return synced
  })

/**
 * Syncs Kitman guides for every Workspace with a non-retired Embedder (or the specified `workspaceId`).
 * Re-enqueues guides when the running `kitmanVersion` changes; unchanged guides are skipped by content hash at claim.
 */
export const syncGuideDocsForEmbedderWorkspaces = (
  db: KitmanDbValue,
  input: {
    readonly guides: readonly GuideDocInput[]
    readonly kitmanVersion?: string | undefined
    readonly workspaceId?: string | undefined
    readonly slicerVersion?: string | undefined
    readonly now?: Date | undefined
  }
): Effect.Effect<{ readonly workspacesChecked: number; readonly enqueued: number; readonly deleted: number }, Error> =>
  Effect.gen(function* () {
    const workspaceRows = yield* db
      .selectDistinct({ workspaceId: embedders.workspaceId })
      .from(embedders)
      .where(
        input.workspaceId === undefined
          ? ne(embedders.state, 'retired')
          : and(ne(embedders.state, 'retired'), eq(embedders.workspaceId, input.workspaceId))
      )
      .orderBy(asc(embedders.workspaceId))

    let enqueued = 0
    let deleted = 0

    for (const { workspaceId } of workspaceRows) {
      const result = yield* db.transaction(tx =>
        syncWorkspaceGuideDocsIn(tx, {
          workspaceId,
          guides: input.guides,
          kitmanVersion: input.kitmanVersion,
          slicerVersion: input.slicerVersion,
          now: input.now
        })
      )

      enqueued += result.enqueued
      deleted += result.deleted
    }

    return {
      workspacesChecked: workspaceRows.length,
      enqueued,
      deleted
    }
  })

export interface DocEmbeddingSourceOptions {
  readonly guides?: readonly GuideDocInput[] | undefined
  readonly kitmanVersion?: string | undefined
  readonly slicerVersion?: string | undefined
  readonly pageSize?: number | undefined
}

/**
 * Creates the `doc` embedding source registry handler.
 * - Reads per-Workspace `doc_sections` rows as a single `section` slice with `contentHash`.
 * - Guides have `owner_team_id = null` and `parent = ('doc', row.id)`.
 * - Kit docs have `owner_team_id = kit.team_id` (`null` for workspace layer) and `parent = ('kit', kit.id)`.
 * - Personal-layer Kits never have `doc_sections` rows.
 * - Enumerator ensures guides and any unindexed non-personal Kit docs exist for the Workspace, then pages `doc_sections`.
 */
export const makeDocEmbeddingSource = (options?: DocEmbeddingSourceOptions): EmbeddingSourceKindHandler => {
  const slicerVersion = options?.slicerVersion ?? DOC_SLICER_VERSION
  const pageSize = options?.pageSize ?? DOC_ENUMERATE_PAGE_SIZE

  return {
    kind: DOC_SOURCE_TYPE,
    read: (tx, sourceId) =>
      Effect.gen(function* () {
        const [row] = yield* tx
          .select({
            id: docSections.id,
            ownerTeamId: docSections.ownerTeamId,
            parentType: docSections.parentType,
            parentId: docSections.parentId,
            title: docSections.title,
            body: docSections.body,
            contentHash: docSections.contentHash,
            slicerVersion: docSections.slicerVersion
          })
          .from(docSections)
          .where(eq(docSections.id, sourceId))
          .limit(1)

        if (row === undefined) return { status: 'missing' as const }

        const text = buildDocSliceText(row.title, row.body)

        if (text.length === 0) {
          return {
            status: 'found' as const,
            effectiveTeamId: row.ownerTeamId,
            eligible: false,
            parent: { parentType: row.parentType, parentId: row.parentId },
            slices: []
          }
        }

        const slices: readonly EmbeddingSliceText[] = [
          {
            sliceKind: 'section',
            sliceId: 'section',
            contentHash: row.contentHash,
            text
          }
        ]

        return {
          status: 'found' as const,
          effectiveTeamId: row.ownerTeamId,
          eligible: true,
          parent: { parentType: row.parentType, parentId: row.parentId },
          slicerVersion: row.slicerVersion,
          contentHash: row.contentHash,
          slices
        }
      }),
    enumerate: (tx, workspaceId, after) =>
      Effect.gen(function* () {
        if (after === undefined) {
          if (options?.guides !== undefined) {
            yield* syncWorkspaceGuideDocsIn(tx, {
              workspaceId,
              guides: options.guides,
              kitmanVersion: options.kitmanVersion,
              slicerVersion
            })
          }

          yield* syncMissingKitDocsForWorkspaceIn(tx, workspaceId, slicerVersion)
        }

        const rows = yield* tx
          .select({ id: docSections.id })
          .from(docSections)
          .where(
            after === undefined
              ? eq(docSections.workspaceId, workspaceId)
              : and(eq(docSections.workspaceId, workspaceId), gt(docSections.id, after))
          )
          .orderBy(asc(docSections.id))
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

export const docEmbeddingSource: EmbeddingSourceKindHandler = makeDocEmbeddingSource()
