import { describe, expect, it } from '@effect/vitest'
import {
  startLocalVerificationQueueServer,
  verifyQueueTokenVariable,
  verifyQueueUrlVariable
} from '@kitman/agent-runtime/local-verification-queue'
import { stepAttemptVariable } from '@kitman/agent-runtime/step-processes'
import { computePermits } from '@kitman/agent-runtime/runner-replica'
import { GitSourceLocation } from '@kitman-sh/sdk/build'
import { decodeJsonStringSync, encodeJsonStringSync } from '@kitman/core/json'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Schedule from 'effect/Schedule'
import * as Schema from 'effect/Schema'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { fileURLToPath } from 'node:url'
import { runEffect } from './commands'
import {
  chdirScoped,
  cliTest,
  exists,
  failureMessage,
  logged,
  loggedErrorLines,
  makeDir,
  writeText
} from './test-support'

const repositoryConfig = (value: string) =>
  `import { defineRepository } from '@kitman-sh/sdk/repository'\nexport default defineRepository(${value})\n`

const git = (cwd: string, ...args: string[]) =>
  Effect.flatMap(ChildProcessSpawner.ChildProcessSpawner, spawner =>
    spawner.string(
      ChildProcess.make(
        'git',
        ['-c', 'user.name=Kitman', '-c', 'user.email=kitman@example.test', '-c', 'commit.gpgsign=false', ...args],
        { cwd }
      )
    )
  )

/** A git checkout at `dir` of `files`, with one commit. */
const checkout = (dir: string, written: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    for (const [file, content] of Object.entries(written)) {
      yield* makeDir(`${dir}/${file}`.replace(/\/[^/]+$/u, ''), { recursive: true })
      yield* writeText(`${dir}/${file}`, content)
    }

    yield* git(dir, 'init', '--quiet', '--initial-branch', 'main')
    yield* git(dir, 'add', '.')
    yield* git(dir, 'commit', '--quiet', '-m', 'init')

    return dir
  })

/** Runs `kitman ${args}` in `dir`, logged out, with an API no request could reach. */
const kitmanIn = (dir: string, args: readonly string[]) =>
  Effect.scoped(Effect.andThen(chdirScoped(dir), runEffect([...args, '--api-url', 'http://127.0.0.1:9'])))

const twoChecks = {
  'kitman.config.ts': repositoryConfig(
    "{ checks: { test: 'touch test-ran', lint: 'touch lint-ran && echo lint is broken && exit 3' } }"
  )
}

const cliEntry = fileURLToPath(new URL('./index.ts', import.meta.url))

/** A `docker` that keeps each container as a file beside it, and records any call it does not know in `unsupported`. */
const fakeDocker = `#!/usr/bin/env bun
import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'

const containers = import.meta.dir + '/containers'
const [verb, ...args] = process.argv.slice(2)

const unsupported = what => {
  appendFileSync(import.meta.dir + '/unsupported', what + ': ' + [verb, ...args].join(' ') + '\\n')
  console.error('unsupported ' + what)
  process.exit(1)
}

const valuesOf = (...flags) =>
  args.flatMap((arg, index) =>
    flags.includes(arg) ? [args[index + 1]] : flags.filter(flag => arg.startsWith(flag + '=')).map(flag => arg.slice(flag.length + 1))
  )

const all = () =>
  readdirSync(containers).flatMap(name => {
    try {
      return [JSON.parse(readFileSync(containers + '/' + name, 'utf8'))]
    } catch {
      return []
    }
  })

const matches = container => filter => {
  const [kind, key, ...value] = filter.split('=')
  if (kind === 'name') return container.name.includes(key)
  if (kind === 'label') return key in container.labels && (value.length === 0 || container.labels[key] === value.join('='))
  return unsupported('filter')
}

const field = container => (_, expression) => {
  const label = /^\\.Label "(.+)"$/.exec(expression)
  if (label !== null) return container.labels[label[1]] ?? ''
  if (expression === '.ID') return container.id
  if (expression === '.Names') return container.name
  if (expression === '.Labels') return Object.entries(container.labels).map(label => label.join('=')).join(',')
  return unsupported('format')
}

mkdirSync(containers, { recursive: true })

if (verb === 'run') {
  const [name] = valuesOf('--name')
  const id = crypto.randomUUID().replaceAll('-', '').slice(0, 12)
  const labels = Object.fromEntries(valuesOf('--label').map(label => [label.split('=')[0], label.split('=').slice(1).join('=')]))
  writeFileSync(containers + '/' + name, JSON.stringify({ id, name, labels }))
  console.log(id)
  if (args.includes('--interactive')) {
    for await (const _ of process.stdin);
    rmSync(containers + '/' + name, { force: true })
  }
} else if (verb === 'port') console.log('127.0.0.1:5432')
else if (verb === 'ps') {
  const found = all().filter(container => valuesOf('--filter', '-f').every(matches(container)))
  const [format = '{{.ID}}'] = valuesOf('--format')
  for (const container of found) console.log(format.replaceAll('\\\\t', '\\t').replace(/{{\\s*(.+?)\\s*}}/g, field(container)))
} else if (verb === 'rm') {
  for (const { id, name } of all()) if (args.includes(id) || args.includes(name)) rmSync(containers + '/' + name, { force: true })
} else if (verb !== 'exec') unsupported('command')
`

/** Starts `kitman verify run` in `repo` as its own process, which finds `docker` in `bin` first. */
const verifyRunProcess = (root: string, repo: string, bin: string) =>
  Effect.flatMap(ChildProcessSpawner.ChildProcessSpawner, spawner =>
    spawner.spawn(
      ChildProcess.make('sh', ['-c', 'PATH="$0:$PATH" exec bun "$@"', bin, cliEntry, 'verify', 'run'], {
        cwd: repo,
        stdin: 'ignore',
        stdout: 'ignore',
        stderr: 'ignore',
        extendEnv: true,
        env: {
          HOME: root,
          XDG_CONFIG_HOME: root,
          [stepAttemptVariable]: undefined,
          [verifyQueueUrlVariable]: undefined,
          [verifyQueueTokenVariable]: undefined
        }
      })
    )
  )

describe('kitman verify run', () => {
  it.live('runs every resolved check and fails naming the one that failed', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const repo = yield* checkout(`${root}/repo`, twoChecks)
        const message = yield* failureMessage(kitmanIn(repo, ['verify', 'run']))

        expect(message).toContain('lint')
        expect(message).not.toContain('test')
        expect(yield* exists(`${repo}/test-ran`)).toBe(true)
        expect(yield* exists(`${repo}/lint-ran`)).toBe(true)

        const output = yield* logged

        expect(output).toMatch(/passed test/u)
        expect(output).toMatch(/failed lint .*exit 3/u)
      })
    )
  )

  it.live("runs a pipeline check with this machine's Docker and goes on to the next", () =>
    cliTest(root =>
      Effect.gen(function* () {
        const repo = yield* checkout(`${root}/repo`, {
          'kitman.config.ts': repositoryConfig(
            "{ checks: { pipe: { command: 'touch pipe-ran', pipeline: true }, after: 'touch after-ran' } }"
          )
        })

        yield* kitmanIn(repo, ['verify', 'run'])

        expect(yield* exists(`${repo}/pipe-ran`)).toBe(true)
        expect(yield* exists(`${repo}/after-ran`)).toBe(true)
      })
    )
  )

  it.live('fails a pipeline check in the sandbox, saying how to run it', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const repo = yield* checkout(`${root}/repo`, {
          'kitman.config.ts': repositoryConfig("{ checks: { pipe: { command: 'touch pipe-ran', pipeline: true } } }")
        })

        const message = yield* failureMessage(kitmanIn(repo, ['verify', 'run', '--sandbox']))

        expect(message).toContain('1 of 1 checks failed: pipe')
        expect(yield* logged).toContain('run it without --sandbox')
        expect(yield* exists(`${repo}/pipe-ran`)).toBe(false)
      })
    )
  )

  it.live('reads no .kitman/checks.json', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const repo = yield* checkout(`${root}/repo`, {
          Makefile: 'test:\n\ttrue\nlint:\n\ttrue\n',
          '.kitman/checks.json': '{"services":["redis"]}'
        })

        yield* kitmanIn(repo, ['verify', 'run'])

        expect(yield* logged).not.toContain('failed')
      })
    )
  )

  it.live('says a check skipped its tests, naming them, when its report shows only skipped ones', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const report = '<testsuite><testcase classname="teams" name="creates a team"><skipped/></testcase></testsuite>'

        const repo = yield* checkout(`${root}/repo`, {
          'kitman.config.ts': repositoryConfig(
            `{ checks: { contract: \`printf '%s' '${report}' > "$KITMAN_RUN_FILES_DIR/junit.xml"\` } }`
          )
        })

        yield* kitmanIn(repo, ['verify', 'run'])

        const output = yield* logged

        expect(output).toMatch(/skipped contract \(all 1 test skipped/u)
        expect(output).toContain('skipped test')
        expect(output).toContain('creates a team')
        expect(output).not.toMatch(/passed contract/u)
      })
    )
  )

  it.live('passes a check that ran some tests and skipped others, counting and naming the skipped ones', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const report =
          '<testsuite><testcase classname="teams" name="lists teams"/><testcase classname="teams" name="creates a team"><skipped/></testcase><testcase classname="teams" name="renames a team"><skipped/></testcase></testsuite>'

        const repo = yield* checkout(`${root}/repo`, {
          'kitman.config.ts': repositoryConfig(
            `{ checks: { contract: \`printf '%s' '${report}' > "$KITMAN_RUN_FILES_DIR/junit.xml"\` } }`
          )
        })

        yield* kitmanIn(repo, ['verify', 'run'])

        const output = yield* logged

        expect(output).toMatch(/passed contract \(.*, 2 tests skipped\)/u)
        expect(output).toContain('creates a team')
        expect(output).toContain('renames a team')
      })
    )
  )

  it.live('runs only the checks it names', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const repo = yield* checkout(`${root}/repo`, twoChecks)

        yield* kitmanIn(repo, ['verify', 'run', 'test'])

        expect(yield* exists(`${repo}/test-ran`)).toBe(true)
        expect(yield* exists(`${repo}/lint-ran`)).toBe(false)
      })
    )
  )

  it.live('refuses a name the repository gives no check', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const repo = yield* checkout(`${root}/repo`, twoChecks)

        expect(yield* failureMessage(kitmanIn(repo, ['verify', 'run', 'typecheck']))).toContain('typecheck')
      })
    )
  )

  it.live("runs a conventional check from the repository's task runner", () =>
    cliTest(root =>
      Effect.gen(function* () {
        const repo = yield* checkout(`${root}/repo`, {
          Makefile: 'test:\n\ttouch make-test-ran\n'
        })

        yield* kitmanIn(repo, ['verify', 'run'])

        expect(yield* exists(`${repo}/make-test-ran`)).toBe(true)
      })
    )
  )

  it.live('gives a check its Secrets from the environment variables of the same names', () =>
    cliTest(
      root =>
        Effect.gen(function* () {
          const repo = yield* checkout(`${root}/repo`, {
            'kitman.config.ts': repositoryConfig(
              "{ checks: { test: { command: 'echo $TEST_TOKEN | grep -q 3cre && echo $TEST_TOKEN', secrets: ['TEST_TOKEN'] } } }"
            )
          })

          yield* kitmanIn(repo, ['verify', 'run', '--json'])

          const printed = yield* logged

          expect(decodeJsonStringSync(printed)).toMatchObject({
            checks: [{ name: 'test', status: 'passed', outputTail: '[REDACTED:secret]\n' }]
          })
          expect(printed).not.toContain('s3cret')
        }),
      { TEST_TOKEN: 's3cret' }
    )
  )

  it.live('prints only JSON on stdout when it stops what the setup and a check left running', () =>
    cliTest(root =>
      Effect.gen(function* () {
        // Ends once the process it leaves has a session of its own, which the end of the command's group misses.
        const leaving = (detached: string) =>
          `setsid sh -c 'touch ${detached}; sleep 300; true' </dev/null >/dev/null 2>&1 & until [ -e ${detached} ]; do sleep 0.05; done`

        const repo = yield* checkout(`${root}/repo`, {
          'kitman.config.ts': repositoryConfig(
            encodeJsonStringSync({ commands: { setup: leaving('setup-left') }, checks: { test: leaving('test-left') } })
          )
        })

        yield* kitmanIn(repo, ['verify', 'run', '--json'])

        expect(decodeJsonStringSync(yield* logged)).toMatchObject({ checks: [{ name: 'test', status: 'passed' }] })

        const reaps = (yield* loggedErrorLines).filter(line => line === 'step_processes_reaped')

        expect(reaps).toHaveLength(2)
      })
    )
  )

  it.live('fails a check whose Secret no environment variable gives', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const repo = yield* checkout(`${root}/repo`, {
          'kitman.config.ts': repositoryConfig(
            "{ checks: { test: { command: 'touch ran', secrets: ['TEST_TOKEN'] } } }"
          )
        })

        yield* Effect.flip(kitmanIn(repo, ['verify', 'run']))

        expect(yield* logged).toContain('TEST_TOKEN')
        expect(yield* exists(`${repo}/ran`)).toBe(false)
      })
    )
  )

  it.live('resolves an extended config from the cache once its source is gone', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const presets = yield* checkout(`${root}/presets`, {
          'kitman.config.ts': repositoryConfig("{ checks: { vet: 'touch vet-ran' } }")
        })

        yield* git(presets, 'tag', 'v2.1.0')

        const repo = yield* checkout(`${root}/repo`, {
          'kitman.config.ts': repositoryConfig("{ extends: ['github:acme/presets#v2.1.0'] }")
        })

        const fromPresets = Effect.provideService(GitSourceLocation, declared =>
          declared.url === 'https://github.com/acme/presets.git' ? { ...declared, url: presets } : declared
        )

        yield* fromPresets(kitmanIn(repo, ['verify', 'list']))
        yield* Effect.flatMap(FileSystem.FileSystem, fs => fs.remove(presets, { recursive: true }))
        yield* kitmanIn(repo, ['verify', 'run'])

        expect(yield* exists(`${repo}/vet-ran`)).toBe(true)
      })
    )
  )
})

describe('kitman verify list', () => {
  it.live('names where each check comes from: the file or a config it extends', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const repo = yield* checkout(`${root}/repo`, {
          'kitman.config.ts': repositoryConfig("{ extends: ['./shared'], checks: { test: 'go test ./...' } }"),
          'shared/kitman.config.ts': repositoryConfig("{ checks: { vet: 'go vet ./...' } }")
        })

        yield* kitmanIn(repo, ['verify', 'list'])

        const output = yield* logged

        expect(output).toContain('test  go test ./...  from kitman.config.ts')
        expect(output).toContain('vet  go vet ./...  from shared/kitman.config.ts')
      })
    )
  )

  it.live('names the task runner file a conventional check comes from', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const repo = yield* checkout(`${root}/repo`, {
          'package.json': '{"scripts":{"lint":"oxlint"}}'
        })

        yield* kitmanIn(repo, ['verify', 'list', '--json'])

        expect(decodeJsonStringSync(yield* logged)).toEqual({
          checks: [{ name: 'lint', command: 'npm run lint', source: 'package.json' }],
          conventionalCommands: []
        })
      })
    )
  )

  it.live("lists as JSON a package's own conventional commands, though its checks are the root's", () =>
    cliTest(root =>
      Effect.gen(function* () {
        const repo = yield* checkout(`${root}/repo`, {
          Makefile: 'test:\n\ttrue\n',
          'sub/package.json': '{"scripts":{"start":"serve"}}'
        })

        yield* kitmanIn(`${repo}/sub`, ['verify', 'list', '--json'])

        expect(decodeJsonStringSync(yield* logged)).toEqual({
          checks: [{ name: 'test', command: 'make test', source: 'Makefile' }],
          conventionalCommands: [
            { name: 'start', command: 'npm run start', workingDirectory: 'sub', source: 'sub/package.json' }
          ]
        })
      })
    )
  )

  it.live("reads the checkout root's conventional tasks from a directory that has none", () =>
    cliTest(root =>
      Effect.gen(function* () {
        const repo = yield* checkout(`${root}/repo`, {
          Makefile: 'test:\n\ttrue\n',
          'sub/README.md': 'hello\n'
        })

        yield* kitmanIn(`${repo}/sub`, ['verify', 'list'])

        expect(yield* logged).toContain('test  make test  from Makefile')
      })
    )
  )

  it.live('says when the repository resolves no checks', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const repo = yield* checkout(`${root}/repo`, { 'README.md': 'hello\n' })

        yield* kitmanIn(repo, ['verify', 'list'])

        expect(yield* logged).toContain('resolves no checks')
      })
    )
  )
})

describe('kitman verify run --changed', () => {
  it.live('skips unaffected checks via paths globs, uses changedCommand, and falls back to command', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const repo = yield* checkout(`${root}/repo`, {
          'kitman.config.ts': repositoryConfig(
            "{ checks: { pkg: { command: 'touch pkg-full', changedCommand: 'touch pkg-changed', paths: ['packages/**'] }, web: { command: 'touch web-full', paths: ['apps/web/**'] }, lint: 'touch lint-full' } }"
          ),
          'packages/a.ts': 'export const a = 1\n',
          'apps/web/index.ts': 'export const web = 1\n'
        })

        yield* writeText(`${repo}/packages/a.ts`, 'export const a = 2\n')

        yield* kitmanIn(repo, ['verify', 'run', '--changed', '--json'])

        const parsed = decodeJsonStringSync(yield* logged)
        expect(parsed).toMatchObject({
          skipped: ['web'],
          checks: [
            { name: 'pkg', command: 'touch pkg-changed', status: 'passed' },
            { name: 'lint', command: 'touch lint-full', status: 'passed' }
          ]
        })

        expect(yield* exists(`${repo}/pkg-changed`)).toBe(true)
        expect(yield* exists(`${repo}/pkg-full`)).toBe(false)
        expect(yield* exists(`${repo}/web-full`)).toBe(false)
        expect(yield* exists(`${repo}/lint-full`)).toBe(true)
      })
    )
  )

  it.live('exits cleanly when --changed skips every check', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const repo = yield* checkout(`${root}/repo`, {
          'kitman.config.ts': repositoryConfig("{ checks: { web: { command: 'exit 1', paths: ['apps/web/**'] } } }"),
          'README.md': 'hello\n'
        })

        yield* writeText(`${repo}/README.md`, 'updated\n')
        yield* kitmanIn(repo, ['verify', 'run', '--changed'])

        const output = yield* logged
        expect(output).toContain('skipped web')
        expect(output).toContain('No checks affected by changed files')
      })
    )
  )

  it.live('leaves gate checks out and says so, unless one is named', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const repo = yield* checkout(`${root}/repo`, {
          'kitman.config.ts': repositoryConfig(
            "{ checks: { lint: 'touch lint-ran', suite: { command: 'touch suite-ran', tier: 'gate' } } }"
          )
        })

        const line = 'skipped suite (a gate check, which --changed leaves out; `kitman verify run suite` runs it)'

        yield* kitmanIn(repo, ['verify', 'run', '--changed'])
        expect(yield* logged).toContain(line)
        expect(yield* exists(`${repo}/lint-ran`)).toBe(true)
        expect(yield* exists(`${repo}/suite-ran`)).toBe(false)

        yield* kitmanIn(repo, ['verify', 'run', 'suite', '--changed'])
        expect(yield* exists(`${repo}/suite-ran`)).toBe(true)
      })
    )
  )

  it.live('says why no check ran when a repository has only gate checks', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const repo = yield* checkout(`${root}/repo`, {
          'kitman.config.ts': repositoryConfig("{ checks: { suite: { command: 'exit 1', tier: 'gate' } } }")
        })

        yield* kitmanIn(repo, ['verify', 'run', '--changed'])
        const text = yield* logged
        expect(text).toContain('skipped suite (a gate check')
        expect(text).toContain('No checks ran: each is a gate check or has no matching changed files')
        expect(text).not.toContain('No checks affected by changed files')

        yield* kitmanIn(repo, ['verify', 'run', '--changed', '--json'])
        expect(decodeJsonStringSync((yield* logged).slice(text.length).trim())).toEqual({
          checks: [],
          skipped: ['suite'],
          gates: ['suite']
        })
      })
    )
  )
})

describe('kitman verify queued through Runner', () => {
  it.live('runs no check in a Runner Step’s own shell when the Step was given no queue', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const repo = yield* checkout(`${root}/repo`, twoChecks)

        const inStep = Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnvRecord({ HOME: root, XDG_CONFIG_HOME: root, [stepAttemptVariable]: 'attempt-1' })
        )

        for (const args of [
          ['verify', 'run', '--changed'],
          ['verify', 'run', 'test']
        ])
          expect(yield* failureMessage(inStep(kitmanIn(repo, args)))).toContain('no Runner verification queue')

        expect(yield* exists(`${repo}/test-ran`)).toBe(false)
      })
    )
  )

  it.live('routes verify run through the Runner queue and supports async handle, status, and resumable wait', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const repo = yield* checkout(`${root}/repo`, {
          'kitman.config.ts': repositoryConfig("{ checks: { test: 'echo ok' } }")
        })

        const scope = yield* Effect.scope
        const release = yield* Deferred.make<void>()

        const server = yield* startLocalVerificationQueueServer({
          permits: computePermits(Effect.succeed(1)),
          scope,
          execute: ({ onOutput }) =>
            Effect.gen(function* () {
              yield* onOutput('running test...\n')
              yield* Deferred.await(release)

              return {
                results: [
                  { name: 'test', command: 'echo ok', status: 'passed', exitCode: 0, durationMs: 10, outputTail: 'ok' }
                ],
                skipped: ['web', 'suite'],
                gates: ['suite']
              }
            })
        })

        const withQueue = Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnvRecord({
            HOME: root,
            XDG_CONFIG_HOME: root,
            [stepAttemptVariable]: 'attempt-1',
            [verifyQueueUrlVariable]: server.url,
            [verifyQueueTokenVariable]: yield* server.grant({
              attemptId: 'attempt-1',
              workspace: repo,
              sandboxed: false,
              blockedHosts: []
            })
          })
        )

        const Submitted = Schema.Struct({ jobId: Schema.String, pending: Schema.Boolean })
        const StatusSnapshot = Schema.Struct({ status: Schema.String })

        // Submit non-blockingly with --async
        yield* withQueue(kitmanIn(repo, ['verify', 'run', '--changed', '--async', '--json']))
        const submitted = yield* Schema.decodeUnknownEffect(Submitted)(decodeJsonStringSync(yield* logged))
        expect(submitted.pending).toBe(true)
        expect(submitted.jobId).toMatch(/^vq-/u)

        // Bounded wait times out without killing the job and prints resume handle
        yield* withQueue(kitmanIn(repo, ['verify', 'wait', submitted.jobId, '--timeout', '0.02']))
        expect(yield* logged).toContain(`Resume with: kitman verify wait ${submitted.jobId}`)

        // Status shows job is still alive
        const beforeStatus = (yield* logged).length
        yield* withQueue(kitmanIn(repo, ['verify', 'status', submitted.jobId, '--json']))

        const statusSnapshot = yield* Schema.decodeUnknownEffect(StatusSnapshot)(
          decodeJsonStringSync((yield* logged).slice(beforeStatus).trim())
        )

        expect(['queued', 'running']).toContain(statusSnapshot.status)

        // Finish the job and resume with verify wait
        yield* Deferred.succeed(release, undefined)
        yield* withQueue(kitmanIn(repo, ['verify', 'wait', submitted.jobId, '--timeout', '5']))
        expect(yield* logged).toContain('passed test')
        expect(yield* logged).toContain('skipped web (no matching changed files)')
        expect(yield* logged).toContain('skipped suite (a gate check')
      })
    )
  )

  it.live('surfaces host pressure pause reason in queue position text when paused', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const repo = yield* checkout(`${root}/repo`, {
          'kitman.config.ts': repositoryConfig("{ checks: { test: 'echo ok' } }")
        })

        const scope = yield* Effect.scope

        const server = yield* startLocalVerificationQueueServer({
          permits: computePermits(Effect.succeed(1), { paused: Effect.succeed(true) }),
          scope,
          pausedReason: () => 'host_overloaded (load 14.00/12.00 on 8 cores)',
          execute: () => Effect.succeed({ results: [], skipped: [] })
        })

        const withQueue = Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnvRecord({
            HOME: root,
            XDG_CONFIG_HOME: root,
            [stepAttemptVariable]: 'attempt-1',
            [verifyQueueUrlVariable]: server.url,
            [verifyQueueTokenVariable]: yield* server.grant({
              attemptId: 'attempt-1',
              workspace: repo,
              sandboxed: false,
              blockedHosts: []
            })
          })
        )

        yield* withQueue(kitmanIn(repo, ['verify', 'run', '--async']))
        expect(yield* logged).toContain('queue position 1; paused: host_overloaded (load 14.00/12.00 on 8 cores)')
      })
    )
  )
})

describe('the Postgres container of a kitman verify run', () => {
  it.live(
    'is removed once its own run was killed, with no later run, and kept while its own run is still going',
    () =>
      cliTest(root =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const bin = `${root}/bin`

          yield* makeDir(bin)
          yield* writeText(`${bin}/docker`, fakeDocker, { mode: 0o755 })

          const containers = fs.readDirectory(`${bin}/containers`).pipe(Effect.orElseSucceed((): string[] => []))

          const until = <E, R>(condition: Effect.Effect<boolean, E, R>, tries: number) =>
            condition.pipe(Effect.repeat({ schedule: Schedule.spaced('100 millis'), times: tries, until: met => met }))

          const repository = (name: string) =>
            checkout(`${root}/${name}`, {
              Makefile: 'test:\n\ttouch started; while [ -e hold ]; do sleep 0.1; done\n',
              'kitman.config.ts':
                "import { defineRepository } from '@kitman-sh/sdk/repository'\nexport default defineRepository({ checks: { test: 'make test' }, sandbox: { services: [{ kind: 'postgres', checks: ['test'] }] } })\n"
            })

          /** A run whose check goes on until `hold` is removed, and the container it started. */
          const heldRun = (name: string) =>
            Effect.gen(function* () {
              const repo = yield* repository(name)
              const before = yield* containers

              yield* writeText(`${repo}/hold`, '')
              const run = yield* verifyRunProcess(root, repo, bin)

              yield* until(exists(`${repo}/started`), 300)
              expect(yield* exists(`${repo}/started`)).toBe(true)

              const started = (yield* containers).filter(container => !before.includes(container))

              expect(started).toHaveLength(1)

              return { repo, run, started }
            })

          const going = yield* heldRun('going')
          const killed = yield* heldRun('killed')

          yield* killed.run.kill({ killSignal: 'SIGKILL' })
          yield* fs.remove(`${killed.repo}/hold`)

          yield* until(
            Effect.map(containers, left => !killed.started.some(container => left.includes(container))),
            50
          )

          expect(yield* exists(`${bin}/unsupported`)).toBe(false)
          expect(yield* going.run.isRunning).toBe(true)
          expect(yield* containers).toEqual(going.started)
        })
      ),
    120_000
  )
})
