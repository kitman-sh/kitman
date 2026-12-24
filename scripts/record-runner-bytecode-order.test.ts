import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- a synchronous test of a script that runs without Effect
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'

const root = `${import.meta.dir}/..`

const compileTimeout = 600_000

let dir: string

beforeAll(() => {
  dir = mkdtempSync(`${tmpdir()}/kitman-bytecode-order-test-`)
})

afterAll(() => rmSync(dir, { recursive: true, force: true }))

const run = (cmd: string[], env: Record<string, string | undefined> = Bun.env) => {
  const ran = Bun.spawnSync(cmd, { cwd: root, env })

  return { exitCode: ran.exitCode, stdout: ran.stdout.toString(), stderr: ran.stderr.toString() }
}

const record = (binary: string, output: string) =>
  run([process.execPath, `${root}/scripts/record-runner-bytecode-order.ts`, binary, output])

const compile = (outfile: string, ...flags: string[]) => {
  const compiled = run([
    process.execPath,
    `${root}/scripts/compile-kitman.ts`,
    'apps/cli/src/index.ts',
    `bun-${process.platform}-${process.arch}`,
    outfile,
    '--helper-scripts',
    ...flags
  ])

  expect(compiled.exitCode, compiled.stderr).toBe(0)

  return compiled
}

test(
  'records both start-ups of a native Runner, in files an ordered compile accepts and still runs as Bun',
  () => {
    const native = `${dir}/native/kitman`
    const ordered = `${dir}/ordered/kitman`
    compile(native)

    const recorded = record(native, `${dir}/order`)

    expect(recorded.exitCode, recorded.stderr).toBe(0)
    expect(recorded.stdout).toBe(`${dir}/order/runner.order,${dir}/order/opencode-read.order\n`)
    expect(statSync(`${dir}/order/runner.order`).size).toBeGreaterThan(0)
    expect(statSync(`${dir}/order/opencode-read.order`).size).toBeGreaterThan(0)

    // Bun only warns about a file it cannot read as an order.
    expect(compile(ordered, `--bytecode-order=${recorded.stdout.trim()}`).stderr).not.toContain('warn')

    const script = `${dir}/script.ts`
    writeFileSync(script, "const ran: string = 'as Bun'\nconsole.log(ran, process.argv[2])\n")
    expect(run([ordered, script, 'given'], { ...Bun.env, BUN_BE_BUN: '1' })).toEqual({
      exitCode: 0,
      stdout: 'as Bun given\n',
      stderr: ''
    })
  },
  compileTimeout
)

describe('a Runner that does not record', () => {
  const unreachable = 'Runner start: first heartbeat failed, trying again: ECONNREFUSED'

  const answer = '{"kind":"messages","messages":["recorded"]}'

  const recordOrder = (name: string) => `printf order > "$BUN_BYTECODE_ORDER_OUT"; : ${name}`

  const fakeRunner = (name: string, runner: string, opencodeRead: string) => {
    const binary = `${dir}/${name}/kitman`
    mkdirSync(`${dir}/${name}`, { recursive: true })
    writeFileSync(binary, `#!/bin/sh\nif [ "$1" = runner ]; then\n${runner}\nelse\n${opencodeRead}\nfi\n`)
    chmodSync(binary, 0o755)

    return binary
  }

  const reports = `echo '${unreachable}' >&2`

  const answers = `echo '${answer}'`

  test.each([
    {
      name: 'no-runner-order',
      runner: reports,
      opencodeRead: `${recordOrder('read')}; ${answers}`,
      message: 'runner.order is missing or empty'
    },
    {
      name: 'empty-runner-order',
      runner: `: > "$BUN_BYTECODE_ORDER_OUT"; ${reports}`,
      opencodeRead: `${recordOrder('read')}; ${answers}`,
      message: 'runner.order is missing or empty'
    },
    {
      name: 'no-read-order',
      runner: `${recordOrder('runner')}; ${reports}`,
      opencodeRead: answers,
      message: 'opencode-read.order is missing or empty'
    },
    {
      name: 'other-runner-failure',
      runner: `${recordOrder('runner')}; echo 'no credential' >&2; exit 1`,
      opencodeRead: `${recordOrder('read')}; ${answers}`,
      message: 'no credential'
    },
    {
      name: 'failed-read',
      runner: `${recordOrder('runner')}; ${reports}`,
      opencodeRead: `${recordOrder('read')}; echo 'no such table' >&2; exit 1`,
      message: 'no such table'
    }
  ])('fails for $name, over a stale recording', ({ name, runner, opencodeRead, message }) => {
    const output = `${dir}/${name}/order`
    mkdirSync(output, { recursive: true })
    writeFileSync(`${output}/runner.order`, 'stale')
    writeFileSync(`${output}/opencode-read.order`, 'stale')

    const recorded = record(fakeRunner(name, runner, opencodeRead), output)

    expect(recorded.exitCode).toBe(1)
    expect(recorded.stdout).toBe('')
    expect(recorded.stderr).toContain(message)
  })

  test('stops the Runner once it reports the API cannot be reached', () => {
    const stopped = `${dir}/stops/stopped`

    const binary = fakeRunner(
      'stops',
      `trap 'printf order > "$BUN_BYTECODE_ORDER_OUT"; touch ${stopped}; exit 0' TERM; ${reports}; while :; do sleep 0.05; done`,
      `${recordOrder('read')}; echo '{"text":"recorded"}'`
    )

    const recorded = record(binary, `${dir}/stops/order`)

    expect(recorded.exitCode, recorded.stderr).toBe(0)
    expect(existsSync(stopped)).toBe(true)
    expect(readFileSync(`${dir}/stops/order/runner.order`, 'utf8')).toBe('order')
  })
})
