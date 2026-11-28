import { getTableName, is } from 'drizzle-orm'
import { IndexedColumn, getTableConfig } from 'drizzle-orm/pg-core'
import { describe, expect, test } from 'vitest'
import {
  jwkss,
  members,
  organizations,
  oauthAccessTokens,
  oauthClients,
  oauthConsents,
  oauthRefreshTokens,
  teamMembers,
  teams,
  users
} from './better-auth'

describe('Better Auth OAuth Provider schema', () => {
  test('uses the plural users table generated from the Better Auth configuration', () => {
    expect(getTableName(users)).toBe('users')
  })

  test('exports the OAuth Provider plugin tables', () => {
    expect(getTableName(oauthClients)).toBe('oauth_clients')
    expect(getTableName(oauthAccessTokens)).toBe('oauth_access_tokens')
    expect(getTableName(oauthRefreshTokens)).toBe('oauth_refresh_tokens')
    expect(getTableName(oauthConsents)).toBe('oauth_consents')
    expect(getTableName(jwkss)).toBe('jwkss')
  })

  test('relies on the Better Auth generated organization slug constraint', () => {
    const duplicateSlugIndex = getTableConfig(organizations).indexes.find(
      index => index.config.name === 'organizations_slug_uidx'
    )

    expect(duplicateSlugIndex).toBeUndefined()
  })
})

describe('scope selector directory indexes', () => {
  test('supports membership-first workspace and team-team keyset reads', () => {
    const memberIndex = getTableConfig(members).indexes.find(
      index => index.config.name === 'members_userId_organizationId_idx'
    )

    const teamIndex = getTableConfig(teamMembers).indexes.find(
      index => index.config.name === 'teamMembers_userId_teamId_idx'
    )

    expect(memberIndex?.config.columns.map(column => (is(column, IndexedColumn) ? column.name : undefined))).toEqual([
      'user_id',
      'organization_id'
    ])
    expect(teamIndex?.config.columns.map(column => (is(column, IndexedColumn) ? column.name : undefined))).toEqual([
      'user_id',
      'team_id'
    ])

    const teamWorkspaceIdentity = getTableConfig(teams).indexes.find(
      index => index.config.name === 'teams_id_organizationId_uidx'
    )

    expect(teamWorkspaceIdentity?.config.unique).toBe(true)
    expect(
      teamWorkspaceIdentity?.config.columns.map(column => (is(column, IndexedColumn) ? column.name : undefined))
    ).toEqual(['id', 'organization_id'])
  })
})
