import * as Effect from 'effect/Effect'
import { isIP, type Socket } from 'node:net'
import { connect as connectTls } from 'node:tls'

/**
 * The status a proxy reached by `open` answers to `CONNECT host:port`, or, once it tunnels, the status of a GET with
 * `headers` sent through it over TLS that trusts `ca`. `plaintext` sends the GET into the tunnel without TLS.
 */
export const proxiedStatus = (input: {
  readonly open: () => Socket
  readonly host: string
  readonly port: number
  readonly ca: string
  readonly headers?: Readonly<Record<string, string>>
  readonly plaintext?: boolean
}) =>
  Effect.callback<number>(resume => {
    const proxy = input.open()
    const authority = `${input.host}:${input.port}`

    const request = [
      `GET / HTTP/1.1`,
      `Host: ${authority}`,
      ...Object.entries(input.headers ?? {}).map(([name, value]) => `${name}: ${value}`),
      'Connection: close',
      '',
      ''
    ].join('\r\n')

    const statusOf = (response: string) => Number(/^HTTP\/1\.1 (\d{3})/.exec(response)?.[1] ?? 0)

    const read = (socket: Socket) => {
      let response = ''

      socket.on('data', (chunk: Buffer) => (response += chunk.toString()))
      socket.on('close', () => resume(Effect.succeed(statusOf(response))))
      socket.on('error', () => resume(Effect.succeed(statusOf(response))))
    }

    proxy.once('error', () => resume(Effect.succeed(0)))
    proxy.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`)
    proxy.once('data', (head: Buffer) => {
      const status = statusOf(head.toString())

      if (status !== 200) return (proxy.destroy(), resume(Effect.succeed(status)))

      if (input.plaintext === true) {
        read(proxy)

        return proxy.write(request)
      }

      const secure = connectTls({
        socket: proxy,
        host: input.host,
        ca: input.ca,
        ...(isIP(input.host) === 0 ? { servername: input.host } : undefined)
      })

      read(secure)
      secure.once('secureConnect', () => secure.write(request))
    })
  })
