import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Stream from 'effect/Stream'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { runCommand } from './command'
import { Engine, EnvironmentFileMissing, EnvironmentFileTooLarge, type EngineValue } from './environment/engine'
// oxlint-disable-next-line anti-slop-effect/no-service-constructor-imports -- a test double, built once for each test
import { type InMemoryCommand, makeInMemoryEngine } from './environment/in-memory-engine.test-support'

/** Where the checks' files are in an Environment. */
const inEnvironment = '/var/tmp/kitman-checks'

/**
 * An in-memory Engine whose commands really run, on this machine, with each Environment's checks in a directory of its
 * own. `mise` stands in for the image's: it names the tools of a `.tool-versions` and records what it installs.
 * `docker` stands in too: it keeps the names of what `create` makes, and does not answer once `docker stop` ran.
 */
export const engineRunningHere = (
  options: { readonly before?: (command: InMemoryCommand) => Effect.Effect<void> } = {}
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-here-' })
    const removed: string[] = []

    // A check may have closed a directory of its own.
    yield* Effect.addFinalizer(() => Effect.ignore(runCommand('chmod', ['-R', 'u+rwX', directory])))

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
cd "${directory}/docker" || exit 1
echo "$*" >>calls
[ ! -e stopped ] || { echo 'Cannot connect to the Docker daemon' >&2; exit 1; }
last() { for last in "$@"; do :; done; echo "$last"; }
held() { cat "$1" 2>/dev/null || :; }
drop() { kind=$1; shift; for name in "$@"; do held "$kind" | grep -vxF -- "$name" >next; mv next "$kind"; done; }
case "$1 $2" in
  'stop '*) touch stopped ;;
  'create '*) echo "$3" >>"$2" ;;
  'ps '*) held container ;;
  'network ls' | 'volume ls' | 'image ls') held "$1" ;;
  'network rm' | 'volume rm' | 'image rm') kind=$1; shift 2; drop "$kind" "$@" ;;
  'image inspect') held pulled | grep -qxF -- "$3" ;;
  'pull '*)
    [ ! -e refuses ] || { cat refuses >&2; exit 1; }
    last "$@" >>pulled ;;
  'run --detach')
    while [ "$1" != --name ]; do shift; done
    echo "$2" | tee -a container ;;
  'rm --force') shift 3; drop container "$@" ;;
  'port '*) echo "127.0.0.1:$((40000 + $(grep -c '^run ' calls)))" ;;
  'inspect '*) held container | grep -xF -- "$(last "$@")" ;;
esac
`
    )
    yield* fs.chmod(`${directory}/bin/docker`, 0o755)
    yield* fs.symlink(process.execPath, `${directory}/bin/bun`)
    yield* fs.writeFileString(`${directory}/bin/git-lfs`, '#!/bin/sh\n')
    yield* fs.chmod(`${directory}/bin/git-lfs`, 0o755)

    const here = (environment: string, text: string) =>
      text.replaceAll(inEnvironment, () => `${directory}/${environment}`)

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
                PATH: `${directory}/bin:/usr/bin:/bin`,
                HOME: directory,
                ...Object.fromEntries(
                  Object.entries(command.env ?? {}).map(([name, value]) => [name, here(command.environment, value)])
                )
              },
              forceKillAfter: '1 second'
            })
          )

          yield* Stream.runForEach(Stream.decodeText(handle.all), command.print)

          // A signal ended one with no exit code.
          return { exitCode: Number(yield* Effect.orElseSucceed(handle.exitCode, () => 143)) }
        }).pipe(Effect.scoped, Effect.orDie)
    })

    const engine = Context.get(yield* Layer.build(memory.layer), Engine)

    const running: EngineValue = {
      ...engine,
      create: spec => Effect.tap(engine.create(spec), ({ id }) => Effect.orDie(fs.makeDirectory(`${directory}/${id}`))),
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
      /** What was asked of the Environments' Docker, a command each. */
      dockerCalls: fs.readFileString(`${directory}/docker/calls`).pipe(
        Effect.map(calls => calls.trim().split('\n')),
        Effect.orElseSucceed((): readonly string[] => [])
      ),
      /** Has Docker print `output` and fail whenever it pulls an image. */
      refusePulls: (output: string) => fs.writeFileString(`${directory}/docker/refuses`, output),
      /** Ends every container without Docker being asked to. */
      forgetContainers: fs.remove(`${directory}/docker/container`),
      /** What `mise install` was run for. */
      installed: fs.readFileString(`${directory}/installed`).pipe(Effect.orElseSucceed(() => ''))
    }
  })
