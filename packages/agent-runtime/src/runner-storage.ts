import * as Config from 'effect/Config'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import { runCommand } from './command'

export class RunnerStorageError extends Data.TaggedError('RunnerStorageError')<{ readonly message: string }> {}

/** Directory layout inside the Runner's single data directory (and btrfs subvolume, where supported). */
export type RunnerDataLayout = {
  /** Root of the Runner's data directory (e.g. `~/.kitman/runner/data`). */
  readonly root: string
  /** Per-Run workspaces (`<root>/runs/<runId>/<attemptId>`). */
  readonly runs: string
  /** Shared bare/no-checkout repository clones (`<root>/repos/<repoBindingId>`). */
  readonly repos: string
  /** Warm base checkouts with dependencies installed (`<root>/bases/<repoBindingId>/<lockfileHash>`). */
  readonly bases: string
  /** Runner-scoped package manager caches (`<root>/cache/{bun,npm,pnpm,yarn,uv,pip}`). */
  readonly cache: string
  /** Ephemeral scratch directories for Steps with no checkout (`<root>/scratch/<attemptId>`). */
  readonly scratch: string
  /** The captures of review bases this Runner keeps to use again (`<root>/captures/<digest>`). */
  readonly captures: string
  /** Each Runner's Engine (`<root>/engines/<runnerId>`), made when it is installed. */
  readonly engines: string
  /** Each Runner's Egress (`<root>/egress/<runnerId>`), made when it is installed. */
  readonly egress: string
  /** The Engine's archive that joining checked, for the install of the Runner's own Engine. */
  readonly engineArchive: string
  /** What each Runner measured of its Environments and has yet to hand on (`<root>/sizes/<runnerId>.json`). */
  readonly sizes: string
  /** What each Runner has yet to tell Kitman of the Environments it made without a claim (`<root>/environment-reports/<runnerId>`). */
  readonly environmentReports: string
  /** Each Runner's certificate authorities (`<root>/authorities/<runnerId>`), whose keys only its user reads. */
  readonly authorities: string
  /** The subscription logins each Runner's owner gave it (`<root>/logins/<runnerId>`), which only its user reads. */
  readonly logins: string
}

/**
 * Computes the Runner's data directory layout under `dataDir`.
 * Keeping `runs/`, `repos/`, `bases/`, `cache/`, and `scratch/` inside the same directory (and btrfs subvolume)
 * ensures CoW reflinks and hardlinks work across all of them at zero extra disk cost.
 */
export const runnerDataLayout = (dataDir: string): RunnerDataLayout => {
  const normalized = dataDir.replace(/\/+$/u, '') || '/'

  return {
    root: normalized,
    runs: `${normalized}/runs`,
    repos: `${normalized}/repos`,
    bases: `${normalized}/bases`,
    cache: `${normalized}/cache`,
    scratch: `${normalized}/scratch`,
    captures: `${normalized}/captures`,
    engines: `${normalized}/engines`,
    egress: `${normalized}/egress`,
    engineArchive: `${normalized}/engine-archive.tar.gz`,
    sizes: `${normalized}/sizes`,
    environmentReports: `${normalized}/environment-reports`,
    authorities: `${normalized}/authorities`,
    logins: `${normalized}/logins`
  }
}

export type ResolvedRunnerDataDir = {
  readonly dataDir: string
  /** True when falling back to an existing legacy `~/.kitman-herdr-runner` install. */
  readonly legacyFallback: boolean
}

/**
 * Resolves the Runner's consolidated data directory:
 * 1. `KITMAN_HERDR_ROOT_DIR` (explicit legacy override): `<dir>/.kitman`
 * 2. `KITMAN_HOME`: `<KITMAN_HOME>/runner/data`
 * 3. `HOME`: `<HOME>/.kitman/runner/data`, falling back to `<HOME>/.kitman-herdr-runner/.kitman` if the legacy
 *    directory already exists and the consolidated directory does not.
 */
export const resolveRunnerDataDir = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  const legacyOverride = Option.getOrUndefined(
    yield* Config.String('KITMAN_HERDR_ROOT_DIR').pipe(Config.option)
  )?.trim()

  const kitmanHome = Option.getOrUndefined(yield* Config.String('KITMAN_HOME').pipe(Config.option))?.trim()
  const home = Option.getOrUndefined(yield* Config.String('HOME').pipe(Config.option))?.trim()

  if (!legacyOverride && !kitmanHome && !home)
    return yield* new RunnerStorageError({ message: 'herdr_runner_root_unavailable' })

  let dataDir: string
  let legacyFallback = false

  if (legacyOverride) {
    dataDir = path.join(path.resolve(legacyOverride), '.kitman')
  } else if (kitmanHome) {
    dataDir = path.join(path.resolve(kitmanHome), 'runner', 'data')
  } else {
    const resolvedHome = path.resolve(home ?? '')
    const canonical = path.join(resolvedHome, '.kitman', 'runner', 'data')
    const legacyRoot = path.join(resolvedHome, '.kitman-herdr-runner')

    const canonicalExists = yield* fs.exists(canonical).pipe(Effect.orElseSucceed(() => false))
    const legacyExists = !canonicalExists && (yield* fs.exists(legacyRoot).pipe(Effect.orElseSucceed(() => false)))

    if (legacyExists) {
      dataDir = path.join(legacyRoot, '.kitman')
      legacyFallback = true
    } else {
      dataDir = canonical
    }
  }

  // mise reads MISE_TRUSTED_CONFIG_PATHS as a colon-separated list.
  if (dataDir.includes(':'))
    return yield* new RunnerStorageError({
      message: `The Runner's root ${dataDir} has a colon in it, so mise could not trust a Step's checkout under it. Set KITMAN_HOME or KITMAN_HERDR_ROOT_DIR to a directory without one.`
    })

  return { dataDir, legacyFallback } satisfies ResolvedRunnerDataDir
})

export type EnsureRunnerDataDirResult = {
  readonly layout: RunnerDataLayout
  readonly createdSubvolume: boolean
}

const isBtrfsFilesystem = (directory: string) =>
  runCommand('stat', ['-f', '-c', '%T', directory], { timeout: '5 seconds' }).pipe(
    Effect.map(output => output.trim().toLowerCase() === 'btrfs'),
    Effect.orElseSucceed(() => false)
  )

/**
 * Ensures the Runner's data directory and its standard subdirectories exist.
 * On Linux btrfs hosts, creates `dataDir` as a btrfs subvolume (best-effort, unprivileged via
 * `btrfs subvolume create`) when it does not yet exist so OS root/home snapshots stop at the subvolume boundary
 * and never pin deleted Run workspaces or caches. Falls back gracefully to `mkdir` on non-btrfs hosts or when
 * `btrfs` is unavailable.
 */
export const ensureRunnerDataDir = (dataDir: string, options: { readonly platform?: NodeJS.Platform } = {}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const platform = options.platform ?? process.platform
    const layout = runnerDataLayout(dataDir)

    const parent = path.dirname(layout.root)
    yield* fs.makeDirectory(parent, { recursive: true })

    let createdSubvolume = false
    const exists = yield* fs.exists(layout.root)

    if (!exists && platform === 'linux') {
      const onBtrfs = yield* isBtrfsFilesystem(parent)

      if (onBtrfs) {
        const created = yield* runCommand('btrfs', ['subvolume', 'create', layout.root], {
          timeout: '10 seconds'
        }).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false)
        )

        if (created) {
          createdSubvolume = true
          yield* Effect.logInfo('runner_data_btrfs_subvolume_created', { path: layout.root })
        }
      }
    }

    if (!createdSubvolume) yield* fs.makeDirectory(layout.root, { recursive: true })

    // Create all runtime subdirectories inside the same subvolume / directory.
    yield* Effect.forEach(
      [layout.runs, layout.repos, layout.bases, layout.cache, layout.scratch],
      dir => fs.makeDirectory(dir, { recursive: true }),
      { discard: true }
    )

    return { layout, createdSubvolume } satisfies EnsureRunnerDataDirResult
  })
