// Runs alone inside the egress proxy container, so it imports nothing outside Node.
import { once } from 'node:events'
import { connect, createServer, type LookupFunction, type Server, type Socket } from 'node:net'

/** Whether the allowlist takes `host:port`: an entry `host` takes any port, `host:port` one, `*.domain` subdomains. */
export const egressAllowed = (hosts: readonly string[], host: string, port: number) => {
  const target = host.toLowerCase()

  return hosts.some(entry => {
    const [name = '', entryPort] = entry.toLowerCase().split(':')

    if (entryPort !== undefined && Number(entryPort) !== port) return false

    return name.startsWith('*.') ? target.endsWith(name.slice(1)) : target === name
  })
}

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
type BodyFraming = (chunk: Buffer) => { readonly used: number; readonly done: boolean } | 'malformed'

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

const requestBody = (headers: readonly string[]): BodyFraming | 'malformed' => {
  const value = (name: string) =>
    headers.flatMap(line => (line.toLowerCase().startsWith(`${name}:`) ? [line.slice(name.length + 1).trim()] : []))

  const transferEncoding = value('transfer-encoding').join(',').toLowerCase()

  if (transferEncoding !== '') return /(^|,)\s*chunked\s*$/.test(transferEncoding) ? chunkedBody() : 'malformed'

  const lengths = [...new Set(value('content-length'))]

  if (lengths.length === 0) return countedBody(0)

  const [length = ''] = lengths

  return lengths.length === 1 && /^\d+$/.test(length) ? countedBody(Number(length)) : 'malformed'
}

const handle = (hosts: readonly string[], lookup: LookupFunction | undefined) => (client: Socket) => {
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

    if (!egressAllowed(hosts, destination.host, destination.port)) return answer(client, '403 Forbidden')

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

/** An HTTP proxy that tunnels CONNECT and forwards plain HTTP only to the allowlist. */
export const startEgressProxy = (input: {
  readonly hosts: readonly string[]
  readonly port: number
  readonly hostname: string
  /** How it resolves a host, if not as the system does. */
  readonly lookup?: LookupFunction
}): Promise<Server> => {
  const server = createServer(handle(input.hosts, input.lookup)).listen(input.port, input.hostname)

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

const main = (argv: readonly string[]) => {
  const [mode = '', socket = ''] = argv

  if (mode === '--probe') return probeSocket(socket).then(opened => process.exit(opened ? 0 : 1))

  if (mode === '--relay') return startEgressRelay({ socket, port: 3128, hostname: '0.0.0.0' })

  return startEgressProxy({
    hosts: mode.split(',').filter(host => host.length > 0),
    port: 3128,
    hostname: '0.0.0.0'
  })
}

// `bun egress-proxy.ts <comma-separated allowlist>`, `bun egress-proxy.ts --relay <socket>` or `--probe <socket>`
if (import.meta.main) void main(Bun.argv.slice(2))
