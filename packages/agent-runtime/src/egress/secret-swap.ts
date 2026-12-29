import { type ByteBudget, createByteBudget } from '@anthropic-ai/sandbox-runtime/dist/sandbox/emitted-connection.js'
import { createMitmCA, disposeMitmCA, type MitmCA } from '@anthropic-ai/sandbox-runtime/dist/sandbox/mitm-ca.js'
import { closeAfterFlush, terminateAndForward } from '@anthropic-ai/sandbox-runtime/dist/sandbox/tls-terminate-proxy.js'
import * as Clock from 'effect/Clock'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Semaphore from 'effect/Semaphore'
import type { LookupFunction, Socket } from 'node:net'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- it stands between two sockets, which are Node's streams
import { Transform } from 'node:stream'
import { type BodyFraming, requestBody } from '../egress-proxy'
import { authorityWith } from '../runner-authority'
import { decideSecretRequest, type SecretRefusal, type SecretRegistry } from '../secret-proxy'
import { secretRequestFilter } from '../srt-step'

/** An authority signs a host's certificate once, for 99 days, and Egress may run for longer. */
const authorityRenewedAfter = Duration.days(30)

/** Gives the authority of `directory` that has a certificate, ready to sign; undefined without its key. */
export const signingAuthorities = (directory: string | undefined) => {
  const reading = Semaphore.makeUnsafe(1)
  const held = new Map<string, { readonly authority: MitmCA; readonly madeAt: number }>()

  return (certificate: string) =>
    Effect.gen(function* () {
      if (directory === undefined) return undefined
      const now = yield* Clock.currentTimeMillis
      const known = held.get(certificate)

      if (known !== undefined && now - known.madeAt < Duration.toMillis(authorityRenewedAfter)) return known.authority
      const found = yield* authorityWith(directory, certificate)

      if (found === undefined) return undefined

      const authority = yield* Effect.try(() => createMitmCA({ caCertPem: found.certificate, caKeyPem: found.key }))

      // It makes a bundle for programs to trust, which an Environment has already.
      yield* Effect.ignore(Effect.tryPromise(() => disposeMitmCA(authority)))
      held.set(certificate, { authority, madeAt: now })

      return authority
    }).pipe(
      Effect.catch(({ message }) => Effect.as(Effect.logWarning('egress_authority_unreadable', message), undefined)),
      reading.withPermits(1)
    )
}

/** What all swapped connections together may hold for parties that read slowly. */
export const swapBudget = () => createByteBudget(256 * 1024 * 1024)

type SecretRequests = {
  readonly host: string
  readonly port: number
  /** Read for each request, so that a reference works no longer than it is held. */
  readonly registry: () => SecretRegistry
  readonly refused: (refusals: readonly SecretRefusal[]) => void
}

/**
 * Carries the HTTPS connection `socket`, of which `head` was read, to `host` until it closes: in Egress's own TLS on
 * either side, with each request's references swapped or the request refused.
 */
export const swappedConnection = (
  socket: Socket,
  head: Buffer,
  given: SecretRequests & {
    readonly authority: MitmCA
    readonly lookup: LookupFunction
    readonly budget: ByteBudget
    readonly upstreamCA?: string | Buffer | undefined
    /** What came first inside the TLS is no HTTP request. */
    readonly notHttp: () => void
  }
) =>
  Effect.callback<void>(resume => {
    if (socket.destroyed) return resume(Effect.void)
    const { host, port, authority, lookup, budget, upstreamCA, registry, refused, notHttp } = given
    const filter = secretRequestFilter(registry, refused)
    let isHttp = false

    socket.once('close', () => resume(Effect.void))

    terminateAndForward(
      authority,
      (request, info) => {
        isHttp = true

        return filter(request, info)
      },
      undefined,
      undefined,
      socket,
      head,
      {
        hostname: host,
        port,
        lookup,
        byteBudget: budget,
        // A registry's names hold escapes, such as npm's `@scope%2fname`.
        requestTargetAsSpelled: true,
        ...(upstreamCA === undefined ? undefined : { upstreamCA }),
        onFilterRequestDeny: method => {
          if (method === '-' && !isHttp) notHttp()
        }
      }
    )

    return Effect.sync(() => socket.destroy())
  })

const headEnd = '\r\n\r\n'

export const holdsWholeHead = (bytes: Buffer) => bytes.includes(headEnd)

/** Passes on what is left of the body that `framing` finds, and nothing that comes after it. */
const restOfBody = (framing: BodyFraming, isRead: boolean) => {
  let isDone = isRead

  return new Transform({
    transform: (chunk: Buffer, _, passed) => {
      if (isDone) return passed()
      const framed = framing(chunk)

      if (framed === 'malformed') return passed(new Error('The body of the request cannot be read.'))
      isDone = framed.done
      passed(null, chunk.subarray(0, framed.used))
    }
  })
}

/**
 * What to send on of the plain HTTP request whose whole head is in `bytes`, that head with what came of its body and
 * what the `rest` passes through, or why it is refused: it goes in the clear, so no reference in it is swapped. Each connection has one request, for the
 * next is not looked at.
 */
export const plainRequest = (bytes: Buffer, { host, port, registry, refused }: SecretRequests) => {
  const end = bytes.indexOf(headEnd)
  const [requestLine = '', ...fields] = bytes.toString('latin1', 0, end).split('\r\n')

  const headers = fields.map(field => {
    const colon = field.indexOf(':')

    return [field.slice(0, colon), field.slice(colon + 1).trim()] as const
  })

  const decision = decideSecretRequest(
    { headers, host, port, target: requestLine.split(' ')[1] ?? '', scheme: 'http' },
    registry
  )

  if (decision.action === 'deny') {
    refused(decision.refusals)

    return { refusal: decision.reason }
  }

  const framing = requestBody(fields)
  const came = bytes.subarray(end + headEnd.length)
  const framed = framing === 'malformed' ? framing : framing(came)

  if (framing === 'malformed' || framed === 'malformed')
    return { refusal: 'Kitman refused this request: the length of its body cannot be read.' }

  // An upgraded connection would carry what no one looks at.
  const kept = fields.filter(field => !/^(?:connection|upgrade):/iu.test(field))

  return {
    refusal: undefined,
    start: Buffer.concat([
      Buffer.from([requestLine, ...kept, 'Connection: close'].join('\r\n') + headEnd, 'latin1'),
      came.subarray(0, framed.used)
    ]),
    rest: restOfBody(framing, framed.done)
  }
}

/** Answers a plain HTTP request with why it is refused, and returns once the program has it. */
export const answerRefused = (socket: Socket, reason: string) =>
  Effect.callback<void>(resume => {
    socket.write(
      `HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(reason) + 1}\r\nConnection: close\r\n\r\n${reason}\n`
    )
    closeAfterFlush(socket, () => resume(Effect.void))
  })
