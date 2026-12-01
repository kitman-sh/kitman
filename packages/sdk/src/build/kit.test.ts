import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import { digestSha256 } from '@kitman/core/crypto'
import { SetupArchive } from '@kitman/core/kit-setup'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import * as Schema from 'effect/Schema'
import * as Stream from 'effect/Stream'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { fixture, kitBuildTimeout, runBundle, sdk } from './build.test-support'
import { buildKit, DeclarationsInvalid, type KitBuild } from './index'

/** The setup archive the build carries for `kit`, decoded. */
const archiveOf = (built: KitBuild, kit: string) => {
  const digest = built.declarations.carried?.find(carried => carried.name === kit)?.setup
  const archive = built.setupArchives.find(candidate => candidate.digest === digest)?.archive

  return archive === undefined
    ? Effect.void
    : Schema.decodeEffect(Schema.fromJsonString(SetupArchive))(new TextDecoder().decode(archive))
}

const run = (command: string, args: readonly string[], cwd: string) =>
  Effect.flatMap(ChildProcessSpawner.ChildProcessSpawner, spawner =>
    spawner.string(ChildProcess.make(command, args, { cwd }))
  ).pipe(Effect.map(output => output.trim()))

const git = (cwd: string, ...args: string[]) =>
  run(
    'git',
    ['-c', 'user.name=Kitman', '-c', 'user.email=kitman@example.com', '-c', 'commit.gpgsign=false', ...args],
    cwd
  )

/** The upstream-skills fixture as a git repository of two commits; returns its path and the first commit. */
const upstream = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const repository = path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-upstream-' }), 'skills')

  yield* fs.copy(path.join(yield* sdk, 'fixtures/kits/upstream-skills'), repository)
  yield* git(repository, 'init', '--quiet')
  yield* git(repository, 'add', '.')
  yield* git(repository, 'commit', '--quiet', '-m', 'Research')

  const first = yield* git(repository, 'rev-parse', 'HEAD')

  yield* fs.writeFileString(path.join(repository, 'skills/research/SKILL.md'), 'Changed after the named commit.\n')
  yield* git(repository, 'commit', '--quiet', '-am', 'Change research')

  return { repository, first }
})

/**
 * An npm registry on localhost serving the fixture `name` as `name`@1.0.0, with its integrity; its `package` entry is
 * a symlink to `linkedTo` when given.
 */
const registry = (name: string, linkedTo?: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const staging = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-npm-' })

    yield* linkedTo === undefined
      ? fs.copy(path.join(yield* sdk, 'fixtures/kits', name), path.join(staging, 'package'))
      : fs.symlink(linkedTo, path.join(staging, 'package'))
    yield* run('tar', ['-czf', 'package.tgz', 'package'], staging)

    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

    const server = yield* spawner.spawn(
      ChildProcess.make(
        'bun',
        [path.join(yield* sdk, 'fixtures/npm-registry.ts'), path.join(staging, 'package.tgz'), name],
        { stderr: 'inherit' }
      )
    )

    const listening = yield* server.stdout.pipe(Stream.decodeText, Stream.splitLines, Stream.runHead)

    const { port } = yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Struct({ port: Schema.Finite })))(
      Option.getOrElse(listening, () => '')
    )

    return `http://127.0.0.1:${port}`
  })

const setupConfig = (repository: string, commit: string) => `import { defineKit } from '@kitman-sh/sdk/loop'

export default defineKit({
  setup: {
    instructions: 'INSTRUCTIONS.md',
    skills: [
      {
        name: 'tone',
        policy: 'recommended',
        source: { kind: 'local_path', path: 'skills/tone' },
        appliesTo: { dependencies: ['effect', '@effect/*'], files: ['**/*.tf'] }
      },
      {
        name: 'research',
        policy: 'recommended',
        source: { kind: 'git', url: '${repository}', ref: '${commit}', path: 'skills/research' }
      },
      {
        name: 'review',
        policy: 'required',
        source: { kind: 'package', packageName: 'npm-skills', version: '1.0.0', path: 'skills/review' }
      }
    ],
    plugins: [{ name: 'lint', policy: 'recommended', sources: [{ kind: 'local_path', path: 'plugins/lint' }] }]
  }
})
`

const buildError = (name: string) => Effect.flip(Effect.flatMap(fixture('kits', name), buildKit))

describe('buildKit', () => {
  it.live(
    'refuses an Agent that names a tool capability Kitman does not know',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const directory = yield* fixture('kits', 'base')
        const config = yield* fs.readFileString(`${directory}/kitman.config.ts`)

        yield* fs.writeFileString(
          `${directory}/kitman.config.ts`,
          config.replace("checker: { instructions: 'Check the work.' }", "checker: { tools: ['webz'] }")
        )

        const error = yield* Effect.flip(buildKit(directory))

        expect(error).toBeInstanceOf(DeclarationsInvalid)
        expect(error).toMatchObject({
          reason: expect.stringContaining('"web" | "subagents" | "artifacts" | "browser"')
        })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    kitBuildTimeout
  )

  it.live(
    'copies every setup source into the setup archive: a local skill, a git skill at its commit, an npm skill, instructions and a plugin',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const directory = yield* fixture('kits', 'setup')
        const { repository, first } = yield* upstream
        const url = yield* registry('npm-skills')

        yield* fs.writeFileString(`${directory}/kitman.config.ts`, setupConfig(repository, first))
        yield* fs.makeDirectory(`${directory}/skills/tone/assets`)
        yield* fs.writeFile(
          `${directory}/skills/tone/assets/logo.png`,
          new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0xff])
        )

        const built = yield* buildKit(directory).pipe(
          Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({ NPM_CONFIG_REGISTRY: url }))
        )

        expect(built.declarations.carried).toEqual([
          { name: '@fixture/setup', version: '0.1.0', setup: expect.any(String), loops: [], agents: [] }
        ])
        expect(built.setupArchives.map(({ digest, archive }) => [digest, digestSha256(archive, 'hex')])).toEqual([
          [built.declarations.carried?.[0]?.setup, built.declarations.carried?.[0]?.setup]
        ])
        expect(yield* archiveOf(built, '@fixture/setup')).toEqual({
          setup: {
            instructions: 'instructions.md',
            skills: [
              {
                name: 'tone',
                policy: 'recommended',
                source: { kind: 'local_path', path: 'skills/tone' },
                appliesTo: { dependencies: ['effect', '@effect/*'], files: ['**/*.tf'] }
              },
              { name: 'research', policy: 'recommended', source: { kind: 'local_path', path: 'skills/research' } },
              { name: 'review', policy: 'required', source: { kind: 'local_path', path: 'skills/review' } }
            ],
            plugins: [{ name: 'lint', policy: 'recommended', sources: [{ kind: 'local_path', path: 'plugins/lint' }] }]
          },
          files: {
            'instructions.md': { utf8: 'Answer in plain words.\n' },
            'skills/tone/SKILL.md': { utf8: '---\nname: tone\ndescription: Keep a calm tone.\n---\n\nWrite calmly.\n' },
            'skills/tone/references/voice.md': { utf8: 'Short sentences.\n' },
            'skills/tone/assets/logo.png': { base64: 'iVBORwD/' },
            'skills/research/SKILL.md': {
              utf8: '---\nname: research\ndescription: Research before acting.\n---\n\nRead the sources first.\n'
            },
            'skills/research/LICENSE': { utf8: 'Upstream license.\n' },
            'skills/review/SKILL.md': {
              utf8: '---\nname: review\ndescription: Review the change.\n---\n\nCheck every line.\n'
            },
            'skills/review/LICENSE': { utf8: 'npm license.\n' },
            'plugins/lint/.claude-plugin/plugin.json': { utf8: '{ "name": "lint" }\n' },
            'plugins/lint/hooks/hooks.json': { utf8: '{ "hooks": {} }\n' }
          }
        })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    kitBuildTimeout
  )

  it.live(
    'refuses a git skill holding a symlink that leaves its repository',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const directory = yield* fixture('kits', 'setup')
        const { repository } = yield* upstream
        const outside = yield* fs.makeTempFileScoped({ prefix: 'kitman-host-' })

        yield* fs.writeFileString(outside, 'build host secret\n')
        yield* fs.symlink(outside, `${repository}/skills/research/leak.md`)
        yield* git(repository, 'add', '.')
        yield* git(repository, 'commit', '--quiet', '-m', 'Link out')
        yield* fs.writeFileString(
          `${directory}/kitman.config.ts`,
          setupConfig(repository, yield* git(repository, 'rev-parse', 'HEAD')).replace(
            /,\n      \{\n        name: 'review'[^]*?\n      \}\n/u,
            '\n'
          )
        )

        const error = yield* Effect.flip(buildKit(directory))

        expect(error).toBeInstanceOf(DeclarationsInvalid)
        expect(error.message).toContain('leak.md links outside its source')
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    kitBuildTimeout
  )

  it.live(
    'refuses a git skill whose directory is a symlink that leaves its repository',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const directory = yield* fixture('kits', 'setup')
        const { repository } = yield* upstream
        const outside = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-host-' })

        yield* fs.writeFileString(`${outside}/SKILL.md`, 'build host secret\n')
        yield* fs.remove(`${repository}/skills/research`, { recursive: true })
        yield* fs.symlink(outside, `${repository}/skills/research`)
        yield* git(repository, 'add', '-A')
        yield* git(repository, 'commit', '--quiet', '-m', 'Link out')
        yield* fs.writeFileString(
          `${directory}/kitman.config.ts`,
          setupConfig(repository, yield* git(repository, 'rev-parse', 'HEAD')).replace(
            /,\n      \{\n        name: 'review'[^]*?\n      \}\n/u,
            '\n'
          )
        )

        const error = yield* Effect.flip(buildKit(directory))

        expect(error).toBeInstanceOf(DeclarationsInvalid)
        expect(error.message).toContain('skills/research links outside its source')
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    kitBuildTimeout
  )

  it.live(
    'refuses an npm skill whose package entry is a symlink that leaves its tarball',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const directory = yield* fixture('kits', 'setup')
        const { repository, first } = yield* upstream
        const outside = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-host-' })

        yield* fs.makeDirectory(`${outside}/skills/review`, { recursive: true })
        yield* fs.writeFileString(`${outside}/skills/review/SKILL.md`, 'build host secret\n')
        const url = yield* registry('npm-skills', outside)

        yield* fs.writeFileString(`${directory}/kitman.config.ts`, setupConfig(repository, first))

        const error = yield* Effect.flip(
          buildKit(directory).pipe(
            Effect.provideService(
              ConfigProvider.ConfigProvider,
              ConfigProvider.fromUnknown({ NPM_CONFIG_REGISTRY: url })
            )
          )
        )

        expect(error).toBeInstanceOf(DeclarationsInvalid)
        expect(error.message).toContain('package links outside its source')
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    kitBuildTimeout
  )

  it.live(
    'builds in a Kit it extends, attributing its Loops and Agents to it, with its own setup archive',
    () =>
      Effect.gen(function* () {
        const built = yield* Effect.flatMap(fixture('kits', 'app'), buildKit)

        expect(built.name).toBe('@fixture/app')
        expect(built.declarations.loops.map(loop => loop.id)).toEqual(['hello', 'check'])
        expect(built.declarations.agents).toEqual({
          writer: { extends: 'checker', instructions: 'Write it.' },
          checker: { instructions: 'Check the work.' }
        })
        expect(built.declarations.carried).toEqual([
          { name: '@fixture/app', version: '0.1.0', setup: expect.any(String), loops: ['hello'], agents: ['writer'] },
          { name: '@fixture/base', version: '1.0.0', setup: expect.any(String), loops: ['check'], agents: ['checker'] }
        ])
        expect(yield* archiveOf(built, '@fixture/base')).toEqual({
          setup: {
            skills: [
              { name: 'checking', policy: 'recommended', source: { kind: 'local_path', path: 'skills/checking' } }
            ]
          },
          files: {
            'skills/checking/SKILL.md': {
              utf8: '---\nname: checking\ndescription: Check the work.\n---\n\nRun the checks.\n'
            }
          }
        })
        expect(yield* archiveOf(built, '@fixture/app')).toEqual({ setup: {}, files: {} })

        const { exitCode, calls } = yield* runBundle(built.bundle, 'check')

        expect(exitCode).toBe(0)
        expect(calls.at(-1)?.payload).toMatchObject({ outcome: { status: 'completed', output: { by: 'Check' } } })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    kitBuildTimeout
  )

  it.live(
    'carries a Kit two of its extended Kits extend once, at the higher version, and lists only its own defined Steps',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const directory = yield* fixture('kits', 'diamond')
        const older = `${directory}/../shared-1.0.0/loops/shared.ts`

        yield* fs.writeFileString(
          older,
          (yield* fs.readFileString(older)).replace(
            "({ by: 'Shared 1.0.0' })",
            "({ by: 'Shared 1.0.0', status: 'old' })"
          )
        )

        // Bun links a file: dependency's files, so each Kit it builds on resolves its own imports where it lives.
        for (const kit of ['left', 'right'])
          yield* run('bun', ['install', '--frozen-lockfile'], `${directory}/../${kit}`)

        const built = yield* buildKit(directory)

        expect(built.declarations.carried?.map(kit => [kit.name, kit.version, kit.loops])).toEqual([
          ['@fixture/diamond', '0.1.0', []],
          ['@fixture/left', '1.0.0', []],
          ['@fixture/shared', '1.1.0', ['shared']],
          ['@fixture/right', '1.0.0', []]
        ])
        expect(built.declarations.loops.map(loop => [loop.id, loop.title])).toEqual([['shared', 'Shared 1.1.0']])
        expect(built.declarations.loops[0]?.outline).toEqual([
          { kind: 'end', at: '@fixture/shared/loops/shared.ts:15' }
        ])
        // Both versions of shared define `green` as the Kit itself does; each name is unique in its own Package.
        expect(built.declarations.steps?.map(step => step.name)).toEqual(['green'])

        const { calls } = yield* runBundle(built.bundle, 'shared')

        expect(calls.at(-1)?.payload).toMatchObject({ outcome: { output: { by: 'Shared 1.1.0' } } })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    kitBuildTimeout
  )

  it.live(
    'points a Loop the reader cannot reach at the extends of the Kit that carries its version',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const directory = yield* fixture('kits', 'diamond')

        for (const kit of ['left', 'right']) {
          const config = `${directory}/../${kit}/kitman.config.ts`

          yield* fs.writeFileString(
            config,
            (yield* fs.readFileString(config)).replace('extends: [shared]', 'extends: Object.values({ shared })')
          )
          yield* run('bun', ['install', '--frozen-lockfile'], `${directory}/../${kit}`)
        }

        const built = yield* buildKit(directory)

        expect(built.declarations.loops.map(loop => [loop.id, loop.title])).toEqual([['shared', 'Shared 1.1.0']])
        expect(built.declarations.loops[0]?.outline).toEqual([
          {
            kind: 'runtime',
            label: "the run of shared, which @fixture/shared's config does not list plainly",
            at: '@fixture/right/kitman.config.ts:4'
          }
        ])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    kitBuildTimeout
  )

  it.live(
    'builds in the Kits it extends by priority, the Kit itself first, and reports each override',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const directory = yield* fixture('kits', 'overrides')
        const url = yield* registry('npm-research-kit')

        yield* fs.writeFileString(`${directory}/bunfig.toml`, `[install]\nregistry = "${url}/"\n`)
        yield* run('bun', ['install'], directory)

        const built = yield* buildKit(directory)

        expect(built.declarations.loops.map(loop => [loop.id, loop.title])).toEqual([['triage', 'Triage by overrides']])
        expect(built.declarations.carried?.map(kit => [kit.name, kit.version, kit.loops])).toEqual([
          ['@fixture/overrides', '0.1.0', ['triage']],
          ['npm-research-kit', '1.0.0', []],
          ['@fixture/local-research', '0.2.0', []]
        ])
        expect(built.setupArchives.map(archive => archive.digest)).toEqual(
          built.declarations.carried?.map(kit => kit.setup)
        )
        expect((yield* archiveOf(built, '@fixture/overrides'))?.files).toEqual({
          'skills/research/SKILL.md': {
            utf8: '---\nname: research\ndescription: Research the overrides way.\n---\n\nRead the overriding sources.\n'
          }
        })
        expect(built.overrides).toEqual([
          { what: 'Loop', name: 'triage', winner: '@fixture/overrides', replaced: 'npm-research-kit' },
          { what: 'skill', name: 'research', winner: '@fixture/overrides', replaced: 'npm-research-kit' },
          { what: 'Loop', name: 'triage', winner: '@fixture/overrides', replaced: '@fixture/local-research' },
          { what: 'skill', name: 'research', winner: '@fixture/overrides', replaced: '@fixture/local-research' }
        ])

        yield* fs.writeFileString(
          `${directory}/kitman.config.ts`,
          [
            "import { defineKit } from '@kitman-sh/sdk/loop'",
            "import npmResearch from 'npm-research-kit'",
            "import localResearch from '../local-research/kitman.config.ts'",
            "import triage from './loops/triage'",
            '',
            'export default defineKit({ extends: [npmResearch, localResearch], loops: [triage] })',
            ''
          ].join('\n')
        )

        const rebuilt = yield* buildKit(directory)

        expect(rebuilt.overrides).toContainEqual({
          what: 'skill',
          name: 'research',
          winner: 'npm-research-kit',
          replaced: '@fixture/local-research'
        })
        expect(rebuilt.overrides.filter(override => override.what === 'skill')).toHaveLength(1)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    kitBuildTimeout
  )

  it.live(
    "reads each winning Loop's outline from its own Kit, through a list it spreads, and marks a list it cannot read",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const directory = yield* fixture('kits', 'overrides')

        yield* fs.writeFileString(
          `${directory}/package.json`,
          '{ "name": "@fixture/overrides", "version": "0.1.0", "private": true, "type": "module" }'
        )

        const config = (loops: string) =>
          [
            "import { defineKit } from '@kitman-sh/sdk/loop'",
            "import localResearch from '../local-research/kitman.config.ts'",
            "import triage from './loops/triage'",
            '',
            'const mine = [triage]',
            '',
            `export default defineKit({ extends: [localResearch], loops: ${loops} })`,
            ''
          ].join('\n')

        yield* fs.writeFileString(`${directory}/kitman.config.ts`, config('[...mine]'))
        const spread = yield* buildKit(directory)

        expect(spread.declarations.loops.map(loop => [loop.id, loop.outline])).toEqual([
          ['triage', [{ kind: 'end', at: 'loops/triage.ts:13' }]]
        ])

        yield* fs.writeFileString(`${directory}/kitman.config.ts`, config('Object.values({ triage })'))
        const unread = yield* buildKit(directory)

        expect(unread.declarations.loops[0]?.outline).toEqual([
          {
            kind: 'runtime',
            label: "the run of triage, which @fixture/overrides's config does not list plainly",
            at: 'kitman.config.ts:7'
          }
        ])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    kitBuildTimeout
  )

  it.live(
    'builds in a Kit imported through a module that re-exports it',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const research = yield* fixture('kits', 'local-research')
        const directory = `${research}/../barrel`

        yield* fs.writeFileString(`${research}/index.ts`, "export { default } from './kitman.config.ts'\n")
        yield* fs.makeDirectory(directory)
        yield* fs.writeFileString(
          `${directory}/package.json`,
          '{ "name": "@fixture/barrel", "version": "0.1.0", "private": true, "type": "module" }\n'
        )
        yield* fs.writeFileString(
          `${directory}/kitman.config.ts`,
          [
            "import { defineKit } from '@kitman-sh/sdk/loop'",
            "import research from '../local-research/index.ts'",
            '',
            'export default defineKit({ extends: [research] })',
            ''
          ].join('\n')
        )

        const built = yield* buildKit(directory)

        expect(built.declarations.carried?.map(kit => [kit.name, kit.loops])).toEqual([
          ['@fixture/barrel', []],
          ['@fixture/local-research', ['triage']]
        ])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    kitBuildTimeout
  )

  it.live(
    'builds in a Kit whose module declares it through an aliased defineKit',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const research = yield* fixture('kits', 'local-research')
        const directory = `${research}/../barrel`
        const config = yield* fs.readFileString(`${research}/kitman.config.ts`)

        yield* fs.writeFileString(
          `${research}/kitman.config.ts`,
          config.replace('{ defineKit }', '{ defineKit as kit }').replace('defineKit(', 'kit (')
        )
        yield* fs.writeFileString(`${research}/index.ts`, "export { default } from './kitman.config.ts'\n")
        yield* fs.makeDirectory(directory)
        yield* fs.writeFileString(
          `${directory}/package.json`,
          '{ "name": "@fixture/barrel", "version": "0.1.0", "private": true, "type": "module" }\n'
        )
        yield* fs.writeFileString(
          `${directory}/kitman.config.ts`,
          [
            "import { defineKit } from '@kitman-sh/sdk/loop'",
            "import research from '../local-research/index.ts'",
            '',
            'export default defineKit({ extends: [research] })',
            ''
          ].join('\n')
        )

        const built = yield* buildKit(directory)

        expect(built.declarations.carried?.map(kit => [kit.name, kit.loops])).toEqual([
          ['@fixture/barrel', []],
          ['@fixture/local-research', ['triage']]
        ])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    kitBuildTimeout
  )

  it.live(
    'leaves out a module the Kit imports only for its types',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const research = yield* fixture('kits', 'local-research')
        const directory = `${research}/../barrel`

        yield* fs.writeFileString(
          `${research}/note.ts`,
          "throw new Error('note.ts ran')\n\nexport type Note = string\n"
        )
        yield* fs.makeDirectory(directory)
        yield* fs.writeFileString(
          `${directory}/package.json`,
          '{ "name": "@fixture/barrel", "version": "0.1.0", "private": true, "type": "module" }\n'
        )
        yield* fs.writeFileString(
          `${directory}/kitman.config.ts`,
          [
            "import { defineKit } from '@kitman-sh/sdk/loop'",
            "import type { Note } from '../local-research/note.ts'",
            "import research from '../local-research/kitman.config.ts'",
            '',
            "export const note: Note = 'typed'",
            '',
            'export default defineKit({ extends: [research] })',
            ''
          ].join('\n')
        )

        const built = yield* buildKit(directory)

        expect(built.declarations.carried?.map(kit => [kit.name, kit.loops])).toEqual([
          ['@fixture/barrel', []],
          ['@fixture/local-research', ['triage']]
        ])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    kitBuildTimeout
  )

  it.live(
    'refuses an MCP server named kitman, which Kitman provides',
    () =>
      Effect.gen(function* () {
        const error = yield* buildError('mcp-kitman')

        expect(error).toBeInstanceOf(DeclarationsInvalid)
        expect(error.message).toContain(
          'Kit @fixture/mcp-kitman declares an MCP server named kitman, which Kitman provides'
        )
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    kitBuildTimeout
  )

  it.live(
    'refuses a config still exporting defineConfig, naming defineKit',
    () =>
      Effect.gen(function* () {
        const error = yield* buildError('legacy')

        expect(error).toBeInstanceOf(DeclarationsInvalid)
        expect(error.message).toContain('defineConfig is now defineKit')
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    kitBuildTimeout
  )
})
