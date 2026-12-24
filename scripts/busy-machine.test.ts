import { afterAll, beforeAll, expect, test } from 'bun:test'

// Run by hand, as docs/agents/development.md says: it loads the machine, which would slow the other suites of a gate.
const root = `${import.meta.dir}/..`

// A check's own settings would redirect the runs' reports, and a Postgres would add work they do not need.
const {
  FORCE_COLOR: _color,
  KITMAN_RUN_FILES_DIR: _runFiles,
  POSTGRES_URL: _postgres,
  BUN_OPTIONS: _options,
  ...callerEnv
} = Bun.env

const sh = (script: string, ...args: string[]) =>
  Bun.spawnSync(['sh', '-c', script, ...args])
    .stdout.toString()
    .trim()

let dir = ''

beforeAll(() => {
  dir = sh('mktemp -d')
})

afterAll(() => {
  sh('rm -rf "$0"', dir)
})

const writeExecutable = (file: string, text: string) =>
  Bun.spawnSync(['sh', '-c', 'mkdir -p "$(dirname "$0")" && cat >"$0" && chmod +x "$0"', file], {
    stdin: new TextEncoder().encode(text)
  })

/** Runs the tests `command` names; a filter that matches none exits 0 under vitest, so how many passed counts too. */
const expectPasses = (command: string[], passed: RegExp, atLeast: number, env: Record<string, string> = {}) => {
  const ran = Bun.spawnSync(command, { cwd: root, env: { ...callerEnv, NO_COLOR: '1', ...env } })
  const signal = ran.exitCode === null ? `\nsignal: ${ran.signalCode ?? 'unknown'}` : ''
  const output = `${ran.stdout.toString()}\n${ran.stderr.toString()}${signal}`

  expect(ran.exitCode, output).toBe(0)
  expect(Number(passed.exec(output)?.[1] ?? 0), output).toBeGreaterThanOrEqual(atLeast)
}

const bunPassed = /^\s*(\d+) pass$/mu

const vitestPassed = /Tests\s.*?(\d+) passed/u

const vitest = (file: string, tests: string) => ['bun', '--bun', 'vitest', 'run', file, '-t', tests]

const shellQuoted = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`

/** A PATH whose `tools`, where this machine has them, start as late as on a machine with more processes than cores. */
const withSlow = (tools: string[], seconds: number) => {
  const bin = `${dir}/slow-${tools.join('-')}`
  const path = Bun.env.PATH ?? ''

  for (const tool of tools) {
    const real = Bun.which(tool)

    // A shim, such as mise's, looks its tool up on PATH again, and would find this wrapper.
    if (real !== null)
      writeExecutable(
        `${bin}/${tool}`,
        `#!/bin/sh\nsleep ${seconds}\nPATH=${shellQuoted(path)} exec ${shellQuoted(real)} "$@"\n`
      )
  }

  return { PATH: `${bin}:${path}` }
}

const sharersOfTheCore = 5

test('the outline tests pass on a core other processes keep busy', () => {
  const core = sh("sed -n 's/^Cpus_allowed_list:.*[^0-9]\\([0-9][0-9]*\\)$/\\1/p' /proc/self/status")

  const sharers = Array.from({ length: sharersOfTheCore }, () =>
    Bun.spawn(['taskset', '-c', core, 'timeout', '120', 'sh', '-c', 'while :; do :; done'])
  )

  try {
    expectPasses(
      ['taskset', '-c', core, 'bun', 'test', './kits/software-engineering/src/outline.test.ts'],
      bunPassed,
      1
    )
  } finally {
    for (const sharer of sharers) sharer.kill()
  }
}, 120_000)

test('the platform-images tests pass when each git command starts late', () => {
  expectPasses(['bun', 'test', './scripts/platform-images.test.ts'], bunPassed, 1, withSlow(['git'], 0.6))
}, 240_000)

test("the agent-backend renewal tests pass when the renewal's processes start late", () => {
  expectPasses(
    vitest(
      'packages/agent-runtime/src/agent-backend.test.ts',
      'does not wait past the timeout for a renewal that hangs when the Step ends|renews the login while the Step runs'
    ),
    vitestPassed,
    2,
    { BUN_OPTIONS: '--no-env-file', ...withSlow(['touch', 'sed'], 0.5) }
  )
}, 120_000)

const runnerStart = [
  'bun',
  'scripts/test.ts',
  './apps/cli/src/runner-start.test.ts',
  '--test-name-pattern=gives up on a Runner RPC that never opens within its bound|when the Runner RPC refuses it with 403 as it opens|from a heartbeat at once|signs in with its own credential|reports the version it runs on every heartbeat|starts again 10 minutes later'
]

// Later than the heartbeat tests wait, so a Runner start test that asked this machine's systemd or Docker would fail.
test('the runner-start tests pass when systemd and Docker answer late', () => {
  expectPasses(runnerStart, bunPassed, 8, {
    BUN_OPTIONS: '--no-env-file',
    ...withSlow(['systemd-run', 'systemctl', 'docker'], 45)
  })
}, 240_000)

test('the runner-start tests pass when the thread pool answers Web Crypto and file calls late', () => {
  const preload = `${dir}/slow-thread-pool.ts`

  writeExecutable(
    preload,
    `const proto = Object.getPrototypeOf(crypto.subtle)
const files = require('node:fs')

for (const name of ['sign', 'importKey']) {
  const answer = proto[name]

  proto[name] = async function (...args) {
    await new Promise(resolve => setTimeout(resolve, 300))

    return answer.apply(this, args)
  }
}

// A scan of /proc reads each process, so delaying its reads would add up to minutes.
for (const name of ['access', 'mkdir', 'readFile', 'readdir', 'realpath', 'stat', 'writeFile']) {
  const answer = files[name]

  files[name] = Object.assign(function (path, ...args) {
    if (/^\\/(proc|sys)/.test(String(path))) return answer.call(this, path, ...args)
    setTimeout(() => answer.call(this, path, ...args), 400)
  }, answer)
}
`
  )

  expectPasses(runnerStart, bunPassed, 8, { BUN_OPTIONS: `--no-env-file --preload=${preload}` })
}, 240_000)
