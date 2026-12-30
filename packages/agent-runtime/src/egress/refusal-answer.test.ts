import * as BunServices from '@effect/platform-bun/BunServices'
import { generateCa } from '@anthropic-ai/sandbox-runtime/dist/sandbox/mitm-ca.js'
import { describe, expect, it } from '@effect/vitest'
import type { EnvironmentPolicy } from './policy'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as FileSystem from 'effect/FileSystem'
import { connect, createServer } from 'node:net'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the program is a real TLS client
import { request } from 'node:https'
import { listening, portOf } from '../half-close.test-support'
import { certificateId, runnerAuthority } from '../runner-authority'
import { unixSocketsAllowed } from '../unix-sockets.test-support'
import { egressControl } from './control'
import { startEgress } from './egress'
import { egressFilesIn } from './egress-files'
import { clientHello, engineConnection, preludeBytes } from './fake-engine.test-support'
import { VmId } from './policy'

const vm = VmId.make('ab'.repeat(16))

const otherVm = VmId.make('cd'.repeat(16))

const to = { address: '203.0.113.7', port: 443 }

const policy = (given: Partial<EnvironmentPolicy> = {}): EnvironmentPolicy => ({
  allowed: [],
  blocked: [],
  work: { kind: 'other' },
  ...given
})

const notListed = (host: string) =>
  `Kitman refused the connection to ${host}: it is not on the list of hosts and ports this work may reach. A person can allow it in the Workspace's or the Team's settings.\n`

type Answer = { readonly status: number | undefined; readonly host: unknown; readonly text: string }

/** An Egress that must connect to nothing, and a port that takes a program's connections to it as the Engine does. */
const egressBehindEngine = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kegr-' })
  const authorities = `${directory}/authorities`
  const files = egressFilesIn(`${directory}/egress`)
  const connected: string[] = []

  const { port, token } = yield* startEgress({
    files,
    authorities,
    port: yield* Effect.scoped(Effect.flatMap(listening(createServer()), portOf)),
    lookup: host => Effect.succeed([host === 'private.example' ? '10.0.0.4' : '203.0.113.9']),
    connect: address => {
      connected.push(address)

      return Effect.never
    },
    report: () => Effect.void
  })

  const engine = yield* listening(
    createServer(program => {
      program.on('error', () => program.destroy())
      program.once('data', firstBytes => {
        program.pause()

        const egress = connect({ host: '127.0.0.1', port }, () => {
          egress.write(preludeBytes({ token, vm, to, firstBytes }))
        })

        egress.on('error', () => program.destroy())
        egress.on('close', () => program.end())
        egress.once('data', answered => {
          program.write(Buffer.from(answered).subarray(1))
          egress.pipe(program)
          program.pipe(egress)
        })
      })
    })
  )

  const enginePort = yield* portOf(engine)

  return {
    authorities,
    control: egressControl(files.socket),
    connected,
    raw: (firstBytes: Uint8Array | string, from: string = vm) =>
      engineConnection(port, { token, vm: from, to, firstBytes }),
    /** What a program that trusts `certificate` reads of `https://host/path`. */
    get: (
      host: string,
      certificate: string,
      { path = '/', method = 'GET', body }: { path?: string; method?: string; body?: Buffer } = {}
    ) =>
      Effect.callback<Answer, Error>(resume => {
        const asked = request(
          {
            host: '127.0.0.1',
            port: enginePort,
            servername: host,
            headers: { host },
            ca: certificate,
            path,
            method,
            agent: false
          },
          response => {
            const chunks: Buffer[] = []
            response.on('data', (chunk: Buffer) => chunks.push(chunk))
            response.on('end', () =>
              resume(
                Effect.succeed({
                  status: response.statusCode,
                  host: response.headers['kitman-blocked-host'],
                  text: Buffer.concat(chunks).toString()
                })
              )
            )
          }
        )

        asked.on('error', error => resume(Effect.fail(error)))
        asked.end(body)
      }).pipe(Effect.timeout('8 seconds'))
  }
})

describe.skipIf(!unixSocketsAllowed)("Egress's answer to a refused program", () => {
  it.live("names the host over HTTPS with the Runner's certificate, and sends nothing on", () =>
    Effect.gen(function* () {
      const { authorities, connected, control, get } = yield* egressBehindEngine
      yield* control.setPolicy(vm, policy())
      const { certificate } = yield* runnerAuthority(authorities)
      const refused = { status: 403, host: 'unlisted.example', text: notListed('unlisted.example') }

      expect(yield* get('unlisted.example', certificate, { path: '/private?token=1' })).toEqual(refused)
      expect(yield* get('unlisted.example', certificate, { method: 'HEAD' })).toEqual({ ...refused, text: '' })
      expect(yield* get('unlisted.example', certificate, { method: 'POST', body: Buffer.alloc(200_000, 'a') })).toEqual(
        refused
      )
      expect(connected).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('tells an agent alone that it can ask for the host and go on with other work', () =>
    Effect.gen(function* () {
      const { authorities, control, get } = yield* egressBehindEngine
      const { certificate } = yield* runnerAuthority(authorities)
      const given = { blocked: [{ host: 'blocked.example', level: 'team' as const }] }
      yield* control.setPolicy(
        vm,
        policy({ ...given, work: { kind: 'agent', runId: 'run-1', workUnitId: 'attempt-1' } })
      )

      const { text } = yield* get('unlisted.example', certificate)

      for (const said of [
        'refused the connection to unlisted.example',
        'request_network_host',
        'go on with other work'
      ])
        expect(text).toContain(said)
      expect((yield* get('blocked.example', certificate)).text).not.toContain('request_network_host')

      yield* control.setPolicy(vm, policy({ ...given, work: { kind: 'check', runId: 'run-1', workUnitId: 'check-1' } }))
      expect((yield* get('unlisted.example', certificate)).text).toBe(notListed('unlisted.example'))
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('names the level that blocks a host, and says when its address is private', () =>
    Effect.gen(function* () {
      const { authorities, connected, control, get } = yield* egressBehindEngine
      yield* control.setPolicy(
        vm,
        policy({
          allowed: ['*.blocked.example', 'private.example'],
          blocked: [
            { host: 'team.blocked.example', level: 'team' },
            { host: 'workspace.blocked.example', level: 'workspace' }
          ]
        })
      )
      const { certificate } = yield* runnerAuthority(authorities)

      expect((yield* get('team.blocked.example', certificate)).text).toBe(
        "Kitman refused the connection to team.blocked.example: the Team blocks it. A person can lift the block in the Team's settings.\n"
      )
      expect((yield* get('workspace.blocked.example', certificate)).text).toBe(
        "Kitman refused the connection to workspace.blocked.example: the Workspace blocks it. A person can lift the block in the Workspace's settings.\n"
      )
      expect((yield* get('private.example', certificate)).text).toBe(
        'Kitman refused the connection to private.example: its address is private or one no Environment may reach. A person can allow a host on a private network, and no other, by listing it as private in the kitman.config.ts of the repository.\n'
      )
      expect(connected).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('is signed by the authority its Environment trusts, also after a renewal', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { authorities, control, get } = yield* egressBehindEngine
      const old = generateCa({ validityDays: 20 })
      yield* fs.makeDirectory(authorities, { recursive: true })
      yield* fs.writeFileString(`${authorities}/1.pem`, `${old.certPem.trim()}\n${old.keyPem}`)
      const renewed = yield* runnerAuthority(authorities)

      yield* control.setPolicy(vm, policy({ trusts: certificateId(old.certPem) }))
      expect((yield* get('unlisted.example', old.certPem)).status).toBe(403)
      expect(Exit.isFailure(yield* Effect.exit(get('unlisted.example', renewed.certificate)))).toBe(true)

      yield* control.setPolicy(vm, policy({ trusts: certificateId(renewed.certificate) }))
      expect((yield* get('unlisted.example', renewed.certificate)).status).toBe(403)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('is not given to a connection without a name, nor to a VM without a policy', () =>
    Effect.gen(function* () {
      const { control, raw } = yield* egressBehindEngine
      yield* control.setPolicy(vm, policy())
      const closed = { answer: 'deny', read: '' }

      expect(yield* raw(clientHello())).toEqual(closed)
      expect(yield* raw('SSH-2.0-OpenSSH_10.0\r\n')).toEqual(closed)
      expect(yield* raw(clientHello('unlisted.example'), otherVm)).toEqual(closed)
      expect(yield* control.refusedHosts(vm)).toEqual([])
      expect(yield* control.refusedHosts(otherVm)).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('leaves each host once among those the VM was refused, until its policy is removed', () =>
    Effect.gen(function* () {
      const { control, raw } = yield* egressBehindEngine
      yield* control.setPolicy(vm, policy())
      const ask = (host: string) => raw(`GET /private?token=1 HTTP/1.1\r\nHost: ${host}\r\n\r\n`)

      for (const host of ['first.example', 'second.example', 'first.example']) yield* ask(host)

      expect(yield* control.refusedHosts(vm)).toEqual([
        { host: 'second.example', reason: 'not_allowed', at: expect.any(Number) },
        { host: 'first.example', reason: 'not_allowed', at: expect.any(Number) }
      ])

      for (let nth = 0; nth < 100; nth += 1) yield* ask(`host-${nth}.example`)
      const kept = yield* control.refusedHosts(vm)
      expect(kept).toHaveLength(100)
      expect(kept.at(0)?.host).toBe('host-0.example')

      yield* control.removePolicy(vm)
      expect(yield* control.refusedHosts(vm)).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
