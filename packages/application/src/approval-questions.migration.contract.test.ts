import { describe, expect, layer } from '@effect/vitest'
import { questions } from '@kitman/db'
import { databaseBefore, migrationNamed, Migrations } from '@kitman/db/migration-test-support'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { PgClient } from '@effect/sql-pg'
import { asc } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { approvalReview, requestedChanges } from './approval-decision'
import { KitmanDb, KitmanDbLive } from './db'
import { questionFromRow } from './run.service'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const migration = await Effect.runPromise(migrationNamed('push_subscription_decisions'))

contract('An open approval Question asked before the decision schema', () => {
  layer(KitmanDbLive.pipe(Layer.provideMerge(databaseBefore(migration))), { timeout: 120_000 })(it => {
    it.effect('becomes a decision answered by option id, and a settled one keeps its answer', () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient

        yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES ('acme', 'Acme', 'acme', now())`
        yield* sql`INSERT INTO teams (id, name, organization_id, created_at) VALUES ('plt', 'Platform', 'acme', now())`
        yield* sql`INSERT INTO repo_bindings (id, workspace_id, team_id, provider, host, owner, name, default_target_branch)
        VALUES ('platform', 'acme', 'plt', 'gitlab', 'gitlab.com', 'acme', 'platform', 'master')`
        yield* sql`INSERT INTO change_requests (id, workspace_id, team_id, repo_binding_id, provider, host, owner, repository_name, provider_repository_id, url, external_id, title, source_branch, target_branch, status, last_observed_at, created_by_actor_type, created_by_actor_id, created_at, updated_at)
        VALUES ('change', 'acme', 'plt', 'platform', 'gitlab', 'gitlab.com', 'acme', 'platform', '1', 'https://gitlab.com/42', '42', 'Title', 'source', 'master', 'open', now(), 'agent', 'run:run', now(), now())`
        yield* sql`INSERT INTO runs (id, workspace_id, team_id, loop_id, resource_version, claimable, status, trigger_json, state_json)
        VALUES ('run', 'acme', 'plt', 'build', 1, false, 'running', '{"event":"manual.requested","eventId":"run","metadata":{}}', '{"stepStates":[],"resultMetadata":{}}')`
        yield* sql`INSERT INTO questions (id, workspace_id, team_id, run_id, step_key, wait_id, prompt, deferred_name, options, option_descriptions_json, human_only, approves_change_request_id, approves_head_commit_sha, responder_policy_json, status, answer_json)
        SELECT id, 'acme', 'plt', 'run', id, id, 'Approve?', id, ARRAY['Approve', 'Request changes'], '{"Approve":"Approves it"}', true, approves, ${'a'.repeat(40)}, '{"eligibleMemberIds":[],"allowWorkspaceAdmins":true}', status, answer::jsonb
        FROM (VALUES ('approval', 'change', 'open', NULL), ('other', NULL, 'open', NULL), ('settled', 'change', 'answered', '{"value":"Approve","answeredAt":"2026-12-01T00:00:00.000Z","idempotencyKey":"k"}'))
        AS asked(id, approves, status, answer)`

        yield* (yield* Migrations).applyFrom(migration)

        const [approval, other, settled] = yield* (yield* KitmanDb).select().from(questions).orderBy(asc(questions.id))

        if (approval === undefined || other === undefined || settled === undefined)
          return yield* Effect.die('a Question is gone')

        const { decision, humanOnly, options } = questionFromRow(approval)

        expect({ humanOnly, options }).toEqual({ humanOnly: true, options: undefined })
        expect(decision).toMatchObject({
          recommendation: { option: 'approve' },
          blocks: [{ kind: 'diff', changeRequestId: 'change' }],
          kind: 'person_approval',
          unanswered: { waits: true }
        })
        expect(decision?.options?.map(option => [option.id, option.action])).toEqual([
          ['approve', 'Approve !42'],
          ['request_changes', 'Request changes']
        ])
        expect(decision?.options?.every(option => approvalReview(option.id) !== undefined)).toBe(true)
        expect(approval.answerSchemaJson).toEqual(requestedChanges)

        expect(other).toMatchObject({ contract: 'legacy', options: ['Approve', 'Request changes'] })
        expect(settled).toMatchObject({ contract: 'legacy', answerJson: { value: 'Approve' } })
      })
    )
  })
})
