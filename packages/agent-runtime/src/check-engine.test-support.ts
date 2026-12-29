import type { VerificationWorkUnit } from '@kitman/core'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Stream from 'effect/Stream'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
// oxlint-disable-next-line anti-slop-effect/no-service-constructor-imports -- each test's own, as its Runner's would be
import { makeCheckEnvironments } from './check-environments'
import { runCommand } from './command'
import {
  Engine,
  EngineRefused,
  EnvironmentFileMissing,
  EnvironmentFileTooLarge,
  EnvironmentImage,
  type EngineValue
} from './environment/engine'
import { engineFiles } from './environment/engine-files'
// oxlint-disable-next-line anti-slop-effect/no-service-constructor-imports -- a test double, built once for each test
import { type InMemoryCommand, makeInMemoryEngine } from './environment/in-memory-engine.test-support'
import { workUnitVariable } from './step-processes'
import { type EnvironmentSandbox, verificationExecutor, type VerificationSandbox } from './verification-executor'

export const kitmanTestImage = EnvironmentImage.make(`registry.test/environment@sha256:${'0'.repeat(64)}`)

export const inVm = (
  engine: EngineValue,
  otherwise?: VerificationSandbox,
  {
    files = engineFiles('/nowhere', 'runner-1'),
    environments = makeCheckEnvironments({ engine, runnerId: 'runner-1', noteKey: 'note-key' }),
    ...given
  }: Partial<Pick<EnvironmentSandbox, 'files' | 'environments' | 'snapshots' | 'room' | 'reports' | 'certificate'>> = {}
): EnvironmentSandbox => ({
  backend: 'vm',
  apiUrl: 'https://kitman.test',
  hosts: ['mirror.example.test'],
  engine,
  files,
  runnerId: 'runner-1',
  image: kitmanTestImage,
  environments,
  certificate: Effect.succeed('certificate of runner-1'),
  ...given,
  otherwise
})

export const verifying = Effect.fnUntraced(function* (
  options: Partial<Parameters<typeof verificationExecutor>[0]>,
  verification: VerificationWorkUnit
) {
  const fs = yield* FileSystem.FileSystem
  const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-checking-' })

  return yield* verificationExecutor({ rootDir, known: () => Effect.succeed([]), ...options })(verification)
})

/** What a project's own image has, where it is not what Kitman asks of one. */
export type StandInImage = {
  readonly lacks?: readonly string[]
  readonly musl?: boolean
  readonly certificates?: boolean
  readonly uid?: number
  readonly passwd?: string
  readonly packageManager?: string
  /** One that `hangs` never answers. */
  readonly docker?: boolean | 'hangs'
}

const imagePrograms =
  'awk cat chmod cp cut dirname env find git grep ln ls mkdir mv printf rm rmdir sed setsid sh sleep sort tar tr true wc'.split(
    ' '
  )

/** How `docker` builds: an image is its Dockerfile's text, and a line `RUN fail` fails, `RUN hang` runs out of time. */
const buildingDocker = (directory: string) => `case "$*" in
  'buildx '*)
    while [ "$1" != --file ]; do shift; done
    echo "#1 [internal] load build definition from $2"
    if grep -q '^RUN fail' "$2"; then echo 'ERROR: process "/bin/sh -c fail" did not complete'; exit 1; fi
    if grep -q '^RUN hang' "$2"; then echo '#2 still at RUN hang'; exit 124; fi
    if grep -q '^FROM limited' "$2"; then echo 'ERROR: failed to solve: limited: toomanyrequests: You have reached your pull rate limit'; exit 1; fi
    cat "$2" >"${directory}/built"
    ls -A >>"${directory}/contexts"
    exit ;;
  'save '*) exec cat "${directory}/built" ;;
  'image inspect --format '*)
    echo "sha256:$(sha256sum "${directory}/built" | cut -d' ' -f1)"
    exit ;;
esac
`

/** Where the checks' files are in an Environment. */
const inEnvironment = '/var/tmp/kitman-checks'

/**
 * An in-memory Engine whose commands really run, on this machine, with each Environment's checks in a directory of its
 * own, which holds its home too. `mise` stands in for the image's: it names the tools of a `.tool-versions` and records
 * what it installs.
 * `projectImage` says what an image has that is not the default one.
 * `docker` stands in too: it keeps the names of what `create` makes, and does not answer once `docker stop` ran.
 * `save` writes a real file, and one that changed since is refused.
 */
export const engineRunningHere = (
  options: {
    readonly before?: (command: InMemoryCommand) => Effect.Effect<void>
    readonly projectImage?: StandInImage
    /** Whether the VM's kernel ends a process for memory while a command runs. */
    readonly runsOutOfMemory?: (command: InMemoryCommand) => boolean
  } = {}
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-here-' })
    const removed: string[] = []
    const saved: string[] = []
    const restored: string[] = []
    const digests = new Map<string, string>()

    const markerPrefix = `${workUnitVariable}_${directory.replaceAll(/\W/gu, '_')}_`

    // A check may have closed a directory of its own.
    yield* Effect.addFinalizer(() => Effect.ignore(runCommand('chmod', ['-R', 'u+rwX', directory])))
    yield* Effect.addFinalizer(() =>
      Effect.ignore(
        runCommand('sh', [
          '-c',
          'grep -lz "^$1" /proc/[0-9]*/environ 2>/dev/null | cut -d/ -f3 | xargs -r kill -KILL',
          'sh',
          markerPrefix
        ])
      )
    )

    yield* fs.makeDirectory(`${directory}/bin`)
    yield* fs.writeFileString(
      `${directory}/bin/mise`,
      `#!/bin/sh
case "$1" in
  ls) cat .tool-versions 2>/dev/null || : ;;
  install) echo "installed $(cat .tool-versions)" | tee -a "${directory}/installed" ;;
esac
`
    )
    yield* fs.chmod(`${directory}/bin/mise`, 0o755)
    yield* fs.makeDirectory(`${directory}/docker`)
    yield* fs.writeFileString(
      `${directory}/bin/docker`,
      `#!/bin/sh
${buildingDocker(directory)}cd "${directory}/docker" || exit 1
echo "$*" >>calls
[ ! -e stopped ] || { echo 'Cannot connect to the Docker daemon' >&2; exit 1; }
mine=$KITMAN_TEST_DOCKER
mkdir -p "$mine"
last() { for last in "$@"; do :; done; echo "$last"; }
held() { cat "$mine/$1" 2>/dev/null || :; }
drop() { kind=$1; shift; for name in "$@"; do held "$kind" | grep -vxF -- "$name" >"$mine/next"; mv "$mine/next" "$mine/$kind"; done; }
case "$1 $2" in
  'stop '*) touch stopped ;;
  'create '*) echo "$3" >>"$mine/$2" ;;
  'ps '*) held container ;;
  'network ls' | 'volume ls' | 'image ls') held "$1" ;;
  'network rm' | 'volume rm' | 'image rm') kind=$1; shift 2; drop "$kind" "$@" ;;
  'image inspect') grep -qxF -- "$3" pulled 2>/dev/null ;;
  'pull '*)
    [ ! -e refuses ] || { cat refuses >&2; exit 1; }
    last "$@" >>pulled ;;
  'run --detach')
    while [ "$1" != --name ]; do shift; done
    echo "$2" | tee -a "$mine/container" ;;
  'rm --force') shift 3; drop container "$@" ;;
  'exec '*)
    [ ! -e silent ] || ! echo "$2" | grep -qF -- "$(cat silent)" || exit 1
    held container | grep -qxF -- "$2" ;;
  'port '*) echo "127.0.0.1:$((40000 + $(grep -c '^run ' calls)))" ;;
  'inspect '*) held container | grep -xF -- "$(last "$@")" ;;
esac
`
    )
    yield* fs.chmod(`${directory}/bin/docker`, 0o755)
    yield* fs.symlink(process.execPath, `${directory}/bin/bun`)
    yield* fs.writeFileString(`${directory}/bin/git-lfs`, '#!/bin/sh\n')
    yield* fs.chmod(`${directory}/bin/git-lfs`, 0o755)

    const executable = (path: string, script: string) =>
      Effect.andThen(fs.writeFileString(path, script), fs.chmod(path, 0o755))

    const imageRoot = `${directory}/image`

    if (options.projectImage !== undefined) {
      const has = options.projectImage

      for (const at of ['bin', 'lib', 'lib64', 'etc/ssl/certs'])
        yield* fs.makeDirectory(`${imageRoot}/${at}`, { recursive: true })

      for (const program of imagePrograms)
        if (has.lacks?.includes(program) !== true)
          yield* fs.symlink(`/usr/bin/${program}`, `${imageRoot}/bin/${program}`)

      yield* fs.writeFileString(`${imageRoot}/etc/passwd`, has.passwd ?? 'root:x:0:0::/root:/bin/sh\n')
      yield* executable(`${imageRoot}/bin/id`, `#!/bin/sh\necho ${has.uid ?? 1000}\n`)

      if (has.lacks?.includes('git-lfs') !== true) yield* executable(`${imageRoot}/bin/git-lfs`, '#!/bin/sh\n')

      yield* executable(`${imageRoot}/bin/project-tool`, '#!/bin/sh\necho of the project\n')
      yield* fs.writeFileString(
        `${imageRoot}/${has.musl === true ? 'lib/ld-musl-x86_64.so.1' : 'lib64/ld-linux-x86-64.so.2'}`,
        has.musl === true ? 'musl' : 'GLIBC_PRIVATE'
      )

      if (has.certificates !== false)
        yield* fs.writeFileString(`${imageRoot}/etc/ssl/certs/ca-certificates.crt`, 'certificates')

      if (has.packageManager !== undefined) yield* executable(`${imageRoot}/bin/${has.packageManager}`, '#!/bin/sh\n')

      if (has.docker !== undefined && has.docker !== false)
        yield* executable(
          `${imageRoot}/bin/docker`,
          has.docker === 'hangs' ? '#!/bin/sh\nexec sleep 60\n' : '#!/bin/sh\necho docker "$@"\n'
        )
    }

    const ofProject = (environment: string) =>
      options.projectImage !== undefined && memory.spec(environment)?.image !== kitmanTestImage

    /** Every process of this machine is seen by all Environments, of other tests too: each marks its own by another name. */
    const markerIn = (environment: string) => `${markerPrefix}${environment.replaceAll(/\W/gu, '_')}`

    const here = (environment: string, text: string) => {
      const placed = text
        .replaceAll(inEnvironment, () => `${directory}/${environment}`)
        .replaceAll(workUnitVariable, () => markerIn(environment))

      return ofProject(environment)
        ? placed.replaceAll(/(?<=^|[\s<])\/(?=(?:lib|lib64|etc)\/)/gmu, () => `${imageRoot}/`)
        : placed
    }

    const memory = makeInMemoryEngine({
      run: command =>
        Effect.gen(function* () {
          yield* options.before?.(command) ?? Effect.void
          const [program, ...args] = command.command.map(word => here(command.environment, word))

          const handle = yield* spawner.spawn(
            ChildProcess.make(program ?? 'false', args, {
              stdin: 'ignore',
              extendEnv: false,
              env: {
                PATH: ofProject(command.environment) ? `${imageRoot}/bin` : `${directory}/bin:/usr/bin:/bin`,
                HOME: `${directory}/${command.environment}/.home`,
                KITMAN_TEST_DOCKER: `${directory}/${command.environment}/.docker`,
                ...Object.fromEntries(
                  Object.entries(command.env ?? {}).map(([name, value]) => [
                    here(command.environment, name),
                    here(command.environment, value)
                  ])
                )
              },
              forceKillAfter: '1 second'
            })
          )

          yield* Stream.runForEach(Stream.decodeText(handle.all), command.print)

          // A signal ended one with no exit code.
          const exitCode = Number(yield* Effect.orElseSucceed(handle.exitCode, () => 143))

          // The spawner would stop what the command left running, which a VM does not.
          if (exitCode === 0) yield* Effect.asVoid(handle.unref)

          return exitCode !== 0 && options.runsOutOfMemory?.(command) === true
            ? { exitCode, outOfMemory: true as const }
            : { exitCode }
        }).pipe(Effect.scoped, Effect.orDie)
    })

    const engine = Context.get(yield* Layer.build(memory.layer), Engine)

    const digestOf = (file: string) => Effect.map(fs.readFile(file), bytes => Bun.SHA256.hash(bytes, 'hex'))

    const running: EngineValue = {
      ...engine,
      save: (environment, file) =>
        Effect.gen(function* () {
          yield* engine.save(environment, file)
          yield* Effect.gen(function* () {
            const from = `${directory}/${environment}`
            yield* runCommand('tar', ['-C', from, '-cf', file, '.'])
            digests.set(file, yield* digestOf(file))
          }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner), Effect.orDie)
          saved.push(file)
        }),
      restore: (file, spec) =>
        Effect.gen(function* () {
          const found = yield* Effect.option(digestOf(file))

          if (Option.getOrUndefined(found) !== digests.get(file))
            return yield* new EngineRefused({ operation: 'start from a snapshot', reason: 'the file is not whole' })

          const environment = yield* engine.restore(file, spec)
          yield* Effect.gen(function* () {
            const to = `${directory}/${environment.id}`
            yield* fs.makeDirectory(to)
            yield* runCommand('tar', ['-C', to, '-xf', file])
          }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner), Effect.orDie)
          restored.push(environment.id)

          return environment
        }),
      create: spec =>
        Effect.tap(engine.create(spec), ({ id }) =>
          Effect.orDie(fs.makeDirectory(`${directory}/${id}/.home`, { recursive: true }))
        ),
      remove: environment =>
        Effect.andThen(
          engine.remove(environment),
          Effect.sync(() => void removed.push(environment))
        ),
      writeFile: (environment, path, bytes) =>
        Effect.andThen(engine.sample(environment), Effect.orDie(fs.writeFile(here(environment, path), bytes))),
      readFile: (environment, path, limit) =>
        Effect.andThen(
          engine.sample(environment),
          fs.readFile(here(environment, path)).pipe(
            Effect.mapError(() => new EnvironmentFileMissing({ environment, path })),
            Effect.filterOrFail(
              ({ byteLength }) => byteLength <= limit,
              () => new EnvironmentFileTooLarge({ path, limit })
            )
          )
        )
    }

    return {
      engine: running,
      memory,
      removed,
      /** The files Environments were saved to. */
      saved,
      /** The Environments made from one of those. */
      restored,
      /** The files each build had, one build after another. */
      contexts: fs.readFileString(`${directory}/contexts`).pipe(Effect.orElseSucceed(() => '')),
      /** What was asked of the Environments' Docker, a command each. */
      dockerCalls: fs.readFileString(`${directory}/docker/calls`).pipe(
        Effect.map(calls => calls.trim().split('\n')),
        Effect.orElseSucceed((): readonly string[] => [])
      ),
      /** Has Docker print `output` and fail whenever it pulls an image. */
      refusePulls: (output: string) => fs.writeFileString(`${directory}/docker/refuses`, output),
      /** Has no Postgres answer whose container's name has `name` in it. */
      silencePostgres: (name: string) => fs.writeFileString(`${directory}/docker/silent`, name),
      /** Ends every container without Docker being asked to. */
      forgetContainers: Effect.forEach(memory.ran, ({ environment }) =>
        fs.remove(`${directory}/${environment}/.docker/container`, { force: true })
      ),
      /** What `mise install` was run for. */
      installed: fs.readFileString(`${directory}/installed`).pipe(Effect.orElseSucceed(() => ''))
    }
  })
