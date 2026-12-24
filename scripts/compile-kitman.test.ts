import * as BunServices from '@effect/platform-bun/BunServices'
import { expect, test } from 'bun:test'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- a fixture written outside the Effect that runs the command
import { mkdirSync, writeFileSync } from 'node:fs'

const root = `${import.meta.dir}/..`

const hostOs = process.platform === 'darwin' ? 'darwin' : 'linux'

const hostArch = process.arch === 'arm64' ? 'arm64' : 'amd64'

const hostBunTarget = `bun-${hostOs}-${hostArch === 'amd64' ? 'x64' : 'arm64'}`

const runWithFakeBun = (
  fakeBunBody: string,
  command: (dir: string) => readonly string[],
  extraEnv: (dir: string) => Record<string, string> = () => ({})
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-compile-signal-' })
        const bin = `${dir}/bin`
        const fakeBun = `${bin}/bun`

        yield* fs.makeDirectory(bin, { recursive: true })
        yield* fs.writeFileString(fakeBun, `#!/bin/sh\n${fakeBunBody}\nexec "${process.execPath}" "$@"\n`)
        yield* fs.chmod(fakeBun, 0o755)

        const ran = Bun.spawnSync([...command(dir)], {
          cwd: root,
          env: {
            ...Bun.env,
            PATH: `${bin}:${Bun.env.PATH ?? ''}`,
            ...extraEnv(dir)
          }
        })

        return {
          exitCode: ran.exitCode,
          signalCode: ran.signalCode,
          stdout: ran.stdout.toString(),
          stderr: ran.stderr.toString()
        }
      })
    ).pipe(Effect.provide(BunServices.layer))
  )

test('compile-kitman exits non-zero and names the signal when bun build is killed by a signal', () =>
  runWithFakeBun('if [ "$1" = "build" ]; then kill -TERM $$; fi', dir => [
    process.execPath,
    `${root}/scripts/compile-kitman.ts`,
    'apps/cli/src/index.ts',
    hostBunTarget,
    `${dir}/kitman`
  ]).then(result => {
    expect(result.exitCode).not.toBe(0)
    expect(result.exitCode).not.toBeNull()
    expect(result.stderr).toContain('SIGTERM')
  }))

test('release/runner/build-package exits non-zero and names the signal when bun build is killed by a signal', () =>
  runWithFakeBun(
    'if [ "$1" = "build" ]; then kill -TERM $$; fi',
    () => [process.execPath, `${root}/release/runner/build-package.ts`],
    dir => ({
      RUNNER_OS: hostOs,
      RUNNER_ARCH: hostArch,
      RUNNER_PACKAGE_OUTPUT: `${dir}/dist`
    })
  ).then(result => {
    expect(result.exitCode).not.toBe(0)
    expect(result.exitCode).not.toBeNull()
    expect(result.stderr).toContain('SIGTERM')
  }))

test('release/runner/build-package exits non-zero and names the signal when compile-kitman is killed by a signal', () =>
  runWithFakeBun(
    'case "$1" in *compile-kitman.ts) kill -TERM $$ ;; esac',
    () => [process.execPath, `${root}/release/runner/build-package.ts`],
    dir => ({
      RUNNER_OS: hostOs,
      RUNNER_ARCH: hostArch,
      RUNNER_PACKAGE_OUTPUT: `${dir}/dist`
    })
  ).then(result => {
    expect(result.exitCode).not.toBe(0)
    expect(result.exitCode).not.toBeNull()
    expect(result.stderr).toContain('SIGTERM')
  }))

test('release/runner/build-package records the order on a native Runner and compiles the target with it', () =>
  runWithFakeBun(
    [
      'case "$1" in',
      '  *compile-kitman.ts) shift 2; echo "compile $1 $(shift 2; echo "$@")" >> "$CALLS"; mkdir -p "$(dirname "$2")"; echo "$1" > "$2"; exit 0 ;;',
      '  *record-runner-bytecode-order.ts) echo "record $(cat "$2")" >> "$CALLS"; echo "first.order,second.order"; exit 0 ;;',
      'esac'
    ].join('\n'),
    dir => [
      'sh',
      '-c',
      `"${process.execPath}" "${root}/release/runner/build-package.ts" >&2 && cat "${dir}/calls" && tar -xOzf "${dir}/dist/kitman-runner-0.0.0-dev-darwin-arm64.tar.gz" kitman-runner-0.0.0-dev-darwin-arm64/kitman-runner`
    ],
    dir => ({
      CALLS: `${dir}/calls`,
      RUNNER_OS: 'darwin',
      RUNNER_ARCH: 'arm64',
      RUNNER_VERSION: '0.0.0-dev',
      RUNNER_PACKAGE_OUTPUT: `${dir}/dist`
    })
  ).then(result => {
    expect(result.exitCode, result.stderr).toBe(0)
    expect(result.stdout.trim().split('\n')).toEqual([
      `compile ${hostBunTarget} --helper-scripts`,
      `record ${hostBunTarget}`,
      'compile bun-darwin-arm64 --helper-scripts --bytecode-order=first.order,second.order',
      'bun-darwin-arm64'
    ])
  }))

test('release/runner/build-package fails when the order cannot be recorded', () =>
  runWithFakeBun(
    'case "$1" in *compile-kitman.ts) exit 0 ;; *record-runner-bytecode-order.ts) echo "runner.order is missing" >&2; exit 1 ;; esac',
    () => [process.execPath, `${root}/release/runner/build-package.ts`],
    dir => ({ RUNNER_OS: hostOs, RUNNER_ARCH: hostArch, RUNNER_PACKAGE_OUTPUT: `${dir}/dist` })
  ).then(result => {
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain('runner_bytecode_order_failed:1:runner.order is missing')
  }))

const foreignArch = hostArch === 'amd64' ? 'arm64' : 'x64'

const foreignBunTarget = `bun-linux-${foreignArch}`

/** Installs no more than the foreign target's sidecar manifest, which an install for this host leaves out. */
const withForeignSidecar = (dir: string) => {
  const modules = `${dir}/node_modules`
  const sidecar = `${modules}/@secure-exec/sidecar-linux-${foreignArch}-gnu`

  mkdirSync(sidecar, { recursive: true })
  writeFileSync(`${sidecar}/package.json`, '{}')

  return { NODE_PATH: modules }
}

test('compile-kitman passes --bytecode-order to a cross-compiling bun build in the order given', () =>
  runWithFakeBun(
    'if [ "$1" = "build" ]; then printf "%s\\n" "$@"; exit 0; fi',
    dir => [
      process.execPath,
      `${root}/scripts/compile-kitman.ts`,
      'apps/cli/src/index.ts',
      foreignBunTarget,
      `${dir}/kitman`,
      '--bytecode-order=runner.order,opencode-read.order'
    ],
    withForeignSidecar
  ).then(result => {
    expect(result.stderr).toBe('')
    expect(result.exitCode).toBe(0)
    const args = result.stdout.split('\n')
    expect(args).toContain(`--target=${foreignBunTarget}`)
    expect(args).toContain('--bytecode')
    expect(args.filter(arg => arg.startsWith('--bytecode-order'))).toEqual([
      '--bytecode-order=runner.order,opencode-read.order'
    ])
  }))

test.each([
  { flags: ['--bytecode-order='], message: '--bytecode-order needs' },
  { flags: ['--bytecode-order=runner.order', '--aot'], message: '--bytecode-order cannot be used with --aot' }
])('compile-kitman refuses $flags before compiling', ({ flags, message }) =>
  runWithFakeBun('case "$1" in build|compile) echo "fake bun ran $1" >&2; exit 97 ;; esac', dir => [
    process.execPath,
    `${root}/scripts/compile-kitman.ts`,
    'apps/cli/src/index.ts',
    hostBunTarget,
    `${dir}/kitman`,
    ...flags
  ]).then(result => {
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain(message)
    expect(result.stderr).not.toContain('fake bun ran')
  })
)

test('compile-kitman --aot refuses a target other than the host platform before compiling', () =>
  runWithFakeBun('case "$1" in build|compile) echo "fake bun ran $1" >&2; exit 97 ;; esac', dir => [
    process.execPath,
    `${root}/scripts/compile-kitman.ts`,
    'apps/api/src/index.ts',
    foreignBunTarget,
    `${dir}/kitman-api`,
    '--aot'
  ]).then(result => {
    expect(result.exitCode).not.toBe(0)
    expect(result.exitCode).not.toBeNull()
    expect(result.stderr).toContain(`--aot cannot build ${foreignBunTarget} on ${hostBunTarget}`)
    expect(result.stderr).not.toContain('fake bun ran')
  }))
