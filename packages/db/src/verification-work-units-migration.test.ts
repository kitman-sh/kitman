import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { databaseBefore, Migrations } from './migration-test-support'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const migration = '20261028120000_verification_work_units'

contract('Verification Work Units migration', () => {
  layer(databaseBefore(migration), { timeout: 120_000 })(it => {
    it.effect(
      "gives every verification a Work Unit of its id that holds its lease, and the Run's orchestration beside it",
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient

          yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES ('acme', 'Acme', 'acme', now())`
          yield* sql`INSERT INTO teams (id, organization_id, name, created_at) VALUES ('web', 'acme', 'Web', now())`
          yield* sql`INSERT INTO runs (id, workspace_id, team_id, loop_id, trigger_json, state_json, resource_version, claimable)
          VALUES ('run-1', 'acme', 'web', 'build', '{"event":"manual"}', '{}', 1, false)`
          yield* sql`INSERT INTO repo_bindings (id, workspace_id, team_id, provider, host, owner, name, default_target_branch, created_at, updated_at)
          VALUES ('repo', 'acme', 'web', 'gitlab', 'gitlab.com', 'acme', 'web', 'main', now(), now())`
          yield* sql`INSERT INTO agent_hosts (id, status, created_at, updated_at) VALUES ('host', 'active', now(), now())`
          yield* sql`INSERT INTO agents (id, name, host_id, mode, public_key, created_at, updated_at)
          VALUES ('agent', 'agent', 'host', 'autonomous', '{}', now(), now())`
          yield* sql`INSERT INTO runners (id, workspace_id, agent_identity_id, team_access_mode, name, capabilities_json, created_at, updated_at)
          VALUES ('runner', 'acme', 'agent', 'all', 'Runner', '{}', now(), now())`
          yield* sql`INSERT INTO runner_replicas (id, workspace_id, runner_id, name) VALUES ('replica', 'acme', 'runner', 'replica')`
          yield* sql`INSERT INTO work_units (id, workspace_id, team_id, run_id, kind) VALUES ('orchestration', 'acme', 'web', 'run-1', 'orchestration')`
          yield* sql`INSERT INTO run_verifications
          (id, workspace_id, team_id, run_id, repo_binding_id, step, deferred_name, revision, checks_json, status, attempt,
           lease_owner_id, lease_runner_replica_id, lease_id, fencing_token, capacity_slot, lease_expires_at, last_heartbeat_at,
           claim_idempotency_key, completed_at, created_at, updated_at)
          VALUES
          ('v-unclaimed', 'acme', 'web', 'run-1', 'repo', 'verify', 'verify/unclaimed', 'head', '[]', 'waiting', 1,
           NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, '2026-10-01', '2026-10-01'),
          ('v-live', 'acme', 'web', 'run-1', 'repo', 'verify', 'verify/live', 'head', '[]', 'waiting', 1,
           'runner', 'replica', 'lease-live', '1', 'slot-1', '2030-01-01 00:01', '2030-01-01', 'claim-live', NULL, '2026-10-02', '2026-10-02'),
          ('v-expired', 'acme', 'web', 'run-1', 'repo', 'verify', 'verify/expired', 'head', '[]', 'waiting', 1,
           'runner', 'replica', 'lease-expired', '1', 'slot-2', '2026-10-03 00:01', '2026-10-03', 'claim-expired', NULL, '2026-10-03', '2026-10-03'),
          ('v-released', 'acme', 'web', 'run-1', 'repo', 'verify', 'verify/released', 'head', '[]', 'waiting', 2,
           NULL, NULL, NULL, '2', NULL, NULL, NULL, NULL, NULL, '2026-10-04', '2026-10-04'),
          ('v-completed', 'acme', 'web', 'run-1', 'repo', 'verify', 'verify/completed', 'head', '[]', 'completed', 1,
           'runner', 'replica', 'lease-completed', '1', 'slot-3', '2026-10-05 00:01', '2026-10-05', 'claim-completed', '2026-10-05 00:00:30', '2026-10-05', '2026-10-05'),
          ('v-failed', 'acme', 'web', 'run-1', 'repo', 'verify', 'verify/failed', 'head', '[]', 'failed', 3,
           NULL, NULL, NULL, '3', NULL, NULL, NULL, NULL, '2026-10-06', '2026-10-06', '2026-10-06'),
          ('v-canceled', 'acme', 'web', 'run-1', 'repo', 'verify', 'verify/canceled', 'head', '[]', 'canceled', 1,
           NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, '2026-10-07', '2026-10-07', '2026-10-07'),
          ('v-ghost', 'acme', 'web', 'run-1', 'repo', 'verify', 'verify/ghost', 'head', '[]', 'waiting', 1,
           'runner', 'gone-replica', 'lease-ghost', '4', 'slot-4', '2030-01-01 00:01', '2030-01-01', 'claim-ghost', NULL, '2026-10-08', '2026-10-08')`

          yield* (yield* Migrations).apply(migration)

          expect(
            yield* sql`SELECT id, kind, workspace_id, team_id, run_id, status, settled_at::text AS settled_at, lease_attempt,
              lease_owner_id, lease_runner_replica_id, lease_id, fencing_token, capacity_slot,
              lease_expires_at::text AS lease_expires_at, last_heartbeat_at::text AS last_heartbeat_at, claim_idempotency_key
            FROM work_units WHERE kind = 'verification' ORDER BY id`
          ).toEqual(
            [
              ['v-canceled', 'canceled', '2026-10-07 00:00:00', 0, null],
              [
                'v-completed',
                'completed',
                '2026-10-05 00:00:30',
                1,
                [
                  'replica',
                  'lease-completed',
                  '1',
                  'slot-3',
                  '2026-10-05 00:01:00',
                  '2026-10-05 00:00:00',
                  'claim-completed'
                ]
              ],
              [
                'v-expired',
                'active',
                null,
                1,
                [
                  'replica',
                  'lease-expired',
                  '1',
                  'slot-2',
                  '2026-10-03 00:01:00',
                  '2026-10-03 00:00:00',
                  'claim-expired'
                ]
              ],
              ['v-failed', 'failed', '2026-10-06 00:00:00', 0, '3'],
              ['v-ghost', 'active', null, 0, '4'],
              [
                'v-live',
                'active',
                null,
                1,
                ['replica', 'lease-live', '1', 'slot-1', '2030-01-01 00:01:00', '2030-01-01 00:00:00', 'claim-live']
              ],
              ['v-released', 'active', null, 0, '2'],
              ['v-unclaimed', 'active', null, 0, null]
            ].map(([id, status, settledAt, leaseAttempt, lease]) => ({
              id,
              kind: 'verification',
              workspace_id: 'acme',
              team_id: 'web',
              run_id: 'run-1',
              status,
              settled_at: settledAt,
              lease_attempt: leaseAttempt,
              ...(Array.isArray(lease)
                ? {
                    lease_owner_id: 'runner',
                    lease_runner_replica_id: lease[0],
                    lease_id: lease[1],
                    fencing_token: lease[2],
                    capacity_slot: lease[3],
                    lease_expires_at: lease[4],
                    last_heartbeat_at: lease[5],
                    claim_idempotency_key: lease[6]
                  }
                : {
                    lease_owner_id: null,
                    lease_runner_replica_id: null,
                    lease_id: null,
                    fencing_token: lease,
                    capacity_slot: null,
                    lease_expires_at: null,
                    last_heartbeat_at: null,
                    claim_idempotency_key: null
                  })
            }))
          )

          expect(
            yield* sql`SELECT kind, count(*)::int AS active FROM work_units WHERE run_id = 'run-1' AND status = 'active' GROUP BY kind ORDER BY kind`
          ).toEqual([
            { kind: 'orchestration', active: 1 },
            { kind: 'verification', active: 5 }
          ])

          const second = yield* Effect.flip(
            sql`INSERT INTO work_units (id, workspace_id, team_id, run_id, kind) VALUES ('orchestration-2', 'acme', 'web', 'run-1', 'orchestration')`
          )

          expect(second).toMatchObject({ cause: { cause: { code: '23505' } } })
        })
    )
  })
})
