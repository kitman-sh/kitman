import { definePrepare } from '@kitman-sh/sdk/surface'
import { spawn } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '../..')

const ownerEmail = 'qa@kitman.test'

const memberEmail = 'qa-member@kitman.test'

const ownerStateFile = 'agent-browser-state.json'

const memberStateFile = 'agent-browser-member-state.json'

type SameSite = 'Strict' | 'Lax' | 'None'

type StorageCookie = {
  readonly name: string
  readonly value: string
  readonly domain: string
  readonly path: string
  readonly expires: number
  readonly httpOnly: boolean
  readonly secure: boolean
  readonly sameSite: SameSite
}

const optionalEnv = (keys: readonly string[]) =>
  Object.fromEntries(
    keys.flatMap(key => {
      const value = process.env[key]

      return value === undefined ? [] : [[key, value] as const]
    })
  )

const runStep = (label: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<string | undefined> =>
  new Promise(resolveStep => {
    let output = ''

    const child = spawn('bun', args, {
      cwd: root,
      env,
      stdio: ['ignore', 'pipe', 'pipe']
    })

    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      output += chunk
    })
    child.stderr.on('data', (chunk: string) => {
      output += chunk
    })
    child.once('error', error => resolveStep(`${label} failed to start: ${error.message}`))
    child.once('close', code => {
      if (code === 0) resolveStep(undefined)
      else {
        const tail = output.trim().slice(-1_000)
        resolveStep(
          tail ? `${label} exited with code ${String(code)}: ${tail}` : `${label} exited with code ${String(code)}`
        )
      }
    })
  })

const parseSameSite = (raw: string | undefined): SameSite => {
  const normalized = raw?.trim().toLowerCase()

  if (normalized === 'strict') return 'Strict'

  if (normalized === 'none') return 'None'

  return 'Lax'
}

const parseSetCookie = (header: string, fallbackHost: string): StorageCookie | undefined => {
  const parts = header.split(';').map(part => part.trim())
  const [nameValue, ...attributes] = parts

  if (!nameValue) return undefined

  const separator = nameValue.indexOf('=')

  if (separator <= 0) return undefined

  const name = nameValue.slice(0, separator).trim()
  const value = nameValue.slice(separator + 1)

  let domain = fallbackHost
  let path = '/'
  let expires = -1
  let httpOnly = false
  let secure = false
  let sameSite: SameSite = 'Lax'

  for (const attribute of attributes) {
    const eq = attribute.indexOf('=')
    const key = (eq === -1 ? attribute : attribute.slice(0, eq)).trim().toLowerCase()
    const attrValue = eq === -1 ? undefined : attribute.slice(eq + 1).trim()

    if (key === 'domain' && attrValue) domain = attrValue
    else if (key === 'path' && attrValue) path = attrValue
    else if (key === 'httponly') httpOnly = true
    else if (key === 'secure') secure = true
    else if (key === 'samesite') sameSite = parseSameSite(attrValue)
    else if (key === 'max-age' && attrValue !== undefined) {
      const seconds = Number(attrValue)

      if (Number.isFinite(seconds)) expires = Math.floor(Date.now() / 1000) + seconds
    } else if (key === 'expires' && attrValue !== undefined) {
      const parsed = Date.parse(attrValue)

      if (Number.isFinite(parsed)) expires = Math.floor(parsed / 1000)
    }
  }

  return { name, value, domain, path, expires, httpOnly, secure, sameSite }
}

const signInAndSaveState = async (options: {
  readonly apiOrigin: string
  readonly webOrigin: string
  readonly email: string
  readonly password: string
  readonly outFile: string
}): Promise<string | undefined> => {
  const response = await fetch(`${options.apiOrigin}/v1/auth/sign-in/email`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: options.webOrigin
    },
    body: JSON.stringify({ email: options.email, password: options.password }),
    signal: AbortSignal.timeout(15_000)
  })

  if (!response.ok) return `Sign-in for ${options.email} answered ${response.status}`

  const fallbackHost = new URL(options.webOrigin).hostname

  const cookies = response.headers
    .getSetCookie()
    .map(header => parseSetCookie(header, fallbackHost))
    .filter((cookie): cookie is StorageCookie => cookie !== undefined)

  if (cookies.length === 0) return `Sign-in for ${options.email} returned no session cookies`

  await writeFile(options.outFile, `${JSON.stringify({ cookies, origins: [] }, null, 2)}\n`, 'utf8')

  return undefined
}

export default definePrepare(async ({ address, stateDir }) => {
  const postgresUrl = process.env.POSTGRES_URL?.trim()
  const apiPort = process.env.API_PORT?.trim()
  const password = process.env.QA_PASSWORD

  if (!postgresUrl) return { problems: [{ message: 'POSTGRES_URL is not set' }] }

  if (!apiPort) return { problems: [{ message: 'API_PORT is not set' }] }

  if (!password || !password.trim()) return { problems: [{ message: 'QA_PASSWORD is not set' }] }

  const assetsDir = join(stateDir, 'assets')

  await mkdir(stateDir, { recursive: true })
  await mkdir(assetsDir, { recursive: true })

  const baseEnv = optionalEnv([
    'PATH',
    'HOME',
    'TMPDIR',
    'LANG',
    'LC_ALL',
    'XDG_CACHE_HOME',
    'XDG_CONFIG_HOME',
    'XDG_DATA_HOME'
  ])

  const migrateProblem = await runStep('db:migrate', ['packages/db/src/migrate.main.ts'], {
    ...baseEnv,
    POSTGRES_URL: postgresUrl
  })

  if (migrateProblem !== undefined) return { problems: [{ message: migrateProblem }] }

  const seedProblem = await runStep('db:seed:qa', ['packages/db/src/qa-seed.main.ts'], {
    ...baseEnv,
    POSTGRES_URL: postgresUrl,
    QA_PASSWORD: password,
    KITMAN_ASSET_LOCAL_DIR: assetsDir
  })

  if (seedProblem !== undefined) return { problems: [{ message: seedProblem }] }

  const apiOrigin = `http://localhost:${apiPort}`
  const webOrigin = new URL(address).origin

  const problems: { readonly message: string }[] = []

  for (const [email, file] of [
    [ownerEmail, ownerStateFile],
    [memberEmail, memberStateFile]
  ] as const) {
    try {
      const problem = await signInAndSaveState({
        apiOrigin,
        webOrigin,
        email,
        password,
        outFile: join(stateDir, file)
      })

      if (problem !== undefined) problems.push({ message: problem })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      problems.push({ message: `Sign-in for ${email} failed: ${message}` })
    }
  }

  return { problems }
})
