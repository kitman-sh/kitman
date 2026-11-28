// Runs alone inside a pipeline check's sandbox too, so it imports nothing outside Node.
import { once } from 'node:events'
import { connect, createServer, type Server, type Socket } from 'node:net'

/**
 * srt's proxy closes a connection once its client stops sending, and a Docker client attached to a job stops before
 * the job prints anything. So the encoder inside the sandbox never stops sending: it sends what its client sends as
 * frames, each a 4-byte big-endian length and that many bytes, and the client's end as a frame of length 0. The
 * decoder outside the sandbox turns that frame back into the end of what it sends on.
 */
const frameHeader = 4

const frame = (chunk: Buffer) => {
  const header = Buffer.alloc(frameHeader)

  header.writeUInt32BE(chunk.length)

  return Buffer.concat([header, chunk])
}

const endOfInput = Buffer.alloc(frameHeader)

/** Far more than the one socket chunk the encoder frames; a longer frame is not the encoder's. */
export const maxFrame = 1024 * 1024

/** Holds `from` until `to` has caught up, when a write to `to` was `accepted` only into its buffer. */
const keepUp = (from: Socket, to: Socket, accepted: boolean) => {
  if (accepted) return
  from.pause()
  to.once('drain', () => from.resume())
}

/** Ends each of `sockets` once another has closed, after what it holds is sent, and destroys them all if one fails. */
const closeTogether = (...sockets: readonly Socket[]) =>
  sockets.forEach(socket => {
    socket.on('error', () => sockets.forEach(other => other.destroy()))
    socket.on('close', () => sockets.forEach(other => other.end()))
  })

const listening = (server: Server, port: number) =>
  once(server.listen(port, '127.0.0.1'), 'listening').then(() => server)

/** Serves `port` outside the sandbox, sending each connection's frames on to `127.0.0.1:<targetPort>`. */
export const startHalfCloseDecoder = (input: { readonly port: number; readonly targetPort: number }) =>
  listening(
    createServer({ allowHalfOpen: true }, client => {
      const upstream = connect({ port: input.targetPort, host: '127.0.0.1', allowHalfOpen: true })
      let pending: Buffer = Buffer.alloc(0)

      client.on('data', (chunk: Buffer) => {
        pending = Buffer.concat([pending, chunk])

        if (pending.length >= frameHeader && pending.readUInt32BE(0) > maxFrame) return void client.destroy()

        while (pending.length >= frameHeader && pending.length >= frameHeader + pending.readUInt32BE(0)) {
          const length = pending.readUInt32BE(0)

          if (length === 0) upstream.end()
          else keepUp(client, upstream, upstream.write(pending.subarray(frameHeader, frameHeader + length)))
          pending = pending.subarray(frameHeader + length)
        }
      })
      client.on('end', () => upstream.end())
      upstream.pipe(client)
      closeTogether(client, upstream)
    }),
    input.port
  )

/** `host` as `net.connect` takes it: a URL writes an IPv6 address in brackets. */
const unbracketed = (host: string) => host.replace(/^\[(.*)\]$/, '$1')

/**
 * Serves `port` inside the sandbox, sending each connection through `proxy` to the decoder on the Runner's
 * `127.0.0.1:<targetPort>`, as frames.
 */
export const startHalfCloseEncoder = (input: {
  readonly port: number
  readonly proxy: string
  readonly targetPort: number
}) => {
  const proxy = new URL(input.proxy)
  const target = `127.0.0.1:${input.targetPort}`

  const credential =
    proxy.username === ''
      ? ''
      : `Proxy-Authorization: Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')}\r\n`

  return listening(
    createServer({ allowHalfOpen: true }, client => {
      client.pause()
      const upstream = connect({ port: Number(proxy.port === '' ? 80 : proxy.port), host: unbracketed(proxy.hostname) })
      let head = Buffer.alloc(0)

      const onHead = (chunk: Buffer) => {
        head = Buffer.concat([head, chunk])
        const end = head.indexOf('\r\n\r\n')

        if (end === -1) return
        upstream.off('data', onHead)

        if (!/^HTTP\/1\.[01] 200/.test(head.toString('latin1', 0, end))) return void upstream.destroy()
        client.write(head.subarray(end + 4))
        upstream.pipe(client)
        client.on('data', (chunk: Buffer) => keepUp(client, upstream, upstream.write(frame(chunk))))
        client.on('end', () => upstream.write(endOfInput))
        client.resume()
      }

      upstream.on('data', onHead)
      upstream.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${credential}\r\n`)
      closeTogether(client, upstream)
    }),
    input.port
  )
}

// `bun half-close-relay.ts <port> <proxy URL> <decoder port>`, inside srt.
if (import.meta.main)
  await startHalfCloseEncoder({
    port: Number(Bun.argv[2]),
    proxy: Bun.argv[3] ?? '',
    targetPort: Number(Bun.argv[4])
  })
