import type { RepoTokenPurpose } from '@kitman/core'
import { index, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core'
import { organizations } from './better-auth'
import { integrations, repoBindings } from './kitman'

/** A GitLab token a person entered for one repository and purpose, sealed as a Secret's value is. */
export const repoTokens = pgTable(
  'repo_tokens',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    connectionId: text('connection_id')
      .notNull()
      .references(() => integrations.id, { onDelete: 'cascade' }),
    repoBindingId: text('repo_binding_id')
      .notNull()
      .references(() => repoBindings.id, { onDelete: 'cascade' }),
    purpose: text('purpose').$type<RepoTokenPurpose>().notNull(),
    ciphertext: text('ciphertext').notNull(),
    wrappedKey: text('wrapped_key').notNull(),
    keyId: text('key_id').notNull(),
    enteredByUserId: text('entered_by_user_id').notNull(),
    enteredAt: timestamp('entered_at').notNull(),
    /** Null for a token that has no end. */
    endsAt: timestamp('ends_at')
  },
  table => [
    uniqueIndex('repo_tokens_repository_purpose_uidx').on(table.repoBindingId, table.purpose),
    index('repo_tokens_workspace_idx').on(table.workspaceId),
    index('repo_tokens_connection_idx').on(table.connectionId)
  ]
)
