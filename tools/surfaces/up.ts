import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '../..')

const requireEnv = (name: string): string => {
  const value = process.env[name]?.trim()

  if (!value) throw new Error(`${name} is required to bring up the web surface`)

  return value
}

const optionalEnv = (keys: readonly string[]) =>
  Object.fromEntries(
    keys.flatMap(key => {
      const value = process.env[key]

      return value === undefined ? [] : [[key, value] as const]
    })
  )

const stopGraceMs = 5_000

const webPort = requireEnv('PORT')

const apiPort = requireEnv('API_PORT')

const postgresUrl = requireEnv('POSTGRES_URL')

const stateDir = requireEnv('KITMAN_SURFACE_STATE')

const assetsDir = join(stateDir, 'assets')

mkdirSync(assetsDir, { recursive: true })

const webOrigin = `http://localhost:${webPort}`

const apiOrigin = `http://localhost:${apiPort}`

// Ephemeral per bring-up; never written to disk.
const betterAuthSecret = randomBytes(32).toString('base64')

const baseEnv = optionalEnv([
  'PATH',
  'HOME',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'TERM',
  'USER',
  'XDG_CACHE_HOME',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_RUNTIME_DIR'
])

type ManagedChild = {
  readonly name: string
  readonly process: ChildProcess
  exited: boolean
}

const children: ManagedChild[] = []

let shuttingDown = false

const waitForExit = (child: ManagedChild): Promise<void> =>
  child.exited
    ? Promise.resolve()
    : new Promise(resolveExit => {
        child.process.once('exit', () => resolveExit())
      })

const stopAll = async (signal: NodeJS.Signals): Promise<void> => {
  if (shuttingDown) return

  shuttingDown = true

  for (const child of children) {
    if (!child.exited && child.process.pid !== undefined) child.process.kill(signal)
  }

  await Promise.race([Promise.all(children.map(waitForExit)), new Promise(r => setTimeout(r, stopGraceMs))])

  for (const child of children) {
    if (!child.exited && child.process.pid !== undefined) child.process.kill('SIGKILL')
  }

  await Promise.all(children.map(waitForExit))
}

const handleSignal = (signal: NodeJS.Signals) => {
  void stopAll(signal).finally(() => process.exit(signal === 'SIGTERM' ? 143 : 130))
}

process.on('SIGTERM', () => handleSignal('SIGTERM'))

process.on('SIGINT', () => handleSignal('SIGINT'))

const start = (
  name: string,
  command: string,
  args: readonly string[],
  options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv }
) => {
  const proc = spawn(command, args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ['ignore', 'inherit', 'inherit']
  })

  const managed: ManagedChild = { name, process: proc, exited: false }
  children.push(managed)

  proc.once('exit', (code, signal) => {
    managed.exited = true

    if (shuttingDown) return

    process.stderr.write(`[surface:web] ${name} exited unexpectedly (code=${String(code)}, signal=${String(signal)})\n`)
    void stopAll('SIGTERM').finally(() => process.exit(code !== null && code !== 0 ? code : 1))
  })

  proc.once('error', error => {
    managed.exited = true

    if (shuttingDown) return

    process.stderr.write(`[surface:web] ${name} failed to start: ${error.message}\n`)
    void stopAll('SIGTERM').finally(() => process.exit(1))
  })
}

const runStep = (label: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<void> =>
  new Promise((resolveStep, rejectStep) => {
    const proc = spawn('bun', args, {
      cwd: root,
      env,
      stdio: ['ignore', 'inherit', 'inherit']
    })

    proc.once('error', error => rejectStep(new Error(`${label} failed to start: ${error.message}`)))
    proc.once('exit', (code, signal) => {
      if (code === 0) resolveStep()
      else rejectStep(new Error(`${label} exited unexpectedly (code=${String(code)}, signal=${String(signal)})`))
    })
  })

// The API queries auth tables during startup, before prepare runs.
await runStep('db:migrate', ['packages/db/src/migrate.main.ts'], {
  ...baseEnv,
  POSTGRES_URL: postgresUrl
})

if (shuttingDown) process.exit(143)

start('api', 'bun', ['apps/api/src/index.ts'], {
  cwd: root,
  env: {
    ...baseEnv,
    POSTGRES_URL: postgresUrl,
    KITMAN_API_PORT: apiPort,
    BETTER_AUTH_SECRET: betterAuthSecret,
    BETTER_AUTH_URL: apiOrigin,
    KITMAN_WEB_URL: webOrigin,
    CORS_ORIGINS: webOrigin,
    KITMAN_ASSET_LOCAL_DIR: assetsDir
  }
})

start(
  'web',
  'bun',
  ['--bun', join(root, 'apps/web/node_modules/.bin/nuxt'), 'dev', '--port', webPort, '--host', 'localhost'],
  {
    cwd: join(root, 'apps/web'),
    env: {
      ...baseEnv,
      PORT: webPort,
      NITRO_PORT: webPort,
      HOST: 'localhost',
      KITMAN_WEB_URL: webOrigin,
      KITMAN_WEB_SMOKE: '1',
      NUXT_PUBLIC_KITMAN_API_BASE_URL: apiOrigin,
      NUXT_KITMAN_API_SERVER_URL: apiOrigin,
      NUXT_KITMAN_API_PROXY_TARGET: apiOrigin,
      NUXT_TELEMETRY_DISABLED: '1'
    }
  }
)

start('qa-keep-alive', 'bun', ['packages/db/src/qa-keep-alive.main.ts'], {
  cwd: root,
  env: {
    ...baseEnv,
    POSTGRES_URL: postgresUrl
  }
})
