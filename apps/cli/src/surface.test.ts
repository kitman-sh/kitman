import { describe, expect, it } from '@effect/vitest'
import { groupAlive, moduleSurface, surfaceRepository } from '@kitman/agent-runtime/surface.test-support'
import { decodeJsonStringSync } from '@kitman/core/json'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import * as HttpClient from 'effect/http/HttpClient'
import * as Schema from 'effect/Schema'
import * as Stream from 'effect/Stream'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { fileURLToPath } from 'node:url'
import { runEffect } from './commands'
import { chdirScoped, cliTest, exists, failureMessage } from './test-support'

const cli = fileURLToPath(new URL('./index.ts', import.meta.url))

const read = (file: string) => Effect.flatMap(FileSystem.FileSystem, fs => fs.readFileString(file))

/** A git checkout at `dir` that declares these Surfaces. */
const checkout = (dir: string, profile: string, files: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

    yield* surfaceRepository(dir, profile, files)
    yield* spawner.string(ChildProcess.make('git', ['init', '--quiet'], { cwd: dir }))

    return dir
  })

/** The `kitman` process itself, so its exit code and what it prints are what a script sees. */
const startKitman = (cwd: string, args: readonly string[], env: Readonly<Record<string, string>> = {}) =>
  Effect.flatMap(ChildProcessSpawner.ChildProcessSpawner, spawner =>
    spawner.spawn(ChildProcess.make(process.execPath, [cli, ...args], { cwd, stdin: 'ignore', env, extendEnv: true }))
  )

const kitman = (cwd: string, args: readonly string[], env?: Readonly<Record<string, string>>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* startKitman(cwd, args, env)

      const [stdout, stderr, code] = yield* Effect.all(
        [
          Stream.mkString(Stream.decodeText(handle.stdout)),
          Stream.mkString(Stream.decodeText(handle.stderr)),
          handle.exitCode
        ],
        { concurrency: 3 }
      )

      return { stdout, stderr, code: Number(code) }
    })
  )

const web = (root: string, files: Readonly<Record<string, string>> = {}) =>
  checkout(`${root}/repo`, moduleSurface.profile, { ...moduleSurface.files, ...files })

const nothingLeft = (repo: string, stateDir: string) =>
  Effect.gen(function* () {
    expect(groupAlive(Number(yield* read(`${repo}/group`)))).toBe(false)
    expect(yield* exists(stateDir)).toBe(false)
  })

describe('kitman surface run', () => {
  it.live('runs the command against the Surface once it is ready and prepared, and exits with its code', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const repo = yield* web(root)

        const { stdout, stderr, code } = yield* kitman(repo, [
          'surface',
          'run',
          'web',
          '--',
          'sh',
          '-c',
          'echo "$PORT|$KITMAN_SURFACE_ADDRESS|$KITMAN_SURFACE_STATE|$(cat "$KITMAN_SURFACE_STATE/hooks")|$1"; exit 7',
          'sh',
          '--help'
        ])

        const [port = '', address, stateDir = '', hooks, passed] = stdout.trim().split('|')

        expect(Number(port)).toBeGreaterThan(0)
        expect(address).toBe(`http://localhost:${port}/`)
        expect(hooks).toBe('ready prepare ')
        expect(passed).toBe('--help')
        expect(stderr).toBe('')
        expect(code).toBe(7)

        yield* nothingLeft(repo, stateDir)
      })
    )
  )

  it.live('succeeds with a command that does, and leaves nothing of the Surface', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const repo = yield* web(root)

        const { stdout, code } = yield* kitman(repo, [
          'surface',
          'run',
          'web',
          '--',
          'sh',
          '-c',
          'printf %s "$KITMAN_SURFACE_STATE"'
        ])

        expect(code).toBe(0)
        yield* nothingLeft(repo, stdout)
      })
    )
  )

  it.live('fails with what prepare reports without running the command, and leaves nothing of the Surface', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const repo = yield* web(root, {
          'surface/prepare.sh': `printf %s "$KITMAN_SURFACE_STATE" > state
echo '{"problems":[{"message":"the QA login was refused"}]}'`
        })

        const { stderr, code } = yield* kitman(repo, ['surface', 'run', 'web', '--', 'touch', 'ran'])

        expect(code).toBe(1)
        expect(stderr).toContain('the QA login was refused')
        expect(yield* exists(`${repo}/ran`)).toBe(false)
        yield* nothingLeft(repo, yield* read(`${repo}/state`))
      })
    )
  )

  it.live('exits as a shell does when a signal ends the command', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const repo = yield* web(root)
        const { stderr, code } = yield* kitman(repo, ['surface', 'run', 'web', '--', 'sh', '-c', 'kill -TERM $$'])

        expect(stderr).toBe('')
        expect(code).toBe(143)
      })
    )
  )

  it.live('keeps the Secrets prepare names from the command', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const repo = yield* checkout(
          `${root}/repo`,
          moduleSurface.profile.replace("prepare.sh' }", "prepare.sh', secrets: ['QA_PASSWORD'] }"),
          {
            ...moduleSurface.files,
            'surface/prepare.sh': `printf %s "$QA_PASSWORD" > prepared; echo '{"problems":[]}'`
          }
        )

        const { stdout } = yield* kitman(
          repo,
          ['surface', 'run', 'web', '--', 'sh', '-c', 'echo "${QA_PASSWORD-unset} $OTHER"'],
          {
            QA_PASSWORD: 'let-me-in',
            OTHER: 'kept'
          }
        )

        expect(yield* read(`${repo}/prepared`)).toBe('let-me-in')
        expect(stdout).toBe('unset kept\n')
      })
    )
  )

  it.live('refuses a Surface the checkout does not declare, and a run without a command', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const repo = yield* web(root)
        yield* chdirScoped(repo)

        expect(yield* failureMessage(runEffect(['surface', 'run', 'desktop', '--', 'true']))).toContain(
          'it declares web'
        )
        expect(yield* failureMessage(runEffect(['surface', 'run', 'web']))).toContain('Give a command after --')
      })
    )
  )
})

const decodeUp = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      surface: Schema.String,
      address: Schema.String,
      stateDir: Schema.String,
      ports: Schema.Record(Schema.String, Schema.Int)
    })
  )
)

/** What `handle` prints up to the end of its first JSON object. */
const firstJson = (handle: ChildProcessSpawner.ChildProcessHandle) =>
  handle.stdout.pipe(
    Stream.decodeText,
    Stream.scan(
      () => '',
      (all, text) => all + text
    ),
    Stream.filter(text => text.trimEnd().endsWith('}')),
    Stream.runHead,
    Effect.flatMap(Effect.fromOption)
  )

const decodeStateDir = Schema.decodeEffect(Schema.fromJsonString(Schema.Struct({ stateDir: Schema.String })))

describe('closing the terminal', () => {
  it.live.each([
    ['up', ['web', '--json']],
    ['run', ['web', '--', 'sh', '-c', `echo '{"stateDir":"'"$KITMAN_SURFACE_STATE"'"}'; exec sleep 300`]]
  ] as const)('leaves nothing of the Surface when %s gets SIGHUP twice', ([action, args]) =>
    cliTest(root =>
      Effect.gen(function* () {
        // It stops slowly, so the second SIGHUP arrives during teardown.
        const repo = yield* web(root, {
          'surface/up.ts': `process.on('SIGTERM', () => setTimeout(() => process.exit(), 1500))
${moduleSurface.files['surface/up.ts']}`
        })

        const handle = yield* startKitman(repo, ['surface', action, ...args])
        const { stateDir } = yield* decodeStateDir(yield* firstJson(handle))

        process.kill(handle.pid, 'SIGHUP')
        yield* Effect.sleep('200 millis')
        process.kill(handle.pid, 'SIGHUP')

        expect(Number(yield* handle.exitCode)).toBe(130)
        yield* nothingLeft(repo, stateDir)
      })
    )
  )
})

describe('kitman surface up', () => {
  it.live('prints where the Surface is and keeps it up until it is interrupted', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const repo = yield* web(root)
        const handle = yield* startKitman(repo, ['surface', 'up', 'web', '--json'])

        const { surface, address, stateDir, ports } = yield* decodeUp(yield* firstJson(handle))

        expect(surface).toBe('web')
        expect(address).toBe(`http://localhost:${ports['PORT']}/`)
        expect((yield* HttpClient.get(address).pipe(Effect.provide(FetchHttpClient.layer))).status).toBe(200)

        process.kill(handle.pid, 'SIGINT')

        expect(Number(yield* handle.exitCode)).toBe(130)
        yield* nothingLeft(repo, stateDir)
      })
    )
  )
})

describe('kitman surface capture', () => {
  const profile = moduleSurface.profile.replace(
    "prepare: { command: 'sh surface/prepare.sh' },",
    `prepare: { command: 'sh surface/prepare.sh', secrets: ['QA_PASSWORD'] },
        capture: { command: 'sh capture.sh' },
        variants: { phone: { width: 390 }, desktop: { width: 1440 } },`
  )

  const files = {
    ...moduleSurface.files,
    'surface/prepare.sh': `printf %s "$QA_PASSWORD" > "$KITMAN_SURFACE_STATE/session"; echo '{"problems":[]}'`,
    'capture.sh': `input=$(cat)
out=$(printf %s "$input" | sed 's/.*"outDir":"\\([^"]*\\)".*/\\1/')
variant=$(printf %s "$input" | sed 's/.*"variant":\\({[^}]*}\\).*/\\1/')
cp "$KITMAN_SURFACE_STATE/session" "$out/home.txt"
echo '{"captures":[{"target":"home","variant":'"$variant"',"status":"captured","file":"home.txt","mediaType":"text/plain"}],"problems":[]}'`
  }

  const targets = ['--targets', '[{"id":"home","locator":{"path":"/"}}]', '--out', 'shots']

  it.live('captures every declared variant, or those named, and prints them as JSON', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const repo = yield* checkout(`${root}/repo`, profile, files)
        const env = { QA_PASSWORD: 'let-me-in' }
        const every = yield* kitman(repo, ['surface', 'capture', 'web', ...targets], env)

        expect(every.stderr).toBe('')
        expect(decodeJsonStringSync(every.stdout)).toMatchObject({
          captures: [
            { target: 'home', variant: 'phone', status: 'captured', mediaType: 'text/plain' },
            { target: 'home', variant: 'desktop', status: 'captured', mediaType: 'text/plain' }
          ],
          problems: []
        })
        expect(yield* read(`${repo}/shots/desktop/home.txt`)).toBe('let-me-in')

        const one = yield* kitman(repo, ['surface', 'capture', 'web', ...targets, '--variant', 'desktop'], env)

        expect(decodeJsonStringSync(one.stdout)).toMatchObject({ captures: [{ variant: 'desktop' }] })
      })
    )
  )

  it.live('names a Secret no environment variable gives, and targets that are not a list of ids', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const repo = yield* checkout(`${root}/repo`, profile, files)
        yield* chdirScoped(repo)

        expect(yield* failureMessage(runEffect(['surface', 'capture', 'web', ...targets]))).toContain('QA_PASSWORD')

        const twice = '[{"id":"home","locator":1},{"id":"home","locator":2}]'

        expect(
          yield* failureMessage(runEffect(['surface', 'capture', 'web', '--targets', twice, '--out', 'shots']))
        ).toContain('[1].id: Another target is already named home')
      })
    )
  )
})
