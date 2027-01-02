import { DANGEROUS_FILES, getDangerousDirectories } from '@anthropic-ai/sandbox-runtime/dist/sandbox/sandbox-utils.js'
import type { AgentSandboxPolicy } from '@kitman/core'
import { embeddedFile, extractEmbeddedFile } from '@kitman/core/embedded-files'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import * as Semaphore from 'effect/Semaphore'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- lstat/unlink/rmdir avoid following symlinks and remove only empty directories atomically
import { lstat, rmdir, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { optionalEnv } from './env'
import { tempDirectoryScoped } from './temp-directory'

export type SrtCommand = readonly [string, ...string[]]

export { harnessesUnsupportedInSrt } from '@kitman/core/runner-eligibility'

/** Antigravity signs in only through the OS keyring, which a container does not have. */
export const harnessesUnsupportedInDocker: readonly string[] = ['antigravity']

/** A compiled Runner's modules live in its embedded filesystem, where srt's CLI is no file it can run. */
export const compiled = import.meta.url.startsWith('file:///$bunfs/')

/** `srt` from the pinned `@anthropic-ai/sandbox-runtime`, run by this process's Bun; a compiled Runner is `kitman srt`. */
export const pinnedSrtCommand = (): SrtCommand =>
  compiled
    ? [process.execPath, 'srt']
    : [process.execPath, fileURLToPath(import.meta.resolve('@anthropic-ai/sandbox-runtime/dist/cli.js'))]

/** Kitman's srt that swaps a Step's references for values outside the sandbox; a compiled Runner is `kitman srt-step`. */
export const pinnedSrtStepCommand = (): SrtCommand =>
  compiled
    ? [process.execPath, 'srt-step']
    : [process.execPath, fileURLToPath(new URL('./srt-step.main.ts', import.meta.url))]

const srtPackageDir = () =>
  fileURLToPath(new URL('../', import.meta.resolve('@anthropic-ai/sandbox-runtime/dist/cli.js')))

/** Runs srt's CLI in this process on its arguments, as `kitman srt` does. */
export const runSrtCli = () => import('@anthropic-ai/sandbox-runtime/dist/cli.js')

/** Kitman's directory in the Runner user's cache. */
export const kitmanCacheDirectory = Effect.gen(function* () {
  const path = yield* Path.Path
  const cacheHome = yield* Config.String('XDG_CACHE_HOME').pipe(Config.withDefault(''))

  return path.join(cacheHome === '' ? path.join(homedir(), '.cache') : cacheHome, 'kitman')
})

/**
 * The `apply-seccomp` a release compile embeds, extracted to Kitman's cache: srt looks for it beside its own modules,
 * which a compiled Runner does not have as files. Undefined in a source checkout, where srt finds its package's copy.
 */
const embeddedApplySeccomp = Effect.gen(function* () {
  const file = compiled && process.platform === 'linux' ? embeddedFile(Bun.embeddedFiles, 'apply-seccomp') : undefined

  if (file === undefined) return undefined

  return yield* extractEmbeddedFile(yield* kitmanCacheDirectory, file, 'apply-seccomp')
}).pipe(Effect.orDie)

const globCharacters = /[*?[\]{}]/

/** srt lets a literal entry override every denial inside it, so only a path srt would read as a glob is literal. */
const readAllowEntry = (path: string) => (globCharacters.test(path) ? { path, literal: true as const } : path)

/** srt's settings file for a Step's policy; srt cannot lift its network restriction, so `open` has none. */
export const srtSettings = (
  policy: AgentSandboxPolicy,
  ownFiles: readonly string[] = [],
  unixSockets: readonly string[] = []
) =>
  policy.network === 'open'
    ? undefined
    : {
        network: {
          allowedDomains: [...policy.network.hosts],
          deniedDomains: [...policy.blockedHosts],
          strictAllowlist: true,
          ...(unixSockets.length === 0 ? undefined : { allowUnixSockets: [...unixSockets] })
        },
        filesystem: {
          denyRead: [...policy.readDeniedPaths],
          allowRead: [...policy.readAllowedPaths, ...ownFiles].map(readAllowEntry),
          allowWrite: [...policy.writablePaths],
          denyWrite: []
        }
      }

/** srt's settings for a policy whose network is not `open`. */
export type SrtSettings = NonNullable<ReturnType<typeof srtSettings>>

/** Package managers' caches under `dir`, since srt lets the agent write nowhere else in its home. */
export const srtCacheEnvironment = (dir: string) => ({
  XDG_CACHE_HOME: dir,
  npm_config_cache: `${dir}/npm`,
  BUN_INSTALL_CACHE_DIR: `${dir}/bun`
})

/** What a sandboxed agent or check keeps of the Runner's environment, so a credential in the rest stays out. */
export const srtInheritedEnv = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ'
]

/** The Runner's values of `names` that are set. */
export const inheritedEnvironment = (names: readonly string[]) =>
  Effect.map(
    Effect.forEach(names, name =>
      Effect.map(optionalEnv(name), value => (value === undefined ? [] : [[name, value] as const]))
    ),
    entries => Object.fromEntries(entries.flat())
  )

const shellName = /^[A-Za-z_][A-Za-z0-9_]*$/

/** `argv` with only `names` of its environment, passed by name so no value reaches a command line. */
export const withOnlyEnvironment = (names: readonly string[], argv: readonly string[]): SrtCommand => [
  'sh',
  '-c',
  `exec env -i ${[...new Set(names)]
    .flatMap(name => (shellName.test(name) ? [`\${${name}+"${name}=$${name}"}`] : []))
    .join(' ')} "$@"`,
  'sh',
  ...argv
]

/** bwrap cannot mount over a link, so a readable path that is one is its target instead. */
const linkTarget = (fs: FileSystem.FileSystem, path: string) => {
  const expanded = path === '~' || path.startsWith('~/') ? `${homedir()}${path.slice(1)}` : path

  return fs.readLink(expanded).pipe(
    Effect.andThen(fs.realPath(expanded)),
    Effect.orElseSucceed(() => path)
  )
}

/** srt's settings for `policy` in a directory of their own, outside every path the agent may write. */
export const writeSrtSettings = (policy: AgentSandboxPolicy, unixSockets?: readonly string[]) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const applyPath = yield* embeddedApplySeccomp
    // srt runs apply-seccomp inside the sandbox, which may not otherwise read the home directory it is installed in.
    const seccomp = applyPath ?? (compiled ? undefined : path.join(srtPackageDir(), 'vendor'))
    const readAllowedPaths = yield* Effect.forEach(policy.readAllowedPaths, allowed => linkTarget(fs, allowed))
    const settings = srtSettings({ ...policy, readAllowedPaths }, seccomp === undefined ? [] : [seccomp], unixSockets)

    if (settings === undefined) return yield* Effect.die(new Error('srt cannot run a Step with an open network'))
    const dir = yield* tempDirectoryScoped(fs, { prefix: 'kitman-srt-' })
    const settingsFile = path.join(dir, 'srt-settings.json')

    yield* fs.writeFileString(
      settingsFile,
      encodeUnknownJsonStringSync(applyPath === undefined ? settings : { ...settings, seccomp: { applyPath } })
    )

    return { dir, settingsFile }
  })

export const srtStepArgv = (
  srtStepCommand: SrtCommand,
  settingsFile: string,
  registryFile: string,
  argv: readonly string[],
  unopenedHosts: readonly string[] = []
): SrtCommand => [
  ...srtStepCommand,
  '--settings',
  settingsFile,
  '--secrets',
  registryFile,
  ...(unopenedHosts.length === 0 ? [] : ['--unopened', unopenedHosts.join(',')]),
  '--',
  ...argv
]

export const srtArgv = (srtCommand: SrtCommand, settingsFile: string, argv: readonly string[]): SrtCommand => [
  ...srtCommand,
  '--settings',
  settingsFile,
  '--',
  ...argv
]

type CreatedPlaceholder = { readonly path: string; readonly kind: 'file' | 'dir' }

type HeldPlaceholders = { count: number; readonly created: readonly CreatedPlaceholder[] }

const heldPlaceholders = new Map<string, HeldPlaceholders>()

const placeholderPermit = Semaphore.makeUnsafe(1)

const isAtOrUnder = (candidate: string, root: string) =>
  candidate === root || candidate.startsWith(root === '/' ? '/' : `${root}/`)

const createPlaceholderFile = (fs: FileSystem.FileSystem, target: string) =>
  fs.writeFileString(target, '', { flag: 'wx' }).pipe(
    Effect.as<CreatedPlaceholder | undefined>({ path: target, kind: 'file' }),
    Effect.orElseSucceed(() => undefined)
  )

const createPlaceholderDir = (fs: FileSystem.FileSystem, target: string) =>
  fs.makeDirectory(target, { mode: 0o700 }).pipe(
    Effect.as<CreatedPlaceholder | undefined>({ path: target, kind: 'dir' }),
    Effect.orElseSucceed(() => undefined)
  )

const createMissingPlaceholders = (fs: FileSystem.FileSystem, path: Path.Path, cwd: string) =>
  Effect.gen(function* () {
    const created: CreatedPlaceholder[] = []
    const seen = new Set<string>()

    for (const file of DANGEROUS_FILES) {
      const target = path.resolve(cwd, file)

      if (seen.has(target)) continue
      seen.add(target)
      const made = yield* createPlaceholderFile(fs, target)

      if (made !== undefined) created.push(made)
    }

    for (const dir of getDangerousDirectories()) {
      const segments = dir.split('/').filter(segment => segment !== '')
      let current = cwd

      for (const segment of segments) {
        current = path.join(current, segment)

        if (seen.has(current)) continue
        seen.add(current)
        const made = yield* createPlaceholderDir(fs, current)

        if (made !== undefined) created.push(made)
      }
    }

    const dotGit = path.join(cwd, '.git')

    const dotGitIsDir = yield* Effect.tryPromise(() => lstat(dotGit)).pipe(
      Effect.map(stat => stat.isDirectory()),
      Effect.orElseSucceed(() => false)
    )

    if (dotGitIsDir) {
      const hooks = yield* createPlaceholderDir(fs, path.join(dotGit, 'hooks'))

      if (hooks !== undefined) created.push(hooks)
      const config = yield* createPlaceholderFile(fs, path.join(dotGit, 'config'))

      if (config !== undefined) created.push(config)
    }

    return created
  })

const removeCreatedPlaceholders = (created: readonly CreatedPlaceholder[]) =>
  Effect.forEach(
    [...created].sort((a, b) => b.path.length - a.path.length),
    ({ path: target, kind }) =>
      Effect.ignore(
        Effect.gen(function* () {
          const stat = yield* Effect.tryPromise(() => lstat(target))

          if (kind === 'file' && stat.isFile() && stat.size === 0) yield* Effect.tryPromise(() => unlink(target))
          else if (kind === 'dir' && stat.isDirectory()) yield* Effect.tryPromise(() => rmdir(target))
        })
      )
  )

/**
 * Holds srt's Linux mandatory-deny placeholders in `cwd` while a sandboxed command runs, so concurrent srt processes on
 * one checkout never track them as their own to remove while another is still starting or running.
 */
export const holdSrtPlaceholders = (cwd: string, writablePaths: readonly string[]) =>
  Effect.gen(function* () {
    if (process.platform !== 'linux') return
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const real = (candidate: string) => fs.realPath(candidate).pipe(Effect.orElseSucceed(() => path.resolve(candidate)))
    const key = yield* real(cwd)
    const writableRoots = yield* Effect.forEach(writablePaths, real)

    if (!writableRoots.some(root => isAtOrUnder(key, root))) return

    yield* Effect.acquireRelease(
      placeholderPermit.withPermits(1)(
        Effect.gen(function* () {
          const existing = heldPlaceholders.get(key)

          if (existing !== undefined) {
            existing.count += 1

            return
          }

          const created = yield* createMissingPlaceholders(fs, path, key)
          heldPlaceholders.set(key, { count: 1, created })
        })
      ),
      () =>
        Effect.ignore(
          placeholderPermit.withPermits(1)(
            Effect.gen(function* () {
              const entry = heldPlaceholders.get(key)

              if (entry === undefined) return
              entry.count -= 1

              if (entry.count > 0) return
              heldPlaceholders.delete(key)
              yield* removeCreatedPlaceholders(entry.created)
            })
          )
        )
    )
  })
