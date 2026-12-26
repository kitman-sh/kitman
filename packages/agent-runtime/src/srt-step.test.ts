import { assert, describe, expect, it } from '@effect/vitest'
import { createHttpProxyServer } from '@anthropic-ai/sandbox-runtime/dist/sandbox/http-proxy.js'
import { createMitmCA, disposeMitmCASync } from '@anthropic-ai/sandbox-runtime/dist/sandbox/mitm-ca.js'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as Predicate from 'effect/Predicate'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- drives real curl, openssl and srt processes
import { execFileSync, spawn } from 'node:child_process'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- as above
import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the upstream is a real TLS server
import { createServer, type Server } from 'node:https'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the proxy srt goes on through takes CONNECTs
import { createServer as createHttpServer } from 'node:http'
import { connect, createServer as createSocketServer, type Server as SocketServer } from 'node:net'
import { tmpdir } from 'node:os'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- as above
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { secretPlaceholder } from '@kitman/core/secret'
import { parseSecretRefusals, secretRefusalLog, writeSecretRegistry } from './secret-proxy'
import { runnerAgentSandboxPolicy } from '@kitman/core'
import { srtSettings } from './srt-sandbox'
import { refusedTunnelHost, secretFilter, stepSandboxConfig } from './srt-step'
import { temporaryDirectories } from './temporary-directory.test-support'

const temporaryDirectory = temporaryDirectories()

const has = (command: string) => {
  try {
    execFileSync('sh', ['-c', `command -v ${command}`], { stdio: 'ignore' })

    return true
  } catch {
    return false
  }
}

class ListenFailed extends Data.TaggedError('ListenFailed')<{ readonly cause: unknown }> {}

/** `server` once it listens on `at`: a port on loopback, or a Unix socket's path. */
const listening = <S extends Server | SocketServer>(server: S, at: number | string) =>
  Effect.callback<S, ListenFailed>(resume => {
    const ready = () => resume(Effect.succeed(server))

    server.once('error', (cause: unknown) => resume(Effect.fail(new ListenFailed({ cause }))))

    if (Predicate.isNumber(at)) server.listen(at, '127.0.0.1', ready)
    else server.listen(at, ready)
  })

const portOf = (server: Server | SocketServer) => {
  const address = server.address()

  return Predicate.hasProperty(address, 'port') ? Number(address.port) : 0
}

const { PATH: runnerPath = '', HOME: runnerHome } = process.env

/** srt needs bubblewrap, socat and ripgrep, and Unix sockets it can listen on, which a sandboxed check lacks. */
const srtRuns =
  process.platform === 'linux' &&
  // oxlint-disable-next-line effecttsgo/process-env -- decides whether the suite can run at all
  process.env.KITMAN_CHECK_SANDBOX === undefined &&
  ['bwrap', 'socat', 'rg', 'openssl', 'curl'].every(has) &&
  (await Effect.runPromise(
    listening(createSocketServer(), join(temporaryDirectory('kitman-srt-probe-'), 's')).pipe(
      Effect.map(server => (server.close(), true)),
      Effect.orElseSucceed(() => false)
    )
  ))

const planted = 'kitman-planted-value-7c1f0e9a3b'

const reference = 'secret://team/PLANTED_TOKEN'

const loginReference = 'secret://runner/pi-login-anthropic'

const loginToken = 'sk-ant-oat01-kitman-planted-login-5d2e'

const loginPlaceholder = secretPlaceholder(loginToken, loginReference)

const selfSigned = (dir: string) => {
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=DNS:localhost,IP:127.0.0.1,DNS:api.anthropic.com',
      '-keyout',
      join(dir, 'key.pem'),
      '-out',
      join(dir, 'cert.pem')
    ],
    { stdio: 'ignore' }
  )

  return { key: readFileSync(join(dir, 'key.pem')), cert: readFileSync(join(dir, 'cert.pem')) }
}

/** An HTTPS server on loopback that records the Authorization header of each request, closed with the scope. */
const recordingUpstream = (tls: { readonly key: Buffer; readonly cert: Buffer }) =>
  Effect.gen(function* () {
    const received: { readonly path: string; readonly authorization: string | undefined }[] = []

    const server = yield* Effect.acquireRelease(
      listening(
        createServer(tls, (request, response) => {
          received.push({ path: request.url ?? '', authorization: request.headers.authorization })
          response.end('ok')
        }),
        0
      ),
      server => Effect.sync(() => server.close())
    )

    return { port: portOf(server), received }
  })

/** A proxy srt sends its connections on through, which takes every host to `port` on loopback. */
const everyHostAt = (port: number) =>
  Effect.acquireRelease(
    listening(
      createHttpServer().on('connect', (_request, socket, head) => {
        const upstream = connect(port, '127.0.0.1', () => {
          socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
          upstream.write(head)
          upstream.pipe(socket)
          socket.pipe(upstream)
        })

        upstream.on('error', () => socket.destroy())
        socket.on('error', () => upstream.destroy())
      }),
      0
    ),
    server => Effect.sync(() => server.close())
  )

/** Runs `command` to its exit, with its output. */
const ran = (command: string, args: readonly string[], env?: Readonly<Record<string, string>>) =>
  Effect.callback<{ readonly code: number | null; readonly output: string }>(resume => {
    const child = spawn(command, args, env === undefined ? {} : { env })
    let output = ''

    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()))
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()))
    child.on('exit', code => resume(Effect.succeed({ code, output })))
  })

const filesUnder = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory() ? filesUnder(join(dir, entry.name)) : [readFileSync(join(dir, entry.name), 'utf8')]
  )

describe('stepSandboxConfig', () => {
  it("takes a Step's srt settings with TLS terminated and Kitman's filter, and refuses a malformed file", () => {
    const settings = (hosts: readonly string[]) =>
      srtSettings({ ...runnerAgentSandboxPolicy(), network: { hosts } }) ??
      assert.fail('a network of hosts has settings')

    const config = stepSandboxConfig(settings(['api.github.com', '*.example.com']), '/runner/secrets/registry.json')

    expect(config.success).toBe(true)
    expect(config.success && config.data.network).toMatchObject({
      allowedDomains: ['api.github.com', '*.example.com'],
      tlsTerminate: {},
      refuseOpaqueTunnels: true,
      filterRequest: expect.any(Function)
    })
    expect(stepSandboxConfig(settings(['https://api.github.com/']), '/runner/secrets/registry.json').success).toBe(
      false
    )

    const unopened = stepSandboxConfig(settings(['api.anthropic.com']), '/runner/secrets/registry.json', [
      '*.anthropic.com'
    ])

    expect(unopened.success && unopened.data.network).toMatchObject({
      allowedDomains: ['api.anthropic.com'],
      strictAllowlist: true,
      tlsTerminate: { excludeDomains: ['*.anthropic.com'] },
      filterRequest: expect.any(Function)
    })
  })
})

describe('srtSettings', () => {
  it("denies a blocked host in srt's proxy, ahead of a wildcard that allows it", () => {
    const settings = srtSettings({
      ...runnerAgentSandboxPolicy(),
      network: { hosts: ['*.example.com'] },
      blockedHosts: ['evil.example.com', '*.wide.example:22']
    })

    expect(settings?.network).toMatchObject({
      allowedDomains: ['*.example.com'],
      deniedDomains: ['evil.example.com', '*.wide.example:22']
    })
    expect(
      stepSandboxConfig(settings ?? assert.fail('a network of hosts has settings'), '/runner/registry.json').success
    ).toBe(true)
  })
})

describe('refusedTunnelHost', () => {
  it('reads the host of a tunnel srt refused for being opaque, and nothing else', () => {
    expect(refusedTunnelHost('deny socks-tunnel git.example.com:22 (refuseOpaqueTunnels)')).toBe('git.example.com:22')
    expect(
      refusedTunnelHost('deny http-request CONNECT localhost:8080 (tunnel carries no TLS and cannot be inspected)')
    ).toBe('localhost:8080')
    expect(
      refusedTunnelHost(
        'deny http-request CONNECT a.example.com:443 (this proxy does not tunnel CONNECTs it cannot inspect)'
      )
    ).toBe('a.example.com:443')
    expect(refusedTunnelHost('deny http-request GET https://a.example.com/ (secret-refused)')).toBeUndefined()
    expect(refusedTunnelHost('deny network-outbound a.example.com:443 (not allowed)')).toBeUndefined()
  })
})

describe.runIf(['openssl', 'curl'].every(has))("secretFilter in srt's own TLS-terminating proxy", () => {
  it.live('swaps a reference for its value only at its host and records each refusal without the value', () =>
    Effect.gen(function* () {
      const root = temporaryDirectory('kitman-secret-filter-')
      const tls = selfSigned(root)
      const upstream = yield* recordingUpstream(tls)
      const registryFile = join(root, 'registry.json')

      writeSecretRegistry(registryFile, {
        [reference]: { value: planted, hosts: ['localhost'] },
        [loginReference]: { value: loginToken, hosts: ['localhost'] }
      })

      const ca = yield* Effect.acquireRelease(
        Effect.sync(() => createMitmCA({})),
        created => Effect.sync(() => disposeMitmCASync(created))
      )

      const proxy = yield* Effect.acquireRelease(
        listening(
          createHttpProxyServer({
            filter: () => true,
            mitmCA: ca,
            filterRequest: secretFilter(registryFile),
            tlsTerminateUpstreamCA: tls.cert
          }),
          0
        ),
        server => Effect.sync(() => server.close())
      )

      const status = (args: readonly string[], url: string) =>
        Effect.map(
          ran('curl', [
            '-s',
            '-o',
            '/dev/null',
            '-w',
            '%{http_code}',
            '--noproxy',
            '',
            '--proxy',
            `http://127.0.0.1:${portOf(proxy)}`,
            '--cacert',
            ca.trustBundlePath,
            ...args,
            url
          ]),
          result => result.output
        )

      const at = (host: string) => `https://${host}:${upstream.port}/`

      expect(yield* status(['-H', `Authorization: Bearer ${reference}`], at('localhost'))).toBe('200')
      expect(yield* status(['-u', `x-access-token:${reference}`], at('localhost'))).toBe('200')
      expect(yield* status(['-H', `Authorization: Bearer ${reference}`], at('127.0.0.1'))).toBe('403')
      expect(yield* status(['-H', 'Authorization: Bearer secret://team/NOT_HELD'], at('localhost'))).toBe('403')
      expect(yield* status(['-H', `Authorization: Bearer ${loginPlaceholder}`], at('localhost'))).toBe('200')
      // The upstream would answer with a fresh token, readable in the sandbox, so nothing reaches it.
      expect(
        yield* status(
          ['-H', `Authorization: Bearer ${loginPlaceholder}`],
          `${at('localhost')}copilot_internal/v2/token`
        )
      ).toBe('403')

      expect(upstream.received.map(request => request.authorization)).toEqual([
        `Bearer ${planted}`,
        `Basic ${Buffer.from(`x-access-token:${planted}`).toString('base64')}`,
        `Bearer ${loginToken}`
      ])

      const log = readFileSync(secretRefusalLog(registryFile), 'utf8')

      expect(log).not.toContain(planted)
      expect(parseSecretRefusals(log)).toEqual([
        { reference, host: '127.0.0.1', reason: 'The Secret may be sent only to localhost.' },
        { reference: 'secret://team/NOT_HELD', host: 'localhost', reason: 'The reference is unknown or revoked.' },
        {
          reference: loginReference,
          host: 'localhost',
          reason: 'This endpoint answers with a new token, which the Runner obtains itself outside the sandbox.'
        }
      ])
    }).pipe(Effect.scoped)
  )
})

describe.runIf(srtRuns)('srt-step on a real srt', () => {
  it.live(
    'keeps a planted value out of the sandbox and its output, swaps it in only at its host, and refuses the rest',
    () =>
      Effect.gen(function* () {
        const root = temporaryDirectory('kitman-srt-step-')
        const work = join(root, 'work')
        const secrets = join(root, 'secrets')

        mkdirSync(work)
        mkdirSync(secrets)
        chmodSync(secrets, 0o700)

        const upstream = yield* recordingUpstream(selfSigned(root))
        const registryFile = join(secrets, 'registry.json')
        const settingsFile = join(root, 'settings.json')

        writeSecretRegistry(registryFile, {
          [reference]: { value: planted, hosts: ['localhost'] },
          [loginReference]: { value: loginToken, hosts: ['localhost'] }
        })
        // A Harness's login as the Runner writes it for the Step: a placeholder in its token's shape.
        writeFileSync(join(work, 'auth.json'), encodeUnknownJsonStringSync({ anthropic: { access: loginPlaceholder } }))
        writeFileSync(
          settingsFile,
          encodeUnknownJsonStringSync({
            network: {
              allowedDomains: [`localhost:${upstream.port}`, `127.0.0.1:${upstream.port}`],
              deniedDomains: [],
              strictAllowlist: true
            },
            filesystem: { denyRead: [secrets], allowRead: [], allowWrite: [work], denyWrite: [] }
          })
        )

        const script = [
          'env > "$WORK/env.txt"',
          'cat "$REGISTRY" > "$WORK/registry.txt" 2>&1',
          'cat "$WORK/auth.json" > "$WORK/login.txt"',
          `curl --noproxy "" -s -o /dev/null -w "login %{http_code}\\n" -H "Authorization: Bearer $(sed -n 's/.*"access":"\\([^"]*\\)".*/\\1/p' "$WORK/auth.json")" "https://localhost:$PORT/login"`,
          'curl --noproxy "" -s -o "$WORK/swapped.txt" -w "swapped %{http_code}\\n" -H "Authorization: Bearer $PLANTED_TOKEN" "https://localhost:$PORT/swapped"',
          'curl --noproxy "" -s -o "$WORK/elsewhere.txt" -w "elsewhere %{http_code}\\n" -H "Authorization: Bearer $PLANTED_TOKEN" "https://127.0.0.1:$PORT/elsewhere"',
          'curl --noproxy "" -s -o "$WORK/unknown.txt" -w "unknown %{http_code}\\n" -H "Authorization: Bearer secret://team/NOT_HELD" "https://localhost:$PORT/unknown"',
          'curl --noproxy "" -s -o /dev/null -w "in-url %{http_code}\\n" "https://localhost:$PORT/u?token=$PLANTED_TOKEN"'
        ].join('; ')

        const { code, output } = yield* ran(
          process.execPath,
          [
            fileURLToPath(new URL('./srt-step.main.ts', import.meta.url)),
            '--settings',
            settingsFile,
            '--secrets',
            registryFile,
            '--',
            'sh',
            '-c',
            script
          ],
          {
            PATH: runnerPath,
            HOME: runnerHome ?? root,
            TMPDIR: tmpdir(),
            // The proxy verifies the upstream, here a server with a certificate of the test's own.
            NODE_EXTRA_CA_CERTS: join(root, 'cert.pem'),
            WORK: work,
            REGISTRY: registryFile,
            PORT: String(upstream.port),
            PLANTED_TOKEN: reference
          }
        )

        expect({ code, output }).toMatchObject({ code: 0 })
        expect(output).toContain('swapped 200')
        expect(output).toContain('elsewhere 403')
        expect(output).toContain('unknown 403')
        expect(output).toContain('in-url 403')
        expect(output).toContain('login 200')

        // The values reached the one host they may, and nothing else reached the server.
        expect(upstream.received).toEqual([
          { path: '/login', authorization: `Bearer ${loginToken}` },
          { path: '/swapped', authorization: `Bearer ${planted}` }
        ])

        // Everything the sandbox read, wrote and printed holds references and placeholders, never the values.
        expect([output, ...filesUnder(work)].join('\n')).not.toContain(planted)
        expect([output, ...filesUnder(work)].join('\n')).not.toContain(loginToken)
        expect(readFileSync(join(work, 'login.txt'), 'utf8')).toContain(loginPlaceholder)
        expect(readFileSync(join(work, 'env.txt'), 'utf8')).toContain(`PLANTED_TOKEN=${reference}`)
        expect(readFileSync(join(work, 'registry.txt'), 'utf8')).not.toContain(reference)

        const log = readFileSync(secretRefusalLog(registryFile), 'utf8')

        expect(log).not.toContain(planted)
        expect(parseSecretRefusals(log)).toEqual([
          { reference, host: '127.0.0.1', reason: 'The Secret may be sent only to localhost.' },
          { reference: 'secret://team/NOT_HELD', host: 'localhost', reason: 'The reference is unknown or revoked.' },
          { reference, host: 'localhost', reason: 'A reference is swapped only in a header, never in a URL.' }
        ])
      }).pipe(Effect.scoped),
    60_000
  )

  it.live(
    "passes Anthropic's TLS on unopened where the Step asks, still opens the rest, and refuses a blocked host or one off the allowlist",
    () =>
      Effect.gen(function* () {
        const root = temporaryDirectory('kitman-srt-unopened-')
        const work = join(root, 'work')
        const secrets = join(root, 'secrets')

        mkdirSync(work)
        mkdirSync(secrets)

        const upstream = yield* recordingUpstream(selfSigned(root))
        const parent = yield* everyHostAt(upstream.port)
        const registryFile = join(secrets, 'registry.json')
        const settingsFile = join(root, 'settings.json')

        writeFileSync(join(work, 'upstream.pem'), readFileSync(join(root, 'cert.pem')))
        writeSecretRegistry(registryFile, { [reference]: { value: planted, hosts: ['localhost'] } })
        writeFileSync(
          settingsFile,
          encodeUnknownJsonStringSync({
            network: {
              allowedDomains: ['api.anthropic.com', '*.blocks.example', `localhost:${upstream.port}`],
              deniedDomains: ['evil.blocks.example'],
              strictAllowlist: true
            },
            filesystem: { denyRead: [secrets], allowRead: [], allowWrite: [work], denyWrite: [] }
          })
        )

        // Trusting only the upstream's own certificate, curl refuses one the proxy made to open the connection.
        const script = [
          `curl --noproxy "" -s -o /dev/null -w "anthropic %{http_code}\\n" --cacert "$WORK/upstream.pem" -H "Authorization: Bearer $LOGIN" https://api.anthropic.com/v1/messages`,
          `curl --noproxy "" -s -o /dev/null -w "pinned %{http_code}\\n" --cacert "$WORK/upstream.pem" https://localhost:$PORT/pinned`,
          `curl --noproxy "" -s -o /dev/null -w "opened %{http_code}\\n" -H "Authorization: Bearer $PLANTED_TOKEN" https://localhost:$PORT/opened`,
          `curl --noproxy "" -s -o /dev/null -w "beside %{http_connect}\\n" https://fine.blocks.example/beside`,
          `curl --noproxy "" -s -o /dev/null -w "blocked %{http_connect}\\n" https://evil.blocks.example/blocked`,
          `curl --noproxy "" -s -o /dev/null -w "outside %{http_connect}\\n" --cacert "$WORK/upstream.pem" https://outside.example/outside`,
          'true'
        ].join('; ')

        const { code, output } = yield* ran(
          process.execPath,
          [
            fileURLToPath(new URL('./srt-step.main.ts', import.meta.url)),
            '--settings',
            settingsFile,
            '--secrets',
            registryFile,
            '--unopened',
            'claude.ai,*.anthropic.com',
            '--',
            'sh',
            '-c',
            script
          ],
          {
            PATH: runnerPath,
            HOME: runnerHome ?? root,
            TMPDIR: tmpdir(),
            HTTPS_PROXY: `http://127.0.0.1:${portOf(parent)}`,
            NODE_EXTRA_CA_CERTS: join(root, 'cert.pem'),
            WORK: work,
            LOGIN: loginToken,
            PORT: String(upstream.port),
            PLANTED_TOKEN: reference
          }
        )

        expect({ code, output }).toMatchObject({ code: 0 })
        expect(output).toContain('anthropic 200')
        expect(output).toContain('pinned 000')
        expect(output).toContain('opened 200')
        expect(output).toContain('beside 200')
        expect(output).toContain('blocked 403')
        expect(output).toContain('outside 403')
        expect(upstream.received).toEqual([
          { path: '/v1/messages', authorization: `Bearer ${loginToken}` },
          { path: '/opened', authorization: `Bearer ${planted}` }
        ])
      }).pipe(Effect.scoped),
    60_000
  )
})
