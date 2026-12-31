import { describe, expect, it } from '@effect/vitest'
import { decodeJsonStringSync, encodeJsonStringSync } from '@kitman/core/json'
import type { JsonObject } from '@kitman/core/runtime-type'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Queue from 'effect/Queue'
import * as Terminal from 'effect/Terminal'
import { storeAgentCredential, writeAuthStore } from './auth'
import { runEffect } from './commands'
import { writeUserConfig } from './config'
import { generateAgentKeyPair } from './mcp-auth'
import { CodexDeviceSignIn } from './runner-login-command'
import {
  cliTest,
  exists,
  failureMessage,
  fakeFetch,
  jsonBody,
  logged,
  loggedErrors,
  makeDir,
  readText,
  withFetch,
  writeText
} from './test-support'

const apiUrl = 'https://api.kitman.test'

const at = '2026-12-30T08:00:00.000Z'

const setupToken = 'sk-ant-oat01-planted_Setup-Token'

const accessToken = 'sk-ant-oat01-planted_Access-Token'

const runner = (ownership: JsonObject) => ({
  id: 'runner-1',
  workspaceId: 'ws-1',
  agentIdentityId: 'agent-1',
  ownership,
  teamGrantIds: [],
  name: 'laptop',
  status: 'active',
  state: { kind: 'online' },
  credentialStatus: 'active',
  capabilities: { harnesses: [], sandboxBackends: ['host'] },
  labels: [],
  createdAt: at,
  updatedAt: at
})

const mine = { kind: 'personal', ownerUserId: 'user-1' }

/** Kitman with one Runner and the logins recorded for it; it keeps the whole of each request. */
const fakeKitman = ({
  ownership = mine,
  refuses = false
}: { readonly ownership?: JsonObject; readonly refuses?: boolean } = {}) => {
  const requests: string[] = []
  const logins = new Map<string, JsonObject>()

  const fetch = fakeFetch((url, init) => {
    const request = new Request(url, init)
    const route = `${request.method} ${new URL(url).pathname}`
    const sent = jsonBody(init)
    requests.push(
      [route, url, encodeJsonStringSync([...request.headers]), encodeJsonStringSync(sent ?? null)].join('\n')
    )

    if (route === 'GET /v1/me')
      return Response.json({ actorType: 'human', actorId: 'user-1', userId: 'user-1', credentialType: 'session' })

    if (route === 'GET /v1/workspaces/ws-1/runners') return Response.json({ items: [runner(ownership)] })

    if (route === 'GET /v1/runners/runner-1/logins') return Response.json({ items: [...logins.values()] })

    if (route === 'PUT /v1/runners/runner-1/logins/claude') {
      if (refuses) return Response.json({ error: { code: 'internal', message: 'Down' } }, { status: 500 })
      const login = { harness: 'claude', ...sent, acceptedAt: at }
      logins.set('claude', login)

      return Response.json(login)
    }

    if (route === 'DELETE /v1/runners/runner-1/logins/claude')
      return Response.json({ removed: logins.delete('claude') })

    if (route === 'PUT /v1/runners/runner-1/logins/codex') {
      if (refuses) return Response.json({ error: { code: 'internal', message: 'Down' } }, { status: 500 })
      const login = { harness: 'codex', ...sent, acceptedAt: at }
      logins.set('codex', login)

      return Response.json(login)
    }

    if (route === 'DELETE /v1/runners/runner-1/logins/codex') return Response.json({ removed: logins.delete('codex') })

    return Response.json({ error: { code: 'not_found', message: 'Not found' } }, { status: 404 })
  })

  return { fetch, logins, requests, routes: () => requests.map(request => request.split('\n')[0]) }
}

/** A person at a terminal who types `answer` to the question, then pastes `login`; it keeps what the terminal showed. */
const person = (answer: string, login = '') => {
  const shown: string[] = []

  const key = (character: string) => ({
    input: Option.some(character),
    key: { name: character === '\r' ? 'return' : character, ctrl: false, meta: false, shift: false }
  })

  const terminal = Terminal.make({
    columns: Effect.succeed(80),
    rows: Effect.succeed(24),
    size: Effect.die('not resized'),
    readInput: Effect.gen(function* () {
      const typed = yield* Queue.make<Terminal.UserInput>()
      yield* Queue.offerAll(typed, [...login.split(''), '\r'].map(key))

      return typed
    }),
    readLine: Effect.succeed(answer),
    display: text => Effect.sync(() => void shown.push(text))
  })

  return { terminal, shown }
}

const login = (
  args: readonly string[],
  kitman: ReturnType<typeof fakeKitman>,
  { terminal }: ReturnType<typeof person> = person('no')
) =>
  runEffect(['runner', 'login', ...args, '--api-url', apiUrl]).pipe(
    withFetch(kitman.fetch),
    Effect.provideService(Terminal.Terminal, terminal)
  )

/** Signed in as its owner, on the machine that runs the Runner. */
const onItsMachine = Effect.gen(function* () {
  yield* writeAuthStore({ sessions: { [apiUrl]: { accessToken: 'session' } } })
  yield* writeUserConfig({ apiUrl, activeWorkspaceId: 'ws-1' })
  const keys = yield* generateAgentKeyPair
  yield* storeAgentCredential(apiUrl, 'herdr-runner:runner-1', { agentId: 'agent-1', hostId: 'host-1', ...keys })
})

const fileIn = (home: string) => `${home}/.kitman/runner/data/logins/runner-1/claude.json`

const codexFileIn = (home: string) => `${home}/.kitman/runner/data/logins/runner-1.codex/auth.json`

const codexLogin = {
  auth_mode: 'chatgpt' as const,
  OPENAI_API_KEY: null,
  tokens: {
    id_token: 'planted-codex-id-token-0123456789',
    access_token: 'planted-codex-access-token-0123456789',
    refresh_token: 'planted-codex-refresh-token-0123456789',
    account_id: 'fake-account'
  },
  last_refresh: '2026-12-30T08:00:00Z'
}

describe('kitman runner login', () => {
  it.live("puts a setup token in a file only the Runner's user reads, and in no request to Kitman", () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* onItsMachine
        const kitman = fakeKitman()
        const owner = person('yes', setupToken)

        yield* login(['add', 'claude', 'laptop'], kitman, owner)

        const fs = yield* FileSystem.FileSystem
        const file = fileIn(home)
        expect(decodeJsonStringSync(yield* readText(file))).toEqual({ kind: 'setup_token', token: setupToken })
        expect((yield* fs.stat(file)).mode & 0o777).toBe(0o600)
        expect((yield* fs.stat(`${home}/.kitman/runner/data/logins/runner-1`)).mode & 0o777).toBe(0o700)

        expect(kitman.logins.get('claude')).toEqual({ harness: 'claude', kind: 'setup_token', acceptedAt: at })
        expect(kitman.requests.join('\n')).not.toContain(setupToken)
        expect([yield* logged, yield* loggedErrors, ...owner.shown].join('\n')).not.toContain(setupToken)
      })
    )
  )

  it.live('says what the login risks before it asks', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* onItsMachine
        yield* login(['add', 'claude', 'laptop'], fakeKitman())

        const said = yield* logged
        expect(said).toContain('can read the login, and could send it to any address on the list')
        expect(said).toContain('could use your subscription until you revoke')
        expect(said).toContain('nothing else of Kitman or of this computer')
        expect(said).toContain('claude setup-token')
      })
    )
  )

  it.live('stores nothing without a yes', () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* onItsMachine

        for (const answer of ['no', '', 'yess']) {
          const kitman = fakeKitman()
          yield* login(['add', 'claude', 'laptop'], kitman, person(answer, setupToken))

          expect(yield* exists(fileIn(home))).toBe(false)
          expect(kitman.logins.size).toBe(0)
          expect(kitman.routes().filter(route => !route?.startsWith('GET '))).toEqual([])
        }

        expect(yield* logged).toContain('Nothing stored')
      })
    )
  )

  it.live('refuses a shared Runner before it asks anything, and names API keys', () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* onItsMachine
        const owner = person('yes', setupToken)

        for (const ownership of [
          { kind: 'workspace', teamAccess: 'all' },
          { kind: 'team', teamId: 'team-1' }
        ]) {
          const kitman = fakeKitman({ ownership })
          expect(yield* failureMessage(login(['add', 'claude', 'laptop'], kitman, owner))).toMatch(
            /shared Runner.*API keys.*ANTHROPIC_API_KEY/u
          )
          expect(kitman.logins.size).toBe(0)
        }

        expect(owner.shown).toEqual([])
        expect(yield* exists(fileIn(home))).toBe(false)
      })
    )
  )

  it.live("remove deletes the file and Kitman's record, and says how to revoke the login", () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* onItsMachine
        const kitman = fakeKitman()
        yield* login(['add', 'claude', 'laptop'], kitman, person('y', setupToken))
        expect(yield* exists(fileIn(home))).toBe(true)

        yield* login(['remove', 'claude', 'laptop'], kitman)

        expect(yield* exists(fileIn(home))).toBe(false)
        expect(kitman.logins.size).toBe(0)
        expect(yield* logged).toContain('until you revoke it at Anthropic: on claude.ai, open Settings > Account')

        yield* login(['remove', 'claude', 'laptop'], kitman)
        expect(yield* logged).toContain('Runner runner-1 has no Claude login')
      })
    )
  )

  it.live('remove deletes the file of a Runner Kitman no longer has, by its id', () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* onItsMachine
        const gone = `${home}/.kitman/runner/data/logins/gone-runner`
        yield* makeDir(gone, { recursive: true })
        yield* writeText(`${gone}/claude.json`, '{}')

        yield* login(['remove', 'claude', 'gone-runner'], fakeKitman())

        expect(yield* exists(`${gone}/claude.json`)).toBe(false)
      })
    )
  )

  it.live('list shows the kind and date, and says when the file and the record disagree', () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* onItsMachine
        const kitman = fakeKitman()
        yield* login(['add', 'claude', 'laptop'], kitman, person('yes', setupToken))
        const before = (yield* logged).length

        yield* login(['list', 'laptop'], kitman)
        expect((yield* logged).slice(before)).toMatch(/claude +setup_token +2026-12-30T08:00:00\.000Z/u)
        expect(yield* loggedErrors).toBe('')

        kitman.logins.clear()
        yield* login(['list', 'laptop'], kitman)
        expect(yield* loggedErrors).toContain('Kitman has no record of')

        yield* login(['add', 'claude', 'laptop'], kitman, person('yes', setupToken))
        yield* Effect.flatMap(FileSystem.FileSystem, fs => fs.remove(fileIn(home)))
        yield* login(['list', 'laptop'], kitman)
        expect(yield* loggedErrors).toContain('is gone from this machine')
      })
    )
  )

  it.live("takes a normal login from Claude Code's file, without the MCP tokens beside it", () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* onItsMachine
        const kitman = fakeKitman()
        const claudeAiOauth = { accessToken, refreshToken: 'planted-refresh', expiresAt: 1, scopes: ['user:inference'] }
        const credentials = `${home}/.credentials.json`
        yield* writeText(
          credentials,
          encodeJsonStringSync({ claudeAiOauth, mcpOAuth: { mail: { accessToken: 'planted-mail' } } })
        )

        yield* login(['add', 'claude', 'laptop', '--login-file', credentials], kitman, person('yes'))

        expect(decodeJsonStringSync(yield* readText(fileIn(home)))).toEqual({ kind: 'normal', claudeAiOauth })
        expect(kitman.logins.get('claude')).toMatchObject({ kind: 'normal' })
        expect(kitman.requests.join('\n')).not.toMatch(/planted/u)
      })
    )
  )

  it.live('keeps the login it had when Kitman does not record the new one', () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* onItsMachine

        const add = (kitman: ReturnType<typeof fakeKitman>, token: string) =>
          login(['add', 'claude', 'laptop'], kitman, person('yes', token))

        expect(yield* failureMessage(add(fakeKitman({ refuses: true }), setupToken))).toBeDefined()
        expect(yield* exists(fileIn(home))).toBe(false)

        yield* add(fakeKitman(), setupToken)
        expect(yield* failureMessage(add(fakeKitman({ refuses: true }), accessToken))).toBeDefined()
        expect(decodeJsonStringSync(yield* readText(fileIn(home)))).toEqual({ kind: 'setup_token', token: setupToken })
      })
    )
  )

  it.live('refuses what is no Claude login, and never repeats it', () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* onItsMachine
        const kitman = fakeKitman()

        for (const [given, message] of [
          ['', 'No login was given'],
          ['planted-nonsense', 'That is no Claude login'],
          ['{"claudeAiOauth":{"planted":1}}', 'That is no Claude login'],
          ['sk-ant-api03-planted', 'That is an API key']
        ] as const) {
          const refused = yield* failureMessage(login(['add', 'claude', 'laptop'], kitman, person('yes', given)))
          expect(refused).toContain(message)
          expect(refused).not.toContain('planted')
        }

        for (const args of [
          ['add', 'claude', setupToken],
          ['add', setupToken],
          ['add', 'claude', 'laptop', setupToken],
          ['add', 'pi', 'laptop']
        ]) {
          const refused = yield* failureMessage(login(args, kitman, person('yes', setupToken)))
          expect(refused).toContain('never takes the login itself as an argument')
          expect(refused).not.toContain('planted')
        }

        const misplaced = login(['add', 'claude', 'laptop', '--login-file', setupToken], kitman, person('yes'))
        expect(yield* failureMessage(misplaced)).toBe('The file --login-file names cannot be read')

        expect(kitman.logins.size).toBe(0)
        expect(yield* exists(fileIn(home))).toBe(false)
      })
    )
  )

  it.live("refuses another person's Runner, and one another machine runs", () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* onItsMachine
        const theirs = fakeKitman({ ownership: { kind: 'personal', ownerUserId: 'user-2' } })

        const add = (kitman: ReturnType<typeof fakeKitman>) =>
          failureMessage(login(['add', 'claude', 'laptop'], kitman, person('yes', setupToken)))

        expect(yield* add(theirs)).toBe("Only laptop's owner can put a login on it")

        yield* writeAuthStore({ sessions: { [apiUrl]: { accessToken: 'session' } } })
        expect(yield* add(fakeKitman())).toContain('This machine does not run laptop')
        expect(yield* exists(fileIn(home))).toBe(false)
      })
    )
  )

  it.live(
    "adds a Codex login from the throwaway Environment sign-in without reading or changing the owner's daily ~/.codex/auth.json",
    () =>
      cliTest(home =>
        Effect.gen(function* () {
          yield* onItsMachine
          const fs = yield* FileSystem.FileSystem
          const dailyDir = `${home}/.codex`
          const dailyFile = `${dailyDir}/auth.json`

          const dailyContent = encodeJsonStringSync({
            auth_mode: 'chatgpt',
            tokens: {
              access_token: 'daily-owner-access-token-never-copy',
              refresh_token: 'daily-owner-refresh-token-never-copy'
            }
          })

          yield* makeDir(dailyDir, { recursive: true })
          yield* writeText(dailyFile, dailyContent)
          const beforeStat = yield* fs.stat(dailyFile)
          // Make the daily file unreadable so any read attempt would fail immediately.
          yield* fs.chmod(dailyFile, 0o000)

          let signInCalls = 0
          const kitman = fakeKitman()
          const owner = person('yes')

          yield* login(['add', 'codex', 'laptop'], kitman, owner).pipe(
            Effect.provideService(CodexDeviceSignIn, () =>
              Effect.sync(() => {
                signInCalls += 1

                return codexLogin
              })
            )
          )

          expect(signInCalls).toBe(1)
          const saved = codexFileIn(home)
          expect(decodeJsonStringSync(yield* readText(saved))).toEqual(codexLogin)
          expect((yield* fs.stat(saved)).mode & 0o777).toBe(0o600)
          expect((yield* fs.stat(`${home}/.kitman/runner/data/logins/runner-1.codex`)).mode & 0o777).toBe(0o700)
          expect(kitman.logins.get('codex')).toEqual({ harness: 'codex', kind: 'normal', acceptedAt: at })

          const said = yield* logged
          expect(said).toContain('api.connectors.read')
          expect(said).toContain('api.connectors.invoke')
          expect(said).toContain('Google Drive or Slack')
          expect(said).toContain('throwaway Environment')
          expect(said).toContain('neither read nor copied')
          expect(said).toContain('one Codex Step on this login at a time')
          expect(kitman.requests.join('\n')).not.toContain('planted-codex')
          expect(kitman.requests.join('\n')).not.toContain('daily-owner')
          expect([said, yield* loggedErrors, ...owner.shown].join('\n')).not.toContain('planted-codex')

          // Daily file remained untouched.
          yield* fs.chmod(dailyFile, 0o600)
          expect(yield* readText(dailyFile)).toBe(dailyContent)
          const afterStat = yield* fs.stat(dailyFile)
          expect(afterStat.mtime).toEqual(beforeStat.mtime)

          // Refuses --login-file for codex.
          const withFile = yield* failureMessage(
            login(['add', 'codex', 'laptop', '--login-file', dailyFile], kitman, person('yes'))
          )

          expect(withFile).toContain('does not take --login-file')

          // Remove deletes the isolated Codex file, its empty directory, and Kitman's record.
          yield* login(['remove', 'codex', 'laptop'], kitman)
          expect(yield* exists(saved)).toBe(false)
          expect(yield* exists(`${home}/.kitman/runner/data/logins/runner-1.codex`)).toBe(false)
          expect(kitman.logins.has('codex')).toBe(false)
          expect(yield* logged).toContain('chatgpt.com')
        })
      )
  )

  it.live('stores no Codex login without a yes and never starts the throwaway sign-in', () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* onItsMachine
        let signInCalls = 0
        const kitman = fakeKitman()

        yield* login(['add', 'codex', 'laptop'], kitman, person('no')).pipe(
          Effect.provideService(CodexDeviceSignIn, () =>
            Effect.sync(() => {
              signInCalls += 1

              return codexLogin
            })
          )
        )

        expect(signInCalls).toBe(0)
        expect(yield* exists(codexFileIn(home))).toBe(false)
        expect(kitman.logins.size).toBe(0)
      })
    )
  )
})
