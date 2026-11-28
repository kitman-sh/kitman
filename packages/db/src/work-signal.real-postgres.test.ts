import { describe, expect, it } from '@effect/vitest'
import { decodeJsonStringOption } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Random from 'effect/Random'
import pg from 'pg'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

contract('work signal triggers', () => {
  it.effect('signal a Step Attempt once per change, saying whether the change can make it claimable', () =>
    Effect.gen(function* () {
      const client = yield* Effect.acquireRelease(
        Effect.promise(() => {
          const connecting = new pg.Client({ connectionString: testPostgresUrl })

          return connecting.connect().then(() => connecting)
        }),
        connected => Effect.promise(() => connected.end())
      )

      const query = (text: string) => Effect.promise(() => client.query(text))
      // Its own Workspace, since other suites' signals share the channel.
      const workspaceId = `work-signal-${process.pid}-${yield* Random.nextIntBetween(0, 1_000_000)}`
      const signals: unknown[] = []

      client.on('notification', message => {
        const signal = Option.getOrUndefined(decodeJsonStringOption(message.payload ?? 'null'))

        if (RuntimeType.isJsonObject(signal) && signal.workspaceId === workspaceId) signals.push(signal)
      })

      const { rows } = yield* query(
        `SELECT p.proname FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
         WHERE t.tgrelid = 'public.step_attempts'::regclass AND p.proname LIKE 'kitman_notify%' ORDER BY p.proname`
      )

      expect(rows).toEqual([
        { proname: 'kitman_notify_checkpointed_attempt_settled' },
        { proname: 'kitman_notify_work_signal' }
      ])

      // The migrated trigger function, on a temporary step_attempts that shadows the real one, so no Run need exist.
      yield* query(`
        CREATE TEMP TABLE step_attempts (id text, workspace_id text, team_id text, status text, lease_id text, lease_runner_replica_id text);
        CREATE TRIGGER signal AFTER INSERT OR UPDATE OF status, lease_id, lease_runner_replica_id ON pg_temp.step_attempts
          FOR EACH ROW EXECUTE FUNCTION kitman_notify_work_signal();
        CREATE TEMP TABLE run_messages (workspace_id text, team_id text, recipient_json jsonb, delivery text);
        CREATE TRIGGER signal AFTER INSERT ON pg_temp.run_messages FOR EACH ROW EXECUTE FUNCTION kitman_notify_work_signal();
        LISTEN kitman_work_signal_fanout;
      `)

      // One transaction each, since Postgres folds identical notifications within one.
      for (const change of [
        `INSERT INTO pg_temp.step_attempts (id, workspace_id, status) VALUES ('sa-1', '${workspaceId}', 'waiting')`,
        `UPDATE pg_temp.step_attempts SET lease_id = 'lease-1'`,
        `UPDATE pg_temp.step_attempts SET lease_id = 'lease-2'`,
        `UPDATE pg_temp.step_attempts SET lease_id = NULL`,
        `UPDATE pg_temp.step_attempts SET status = 'completed', lease_id = 'lease-3'`,
        `UPDATE pg_temp.step_attempts SET status = 'waiting'`,
        `INSERT INTO pg_temp.run_messages VALUES ('${workspaceId}', NULL, '{"kind": "step_attempt", "id": "sa-1"}', 'queued')`
      ])
        yield* query(change)

      expect(signals).toEqual(
        // Arrives; claimed; taken over; released; completed under its lease; retried; steered.
        [true, false, false, true, false, true, false].map(claimable => ({
          workspaceId,
          teamId: null,
          workUnitId: 'sa-1',
          claimable
        }))
      )
    }).pipe(Effect.scoped)
  )

  it.effect('signal a verification Work Unit claimable when it arrives, and not when its lease is taken', () =>
    Effect.gen(function* () {
      const client = yield* Effect.acquireRelease(
        Effect.promise(() => {
          const connecting = new pg.Client({ connectionString: testPostgresUrl })

          return connecting.connect().then(() => connecting)
        }),
        connected => Effect.promise(() => connected.end())
      )

      const query = (text: string) => Effect.promise(() => client.query(text))
      const workspaceId = `work-signal-${process.pid}-${yield* Random.nextIntBetween(0, 1_000_000)}`
      const signals: unknown[] = []

      client.on('notification', message => {
        const signal = Option.getOrUndefined(decodeJsonStringOption(message.payload ?? 'null'))

        if (RuntimeType.isJsonObject(signal) && signal.workspaceId === workspaceId) signals.push(signal)
      })

      yield* query(`
        INSERT INTO organizations (id, name, slug, created_at) VALUES ('${workspaceId}', 'Signals', '${workspaceId}', now());
        INSERT INTO runs (id, workspace_id, loop_id, trigger_json, state_json, resource_version, claimable)
          VALUES ('${workspaceId}-run', '${workspaceId}', 'verify', '{"event":"manual"}', '{}', 1, false);
        LISTEN kitman_work_signal_fanout;
      `)

      for (const change of [
        `INSERT INTO work_units (id, workspace_id, run_id, kind) VALUES ('${workspaceId}-v', '${workspaceId}', '${workspaceId}-run', 'verification')`,
        `UPDATE work_units SET lease_id = 'lease-1' WHERE id = '${workspaceId}-v'`
      ])
        yield* query(change)

      expect(signals).toEqual(
        [true, false].map(claimable => ({ workspaceId, teamId: null, workUnitId: `${workspaceId}-v`, claimable }))
      )
    }).pipe(Effect.scoped)
  )

  it.effect('signal an agent Step Work Unit claimable when it arrives', () =>
    Effect.gen(function* () {
      const client = yield* Effect.acquireRelease(
        Effect.promise(() => {
          const connecting = new pg.Client({ connectionString: testPostgresUrl })

          return connecting.connect().then(() => connecting)
        }),
        connected => Effect.promise(() => connected.end())
      )

      const query = (text: string) => Effect.promise(() => client.query(text))
      const workspaceId = `work-signal-${process.pid}-${yield* Random.nextIntBetween(0, 1_000_000)}`
      const signals: unknown[] = []

      client.on('notification', message => {
        const signal = Option.getOrUndefined(decodeJsonStringOption(message.payload ?? 'null'))

        if (RuntimeType.isJsonObject(signal) && signal.workspaceId === workspaceId) signals.push(signal)
      })

      yield* query(`
        INSERT INTO organizations (id, name, slug, created_at) VALUES ('${workspaceId}', 'Signals', '${workspaceId}', now());
        INSERT INTO runs (id, workspace_id, loop_id, trigger_json, state_json, resource_version, claimable)
          VALUES ('${workspaceId}-run', '${workspaceId}', 'build', '{"event":"manual"}', '{}', 1, false);
        LISTEN kitman_work_signal_fanout;
      `)
      yield* query(
        `INSERT INTO work_units (id, workspace_id, run_id, kind) VALUES ('${workspaceId}-step', '${workspaceId}', '${workspaceId}-run', 'agent_step')`
      )

      expect(signals).toEqual([{ workspaceId, teamId: null, workUnitId: `${workspaceId}-step`, claimable: true }])
    }).pipe(Effect.scoped)
  )

  it.effect('signal a settled Run again when a checkpointed Step settles after it, as a judge does', () =>
    Effect.gen(function* () {
      const client = yield* Effect.acquireRelease(
        Effect.promise(() => {
          const connecting = new pg.Client({ connectionString: testPostgresUrl })

          return connecting.connect().then(() => connecting)
        }),
        connected => Effect.promise(() => connected.end())
      )

      const query = (text: string) => Effect.promise(() => client.query(text))
      const workspaceId = `work-signal-${process.pid}-${yield* Random.nextIntBetween(0, 1_000_000)}`
      const signals: unknown[] = []

      client.on('notification', message => {
        const signal = Option.getOrUndefined(decodeJsonStringOption(message.payload ?? 'null'))

        if (RuntimeType.isJsonObject(signal) && signal.workspaceId === workspaceId) signals.push(signal)
      })

      // The migrated trigger function, on temporary tables that shadow the real ones.
      yield* query(`
        CREATE TEMP TABLE runs (id text, workspace_id text, team_id text, status text);
        CREATE TEMP TABLE step_attempts (id text, run_id text, status text);
        CREATE TEMP TABLE step_attempt_checkpoints (step_attempt_id text);
        CREATE TRIGGER signal AFTER UPDATE OF status ON pg_temp.step_attempts
          FOR EACH ROW EXECUTE FUNCTION kitman_notify_checkpointed_attempt_settled();
        INSERT INTO pg_temp.runs VALUES ('run-1', '${workspaceId}', NULL, 'running');
        INSERT INTO pg_temp.step_attempts VALUES ('sa-1', 'run-1', 'waiting'), ('sa-2', 'run-1', 'waiting'), ('sa-3', 'run-1', 'waiting');
        INSERT INTO pg_temp.step_attempt_checkpoints VALUES ('sa-1'), ('sa-3');
        LISTEN kitman_work_signal_fanout;
      `)

      for (const change of [
        `UPDATE pg_temp.step_attempts SET status = 'completed' WHERE id = 'sa-1'`,
        `UPDATE pg_temp.runs SET status = 'completed'`,
        `UPDATE pg_temp.step_attempts SET status = 'completed' WHERE id = 'sa-2'`,
        `UPDATE pg_temp.step_attempts SET status = 'failed' WHERE id = 'sa-3'`
      ])
        yield* query(change)

      // Only the checkpointed Step that settled after its Run did.
      expect(signals).toEqual([{ workspaceId, teamId: null, runId: 'run-1', runSettled: true }])
    }).pipe(Effect.scoped)
  )

  it.effect("signal an agent Question's closing as work, since it brings back a parked Step", () =>
    Effect.gen(function* () {
      const client = yield* Effect.acquireRelease(
        Effect.promise(() => {
          const connecting = new pg.Client({ connectionString: testPostgresUrl })

          return connecting.connect().then(() => connecting)
        }),
        connected => Effect.promise(() => connected.end())
      )

      const query = (text: string) => Effect.promise(() => client.query(text))
      const workspaceId = `work-signal-${process.pid}-${yield* Random.nextIntBetween(0, 1_000_000)}`
      const signals: unknown[] = []

      client.on('notification', message => {
        const signal = Option.getOrUndefined(decodeJsonStringOption(message.payload ?? 'null'))

        if (RuntimeType.isJsonObject(signal) && signal.workspaceId === workspaceId) signals.push(signal)
      })

      // The migrated trigger function, on a temporary table that shadows the real one.
      yield* query(`
        CREATE TEMP TABLE questions (id text, workspace_id text, team_id text, step_attempt_id text, status text);
        CREATE TRIGGER signal AFTER UPDATE OF status ON pg_temp.questions
          FOR EACH ROW EXECUTE FUNCTION kitman_notify_question_settled();
        INSERT INTO pg_temp.questions VALUES ('q-1', '${workspaceId}', NULL, 'sa-1', 'open');
        LISTEN kitman_work_signal_fanout;
      `)
      yield* query(`UPDATE pg_temp.questions SET status = 'answered'`)

      expect(signals).toEqual([{ workspaceId, teamId: null, workUnitId: 'sa-1', questionId: 'q-1' }])
    }).pipe(Effect.scoped)
  )
})
