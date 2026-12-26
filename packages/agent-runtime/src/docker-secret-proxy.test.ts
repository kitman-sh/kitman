import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the upstream's certificate comes from a real openssl
import { execFileSync } from 'node:child_process'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- as above
import { mkdtempSync, readFileSync } from 'node:fs'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the upstream is a real TLS server
import { createServer as createHttpServer } from 'node:http'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- as above
import { createServer } from 'node:https'
import { connect, type AddressInfo, type Socket } from 'node:net'
import { type NetworkInterfaceInfo } from 'node:os'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- as above
import { join } from 'node:path'
import { createResolvedAddressGuard } from '@anthropic-ai/sandbox-runtime/dist/sandbox/resolved-address-guard.js'
import {
  dockerNetworkSubnets,
  dockerSecretProxySocket,
  namesRunner,
  runnerAddressGuard,
  startDockerSecretProxy
} from './docker-secret-proxy'
import { startEgressRelay } from './egress-proxy'
import { proxiedStatus } from './proxied-request.test-support'
import { parseSecretRefusals, secretRefusalLog, writeSecretRegistry } from './secret-proxy'
import { opaqueTunnelRefusal } from './srt-step'
import { unixSocketsAllowed } from './unix-sockets.test-support'
import { temporaryDirectories } from './temporary-directory.test-support'

const temporaryDirectory = temporaryDirectories()

const opensslRuns = (() => {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' })

    return true
  } catch {
    return false
  }
})()

const planted = 'kitman-planted-value-docker-4e1b'

const reference = 'secret://team/PLANTED_TOKEN'

const selfSigned = (dir: string) => {
  execFileSync(
    'openssl',
    `req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=localhost -addext subjectAltName=DNS:localhost,IP:127.0.0.1`
      .split(' ')
      .concat(['-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem')]),
    { stdio: 'ignore' }
  )

  return { key: readFileSync(join(dir, 'key.pem')), cert: readFileSync(join(dir, 'cert.pem')) }
}

describe.runIf(opensslRuns && unixSocketsAllowed)("a docker Step's secret proxy, through its egress relay", () => {
  it.live(
    "swaps a reference only toward its Secret's hosts, and refuses and records a reference sent to any other",
    () =>
      Effect.gen(function* () {
        const root = temporaryDirectory('kitman-docker-secrets-')
        const tls = selfSigned(root)
        const received: (string | undefined)[] = []
        const registryFile = join(root, 'registry.json')

        const upstream = yield* Effect.acquireRelease(
          Effect.callback<ReturnType<typeof createServer>>(resume => {
            const server = createServer(tls, (request, response) => {
              received.push(request.headers.authorization)
              response.end('ok')
            })

            server.listen(0, '127.0.0.1', () => resume(Effect.succeed(server)))
          }),
          server => Effect.sync(() => server.close())
        )

        // SAFETY: a TCP server listening on a port reports an AddressInfo.
        const upstreamPort = (upstream.address() as AddressInfo).port

        writeSecretRegistry(registryFile, { [reference]: { value: planted, hosts: ['localhost'] } })

        const proxy = yield* startDockerSecretProxy({
          registryFile,
          socket: dockerSecretProxySocket(root),
          network: { hosts: [`localhost:${upstreamPort}`, `127.0.0.1:${upstreamPort}`] },
          blockedHosts: [],
          upstreamCA: tls.cert,
          // The test's upstream listens on the Runner's loopback, which a Step otherwise never reaches.
          addressGuard: { allowedDomains: ['127.0.0.1'] }
        })

        const relay = yield* Effect.acquireRelease(
          Effect.promise(() => startEgressRelay({ socket: proxy.socket, port: 0, hostname: '127.0.0.1' })),
          server => Effect.sync(() => server.close())
        )

        // SAFETY: as above.
        const relayPort = (relay.address() as AddressInfo).port
        const ca = readFileSync(proxy.trustBundle, 'utf8')

        const send = (host: string, headers: Readonly<Record<string, string>>, port = upstreamPort) =>
          proxiedStatus({ open: () => connect(relayPort, '127.0.0.1'), host, port, ca, headers })

        const bearer = { authorization: `Bearer ${reference}` }

        expect(yield* send('localhost', bearer)).toBe(200)
        expect(yield* send('127.0.0.1', bearer)).toBe(403)
        expect(yield* send('localhost', { authorization: 'Bearer secret://team/NOT_HELD' })).toBe(403)
        expect(yield* send('localhost', {})).toBe(200)
        // A host off the Step's network is refused before any tunnel opens.
        expect(yield* send('elsewhere.example', bearer, 443)).toBe(403)
        expect(
          yield* proxiedStatus({
            open: () => connect(relayPort, '127.0.0.1'),
            host: 'localhost',
            port: upstreamPort,
            ca,
            headers: bearer,
            plaintext: true
          })
        ).not.toBe(200)

        expect(received).toEqual([`Bearer ${planted}`, undefined])

        const log = readFileSync(secretRefusalLog(registryFile), 'utf8')

        expect(log).not.toContain(planted)
        expect(parseSecretRefusals(log)).toEqual([
          { reference, host: '127.0.0.1', reason: 'The Secret may be sent only to localhost.' },
          { reference: 'secret://team/NOT_HELD', host: 'localhost', reason: 'The reference is unknown or revoked.' },
          { host: `localhost:${upstreamPort}`, reason: opaqueTunnelRefusal }
        ])
      }).pipe(Effect.scoped),
    30_000
  )
})

/** The status a proxy reached by `open` answers to a plain-HTTP GET for `url`. */
const absoluteGetStatus = (open: () => Socket, url: string) =>
  Effect.callback<number>(resume => {
    const proxy = open()
    let response = ''

    proxy.on('data', (chunk: Buffer) => (response += chunk.toString()))
    proxy.on('close', () => resume(Effect.succeed(Number(/^HTTP\/1\.1 (\d{3})/.exec(response)?.[1] ?? 0))))
    proxy.on('error', () => undefined)
    proxy.write(`GET ${url} HTTP/1.1\r\nHost: ${new URL(url).host}\r\nConnection: close\r\n\r\n`)
  })

describe("a docker Step's secret proxy and the Runner's own host", () => {
  it.each([
    '127.0.0.1',
    '127.1',
    '0x7f.0.0.1',
    '::1',
    '[::1]',
    '::ffff:127.0.0.1',
    'localhost',
    'api.localhost.',
    '0.0.0.0',
    '169.254.169.254'
  ])('takes %s for the Runner itself', host => {
    expect(namesRunner(createResolvedAddressGuard(), host, 80)).toBe(true)
  })

  it.each(['example.com', '93.184.216.34', '10.0.0.5'])('takes %s for elsewhere', host => {
    expect(namesRunner(createResolvedAddressGuard(), host, 80)).toBe(false)
  })

  const address = (cidr: string): NetworkInterfaceInfo => {
    const [ip = ''] = cidr.split('/')
    const common = { address: ip, cidr, internal: false, mac: '', netmask: '' }

    return ip.includes(':') ? { ...common, family: 'IPv6', scopeid: 0 } : { ...common, family: 'IPv4' }
  }

  const runnerInterfaces = {
    docker0: [address('172.17.0.1/16')],
    docker_gwbridge: [address('172.20.0.1/16')],
    'br-0123456789ab': [address('172.18.0.1/16'), address('fd00:dead::1/64')],
    eth0: [address('192.168.1.20/24')],
    lo: [address('127.0.0.1/8')]
  }

  it("takes the subnets of docker0, Swarm's gateway bridge and docker's bridges for the Runner's docker networks, and no other", () => {
    expect(dockerNetworkSubnets(runnerInterfaces)).toEqual([
      '172.17.0.1/16',
      '172.20.0.1/16',
      '172.18.0.1/16',
      'fd00:dead::1/64'
    ])
  })

  it("takes a container on any of the Runner's docker networks, or one of its own addresses, for the Runner", () => {
    const guard = runnerAddressGuard(
      { resolve: (_name, _options, callback) => callback(null, [{ address: '172.18.0.2', family: 4 }]) },
      () => runnerInterfaces
    )

    for (const container of ['172.17.0.2', '172.20.0.3', '172.18.0.2', '::ffff:172.18.0.2', 'fd00:dead::2'])
      expect([container, namesRunner(guard, container, 80)]).toEqual([container, true])
    expect(namesRunner(guard, '192.168.1.20', 80)).toBe(true)
    expect(namesRunner(guard, '192.168.1.21', 80)).toBe(false)
    expect(namesRunner(guard, '172.19.0.2', 80)).toBe(false)
    expect(guard.permits('agent.example', '172.18.0.2', 443)).toBe(false)
  })

  it.live(
    "refuses an open network's request to the Runner's loopback, and an allowed name that resolves there",
    ctx =>
      Effect.gen(function* () {
        if (!unixSocketsAllowed) return ctx.skip()
        const root = temporaryDirectory('kitman-docker-runner-')
        const registryFile = join(root, 'registry.json')
        let served = 0

        const service = yield* Effect.acquireRelease(
          Effect.callback<ReturnType<typeof createHttpServer>>(resume => {
            const server = createHttpServer((_request, response) => {
              served += 1
              response.end('runner-loopback-service')
            })

            server.listen(0, '127.0.0.1', () => resume(Effect.succeed(server)))
          }),
          server => Effect.sync(() => server.close())
        )

        // SAFETY: a TCP server listening on a port reports an AddressInfo.
        const port = (service.address() as AddressInfo).port

        writeSecretRegistry(registryFile, {})

        const through = (network: Parameters<typeof startDockerSecretProxy>[0]['network'], directory: string) =>
          Effect.gen(function* () {
            const proxy = yield* startDockerSecretProxy({
              registryFile,
              socket: dockerSecretProxySocket(directory),
              network,
              blockedHosts: [],
              addressGuard: {
                resolve: (_name, _options, callback) => callback(null, [{ address: '127.0.0.1', family: 4 }])
              }
            })

            return (url: string) => absoluteGetStatus(() => connect(proxy.socket), url)
          })

        const open = yield* through('open', mkdtempSync(join(root, 'open-')))

        expect(yield* open(`http://127.0.0.1:${port}/admin`)).toBe(403)
        expect(yield* open(`http://localhost:${port}/admin`)).toBe(403)
        expect(yield* open(`http://[::ffff:127.0.0.1]:${port}/admin`)).toBe(403)

        const allowed = yield* through({ hosts: [`runner.example:${port}`] }, mkdtempSync(join(root, 'allowed-')))

        expect(yield* allowed(`http://runner.example:${port}/admin`)).not.toBe(200)
        expect(served).toBe(0)
      }).pipe(Effect.scoped),
    30_000
  )

  it.live("refuses a blocked host in srt's proxy for an Agent with an open network, however it is spelled", ctx =>
    Effect.gen(function* () {
      if (!unixSocketsAllowed) return ctx.skip()
      const root = temporaryDirectory('kitman-docker-blocked-')
      const registryFile = join(root, 'registry.json')
      const served: string[] = []

      const service = yield* Effect.acquireRelease(
        Effect.callback<ReturnType<typeof createHttpServer>>(resume => {
          const server = createHttpServer((request, response) => {
            served.push(request.headers.host ?? '')
            response.end('reached')
          })

          server.listen(0, '127.0.0.1', () => resume(Effect.succeed(server)))
        }),
        server => Effect.sync(() => server.close())
      )

      // SAFETY: a TCP server listening on a port reports an AddressInfo.
      const port = (service.address() as AddressInfo).port

      writeSecretRegistry(registryFile, {})

      const proxy = yield* startDockerSecretProxy({
        registryFile,
        socket: dockerSecretProxySocket(root),
        network: 'open',
        blockedHosts: ['evil.example', '*.wide.example', `ported.example:${port}`],
        addressGuard: {
          allowedDomains: ['127.0.0.1'],
          resolve: (_name, _options, callback) => callback(null, [{ address: '127.0.0.1', family: 4 }])
        }
      })

      const get = (host: string) => absoluteGetStatus(() => connect(proxy.socket), `http://${host}:${port}/`)

      expect(yield* get('elsewhere.example')).toBe(200)
      expect(yield* get('wide.example')).toBe(200)

      for (const host of ['evil.example', 'EVIL.example', 'evil.example.', 'a.b.wide.example', 'ported.example'])
        expect([host, yield* get(host)]).toEqual([host, 403])
      expect(served).toEqual([`elsewhere.example:${port}`, `wide.example:${port}`])
    }).pipe(Effect.scoped)
  )
})
