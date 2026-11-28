import { BunServices } from '@effect/platform-bun'
import { describe, expect, it } from '@effect/vitest'
import { decodeJsonStringOption, encodeUnknownJsonStringSync } from '@kitman/core/json'
import type { JsonValue } from '@kitman/core/runtime-type'
import * as Predicate from 'effect/Predicate'
import * as TestClock from 'effect/testing/TestClock'
import * as Schema from 'effect/Schema'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as HttpClient from 'effect/http/HttpClient'
import * as HttpClientResponse from 'effect/http/HttpClientResponse'
import { openCodeConsoleHosts, openCodeExpiry, readOpenCodeLogin, renewOpenCodeLogin } from './opencode-login'

type Sent = { readonly method: string; readonly url: string; readonly authorization?: string; readonly body: string }

/** Stands in for the providers' token endpoints, answering each request with `answer`, after `delay` where given. */
const providers = (answer: JsonValue | ((url: string) => JsonValue), delay?: Effect.Effect<void>) => {
  const sent: Sent[] = []

  const client = HttpClient.make((request, url) => {
    const body = Predicate.isTagged(request.body, 'Uint8Array') ? new TextDecoder().decode(request.body.body) : ''

    sent.push({
      method: request.method,
      url: url.toString(),
      ...(request.headers.authorization === undefined ? undefined : { authorization: request.headers.authorization }),
      body
    })

    const answered = Effect.sync(() =>
      HttpClientResponse.fromWeb(request, Response.json(Predicate.isFunction(answer) ? answer(url.toString()) : answer))
    )

    return delay === undefined ? answered : Effect.andThen(delay, answered)
  })

  return { sent, client }
}

const fresh = { access_token: 'sk-ant-oat01-fresh', refresh_token: 'rotated-refresh', expires_in: 3600 }

const operatorHome = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-opencode-operator-' })
  const data = `${home}/.local/share/opencode`

  yield* fs.makeDirectory(data, { recursive: true })

  return { fs, home, data, source: `${data}/auth.json` }
})

const decodeImported = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        integrationID: Schema.String,
        label: Schema.String,
        active: Schema.Boolean,
        value: Schema.Record(Schema.String, Schema.Json)
      })
    )
  )
)

const json = (text: string) => Option.getOrThrow(decodeJsonStringOption(text))

/** A stand-in for OpenCode 2.x that exports `stored` from its store and copies each import beside it. */
const fakeOpenCode2 = (home: string, stored: JsonValue) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const binary = `${home}/opencode`

    yield* fs.writeFileString(`${home}/.local/share/opencode/opencode.db`, '')
    yield* fs.writeFileString(`${home}/stored.json`, encodeUnknownJsonStringSync(stored))
    yield* fs.writeFileString(
      binary,
      [
        '#!/bin/sh',
        `echo "$XDG_DATA_HOME $*" >> '${home}/opencode.log'`,
        `[ "$1 $2" = "auth export" ] && cat '${home}/stored.json'`,
        `[ "$1 $2" = "auth import" ] && cp "$3" '${home}/imported.json'`,
        'exit 0'
      ].join('\n')
    )
    yield* fs.chmod(binary, 0o755)

    return binary
  })

describe("the Runner renewing an operator's OpenCode login outside the sandbox", () => {
  it('knows when an OAuth login it renews expires, and leaves keys and a Copilot GitHub token alone', () => {
    const credentials = {
      anthropic: { type: 'oauth', access: 'a', refresh: 'r', expires: 1234 },
      'github-copilot': { type: 'oauth', access: 'gho_x', refresh: 'gho_x', expires: 0 },
      opencode: { type: 'api', key: 'k' },
      xai: { type: 'oauth', access: 'a', refresh: 'r', expires: 2345 },
      elsewhere: { type: 'oauth', access: 'a', refresh: 'r', expires: 1234 }
    }

    expect(openCodeExpiry(credentials, 'anthropic')).toBe(1234)
    expect(openCodeExpiry(credentials, 'xai')).toBe(2345)
    expect(openCodeExpiry(credentials, 'github-copilot')).toBeUndefined()
    expect(openCodeExpiry(credentials, 'opencode')).toBeUndefined()
    expect(openCodeExpiry({ opencode: { type: 'oauth', access: 'a', refresh: 'r', expires: 3456 } }, 'opencode')).toBe(
      3456
    )
    expect(openCodeExpiry(credentials, 'elsewhere')).toBeUndefined()
  })

  it.effect(
    "renews 1.x's expired xAI login as OpenCode does, keeping its refresh token where xAI does not rotate it",
    () =>
      Effect.gen(function* () {
        const { fs, source } = yield* operatorHome
        // An access token xAI gives no lifetime for, which expires at its JWT's `exp`.
        const exp = 4_102_444_800
        const payload = Buffer.from(encodeUnknownJsonStringSync({ exp })).toString('base64url')
        const { sent, client } = providers({ access_token: `eyJhbGciOiJSUzI1NiJ9.${payload}.sig` })

        yield* fs.writeFileString(
          source,
          encodeUnknownJsonStringSync({ xai: { type: 'oauth', access: 'old', refresh: 'xai-refresh', expires: 1 } })
        )

        yield* renewOpenCodeLogin('opencode-not-run', source, 'xai').pipe(
          Effect.provideService(HttpClient.HttpClient, client)
        )

        expect(sent).toEqual([
          {
            method: 'POST',
            url: 'https://auth.x.ai/oauth2/token',
            body: 'grant_type=refresh_token&refresh_token=xai-refresh&client_id=b1a00492-073a-47ea-816f-4c329264a828'
          }
        ])
        expect(json(yield* fs.readFileString(source))).toEqual({
          xai: {
            type: 'oauth',
            access: `eyJhbGciOiJSUzI1NiJ9.${payload}.sig`,
            refresh: 'xai-refresh',
            expires: exp * 1000
          }
        })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect("renews 2.x's OpenCode Console login on the server it was made on, keeping its metadata", () =>
    Effect.gen(function* () {
      const { fs, home, source } = yield* operatorHome
      const metadata = { server: 'https://console.opencode.ai', accountID: 'acc_1', orgID: 'org_1' }

      const binary = yield* fakeOpenCode2(home, [
        {
          id: 'cred_console',
          integrationID: 'opencode',
          label: 'Team',
          active: true,
          value: { type: 'oauth', methodID: 'console', access: 'old', refresh: 'console-refresh', expires: 1, metadata }
        }
      ])

      const { sent, client } = providers({ access_token: 'fresh', refresh_token: 'rotated', expires_in: 3600 })

      yield* renewOpenCodeLogin(binary, source, 'opencode').pipe(Effect.provideService(HttpClient.HttpClient, client))

      expect(sent).toEqual([
        {
          method: 'POST',
          url: 'https://opencode.ai/console/auth/device/token',
          body: encodeUnknownJsonStringSync({
            grant_type: 'refresh_token',
            refresh_token: 'console-refresh',
            client_id: 'opencode-cli'
          })
        }
      ])

      const [renewal] = yield* decodeImported(yield* fs.readFileString(`${home}/imported.json`))

      expect(renewal).toMatchObject({
        integrationID: 'opencode',
        value: { type: 'oauth', methodID: 'console', access: 'fresh', refresh: 'rotated', metadata }
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect("keeps the account of 2.x's ChatGPT login, which 2.x exports as metadata.accountID", () =>
    Effect.gen(function* () {
      const { home, source } = yield* operatorHome

      const binary = yield* fakeOpenCode2(home, [
        {
          id: 'cred_chatgpt',
          integrationID: 'openai',
          label: 'OAuth',
          active: true,
          value: {
            type: 'oauth',
            methodID: 'chatgpt-browser',
            access: 'a',
            refresh: 'r',
            expires: 1,
            metadata: { accountID: 'acct_1' }
          }
        }
      ])

      expect(yield* readOpenCodeLogin(binary, source)).toMatchObject({
        credentials: { openai: { type: 'oauth', access: 'a', refresh: 'r', expires: 1, accountId: 'acct_1' } }
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect("keeps the string metadata of 2.x's keys and OAuth logins, such as a Console login's server", () =>
    Effect.gen(function* () {
      const { home, source } = yield* operatorHome
      const metadata = { server: 'https://console.example.com', orgID: 'org_1' }

      const binary = yield* fakeOpenCode2(home, [
        {
          id: 'cred_console',
          integrationID: 'opencode',
          value: { type: 'oauth', access: 'a', refresh: 'r', expires: 1, metadata: { ...metadata, seats: 3 } }
        },
        { id: 'cred_service', integrationID: 'groq', value: { type: 'key', key: 'k', metadata } }
      ])

      expect(yield* readOpenCodeLogin(binary, source)).toMatchObject({
        credentials: {
          opencode: { type: 'oauth', access: 'a', refresh: 'r', expires: 1, metadata },
          groq: { type: 'api', key: 'k', metadata }
        }
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it('sends a Console login to the HTTPS server it was made on, which defaults to opencode.ai', () => {
    const at = (server?: string) =>
      openCodeConsoleHosts({ opencode: { type: 'api', key: 'k', metadata: server === undefined ? {} : { server } } })

    expect(at()).toEqual(['opencode.ai'])
    expect(at('https://console.opencode.ai')).toEqual(['opencode.ai'])
    expect(at('https://console.example.com:8443/team')).toEqual(['console.example.com:8443'])
    expect(at('http://console.example.com')).toEqual([])
    expect(openCodeConsoleHosts({ anthropic: { type: 'api', key: 'k' } })).toEqual([])
  })

  it.effect("renews two providers' logins at once without losing either's rotated refresh token", () =>
    Effect.gen(function* () {
      const { fs, data, source } = yield* operatorHome

      const { sent, client } = providers(
        url => ({
          access_token: url.includes('openai') ? 'openai-fresh' : 'anthropic-fresh',
          refresh_token: url.includes('openai') ? 'openai-rotated' : 'anthropic-rotated',
          expires_in: 3600
        }),
        TestClock.withLive(Effect.sleep(20))
      )

      yield* fs.writeFileString(
        source,
        encodeUnknownJsonStringSync({
          anthropic: { type: 'oauth', access: 'anthropic-old', refresh: 'anthropic-refresh', expires: 1 },
          openai: { type: 'oauth', access: 'openai-old', refresh: 'openai-refresh', expires: 1 }
        })
      )

      yield* Effect.all(
        [
          renewOpenCodeLogin('opencode-not-run', source, 'anthropic', 1),
          renewOpenCodeLogin('opencode-not-run', source, 'openai', 1)
        ],
        { concurrency: 'unbounded' }
      ).pipe(Effect.provideService(HttpClient.HttpClient, client))

      expect(sent).toHaveLength(2)
      expect(json(yield* fs.readFileString(source))).toMatchObject({
        anthropic: { access: 'anthropic-fresh', refresh: 'anthropic-rotated' },
        openai: { access: 'openai-fresh', refresh: 'openai-rotated' }
      })
      // No temporary file is left beside the login.
      expect(yield* fs.readDirectory(data)).toEqual(['auth.json'])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('spends a refresh token once when two Steps find the same login expiring', () =>
    Effect.gen(function* () {
      const { fs, source } = yield* operatorHome

      const { sent, client } = providers(fresh, TestClock.withLive(Effect.sleep(20)))

      yield* fs.writeFileString(
        source,
        encodeUnknownJsonStringSync({
          anthropic: { type: 'oauth', access: 'sk-ant-oat01-old', refresh: 'old-refresh', expires: 1 }
        })
      )

      // Each Step saw the login expire at 1.
      yield* Effect.all(
        [
          renewOpenCodeLogin('opencode-not-run', source, 'anthropic', 1),
          renewOpenCodeLogin('opencode-not-run', source, 'anthropic', 1)
        ],
        { concurrency: 'unbounded' }
      ).pipe(Effect.provideService(HttpClient.HttpClient, client))

      expect(sent).toHaveLength(1)
      expect(json(yield* fs.readFileString(source))).toMatchObject({
        anthropic: { access: 'sk-ant-oat01-fresh', refresh: 'rotated-refresh' }
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect("renews 1.x's expired Anthropic login and saves the rotated refresh token in its auth.json", () =>
    Effect.gen(function* () {
      const { fs, source } = yield* operatorHome
      const { sent, client } = providers(fresh)

      yield* fs.writeFileString(
        source,
        encodeUnknownJsonStringSync({
          anthropic: { type: 'oauth', access: 'sk-ant-oat01-old', refresh: 'old-refresh', expires: 1 },
          opencode: { type: 'api', key: 'kept' }
        })
      )

      yield* renewOpenCodeLogin('opencode-not-run', source, 'anthropic').pipe(
        Effect.provideService(HttpClient.HttpClient, client)
      )

      expect(sent).toEqual([
        {
          method: 'POST',
          url: 'https://platform.claude.com/v1/oauth/token',
          body: encodeUnknownJsonStringSync({
            grant_type: 'refresh_token',
            refresh_token: 'old-refresh',
            client_id: '9d1c250a-e61b-44d9-88ed-5944d1962f5e'
          })
        }
      ])

      const saved = json(yield* fs.readFileString(source))

      expect(saved).toMatchObject({
        anthropic: { type: 'oauth', access: 'sk-ant-oat01-fresh', refresh: 'rotated-refresh' },
        opencode: { type: 'api', key: 'kept' }
      })
      expect(saved).toMatchObject({ anthropic: { expires: expect.any(Number) } })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect("exchanges Copilot's GitHub token for its access token on the host, keeping the GitHub token", () =>
    Effect.gen(function* () {
      const { fs, source } = yield* operatorHome
      // Copilot's tokens expire in seconds since the epoch.
      const later = 4_102_444_800

      const { sent, client } = providers({
        token: 'tid=fresh;proxy-ep=proxy.individual.githubcopilot.com',
        expires_at: later
      })

      yield* fs.writeFileString(
        source,
        encodeUnknownJsonStringSync({
          'github-copilot': { type: 'oauth', access: 'tid=old', refresh: 'gho_github', expires: 1 }
        })
      )

      yield* renewOpenCodeLogin('opencode-not-run', source, 'github-copilot').pipe(
        Effect.provideService(HttpClient.HttpClient, client)
      )

      expect(sent).toMatchObject([
        { method: 'GET', url: 'https://api.github.com/copilot_internal/v2/token', authorization: 'Bearer gho_github' }
      ])
      expect(json(yield* fs.readFileString(source))).toEqual({
        'github-copilot': {
          type: 'oauth',
          access: 'tid=fresh;proxy-ep=proxy.individual.githubcopilot.com',
          refresh: 'gho_github',
          expires: later * 1000
        }
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect("reads 2.x's login from its store and saves a renewal there under a new id, retiring the old one", () =>
    Effect.gen(function* () {
      const { fs, home, data, source } = yield* operatorHome
      const log = `${home}/opencode.log`
      const imported = `${home}/imported.json`
      const binary = `${home}/opencode`

      const stored = [
        {
          id: 'cred_old',
          integrationID: 'anthropic',
          label: 'Work',
          active: true,
          value: {
            type: 'oauth',
            methodID: 'claude-pro',
            access: 'sk-ant-oat01-old',
            refresh: 'old-refresh',
            expires: 1,
            metadata: {}
          }
        },
        { id: 'cred_key', integrationID: 'opencode', label: null, active: true, value: { type: 'key', key: 'zen' } }
      ]

      // 2.x's database beside the auth.json it imported, which is stale.
      yield* fs.writeFileString(`${data}/opencode.db`, '')
      yield* fs.writeFileString(source, '{"anthropic":{"type":"oauth","access":"stale","refresh":"stale","expires":1}}')
      yield* fs.writeFileString(`${home}/stored.json`, encodeUnknownJsonStringSync(stored))
      yield* fs.writeFileString(
        binary,
        [
          '#!/bin/sh',
          `echo "$XDG_DATA_HOME $*" >> '${log}'`,
          `[ "$1 $2" = "auth export" ] && cat '${home}/stored.json'`,
          `[ "$1 $2" = "auth import" ] && cp "$3" '${imported}'`,
          'exit 0'
        ].join('\n')
      )
      yield* fs.chmod(binary, 0o755)

      expect(yield* readOpenCodeLogin(binary, source)).toMatchObject({
        credentials: {
          anthropic: { type: 'oauth', access: 'sk-ant-oat01-old', refresh: 'old-refresh', expires: 1 },
          opencode: { type: 'api', key: 'zen' }
        }
      })

      const { client } = providers(fresh)

      yield* renewOpenCodeLogin(binary, source, 'anthropic').pipe(Effect.provideService(HttpClient.HttpClient, client))

      const [renewal] = yield* decodeImported(yield* fs.readFileString(imported))

      expect(renewal).toMatchObject({
        integrationID: 'anthropic',
        label: 'Work',
        active: true,
        value: { type: 'oauth', methodID: 'claude-pro', access: 'sk-ant-oat01-fresh', refresh: 'rotated-refresh' }
      })
      expect(renewal?.id).not.toBe('cred_old')

      const commands = (yield* fs.readFileString(log)).trim().split('\n')
      const dataHome = `${home}/.local/share`

      expect(commands).toEqual([
        `${dataHome} auth export --standalone`,
        `${dataHome} auth export --standalone`,
        expect.stringMatching(new RegExp(`^${dataHome} auth import \\S+ --standalone$`)),
        `${dataHome} api credential.activate --param credentialID=${renewal?.id} --standalone`,
        `${dataHome} api credential.remove --param credentialID=cred_old --standalone`
      ])
      // The stale auth.json is left as it was.
      expect(yield* fs.readFileString(source)).toContain('stale')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
