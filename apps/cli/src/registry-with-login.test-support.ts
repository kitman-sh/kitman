import { signedFor, type testAuthority } from '@kitman/agent-runtime/egress/signed-for.test-support'
import { listening, portOf } from '@kitman/agent-runtime/half-close.test-support'
import { decodeJsonString, encodeUnknownJsonStringSync } from '@kitman/core/json'
import * as Effect from 'effect/Effect'
import * as SecureRandom from 'effect/crypto/SecureRandom'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the registry is a real TLS server
import { createServer, request, type RequestOptions } from 'node:https'

type Answer = {
  readonly status: number
  readonly headers?: Readonly<Record<string, string>>
  readonly body?: Uint8Array | string
}

const refusal = (status: number, code: string): Answer => ({
  status,
  headers: { 'content-type': 'application/json' },
  body: encodeUnknownJsonStringSync({ errors: [{ code }] })
})

const digestOf = (bytes: Uint8Array) => `sha256:${Bun.SHA256.hash(bytes, 'hex')}`

/**
 * A container registry at `host` on this machine that takes pushes only with a token from its own token endpoint, which
 * asks for the login `username:credential`. A token is for the one repository its scope names.
 */
export const registryWithLogin = (options: {
  readonly host: string
  readonly authority: ReturnType<typeof testAuthority>
  readonly login: { readonly username: string; readonly credential: string }
}) =>
  Effect.gen(function* () {
    const { host, authority, login } = options
    const tokens = new Map<string, string>()
    const blobs = new Map<string, Uint8Array>()
    const uploads = new Map<string, Uint8Array>()

    /** Each manifest by `<repository>:<tag>` or `<repository>@<digest>`. */
    const manifests = new Map<string, { readonly digest: string; readonly type: string; readonly bytes: Uint8Array }>()

    const requests: { readonly method: string; readonly path: string; readonly authorization: string | undefined }[] =
      []

    const basic = `Basic ${btoa(`${login.username}:${login.credential}`)}`
    let port = 0

    const token = (url: URL, authorization: string | undefined): Answer => {
      const [, repository] = /^repository:([^:]+):pull,push$/u.exec(url.searchParams.get('scope') ?? '') ?? []

      if (authorization !== basic || repository === undefined) return refusal(401, 'UNAUTHORIZED')

      const issued = `registry-token-${SecureRandom.uuidV4Unsafe()}`
      tokens.set(issued, repository)

      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: encodeUnknownJsonStringSync({ token: issued, expires_in: 300 })
      }
    }

    const upload = (method: string, repository: string, url: URL, body: Uint8Array): Answer => {
      const id = url.pathname.split('/').at(-1) || SecureRandom.uuidV4Unsafe()
      const bytes = Buffer.concat([uploads.get(id) ?? new Uint8Array(), body])
      const digest = url.searchParams.get('digest')

      if (method !== 'PUT' || digest === null) {
        uploads.set(id, bytes)

        return {
          status: 202,
          headers: {
            location: `/v2/${repository}/blobs/uploads/${id}`,
            range: `0-${Math.max(0, bytes.length - 1)}`,
            'docker-upload-uuid': id
          }
        }
      }

      if (digestOf(bytes) !== digest) return refusal(400, 'DIGEST_INVALID')
      blobs.set(digest, bytes)

      return {
        status: 201,
        headers: { location: `/v2/${repository}/blobs/${digest}`, 'docker-content-digest': digest }
      }
    }

    const answer = (
      method: string,
      url: URL,
      given: { authorization?: string; type?: string },
      body: Uint8Array
    ): Answer => {
      if (url.pathname === '/token') return token(url, given.authorization)
      const allowed = tokens.get(given.authorization?.replace('Bearer ', '') ?? '')

      if (allowed === undefined)
        return {
          ...refusal(401, 'UNAUTHORIZED'),
          headers: { 'www-authenticate': `Bearer realm="https://${host}:${port}/token",service="registry"` }
        }

      if (url.pathname === '/v2/') return { status: 200, body: '{}' }
      const [, repository = '', kind, name = ''] = /^\/v2\/(.+)\/(blobs|manifests)\/(.*)$/u.exec(url.pathname) ?? []

      if (repository !== allowed) return refusal(403, 'DENIED')

      if (kind === 'blobs' && name.startsWith('uploads')) return upload(method, repository, url, body)

      if (kind === 'blobs') {
        const bytes = blobs.get(name)

        return bytes === undefined
          ? refusal(404, 'BLOB_UNKNOWN')
          : { status: 200, headers: { 'docker-content-digest': name }, body: bytes }
      }

      const at = (reference: string) => `${repository}${reference.startsWith('sha256:') ? '@' : ':'}${reference}`

      if (method === 'PUT') {
        const manifest = { digest: digestOf(body), type: given.type ?? '', bytes: body }
        manifests.set(at(name), manifest).set(at(manifest.digest), manifest)

        return { status: 201, headers: { 'docker-content-digest': manifest.digest } }
      }

      const found = manifests.get(at(name))

      return found === undefined
        ? refusal(404, 'MANIFEST_UNKNOWN')
        : {
            status: 200,
            headers: { 'content-type': found.type, 'docker-content-digest': found.digest },
            body: found.bytes
          }
    }

    port = yield* portOf(
      yield* listening(
        createServer(signedFor(authority, host), (asked, response) => {
          const chunks: Buffer[] = []
          asked.on('data', (chunk: Buffer) => chunks.push(chunk))
          asked.on('end', () => {
            const { method = 'GET', url = '/', headers } = asked
            const { authorization, 'content-type': type } = headers
            requests.push({ method, path: url, authorization })

            const {
              status,
              body = '',
              headers: answered
            } = answer(
              method,
              new URL(url, `https://${host}`),
              {
                ...(authorization === undefined ? undefined : { authorization }),
                ...(type === undefined ? undefined : { type })
              },
              Buffer.concat(chunks)
            )

            response.writeHead(status, { ...answered, 'content-length': Buffer.byteLength(body) })
            response.end(method === 'HEAD' ? undefined : body)
          })
        })
      )
    )

    /** Logs in at the token endpoint, as Kitman does with a Registry Connection's credential. */
    const pushToken = (repository: string) =>
      Effect.callback<string>(resume => {
        const at: RequestOptions = {
          host: '127.0.0.1',
          port,
          servername: host,
          ca: authority.certPem,
          path: `/token?scope=repository:${repository}:pull,push`,
          headers: { authorization: basic }
        }

        request(at, response => {
          const chunks: Buffer[] = []
          response.on('data', (chunk: Buffer) => chunks.push(chunk))
          response.on('end', () => resume(Effect.succeed(Buffer.concat(chunks).toString('utf8'))))
        }).end()
      }).pipe(
        Effect.flatMap(decodeJsonString),
        // SAFETY: the token endpoint above answers this.
        Effect.map(answered => (answered as { readonly token: string }).token)
      )

    return {
      at: `${host}:${port}`,
      requests,
      pushToken,
      /** The digest a tag has now. */
      digest: (image: string) => manifests.get(image)?.digest
    }
  })
