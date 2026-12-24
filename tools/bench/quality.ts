import { closeSync, mkdirSync, openSync, readFileSync, rmSync } from 'node:fs'
import { availableParallelism, freemem, loadavg } from 'node:os'
import { dirname, join } from 'node:path'
import { herdrCoreInstall } from './herdr-core'
import { countInstructions } from './instructions'
import { parseTestSummary, testRunProblems } from './summary'

const root = join(import.meta.dir, '../..')

const postgresImage =
  'pgvector/pgvector:0.8.7-pg16@sha256:7b822b0aac60967beb1ea5e576b8602c94c300a157d187f385ae3e0da199b90a'

const stageTimeoutMs = 20 * 60_000

const logDir = join(root, 'node_modules/.cache/kitman-bench', new Date().toISOString().replaceAll(':', '-'))

// CI's job container has no pi, codex, git config or credentials, so stages get only bun, system tools and an empty
// HOME; a developer's `url.<ssh>.insteadOf` would otherwise turn the suite's anonymous GitHub fetches into SSH ones.
const benchHome = join(root, 'node_modules/.cache/kitman-bench/home')

const stageEnv = (extra: Record<string, string> = {}) => ({
  PATH: `${dirname(process.execPath)}:${benchHome}/.local/bin:/usr/local/bin:/usr/bin:/bin`,
  HOME: benchHome,
  LANG: 'C.UTF-8',
  CI: 'true',
  NO_COLOR: '1',
  KITMAN_API_URL: 'http://localhost:3002',
  ...extra
})

let runningPid: number | undefined

let postgres: string | undefined

const run = async (name: string, argv: string[], env: Record<string, string>) => {
  mkdirSync(logDir, { recursive: true })
  mkdirSync(benchHome, { recursive: true })

  const log = join(logDir, `${name}.log`)
  const fd = openSync(log, 'a')
  const started = performance.now()

  const { instructions, result: proc } = await countInstructions(async () => {
    // setsid makes the stage its own process group, so a timeout also ends the workers it started.
    const proc = Bun.spawn(['setsid', ...argv], { cwd: root, env, stdout: fd, stderr: fd, stdin: 'ignore' })

    runningPid = proc.pid

    const timer = setTimeout(() => process.kill(-proc.pid, 'SIGKILL'), stageTimeoutMs)

    await proc.exited
    clearTimeout(timer)

    return proc
  })

  const exitCode = proc.exitCode ?? 1

  runningPid = undefined
  closeSync(fd)

  const usage = proc.resourceUsage()

  if (exitCode !== 0) console.error(`${name} exited ${exitCode}; log: ${log}`)

  return {
    exitCode,
    log,
    ms: Math.round(performance.now() - started),
    cpuMs: Math.round(Number(usage?.cpuTime.total ?? 0) / 1000),
    instructions,
    peakKb: Math.round(Number(usage?.maxRSS ?? 0) / 1024)
  }
}

const docker = (...args: string[]) => {
  const result = Bun.spawnSync(['docker', ...args], { stderr: 'pipe' })

  if (result.exitCode !== 0) {
    const signal = result.exitCode === null ? ` (signal ${result.signalCode ?? 'unknown'})` : ''

    throw new Error(`docker ${args[0]} failed${signal}: ${result.stderr.toString()}`)
  }

  return result.stdout.toString().trim()
}

const isReady = (name: string) =>
  Bun.spawnSync(['docker', 'exec', name, 'pg_isready', '-q', '-h', '127.0.0.1', '-U', 'kitman']).exitCode === 0

const startPostgres = async () => {
  const started = performance.now()
  const name = `kitman-bench-pg-${process.pid}`

  const args = [
    ['run', '-d', '--rm', '--name', name, '--label', 'kitman-bench=quality', '-p', '127.0.0.1::5432'],
    ['-e', 'POSTGRES_USER=kitman', '-e', 'POSTGRES_PASSWORD=kitman', '-e', 'POSTGRES_DB=kitman'],
    ['-e', 'POSTGRES_INITDB_ARGS=--locale=C --encoding=UTF8', postgresImage],
    // As CI's service: the suite's concurrent files exceed the default 100 connections, and a disposable
    // server needs no crash durability, so its commits and migrations don't wait on a shared disk.
    ['-c', 'max_connections=400', '-c', 'fsync=off', '-c', 'full_page_writes=off']
  ].flat()

  postgres = name
  docker(...args)

  // The entrypoint's init server listens on no TCP address, so this succeeds only once the real server is up.
  while (!isReady(name)) {
    if (performance.now() - started > 120_000) throw new Error('postgres did not become ready in 120 s')

    await Bun.sleep(100)
  }

  const port = docker('port', name, '5432/tcp').split(':').at(-1)

  return { name, url: `postgres://kitman:kitman@127.0.0.1:${port}/kitman`, ms: Math.round(performance.now() - started) }
}

const readCgroupFile = (path: string) => {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return '0'
  }
}

const postgresCgroup = (name: string) =>
  `/sys/fs/cgroup/system.slice/docker-${docker('inspect', '-f', '{{.Id}}', name)}.scope`

const walBytes = (name: string) =>
  Number(docker('exec', name, 'psql', '-U', 'kitman', '-tAc', "select pg_current_wal_lsn() - '0/0'"))

const postgresUsage = (name: string, cgroup: string) => {
  const cpuUsec = /usage_usec (\d+)/.exec(readCgroupFile(join(cgroup, 'cpu.stat')))?.[1] ?? '0'

  return {
    pg_cpu_ms: Math.round(Number(cpuUsec) / 1000),
    pg_peak_kb: Math.round(Number(readCgroupFile(join(cgroup, 'memory.peak'))) / 1024),
    pg_pids_peak: Number(readCgroupFile(join(cgroup, 'pids.peak'))),
    pg_wal_bytes: walBytes(name)
  }
}

const stopPostgres = () => {
  if (postgres !== undefined)
    Bun.spawnSync(['docker', 'rm', '-f', '-v', postgres], { stdout: 'ignore', stderr: 'ignore' })

  postgres = undefined
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'])
  process.on(signal, () => {
    if (runningPid !== undefined) process.kill(-runningPid, 'SIGKILL')

    stopPostgres()
    process.exit(130)
  })

const hostLoad = (suffix: string) => ({
  [`host_load1_${suffix}`]: Math.round((loadavg()[0] ?? 0) * 100) / 100,
  [`host_free_mb_${suffix}`]: Math.round(freemem() / 1024 / 1024)
})

const prepare = async () => {
  const imageMissing =
    Bun.spawnSync(['docker', 'image', 'inspect', postgresImage], { stdout: 'ignore', stderr: 'ignore' }).exitCode !== 0

  if (imageMissing) docker('pull', postgresImage)

  // CI installs this way in every job; this is the cold setup cost, reported apart from the quality stages.
  const install = await run(
    'install',
    ['bun', 'install', '--frozen-lockfile', '--force', '--backend=copyfile'],
    // The real HOME holds bun's package cache, so installing needs no network.
    stageEnv({ HOME: process.env.HOME ?? benchHome })
  )

  // As CI installs it, into the stages' HOME; the real-core contract tests need it.
  const herdrCore = await run('herdr-core', herdrCoreInstall(), stageEnv())

  return {
    ok: install.exitCode === 0 && herdrCore.exitCode === 0,
    metrics: { install_ms: install.ms, install_cpu_ms: install.cpuMs }
  }
}

const testMetrics = (output: string, exitCode: number) => {
  const tests = parseTestSummary(output)
  const script: string = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts['test:suites']
  const problems = testRunProblems(output, script)
  const failures = (tests.vitest_files_failed ?? 0) + (tests.vitest_tests_failed ?? 0) + (tests.bun_tests_failed ?? 0)
  const complete = tests.vitest_tests_passed !== undefined && tests.bun_tests_passed !== undefined
  // Failing tests are reported as `failures`, so a flaky test doesn't void the sample; any other failure does.
  const ok = complete && problems.length === 0 && (exitCode === 0 || failures > 0)

  if (!ok) console.error(`test stage is not a complete run: ${JSON.stringify({ problems, ...tests })}`)

  return {
    ok,
    metrics: { ...tests, failures, tests_skipped: (tests.vitest_tests_skipped ?? 0) + (tests.bun_tests_skipped ?? 0) }
  }
}

const quality = async () => {
  const metrics = new Map<string, number>(Object.entries(hostLoad('start')))

  metrics.set('host_cpus', availableParallelism())

  // A CI job starts without vitest's module and results caches; keeping them would time a warm run instead.
  for (const cache of ['node_modules/.vitest-cache', 'node_modules/.vite'])
    rmSync(join(root, cache), { recursive: true, force: true })

  try {
    const pg = await startPostgres()
    const cgroup = postgresCgroup(pg.name)
    const env = stageEnv({ POSTGRES_URL: pg.url })
    const walBeforeMigrate = walBytes(pg.name)
    // Some tests use POSTGRES_URL's own database and expect it migrated.
    const migrate = await run('db-migrate', ['bun', 'run', 'db:migrate'], env)
    let ok = migrate.exitCode === 0
    let aggregateMs = 0
    let aggregateInstructions = 0

    metrics.set('postgres_start_ms', pg.ms)
    metrics.set('db_migrate_ms', migrate.ms)
    metrics.set('db_migrate_wal_bytes', walBytes(pg.name) - walBeforeMigrate)

    for (const stage of ['lint', 'typecheck', 'test']) {
      const result = await run(stage, ['bun', 'run', stage], env)

      aggregateMs += result.ms
      aggregateInstructions += result.instructions
      metrics.set(`${stage}_ms`, result.ms)
      metrics.set(`${stage}_cpu_ms`, result.cpuMs)
      metrics.set(`${stage}_instructions`, result.instructions)
      metrics.set(`${stage}_peak_kb`, result.peakKb)

      if (stage !== 'test') {
        ok &&= result.exitCode === 0
        continue
      }

      const tests = testMetrics(await Bun.file(result.log).text(), result.exitCode)

      ok &&= tests.ok

      for (const [key, value] of Object.entries(tests.metrics)) metrics.set(key, value)
    }

    metrics.set('aggregate_ms', aggregateMs)
    metrics.set('aggregate_instructions', aggregateInstructions)
    metrics.set('instructions', aggregateInstructions + migrate.instructions)

    for (const [key, value] of Object.entries({ ...postgresUsage(pg.name, cgroup), ...hostLoad('end') }))
      metrics.set(key, value)

    return { ok, metrics: Object.fromEntries(metrics) }
  } finally {
    stopPostgres()
  }
}

const gateCommands = {
  container_closure: ['bun', 'scripts/verify-container-closure.ts'],
  web_build: ['bun', '--filter', '@kitman/web', 'build'],
  web_bundle_size: ['bun', 'run', 'check:web-bundle-size']
}

const gates = async () => {
  const metrics = new Map<string, number>()
  let ok = true

  for (const [name, argv] of Object.entries(gateCommands)) {
    const result = await run(name, argv, stageEnv())

    metrics.set(`${name}_ms`, result.ms)
    ok &&= result.exitCode === 0
  }

  return { ok, metrics: Object.fromEntries(metrics) }
}

const commands = new Map([
  ['prepare', prepare],
  ['quality', quality],
  ['gates', gates]
])

const command = commands.get(process.argv[2] ?? '')

if (command === undefined) {
  console.error(`usage: bun tools/bench/quality.ts ${[...commands.keys()].join('|')}`)
  process.exit(2)
}

console.error(`logs: ${logDir}`)

const { ok, metrics } = await command()

console.log(JSON.stringify(metrics))

process.exit(ok ? 0 : 1)
