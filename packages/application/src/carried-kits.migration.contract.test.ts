import * as BunServices from '@effect/platform-bun/BunServices'
import { PgClient } from '@effect/sql-pg'
import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import { SetupArchive } from '@kitman/core/kit-setup'
import { NpmRegistry, npmRegistryAt } from '@kitman/core/npm-registry'
import { kitBundles, kits, runs } from '@kitman/db'
import { databaseBefore, Migrations } from '@kitman/db/migration-test-support'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { buildKit } from '@kitman-sh/sdk/build'
import { TasksLive } from '@kitman/tasks/infrastructure'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Schema from 'effect/Schema'
import * as Scope from 'effect/Scope'
import { KitmanDb, KitmanDbLive } from './db'
import { deployedLoop } from './deployed-loop.test-support'
import { fakeNpmRegistry, type FakeNpmRegistry } from './fake-npm-registry.test-support'
import { KitStore, KitStoreLive } from './kit.store'
import { ProgramRunStore, ProgramRunStoreLive } from './program-run.store'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const migration = '20261029232007_carry_kits_to_installs'

const kitsDirectory = new URL('../../../kits/', import.meta.url).pathname

const releaseVersion = '7.7.7'

const loopId = 'carried'

/** A Workspace whose Team attached the shipped go-to-market Kit and installed an npm package that is no Kit. */
const oldModel = `
INSERT INTO users (id, name, email) VALUES ('ada', 'Ada', 'ada@example.test');
INSERT INTO organizations (id, name, slug, created_at) VALUES ('acme', 'Acme', 'acme', now());
INSERT INTO members (id, organization_id, user_id, role, created_at) VALUES ('ada-acme', 'acme', 'ada', 'admin', now());
INSERT INTO teams (id, name, organization_id, created_at) VALUES ('platform', 'Platform', 'acme', now());
INSERT INTO kits (id, workspace_id, name, slug, content_markdown, created_at, updated_at)
VALUES ('kit-go-to-market', 'acme', 'Go-to-Market', 'go-to-market', 'Context.', now(), now());
INSERT INTO kit_sources (id, workspace_id, name, slug, summary, publisher_json, visibility, source_type, provenance_json, created_at, updated_at)
VALUES ('source-engineering-go-to-market', 'acme', 'Go-to-Market', 'engineering-go-to-market', '', '{}', 'workspace', 'hosted', '{"sourceType":"hosted"}', now(), now());
INSERT INTO kit_versions (id, kit_source_id, version, provenance_json, content_kit_id, created_at, updated_at)
VALUES ('version-go-to-market', 'source-engineering-go-to-market', '1', '{}', 'kit-go-to-market', now(), now());
INSERT INTO team_kits (id, workspace_id, team_id, kit_id, provenance, created_at)
VALUES ('attached-go-to-market', 'acme', 'platform', 'kit-go-to-market', 'explicit', now());
INSERT INTO kit_sources (id, workspace_id, name, slug, summary, publisher_json, visibility, license_expression, source_type, provenance_json, created_at, updated_at)
VALUES ('source-plain', NULL, 'plain', 'plain', '', '{}', 'public', 'MIT', 'package', '{"sourceType":"package","packageName":"@fixture/plain","version":"1.0.0"}', now(), now());
INSERT INTO kit_versions (id, kit_source_id, version, provenance_json, created_at, updated_at)
VALUES ('version-plain', 'source-plain', '1.0.0', '{}', now(), now());
INSERT INTO kit_installations (id, kit_source_id, kit_version_id, scope_type, scope_id, installed_by_actor_type, installed_by_actor_id, created_at, updated_at)
VALUES ('installed-plain', 'source-plain', 'version-plain', 'team', 'platform', 'human', 'ada', now(), now())
`

contract('Kits carried over from the old model, at admission', () => {
  const scratch = Layer.merge(KitmanDbLive, TasksLive).pipe(Layer.provideMerge(databaseBefore(migration)))

  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      scratch,
      ProgramRunStoreLive.pipe(Layer.provide(scratch)),
      KitStoreLive.pipe(Layer.provide(scratch)),
      BunServices.layer
    )
  )

  const registryScope = Scope.makeUnsafe()
  let npm: FakeNpmRegistry

  const run = <A, E>(
    effect: Effect.Effect<A, E, KitmanDb | ProgramRunStore | KitStore | PgClient.PgClient | Migrations>,
    registry = npmRegistryAt('http://127.0.0.1:9')
  ) => Effect.promise(() => runtime.runPromise(effect.pipe(Effect.provideService(NpmRegistry, registry))))

  const admit = (registry?: FakeNpmRegistry['registry']) =>
    run(
      ProgramRunStore.use(store =>
        store.admit({
          workspaceId: 'acme',
          teamId: 'platform',
          loop: loopId,
          input: {},
          actor: { actorType: 'human', actorId: 'ada' },
          requestedByUserId: 'ada'
        })
      ),
      registry
    )

  const pinsOf = (runId: string) =>
    run(KitmanDb.use(db => db.select({ pins: runs.kitPinsJson }).from(runs).where(eq(runs.id, runId)).limit(1))).pipe(
      Effect.map(([row]) => row?.pins ?? [])
    )

  beforeAll(
    () =>
      Effect.runPromise(
        Effect.gen(function* () {
          npm = yield* Effect.promise(() => runtime.runPromise(Scope.provide(fakeNpmRegistry, registryScope)))

          yield* run(
            Effect.gen(function* () {
              const sql = yield* PgClient.PgClient

              for (const statement of oldModel.split(';\n')) yield* sql.unsafe(statement)

              yield* (yield* Migrations).applyFrom(migration)
            })
          )

          // What release:migrate's store-kits does with the release's build of each official Kit.
          const built = yield* Effect.promise(() =>
            runtime.runPromise(buildKit(`${kitsDirectory}go-to-market`, { version: releaseVersion }))
          )

          yield* run(
            KitStore.use(store =>
              store.storeShippedKits([{ ...built, name: '@kitman-sh/go-to-market', version: releaseVersion }])
            )
          )
          yield* Effect.promise(() =>
            runtime.runPromise(
              npm.publishFiles('@fixture/plain', '1.0.0', {
                'package.json': encodeJsonStringSync({ name: '@fixture/plain', version: '1.0.0' })
              })
            )
          )
          yield* run(
            deployedLoop({
              workspaceId: 'acme',
              teamId: 'platform',
              digest: digestSha256(loopId, 'hex'),
              loopSlug: loopId,
              manifest: {
                id: loopId,
                title: loopId,
                input: { type: 'object' },
                agents: {},
                checkout: 'none',
                when: [],
                capabilities: []
              },
              bundle: loopId,
              deployedForUserId: 'ada'
            })
          )
        })
      ),
    600_000
  )

  afterAll(() => Effect.runPromise(Scope.close(registryScope, Exit.void)).then(() => runtime.dispose()), 60_000)

  it.live(
    'pins the Team’s carried shipped Kit at the release’s version with npm unreachable, with its git-sourced skill',
    () =>
      Effect.gen(function* () {
        const pins = yield* pinsOf((yield* admit()).id)
        const pin = pins.find(candidate => candidate.name === '@kitman-sh/go-to-market')

        expect(pin?.version).toBe(releaseVersion)

        const [archive] = yield* run(
          KitmanDb.use(db =>
            db
              .select({ bundle: kitBundles.bundle })
              .from(kitBundles)
              .where(eq(kitBundles.digest, pin?.setupDigest ?? ''))
          )
        )

        const { setup, files } = yield* Schema.decodeEffect(Schema.fromJsonString(SetupArchive))(
          new TextDecoder().decode(archive?.bundle)
        )

        expect(setup.skills?.map(skill => skill.name)).toContain('copywriting')
        expect(Object.keys(files)).toEqual(
          expect.arrayContaining(['skills/copywriting/SKILL.md', 'skills/copywriting/LICENSE'])
        )
      }),
    120_000
  )

  it.live(
    'admits a Run without a carried install that is no Kit, which the worker shows why',
    () =>
      Effect.gen(function* () {
        const pins = yield* pinsOf((yield* admit(npm.registry)).id)

        yield* run(
          KitStore.use(store => store.followReleases(['acme'])),
          npm.registry
        )

        const [plain] = yield* run(
          KitmanDb.use(db => db.select({ problem: kits.problem }).from(kits).where(eq(kits.name, '@fixture/plain')))
        )

        expect(pins.map(pin => pin.name)).not.toContain('@fixture/plain')
        expect(plain?.problem).toBe(
          '@fixture/plain@1.0.0 is not a Kitman Kit: add `kitman kit build` to its prepack and publish again'
        )
      }),
    120_000
  )
})
