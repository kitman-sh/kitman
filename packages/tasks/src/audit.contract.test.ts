import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import { createId } from '@kitman/core'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Redacted from 'effect/Redacted'
import {
  MissionCommands,
  LabelCommands,
  SavedViewCommands,
  TaskCommands,
  TaskTypeCommands,
  TeamCommands,
  TriageRules
} from './application'
import { UserId, type Actor } from './domain'
import { TasksLive } from './infrastructure'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `audit-${createId()}`

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

const auditOf = (workspaceId: string) =>
  Effect.flatMap(
    PgClient.PgClient,
    sql => sql<{ readonly action: string; readonly entityType: string; readonly actorId: string }>`
      SELECT action, entity_type AS "entityType", actor_id AS "actorId" FROM audit_events
      WHERE workspace_id = ${workspaceId} ORDER BY created_at, action`
  )

contract('The Workspace audit log on Postgres', () => {
  layer(Layer.provideMerge(TasksLive, client), { timeout: 60_000 })(it => {
    it.effect('records each Task and Team management change in its command, and nothing for a refused one', () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const workspaceId = `${id}-ws`
        const ada = UserId.make(`${workspaceId}-ada`)

        yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES (${workspaceId}, 'Audit', ${workspaceId}, now())`
        yield* sql`INSERT INTO users (id, name, email, email_verified, created_at, updated_at)
          VALUES (${ada}, 'Ada', ${`${ada}@example.com`}, true, now(), now())`
        yield* sql`INSERT INTO members (id, organization_id, user_id, role, created_at)
          VALUES (${`${ada}-member`}, ${workspaceId}, ${ada}, 'member', now())`

        const actor: Actor = { type: 'human', id: ada }
        const team = yield* (yield* TeamCommands).createFirstTeam({ workspaceId, name: 'Audit', member: ada, actor })

        yield* (yield* TaskCommands).create({
          workspaceId,
          teamId: team.id,
          title: 'Audited',
          origin: { kind: 'manual' },
          actor
        })

        const labels = yield* LabelCommands
        const label = yield* labels.create({ workspaceId, name: 'Bug', actor })

        yield* Effect.flip(labels.create({ workspaceId, name: 'bug', actor }))
        yield* labels.update({ workspaceId, labelId: label.id, color: '#eb5757', actor })
        yield* labels.delete({ workspaceId, labelId: label.id, actor })
        yield* (yield* TriageRules).create({
          workspaceId,
          teamId: team.id,
          actor,
          rule: {
            name: 'Route it',
            enabled: true,
            match: 'all',
            conditions: [{ field: 'creatorIsMember', negate: true }],
            actions: [{ kind: 'setPriority', priority: 'low' }]
          }
        })
        yield* (yield* TaskTypeCommands).create({ workspaceId, name: 'Chore', actor })
        yield* (yield* MissionCommands).create({ workspaceId, name: 'Launch', actor })
        yield* (yield* SavedViewCommands).create({
          workspaceId,
          person: ada,
          name: 'Mine',
          scope: 'personal',
          query: {
            filter: { match: 'all', conditions: [] },
            grouping: 'none',
            ordering: 'manual',
            layout: 'list',
            includeTriage: false
          }
        })

        const audit = yield* auditOf(workspaceId)

        expect(audit.map(entry => [entry.entityType, entry.action])).toEqual([
          ['team', 'team.created'],
          ['team', 'team.member_added'],
          ['task', 'task.created'],
          ['label', 'label.created'],
          ['label', 'label.updated'],
          ['label', 'label.deleted'],
          ['triage_rule', 'triage_rule.created'],
          ['task_type', 'task_type.created'],
          ['project', 'project.created'],
          ['saved_view', 'saved_view.created']
        ])
        expect(new Set(audit.map(entry => entry.actorId))).toEqual(new Set([ada]))
      })
    )
  })
})
