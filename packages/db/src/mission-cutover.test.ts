import * as BunServices from '@effect/platform-bun/BunServices'
import { PgClient } from '@effect/sql-pg'
import { describe, expect, it, layer } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Path from 'effect/Path'
import * as Schema from 'effect/Schema'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import * as Stream from 'effect/Stream'
import { journalSuccess } from '@kitman/core/run-journal'
import type { JsonValue } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import { fileURLToPath } from 'node:url'
import { databaseBefore } from './migration-test-support'
import { kitCarriesProject, loopSource } from './mission-cutover'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const main = fileURLToPath(new URL('./mission-cutover.main.ts', import.meta.url))

const sdk = fileURLToPath(new URL('../../sdk', import.meta.url))

const workspace = 'cutover-workspace'

const toJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Json))

const decodeDescribed = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ kits: Schema.Tuple([Schema.Struct({ loops: Schema.Array(Schema.Json) })]) }))
)

const sql = (query: string, params: Parameters<PgClient.PgClient['unsafe']>[1] = []) =>
  Effect.flatMap(PgClient.PgClient, client => client.unsafe(query, params))

const databaseUrl = Effect.gen(function* () {
  const client = yield* PgClient.PgClient
  const [row] = yield* client.unsafe<{ readonly name: string }>('SELECT current_database() AS name')
  const url = new URL(testPostgresUrl ?? '')

  url.pathname = `/${row?.name}`

  return url.toString()
})

/** The check's entrypoint run against the scratch database: its exit code and the lines it prints. */
const command = (args: readonly string[] = []) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const url = yield* databaseUrl

      const handle = yield* spawner.spawn(
        ChildProcess.make('bun', [main, ...args], { env: { POSTGRES_URL: url }, extendEnv: true })
      )

      const [output, exitCode] = yield* Effect.all(
        [Stream.mkString(Stream.decodeText(handle.stdout)), handle.exitCode],
        {
          concurrency: 'unbounded'
        }
      )

      return { exitCode, lines: output.trimEnd().split('\n') }
    })
  )

type BuiltKit = { readonly bundle: string; readonly declarations: JsonValue }

/**
 * One fixture Kit built as the SDK's build does: its entry runs `runKit`, bundled with Bun and described. It is built in
 * a copy, as other test files copy the SDK's fixtures meanwhile.
 */
const buildKit = (config: string, name: string, version: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const out = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-cutover-' })
      const identity = yield* toJson({ name, version })
      const kits = path.join(out, 'kits')
      const entry = path.join(kits, 'entry.ts')

      yield* fs.copy(path.join(sdk, 'fixtures/kits/cutover'), kits)
      yield* fs.makeDirectory(path.join(out, 'node_modules/@kitman-sh'), { recursive: true })
      yield* fs.symlink(sdk, path.join(out, 'node_modules/@kitman-sh/sdk'))
      yield* fs.symlink(
        yield* fs.realPath(path.join(sdk, 'node_modules/effect')),
        path.join(out, 'node_modules/effect')
      )
      yield* fs.writeFileString(
        entry,
        [
          `import config from './${config}.config.ts'`,
          "import { runKit } from '@kitman-sh/sdk/program'",
          `runKit(config, ${identity}, [])`
        ].join('\n')
      )

      const bundleFile = path.join(out, 'bundle.js')

      yield* spawner.string(
        ChildProcess.make('bun', ['build', entry, '--target=bun', '--format=esm', '--outfile', bundleFile], {
          cwd: kits
        })
      )

      const described = yield* decodeDescribed(
        yield* spawner.string(ChildProcess.make('bun', [bundleFile, '--kitman-describe'], { cwd: out }))
      )

      const [own] = described.kits

      return {
        bundle: yield* fs.readFileString(bundleFile),
        declarations: {
          loops: own.loops,
          agents: {},
          carried: [
            {
              name,
              version,
              setup: '0'.repeat(64),
              loops: own.loops.flatMap(loop =>
                RuntimeType.isJsonObject(loop) && RuntimeType.isString(loop.id) ? [loop.id] : []
              ),
              agents: []
            }
          ]
        }
      } satisfies BuiltKit
    })
  )

type KitFixture = {
  readonly id: string
  readonly name: string
  readonly version: string
  readonly kit: BuiltKit
  readonly source?: 'npm' | 'deploy'
  readonly pinned?: string
  readonly number?: number
  /** An npm install the worker has not resolved a version for yet. */
  readonly unresolved?: boolean
  /** A version no Kit holds any more, or a dev build, which only its Runs still pin. */
  readonly detached?: 'removed' | 'dev'
}

const install = (fixture: KitFixture) =>
  Effect.gen(function* () {
    const source = fixture.source ?? 'npm'
    const declarations = yield* toJson(fixture.kit.declarations)

    yield* sql(
      `INSERT INTO kit_bundles (digest, bundle) VALUES (encode(sha256(convert_to($1, 'UTF8')), 'hex'), convert_to($1, 'UTF8'))
       ON CONFLICT DO NOTHING`,
      [fixture.kit.bundle]
    )

    if (fixture.detached === undefined)
      yield* sql(
        `INSERT INTO kits (id, workspace_id, name, layer, source, pinned_version) VALUES ($1, $2, $3, 'workspace', $4, $5)`,
        [fixture.id, workspace, fixture.name, source, fixture.pinned ?? null]
      )

    if (fixture.unresolved === true) return

    yield* sql(
      `INSERT INTO kit_versions (id, kit_id, workspace_id, number, bundle_digest, declarations_json, protocol_version, clean,
         npm_name, npm_version, deployed_by_actor_type, deployed_by_actor_id, deployed_for_user_id, deployed_at, status)
       VALUES ($1, $2, $3, $9, encode(sha256(convert_to($4, 'UTF8')), 'hex'), $5, 1, true, $6, $7, 'user', 'ada', 'ada', now(), $8)`,
      [
        `version-${fixture.id}`,
        fixture.detached === undefined ? fixture.id : null,
        fixture.detached === undefined ? null : workspace,
        fixture.kit.bundle,
        declarations,
        source === 'npm' && fixture.detached === undefined ? fixture.name : null,
        source === 'npm' && fixture.detached === undefined ? fixture.version : null,
        fixture.detached ?? 'current',
        fixture.number ?? 7
      ]
    )
  })

type RunFixture = {
  readonly id: string
  readonly status: string
  readonly loop?: string
  readonly version?: string
  readonly paused?: boolean
  readonly program?: boolean
  readonly closed?: boolean
  readonly branch?: string
  readonly parent?: { readonly id: string; readonly deferred: string }
  readonly minutesAgo?: number
  readonly input?: JsonValue
  readonly inputSources?: JsonValue
}

const run = (fixture: RunFixture) =>
  Effect.gen(function* () {
    const input = fixture.input === undefined ? null : yield* toJson(fixture.input)
    const inputSources = fixture.inputSources === undefined ? null : yield* toJson(fixture.inputSources)

    yield* sql(
      `INSERT INTO runs (id, workspace_id, loop_id, status, trigger_json, state_json, kit_version_id, kit_bundle_digest,
       paused_at, latest_closure_json, branch, parent_run_id, parent_deferred_name, created_at, input_json,
       input_sources_json, resource_version, claimable)
     SELECT $1, $2, $3, $4, '{}', '{}', version.id, CASE WHEN $5 THEN version.bundle_digest END, CASE WHEN $6 THEN now() END,
       CASE WHEN $7 THEN '{"reason":"closed"}'::jsonb END, $8, $9, $10, now() - make_interval(mins => $11), $12, $13, 1, false
     FROM kit_versions AS version WHERE version.id = $14`,
      [
        fixture.id,
        workspace,
        fixture.loop ?? 'build',
        fixture.status,
        fixture.program !== false,
        fixture.paused === true,
        fixture.closed === true,
        fixture.branch ?? null,
        fixture.parent?.id ?? null,
        fixture.parent?.deferred ?? null,
        fixture.minutesAgo ?? 0,
        input,
        inputSources,
        fixture.version ?? 'version-team-kit'
      ]
    )
  })

const journaled = (runId: string, name: string, exit: JsonValue) =>
  Effect.flatMap(toJson(exit), json =>
    sql(`INSERT INTO run_journal_deferreds (run_id, name, exit_json) VALUES ($1, $2, $3)`, [runId, name, json])
  )

const reset = sql('TRUNCATE runs, kit_versions, kits, kit_bundles, organizations CASCADE')

const releaseDefaultingToProjectName = {
  id: 'release',
  input: { type: 'object', properties: { scheme: { type: 'string', default: 'project-name' } } }
}

const shortDigest = (bundle: string) => new Bun.CryptoHasher('sha256').update(bundle).digest('hex').slice(0, 12)

const publishNestingProjectName = {
  id: 'publish',
  input: {
    type: 'object',
    properties: { release: { type: 'object', properties: { scheme: { type: 'string', default: 'project-name' } } } }
  }
}

const teamKit = (loops: readonly JsonValue[] = []): BuiltKit => ({
  bundle: '// loops/build.ts\nexport const loop = { id: "build" }',
  declarations: {
    loops,
    agents: {},
    carried: [{ name: 'team-kit', version: '1.2.3', setup: '0'.repeat(64), loops: [], agents: [] }]
  }
})

const seed = (loops?: readonly JsonValue[]) =>
  Effect.gen(function* () {
    yield* reset
    yield* sql(`INSERT INTO organizations (id, name, slug, created_at) VALUES ($1, 'Cutover', $1, now())`, [workspace])
    yield* install({ id: 'team-kit', name: 'team-kit', version: '1.2.3', kit: teamKit(loops) })
  })

const teamKitLabel = (number = 7) =>
  `Kit team-kit 1.2.3 (deployment ${number}, bundle ${shortDigest(teamKit().bundle)})`

const unsettledFixtures: readonly RunFixture[] = [
  { id: 'run-pending', status: 'pending' },
  { id: 'run-running', status: 'running' },
  { id: 'run-blocked', status: 'blocked' },
  { id: 'run-paused', status: 'running', paused: true }
]

const scratch = Layer.merge(databaseBefore('99999999999999_all'), BunServices.layer)

contract('db:mission-cutover-check', () => {
  layer(scratch, { timeout: 300_000 })(it => {
    it.effect('exits non-zero for each unsettled Run alone, listing its Loop, Kit and version', () =>
      Effect.forEach(
        unsettledFixtures,
        fixture =>
          Effect.gen(function* () {
            yield* seed()
            yield* run(fixture)

            const { exitCode, lines } = yield* command()

            expect(exitCode).toBe(1)
            expect(lines.slice(0, 2)).toEqual([
              'Unsettled Runs: 1; cancel them or let them settle',
              `  ${fixture.id} ${fixture.paused === true ? 'paused (running)' : fixture.status} in Workspace ${workspace}: Loop build, ${teamKitLabel()}`
            ])
          }),
        { discard: true }
      )
    )

    it.effect(
      'names the Kit of a Run pinned to a removed or a dev version from the build it pinned, by its deployment',
      () =>
        Effect.gen(function* () {
          yield* seed()
          yield* install({
            id: 'gone',
            name: 'gone',
            version: '0.0.0',
            kit: teamKit(),
            source: 'deploy',
            detached: 'removed',
            number: 3
          })
          yield* install({
            id: 'draft',
            name: 'draft',
            version: '0.0.0',
            kit: teamKit(),
            source: 'deploy',
            detached: 'dev',
            number: 4
          })
          yield* run({ id: 'run-removed', status: 'running', version: 'version-gone', minutesAgo: 2 })
          yield* run({ id: 'run-dev', status: 'running', version: 'version-draft', minutesAgo: 1 })

          const { exitCode, lines } = yield* command()

          expect(exitCode).toBe(1)
          expect(lines.slice(1, 3)).toEqual([
            `  run-removed running in Workspace ${workspace}: Loop build, ${teamKitLabel(3)}`,
            `  run-dev running in Workspace ${workspace}: Loop build, ${teamKitLabel(4)}`
          ])
        })
    )

    it.effect('exits zero when only a failed and a canceled retryable Run are listed, as retry candidates', () =>
      Effect.gen(function* () {
        yield* seed()
        yield* run({ id: 'run-failed', status: 'failed', minutesAgo: 6 })
        yield* run({ id: 'run-canceled', status: 'canceled', minutesAgo: 5 })
        yield* run({ id: 'run-completed', status: 'completed', minutesAgo: 4 })
        yield* run({ id: 'run-expired', status: 'expired', minutesAgo: 3 })
        yield* run({ id: 'run-closed', status: 'failed', closed: true, minutesAgo: 2 })
        yield* run({ id: 'run-not-a-program', status: 'failed', program: false, minutesAgo: 1 })

        const { exitCode, lines } = yield* command()

        expect(exitCode).toBe(0)
        expect(lines.slice(0, 4)).toEqual([
          'Unsettled Runs: 0; cancel them or let them settle',
          'Retry candidates: 2; they will not be retryable after the cutover',
          `  run-failed failed in Workspace ${workspace}: Loop build, ${teamKitLabel()}`,
          `  run-canceled canceled in Workspace ${workspace}: Loop build, ${teamKitLabel()}`
        ])
      })
    )

    it.effect(
      'leaves out a Run whose branch another Run took, and a parent whose unfinished Child Run cannot resume',
      () =>
        Effect.gen(function* () {
          yield* seed()
          yield* run({ id: 'run-older', status: 'failed', branch: 'feature/a', minutesAgo: 9 })
          yield* run({ id: 'run-newer', status: 'failed', branch: 'feature/a', minutesAgo: 8 })
          yield* run({ id: 'run-parent', status: 'failed', minutesAgo: 7 })
          yield* run({
            id: 'run-child',
            status: 'failed',
            closed: true,
            parent: { id: 'run-parent', deferred: 'call/child' },
            minutesAgo: 6
          })
          yield* run({ id: 'run-done-parent', status: 'canceled', minutesAgo: 5 })
          yield* run({
            id: 'run-done-child',
            status: 'failed',
            closed: true,
            parent: { id: 'run-done-parent', deferred: 'call/done' },
            minutesAgo: 4
          })
          yield* journaled('run-done-parent', 'call/done', journalSuccess(null))
          yield* run({ id: 'run-first-parent', status: 'failed', minutesAgo: 3 })
          yield* run({
            id: 'run-loser',
            status: 'canceled',
            closed: true,
            parent: { id: 'run-first-parent', deferred: 'call/loser' },
            minutesAgo: 2
          })
          yield* journaled(
            'run-first-parent',
            'first/race',
            journalSuccess({
              winner: 'a',
              stopped: [{ entry: 'b', launches: [{ deferredName: 'call/loser' }] }],
              kept: []
            })
          )

          const { exitCode, lines } = yield* command()

          expect(exitCode).toBe(0)
          expect(lines.slice(1, 5)).toEqual([
            'Retry candidates: 3; they will not be retryable after the cutover',
            `  run-newer failed in Workspace ${workspace}: Loop build, ${teamKitLabel()}`,
            `  run-done-parent canceled in Workspace ${workspace}: Loop build, ${teamKitLabel()}`,
            `  run-first-parent failed in Workspace ${workspace}: Loop build, ${teamKitLabel()}`
          ])
        })
    )

    it.effect(
      'lists installed Kits whose own Loops read a project field, name project-name or bind project-update, never the shipped install',
      () =>
        Effect.gen(function* () {
          const [clean, readsProject, namesScheme, bindsUpdate] = yield* Effect.all([
            buildKit('clean', 'clean', '1.0.0'),
            buildKit('reads-project', 'reads-project', '2.0.0'),
            buildKit('names-scheme', 'names-scheme', '3.0.0'),
            buildKit('binds-update', 'binds-update', '4.0.0')
          ])

          expect(clean.bundle).toContain('project-name')

          yield* seed()
          yield* install({ id: 'clean', name: 'clean', version: '1.0.0', kit: clean })
          yield* install({ id: 'reads-project', name: 'reads-project', version: '2.0.0', kit: readsProject })
          yield* install({ id: 'names-scheme', name: 'names-scheme', version: '3.0.0', kit: namesScheme })
          yield* install({ id: 'binds-update', name: 'binds-update', version: '4.0.0', kit: bindsUpdate })
          yield* install({
            id: 'shipped',
            name: '@kitman-sh/software-engineering',
            version: '0.61.0',
            kit: readsProject,
            pinned: '0.61.0'
          })

          const { exitCode, lines } = yield* command()

          expect(exitCode).toBe(0)
          expect(lines.slice(2)).toEqual([
            'Installed Kits reading a project field, naming project-name, binding project-update or declaring read_project: 3',
            `  binds-update 4.0.0 (deployment 7) in Workspace ${workspace}: binds project-update`,
            `  names-scheme 3.0.0 (deployment 7) in Workspace ${workspace}: names project-name`,
            `  reads-project 2.0.0 (deployment 7) in Workspace ${workspace}: reads a project field`,
            'Installs of @kitman-sh/software-engineering by version: 1',
            '  0.61.0: 1 install, 1 pinned',
            `  pinned to 0.61.0 in Workspace ${workspace}`
          ])
        })
    )

    it.effect('counts a shipped install with no resolved version among the shipped versions, with its pin', () =>
      Effect.gen(function* () {
        yield* seed()
        yield* install({
          id: 'shipped',
          name: '@kitman-sh/software-engineering',
          version: '0.60.0',
          kit: teamKit(),
          pinned: '0.60.0',
          unresolved: true
        })

        const { lines } = yield* command()

        expect(lines.slice(3)).toEqual([
          'Installs of @kitman-sh/software-engineering by version: 1',
          '  not resolved yet: 1 install, 1 pinned',
          `  pinned to 0.60.0 in Workspace ${workspace}`
        ])
      })
    )

    it.effect('reads each version its own declarations, though versions share their bundle', () =>
      Effect.gen(function* () {
        yield* seed()
        yield* install({ id: 'plain', name: 'plain', version: '1.0.0', kit: teamKit([{ id: 'digest' }]) })
        yield* install({
          id: 'offers-update',
          name: 'offers-update',
          version: '1.0.0',
          kit: teamKit([{ id: 'digest', offers: [{ id: 'u', title: 'Update', loop: 'project-update' }] }])
        })

        const { lines } = yield* command()

        expect(lines.slice(2, 4)).toEqual([
          'Installed Kits reading a project field, naming project-name, binding project-update or declaring read_project: 1',
          `  offers-update 1.0.0 (deployment 7) in Workspace ${workspace}: binds project-update`
        ])
      })
    )

    it.effect("lists a deployed Kit that keeps the shipped Kit's name, which is not the shipped install", () =>
      Effect.gen(function* () {
        const fork = yield* buildKit('reads-project', '@kitman-sh/software-engineering', '0.61.0')

        yield* seed()
        yield* install({
          id: 'fork',
          name: '@kitman-sh/software-engineering',
          version: '0.61.0',
          kit: fork,
          source: 'deploy'
        })

        const { lines } = yield* command()

        expect(lines.slice(2, 4)).toEqual([
          'Installed Kits reading a project field, naming project-name, binding project-update or declaring read_project: 1',
          `  @kitman-sh/software-engineering 0.61.0 (deployment 7) in Workspace ${workspace}: reads a project field`
        ])
      })
    )

    it.effect(
      'with --scope version, lists the Runs whose input, input layer or pinned default names project-name, and nothing else',
      () =>
        Effect.gen(function* () {
          yield* seed([releaseDefaultingToProjectName, publishNestingProjectName])
          yield* run({
            id: 'run-release-project-layer',
            status: 'blocked',
            loop: 'release',
            paused: true,
            minutesAgo: 3,
            input: { scheme: 'project-name' },
            inputSources: [{ field: 'scheme', layer: 'project', when: 'milestone' }]
          })
          yield* run({
            id: 'run-release-schema-default',
            status: 'blocked',
            loop: 'release',
            paused: true,
            minutesAgo: 2,
            input: {},
            inputSources: [{ field: 'scheme', layer: 'schema' }]
          })
          yield* run({
            id: 'run-publish-nested-default',
            status: 'running',
            loop: 'publish',
            minutesAgo: 9,
            input: { release: {} },
            inputSources: [{ field: 'release', layer: 'run' }]
          })
          yield* run({ id: 'run-release-before-sources', status: 'running', loop: 'release', minutesAgo: 8, input: {} })
          yield* run({
            id: 'run-release-overridden-before-sources',
            status: 'running',
            loop: 'release',
            minutesAgo: 7,
            input: { scheme: 'semver' }
          })
          yield* run({
            id: 'run-release-overridden',
            status: 'running',
            loop: 'release',
            minutesAgo: 6,
            input: { scheme: 'semver' },
            inputSources: [{ field: 'scheme', layer: 'run' }]
          })
          yield* run({
            id: 'run-build',
            status: 'running',
            minutesAgo: 1,
            input: { goal: 'project-nameish' },
            inputSources: [{ field: 'goal', layer: 'project', when: 'project-name-check' }]
          })

          const scoped = yield* command(['--scope', 'version'])

          expect(scoped.exitCode).toBe(1)
          expect(scoped.lines.slice(0, 5)).toEqual([
            'Unsettled Runs naming project-name: 4; cancel them or let them settle',
            `  run-publish-nested-default running in Workspace ${workspace}: Loop publish, ${teamKitLabel()}`,
            `  run-release-before-sources running in Workspace ${workspace}: Loop release, ${teamKitLabel()}`,
            `  run-release-project-layer paused (blocked) in Workspace ${workspace}: Loop release, ${teamKitLabel()}`,
            `  run-release-schema-default paused (blocked) in Workspace ${workspace}: Loop release, ${teamKitLabel()}`
          ])
          expect((yield* command()).lines[0]).toBe('Unsettled Runs: 7; cancel them or let them settle')
        })
    )

    it.effect('refuses any other argument', () =>
      Effect.gen(function* () {
        expect((yield* command(['--scope', 'all'])).exitCode).not.toBe(0)
        expect((yield* command(['extra'])).exitCode).not.toBe(0)
      })
    )
  })
})

describe('kitCarriesProject', () => {
  const own = (source: string) =>
    `// node_modules/@kitman-sh/sdk/src/loop/version-scheme.ts\nconst s = "project-name"\n// loops/own.ts\n${source}`

  it.each([
    'context.project',
    'context.project?.name',
    "context['project']",
    'const { project: mission } = context',
    "'project' in context",
    'input.projectId'
  ])('reads a project field in %s', source => {
    expect(kitCarriesProject(own(source), {})).toEqual(['reads a project field'])
  })

  it('reads nothing from dependencies, and no prose', () => {
    expect(loopSource(own('const a = 1'), {})).toBe('// loops/own.ts\nconst a = 1')
    expect(kitCarriesProject(own('const text = "Plan the project. Then ship project-nameish things"'), {})).toEqual([])
  })

  it('reads a Loop declaring read_project', () => {
    const declarations = { loops: [{ id: 'standup', capabilities: ['read_project', 'agent_work'] }] }

    expect(kitCarriesProject('', declarations)).toEqual(['declares read_project'])
  })

  it('reads a declared Input field named for a project', () => {
    const declarations = { loops: [{ id: 'standup', input: { type: 'object', properties: { projectId: {} } } }] }

    expect(kitCarriesProject('', declarations)).toEqual(['reads a project field'])
  })

  const extending = (extendedLoops: readonly string[]) => ({
    loops: [
      { id: 'own' },
      ...extendedLoops.map(id => ({
        id,
        offers: [{ id: 'u', title: 'Update', loop: 'project-update' }],
        outline: [{ kind: 'end', at: `node_modules/@acme/kit/loops/${id}.ts:9` }]
      }))
    ],
    carried: [
      { name: 'own-kit', version: '1.0.0', loops: ['own'] },
      { name: '@acme/kit', version: '2.0.0', loops: extendedLoops }
    ]
  })

  const extendedBundle = [
    '// node_modules/@acme/kit/loops/standup.ts',
    'const read = input => input.projectId',
    '// node_modules/@acme/kit/loops/overridden.ts',
    'const scheme = "project-name"',
    '// loops/own.ts',
    'const a = 1'
  ].join('\n')

  it('reads the winning Loops a Kit takes from a Kit it extends, source and declarations', () => {
    expect(kitCarriesProject(extendedBundle, extending(['standup']))).toEqual([
      'reads a project field',
      'binds project-update'
    ])
  })

  it('reads nothing of a Kit it extends whose Loops it overrides', () => {
    expect(kitCarriesProject(extendedBundle, extending([]))).toEqual([])
  })
})
