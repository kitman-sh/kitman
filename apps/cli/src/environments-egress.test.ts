import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import { runCommand } from '@kitman/agent-runtime/command'
import { startDockerSecretProxy } from '@kitman/agent-runtime/docker-secret-proxy'
import { egressControl } from '@kitman/agent-runtime/egress/control'
import { startEgress } from '@kitman/agent-runtime/egress/egress'
import { egressFilesIn } from '@kitman/agent-runtime/egress/egress-files'
import { VmId } from '@kitman/agent-runtime/egress/policy'
import type { Refusal } from '@kitman/agent-runtime/egress/refusal'
import { Engine, GiB } from '@kitman/agent-runtime/environment/engine'
import { closedNetwork } from '@kitman/agent-runtime/environment/engine-http'
import { EngineUnderTest, readCommandOutput } from '@kitman/agent-runtime/environment/engine-suite.test-support'
import { listening, portOf } from '@kitman/agent-runtime/half-close.test-support'
import { parseSecretRefusals, secretRefusalLog, writeSecretRegistry } from '@kitman/agent-runtime/secret-proxy'
import { digestSha256 } from '@kitman/core/crypto'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Schedule from 'effect/Schedule'
import * as Schema from 'effect/Schema'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import { createSocket } from 'node:dgram'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- a server of the test's own, outside any Effect
import { createServer as createHttpServer } from 'node:http'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the upstream is a real TLS server
import { createServer as createHttpsServer } from 'node:https'
import { deciderAnswer } from './egress-decider.test-support'
import { engineService } from './engine-service.test-support'
import { mediatedMachines } from './mediated-machines.test-support'
import { inOwnNetwork, ownNetworkObstacle, ownNetworkScript } from './own-network.test-support'
import { freePort } from './user-unit'
import { runnerService } from './runner-service.test-support'
import { secretProxyDecider } from './secret-proxy-decider.test-support'
import {
  EgressUnderTest,
  EngineFilesUnderTest,
  Machines,
  connect,
  dockerObstacle,
  images,
  kitmanImage,
  noParent,
  placeholderAddress,
  realEngineTests,
  reference,
  startedMachine,
  unusedBinding
} from './environments.test-support'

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

/** A UDP port of this machine, and what arrives there. */
const udpListener = Effect.gen(function* () {
  const received: string[] = []
  const socket = createSocket('udp4', message => received.push(message.toString('utf8')))

  yield* Effect.acquireRelease(
    Effect.callback<void>(resume => {
      socket.bind(0, '127.0.0.1', () => resume(Effect.void))
    }),
    () => Effect.sync(() => socket.close())
  )

  return { port: socket.address().port, received }
})

/** A VM of Kitman's own image behind an Egress of its own, and a server that has both `listed.test` and `other.test`. */
const environmentBehindEgress = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const machines = yield* Machines

  const upstream = yield* listening(createHttpServer((_, response) => void response.end('reached')))
  const port = yield* portOf(upstream)
  const lookups: string[] = []
  const refusals: Refusal[] = []
  const egressFiles = egressFilesIn(yield* fs.makeTempDirectoryScoped({ prefix: 'kegr-' }))

  const egress = yield* startEgress({
    files: egressFiles,
    authorities: `${egressFiles.directory}/authorities`,
    port: yield* freePort('egress-under-test'),
    lookup: host =>
      Effect.sync(() => {
        lookups.push(host)

        return ['127.0.0.1']
      }),
    // The server listens on this machine's loopback, which Egress otherwise never reaches.
    addressGuard: { allowedDomains: ['127.0.0.1'] },
    report: refusal => Effect.sync(() => void refusals.push(refusal))
  })

  const machine = yield* machines.create(yield* kitmanImage, {
    allowedHosts: closedNetwork.allowedHosts,
    diskVolumes: ['/var/lib/docker']
  })

  const { mediationMachineId } = yield* machines.start(machine, {
    address: `127.0.0.1:${egress.port}`,
    token: egress.token,
    mediated: true
  })

  const vm = yield* Schema.decodeUnknownEffect(VmId)(mediationMachineId)
  yield* egressControl(egressFiles.socket).setPolicy(vm, {
    allowed: [`listed.test:${port}`],
    blocked: [],
    work: { kind: 'other' }
  })
  yield* machines.shell(machine, 'kitman-environment-ready')

  return { vm, port, lookups, refusals, shell: (script: string) => machines.shell(machine, script) }
})

/**
 * A started Environment tied to no Work Unit, which may reach `listed.test` on `port` of this machine, and its shell.
 * Its image looks up no names itself.
 */
const environmentReaching = Effect.fnUntraced(function* (port: number) {
  const { runnerId } = yield* EgressUnderTest
  const engine = yield* Engine

  const { id } = yield* Effect.acquireRelease(
    engine.create({
      runnerId,
      work: { kind: 'other' },
      image: images.alpine,
      cpus: 1,
      memory: GiB.make(1),
      network: { allowed: [`listed.test:${port}`], blocked: [] }
    }),
    environment => Effect.orDie(engine.remove(environment.id))
  )

  yield* engine.start(id)

  const shell = (script: string) =>
    Effect.flatMap(engine.run(id, { command: ['sh', '-c', script] }), command => readCommandOutput(command)).pipe(
      Effect.map(({ output }) => output)
    )

  yield* shell(`echo '${placeholderAddress} listed.test other.test' >>/etc/hosts`)

  return { id, engine, shell }
})

/** A server of this machine that answers `reached`, and how many connections it got. */
const countingServer = Effect.gen(function* () {
  let connections = 0
  const server = createHttpServer((_, response) => void response.end('reached'))
  server.on('connection', () => (connections += 1))

  return { port: yield* portOf(yield* listening(server)), connections: () => connections }
})

/** Gives 200 MB over about 20 seconds, and says how much it has given and what all of it hashes to. */
const slowDownload = Effect.gen(function* () {
  const parts = 200
  const block = SecureRandom.randomBytesUnsafe(1_000_000)
  const part = (nth: number) => Buffer.from(block).fill(`part ${nth}.`, 0, 16)
  const sha256 = digestSha256(Buffer.concat(Array.from({ length: parts }, (_, nth) => part(nth))), 'hex')
  let given = 0

  const server = createHttpServer((_, response) => {
    response.writeHead(200, { 'content-length': String(parts * block.length) })

    const next = () => {
      if (given === parts) return void response.end()
      given += 1
      // oxlint-disable-next-line effecttsgo/global-timers -- a server of the test's own, outside any Effect
      response.write(part(given - 1), () => setTimeout(next, 100))
    }

    next()
  })

  return { port: yield* portOf(yield* listening(server)), given: () => given / parts, sha256 }
})

/** Makes the image `local`, which holds curl and what it needs, from files the Environment has. */
const containerWithCurl = `tar -chC / $(ldd /usr/bin/curl | grep -o '/[^ ]*') usr/bin/curl 2>/dev/null | docker import - local >/dev/null`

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
  yield* runCommand('docker', ['pull', '--quiet', images.alpine])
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
  it.effect(
    "reaches a listed name through Egress from Kitman's own image and its containers, and no other",
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const { vm, port, lookups, refusals, shell } = yield* environmentBehindEgress
        const curl = (host: string) => `curl -sS --fail -m 20 http://${host}:${port}/`
        const inContainer = (host: string) => `docker run --rm local /usr/${curl(host).replace('curl', 'bin/curl')}`
        const failed = (command: string) => `${command} 2>/dev/null || echo refused`

        expect(yield* shell('getent ahosts any.test | sort -u -k1,1')).toMatch(/^198\.18\.0\.2 +STREAM any\.test\n$/u)
        expect(yield* shell(curl('listed.test'))).toBe('reached')
        expect(yield* shell(failed(curl('other.test')))).toBe('refused\n')
        // Names one host and dials another's address.
        expect(yield* shell(`${curl('listed.test')} --connect-to ::192.0.2.1:`)).toBe('reached')

        yield* shell(containerWithCurl)
        expect(yield* shell(inContainer('listed.test'))).toBe('reached')
        expect(yield* shell(failed(inContainer('other.test')))).toBe('refused\n')

        const refused = { vm, host: 'other.test', port, reason: 'not_allowed' }
        expect(refusals).toEqual([refused, refused])
        expect(new Set(lookups)).toEqual(new Set(['listed.test']))
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )

  it.effect(
    "finishes a 200 MB download through Egress while the Runner's service restarts",
    () =>
      Effect.gen(function* () {
        const { files: egress, runnerId } = yield* EgressUnderTest
        const runner = yield* runnerService(runnerId, { engine: yield* EngineFilesUnderTest, egress })
        const download = yield* slowDownload
        const { shell } = yield* environmentReaching(download.port)

        const downloading = yield* Effect.forkChild(
          shell(`wget -qO- http://listed.test:${download.port}/ | tee /tmp/download | sha256sum; wc -c </tmp/download`)
        )

        yield* Effect.sync(download.given).pipe(
          Effect.repeat({ until: given => given > 0.05, schedule: Schedule.spaced('100 millis') }),
          Effect.timeout('30 seconds')
        )
        const before = yield* runner.pid
        const reports = yield* Effect.forkChild(runner.reported, { startImmediately: true })
        yield* runner.restart

        expect(yield* runner.pid).not.toBe(before)
        expect(download.given()).toBeLessThan(1)
        expect(yield* Fiber.join(downloading)).toBe(`${download.sha256}  -\n200000000\n`)
        // The Runner that started meanwhile tried a VM on the same Engine and Egress.
        expect(yield* Fiber.join(reports)).toEqual(['herdr_core_missing'])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 400_000 }
  )

  it.effect(
    'refuses every connection while Egress is stopped, and allows the next once it runs again',
    () =>
      Effect.gen(function* () {
        const egress = yield* EgressUnderTest
        const { port, connections } = yield* countingServer
        const { id, engine, shell } = yield* environmentReaching(port)
        const asks = (address: string) => shell(`wget -T 20 -qO- http://${address}/ 2>/dev/null || echo refused`)

        expect(yield* asks(`listed.test:${port}`)).toBe('reached')
        expect(yield* asks(`other.test:${port}`)).toBe('refused\n')

        yield* egress.stop
        const reached = connections()

        for (const address of [`listed.test:${port}`, `other.test:${port}`, '192.0.2.1:443', '1.1.1.1:80'])
          expect([address, yield* asks(address)]).toEqual([address, 'refused\n'])

        expect(connections()).toBe(reached)

        yield* egress.start
        expect(yield* asks(`listed.test:${port}`)).toBe('reached')

        // A resumed VM shows Egress another id.
        yield* engine.pause(id)
        yield* engine.resume(id)
        expect(yield* asks(`listed.test:${port}`)).toBe('reached')
        expect(yield* asks(`other.test:${port}`)).toBe('refused\n')
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 300_000 }
  )

  it.effect(
    'refuses UDP and a direct connection to an address from an Environment',
    () =>
      Effect.gen(function* () {
        const machines = yield* Machines
        const { port, connections } = yield* countingServer
        const { port: udpPort, received } = yield* udpListener
        const { id, shell } = yield* environmentReaching(port)
        // The VM's gateway is this machine's loopback.
        const gateway = (yield* shell("ip route | awk '/^default/ { print $3 }'")).trim()

        yield* shell(
          `for to in "192.0.2.1 123" "1.1.1.1 443" "${gateway} ${udpPort}"; do echo hello | nc -u -w 1 $to || :; done`
        )

        const denied = { transport: 'udp', action: 'deny' }

        expect(yield* machines.decisions(id)).toEqual(
          expect.arrayContaining([
            { ...denied, destination: '192.0.2.1:123' },
            { ...denied, destination: '1.1.1.1:443' },
            { ...denied, destination: `${gateway}:${udpPort}` }
          ])
        )
        expect(received).toEqual([])
        // The Engine answers lookups itself, whichever server they are sent to.
        expect(yield* shell('nslookup -type=a example.com 1.1.1.1 2>&1 | grep -o NXDOMAIN')).toBe('NXDOMAIN\n')

        for (const address of [`${gateway}:${port}`, `127.0.0.1:${port}`, '1.1.1.1:80'])
          expect([address, yield* shell(`wget -T 20 -qO- http://${address}/ 2>/dev/null || echo refused`)]).toEqual([
            address,
            'refused\n'
          ])

        // One that names no host at all.
        expect(yield* shell(`echo hello | nc -w 5 ${gateway} ${port}`)).toBe('')
        expect(connections()).toBe(0)
        expect(yield* shell(`wget -qO- http://listed.test:${port}/`)).toBe('reached')
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 300_000 }
  )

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
