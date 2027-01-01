import type { ActorType } from '@kitman/core'
import type { ReleaseChannel } from '@kitman/core/release-channel'
import type { JsonValue } from '@kitman/core/runtime-type'
import { sql } from 'drizzle-orm'
import {
  boolean,
  bytea,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex
} from 'drizzle-orm/pg-core'
import { organizations, teams, users } from './better-auth'
import { repoBindings } from './kitman'

/** A Kit deployed to a Workspace or one of its Teams, or installed from npm on either Owner, or for one person, whose install only sync reads. */
export const kits = pgTable(
  'kits',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    /** The person a `personal` install is for. */
    userId: text('user_id').references(() => users.id, { onDelete: 'cascade' }),
    /** From the Kit's `package.json`. */
    name: text('name').notNull(),
    layer: text('layer').$type<'team' | 'workspace' | 'personal'>().notNull(),
    /** `npm`: installed from the registry rather than deployed. */
    source: text('source').$type<'deploy' | 'npm'>().notNull().default('deploy'),
    /** The npm version an install keeps; it follows `latest` without one. */
    pinnedVersion: text('pinned_version'),
    lastCheckedAt: timestamp('last_checked_at'),
    /** Unused since the worker follows npm on its own; kept until a migration drops it. */
    checkQueuedAt: timestamp('check_queued_at'),
    /** Why the install's last check left it where it is. */
    problem: text('problem'),
    /** Who an install carried over from the old Kit model acts for until its first version records it; null is nobody. */
    carriedForUserId: text('carried_for_user_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at').defaultNow().notNull()
  },
  table => [
    uniqueIndex('kits_workspace_name_uidx')
      .on(table.workspaceId, table.name)
      .where(sql`${table.layer} = 'workspace'`),
    uniqueIndex('kits_team_name_uidx')
      .on(table.teamId, table.name)
      .where(sql`${table.teamId} IS NOT NULL`),
    uniqueIndex('kits_personal_name_uidx')
      .on(table.workspaceId, table.userId, table.name)
      .where(sql`${table.layer} = 'personal'`),
    // A Workspace's Kits of every layer, as deploys read them, and its cascade on delete.
    index('kits_workspace_idx').on(table.workspaceId),
    index('kits_check_queued_idx')
      .on(table.checkQueuedAt)
      .where(sql`${table.checkQueuedAt} IS NOT NULL`),
    check(
      'kits_layer_check',
      sql`(${table.layer} = 'team') = (${table.teamId} IS NOT NULL) AND (${table.layer} = 'personal') = (${table.userId} IS NOT NULL) AND (${table.layer} <> 'personal' OR ${table.source} = 'npm') AND ${table.layer} IN ('team', 'workspace', 'personal') AND ${table.source} IN ('deploy', 'npm')`
    )
  ]
)

/** A built Kit's bundle, by its SHA-256 digest. */
export const kitBundles = pgTable(
  'kit_bundles',
  {
    digest: text('digest').primaryKey(),
    bundle: bytea('bundle').notNull(),
    uploadedAt: timestamp('uploaded_at').defaultNow().notNull(),
    /** When a version last stopped, or started, referencing it; data lifecycle deletes it a week after. */
    referencedAt: timestamp('referenced_at').defaultNow().notNull()
  },
  table => [
    index('kit_bundles_referenced_at_idx').on(table.referencedAt),
    check('kit_bundles_digest_check', sql`${table.digest} ~ '^[a-f0-9]{64}$'`)
  ]
)

/** A Kit's deployed version, or a dev version in no layer that only its author runs, in one Workspace. */
export const kitVersions = pgTable(
  'kit_versions',
  {
    id: text('id').primaryKey(),
    kitId: text('kit_id').references(() => kits.id, { onDelete: 'cascade' }),
    workspaceId: text('workspace_id').references(() => organizations.id, { onDelete: 'cascade' }),
    number: integer('number').notNull(),
    bundleDigest: text('bundle_digest')
      .notNull()
      .references(() => kitBundles.digest),
    declarationsJson: jsonb('declarations_json').$type<JsonValue>().notNull(),
    /** The setup archives of the Kits it carries, stored beside bundles. */
    setupDigests: text('setup_digests')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    protocolVersion: integer('protocol_version').notNull(),
    repository: text('repository'),
    commit: text('commit'),
    clean: boolean('clean').notNull(),
    /** An installed version's npm source. */
    npmName: text('npm_name'),
    npmVersion: text('npm_version'),
    npmIntegrity: text('npm_integrity'),
    /** The release channel that picked this version; null when no channel did. */
    npmChannel: text('npm_channel').$type<ReleaseChannel>(),
    deployedByActorType: text('deployed_by_actor_type').$type<ActorType>().notNull(),
    deployedByActorId: text('deployed_by_actor_id').notNull(),
    /** The person behind the deploying actor; this version's automatic starts act for them. A release has none. */
    deployedForUserId: text('deployed_for_user_id'),
    /** The Deploy Binding a pipeline deployed through; kept after the binding is deleted. */
    deployBindingId: text('deploy_binding_id'),
    deployedAt: timestamp('deployed_at').notNull(),
    /** `removed`: its Kit is gone, but Runs still pin it. */
    status: text('status').$type<'current' | 'superseded' | 'dev' | 'removed'>().notNull()
  },
  table => [
    uniqueIndex('kit_versions_number_uidx').on(table.kitId, table.number),
    uniqueIndex('kit_versions_current_uidx')
      .on(table.kitId)
      .where(sql`${table.status} = 'current'`),
    index('kit_versions_bundle_idx').on(table.bundleDigest),
    check(
      'kit_versions_status_check',
      sql`${table.status} IN ('current', 'superseded', 'dev', 'removed') AND (${table.status} IN ('dev', 'removed')) = (${table.kitId} IS NULL) AND (${table.status} IN ('dev', 'removed')) = (${table.workspaceId} IS NOT NULL) AND (${table.status} <> 'dev' OR ${table.deployedForUserId} IS NOT NULL)`
    )
  ]
)

/** A Kit's npm version as Kitman holds it, from npm or a release's own build; installs read it before npm. */
export const npmKitVersions = pgTable(
  'npm_kit_versions',
  {
    name: text('name').notNull(),
    version: text('version').notNull(),
    /** npm's tarball integrity; a release's own build has none. */
    integrity: text('integrity'),
    bundleDigest: text('bundle_digest')
      .notNull()
      .references(() => kitBundles.digest),
    declarationsJson: jsonb('declarations_json').$type<JsonValue>().notNull(),
    setupDigests: text('setup_digests').array().notNull(),
    protocolVersion: integer('protocol_version').notNull(),
    storedAt: timestamp('stored_at').notNull()
  },
  table => [primaryKey({ columns: [table.name, table.version] })]
)

/** The official Kits this release holds as their npm versions, which installing reads instead of npm. */
export const shippedKits = pgTable(
  'shipped_kits',
  {
    name: text('name').primaryKey(),
    version: text('version').notNull()
  },
  table => [
    foreignKey({ columns: [table.name, table.version], foreignColumns: [npmKitVersions.name, npmKitVersions.version] })
  ]
)

/**
 * The Loop and Agent ids a Kit's current version declares: an id belongs to one deployed and one installed Kit
 * per layer, the deployed one winning, except that Kits carrying the Kit that declares it share it. The deploy plan
 * enforces this under a lock on the Owner's claims, which no unique index can express.
 */
export const kitResources = pgTable(
  'kit_resources',
  {
    kitId: text('kit_id')
      .notNull()
      .references(() => kits.id, { onDelete: 'cascade' }),
    workspaceId: text('workspace_id').notNull(),
    teamId: text('team_id'),
    installed: boolean('installed').notNull().default(false),
    kind: text('kind').$type<'loop' | 'agent'>().notNull(),
    resourceId: text('resource_id').notNull(),
    /** The carried Kit that declares it, empty when none is named. */
    kit: text('kit').notNull().default('')
  },
  table => [
    index('kit_resources_workspace_idx')
      .on(table.workspaceId, table.installed, table.kind, table.resourceId)
      .where(sql`${table.teamId} IS NULL`),
    index('kit_resources_team_idx')
      .on(table.teamId, table.installed, table.kind, table.resourceId)
      .where(sql`${table.teamId} IS NOT NULL`),
    index('kit_resources_kit_idx').on(table.kitId),
    check('kit_resources_kind_check', sql`${table.kind} IN ('loop', 'agent')`)
  ]
)

/** A record a Kit owns, by kind and declared key; drift and removal are read against `deployedJson`. */
export const kitRecords = pgTable(
  'kit_records',
  {
    kitId: text('kit_id')
      .notNull()
      .references(() => kits.id, { onDelete: 'cascade' }),
    kind: text('kind').$type<'schedule'>().notNull(),
    key: text('key').notNull(),
    /** The live record's id, such as a Schedule's. */
    recordId: text('record_id').notNull(),
    deployedJson: jsonb('deployed_json').$type<JsonValue>().notNull()
  },
  table => [
    primaryKey({ columns: [table.kitId, table.kind, table.key] }),
    uniqueIndex('kit_records_record_uidx').on(table.kind, table.recordId),
    check('kit_records_kind_check', sql`${table.kind} = 'schedule'`)
  ]
)

/** A Workspace owner's or admin's trust in one repository branch to deploy one Kit to one layer from CI. */
export const deployBindings = pgTable(
  'deploy_bindings',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    repoBindingId: text('repo_binding_id')
      .notNull()
      .references(() => repoBindings.id, { onDelete: 'cascade' }),
    branch: text('branch').notNull(),
    kitName: text('kit_name').notNull(),
    layer: text('layer').$type<'team' | 'workspace'>().notNull(),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    createdByUserId: text('created_by_user_id').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull()
  },
  table => [
    index('deploy_bindings_workspace_kit_idx').on(table.workspaceId, table.kitName),
    unique('deploy_bindings_binding_unique')
      .on(table.repoBindingId, table.branch, table.kitName, table.layer, table.teamId)
      .nullsNotDistinct(),
    check(
      'deploy_bindings_layer_check',
      sql`(${table.layer} = 'team') = (${table.teamId} IS NOT NULL) AND ${table.layer} IN ('team', 'workspace')`
    )
  ]
)

/** A configuration merge request the Marketplace opened to add a Loop or Kit to a layer; one open per item and layer. */
export const marketplaceAdditions = pgTable(
  'marketplace_additions',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    /** The Team layer it adds to; the Workspace's without one. */
    teamId: text('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    itemId: text('item_id').notNull(),
    /** The configuration's repository. */
    repoBindingId: text('repo_binding_id')
      .notNull()
      .references(() => repoBindings.id, { onDelete: 'cascade' }),
    /** Absent only while Kitman is opening it. */
    changeRequestNumber: text('change_request_number'),
    changeRequestUrl: text('change_request_url'),
    status: text('status').$type<'open' | 'added' | 'closed'>().notNull(),
    addedByActorType: text('added_by_actor_type').$type<ActorType>().notNull(),
    addedByActorId: text('added_by_actor_id').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull()
  },
  table => [
    uniqueIndex('marketplace_additions_workspace_open_uidx')
      .on(table.workspaceId, table.itemId)
      .where(sql`${table.status} = 'open' AND ${table.teamId} IS NULL`),
    uniqueIndex('marketplace_additions_team_open_uidx')
      .on(table.teamId, table.itemId)
      .where(sql`${table.status} = 'open' AND ${table.teamId} IS NOT NULL`),
    index('marketplace_additions_workspace_idx').on(table.workspaceId),
    index('marketplace_additions_team_idx')
      .on(table.teamId)
      .where(sql`${table.teamId} IS NOT NULL`),
    check('marketplace_additions_status_check', sql`${table.status} IN ('open', 'added', 'closed')`)
  ]
)
