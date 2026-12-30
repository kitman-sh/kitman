import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Schedule from 'effect/Schedule'
import { connect as open, createServer, type Socket } from 'node:net'
import { lateService, listening, portOf } from '../half-close.test-support'
import { unixSocketsAllowed } from '../unix-sockets.test-support'
import { egressControl, EgressPolicyRefused, EgressUnavailable, isReadableEgress } from './control'
import { EgressNotStarted, type EgressOptions, startEgress } from './egress'
import { egressFilesIn } from './egress-files'
import { clientHello, engineConnection, type FakeConnection, preludeBytes } from './fake-engine.test-support'
import { type EnvironmentPolicy, VmId } from './policy'
import type { Refusal } from './refusal'
import { connectedTo } from './upstream'
import { controlSocketOfVersion } from './version-before.test-support'

const vm = VmId.make('ab'.repeat(16))

const otherVm = VmId.make('cd'.repeat(16))

const work = { kind: 'program', runId: 'run-1', workUnitId: 'unit-1', repoBindingId: 'repo-1' } as const

const policy = (
  allowed: readonly string[],
  blocked: EnvironmentPolicy['blocked'] = [],
  privateHosts?: readonly string[]
): EnvironmentPolicy => ({
  allowed,
  blocked,
  ...(privateHosts === undefined ? undefined : { privateHosts }),
  work
})

const get = (host: string) => `GET / HTTP/1.1\r\nHost: ${host}\r\n\r\n`

/** A service on `address` that answers every connection with `name` and the first bytes it got. */
const service = (name: string, port = 0, address = '127.0.0.1') =>
  Effect.acquireRelease(
    Effect.callback<ReturnType<typeof createServer>>(resume => {
      const server = createServer(socket => {
        socket.on('error', () => socket.destroy())
        socket.once('data', bytes => socket.end(`${name} got ${bytes.toString('latin1')}`))
      })

      server.listen(port, address, () => resume(Effect.succeed(server)))
    }),
    server => Effect.sync(() => server.close())
  ).pipe(Effect.flatMap(portOf))

/** Reaches this machine's loopback, where the tests' services are and Egress otherwise never connects to. */
const loopbackAllowed = { allowedDomains: ['127.0.0.1'] }

const directory = Effect.flatMap(FileSystem.FileSystem, fs => fs.makeTempDirectoryScoped({ prefix: 'kegr-' }))

const freeTcpPort = Effect.suspend(() => Effect.scoped(Effect.flatMap(listening(createServer()), portOf)))

/** An Egress whose names all have the address `127.0.0.1` unless `names` says otherwise. */
const startedEgress = (
  given: Partial<EgressOptions> & { readonly names?: Readonly<Record<string, readonly string[]>> } = {}
) =>
  Effect.gen(function* () {
    const refusals: Refusal[] = []
    const lookups: string[] = []
    const { names = {}, ...options } = given
    const files = options.files ?? egressFilesIn(yield* directory)

    const egress = yield* startEgress({
      authorities: `${files.directory}/authorities`,
      port: yield* freeTcpPort,
      addressGuard: loopbackAllowed,
      lookup: host =>
        Effect.sync(() => {
          lookups.push(host)

          return names[host] ?? ['127.0.0.1']
        }),
      report: refusal => Effect.sync(() => void refusals.push(refusal)),
      ...options,
      files
    })

    return {
      ...egress,
      files,
      refusals,
      lookups,
      control: egressControl(files.socket),
      connect: (to: FakeConnection['to'], rest: Partial<FakeConnection> = {}) =>
        engineConnection(egress.port, { token: egress.token, vm, to, ...rest })
    }
  })

const elsewhere = { address: '203.0.113.7', port: 443 }

/** What a program that names `host` in a plain HTTP request reads when Egress refuses it. */
const forbidden = (host: string) => ({
  answer: 'redirect',
  read: expect.stringMatching(
    new RegExp(`^HTTP/1\\.1 403 Forbidden\r\n[^]*Kitman-Blocked-Host: ${RegExp.escape(host)}\r\n`, 'u')
  )
})

describe.skipIf(!unixSocketsAllowed)('Egress', () => {
  it.live('connects to a listed name at the address it looked up, not the one the program gave', () =>
    Effect.gen(function* () {
      const port = yield* service('looked-up')
      // A service on the address the program gives, on the same port.
      yield* service('dialled', port, '127.0.0.2')
      const { control, connect, lookups, refusals } = yield* startedEgress()
      yield* control.setPolicy(vm, policy([`listed.example:${port}`]))
      const dialled = { address: '127.0.0.2', port }

      expect(yield* connect(dialled, { firstBytes: get('listed.example') })).toEqual({
        answer: 'redirect',
        read: `looked-up got ${get('listed.example')}`
      })
      expect(yield* connect(dialled, { firstBytes: clientHello('listed.example') })).toEqual({
        answer: 'redirect',
        read: `looked-up got ${clientHello('listed.example').toString('latin1')}`
      })
      expect(lookups).toEqual(['listed.example', 'listed.example'])
      expect(refusals).toEqual([])
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live('keeps reading a connection that names its host late, and only then lets it through or refuses it', () =>
    Effect.gen(function* () {
      const port = yield* service('looked-up')
      const { control, connect, refusals } = yield* startedEgress()
      yield* control.setPolicy(vm, policy(['listed.example']))
      const hello = clientHello('listed.example')
      const to = { address: '203.0.113.7', port }

      expect(yield* connect(to, { later: hello })).toEqual({
        answer: 'redirect',
        read: `looked-up got ${hello.toString('latin1')}`
      })
      expect(yield* connect(to, { firstBytes: hello.subarray(0, 20), later: hello.subarray(20) })).toMatchObject({
        read: `looked-up got ${hello.toString('latin1')}`
      })
      expect(yield* connect(to, { later: get('unlisted.example') })).toEqual(forbidden('unlisted.example'))
      expect(refusals).toEqual([{ vm, host: 'unlisted.example', port, reason: 'not_allowed' }])
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live('refuses an unlisted name, no name, a wrong token and an unknown VM, each with its own reason', () =>
    Effect.gen(function* () {
      const { control, connect, lookups, refusals } = yield* startedEgress({ nameWithin: '200 millis' })
      yield* control.setPolicy(vm, policy(['listed.example', 'ported.example:8443', '*.wide.example']))
      const denied = { answer: 'deny', read: '' }
      const listed = { firstBytes: clientHello('listed.example') }

      expect(yield* connect(elsewhere, { firstBytes: get('unlisted.example') })).toEqual(forbidden('unlisted.example'))
      expect(yield* connect(elsewhere, { firstBytes: get('ported.example') })).toEqual(forbidden('ported.example'))
      expect(yield* connect(elsewhere, { firstBytes: get('wide.example') })).toEqual(forbidden('wide.example'))
      expect(yield* connect(elsewhere, { firstBytes: clientHello() })).toEqual(denied)
      expect(yield* connect(elsewhere, { firstBytes: 'SSH-2.0-OpenSSH_10.0\r\n' })).toEqual(denied)
      // Says nothing, as a program waiting for its server to speak first.
      expect(yield* connect(elsewhere)).toEqual({ answer: 'redirect', read: '' })
      expect(yield* connect(elsewhere, { ...listed, token: 'f'.repeat(64) })).toEqual(denied)
      expect(yield* connect(elsewhere, { ...listed, vm: otherVm })).toEqual(denied)
      expect(yield* connect(elsewhere, { ...listed, magic: 'SMOLMEG1' })).toEqual(denied)

      const at443 = { vm, port: 443 }

      expect(refusals).toEqual([
        { ...at443, host: 'unlisted.example', reason: 'not_allowed' },
        { ...at443, host: 'ported.example', reason: 'not_allowed' },
        { ...at443, host: 'wide.example', reason: 'not_allowed' },
        { ...at443, reason: 'no_name' },
        { ...at443, reason: 'no_name' },
        { ...at443, reason: 'no_name' },
        { ...at443, host: 'listed.example', reason: 'wrong_token' },
        { ...at443, vm: otherVm, host: 'listed.example', reason: 'unknown_vm' },
        { reason: 'not_the_engine' }
      ])
      expect(lookups).toEqual([])
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live("refuses a listed name with a private, loopback, link-local, metadata or this machine's own address", () =>
    Effect.gen(function* () {
      const names = {
        'loopback.example': ['127.0.0.1'],
        localhost: ['127.0.0.1'],
        'loopback6.example': ['::1'],
        'mapped.example': ['::ffff:10.0.0.4'],
        'private10.example': ['10.0.0.4'],
        'private172.example': ['172.31.0.4'],
        'private192.example': ['192.168.1.4'],
        'shared.example': ['100.64.0.1'],
        'unique-local.example': ['fd12::1'],
        'link-local.example': ['fe80::1'],
        'metadata.example': ['169.254.169.254'],
        'alibaba-metadata.example': ['100.100.100.200'],
        'azure-metadata.example': ['168.63.129.16'],
        'unspecified.example': ['0.0.0.0'],
        'own.example': ['198.51.100.9'],
        'several.example': ['10.0.0.4', '127.0.0.1']
      }

      const own = {
        address: '198.51.100.9',
        cidr: '198.51.100.9/24',
        family: 'IPv4',
        internal: false,
        mac: '',
        netmask: ''
      } as const

      const { control, connect, lookups, refusals } = yield* startedEgress({
        names,
        addressGuard: {},
        interfaces: () => ({ eth0: [own] })
      })

      const hosts = Object.keys(names)
      yield* control.setPolicy(vm, policy([...hosts, '127.0.0.1']))

      for (const host of [...hosts, '127.0.0.1'])
        expect([host, yield* connect(elsewhere, { firstBytes: get(host) })]).toEqual([host, forbidden(host)])

      expect(refusals).toEqual(
        [...hosts, '127.0.0.1'].map(host => ({ vm, host, port: 443, reason: 'private_address' }))
      )
      // An address is its own answer.
      expect(lookups).toEqual(hosts)
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live('passes over the addresses of a name it must not, or cannot, connect to', () =>
    Effect.gen(function* () {
      const port = yield* service('looked-up')
      const names = { 'listed.example': ['10.0.0.4', '127.0.0.9', '127.0.0.1'] }

      const { control, connect } = yield* startedEgress({
        names,
        // Nothing listens on `127.0.0.9`.
        addressGuard: { allowedDomains: ['127.0.0.1', '127.0.0.9'] }
      })

      yield* control.setPolicy(vm, policy(['listed.example']))

      expect(yield* connect({ ...elsewhere, port }, { firstBytes: get('listed.example') })).toMatchObject({
        read: expect.stringMatching(/^looked-up got /u)
      })
    }).pipe(Effect.provide(BunServices.layer))
  )

  describe('with a private host listed', () => {
    const own = {
      address: '10.0.0.9',
      cidr: '10.0.0.9/24',
      family: 'IPv4',
      internal: false,
      mac: '',
      netmask: ''
    } as const

    const dockerBridge = { ...own, address: '10.99.0.1', cidr: '10.99.0.0/16' } as const

    /** An Egress with the address guard of a Runner at `10.0.0.9`, whose connections all end at `port` of this machine. */
    const guardedEgress = (port: number, options: Parameters<typeof startedEgress>[0] = {}) =>
      Effect.gen(function* () {
        const connected: string[] = []

        const egress = yield* startedEgress({
          addressGuard: {},
          interfaces: () => ({ eth0: [own], docker0: [dockerBridge] }),
          connect: (address, dialledPort) => {
            connected.push(`${address} ${dialledPort}`)

            return connectedTo('127.0.0.1', port)
          },
          ...options
        })

        return { ...egress, connected }
      })

    const denied = { answer: 'deny', read: '' }
    /** As PostgreSQL's first message begins. */
    const nameless = '\0\0\0\u0008'

    it.live('reaches a listed private name, and refuses every other name and address in its network', () =>
      Effect.gen(function* () {
        const { control, connect, connected, refusals } = yield* guardedEgress(yield* service('database'), {
          names: { 'db.example': ['10.0.0.4'], 'other.example': ['10.0.0.5'], 'ported.example': ['10.0.0.6'] }
        })

        yield* control.setPolicy(vm, policy(['other.example'], [], ['DB.example', 'ported.example:8443']))

        expect(yield* connect(elsewhere, { firstBytes: get('db.example') })).toMatchObject({
          read: expect.stringMatching(/^database got /u)
        })
        expect(connected).toEqual(['10.0.0.4 443'])

        for (const host of ['other.example', 'ported.example', '10.0.0.4'])
          expect([host, yield* connect(elsewhere, { firstBytes: get(host) })]).toEqual([host, forbidden(host)])

        expect(refusals.map(({ host, reason }) => [host, reason])).toEqual([
          ['other.example', 'private_address'],
          ['ported.example', 'not_allowed'],
          ['10.0.0.4', 'not_allowed']
        ])
        expect(connected).toHaveLength(1)
      }).pipe(Effect.provide(BunServices.layer))
    )

    it.live('reaches a listed private address without a name, by its address and port alone', () =>
      Effect.gen(function* () {
        const { control, connect, connected, refusals } = yield* guardedEgress(yield* service('database'))

        yield* control.setPolicy(vm, policy(['10.0.0.6:5432'], [], ['10.0.0.4:5432', '[FD12:0::4]:5432', 'db.example']))

        for (const address of ['10.0.0.4', 'fd12::4'])
          expect(yield* connect({ address, port: 5432 }, { firstBytes: nameless })).toEqual({
            answer: 'redirect',
            read: `database got ${nameless}`
          })

        expect(yield* connect({ address: '10.0.0.4', port: 5432 }, { firstBytes: clientHello() })).toMatchObject({
          answer: 'redirect'
        })
        expect(connected).toEqual(['10.0.0.4 5432', 'fd12::4 5432', '10.0.0.4 5432'])

        for (const to of [
          { address: '10.0.0.5', port: 5432 },
          { address: '10.0.0.4', port: 5433 },
          // Allowed, but not as private: that lets no connection through without a name.
          { address: '10.0.0.6', port: 5432 },
          { address: 'fd12::5', port: 5432 },
          { address: '203.0.113.7', port: 5432 }
        ])
          expect(yield* connect(to, { firstBytes: nameless })).toEqual(denied)

        expect(refusals.map(({ reason }) => reason)).toEqual(Array.from({ length: 5 }, () => 'no_name'))
        expect(connected).toHaveLength(3)
      }).pipe(Effect.provide(BunServices.layer))
    )

    it.live('goes by the name of a connection to a listed private address wherever it has one', () =>
      Effect.gen(function* () {
        const { control, connect, connected, refusals } = yield* guardedEgress(yield* service('web'))
        yield* control.setPolicy(vm, policy([], [], ['10.0.0.4:8080']))
        const to = { address: '10.0.0.4', port: 8080 }

        expect(yield* connect(to, { firstBytes: get('10.0.0.4:8080') })).toMatchObject({ answer: 'redirect' })
        expect(yield* connect(to, { firstBytes: get('unlisted.example') })).toEqual(forbidden('unlisted.example'))
        expect(yield* connect(to, { later: get('unlisted.example') })).toEqual(forbidden('unlisted.example'))
        expect(connected).toEqual(['10.0.0.4 8080'])
        expect(refusals.map(({ host, reason }) => [host, reason])).toEqual([
          ['unlisted.example', 'not_allowed'],
          ['unlisted.example', 'not_allowed']
        ])
      }).pipe(Effect.provide(BunServices.layer))
    )

    it.live('connects a program that waits for the server at a listed address to speak first', () =>
      Effect.gen(function* () {
        const port = yield* portOf(
          yield* listening(
            createServer(socket => {
              socket.on('error', () => socket.destroy())
              socket.end('220 ready')
            })
          )
        )

        // Far longer than such a program waits.
        const { control, connect } = yield* guardedEgress(port, { nameWithin: '1 hour' })
        yield* control.setPolicy(vm, policy([], [], ['10.0.0.4:25']))
        const to = { address: '10.0.0.4', port: 25 }

        expect(yield* connect(to)).toEqual({ answer: 'redirect', read: '220 ready' })
        expect(yield* connect(to, { stopsSending: true })).toEqual({ answer: 'redirect', read: '220 ready' })
      }).pipe(Effect.provide(BunServices.layer))
    )

    it.live("refuses a listed host at a loopback, link-local, metadata or this machine's own address", () =>
      Effect.gen(function* () {
        const names = {
          'loopback.example': ['127.0.0.1'],
          'loopback6.example': ['::1'],
          'mapped.example': ['::ffff:127.0.0.1'],
          'unspecified.example': ['0.0.0.0'],
          'link-local.example': ['fe80::1'],
          'metadata.example': ['169.254.169.254'],
          'alibaba-metadata.example': ['100.100.100.200'],
          'aws-metadata.example': ['fd00:ec2::254'],
          'translated-metadata.example': ['64:ff9b:1::a9fe:a9fe'],
          'own.example': ['10.0.0.9'],
          'container.example': ['10.99.0.7'],
          'placeholder.example': ['198.18.0.2']
        }

        const { control, connect, connected, refusals } = yield* guardedEgress(yield* service('never'), { names })
        const hosts = Object.keys(names)
        const v4 = ['127.0.0.1', '169.254.169.254', '10.0.0.9', '10.99.0.7', '198.18.0.2']
        const v6 = ['::1', 'fd00:ec2::254']

        yield* control.setPolicy(
          vm,
          policy([], [], [...hosts, ...v4.map(address => `${address}:443`), ...v6.map(address => `[${address}]:443`)])
        )

        for (const host of hosts)
          expect([host, yield* connect(elsewhere, { firstBytes: get(host) })]).toEqual([host, forbidden(host)])

        for (const address of [...v4, ...v6])
          expect([address, yield* connect({ address, port: 443 }, { firstBytes: nameless })]).toEqual([address, denied])

        expect(refusals).toEqual(
          [...hosts, ...v4, ...v6].map(host => ({ vm, host, port: 443, reason: 'private_address' }))
        )
        expect(connected).toEqual([])
      }).pipe(Effect.provide(BunServices.layer))
    )

    it.live('refuses a listed private host that a Workspace or Team blocks, by its name or its address', () =>
      Effect.gen(function* () {
        const { control, connect, refusals } = yield* guardedEgress(yield* service('never'), {
          names: { 'db.example': ['10.0.0.4'], 'aliased.example': ['10.0.0.5'] }
        })

        yield* control.setPolicy(
          vm,
          policy(
            [],
            [
              { host: 'db.example', level: 'team' },
              { host: '10.0.0.5', level: 'workspace' }
            ],
            ['db.example', 'aliased.example', '10.0.0.5:443']
          )
        )

        for (const host of ['db.example', 'aliased.example'])
          expect(yield* connect(elsewhere, { firstBytes: get(host) })).toEqual(forbidden(host))

        expect(yield* connect({ address: '10.0.0.5', port: 443 }, { firstBytes: nameless })).toEqual(denied)
        expect(refusals.map(({ host, reason }) => [host, reason])).toEqual([
          ['db.example', 'blocked_by_team'],
          ['aliased.example', 'blocked_by_workspace'],
          ['10.0.0.5', 'blocked_by_workspace']
        ])
      }).pipe(Effect.provide(BunServices.layer))
    )

    it.live("refuses it to another repository's Environment on the same Runner", () =>
      Effect.gen(function* () {
        const { control, connect, refusals } = yield* guardedEgress(yield* service('database'), {
          names: { 'db.example': ['10.0.0.4'] }
        })

        const to = { address: '10.0.0.4', port: 5432 }
        yield* control.setPolicy(vm, policy([], [], ['db.example', '10.0.0.4:5432']))
        yield* control.setPolicy(otherVm, { ...policy(['db.example']), work: { ...work, repoBindingId: 'repo-2' } })

        for (const [firstBytes, refused] of [
          [get('db.example'), forbidden('db.example')],
          [nameless, denied]
        ] as const) {
          expect((yield* connect(to, { firstBytes })).read).toMatch(/^database got /u)
          expect(yield* connect(to, { firstBytes, vm: otherVm })).toEqual(refused)
        }

        expect(refusals).toEqual([
          { vm: otherVm, host: 'db.example', port: 5432, reason: 'private_address' },
          { vm: otherVm, port: 5432, reason: 'no_name' }
        ])
      }).pipe(Effect.provide(BunServices.layer))
    )

    it.live('closes its open connections once the policy lists it only as a plain host', () =>
      Effect.gen(function* () {
        const silent = createServer(socket => {
          socket.on('error', () => socket.destroy())
          socket.resume()
        })

        const { control, connect, connected, refusals } = yield* guardedEgress(
          yield* portOf(yield* listening(silent)),
          {
            names: { 'db.example': ['10.0.0.4'] }
          }
        )

        yield* control.setPolicy(vm, policy([], [], ['db.example']))

        const program = yield* Effect.forkChild(connect(elsewhere, { firstBytes: get('db.example') }), {
          startImmediately: true
        })

        yield* Effect.sync(() => connected.length).pipe(
          Effect.repeat({ until: count => count === 1, schedule: Schedule.spaced('5 millis') }),
          Effect.timeout('5 seconds')
        )

        yield* control.setPolicy(vm, policy(['db.example']))
        yield* Fiber.join(program).pipe(Effect.timeout('5 seconds'))

        expect(refusals).toEqual([{ vm, host: 'db.example', port: 443, reason: 'private_address' }])
      }).pipe(Effect.provide(BunServices.layer))
    )
  })

  it.live('refuses a host that is both allowed and blocked, and says which level blocks it', () =>
    Effect.gen(function* () {
      const { control, connect, refusals } = yield* startedEgress({ names: { 'aliased.example': ['203.0.113.9'] } })
      yield* control.setPolicy(
        vm,
        policy(
          ['both.example', '*.wide.example', 'aliased.example'],
          [
            { host: 'both.example', level: 'team' },
            { host: 'inner.wide.example:443', level: 'team' },
            { host: '*.wide.example', level: 'workspace' },
            { host: '203.0.113.9', level: 'team' }
          ]
        )
      )

      for (const host of ['both.example', 'inner.wide.example', 'aliased.example'])
        expect(yield* connect(elsewhere, { firstBytes: get(host) })).toEqual(forbidden(host))

      expect(refusals.map(({ host, reason }) => [host, reason])).toEqual([
        ['both.example', 'blocked_by_team'],
        ['inner.wide.example', 'blocked_by_workspace'],
        ['aliased.example', 'blocked_by_team']
      ])
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live('says when a listed name has no address, or none that answers', () =>
    Effect.gen(function* () {
      const port = yield* freeTcpPort
      const { control, connect, refusals } = yield* startedEgress({ names: { 'gone.example': [] } })
      yield* control.setPolicy(vm, policy(['gone.example', 'silent.example']))

      for (const host of ['gone.example', 'silent.example'])
        expect((yield* connect({ ...elsewhere, port }, { firstBytes: get(host) })).answer).toBe('deny')

      expect(refusals.map(({ reason }) => reason)).toEqual(['not_found', 'unreachable'])
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live('keeps policies and its token through a restart, in files only its user reads', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const files = egressFilesIn(`${yield* directory}/egress`)
      const service1 = yield* service('looked-up')
      const to = { ...elsewhere, port: service1 }
      const listed = { firstBytes: get('listed.example') }

      const token = yield* Effect.gen(function* () {
        const egress = yield* startedEgress({ files })
        yield* egress.control.setPolicy(vm, policy(['listed.example']))
        yield* egress.control.setPolicy(otherVm, policy(['listed.example']))
        yield* egress.control.removePolicy(otherVm)

        return egress.token
      }).pipe(Effect.scoped)

      const modes = yield* Effect.forEach(
        [files.directory, files.policies, files.token, `${files.policies}/${vm}.json`],
        path => Effect.map(fs.stat(path), ({ mode }) => mode & 0o777)
      )

      expect(modes).toEqual([0o700, 0o700, 0o600, 0o600])

      // One unreadable file costs its own Environment its network, and no other.
      yield* fs.writeFileString(`${files.policies}/${'ef'.repeat(16)}.json`, '{')
      const { connect, refusals, ...again } = yield* startedEgress({ files })

      expect(again.token).toBe(token)
      expect((yield* fs.stat(files.socket)).mode & 0o777).toBe(0o600)
      expect((yield* connect(to, listed)).answer).toBe('redirect')
      expect(yield* connect(to, { firstBytes: get('unlisted.example') })).toEqual(forbidden('unlisted.example'))
      expect((yield* connect(to, { ...listed, vm: otherVm })).answer).toBe('deny')
      expect((yield* connect(to, { ...listed, vm: 'ef'.repeat(16) })).answer).toBe('deny')
      expect(refusals.map(({ reason }) => reason)).toEqual(['not_allowed', 'unknown_vm', 'unknown_vm'])
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live('takes a new policy for the connections after it, and refuses one that makes no sense', () =>
    Effect.gen(function* () {
      const port = yield* service('looked-up')
      const { control, connect } = yield* startedEgress()
      const answer = connect({ ...elsewhere, port }, { firstBytes: get('listed.example') })
      const reached = { answer: 'redirect', read: expect.stringMatching(/^looked-up got /u) }

      yield* control.setPolicy(vm, policy(['listed.example']))
      expect(yield* answer).toEqual(reached)

      expect(yield* Effect.flip(control.setPolicy(vm, policy(['*'])))).toBeInstanceOf(EgressPolicyRefused)
      expect(yield* answer).toEqual(reached)

      yield* control.setPolicy(vm, policy([]))
      expect(yield* answer).toEqual(forbidden('listed.example'))

      yield* control.removePolicy(vm)
      yield* control.removePolicy(vm)
      expect(yield* answer).toEqual({ answer: 'deny', read: '' })
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live(
    'goes on with the open connections to a host that is removed, and closes those that are blocked or of a removed VM',
    () =>
      Effect.gen(function* () {
        const opened: Socket[] = []

        const port = yield* portOf(
          yield* listening(
            createServer(socket => {
              opened.push(socket)
              socket.resume()
              socket.on('error', () => socket.destroy())
            })
          )
        )

        const { control, connect, refusals } = yield* startedEgress()
        const to = { ...elsewhere, port }

        const openConnection = (host: string) =>
          Effect.gen(function* () {
            const before = opened.length
            const program = yield* Effect.forkChild(connect(to, { firstBytes: get(host) }), { startImmediately: true })
            yield* Effect.sync(() => opened.length > before).pipe(
              Effect.repeat({ until: done => done, schedule: Schedule.spaced('5 millis') }),
              Effect.timeout('5 seconds')
            )

            return program
          })

        const closed = (program: Fiber.Fiber<unknown>) => Fiber.join(program).pipe(Effect.timeout('5 seconds'))

        yield* control.setPolicy(vm, policy(['kept.example', 'unlisted.example', 'blocked.example']))
        const kept = yield* openConnection('kept.example')
        const unlisted = yield* openConnection('unlisted.example')
        const blocked = yield* openConnection('blocked.example')

        yield* control.setPolicy(
          vm,
          policy(['kept.example', 'blocked.example'], [{ host: 'blocked.example', level: 'team' }])
        )
        yield* closed(blocked)
        expect(yield* connect(to, { firstBytes: get('unlisted.example') })).toEqual(forbidden('unlisted.example'))

        opened[1]?.end('still open')
        expect(yield* closed(unlisted)).toEqual({ answer: 'redirect', read: 'still open' })
        expect(kept.pollUnsafe()).toBeUndefined()

        yield* control.setPolicy(vm, policy(['kept.example'], [{ host: '127.0.0.1', level: 'workspace' }]))
        yield* closed(kept)

        yield* control.setPolicy(vm, policy(['kept.example']))
        const removed = yield* openConnection('kept.example')
        yield* control.removePolicy(vm)
        yield* closed(removed)

        expect(refusals).toEqual([
          { vm, host: 'blocked.example', port, reason: 'blocked_by_team' },
          { vm, host: 'unlisted.example', port, reason: 'not_allowed' },
          { vm, host: 'kept.example', port, reason: 'blocked_by_workspace' },
          { vm, host: 'kept.example', port, reason: 'unknown_vm' }
        ])
      }).pipe(Effect.provide(BunServices.layer))
  )

  it.live('refuses a connection whose policy is removed while its name is looked up', () =>
    Effect.gen(function* () {
      const looking = yield* Deferred.make<void>()

      const { control, connect, refusals } = yield* startedEgress({
        lookup: () => Effect.andThen(Deferred.succeed(looking, undefined), Effect.never)
      })

      yield* control.setPolicy(vm, policy(['listed.example']))
      const program = yield* Effect.forkChild(connect(elsewhere, { firstBytes: get('listed.example') }))
      yield* Deferred.await(looking)
      yield* control.removePolicy(vm)

      expect(yield* Fiber.join(program)).toEqual({ answer: 'deny', read: '' })
      expect(refusals).toEqual([{ vm, host: 'listed.example', port: 443, reason: 'unknown_vm' }])
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live('reports a connection that ends before its prelude is whole', () =>
    Effect.gen(function* () {
      const { port, refusals } = yield* startedEgress()

      yield* Effect.callback<void>(resume => {
        const socket = open({ host: '127.0.0.1', port }, () => socket.end('SMOLMEG2')).resume()
        socket.on('close', () => resume(Effect.void))

        return Effect.sync(() => socket.destroy())
      })

      expect(refusals).toEqual([{ reason: 'not_the_engine' }])
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live('does not start beside another that uses its files, and leaves that one alone', () =>
    Effect.gen(function* () {
      const { control, files } = yield* startedEgress()

      expect(yield* Effect.flip(startedEgress({ files }))).toBeInstanceOf(EgressNotStarted)
      yield* control.setPolicy(vm, policy([]))
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live('says where the Engine asks it, and what the Engine shows it', () =>
    Effect.gen(function* () {
      const { control, port, token } = yield* startedEgress()

      expect(yield* control.binding).toEqual({ address: `127.0.0.1:${port}`, token })
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live('names each of its starts, and the VMs it holds a policy for', () =>
    Effect.gen(function* () {
      const files = egressFilesIn(yield* directory)

      const first = yield* Effect.gen(function* () {
        const { control } = yield* startedEgress({ files })
        const start = yield* control.start

        expect(yield* control.start).toBe(start)
        expect(yield* control.policies).toEqual([])
        yield* control.setPolicy(vm, policy([]))
        yield* control.setPolicy(otherVm, policy([]))
        yield* control.removePolicy(vm)

        return start
      }).pipe(Effect.scoped)

      const { control } = yield* startedEgress({ files })

      expect(yield* control.start).not.toBe(first)
      expect(yield* control.policies).toEqual([otherVm])
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live('gives the policy it holds a VM to, and none for one it does not know', () =>
    Effect.gen(function* () {
      const { control } = yield* startedEgress()
      const held = policy(['listed.example', '*.example.com:443'])

      expect(yield* control.policy(vm)).toBeUndefined()
      yield* control.setPolicy(vm, held)
      expect(yield* control.policy(vm)).toEqual(held)
      yield* control.removePolicy(vm)
      expect(yield* control.policy(vm)).toBeUndefined()
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live('names its version, and the kitman it runs', () =>
    Effect.gen(function* () {
      const { control } = yield* startedEgress({ kitman: '1.2.3' })
      const fromCheckout = yield* startedEgress()
      const version = yield* control.version

      expect(version).toEqual({
        control: 2,
        swapsSecrets: true,
        bindsToRepositories: true,
        holdsToUse: true,
        kitman: '1.2.3'
      })
      expect(isReadableEgress(version)).toBe(true)
      expect(yield* fromCheckout.control.version).toEqual({
        control: 2,
        swapsSecrets: true,
        bindsToRepositories: true,
        holdsToUse: true
      })
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live('of the version before, which names none, still takes and gives policies', () =>
    Effect.gen(function* () {
      const port = yield* service('looked-up')
      const { files, connect } = yield* startedEgress()
      const socket = `${files.directory}/before.sock`
      yield* controlSocketOfVersion({ socket, egress: files.socket })
      const control = egressControl(socket)
      const held = policy([`listed.example:${port}`])
      const version = yield* control.version

      expect(version).toEqual({ control: 1 })
      expect(isReadableEgress(version)).toBe(true)

      expect((yield* control.binding).address).toMatch(/^127\.0\.0\.1:/u)
      expect(yield* control.start).toMatch(/./u)
      yield* control.setPolicy(vm, held)
      expect(yield* control.policy(vm)).toEqual(held)
      expect(yield* control.policies).toEqual([vm])
      expect(yield* connect({ ...elsewhere, port }, { firstBytes: get('listed.example') })).toMatchObject({
        answer: 'redirect'
      })
      yield* control.removePolicy(vm)
      expect(yield* control.policy(vm)).toBeUndefined()
    }).pipe(Effect.provide(BunServices.layer))
  )

  it('of a version this Runner does not know is not readable', () => {
    expect(isReadableEgress({ control: 3, kitman: '9.0.0' })).toBe(false)
  })

  it.live('says that it does not answer once it has ended', () =>
    Effect.gen(function* () {
      const { control } = yield* Effect.scoped(startedEgress())

      expect(yield* Effect.flip(control.setPolicy(vm, policy([])))).toBeInstanceOf(EgressUnavailable)
      expect(yield* Effect.flip(control.binding)).toBeInstanceOf(EgressUnavailable)
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live('gives a program that has stopped sending the whole answer, however late', () =>
    Effect.gen(function* () {
      const port = yield* portOf(yield* lateService)
      const { control, connect } = yield* startedEgress()
      yield* control.setPolicy(vm, policy(['listed.example']))

      expect(yield* connect({ ...elsewhere, port }, { firstBytes: get('listed.example'), stopsSending: true })).toEqual(
        {
          answer: 'redirect',
          read: `output of ${get('listed.example')}`
        }
      )
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live('closes its connection to a host once the program is gone', () =>
    Effect.gen(function* () {
      const events: string[] = []

      const port = yield* portOf(
        yield* listening(
          createServer(socket => {
            events.push('opened')
            socket.resume()
            socket.on('error', () => socket.destroy())
            socket.on('close', () => events.push('closed'))
          })
        )
      )

      const { control, connect } = yield* startedEgress()
      yield* control.setPolicy(vm, policy(['listed.example']))

      const seen = (event: string) =>
        Effect.sync(() => events.includes(event)).pipe(
          Effect.repeat({ until: found => found, schedule: Schedule.spaced('5 millis') }),
          Effect.timeout('5 seconds')
        )

      const program = yield* Effect.forkChild(connect({ ...elsewhere, port }, { firstBytes: get('listed.example') }))
      yield* seen('opened')
      yield* Fiber.interrupt(program)
      yield* seen('closed')
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live('takes a prelude that comes in pieces', () =>
    Effect.gen(function* () {
      const { control, port, token, refusals } = yield* startedEgress()
      yield* control.setPolicy(vm, policy([]))
      const bytes = preludeBytes({ token, vm, to: elsewhere, firstBytes: get('unlisted.example') })

      const socket = yield* Effect.acquireRelease(
        Effect.sync(() => open({ host: '127.0.0.1', port }).resume()),
        opened => Effect.sync(() => opened.destroy())
      )

      const closed = yield* Effect.forkChild(
        Effect.callback<void>(resume => void socket.on('close', () => resume(Effect.void))),
        { startImmediately: true }
      )

      for (const piece of [bytes.subarray(0, 30), bytes.subarray(30, 90), bytes.subarray(90)]) {
        socket.write(piece)
        yield* Effect.sleep('20 millis')
      }

      yield* Fiber.join(closed)

      expect(refusals).toEqual([{ vm, host: 'unlisted.example', port: 443, reason: 'not_allowed' }])
    }).pipe(Effect.provide(BunServices.layer))
  )
})
