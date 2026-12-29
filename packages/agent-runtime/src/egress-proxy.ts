// Runs alone inside the egress proxy container, so it imports nothing outside Node.
import { lookup as resolve } from 'node:dns'
import { once } from 'node:events'
import { BlockList, connect, createServer, isIP, isIPv6, type LookupFunction, type Server, type Socket } from 'node:net'
import { networkInterfaces } from 'node:os'

/** Whether the allowlist takes `host:port`: an entry `host` takes any port, `host:port` one, `*.domain` subdomains. */
export const egressAllowed = (hosts: readonly string[], host: string, port: number) => {
  const target = host.toLowerCase()

  return hosts.some(entry => {
    const [name = '', entryPort] = entry.toLowerCase().split(':')

    if (entryPort !== undefined && Number(entryPort) !== port) return false

    return name.startsWith('*.') ? target.endsWith(name.slice(1)) : target === name
  })
}

const mappedAddress = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/

/** `host` in the one spelling a block is compared with, however a client spells it; undefined where it has none. */
export const canonicalHost = (host: string) => {
  const url = `http://${isIPv6(host) ? `[${host}]` : host}/`

  if (!URL.canParse(url)) return undefined
  const { hostname } = new URL(url)
  const bare = hostname.replace(/^\[|\]$/g, '')
  const [, high, low] = mappedAddress.exec(bare) ?? []

  return high === undefined || low === undefined
    ? bare.replace(/\.+$/, '')
    : [high, low]
        .map(part => Number.parseInt(part, 16))
        .flatMap(part => [part >> 8, part & 0xff])
        .join('.')
}

/** Whether a block list takes `host:port`, by the rule of `egressAllowed`. A host that cannot be read is blocked. */
export const egressBlocked = (blocked: readonly string[], host: string, port: number) => {
  if (blocked.length === 0) return false
  const target = canonicalHost(host)

  return target === undefined || egressAllowed(blocked, target, port)
}

/** The machine a sandbox runs on, which an open network does not open. */
export type RunnerMachine = {
  /** Its addresses and the networks of its containers, as addresses or CIDRs. */
  readonly addresses: readonly string[]
  /** The hosts that may be on it all the same, by the rule of `egressAllowed`. */
  readonly except: readonly string[]
}

/** What a sandbox may connect to: its allowlist, or anything where it is `open`, and never what is `blocked`. */
export type Egress =
  | { readonly hosts: readonly string[]; readonly blocked?: readonly string[] }
  | { readonly hosts: 'open'; readonly blocked?: readonly string[]; readonly runner: RunnerMachine }

/** Where a machine's cloud answers it alone. No name leads there; an allowlist has to give the address itself. */
const cloudRanges = [
  '169.254.0.0/16',
  'fe80::/10',
  // Instance metadata outside the link-local range: AWS over IPv6, Alibaba Cloud and Oracle Cloud.
  'fd00:ec2::254/128',
  '100.100.100.200/32',
  '192.0.0.192/32'
]

const loopbackRanges = ['0.0.0.0/8', '127.0.0.0/8', '::/128', '::1/128']

/** The names Docker Desktop gives its host. */
const dockerDesktopNames = ['host.docker.internal', 'gateway.docker.internal']

const ownNetworks = () =>
  Object.values(networkInterfaces()).flatMap(addresses => (addresses ?? []).flatMap(({ cidr }) => cidr ?? []))

const contains = (ranges: readonly string[], given: string) => {
  // In one spelling, so an IPv4 address written as an IPv6 one is held to the IPv4 ranges.
  const address = canonicalHost(given.replace(/%.*$/, '')) ?? given
  const list = new BlockList()

  for (const range of ranges) {
    const [start = '', prefix] = range.split('/')
    const version = isIP(start)

    if (version !== 0)
      list.addSubnet(start, Number(prefix ?? (version === 4 ? 32 : 128)), version === 4 ? 'ipv4' : 'ipv6')
  }

  return list.check(address, isIPv6(address) ? 'ipv6' : 'ipv4')
}

/** Resolves as `lookup` does, but never to an address `refused` takes. */
const lookupOutside =
  (refused: (address: string) => boolean, lookup: LookupFunction): LookupFunction =>
  (hostname, options, callback) =>
    lookup(hostname, { ...options, all: true }, (error, found) => {
      if (error !== null) return callback(error, '')

      const left = Array.isArray(found) ? found.filter(({ address }) => !refused(address)) : []
      const [first] = left

      if (first === undefined) return callback(new Error(`${hostname} leads to the Runner's machine`), '')

      return options.all === true ? callback(null, left) : callback(null, first.address, first.family)
    })

export const egressPermitted = (egress: Pick<Egress, 'hosts' | 'blocked'>, host: string, port: number) =>
  !egressBlocked(egress.blocked ?? [], host, port) &&
  (egress.hosts === 'open' || egressAllowed(egress.hosts, host, port))

const openEgress = '*'

/** The arguments that start this script as a proxy holding a container to `egress`. */
export const egressProxyArguments = (egress: Egress) => [
  egress.hosts === 'open' ? openEgress : egress.hosts.join(','),
  ...(egress.hosts !== 'open'
    ? egress.blocked === undefined || egress.blocked.length === 0
      ? []
      : [egress.blocked.join(',')]
    : [(egress.blocked ?? []).join(','), egress.runner.addresses.join(','), egress.runner.except.join(',')])
]

const connectTarget = (authority: string) => {
  const separator = authority.lastIndexOf(':')
  const port = Number(authority.slice(separator + 1))

  return separator === -1 || !Number.isInteger(port)
    ? undefined
    : { host: authority.slice(0, separator).replace(/^\[|\]$/g, ''), port }
}

const httpTarget = (absolute: string) => {
  if (!URL.canParse(absolute)) return undefined
  const url = new URL(absolute)

  return url.protocol !== 'http:'
    ? undefined
    : {
        host: url.hostname.replace(/^\[|\]$/g, ''),
        port: url.port === '' ? 80 : Number(url.port),
        path: `${url.pathname}${url.search}`
      }
}

const answer = (socket: Socket, status: string) => socket.end(`HTTP/1.1 ${status}\r\nContent-Length: 0\r\n\r\n`)

/** Takes the next bytes a client sends: how many of them belong to the request body, and whether the body has ended. */
export type BodyFraming = (chunk: Buffer) => { readonly used: number; readonly done: boolean } | 'malformed'

const countedBody = (length: number): BodyFraming => {
  let remaining = length

  return chunk => {
    const used = Math.min(remaining, chunk.length)
    remaining -= used

    return { used, done: remaining === 0 }
  }
}

const chunkedBody = (): BodyFraming => {
  let state: 'size' | 'data' | 'trailer' | 'done' = 'size'
  let line = ''
  // The chunk's data and the CRLF after it.
  let remaining = 0

  return chunk => {
    let index = 0

    while (index < chunk.length && state !== 'done') {
      if (state === 'data') {
        const used = Math.min(remaining, chunk.length - index)
        index += used
        remaining -= used

        if (remaining === 0) state = 'size'

        continue
      }

      const byte = chunk[index++]

      if (byte !== 0x0a) {
        line += String.fromCharCode(byte ?? 0)

        if (line.length > 4_096) return 'malformed'

        continue
      }

      const content = line.trim()
      line = ''

      if (state === 'trailer') {
        if (content === '') state = 'done'
        continue
      }

      const hex = content.split(';')[0]?.trim() ?? ''

      if (!/^[0-9a-f]+$/i.test(hex)) return 'malformed'

      const size = Number.parseInt(hex, 16)

      if (size === 0) state = 'trailer'
      else {
        remaining = size + 2
        state = 'data'
      }
    }

    return { used: index, done: state === 'done' }
  }
}

/** How the body after a request head with `headers` ends; malformed where its length cannot be read. */
export const requestBody = (headers: readonly string[]): BodyFraming | 'malformed' => {
  const value = (name: string) =>
    headers.flatMap(line => (line.toLowerCase().startsWith(`${name}:`) ? [line.slice(name.length + 1).trim()] : []))

  const transferEncoding = value('transfer-encoding').join(',').toLowerCase()

  if (transferEncoding !== '') return /(^|,)\s*chunked\s*$/.test(transferEncoding) ? chunkedBody() : 'malformed'

  const lengths = [...new Set(value('content-length'))]

  if (lengths.length === 0) return countedBody(0)

  const [length = ''] = lengths

  return lengths.length === 1 && /^\d+$/.test(length) ? countedBody(Number(length)) : 'malformed'
}

/** How the proxy finds the addresses of a host it permits; undefined where the host is an address it may not reach. */
const reachable = (egress: Egress, lookup: LookupFunction | undefined, host: string, port: number) => {
  if (egress.hosts !== 'open')
    return { lookup: lookupOutside(address => contains(cloudRanges, address), lookup ?? resolve) }

  const { addresses, except } = egress.runner

  if (egressAllowed(except, canonicalHost(host) ?? host, port)) return { lookup }

  const ranges = [...cloudRanges, ...loopbackRanges, ...addresses, ...ownNetworks()]
  const refused = (address: string) => contains(ranges, address)

  // An address is never looked up.
  return isIP(host) !== 0 && refused(host) ? undefined : { lookup: lookupOutside(refused, lookup ?? resolve) }
}

const handle = (egress: Egress, given: LookupFunction | undefined) => (client: Socket) => {
  let head = Buffer.alloc(0)

  const onData = (chunk: Buffer) => {
    head = Buffer.concat([head, chunk])
    const end = head.indexOf('\r\n\r\n')

    if (end === -1) return head.length > 16_384 ? answer(client, '431 Request Header Fields Too Large') : undefined
    client.off('data', onData)
    // What a pipelining client sends next arrives while the proxy connects, and a flowing socket would drop it.
    client.pause()

    const [requestLine = '', ...headers] = head.subarray(0, end).toString().split('\r\n')
    const [method = '', target = '', version = 'HTTP/1.1'] = requestLine.split(' ')
    const destination = method === 'CONNECT' ? connectTarget(target) : httpTarget(target)

    if (destination === undefined) return answer(client, '405 Method Not Allowed')

    if (!egressPermitted(egress, destination.host, destination.port)) return answer(client, '403 Forbidden')

    const reached = reachable(egress, given, destination.host, destination.port)

    if (reached === undefined) return answer(client, '403 Forbidden')
    const { lookup } = reached
    const framing = 'path' in destination ? requestBody(headers) : undefined

    if (framing === 'malformed') return answer(client, '400 Bad Request')

    const request = 'path' in destination && framing !== undefined ? { path: destination.path, framing } : undefined

    const upstream = connect(
      { port: destination.port, host: destination.host, ...(lookup === undefined ? undefined : { lookup }) },
      () => {
        if (request === undefined) {
          client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
          upstream.write(head.subarray(end + 4))
          client.pipe(upstream)
          upstream.pipe(client)
          client.resume()

          return
        }

        // One request per connection, and the client's connection ends with its response: a reused one could
        // carry a request for another host to this one, and a pipelined one would mismatch the answers.
        const kept = headers.filter(line => !/^(proxy-)?connection:/i.test(line))
        upstream.write([[method, request.path, version].join(' '), ...kept, 'Connection: close', '', ''].join('\r\n'))

        let bodyDone = false

        const forward = (chunk: Buffer) => {
          if (bodyDone) return

          const framed = request.framing(chunk)

          if (framed === 'malformed') return client.destroy()

          bodyDone = framed.done

          if (upstream.write(chunk.subarray(0, framed.used))) return
          client.pause()
          upstream.once('drain', () => client.resume())
        }

        // Pipelined requests after the body are dropped; the client sends them again on a new connection.
        client.on('data', forward)
        upstream.pipe(client)
        client.resume()
        forward(head.subarray(end + 4))
      }
    )

    upstream.on('error', () => (client.writable ? answer(client, '502 Bad Gateway') : client.destroy()))
    client.on('error', () => upstream.destroy())
    client.on('close', () => upstream.destroy())
  }

  client.on('data', onData)
  client.on('error', () => client.destroy())
}

/** An HTTP proxy that tunnels CONNECT and forwards plain HTTP only where `Egress` lets it. */
export const startEgressProxy = (
  input: Egress & {
    readonly port: number
    readonly hostname: string
    /** How it resolves a host, if not as the system does. */
    readonly lookup?: LookupFunction
  }
): Promise<Server> => {
  const server = createServer(handle(input, input.lookup)).listen(input.port, input.hostname)

  return once(server, 'listening').then(() => server)
}

/** Passes every connection to the proxy listening on the Unix socket `socket`, which decides what leaves. */
export const startEgressRelay = (input: {
  readonly socket: string
  readonly port: number
  readonly hostname: string
}): Promise<Server> => {
  const server = createServer(client => {
    const upstream = connect(input.socket)
    let connected = false

    client.pipe(upstream)
    upstream.pipe(client)
    upstream.once('connect', () => {
      connected = true
    })
    upstream.on('error', () => {
      if (connected) client.destroy()
      else
        client.end(
          "HTTP/1.1 502 Bad Gateway\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nKitman's egress relay cannot reach the Runner's secret proxy.\n"
        )
    })
    client.on('error', () => upstream.destroy())
  }).listen(input.port, input.hostname)

  return once(server, 'listening').then(() => server)
}

/** Whether a connection to the Unix socket `socket` opens. */
export const probeSocket = (socket: string): Promise<boolean> => {
  const probe = connect(socket)

  return once(probe, 'connect').then(
    () => (probe.destroy(), true),
    () => false
  )
}

const listed = (hosts: string) => hosts.split(',').filter(host => host.length > 0)

const main = (argv: readonly string[]) => {
  const [mode = '', second = '', addresses = '', except = ''] = argv

  if (mode === '--probe') return probeSocket(second).then(opened => process.exit(opened ? 0 : 1))

  if (mode === '--relay') return startEgressRelay({ socket: second, port: 3128, hostname: '0.0.0.0' })

  const listening = { blocked: listed(second), port: 3128, hostname: '0.0.0.0' }

  if (mode !== openEgress) return startEgressProxy({ ...listening, hosts: listed(mode) })
  const runner = { addresses: listed(addresses), except: listed(except) }

  // Added as they are found, so a slow resolver does not keep the proxy from listening.
  for (const name of dockerDesktopNames)
    resolve(name, { all: true }, (error, found) => {
      if (error === null) runner.addresses.push(...found.map(({ address }) => address))
    })

  return startEgressProxy({ ...listening, hosts: 'open', runner })
}

// `bun egress-proxy.ts <comma-separated allowlist, or *> [<comma-separated block list> [<the Runner's addresses> <hosts that may be on it>]]`, `bun egress-proxy.ts --relay <socket>` or `--probe <socket>`
if (import.meta.main) void main(Bun.argv.slice(2))
