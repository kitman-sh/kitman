import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { once } from 'node:events'
import { connect, createServer, isIP, type AddressInfo, type Server } from 'node:net'
import { egressAllowed, egressPermitted, egressProxyArguments, startEgressProxy, type Egress } from './egress-proxy'

describe('egressAllowed', () => {
  const hosts = ['registry.npmjs.org', 'kitman.example.com:8443', '*.githubusercontent.com']

  it('takes a listed host on any port, a host:port only on its port, and a wildcard on subdomains', () => {
    expect(egressAllowed(hosts, 'registry.npmjs.org', 443)).toBe(true)
    expect(egressAllowed(hosts, 'REGISTRY.npmjs.org', 80)).toBe(true)
    expect(egressAllowed(hosts, 'kitman.example.com', 8443)).toBe(true)
    expect(egressAllowed(hosts, 'kitman.example.com', 443)).toBe(false)
    expect(egressAllowed(hosts, 'raw.githubusercontent.com', 443)).toBe(true)
    expect(egressAllowed(hosts, 'githubusercontent.com', 443)).toBe(false)
    expect(egressAllowed(hosts, 'evil.example', 443)).toBe(false)
  })
})

describe('egressPermitted', () => {
  it('lets an open network reach anything but a blocked host, however it is spelled', () => {
    const egress = {
      hosts: 'open',
      blocked: ['evil.example', '*.wide.example', 'ported.example:22', '10.0.0.4']
    } as const

    for (const [host, port] of [
      ['fine.example', 443],
      ['wide.example', 443],
      ['ported.example', 443],
      ['10.0.0.5', 80],
      ['2001:db8::1', 443]
    ] as const)
      expect([host, egressPermitted(egress, host, port)]).toEqual([host, true])

    for (const [host, port] of [
      ['evil.example', 443],
      ['EVIL.example.', 80],
      ['evil%2eexample', 443],
      ['a.b.wide.example', 443],
      ['ported.example', 22],
      ['10.4', 80],
      ['0x0a.0.0.4', 80],
      ['::ffff:10.0.0.4', 80],
      ['not a host', 443]
    ] as const)
      expect([host, egressPermitted(egress, host, port)]).toEqual([host, false])
  })

  it('refuses a blocked name under an allowed wildcard', () => {
    const egress = { hosts: ['*.example.com'], blocked: ['evil.example.com'] }

    expect(egressPermitted(egress, 'fine.example.com', 443)).toBe(true)
    expect(egressPermitted(egress, 'evil.example.com', 443)).toBe(false)
    expect(egressPermitted(egress, 'example.org', 443)).toBe(false)
  })
})

describe('egressProxyArguments', () => {
  it('names the allowlist and a block list where there is one, or * for an open network and the machine it runs on', () => {
    expect(egressProxyArguments({ hosts: ['a.example', 'b.example'], blocked: [] })).toEqual(['a.example,b.example'])
    expect(egressProxyArguments({ hosts: ['a.example'], blocked: ['c.example'] })).toEqual(['a.example', 'c.example'])
    expect(
      egressProxyArguments({
        hosts: 'open',
        blocked: ['c.example', 'd.example'],
        runner: { addresses: ['192.168.1.20', '172.17.0.1/16'], except: ['kitman.example:443'] }
      })
    ).toEqual(['*', 'c.example,d.example', '192.168.1.20,172.17.0.1/16', 'kitman.example:443'])
  })
})

describe('the egress proxy', () => {
  let upstream: Server
  let echo: Server
  let proxy: Server

  // SAFETY: a TCP server listening on a port reports an AddressInfo, never a pipe name.
  const port = (server: Server) => (server.address() as AddressInfo).port

  beforeAll(() => {
    upstream = createServer(socket => socket.end('upstream-ok')).listen(0, '127.0.0.1')
    echo = createServer(socket =>
      socket.once('data', request => socket.end(request.toString().split('\r\n\r\n')[0] ?? ''))
    ).listen(0, '127.0.0.1')

    return Promise.all([once(upstream, 'listening'), once(echo, 'listening')])
      .then(() =>
        startEgressProxy({
          hosts: [`127.0.0.1:${port(upstream)}`, `localhost:${port(echo)}`],
          port: 0,
          hostname: '127.0.0.1'
        })
      )
      .then(server => void (proxy = server))
  })

  afterAll(() => {
    proxy.close()
    upstream.close()
    echo.close()
  })

  /** Everything the proxy answers to one request. */
  const send = (request: string) =>
    Effect.callback<string>(resume => {
      const socket = connect(port(proxy), '127.0.0.1', () => socket.write(request))

      let received = ''
      socket.on('data', chunk => (received += chunk.toString()))
      socket.on('close', () => resume(Effect.succeed(received)))
    })

  const tunnel = (target: string) => send(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`)

  const get = (url: string) =>
    send(`GET ${url} HTTP/1.1\r\nHost: ${new URL(url).host}\r\nProxy-Connection: keep-alive\r\n\r\n`)

  it.live('forwards plain HTTP to an allowlisted host by its path, and refuses any other', () =>
    Effect.gen(function* () {
      expect((yield* get(`http://localhost:${port(echo)}/api/v1/runs?limit=1`)).split('\r\n')).toEqual([
        'GET /api/v1/runs?limit=1 HTTP/1.1',
        `Host: localhost:${port(echo)}`,
        'Connection: close'
      ])
      expect(yield* get(`http://127.0.0.2:${port(echo)}/`)).toMatch(/^HTTP\/1\.1 403 /)
      expect(yield* get(`ftp://localhost:${port(echo)}/`)).toMatch(/^HTTP\/1\.1 405 /)
    })
  )

  it.live('forwards what a client sends while the proxy is still connecting to the host', () =>
    Effect.gen(function* () {
      // Answers with the body it got once it holds as many bytes as the request's Content-Length.
      const counting = yield* Effect.acquireRelease(
        Effect.promise(() => {
          const server = createServer(socket => {
            let received: Buffer = Buffer.alloc(0)

            socket.on('data', (chunk: Buffer) => {
              received = Buffer.concat([received, chunk])
              const end = received.indexOf('\r\n\r\n')
              const length = Number(/content-length: (\d+)/i.exec(received.toString())?.[1] ?? 'NaN')

              if (end !== -1 && received.length - end - 4 >= length) socket.end(received.subarray(end + 4))
            })
          }).listen(0, '127.0.0.1')

          return once(server, 'listening').then(() => server)
        }),
        server => Effect.sync(() => server.close())
      )

      const fork = Effect.runForkWith(yield* Effect.context<never>())

      const relay = yield* Effect.acquireRelease(
        Effect.promise(() =>
          startEgressProxy({
            hosts: [`localhost:${port(counting)}`],
            port: 0,
            hostname: '127.0.0.1',
            // A lookup as slow as a real mirror's, so the next bytes come before the proxy has connected.
            lookup: (_host, options, callback) =>
              void fork(
                Effect.sleep('50 millis').pipe(
                  Effect.andThen(
                    Effect.sync(() =>
                      options.all === true
                        ? callback(null, [{ address: '127.0.0.1', family: 4 }])
                        : callback(null, '127.0.0.1', 4)
                    )
                  )
                )
              )
          })
        ),
        server => Effect.sync(() => server.close())
      )

      const body = 'hello'

      const received = yield* Effect.callback<string>(resume => {
        const socket = connect(port(relay), '127.0.0.1', () => {
          // The body follows the head while the proxy connects, as a pipelining client's next request does.
          socket.write(
            `POST http://localhost:${port(counting)}/ HTTP/1.1\r\nHost: localhost\r\nContent-Length: ${body.length}\r\n\r\n`
          )
          fork(Effect.sleep('10 millis').pipe(Effect.andThen(Effect.sync(() => socket.write(body)))))
        })

        let answer = ''
        socket.on('data', chunk => (answer += chunk.toString()))
        socket.on('close', () => resume(Effect.succeed(answer)))
      }).pipe(Effect.timeoutOrElse({ duration: '2 seconds', orElse: () => Effect.succeed('no answer') }))

      expect(received).toBe(body)
    }).pipe(Effect.scoped)
  )

  it.live('sends a pipelining client one rewritten request per upstream connection', () =>
    Effect.gen(function* () {
      // Every request head each connection got, answered in order with its path as the body.
      const connections: string[][] = []

      const keepAlive = yield* Effect.acquireRelease(
        Effect.promise(() => {
          const server = createServer(socket => {
            const heads: string[] = []
            connections.push(heads)
            let received = ''

            socket.on('data', (chunk: Buffer) => {
              received += chunk.toString()

              for (let end = received.indexOf('\r\n\r\n'); end !== -1; end = received.indexOf('\r\n\r\n')) {
                const head = received.slice(0, end)
                received = received.slice(end + 4)
                heads.push(head)

                if (socket.writableEnded) continue

                const path = head.split(' ')[1] ?? ''
                socket.write(`HTTP/1.1 200 OK\r\nContent-Length: ${path.length}\r\n\r\n${path}`)

                if (/^connection: close$/im.test(head)) socket.end()
              }
            })
          }).listen(0, '127.0.0.1')

          return once(server, 'listening').then(() => server)
        }),
        server => Effect.sync(() => server.close())
      )

      const relay = yield* Effect.acquireRelease(
        Effect.promise(() =>
          startEgressProxy({ hosts: [`localhost:${port(keepAlive)}`], port: 0, hostname: '127.0.0.1' })
        ),
        server => Effect.sync(() => server.close())
      )

      const request = (path: string) =>
        `GET http://localhost:${port(keepAlive)}${path} HTTP/1.1\r\nHost: localhost:${port(keepAlive)}\r\n\r\n`

      const answer = yield* Effect.callback<string>(resume => {
        const socket = connect(port(relay), '127.0.0.1', () => socket.write(request('/first') + request('/second')))

        let received = ''
        socket.on('data', chunk => (received += chunk.toString()))
        socket.on('close', () => resume(Effect.succeed(received)))
      }).pipe(Effect.timeoutOrElse({ duration: '2 seconds', orElse: () => Effect.succeed('no answer') }))

      expect(answer).toMatch(/^HTTP\/1\.1 200 OK\r\nContent-Length: 6\r\n\r\n\/first(HTTP\/|$)/)

      for (const heads of connections) {
        expect(heads).toHaveLength(1)
        expect(heads[0]).toMatch(/^GET \/(first|second) HTTP\/1\.1\r\n/)
        expect(heads[0]).toMatch(/^Connection: close$/im)
      }
    }).pipe(Effect.scoped)
  )

  it.live('forwards a request body framed by Content-Length or chunks, and nothing the client pipelines after it', () =>
    Effect.gen(function* () {
      const fork = Effect.runForkWith(yield* Effect.context<never>())

      // Answers with everything it got within 200ms.
      const recording = yield* Effect.acquireRelease(
        Effect.promise(() => {
          const server = createServer(socket => {
            let received = ''
            socket.on('data', (chunk: Buffer) => (received += chunk.toString()))
            fork(
              Effect.sleep('200 millis').pipe(
                Effect.andThen(Effect.sync(() => socket.end(`HTTP/1.1 200 OK\r\n\r\n${received}`)))
              )
            )
          }).listen(0, '127.0.0.1')

          return once(server, 'listening').then(() => server)
        }),
        server => Effect.sync(() => server.close())
      )

      const relay = yield* Effect.acquireRelease(
        Effect.promise(() =>
          startEgressProxy({ hosts: [`localhost:${port(recording)}`], port: 0, hostname: '127.0.0.1' })
        ),
        server => Effect.sync(() => server.close())
      )

      const target = `http://localhost:${port(recording)}`
      const next = `GET ${target}/next HTTP/1.1\r\nHost: localhost\r\n\r\n`

      const forwarded = (request: string) =>
        Effect.callback<string>(resume => {
          const socket = connect(port(relay), '127.0.0.1', () => socket.write(request + next))

          let answer = ''
          socket.on('data', chunk => (answer += chunk.toString()))
          socket.on('close', () => resume(Effect.succeed(answer)))
        }).pipe(Effect.timeoutOrElse({ duration: '2 seconds', orElse: () => Effect.succeed('no answer') }))

      // The recorder's answer, then the request head it got, then the body it got.
      const bodyOf = (answer: string) => answer.split('\r\n\r\n').slice(2).join('\r\n\r\n')

      expect(
        bodyOf(
          yield* forwarded(
            `POST ${target}/counted HTTP/1.1\r\nHost: localhost\r\nContent-Length: 11\r\n\r\nhello world`
          )
        )
      ).toBe('hello world')

      const chunked = '5;ext=1\r\nhello\r\n6\r\n world\r\n0\r\nX-Trailer: 1\r\n\r\n'
      expect(
        bodyOf(
          yield* forwarded(
            `POST ${target}/chunked HTTP/1.1\r\nHost: localhost\r\nTransfer-Encoding: chunked\r\n\r\n${chunked}`
          )
        )
      ).toBe(chunked)

      expect(
        yield* forwarded(
          `POST ${target}/both HTTP/1.1\r\nHost: localhost\r\nTransfer-Encoding: gzip\r\nContent-Length: 1\r\n\r\nx`
        )
      ).toMatch(/^HTTP\/1\.1 400 /)
    }).pipe(Effect.scoped)
  )

  it.live('reads a request body no faster than the host takes it', () =>
    Effect.gen(function* () {
      // Takes the connection and reads nothing.
      const stalled = yield* Effect.acquireRelease(
        Effect.promise(() => {
          const server = createServer(socket => socket.pause()).listen(0, '127.0.0.1')

          return once(server, 'listening').then(() => server)
        }),
        server => Effect.sync(() => server.close())
      )

      const relay = yield* Effect.acquireRelease(
        Effect.promise(() =>
          startEgressProxy({ hosts: [`localhost:${port(stalled)}`], port: 0, hostname: '127.0.0.1' })
        ),
        server => Effect.sync(() => server.close())
      )

      // Far more than the sockets between client, proxy and host buffer.
      const body = Buffer.alloc(64 * 1024 * 1024)

      const client = yield* Effect.acquireRelease(
        Effect.callback<ReturnType<typeof connect>>(resume => {
          const socket = connect(port(relay), '127.0.0.1', () => {
            socket.write(
              `POST http://localhost:${port(stalled)}/ HTTP/1.1\r\nHost: localhost\r\nContent-Length: ${body.length}\r\n\r\n`
            )
            socket.write(body)
            resume(Effect.succeed(socket))
          })
        }),
        socket => Effect.sync(() => socket.destroy())
      )

      yield* Effect.sleep('500 millis')

      expect(client.writableLength).toBeGreaterThan(0)
    }).pipe(Effect.scoped)
  )

  /** The status `target` gets from a proxy with `egress`, where every name resolves to `resolved`. */
  const statusOf = (egress: Egress, target: string, resolved: readonly string[] = []) =>
    Effect.gen(function* () {
      const guarded = yield* Effect.acquireRelease(
        Effect.promise(() =>
          startEgressProxy({
            ...egress,
            port: 0,
            hostname: '127.0.0.1',
            lookup: (_host, options, callback) => {
              const found = resolved.map(address => ({ address, family: isIP(address) }))

              return options.all === true
                ? callback(null, found)
                : callback(null, found[0]?.address ?? '', found[0]?.family)
            }
          })
        ),
        server => Effect.sync(() => server.close())
      )

      const answer = yield* Effect.callback<string>(resume => {
        const socket = connect(port(guarded), '127.0.0.1', () =>
          socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`)
        )

        let received = ''
        socket.on('data', chunk => (received += chunk.toString()))
        socket.on('close', () => resume(Effect.succeed(received)))
      })

      return Number(answer.split(' ')[1])
    }).pipe(Effect.scoped)

  it.live("keeps an open network off the Runner's machine, by address and by name", () =>
    Effect.gen(function* () {
      const at = port(upstream)
      const open = { hosts: 'open', runner: { addresses: ['192.0.2.7', '198.51.100.1/24'], except: [] } } as const

      for (const host of [
        '127.0.0.1',
        '[::1]',
        '[::ffff:127.0.0.1]',
        '0.0.0.0',
        '169.254.169.254',
        '100.100.100.200',
        '192.0.2.7',
        '[::ffff:192.0.2.7]',
        '198.51.100.99'
      ])
        expect([host, yield* statusOf(open, `${host}:${at}`)]).toEqual([host, 403])

      for (const address of ['127.0.0.1', '::ffff:127.0.0.1', '169.254.169.254', '192.0.2.7'])
        expect([address, yield* statusOf(open, `name.example:${at}`, [address])]).toEqual([address, 502])
    })
  )

  it.live('lets an open network reach the hosts it may on that machine, on their port alone', () =>
    Effect.gen(function* () {
      const at = port(upstream)

      const open = {
        hosts: 'open',
        runner: { addresses: [], except: [`kitman.example:${at}`] }
      } as const

      expect(yield* statusOf(open, `kitman.example:${at}`, ['127.0.0.1'])).toBe(200)
      expect(yield* statusOf(open, `kitman.example:${port(echo)}`, ['127.0.0.1'])).toBe(502)
      expect(yield* statusOf(open, `other.example:${at}`, ['127.0.0.1'])).toBe(502)
      expect(yield* statusOf({ ...open, blocked: ['kitman.example'] }, `kitman.example:${at}`, ['127.0.0.1'])).toBe(403)
    })
  )

  it.live("sends no allowlisted name to a cloud's metadata address", () =>
    Effect.gen(function* () {
      const at = port(upstream)

      expect(yield* statusOf({ hosts: ['*.example'] }, `name.example:${at}`, ['169.254.169.254'])).toBe(502)
      expect(yield* statusOf({ hosts: ['*.example'] }, `name.example:${at}`, ['169.254.169.254', '127.0.0.1'])).toBe(
        200
      )
    })
  )

  it.live('tunnels to an allowlisted host and refuses any other', () =>
    Effect.gen(function* () {
      const allowed = yield* tunnel(`127.0.0.1:${port(upstream)}`)

      expect(allowed).toMatch(/^HTTP\/1\.1 200 /)
      expect(allowed).toContain('upstream-ok')
      expect(yield* tunnel('127.0.0.2:9')).toMatch(/^HTTP\/1\.1 403 /)
    })
  )
})
