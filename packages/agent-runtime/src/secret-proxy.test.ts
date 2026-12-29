import { describe, expect, it } from '@effect/vitest'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- reads back what the proxy writes synchronously
import { readFileSync, statSync } from 'node:fs'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- as above
import { join } from 'node:path'
import { secretPlaceholder } from '@kitman/core/secret'
import {
  appendSecretRefusals,
  decideSecretRequest,
  parseSecretRefusals,
  readSecretRegistry,
  secretRefusalLog,
  writeSecretRegistry,
  type SecretRegistry,
  type SecretRequest
} from './secret-proxy'
import { temporaryDirectories } from './temporary-directory.test-support'

const temporaryDirectory = temporaryDirectories()

const planted = 'ghp_planted0value0that0must0never0show'

const reference = 'secret://team/GITHUB_TOKEN'

const registry: SecretRegistry = {
  [reference]: { value: planted, hosts: ['api.github.com', '*.githubusercontent.com'] }
}

const request = (overrides: Partial<SecretRequest>): SecretRequest => ({
  method: 'GET',
  headers: [],
  host: 'api.github.com',
  port: 443,
  target: '/user',
  scheme: 'https',
  ...overrides
})

describe('decideSecretRequest', () => {
  it('passes a request that carries no reference without reading the registry', () => {
    let read = false

    expect(
      decideSecretRequest(request({ headers: [['accept', 'application/json']] }), () => {
        read = true

        return registry
      })
    ).toEqual({ action: 'allow' })
    expect(read).toBe(false)
  })

  it("swaps a login's whole placeholder token for the token it stands for, only at the token's hosts", () => {
    const login = 'secret://runner/pi-login-openai-codex'
    const token = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxIn0.planted-signature'
    const placeholder = secretPlaceholder(token, login)
    const held: SecretRegistry = { [login]: { value: token, hosts: ['chatgpt.com'] } }

    expect(placeholder).toMatch(/^eyJhbGciOiJSUzI1NiJ9\.eyJzdWIiOiIxIn0\.kitmanref[0-9a-f]+$/)
    expect(placeholder).not.toContain('planted')
    expect(
      decideSecretRequest(
        request({ host: 'chatgpt.com', headers: [['authorization', `Bearer ${placeholder}`]] }),
        () => held
      )
    ).toEqual({ action: 'allow', setHeaders: [['authorization', `Bearer ${token}`]] })
    expect(
      decideSecretRequest(
        request({ host: 'example.com', headers: [['authorization', `Bearer ${placeholder}`]] }),
        () => held
      )
    ).toMatchObject({
      action: 'deny',
      refusals: [{ reference: login, host: 'example.com', reason: 'The Secret may be sent only to chatgpt.com.' }]
    })
    expect(
      decideSecretRequest(request({ host: 'chatgpt.com', target: `/u?t=${placeholder}` }), () => held)
    ).toMatchObject({ action: 'deny', refusals: [{ reference: login }] })
  })

  it("keeps a Copilot token's endpoint in its placeholder, and swaps the whole placeholder for the token", () => {
    const login = 'secret://runner/pi-login-github-copilot'
    const token = 'tid=planted;exp=1;proxy-ep=proxy.business.githubcopilot.com;st=dotcom;8kp=1:plantedsig'
    const placeholder = secretPlaceholder(token, login)
    const held: SecretRegistry = { [login]: { value: token, hosts: ['*.githubcopilot.com'] } }

    expect(placeholder).toMatch(/^proxy-ep=proxy\.business\.githubcopilot\.com;kitmanref[0-9a-f]+$/)
    expect(placeholder).not.toContain('planted')
    expect(
      decideSecretRequest(
        request({ host: 'api.business.githubcopilot.com', headers: [['authorization', `Bearer ${placeholder}`]] }),
        () => held
      )
    ).toEqual({ action: 'allow', setHeaders: [['authorization', `Bearer ${token}`]] })
  })

  it.each([
    ['api.github.com', '/copilot_internal/v2/token'],
    ['api.github.com', '/Copilot_Internal//v2/token/?x=1'],
    ['api.github.com', '/copilot_internal%2Fv2%2Ftoken'],
    ['api.github.com', '/x/../copilot_internal/./v2/token'],
    ['api.github.com', '/x/%2E%2e/copilot_internal/v2/token'],
    ['api.githubcopilot.com', '/auto'],
    ['api.individual.githubcopilot.com', '/auto/'],
    ['api.anthropic.com', '/api/oauth/claude_cli/create_api_key']
  ])('refuses a reference sent to %s%s, which would answer it with a readable new token', (host, target) => {
    const login = 'secret://runner/opencode-login-github-copilot-refresh'
    const token = 'gho_planted0github0oauth0token'
    const placeholder = secretPlaceholder(token, login)
    const held: SecretRegistry = { [login]: { value: token, hosts: [host] } }

    const decision = decideSecretRequest(
      request({ host, target, headers: [['authorization', `Bearer ${placeholder}`]] }),
      () => held
    )

    expect(decision).toMatchObject({
      action: 'deny',
      refusals: [
        {
          reference: login,
          host,
          reason: 'This endpoint answers with a new token, which the Runner obtains itself outside the sandbox.'
        }
      ]
    })
    expect(JSON.stringify(decision)).not.toContain('planted')
  })

  it("passes Copilot's other paths and another API's /auto, which issue no token", () => {
    const login = 'secret://runner/opencode-login-github-copilot-refresh'
    const token = 'gho_planted0github0oauth0token'
    const placeholder = secretPlaceholder(token, login)
    const held: SecretRegistry = { [login]: { value: token, hosts: ['api.github.com', 'example.com'] } }
    const bearer = [['authorization', `Bearer ${placeholder}`]] as const

    expect(decideSecretRequest(request({ target: '/copilot_internal/user', headers: bearer }), () => held)).toEqual({
      action: 'allow',
      setHeaders: [['authorization', `Bearer ${token}`]]
    })
    expect(
      decideSecretRequest(request({ host: 'example.com', target: '/auto', headers: bearer }), () => held)
    ).toMatchObject({ action: 'allow' })
  })

  it('reads a long header with no placeholder in it at once', () => {
    const long = 'a'.repeat(1024 * 1024)
    const started = performance.now()

    expect(decideSecretRequest(request({ headers: [['x-blob', long]] }), () => registry)).toEqual({ action: 'allow' })
    // Scanning from every position, as the placeholder pattern once did, takes minutes at this length.
    expect(performance.now() - started).toBeLessThan(2000)
  })

  it('swaps a reference in a header for its value at one of its hosts', () => {
    expect(
      decideSecretRequest(
        request({
          headers: [
            ['authorization', `Bearer ${reference}`],
            ['accept', 'application/json']
          ]
        }),
        () => registry
      )
    ).toEqual({ action: 'allow', setHeaders: [['authorization', `Bearer ${planted}`]] })
  })

  it('swaps a reference inside a Basic credential, as git sends one', () => {
    const basic = `Basic ${Buffer.from(`x-access-token:${reference}`).toString('base64')}`

    const decision = decideSecretRequest(
      request({ host: 'objects.githubusercontent.com', headers: [['authorization', basic]] }),
      () => registry
    )

    expect(decision).toEqual({
      action: 'allow',
      setHeaders: [['authorization', `Basic ${Buffer.from(`x-access-token:${planted}`).toString('base64')}`]]
    })
  })

  it('refuses a reference sent to a host the Secret does not name, naming the hosts and never the value', () => {
    const decision = decideSecretRequest(
      request({ host: 'evil.example.com', headers: [['x-api-key', reference]] }),
      () => registry
    )

    expect(decision).toMatchObject({
      action: 'deny',
      refusals: [
        {
          reference,
          host: 'evil.example.com',
          reason: 'The Secret may be sent only to api.github.com, *.githubusercontent.com.'
        }
      ]
    })
    expect(JSON.stringify(decision)).not.toContain(planted)
  })

  it('refuses a host that only ends like an allowed one, and another port of a host:port entry', () => {
    const pinned: SecretRegistry = {
      [reference]: { value: planted, hosts: ['api.github.com', 'git.example.com:8443'] }
    }

    for (const [host, port] of [
      ['api.github.com.evil.example', 443],
      ['evilapi.github.com', 443],
      ['git.example.com', 443]
    ] as const)
      expect(
        decideSecretRequest(request({ host, port, headers: [['authorization', `token ${reference}`]] }), () => pinned)
          .action
      ).toBe('deny')

    expect(
      decideSecretRequest(
        request({ host: 'git.example.com', port: 8443, headers: [['authorization', `token ${reference}`]] }),
        () => pinned
      ).action
    ).toBe('allow')
  })

  it('refuses an unknown reference, a revoked one and any reference when the registry cannot be read', () => {
    const unknown = decideSecretRequest(
      request({ headers: [['authorization', 'Bearer secret://team/OTHER']] }),
      () => registry
    )

    expect(unknown).toMatchObject({ action: 'deny', refusals: [{ reason: 'The reference is unknown or revoked.' }] })
    expect(
      decideSecretRequest(request({ headers: [['authorization', `Bearer ${reference}`]] }), () => ({})).action
    ).toBe('deny')
    expect(
      decideSecretRequest(request({ headers: [['authorization', `Bearer ${reference}`]] }), () => undefined).action
    ).toBe('deny')
  })

  it('refuses a reference in the clear, and one written into the URL even at an allowed host', () => {
    expect(
      decideSecretRequest(
        request({ scheme: 'http', port: 80, headers: [['authorization', `Bearer ${reference}`]] }),
        () => registry
      )
    ).toMatchObject({ action: 'deny', refusals: [{ reason: 'A reference is swapped only over HTTPS.' }] })
    expect(decideSecretRequest(request({ target: `/user?token=${reference}` }), () => registry)).toMatchObject({
      action: 'deny',
      refusals: [{ reason: 'A reference is swapped only in a header, never in a URL.' }]
    })
  })

  it('refuses the whole request when one of its references may not go there', () => {
    const decision = decideSecretRequest(
      request({
        headers: [
          ['authorization', `Bearer ${reference}`],
          ['x-other', 'secret://workspace/ELSEWHERE']
        ]
      }),
      () => ({ ...registry, 'secret://workspace/ELSEWHERE': { value: 'other-value-123', hosts: ['example.com'] } })
    )

    expect(decision.action).toBe('deny')
    expect(JSON.stringify(decision)).not.toContain(planted)
  })
})

describe('the registry and its refusal log', () => {
  it('writes a registry only its owner can read, reads it back, and records refusals without values', () => {
    const file = join(temporaryDirectory('kitman-secret-proxy-'), 'registry.json')

    writeSecretRegistry(file, registry)

    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(readSecretRegistry(file)).toEqual(registry)

    appendSecretRefusals(file, [{ reference, host: 'evil.example.com', reason: 'not here' }])
    const log = readFileSync(secretRefusalLog(file), 'utf8')

    expect(log).not.toContain(planted)
    expect(parseSecretRefusals(`${log}{"reference":"half`)).toEqual([
      { reference, host: 'evil.example.com', reason: 'not here' }
    ])
  })

  it('reads a malformed registry as unreadable, which refuses every reference', () => {
    const file = join(temporaryDirectory('kitman-secret-proxy-'), 'registry.json')

    expect(readSecretRegistry(file)).toBeUndefined()
  })
})
