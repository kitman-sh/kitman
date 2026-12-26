import { clientHelloServerName } from '@kitman/agent-runtime/client-hello.test-support'
import { connect } from 'node:net'
import { deny, egressDeciderBy, redirect } from './egress-decider.test-support'

const tlsHandshake = 0x16

/** Whether `bytes` may be the start of a TLS record whose end is still to come. */
const awaitsTlsRecord = (bytes: Buffer) =>
  bytes.length === 0 || (bytes[0] === tlsHandshake && (bytes.length < 5 || bytes.length < 5 + bytes.readUInt16BE(3)))

/**
 * Hands each connection that carries `token` to the proxy on the Unix socket `proxy`, as a CONNECT to the server name in
 * its ClientHello. It refuses every other connection, and those the proxy refuses to open.
 */
export const secretProxyDecider = ({ proxy, token }: { readonly proxy: string; readonly token: string }) =>
  egressDeciderBy(({ flow, firstBytes, socket }) => {
    let redirected = false

    const accept = () => {
      if (!redirected) socket.write(Buffer.from([redirect]))
      redirected = true
    }

    // Once redirected, a connection can be refused only by closing it.
    const refuse = () => void (redirected ? socket.destroy() : socket.end(Buffer.from([deny])))

    const handToProxy = (clientHello: Buffer) => {
      const host = clientHelloServerName(clientHello)

      if (host === undefined) return refuse()
      const authority = `${host}:${flow.destination.slice(flow.destination.lastIndexOf(':') + 1)}`
      const tunnel = connect(proxy)
      let answer = ''

      const readAnswer = (chunk: Buffer) => {
        answer += chunk.toString('latin1')

        if (!answer.includes('\r\n\r\n')) return
        tunnel.off('data', readAnswer)

        if (!answer.startsWith('HTTP/1.1 200 ')) {
          refuse()

          return void tunnel.destroy()
        }

        accept()
        tunnel.write(clientHello)
        socket.pipe(tunnel)
        tunnel.pipe(socket)
      }

      tunnel.on('data', readAnswer)
      tunnel.on('error', () => socket.destroy())
      socket.on('close', () => tunnel.destroy())
      tunnel.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`)
    }

    if (flow.token !== token) return refuse()

    if (!awaitsTlsRecord(firstBytes)) return handToProxy(firstBytes)

    // The Engine asks after 100 ms even if the VM has sent nothing, and passes on the rest only once it is redirected.
    accept()
    let received = firstBytes

    const read = (chunk: Buffer) => {
      received = Buffer.concat([received, chunk])

      if (awaitsTlsRecord(received)) return
      socket.off('data', read)
      socket.pause()
      handToProxy(received)
    }

    socket.on('data', read)
    socket.resume()
  })
