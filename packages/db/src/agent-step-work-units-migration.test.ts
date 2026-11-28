import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { databaseBefore, Migrations } from './migration-test-support'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const migration = '20261028130000_agent_step_work_units'

contract('Agent Step Work Units migration', () => {
  layer(databaseBefore(migration), { timeout: 120_000 })(it => {
    it.effect('gives every program StepAttempt a Work Unit of its id that holds its lease, and others none', () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient

        yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES ('acme', 'Acme', 'acme', now())`
        yield* sql`INSERT INTO teams (id, organization_id, name, created_at) VALUES ('web', 'acme', 'Web', now())`
        yield* sql`INSERT INTO runs (id, workspace_id, team_id, loop_id, trigger_json, state_json, resource_version, claimable)
          VALUES ('run-1', 'acme', 'web', 'build', '{"event":"manual"}', '{}', 1, false)`
        yield* sql`INSERT INTO agent_hosts (id, status, created_at, updated_at) VALUES ('host', 'active', now(), now())`
        yield* sql`INSERT INTO agents (id, name, host_id, mode, public_key, created_at, updated_at)
          VALUES ('agent', 'agent', 'host', 'autonomous', '{}', now(), now())`
        yield* sql`INSERT INTO runners (id, workspace_id, agent_identity_id, team_access_mode, name, capabilities_json, created_at, updated_at)
          VALUES ('runner', 'acme', 'agent', 'all', 'Runner', '{}', now(), now())`
        yield* sql`INSERT INTO runner_replicas (id, workspace_id, runner_id, name) VALUES ('replica', 'acme', 'runner', 'replica')`
        yield* sql`INSERT INTO work_units (id, workspace_id, team_id, run_id, kind) VALUES ('orchestration', 'acme', 'web', 'run-1', 'orchestration')`

        const attempts = (rows: string) =>
          sql.unsafe(`INSERT INTO step_attempts
            (id, workspace_id, team_id, run_id, step_key, sequence, required, attempt, deferred_name, retry_of_attempt_id,
             status, input_manifest_json, execution_json, lease_owner_id, lease_runner_replica_id, lease_id, fencing_token,
             capacity_slot, lease_expires_at, last_heartbeat_at, claim_idempotency_key, completed_at, created_at, updated_at)
            SELECT id, 'acme', 'web', 'run-1', step_key, 0, true, attempt, deferred_name, retry_of, status, '{}', '{}',
              CASE WHEN replica IS NULL THEN NULL ELSE 'runner' END, replica, lease_id, fencing_token, slot,
              expires::timestamp, heartbeat::timestamp, claim_key, completed::timestamp, created::timestamp, created::timestamp
            FROM (VALUES ${rows}) AS seeded (id, step_key, attempt, deferred_name, retry_of, status, replica, lease_id,
              fencing_token, slot, expires, heartbeat, claim_key, completed, created)`)

        yield* attempts(`
          ('s-unclaimed', 'unclaimed', 1, 'step/unclaimed', NULL, 'waiting', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, '2026-10-01'),
          ('s-live', 'live', 1, 'step/live', NULL, 'waiting', 'replica', 'lease-live', '1', 'slot-1', '2030-01-01 00:01', '2030-01-01', 'claim-live', NULL, '2026-10-02'),
          ('s-expired', 'expired', 1, 'step/expired', NULL, 'waiting', 'replica', 'lease-expired', '1', 'slot-2', '2026-10-03 00:01', '2026-10-03', 'claim-expired', NULL, '2026-10-03'),
          ('s-retried-1', 'retried', 1, 'step/retried', NULL, 'failed', 'replica', 'lease-retried', '1', 'slot-3', '2026-10-04 00:01', '2026-10-04', 'claim-retried', '2026-10-04 00:02', '2026-10-04'),
          ('s-retried-2', 'retried', 2, 'step/retried', 's-retried-1', 'waiting', NULL, NULL, '1', NULL, NULL, NULL, NULL, NULL, '2026-10-04 00:02'),
          ('s-completed', 'completed', 1, 'step/completed', NULL, 'completed', 'replica', 'lease-completed', '2', 'slot-4', '2026-10-05 00:01', '2026-10-05', 'claim-completed', '2026-10-05 00:00:30', '2026-10-05'),
          ('s-failed', 'failed', 1, 'step/failed', NULL, 'failed', NULL, NULL, '3', NULL, NULL, NULL, NULL, '2026-10-06', '2026-10-06'),
          ('s-canceled', 'canceled', 1, 'step/canceled', NULL, 'canceled', NULL, NULL, NULL, NULL, NULL, NULL, NULL, '2026-10-07', '2026-10-07'),
          ('s-blocked', 'blocked', 1, 'step/blocked', NULL, 'blocked', 'replica', 'lease-blocked', '1', 'slot-5', '2030-01-01 00:01', '2030-01-01', 'claim-blocked', NULL, '2026-10-08'),
          ('s-judgement', 'judge:1', 1, 'judgement/j-1', NULL, 'waiting', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, '2026-10-09'),
          ('s-legacy', 'legacy', 1, NULL, NULL, 'running', 'replica', 'lease-legacy', '1', 'slot-6', '2030-01-01 00:01', '2030-01-01', 'claim-legacy', NULL, '2026-10-10')`)
        // The replica foreign key refuses a lease naming a replica with no row, which an older release left behind.
        yield* sql.withTransaction(
          Effect.andThen(
            sql`SET LOCAL session_replication_role = replica`,
            attempts(
              `('s-ghost', 'ghost', 1, 'step/ghost', NULL, 'waiting', 'gone-replica', 'lease-ghost', '4', 'slot-7', '2030-01-01 00:01', '2030-01-01', 'claim-ghost', NULL, '2026-10-11')`
            )
          )
        )

        yield* (yield* Migrations).apply(migration)

        expect(
          yield* sql`SELECT id, kind, workspace_id, team_id, run_id, status, settled_at::text AS settled_at, lease_attempt,
              lease_owner_id, lease_runner_replica_id, lease_id, fencing_token, capacity_slot,
              lease_expires_at::text AS lease_expires_at, last_heartbeat_at::text AS last_heartbeat_at, claim_idempotency_key
            FROM work_units WHERE kind = 'agent_step' ORDER BY id`
        ).toEqual(
          [
            [
              's-blocked',
              'active',
              null,
              1,
              ['replica', 'lease-blocked', '1', 'slot-5', '2030-01-01 00:01:00', '2030-01-01 00:00:00', 'claim-blocked']
            ],
            ['s-canceled', 'canceled', '2026-10-07 00:00:00', 0, null],
            [
              's-completed',
              'completed',
              '2026-10-05 00:00:30',
              1,
              [
                'replica',
                'lease-completed',
                '2',
                'slot-4',
                '2026-10-05 00:01:00',
                '2026-10-05 00:00:00',
                'claim-completed'
              ]
            ],
            [
              's-expired',
              'active',
              null,
              1,
              ['replica', 'lease-expired', '1', 'slot-2', '2026-10-03 00:01:00', '2026-10-03 00:00:00', 'claim-expired']
            ],
            ['s-failed', 'failed', '2026-10-06 00:00:00', 0, '3'],
            ['s-ghost', 'active', null, 0, '4'],
            ['s-judgement', 'active', null, 0, null],
            [
              's-live',
              'active',
              null,
              1,
              ['replica', 'lease-live', '1', 'slot-1', '2030-01-01 00:01:00', '2030-01-01 00:00:00', 'claim-live']
            ],
            [
              's-retried-1',
              'failed',
              '2026-10-04 00:02:00',
              1,
              ['replica', 'lease-retried', '1', 'slot-3', '2026-10-04 00:01:00', '2026-10-04 00:00:00', 'claim-retried']
            ],
            ['s-retried-2', 'active', null, 0, '1'],
            ['s-unclaimed', 'active', null, 0, null]
          ].map(([id, status, settledAt, leaseAttempt, lease]) => ({
            id,
            kind: 'agent_step',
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

        expect(yield* sql`SELECT id FROM work_units WHERE id = 's-legacy'`).toEqual([])
      })
    )
  })
})
