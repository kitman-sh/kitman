import * as BunServices from '@effect/platform-bun/BunServices'
import { PgClient } from '@effect/sql-pg'
import { describe, expect, it, layer } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { databaseBefore, migrationNamed, Migrations } from './migration-test-support'
import {
  configCandidates,
  freezeRepositorySettings,
  gitRepositoryProbe,
  repositoryConfigCutoverCheck,
  repositoryConfigDrafts,
  thawRepositorySettings,
  type BaseFiles,
  type CutoverBinding,
  type DeclaredProfile,
  type RepositoryProbe
} from './repository-config-cutover'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const migration = await Effect.runPromise(migrationNamed('repository_profile_cutover'))

const noFiles: BaseFiles = { config: undefined, deployScript: false, checkServices: undefined }

const nothingDeclared: DeclaredProfile = { checks: [], commands: [], constraints: [], network: [], services: [] }

/** A merged kitman.config.ts at the repository's root that declares `declared`. */
const configDeclaring = (declared: Partial<DeclaredProfile>): BaseFiles => ({
  ...noFiles,
  config: { file: 'kitman.config.ts', declared: { ...nothingDeclared, ...declared } }
})

/** A probe that answers each RepoBinding from `files` by id, and none for the rest. */
const probeOf =
  (files: Readonly<Record<string, BaseFiles>>): RepositoryProbe =>
  binding =>
    Effect.succeed(files[binding.id] ?? noFiles)

const seed = Effect.gen(function* () {
  const sql = yield* PgClient.PgClient

  yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES ('acme', 'Acme', 'acme', now())`
  yield* sql`INSERT INTO teams (id, name, organization_id, created_at) VALUES ('eng', 'Engineering', 'acme', now())`
  yield* sql`INSERT INTO repo_bindings (id, workspace_id, team_id, provider, host, owner, name, path_prefix, default_target_branch) VALUES
    ('api', 'acme', 'eng', 'gitlab', 'gitlab.com', 'acme', 'api', NULL, 'main'),
    ('web', 'acme', 'eng', 'gitlab', 'gitlab.com', 'acme', 'mono', 'apps/web', 'main'),
    ('docs', 'acme', 'eng', 'gitlab', 'gitlab.com', 'acme', 'docs', NULL, 'main'),
    ('merged', 'acme', 'eng', 'gitlab', 'gitlab.com', 'acme', 'merged', NULL, 'main')`
  yield* sql`INSERT INTO approved_verifications (id, workspace_id, team_id, repo_binding_id, name, command, working_directory, pipeline, reads_target, kind, approved_by_user_id) VALUES
    ('api-test', 'acme', 'eng', 'api', 'test', 'bun run test', NULL, false, false, 'check', 'ada'),
    ('api-history', 'acme', 'eng', 'api', 'migration-history', 'bun run test:history', NULL, false, true, 'check', 'ada'),
    ('api-after-merge', 'acme', 'eng', 'api', 'after-merge', 'bun run db:rebase -- --target', NULL, false, false, 'command', 'ada'),
    ('web-lint', 'acme', 'eng', 'web', 'lint', 'bun run lint', 'apps/web', false, false, 'check', 'ada'),
    ('web-root', 'acme', 'eng', 'web', 'typecheck', 'bun run typecheck', NULL, false, false, 'check', 'ada'),
    ('merged-test', 'acme', 'eng', 'merged', 'test', 'bun test', NULL, false, false, 'check', 'ada')`
  yield* sql`INSERT INTO standing_constraints (id, workspace_id, team_id, repo_binding_id, text, added_by_user_id) VALUES
    ('api-generated', 'acme', 'eng', 'api', 'Never edit generated files by hand', 'ada')`
  yield* sql`INSERT INTO network_hosts (id, workspace_id, team_id, repo_binding_id, host, added_by_actor_type, added_by_actor_id, added_at) VALUES
    ('api-registry', 'acme', NULL, 'api', 'registry.example.com', 'human', 'ada', now()),
    ('eng-registry', 'acme', 'eng', NULL, 'npm.example.com', 'human', 'ada', now())`
})

contract('repository config cutover', () => {
  layer(databaseBefore(migration), { timeout: 120_000 })(it => {
    it.effect(
      'lists each RepoBinding whose records or files no merged kitman.config.ts says, until its config is merged',
      () =>
        Effect.gen(function* () {
          yield* seed

          const files = {
            merged: configDeclaring({ checks: ['test'] }),
            docs: { ...noFiles, deployScript: true }
          }

          const before = yield* repositoryConfigCutoverCheck(probeOf(files))

          expect(before.ok).toBe(false)
          expect(before.lines).toEqual([
            'RepoBindings with records no merged kitman.config.ts says: 3; write theirs with db:repository-config-drafts and merge it',
            '  api in Workspace acme: gitlab.com/acme/api on main: 2 checks, 1 command, 1 constraint, 1 network host',
            '  docs in Workspace acme: gitlab.com/acme/docs on main: .kitman/deploy',
            '  web in Workspace acme: gitlab.com/acme/mono at apps/web on main: 2 checks',
            'Repository settings writes: open; once nothing is listed, run the check with --freeze'
          ])

          const partly = yield* repositoryConfigCutoverCheck(
            probeOf({
              merged: configDeclaring({}),
              api: configDeclaring({
                checks: ['test', 'migration-history'],
                commands: ['after-merge'],
                constraints: ['Never edit generated files by hand'],
                network: ['registry.example.com']
              }),
              web: configDeclaring({ checks: ['lint'] }),
              docs: { ...configDeclaring({}), deployScript: true, checkServices: '{ "services": ["postgres"] }' }
            })
          )

          expect(partly.lines).toEqual([
            'RepoBindings with records no merged kitman.config.ts says: 3; write theirs with db:repository-config-drafts and merge it',
            '  docs in Workspace acme: gitlab.com/acme/docs on main: .kitman/checks.json, .kitman/deploy',
            '  merged in Workspace acme: gitlab.com/acme/merged on main: 1 check',
            '  web in Workspace acme: gitlab.com/acme/mono at apps/web on main: 1 check',
            'Repository settings writes: open; once nothing is listed, run the check with --freeze'
          ])

          const invalid = yield* repositoryConfigCutoverCheck(
            probeOf({
              ...files,
              merged: { ...noFiles, config: { file: 'kitman.config.ts', invalid: 'it throws' } },
              api: configDeclaring({ checks: ['test', 'migration-history'] })
            })
          )

          expect(invalid.lines).toContain(
            '  merged in Workspace acme: gitlab.com/acme/merged on main: 1 check; kitman.config.ts does not evaluate: it throws'
          )
          expect(invalid.lines).toContain(
            '  api in Workspace acme: gitlab.com/acme/api on main: 1 command, 1 constraint, 1 network host'
          )

          const unreadableOrInvalid = (docs: BaseFiles) =>
            Effect.map(repositoryConfigCutoverCheck(probeOf({ ...files, docs })), check =>
              check.lines.filter(line => line.startsWith('  docs '))
            )

          // A base that holds nothing Kitman knows of is listed while it cannot be read or its config does not evaluate.
          expect(yield* unreadableOrInvalid({ unreadable: 'Repository not found' })).toEqual([
            '  docs in Workspace acme: gitlab.com/acme/docs on main: base unreadable (Repository not found)'
          ])
          expect(
            yield* unreadableOrInvalid({ ...noFiles, config: { file: 'kitman.config.ts', invalid: 'it throws' } })
          ).toEqual([
            '  docs in Workspace acme: gitlab.com/acme/docs on main: kitman.config.ts does not evaluate: it throws'
          ])

          const allMerged = probeOf({
            merged: configDeclaring({ checks: ['test'] }),
            api: configDeclaring({
              checks: ['test', 'migration-history'],
              commands: ['after-merge'],
              constraints: ['Never edit generated files by hand'],
              network: ['registry.example.com']
            }),
            web: configDeclaring({ checks: ['lint', 'typecheck'] }),
            docs: { ...configDeclaring({ commands: ['deploy'] }), deployScript: true }
          })

          const none =
            'RepoBindings with records no merged kitman.config.ts says: 0; write theirs with db:repository-config-drafts and merge it'

          expect(yield* repositoryConfigCutoverCheck(allMerged)).toEqual({
            ok: false,
            lines: [none, 'Repository settings writes: open; once nothing is listed, run the check with --freeze']
          })

          yield* freezeRepositorySettings

          expect(yield* repositoryConfigCutoverCheck(allMerged)).toEqual({
            ok: true,
            lines: [none, 'Repository settings writes: frozen until the cutover migration drops them']
          })

          yield* thawRepositorySettings

          expect((yield* repositoryConfigCutoverCheck(allMerged)).ok).toBe(false)
        }).pipe(Effect.provide(BunServices.layer))
    )

    it.effect(
      "refuses every write to a repository's records once frozen, and keeps a Team's network hosts writable",
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const refused = <A, E, R>(write: Effect.Effect<A, E, R>) => Effect.map(Effect.exit(write), Exit.isFailure)

          yield* freezeRepositorySettings
          // A second freeze, as a rerun of the check with --freeze makes, keeps it.
          yield* freezeRepositorySettings

          expect(
            yield* Effect.all([
              refused(sql`INSERT INTO approved_verifications (id, workspace_id, team_id, repo_binding_id, name, command, working_directory, pipeline, reads_target, kind, approved_by_user_id) VALUES
              ('api-late', 'acme', 'eng', 'api', 'late', 'bun run late', NULL, false, false, 'check', 'ada')`),
              refused(sql`UPDATE approved_verifications SET command = 'bun run other' WHERE id = 'api-test'`),
              refused(sql`DELETE FROM standing_constraints WHERE id = 'api-generated'`),
              refused(sql`INSERT INTO standing_constraints (id, workspace_id, team_id, repo_binding_id, text, added_by_user_id) VALUES
              ('api-late', 'acme', 'eng', 'api', 'Late', 'ada')`),
              refused(sql`INSERT INTO network_hosts (id, workspace_id, team_id, repo_binding_id, host, added_by_actor_type, added_by_actor_id, added_at) VALUES
              ('api-late', 'acme', NULL, 'api', 'late.example.com', 'human', 'ada', now())`),
              refused(sql`UPDATE network_hosts SET repo_binding_id = 'api', team_id = NULL WHERE id = 'eng-registry'`),
              refused(sql`DELETE FROM network_hosts WHERE id = 'api-registry'`)
            ])
          ).toEqual([true, true, true, true, true, true, true])

          yield* sql`INSERT INTO network_hosts (id, workspace_id, team_id, repo_binding_id, host, added_by_actor_type, added_by_actor_id, added_at) VALUES
          ('eng-late', 'acme', 'eng', NULL, 'late.example.com', 'human', 'ada', now())`
          yield* sql`DELETE FROM network_hosts WHERE id = 'eng-late'`

          yield* thawRepositorySettings

          yield* sql`UPDATE approved_verifications SET command = 'bun run test' WHERE id = 'api-test'`
        })
    )

    it.effect("drafts each such RepoBinding's kitman.config.ts from its records and the files at its base", () =>
      Effect.gen(function* () {
        const drafts = yield* repositoryConfigDrafts(
          probeOf({
            api: {
              ...noFiles,
              deployScript: true,
              checkServices: '{ "services": ["postgres"], "checks": ["test"] }'
            },
            merged: configDeclaring({ checks: ['test'] }),
            docs: { unreadable: 'Repository not found' }
          })
        )

        expect(drafts.map(draft => draft.file)).toEqual([
          'acme/gitlab.com/acme/api/kitman.config.ts',
          'acme/gitlab.com/acme/mono/apps/web/kitman.config.ts'
        ])

        expect(drafts[0]?.source).toBe(
          [
            '// Drafted from what Kitman held for RepoBinding api. Review it, then merge it to main.',
            "import { defineRepository } from '@kitman-sh/sdk/repository'",
            '',
            'export default defineRepository({',
            '  checks: {',
            '    "migration-history": { command: "bun run test:history", readsTarget: true },',
            '    test: "bun run test",',
            '  },',
            '  commands: {',
            '    "after-merge": "bun run db:rebase -- --target",',
            '    deploy: ".kitman/deploy",',
            '  },',
            '  constraints: [',
            '    "Never edit generated files by hand",',
            '  ],',
            '  network: [',
            '    "registry.example.com",',
            '  ],',
            '  sandbox: { services: [{ kind: \'postgres\', checks: ["test"] }] },',
            '})',
            ''
          ].join('\n')
        )

        expect(drafts[1]?.source).toContain('    lint: "bun run lint",')
        expect(drafts[1]?.source).toContain('    typecheck: { command: "bun run typecheck", directory: "../.." },')
      }).pipe(Effect.provide(BunServices.layer))
    )

    it.effect(
      'drafts only what a merged config leaves out, inside the directory whatever a Workspace named its repository',
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient

          yield* sql`INSERT INTO repo_bindings (id, workspace_id, team_id, provider, host, owner, name, path_prefix, default_target_branch) VALUES
          ('escape', 'acme', 'eng', 'generic_git', '..', '../../..', '.', NULL, 'main')`
          yield* sql`INSERT INTO approved_verifications (id, workspace_id, team_id, repo_binding_id, name, command, working_directory, pipeline, reads_target, kind, approved_by_user_id) VALUES
          ('escape-test', 'acme', 'eng', 'escape', 'test', 'bun test', NULL, false, false, 'check', 'ada')`

          const drafts = yield* repositoryConfigDrafts(
            probeOf({
              api: configDeclaring({ checks: ['test'], commands: ['after-merge'], network: ['registry.example.com'] }),
              web: configDeclaring({ checks: ['lint', 'typecheck'] }),
              merged: configDeclaring({ checks: ['test'] }),
              docs: configDeclaring({})
            })
          )

          expect(drafts.map(draft => draft.file)).toEqual([
            'acme/%2E%2E/..%2F..%2F../%2E/kitman.config.ts',
            'acme/gitlab.com/acme/api/kitman.config.ts'
          ])

          expect(drafts[1]?.source).toBe(
            [
              '// Drafted from what Kitman held for RepoBinding api. Review it, then merge it to main.',
              '// kitman.config.ts there does not say these yet; merge them into it.',
              "import { defineRepository } from '@kitman-sh/sdk/repository'",
              '',
              'export default defineRepository({',
              '  checks: {',
              '    "migration-history": { command: "bun run test:history", readsTarget: true },',
              '  },',
              '  constraints: [',
              '    "Never edit generated files by hand",',
              '  ],',
              '})',
              ''
            ].join('\n')
          )

          yield* sql`DELETE FROM approved_verifications WHERE repo_binding_id = 'escape'`
          yield* sql`DELETE FROM repo_bindings WHERE id = 'escape'`
        }).pipe(Effect.provide(BunServices.layer))
    )

    it.effect(
      "drops the records' tables and repository network hosts, keeps Team hosts, and the check then reads only files",
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient

          // Frozen through the deploy, as the runbook leaves it.
          yield* freezeRepositorySettings
          yield* (yield* Migrations).apply(migration)

          expect(
            yield* sql`SELECT count(*)::int AS left FROM pg_proc WHERE proname = 'kitman_repository_settings_frozen'`
          ).toEqual([{ left: 0 }])
          yield* freezeRepositorySettings
          yield* thawRepositorySettings

          expect(yield* sql`SELECT id, team_id FROM network_hosts ORDER BY id`).toEqual([
            { id: 'eng-registry', team_id: 'eng' }
          ])
          expect(
            yield* sql`SELECT to_regclass('approved_verifications') IS NULL AS checks, to_regclass('standing_constraints') IS NULL AS constraints`
          ).toEqual([{ checks: true, constraints: true }])

          const after = yield* repositoryConfigCutoverCheck(probeOf({ docs: { ...noFiles, deployScript: true } }))

          expect(after.lines).toEqual([
            'RepoBindings with records no merged kitman.config.ts says: 1; write theirs with db:repository-config-drafts and merge it',
            '  docs in Workspace acme: gitlab.com/acme/docs on main: .kitman/deploy',
            'Repository settings writes: none, the cutover migration dropped them'
          ])
        }).pipe(Effect.provide(BunServices.layer))
    )
  })
})

const git = (cwd: string, args: readonly string[]) =>
  Effect.flatMap(ChildProcessSpawner.ChildProcessSpawner, spawner =>
    spawner.string(ChildProcess.make('git', args, { cwd, extendEnv: true, env: { GIT_CONFIG_NOSYSTEM: '1' } }))
  )

const binding = (repositoryUrl: string, pathPrefix: string | null): CutoverBinding => ({
  id: 'repo',
  workspaceId: 'acme',
  provider: 'generic_git',
  host: 'example.test',
  owner: 'acme',
  name: 'repo',
  repositoryUrl,
  pathPrefix,
  defaultTargetBranch: 'main'
})

describe('gitRepositoryProbe', () => {
  it.effect(
    "reads the base branch's nearest repository config, skipping a Kit's, and its .kitman files",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const repo = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-probe-' })

          yield* git(repo, ['init', '--quiet', '--initial-branch', 'main'])
          yield* fs.makeDirectory(path.join(repo, 'kits/own'), { recursive: true })
          yield* fs.makeDirectory(path.join(repo, '.kitman'))
          yield* fs.writeFileString(
            path.join(repo, 'kitman.config.ts'),
            "export default defineRepository({ checks: { test: 'bun test' } })\n"
          )
          yield* fs.writeFileString(path.join(repo, 'kits/own/kitman.config.ts'), 'export default defineKit({})\n')
          yield* fs.writeFileString(path.join(repo, '.kitman/deploy'), '#!/bin/sh\n')
          yield* fs.chmod(path.join(repo, '.kitman/deploy'), 0o755)
          yield* fs.writeFileString(path.join(repo, '.kitman/checks.json'), '{ "services": ["postgres"] }')
          yield* git(repo, ['add', '.'])
          yield* git(repo, ['-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '--quiet', '-m', 'init'])

          const declared = { checks: ['test'], commands: [], constraints: [], network: [], services: [] }

          const probe = yield* gitRepositoryProbe((checkout, file) =>
            Effect.flatMap(FileSystem.FileSystem, fs => fs.readFileString(path.join(checkout, file))).pipe(
              Effect.mapError(error => error.message),
              Effect.flatMap(source =>
                source.includes("test: 'bun test'") ? Effect.succeed(declared) : Effect.fail('no test')
              )
            )
          )

          const url = `file://${repo}`

          expect(yield* probe(binding(url, 'kits/own'))).toEqual({
            config: { file: 'kitman.config.ts', declared },
            deployScript: true,
            checkServices: '{ "services": ["postgres"] }'
          })

          expect(yield* probe({ ...binding(url, null), defaultTargetBranch: 'gone' })).toHaveProperty('unreadable')
        })
      ).pipe(Effect.provide(BunServices.layer)),
    60_000
  )

  it.effect('names the kitman.config.ts files at and above a directory, nearest first', () =>
    Effect.map(Path.Path, path => {
      expect(configCandidates(path, 'apps/web')).toEqual([
        'apps/web/kitman.config.ts',
        'apps/kitman.config.ts',
        'kitman.config.ts'
      ])
      expect(configCandidates(path, '')).toEqual(['kitman.config.ts'])
    }).pipe(Effect.provide(BunServices.layer))
  )
})
