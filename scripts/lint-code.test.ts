import * as BunServices from '@effect/platform-bun/BunServices'
import { expect, test } from 'bun:test'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Stream from 'effect/Stream'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

// oxlint picks a compact reporter when it sees an agent's variables, so the test runs as a CI job does.
const agentVariable =
  /^(AI_AGENT|OPENCODE|CLAUDECODE|CLAUDE_CODE|REPL_ID|GEMINI_CLI|CODEX_|COPILOT_CLI|JUNIE_|CURSOR_AGENT)/

const ciEnv = {
  ...Object.fromEntries(Object.entries(Bun.env).filter(([name]) => !agentVariable.test(name))),
  CI: 'true'
}

const lintFixture = (source: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-lint-code-' })
    const file = `${dir}/fixture.ts`

    yield* fs.writeFileString(file, source)

    const linter = yield* spawner.spawn(
      ChildProcess.make('bun', [`${import.meta.dir}/lint-code.ts`, dir], { env: ciEnv, extendEnv: false })
    )

    const [output, exitCode] = yield* Effect.all([Stream.mkString(Stream.decodeText(linter.all)), linter.exitCode], {
      concurrency: 2
    })

    return { dir, file, exitCode: Number(exitCode), lines: output.split('\n') }
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise)

test(
  'prints each diagnostic of a failing run as file:line:col, rule and message, and fails',
  () =>
    lintFixture('const a = 1\nconst b = 2\nconst c = 3\n\nexport { a, b, c }\n').then(
      ({ dir, file, exitCode, lines }) => {
        expect(exitCode).toBe(1)
        expect(lines).toEqual(
          expect.arrayContaining([
            `${file}:2:1: error anti-slop(require-readable-spacing): Expected blank line before this statement.`,
            `${file}:3:1: error anti-slop(require-readable-spacing): Expected blank line before this statement.`,
            `lint:code: oxlint on ${dir} exited with 1`
          ])
        )
      }
    ),
  60_000
)

test(
  'passes a clean run',
  () =>
    lintFixture('const a = 1\n\nexport { a }\n').then(({ exitCode, lines }) => {
      expect(exitCode).toBe(0)
      expect(lines.filter(line => line.includes(' error '))).toEqual([])
    }),
  60_000
)
