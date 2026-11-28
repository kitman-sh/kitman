import * as BunServices from '@effect/platform-bun/BunServices'
import { PgClient } from '@effect/sql-pg'
import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { databaseBefore, Migrations } from '@kitman/db/migration-test-support'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { type KitmanDb, KitmanDbLive } from './db'
import { deployedLoop } from './deployed-loop.test-support'
import { EventServiceLive } from './event.service'
import { ProgramEventsLive } from './program-events'
import { ScheduleDispatcherLive } from './schedule-dispatcher'
import { ScheduleHost, ScheduleHostLive } from './schedule-host'
import { TasksLive } from '@kitman/tasks/infrastructure'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const cutover = '20261013204900_packages_only_loops'

const drizzle = new URL('../../db/drizzle/', import.meta.url).pathname

const slug = 'nightly'

const ownerId = 'owner'

const legacyDigest = 'a'.repeat(64)

const manifest = { id: slug, title: 'Nightly', capabilities: [], checkout: 'none', input: { type: 'object' }, when: [] }

/** A Workspace with a stored Loop, a Run pinned to its bundle, and a daily Schedule of it. */
const legacy = `
INSERT INTO users (id, name, email) VALUES ('${ownerId}', 'Owner', 'owner@example.test');
INSERT INTO organizations (id, name, slug, created_at) VALUES ('workspace', 'Workspace', 'workspace', now());
INSERT INTO members (id, organization_id, user_id, created_at) VALUES ('member', 'workspace', '${ownerId}', now());
INSERT INTO teams (id, name, organization_id, created_at) VALUES ('team', 'Team', 'workspace', now());
INSERT INTO projects (id, workspace_id, team_id, name, slug) VALUES ('project', 'workspace', 'team', 'Project', 'project');
INSERT INTO loops (id, workspace_id, slug, name, created_by_actor_type, created_by_actor_id)
VALUES ('loop-row', 'workspace', '${slug}', 'Nightly', 'human', '${ownerId}');
INSERT INTO loop_bundles (digest, loop_slug, manifest_json, bundle) VALUES ('${legacyDigest}', '${slug}', '{}', '');
INSERT INTO loop_versions (id, loop_id, workspace_id, version, status, definition_digest, source_mode, source_json, bundle_digest, created_by_actor_type, created_by_actor_id)
VALUES ('loop-version', 'loop-row', 'workspace', 1, 'published', '${legacyDigest}', 'direct', '{"mode":"direct"}', '${legacyDigest}', 'human', '${ownerId}');
INSERT INTO runs (id, workspace_id, project_id, loop_id, loop_version_id, loop_digest, status, trigger_json, state_json, resource_version, claimable)
VALUES ('pinned-run', 'workspace', 'project', 'loop-row', 'loop-version', '${legacyDigest}', 'running', '{}', '{}', 1, false);
INSERT INTO schedule_versions (id, schedule_id, workspace_id, project_id, loop_id, version, status, timezone, rule_json, misfire_policy, overlap_policy, max_catch_up, input_json, definition_digest, created_by_actor_type, created_by_actor_id, created_at, published_at)
VALUES ('schedule-1', 'schedule', 'workspace', 'project', 'loop-row', 1, 'published', 'UTC', '{"frequency":"daily","hour":10,"minute":0}', 'fire_once', 'skip', 5, '{}', '${legacyDigest}', 'human', '${ownerId}', '2026-07-12T09:00:00Z', '2026-07-12T09:00:00Z');
`

contract('the cutover to Loops only in Packages', () => {
  // A database migrated to just before the cutover, cloned from the test server's saved copy rather than replayed.
  const scratch = Layer.merge(KitmanDbLive, TasksLive).pipe(Layer.provideMerge(databaseBefore(cutover)))

  const schedules = ScheduleHostLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        scratch,
        ScheduleDispatcherLive.pipe(Layer.provide(scratch)),
        EventServiceLive.pipe(Layer.provide(Layer.mergeAll(ProgramEventsLive.pipe(Layer.provide(scratch)), scratch)))
      )
    )
  )

  const runtime = ManagedRuntime.make(Layer.mergeAll(scratch, schedules))

  const run = <A, E>(effect: Effect.Effect<A, E, KitmanDb | ScheduleHost | PgClient.PgClient | Migrations>) =>
    Effect.promise(() => runtime.runPromise(effect))

  const query = (text: string) =>
    run(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient

        return yield* sql.unsafe(text)
      })
    )

  const migrated = (name: string) =>
    run(
      Effect.gen(function* () {
        yield* (yield* Migrations).apply(name)
      })
    )

  const migrations = FileSystem.FileSystem.use(fs => fs.readDirectory(drizzle)).pipe(
    Effect.provide(BunServices.layer),
    Effect.orDie,
    Effect.map(names => names.toSorted())
  )

  // The pooled client prepares each query, so the legacy rows go in one statement at a time.
  beforeAll(
    () =>
      Effect.runPromise(
        Effect.forEach(
          legacy.split(';\n').filter(statement => statement.trim().length > 0),
          statement => query(statement),
          { discard: true }
        )
      ),
    300_000
  )

  afterAll(() => runtime.dispose(), 60_000)

  it.live(
    'cancels the Run pinned to a stored bundle, and the Schedule fires its Loop id once a Package declares it',
    () =>
      Effect.gen(function* () {
        for (const name of (yield* migrations).filter(name => name >= cutover)) yield* migrated(name)

        expect(
          yield* query(`SELECT status, failure_summary, loop_id, claimable FROM runs WHERE id = 'pinned-run'`)
        ).toEqual([
          {
            status: 'canceled',
            failure_summary: 'This Loop is no longer stored in Kitman; redeploy it as a Package to run it again',
            loop_id: slug,
            claimable: false
          }
        ])
        expect(yield* query(`SELECT loop_id FROM schedule_versions WHERE id = 'schedule-1'`)).toEqual([
          { loop_id: slug }
        ])

        const tick = (now: string) =>
          run(ScheduleHost.use(host => host.tick({ now, receivedAt: now, workspaceId: 'workspace' })))

        expect(yield* tick('2026-07-12T10:01:00.000Z')).toEqual({ checked: 1, admitted: 0 })

        const digest = digestSha256(createId(), 'hex')

        yield* run(
          deployedLoop({
            workspaceId: 'workspace',
            digest,
            loopSlug: slug,
            manifest,
            bundle: 'nightly',
            deployedForUserId: ownerId
          })
        )

        expect(yield* tick('2026-07-13T10:01:00.000Z')).toEqual({ checked: 1, admitted: 1 })
        expect(
          yield* query(`SELECT loop_id, kit_bundle_digest FROM runs WHERE id <> 'pinned-run' AND loop_id = '${slug}'`)
        ).toEqual([{ loop_id: slug, kit_bundle_digest: digest }])
      }),
    120_000
  )
})
