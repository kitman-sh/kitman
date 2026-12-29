import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import { runCommand } from '@kitman/agent-runtime/command'
import { startDockerSecretProxy } from '@kitman/agent-runtime/docker-secret-proxy'
import { EngineUnderTest } from '@kitman/agent-runtime/environment/engine-suite.test-support'
import { listening, portOf } from '@kitman/agent-runtime/half-close.test-support'
import { parseSecretRefusals, secretRefusalLog, writeSecretRegistry } from '@kitman/agent-runtime/secret-proxy'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the upstream is a real TLS server
import { createServer as createHttpsServer } from 'node:https'
import { deciderAnswer } from './egress-decider.test-support'
import { engineService } from './engine-service.test-support'
import { mediatedMachines, udpListener } from './mediated-machines.test-support'
import { inOwnNetwork, ownNetworkObstacle, ownNetworkScript } from './own-network.test-support'
import { secretProxyDecider } from './secret-proxy-decider.test-support'
import {
  Machines,
  connect,
  dockerObstacle,
  images,
  noParent,
  realEngineTests,
  reference,
  startedMachine,
  unusedBinding
} from './environments.test-support'
import { pullImage } from './shared-images.test-support'

const lookupObstacle =
  dockerObstacle ?? (await Effect.runPromise(ownNetworkObstacle.pipe(Effect.provide(BunServices.layer))))

const planted = 'kitman-planted-value-hook-9d3c'

const secretHost = 'allowed.test'

const otherHost = 'other.test'

/** An address nothing answers on, so only the hook can reach the upstream for the VM. */
const dialledAddress = '192.0.2.10'

/** Makes BusyBox `wget` connect well over 100 ms before it sends its ClientHello, as it can on a busy machine. */
const delayClientHello = `mv /usr/bin/ssl_client /usr/bin/ssl_client.real
printf '#!/bin/sh\\nsleep 0.5\\nexec /usr/bin/ssl_client.real "$@"\\n' >/usr/bin/ssl_client
chmod +x /usr/bin/ssl_client`

/** A VM behind Kitman's secret proxy, and an HTTPS server the network allows as `secretHost` and `otherHost`. */
const machineBehindSecretProxy = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const { image } = yield* EngineUnderTest
  const machines = yield* Machines
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-hook-' })
  const key = `${directory}/key.pem`
  const cert = `${directory}/cert.pem`
  const names = `subjectAltName=DNS:${secretHost},DNS:${otherHost}`

  const request = 'req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=kitman-test'.split(' ')
  yield* runCommand('openssl', [...request, '-addext', names, '-keyout', key, '-out', cert])

  const upstreamCA = yield* fs.readFileString(cert)
  const received: { readonly host: string | undefined; readonly authorization: string | undefined }[] = []

  const upstream = yield* listening(
    createHttpsServer({ key: yield* fs.readFileString(key), cert: upstreamCA }, ({ headers }, response) => {
      received.push({ host: headers.host, authorization: headers.authorization })
      response.end('reached')
    })
  )

  const port = yield* portOf(upstream)
  const registryFile = `${directory}/registry.json`
  writeSecretRegistry(registryFile, { [reference]: { value: planted, hosts: [secretHost] } })

  const proxy = yield* startDockerSecretProxy({
    registryFile,
    socket: `${directory}/proxy.sock`,
    network: { hosts: [`${secretHost}:${port}`, `${otherHost}:${port}`] },
    blockedHosts: [],
    upstreamCA,
    // The upstream listens on this machine's loopback, which the proxy otherwise never reaches.
    addressGuard: {
      allowedDomains: ['127.0.0.1'],
      resolve: (_name, _options, callback) => callback(null, [{ address: '127.0.0.1', family: 4 }])
    }
  })

  const token = 'c'.repeat(64)
  const { address, flows } = yield* secretProxyDecider({ proxy: proxy.socket, token })
  const machine = yield* machines.create(image)
  yield* machines.start(machine, { address, token, mediated: true })

  // The bundle starts with the proxy's own CA; the whole of it is too long for one argument.
  const [proxyCa] = (yield* fs.readFileString(proxy.trustBundle)).split(/(?<=-----END CERTIFICATE-----)/u)

  yield* machines.shell(
    machine,
    `echo '${proxyCa}' >>/etc/ssl/certs/ca-certificates.crt
echo '${dialledAddress} ${secretHost} ${otherHost}' >>/etc/hosts`
  )

  return {
    destination: `${dialledAddress}:${port}`,
    flows,
    received,
    authority: (host: string) => `${host}:${port}`,
    /** What a request from the VM to `host` prints, with `authorization` if given. */
    get: (host: string, authorization?: string) =>
      machines.shell(
        machine,
        `wget -T 20 -qO- ${authorization === undefined ? '' : `--header 'Authorization: ${authorization}'`} https://${host}:${port}/ 2>&1 || :`
      ),
    delayClientHello: machines.shell(machine, delayClientHello),
    refusals: fs.readFileString(secretRefusalLog(registryFile)).pipe(Effect.map(parseSecretRefusals))
  }
})

/** An Engine whose VMs reach nothing but this machine, an image it has, and the names looked up outside its VMs. */
const engineInOwnNetwork = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem

  const { files } = yield* engineService({
    startedBy: directory =>
      Effect.gen(function* () {
        const script = `${directory}/own-network.sh`
        yield* fs.writeFileString(script, ownNetworkScript(`${directory}/lookups`))

        return inOwnNetwork(script)
      })
  })

  const image = `${files.images}/alpine.tar`
  yield* pullImage(images.alpine)
  yield* runCommand('docker', ['save', '--output', image, images.alpine])

  return {
    machines: mediatedMachines(files.socket),
    image,
    lookups: Effect.map(fs.readFileString(`${files.directory}/lookups`), names => names.split('\n').filter(Boolean))
  }
})

/** Asks the VM's own resolver, its gateway and two public resolvers for `name`, and prints NXDOMAIN for each such answer. */
const asksEachResolver = (name: string) =>
  `gateway=$(ip route | awk '/^default/ { print $3 }')
for server in "" "$gateway" 1.1.1.1 8.8.8.8; do
  for type in a txt; do timeout 5 nslookup -type=$type ${name} $server 2>&1 | grep -o NXDOMAIN & done
done
wait`

realEngineTests(it => {
  it.effect('names the VM and its parent for each mediated connection', () =>
    Effect.gen(function* () {
      const { machines, machine: parent, mediationMachineId: parentId, flows } = yield* startedMachine
      const child = yield* machines.branch(parent)
      const childId = (yield* machines.inspect(child)).mediationMachineId

      for (const machine of [parent, child, parent, child])
        expect(yield* machines.shell(machine, connect)).toBe(`${deciderAnswer}\n`)

      const seen = { protocol: 'SMOLMEG2', token: 'a'.repeat(64), destination: '192.0.2.1:443' }
      const ofParent = { ...seen, machine: parentId, parent: noParent }
      const ofChild = { ...seen, machine: childId, parent: parentId }

      expect(childId).not.toBe(parentId)
      expect(flows).toEqual([ofParent, ofChild, ofParent, ofChild])
    })
  )

  it.effect('refuses UDP from a mediated VM', () =>
    Effect.gen(function* () {
      const { machines, machine, flows } = yield* startedMachine
      const { port, received } = yield* udpListener

      // The VM's gateway is this machine's loopback.
      const gateway = (yield* machines.shell(machine, "ip route | awk '/^default/ { print $3 }'")).trim()
      yield* machines.shell(
        machine,
        `for to in "192.0.2.1 123" "${gateway} ${port}"; do echo hello | nc -u -w 1 $to || :; done`
      )

      const refused = { transport: 'udp', action: 'deny' }

      expect(yield* machines.decisions(machine)).toEqual([
        { ...refused, destination: '192.0.2.1:123' },
        { ...refused, destination: `${gateway}:${port}` }
      ])
      expect(received).toEqual([])
      expect(flows).toEqual([])
    })
  )

  it.effect("swaps a reference for its Secret's host in a connection the Engine redirects to Kitman's proxy", () =>
    Effect.gen(function* () {
      const { authority, delayClientHello, destination, flows, get, received } = yield* machineBehindSecretProxy
      const swapped = { host: authority(secretHost), authorization: `Bearer ${planted}` }
      const redirected = { protocol: 'SMOLMEG2', destination }

      expect(yield* get(secretHost, `Bearer ${reference}`)).toBe('reached')

      // The Engine then asks before the VM has named a server.
      yield* delayClientHello
      expect(yield* get(secretHost, `Bearer ${reference}`)).toBe('reached')

      expect(received).toEqual([swapped, swapped])
      expect(flows).toMatchObject([redirected, redirected])
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.effect("refuses the same reference for another host in a connection the Engine redirects to Kitman's proxy", () =>
    Effect.gen(function* () {
      const { authority, destination, flows, get, received, refusals } = yield* machineBehindSecretProxy

      expect(yield* get(otherHost, `Bearer ${reference}`)).toContain('403 Forbidden')
      expect(received).toEqual([])
      expect(yield* refusals).toEqual([
        { reference, host: otherHost, reason: `The Secret may be sent only to ${secretHost}.` }
      ])

      // The host itself is allowed.
      expect(yield* get(otherHost)).toBe('reached')
      expect(received).toEqual([{ host: authority(otherHost), authorization: undefined }])
      expect(flows).toMatchObject([{ destination }, { destination }])
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.effect(
    "keeps a VM's lookups inside once smolvm's own resolver is closed",
    ({ skip }) =>
      Effect.gen(function* () {
        skip(lookupObstacle !== undefined, lookupObstacle)

        const { machines, image, lookups } = yield* engineInOwnNetwork
        const closed = yield* machines.create(image, { allowedHosts: [] })
        const open = yield* machines.create(image)
        yield* machines.start(closed, unusedBinding)
        yield* machines.start(open, unusedBinding)

        expect(yield* machines.shell(closed, asksEachResolver('from-closed.example.org'))).toBe('NXDOMAIN\n'.repeat(8))
        // The same queries from a VM whose resolver is open show that the record holds what leaves a VM.
        yield* machines.shell(open, asksEachResolver('from-open.example.org'))
        expect([...new Set(yield* lookups)]).toEqual(['from-open.example.org'])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 180_000 }
  )
})
