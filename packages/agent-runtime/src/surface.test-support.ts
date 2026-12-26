import { surfaceDefinitionDigest, type SurfaceRef } from '@kitman/core'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import { fileURLToPath } from 'node:url'
import { settleCheckout } from './checkout-git'
import { runCommand } from './command'
import { readSurfaces } from './repository-profile'

/** The `kitman.config.ts` that declares `profile`. */
export const repositoryConfig = (profile: string) =>
  `import { defineRepository } from '@kitman-sh/sdk/repository'\nexport default defineRepository(${profile})\n`

/** Writes a repository into `directory` whose modules import this repository's SDK, as its `setup` would install it. */
export const surfaceRepository = (directory: string, profile: string, files: Readonly<Record<string, string>> = {}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    for (const [file, text] of Object.entries({ 'kitman.config.ts': repositoryConfig(profile), ...files })) {
      yield* fs.makeDirectory(path.dirname(path.join(directory, file)), { recursive: true })
      yield* fs.writeFileString(path.join(directory, file), text)
    }

    yield* fs.makeDirectory(path.join(directory, 'node_modules', '@kitman-sh'), { recursive: true })
    yield* fs.symlink(
      fileURLToPath(new URL('../../sdk', import.meta.url)),
      path.join(directory, 'node_modules', '@kitman-sh', 'sdk')
    )

    return directory
  })

const git = (directory: string, ...args: string[]) =>
  Effect.map(
    runCommand('git', [
      '-C',
      directory,
      '-c',
      'user.name=Kitman',
      '-c',
      'user.email=kitman@example.test',
      '-c',
      'commit.gpgsign=false',
      ...args
    ]),
    output => output.trim()
  )

/**
 * A forge whose `main` holds `profile`'s one approved Surface with the files `base`, and whose branch `change` holds
 * what `change` makes of the config, with a reference to the Surface at that branch's head.
 */
export const surfaceForge = (
  profile: string,
  files: {
    readonly base: Readonly<Record<string, string>>
    readonly change: (config: string) => Readonly<Record<string, string>>
  }
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const seed = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-surface-seed-' })
    const origin = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-surface-origin-' })

    yield* git(seed, 'init', '--quiet', '--initial-branch', 'main')
    yield* settleCheckout(seed)
    yield* surfaceRepository(seed, profile, files.base)
    yield* git(seed, 'add', '--all', '--force')
    yield* git(seed, 'commit', '--quiet', '-m', 'base')

    const read = yield* readSurfaces(seed)
    const definition = read.surfaces[0]?.definition

    if (definition === undefined) return yield* Effect.die('the repository declares no Surface')

    yield* git(seed, 'checkout', '--quiet', '-b', 'change')

    for (const [file, text] of Object.entries(files.change(repositoryConfig(profile))))
      yield* fs.writeFileString(`${seed}/${file}`, text)

    yield* git(seed, 'commit', '--quiet', '--all', '-m', 'change')

    const head = yield* git(seed, 'rev-parse', 'HEAD')

    yield* git(seed, 'checkout', '--quiet', 'main')
    yield* runCommand('git', ['clone', '--quiet', '--bare', seed, origin])

    const ref: SurfaceRef = {
      name: definition.name,
      repoBindingId: 'repo-1',
      baseCommit: read.baseCommit,
      definitionDigest: surfaceDefinitionDigest(definition),
      commit: head
    }

    /** Merges `changed` into `main` as a commit of its own, and gives that commit. */
    const advance = (changed: Readonly<Record<string, string>>) =>
      Effect.gen(function* () {
        for (const [file, text] of Object.entries(changed)) yield* fs.writeFileString(`${seed}/${file}`, text)

        yield* git(seed, 'commit', '--quiet', '--all', '-m', 'advance')
        yield* git(seed, 'push', '--quiet', origin, 'main')

        return yield* git(seed, 'rev-parse', 'HEAD')
      })

    return { origin, definition, ref, advance }
  })

/**
 * A server started by a `defineUp` module, with a module ready hook and a command prepare hook. `up` also leaves a
 * process of its own in its group, and writes the group's id to `group`.
 */
export const moduleSurface = {
  profile: `{
    surfaces: {
      web: {
        up: { module: './surface/up.ts' },
        ports: ['PORT'],
        address: 'http://localhost:$PORT/',
        ready: { module: './surface/ready.ts' },
        prepare: { command: 'sh surface/prepare.sh' },
        paths: ['src/**']
      }
    }
  }`,
  files: {
    'surface/up.ts': `import { defineUp } from '@kitman-sh/sdk/surface'
import { writeFileSync } from 'node:fs'
export default defineUp(({ stateDir }) => {
  writeFileSync('group', String(process.pid))
  Bun.spawn(['sleep', '300'], { stdio: ['ignore', 'ignore', 'ignore'] })
  Bun.serve({ port: Number(process.env.PORT), fetch: () => new Response('ok') })
})
`,
    'surface/ready.ts': `import { defineReady } from '@kitman-sh/sdk/surface'
import { appendFileSync } from 'node:fs'
export default defineReady(async ({ address, stateDir }) => {
  if (!(await fetch(address)).ok) return { ready: false, reason: 'it answers with an error' }
  appendFileSync(stateDir + '/hooks', 'ready ')
  return { ready: true }
})
`,
    'surface/prepare.sh': `cat > "$KITMAN_SURFACE_STATE/input.json"
printf 'prepare ' >> "$KITMAN_SURFACE_STATE/hooks"
echo '{"problems":[]}'
`
  }
}

/** Whether any process of the group `group` is left. */
export const groupAlive = (group: number) => {
  try {
    process.kill(-group, 0)

    return true
  } catch {
    return false
  }
}
