import { sql } from 'drizzle-orm'
import { check, customType, index, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core'
import { organizations, teams } from './better-auth'
import { kits, kitVersions } from './kit'

const tsvector = customType<{ data: string }>({ dataType: () => 'tsvector' })

export type DocSourceKind = 'guide' | 'kit'

/**
 * Per-Workspace searchable doc sections for Kitman guides and non-personal Kit installations.
 * Never shared across Workspaces: `workspace_id` is always non-null.
 */
export const docSections = pgTable(
  'doc_sections',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    /** `null` for guides and Workspace-layer Kits; Team id for Team-layer Kits. */
    ownerTeamId: text('owner_team_id').references(() => teams.id, { onDelete: 'cascade' }),
    sourceKind: text('source_kind').$type<DocSourceKind>().notNull(),
    /** Stable logical key within `(workspace_id, source_kind)`. */
    docKey: text('doc_key').notNull(),
    /** `'kit'` for Kit docs; `'doc'` for guides (matches `embedding_sources.parent_type`). */
    parentType: text('parent_type').notNull(),
    /** `kits.id` for Kit docs; `doc_sections.id` for guides. */
    parentId: text('parent_id').notNull(),
    /** Set for Kit docs; cascades on Kit uninstall. */
    kitId: text('kit_id').references(() => kits.id, { onDelete: 'cascade' }),
    /** Set for Kit docs; references the installed/deployed version. */
    kitVersionId: text('kit_version_id').references(() => kitVersions.id, { onDelete: 'cascade' }),
    /** Running Kitman version string that last synced this guide section. */
    kitmanVersion: text('kitman_version'),
    title: text('title').notNull(),
    link: text('link').notNull(),
    body: text('body').notNull(),
    contentHash: text('content_hash').notNull(),
    slicerVersion: text('slicer_version').notNull(),
    search: tsvector('search')
      .notNull()
      .generatedAlwaysAs(
        (): ReturnType<typeof sql> =>
          sql`setweight(to_tsvector('english', ${docSections.title}), 'A') || to_tsvector('english', ${docSections.body})`
      ),
    updatedAt: timestamp('updated_at').defaultNow().notNull()
  },
  table => [
    uniqueIndex('doc_sections_workspace_source_key_uidx').on(table.workspaceId, table.sourceKind, table.docKey),
    index('doc_sections_workspace_owner_idx').on(table.workspaceId, table.ownerTeamId),
    index('doc_sections_kit_idx').on(table.kitId),
    index('doc_sections_kit_version_idx').on(table.kitVersionId),
    index('doc_sections_parent_idx').on(table.parentType, table.parentId),
    index('doc_sections_search_idx').using('gin', table.search),
    check('doc_sections_source_kind_check', sql`${table.sourceKind} IN ('guide', 'kit')`),
    check(
      'doc_sections_source_owner_check',
      sql`(${table.sourceKind} = 'guide' AND ${table.ownerTeamId} IS NULL AND ${table.kitId} IS NULL AND ${table.kitVersionId} IS NULL) OR (${table.sourceKind} = 'kit' AND ${table.kitId} IS NOT NULL AND ${table.kitVersionId} IS NOT NULL)`
    )
  ]
)
