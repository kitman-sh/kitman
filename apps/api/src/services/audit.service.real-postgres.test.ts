import { describe, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { auditEvents, organizations, teamMembers, teams, users } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Redacted from 'effect/Redacted'
import { Db, DbLive } from '../infra/db'
import { listAuditEvents } from './audit.service'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const workspaceId = `audit-pages-${createId()}`

const database = DbLive.pipe(
  Layer.provideMerge(kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') }))
)

contract('Audit event pages against Postgres', () => {
  it.effect('pages through events recorded at one instant to the microsecond', () =>
    Effect.gen(function* () {
      const db = yield* Db

      yield* db
        .insert(organizations)
        .values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: sql`now()` })
      yield* db.insert(auditEvents).values(
        ['a', 'b', 'c'].map(suffix => ({
          id: `${workspaceId}-${suffix}`,
          workspaceId,
          actorType: 'system' as const,
          actorId: 'test',
          action: 'task_updated' as const,
          entityType: 'task',
          entityId: 'task-1',
          metadataJson: {},
          createdAt: sql`'2026-06-25 10:00:00.123456'::timestamp`
        }))
      )

      const seen: string[] = []
      let cursor: string | undefined

      do {
        const page = yield* listAuditEvents(db, {
          workspaceId,
          limit: 1,
          ...(cursor === undefined ? undefined : { cursor })
        })

        seen.push(...page.items.map(item => item.id))
        cursor = page.pageInfo?.nextCursor
      } while (cursor !== undefined)

      expect(seen).toEqual([`${workspaceId}-c`, `${workspaceId}-b`, `${workspaceId}-a`])
    }).pipe(Effect.provide(database))
  )

  it.effect('hides private Team team_embedder audit events from non-members while showing them to members', () =>
    Effect.gen(function* () {
      const db = yield* Db
      const ws = `audit-te-${createId()}`
      const member = `${ws}-member`
      const admin = `${ws}-admin`
      const privateTeam = `${ws}-private`
      const openTeam = `${ws}-open`

      yield* db.insert(organizations).values({ id: ws, name: ws, slug: ws, createdAt: sql`now()` })
      yield* db.insert(users).values([
        { id: member, name: 'Member', email: `${member}@test.local`, emailVerified: true, createdAt: sql`now()` },
        { id: admin, name: 'Admin', email: `${admin}@test.local`, emailVerified: true, createdAt: sql`now()` }
      ])
      yield* db.insert(teams).values([
        {
          id: privateTeam,
          name: 'Private',
          organizationId: ws,
          visibility: 'private',
          createdAt: sql`now()`,
          updatedAt: sql`now()`
        },
        {
          id: openTeam,
          name: 'Open',
          organizationId: ws,
          visibility: 'workspace',
          createdAt: sql`now()`,
          updatedAt: sql`now()`
        }
      ])
      yield* db
        .insert(teamMembers)
        .values({ id: `${ws}-tm`, teamId: privateTeam, userId: member, createdAt: sql`now()` })
      yield* db.insert(auditEvents).values([
        {
          id: `${ws}-ev-out`,
          workspaceId: ws,
          actorType: 'human',
          actorId: member,
          action: 'team_embedder_opted_out',
          entityType: 'team_embedder',
          entityId: privateTeam,
          metadataJson: { canceledUnits: 1 },
          createdAt: sql`now()`
        },
        {
          id: `${ws}-ev-in`,
          workspaceId: ws,
          actorType: 'human',
          actorId: member,
          action: 'team_embedder_opted_in',
          entityType: 'team_embedder',
          entityId: privateTeam,
          metadataJson: { enqueuedSources: 2 },
          createdAt: sql`now()`
        },
        {
          id: `${ws}-ev-open`,
          workspaceId: ws,
          actorType: 'human',
          actorId: admin,
          action: 'team_embedder_opted_in',
          entityType: 'team_embedder',
          entityId: openTeam,
          metadataJson: { enqueuedSources: 0 },
          createdAt: sql`now()`
        }
      ])

      const asAdmin = yield* listAuditEvents(db, {
        workspaceId: ws,
        entityType: 'team_embedder',
        reader: { person: admin }
      })

      expect(asAdmin.items.map(item => item.entityId)).toEqual([openTeam])

      const asMember = yield* listAuditEvents(db, {
        workspaceId: ws,
        entityType: 'team_embedder',
        reader: { person: member }
      })

      expect(new Set(asMember.items.map(item => item.id))).toEqual(
        new Set([`${ws}-ev-out`, `${ws}-ev-in`, `${ws}-ev-open`])
      )
    }).pipe(Effect.provide(database))
  )
})
