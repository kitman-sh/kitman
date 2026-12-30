import type { KvmAccess } from '@kitman/agent-runtime/kvm-host'
import { decodeJsonStringSync } from '@kitman/core/json'
import type { JsonObject } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { defaultSettings } from './runner-start.test-support'
import { fakeFetch, jsonBody, runnerRelease } from './test-support'

export const apiUrl = 'https://api.kitman.test'

const at = '2026-10-18T00:00:00.000Z'

/** Runner `n` of user-1 in ws-1, registered with `body`. */
const fakeRunner = (n: number, body: JsonObject, named = 'runner') => ({
  id: `${named}-${n}`,
  workspaceId: 'ws-1',
  agentIdentityId: `agent-${n}`,
  credentialHostId: `host-${n}`,
  ownership: { kind: 'personal', ownerUserId: 'user-1' },
  teamGrantIds: [],
  name: body.name ?? null,
  ...(body.role === undefined ? undefined : { role: body.role }),
  status: 'active',
  state: { kind: 'offline' },
  credentialStatus: 'never_provisioned',
  capabilities: body.capabilities ?? null,
  labels: body.labels ?? null,
  createdAt: at,
  updatedAt: at
})

const agentOf = (bearer: string | null) => {
  const claims = decodeJsonStringSync(Buffer.from(bearer?.split('.')[1] ?? '', 'base64url').toString('utf8'))

  return RuntimeType.isJsonObject(claims) ? claims.sub : undefined
}

/** A Kitman API whose Pairing Codes each redeem once, as user-1 in ws-1; it records every change. */
export const fakeKitman = (
  codes: readonly string[],
  release: ReturnType<typeof runnerRelease> = runnerRelease(apiUrl),
  named?: string
) => {
  const unspent = new Set(codes)
  const runners = Array<ReturnType<typeof fakeRunner>>()
  const changes: string[] = []
  const keys = new Map<string, string>()
  const revoked = new Set<string>()
  const failing = { registrations: 0, reports: false }
  /** What each machine that joins said of itself, and the settings of each Runner. */
  const reports: JsonObject[] = []
  const settings = new Map<string, JsonObject>()
  const pairedKeys: unknown[] = []
  let identities = 0

  const fetch = fakeFetch((url, init) => {
    const method = init?.method ?? 'GET'
    const { pathname: path } = new URL(url)
    const body = jsonBody(init) ?? {}
    const route = `${method} ${path}`
    const bearer = new Headers(init?.headers).get('authorization')

    if (method !== 'GET') changes.push(route)

    const released = release.answer(path)

    if (released !== undefined) return released

    if (route === 'POST /v1/pairing-codes/redeem') {
      if (bearer !== null) return new Response('redeeming needs no credential', { status: 400 })

      const code = RuntimeType.isString(body.code) ? body.code : ''

      if (!unspent.delete(code))
        return Response.json(
          { error: { code: 'pairing_code_redeemed', message: 'This Pairing Code was already used; mint another' } },
          { status: 410 }
        )

      if (code.startsWith('kp_runner')) {
        if (body.publicKey === undefined) return new Response('a Runner code needs a public key', { status: 400 })
        pairedKeys.push(body.publicKey)

        if (body.sandbox !== undefined) settings.set('runner-7', { sandbox: body.sandbox })

        return Response.json({
          runnerId: 'runner-7',
          workspaceId: 'ws-1',
          agentIdentityId: 'agent-7',
          credentialHostId: 'host-7',
          ...(body.role === undefined ? undefined : { role: body.role })
        })
      }

      return Response.json({
        accessToken: `access-${code}`,
        refreshToken: `refresh-${code}`,
        expiresIn: 3600,
        workspaceId: 'ws-1',
        userId: 'user-1'
      })
    }

    if (route === 'POST /v1/pairing-codes/report') {
      if (failing.reports) return new Response('no reports now', { status: 503 })
      const { code: _code, ...report } = body
      reports.push(report)

      return Response.json({ ...report, at })
    }

    if (bearer === null) return new Response('unauthenticated', { status: 401 })

    const settingsOf = /^PATCH \/v1\/runners\/([^/]+)\/settings$/u.exec(route)?.[1]

    if (settingsOf !== undefined) {
      settings.set(settingsOf, { ...settings.get(settingsOf), ...body })

      return Response.json(runners.find(({ id }) => id === settingsOf))
    }

    if (route === 'POST /v1/runners/runner-7/heartbeat')
      return Response.json({ ...fakeRunner(7, {}), settings: { ...defaultSettings, ...settings.get('runner-7') } })

    if (route === 'GET /v1/me')
      return Response.json({ actorType: 'human', actorId: 'user-1', userId: 'user-1', credentialType: 'human_oauth' })

    if (route === 'GET /v1/workspaces') return Response.json({ items: [{ id: 'ws-1', name: 'Acme', slug: 'acme' }] })

    if (route === 'GET /v1/workspaces/ws-1/runners') return Response.json({ items: runners })

    const removed = /^DELETE \/v1\/runners\/([^/]+)$/u.exec(route)?.[1]

    if (removed !== undefined) {
      const index = runners.findIndex(({ id }) => id === removed)

      if (index === -1) return Response.json({ error: { code: 'not_found' } }, { status: 404 })
      runners.splice(index, 1)

      return Response.json({ removed: true })
    }

    const runnerRoute = /^POST \/v1\/runners\/([^/]+)\/(heartbeat|credential)$/u.exec(route)

    if (runnerRoute !== null) {
      const [, id, action] = runnerRoute
      const runner = runners.find(candidate => candidate.id === id)

      if (runner === undefined) return Response.json({ error: { code: 'not_found' } }, { status: 404 })

      if (action === 'heartbeat') {
        const subject = agentOf(bearer)

        return subject === runner.agentIdentityId && keys.has(runner.id) && !revoked.has(runner.agentIdentityId)
          ? Response.json(runner)
          : Response.json({ error: { code: 'agent_revoked' } }, { status: 401 })
      }

      const key = JSON.stringify(body.publicKey)
      const held = keys.get(runner.id)

      if (held !== undefined && held !== key) {
        revoked.add(runner.agentIdentityId)
        identities += 1
        runner.agentIdentityId = `agent-${identities}`
        runner.credentialHostId = `host-${identities}`
      }

      keys.set(runner.id, key)

      return Response.json(runner)
    }

    if (route === 'POST /v1/workspaces/ws-1/runners') {
      if (failing.registrations > 0) {
        failing.registrations -= 1

        return new Response('registration failed', { status: 500 })
      }

      identities += 1

      const runner = fakeRunner(identities, body, named)

      runners.push(runner)

      return Response.json({
        runner,
        agentCredential: { agentIdentityId: runner.agentIdentityId, hostId: runner.credentialHostId }
      })
    }

    if (route === 'GET /v1/workspaces/ws-1/kit-chain') return Response.json({ kits: [], skipped: [] })

    return new Response(`no route for ${route}`, { status: 404 })
  })

  return { runners, changes, revoked, failing, pairedKeys, reports, settings, fetch }
}

/** The start of the name of each directory `kitman pair --vm` checks a machine from. */
export const checkPrefix = '.kitman-kvm-'

/** The directories and processes of such checks under `home`. */
export const checksLeft = (home: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directories = (yield* fs.readDirectory(home)).filter(name => name.startsWith(checkPrefix))
    const pids = (yield* fs.readDirectory('/proc')).filter(name => /^\d+$/u.test(name))

    const processes = yield* Effect.filter(pids, pid =>
      fs.readFileString(`/proc/${pid}/cmdline`).pipe(
        Effect.map(command => command.includes(`${home}/${checkPrefix}`)),
        Effect.orElseSucceed(() => false)
      )
    )

    return { directories, processes }
  })

export const nothingLeft = { directories: [], processes: [] }

export const refusedKvm: KvmAccess = { kind: 'refused', holder: { owner: 'root', group: 'root', mode: '0600' } }

export const steps = (api: ReturnType<typeof fakeKitman>) => api.reports.map(({ step }) => step)

export const servicesOf = (runnerId: string) =>
  ['engine', 'egress', 'runner'].map(service => `kitman-${service}-${runnerId}.service`)
