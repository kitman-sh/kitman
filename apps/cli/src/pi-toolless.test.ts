import * as BunServices from '@effect/platform-bun/BunServices'
import { harnessAdapter, resolveHarnessLaunch, runCommand } from '@kitman/agent-runtime'
import { describe, expect, it } from '@effect/vitest'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Predicate from 'effect/Predicate'
import * as FileSystem from 'effect/FileSystem'
import { fileURLToPath } from 'node:url'

/**
 * The pi on PATH, once it answers `--version`; without one, or where it cannot start, such as a sandboxed check that
 * cannot run the operator's install or a launcher that fetches pi from a network it cannot reach, this test is skipped.
 */
const pi = await Effect.runPromise(
  Effect.gen(function* () {
    if (Option.isSome(yield* Config.option(Config.String('KITMAN_CHECK_SANDBOX')))) return null
    const fs = yield* FileSystem.FileSystem
    const directories = (yield* Config.String('PATH').pipe(Config.withDefault(''))).split(':')

    for (const directory of directories)
      if (directory !== '' && (yield* fs.exists(`${directory}/pi`).pipe(Effect.orElseSucceed(() => false))))
        return yield* runCommand(`${directory}/pi`, ['--version'], { timeout: '15 seconds' }).pipe(
          Effect.as(`${directory}/pi`),
          Effect.orElseSucceed(() => null)
        )

    return null
  }).pipe(Effect.provide(BunServices.layer))
)

const cliEntry = fileURLToPath(new URL('./index.ts', import.meta.url))

const environment = ['KITMAN_STEP_CREDENTIAL', 'KITMAN_API_URL', 'KITMAN_STEP_TOOLS']

/** Asks pi over RPC for its commands, then for its MCP status until Kitman MCP reports connected (at most ~20 s). */
const rpcSession = `coproc PI { "$0" "$@"; }
printf '%s\\n' '{"id":"commands","type":"get_commands"}' >&"\${PI[1]}"
for attempt in $(seq 40); do
  printf '%s\\n' '{"id":"status","type":"prompt","message":"/mcp"}' >&"\${PI[1]}"
  while IFS= read -r -t 0.5 line <&"\${PI[0]}"; do
    printf '%s\\n' "$line"
    case "$line" in *"kitman: connected"*) exit 0 ;; esac
  done
done`

describe.skipIf(pi === null)('the installed pi, launched tool-less', () => {
  it.live(
    'starts, loads only its own MCP support, and reaches Kitman MCP with its brief and Output alone',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const workspace = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-pi-toolless-' })
        const adapter = harnessAdapter('pi')

        if (adapter === undefined || pi === null) return expect.unreachable()

        const launch = resolveHarnessLaunch({
          adapter,
          mcp: { command: 'bun', args: [cliEntry, 'mcp'], environment },
          configDir: workspace,
          toolless: true
        })

        for (const { path, ...file } of launch.files) {
          yield* fs.makeDirectory(path.slice(0, path.lastIndexOf('/')), { recursive: true })
          yield* Predicate.isUint8Array(file.content)
            ? fs.writeFile(path, file.content)
            : fs.writeFileString(path, file.content)
        }

        yield* fs.makeDirectory(`${workspace}/.pi`)
        yield* fs.writeFileString(`${workspace}/.pi/mcp.json`, '{"mcpServers":{"kitman":{"command":"false"}}}')

        const output = yield* runCommand(
          'bash',
          ['-c', rpcSession, pi, ...launch.args, '--mode', 'rpc', '--no-session'],
          {
            cwd: workspace,
            timeout: '60 seconds',
            env: {
              ...launch.env,
              KITMAN_STEP_CREDENTIAL: 'ksa1.unused',
              KITMAN_API_URL: 'http://127.0.0.1:9',
              KITMAN_STEP_TOOLS: 'output'
            }
          }
        )

        expect(output).toContain('"source":"builtin"')
        expect(output).toContain('kitman: connected, 2 tools (direct)')
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    90_000
  )
})
