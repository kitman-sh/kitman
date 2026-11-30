import * as BunServices from '@effect/platform-bun/BunServices'
import { runnerAgentSandboxPolicy } from '@kitman/core'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as FileSystem from 'effect/FileSystem'
import * as Fiber from 'effect/Fiber'
import * as Logger from 'effect/Logger'
import * as Scope from 'effect/Scope'
import * as TestClock from 'effect/testing/TestClock'
import { harnessAdapter, resolveHarnessLaunch, sandboxedLaunch } from './harness-adapters'
import { carriedLoginHosts, stepSandboxPolicy, withCopyableLogin, writeHarnessFiles } from './agent-step-attempt'
import { runCommand, runProcess } from './command'
import { agentStepSandboxPolicy } from './herdr-executor'
import { makeRealWork } from './real-work.test-support'
import { srtSettings } from './srt-sandbox'
import { decideSecretRequest, type SecretRegistry, type SecretRegistryEntry } from './secret-proxy'
import * as HttpClient from 'effect/http/HttpClient'
import * as HttpClientResponse from 'effect/http/HttpClientResponse'
import { secretReferencesIn } from '@kitman/core/secret'
import { decodeJsonStringOption, encodeUnknownJsonStringSync } from '@kitman/core/json'
import type { JsonValue } from '@kitman/core/runtime-type'
import * as Option from 'effect/Option'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- asks whether this machine has OpenCode 2.x, at collection
import { execFileSync } from 'node:child_process'
import * as Schema from 'effect/Schema'

/** OpenCode 2.x, where the machine has it, which a test runs on its own store. */
const realOpenCode2 = (() => {
  try {
    return /\bv?2\./.test(execFileSync('opencode', ['--version'], { encoding: 'utf8', timeout: 30_000 }))
  } catch {
    return false
  }
})()

/** A stand-in for OpenCode 2.x whose store, beside the operator's `auth.json`, exports `stored` and takes each import. */
const openCode2Exporting = (home: string, stored: JsonValue) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const binary = `${home}/opencode`

    yield* fs.makeDirectory(`${home}/.local/share/opencode`, { recursive: true })
    yield* fs.writeFileString(`${home}/.local/share/opencode/opencode.db`, '')
    yield* fs.writeFileString(`${home}/stored.json`, encodeUnknownJsonStringSync(stored))
    yield* fs.writeFileString(
      binary,
      [
        '#!/bin/sh',
        `echo "$*" >> '${home}/opencode.log'`,
        `[ "$1 $2" = "auth export" ] && cat '${home}/stored.json'`,
        `[ "$1 $2" = "auth import" ] && cp "$3" '${home}/stored.json'`,
        'exit 0'
      ].join('\n')
    )
    yield* fs.chmod(binary, 0o755)

    return binary
  })

/** Holds a Step's logins by `secret://runner/<name>`, recording each token value the proxy would be given. */
const holding = (held: string[], registry: Record<string, SecretRegistryEntry> = {}) => ({
  reference: (name: string) => `secret://runner/${name}`,
  hold: (tokens: SecretRegistry) =>
    Effect.sync(() => {
      Object.assign(registry, tokens)
      held.push(...Object.values(tokens).map(entry => entry.value))
    })
})

/** Waits in real time until the file calls and processes `work` counts have finished, so a stopped clock moves past none. */
const settled = (work: ReturnType<typeof makeRealWork>) =>
  Effect.gen(function* () {
    do yield* TestClock.withLive(Effect.sleep(20))
    while (work.running() > 0)
  })

describe("a Pi attempt's agent directory", () => {
  const oneMinute = 60_000

  const prepared = (
    carryOperatorFiles: boolean,
    options: {
      readonly refreshFails?: boolean
      readonly expires?: number
      readonly renewedExpires?: number
      /** Commands the stand-in pi runs before it saves. */
      readonly beforeSaving?: string
      /** Commands the stand-in pi runs after it saves. */
      readonly afterSaving?: string
      /** The Step's scope, for a test that ends the Step; the operator's files outlive it. */
      readonly step?: Scope.Scope
    } = {}
  ) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-operator-' })
      const configDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-harness-' })
      const adapter = harnessAdapter('pi')

      if (adapter === undefined) return expect.unreachable()

      yield* fs.makeDirectory(`${home}/.pi/agent/skills/review`, { recursive: true })
      yield* fs.writeFileString(
        `${home}/.pi/agent/auth.json`,
        `{"subscription":{"type":"oauth","access":"old","refresh":"operator-refresh","expires":${options.expires ?? 1}},"keyed":{"type":"api_key","key":"k"}}`
      )
      yield* fs.writeFileString(`${home}/.pi/agent/models-store.json`, '{"models":[]}')
      yield* fs.writeFileString(`${home}/.pi/agent/mcp.json`, '{"mcpServers":{"operator":{}}}')
      yield* fs.writeFileString(
        `${home}/.pi/agent/settings.json`,
        '{"defaultProvider":"p","defaultModel":"m","httpProxy":"proxy","packages":["operator-extension"],"extensions":["x"]}'
      )

      // Stands in for the operator's pi: refreshes, as it would under its lock, in the directory it is told.
      const pi = `${home}/pi`
      yield* fs.writeFileString(
        pi,
        [
          '#!/bin/sh',
          'echo "$@" >> "$PI_CODING_AGENT_DIR/refreshes"',
          `[ -n "${options.refreshFails ? 'fail' : ''}" ] && exit 1`,
          options.beforeSaving ?? '',
          `sed -i 's/"old"/"fresh"/; s/operator-refresh/rotated/; s/"expires":[0-9]*/"expires":${options.renewedExpires ?? options.expires ?? 1}/' "$PI_CODING_AGENT_DIR/auth.json"`,
          options.afterSaving ?? ''
        ].join('\n')
      )
      yield* fs.chmod(pi, 0o755)

      const launch = resolveHarnessLaunch({
        adapter: { ...adapter, binary: pi },
        mcp: { command: 'kitman', args: ['mcp'], environment: [] },
        configDir,
        home
      })

      const work = makeRealWork()
      const written = work.of(writeHarnessFiles({ launch, configDir, carryOperatorFiles }))

      yield* options.step === undefined ? written : Scope.provide(written, options.step)

      return { fs, home, configDir, directory: `${configDir}/agent`, work }
    })

  it.effect.each([
    ['2.x, whose help lists --standalone', '  --standalone   Run with a private server', '--standalone --auto'],
    ['1.x, which refuses it', '  --port   port to listen on', '--auto']
  ])('starts OpenCode %s with the arguments it takes', ([, help, argv]) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-opencode-' })
      const binary = `${directory}/opencode`
      const opencode = harnessAdapter('opencode')

      if (opencode === undefined) throw new Error('missing opencode')
      yield* fs.writeFileString(binary, `#!/bin/sh\nif [ "$1" = --help ]; then echo '${help}'; else echo "$@"; fi\n`)
      yield* fs.chmod(binary, 0o755)

      const launch = resolveHarnessLaunch({
        adapter: opencode,
        mcp: { command: 'kitman', args: ['mcp'], environment: [] },
        configDir: directory
      })

      const [flag = '', script = ''] = launch.args
      const ran = yield* runCommand(launch.binary, [flag, script, binary, '--auto'])

      expect(ran.trim()).toBe(argv)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect("copies a sandboxed OpenCode's login into its data directory, and not into a container", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      const configDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-config-' })
      const opencode = harnessAdapter('opencode')

      if (opencode === undefined) throw new Error('missing opencode')
      yield* fs.makeDirectory(`${home}/.local/share/opencode`, { recursive: true })
      yield* fs.writeFileString(`${home}/.local/share/opencode/auth.json`, '{"provider":{}}')

      const launch = sandboxedLaunch(
        resolveHarnessLaunch({
          adapter: opencode,
          mcp: { command: 'kitman', args: ['mcp'], environment: [] },
          configDir,
          home
        }),
        'srt'
      )

      const copy = `${configDir}/data/opencode/auth.json`

      const operatorConfig = `${home}/.config/opencode`

      yield* writeHarnessFiles({ launch, configDir, carryOperatorFiles: false })
      expect(yield* fs.exists(copy)).toBe(false)
      expect(yield* fs.exists(operatorConfig)).toBe(false)

      yield* writeHarnessFiles({ launch, configDir, carryOperatorFiles: true })
      expect(yield* fs.readFileString(copy)).toBe('{"provider":{}}')
      expect(yield* fs.exists(operatorConfig)).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect("gives Antigravity a home of its own that links the operator's entries but their Antigravity's", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      const configDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-harness-' })
      const antigravity = harnessAdapter('antigravity')

      if (antigravity === undefined) throw new Error('missing antigravity')
      yield* fs.makeDirectory(`${home}/.gemini/antigravity-cli/cache`, { recursive: true })
      yield* fs.writeFileString(`${home}/.gemini/antigravity-cli/cache/onboarding.json`, '{"onboardingComplete":true}')
      yield* fs.makeDirectory(`${home}/.agents/skills/mine`, { recursive: true })
      yield* fs.writeFileString(`${home}/.gitconfig`, '[user]\n')

      const launch = resolveHarnessLaunch({
        adapter: antigravity,
        mcp: { command: 'kitman', args: ['mcp', 'run'], environment: [] },
        configDir,
        home
      })

      yield* writeHarnessFiles({ launch, configDir, carryOperatorFiles: true })

      expect(yield* fs.readLink(`${configDir}/.gitconfig`)).toBe(`${home}/.gitconfig`)
      expect(yield* fs.exists(`${configDir}/.agents/skills/mine`)).toBe(false)
      expect(yield* fs.readFileString(`${configDir}/.gemini/antigravity-cli/cache/onboarding.json`)).toBe(
        '{"onboardingComplete":true}'
      )
      expect(yield* fs.readFileString(`${configDir}/.gemini/config/mcp_config.json`)).toContain('"kitman"')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect("holds the operator's login, what it kept of their settings and Kitman's servers, and nothing else", () =>
    Effect.gen(function* () {
      const { fs, directory } = yield* prepared(true)

      expect((yield* fs.readDirectory(directory)).toSorted()).toEqual([
        'auth.json',
        'mcp.json',
        'models-store.json',
        'settings.json'
      ])
      expect(yield* fs.readFileString(`${directory}/models-store.json`)).toBe('{"models":[]}')
      expect(yield* fs.readFileString(`${directory}/settings.json`)).toBe(
        '{"defaultProvider":"p","defaultModel":"m","httpProxy":"proxy"}'
      )
      expect(yield* fs.readFileString(`${directory}/mcp.json`)).not.toContain('operator')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect("refreshes the operator's OAuth login on the host, and gives the Step no refresh token", () =>
    Effect.gen(function* () {
      const { fs, home, directory } = yield* prepared(true)
      const operator = `${home}/.pi/agent`

      expect(yield* fs.readFileString(`${operator}/refreshes`)).toBe(
        'auth print-bearer-token --min-expiry 15m --provider subscription\n'
      )
      expect(yield* fs.readFileString(`${operator}/auth.json`)).toContain('rotated')
      expect(yield* fs.readFileString(`${directory}/auth.json`)).toBe(
        '{"subscription":{"type":"oauth","access":"fresh","refresh":"","expires":1},"keyed":{"type":"api_key","key":"k"}}'
      )
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect("keeps the Step's login outside the agent's config directory and the operator's", () =>
    Effect.gen(function* () {
      const { fs, home, configDir, directory } = yield* prepared(true)
      const login = yield* fs.readLink(`${directory}/auth.json`)

      expect(login).toMatch(/\/kitman-login-[^/]+\/auth\.json$/u)
      expect(login.startsWith(`${configDir}/`)).toBe(false)
      expect(login.startsWith(`${home}/`)).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  /** Real time, for the subprocess a renewal runs; the test's clock is stopped. */
  const wall = (ms: number) => TestClock.withLive(Effect.sleep(ms))

  type Prepared = Effect.Success<ReturnType<typeof prepared>>

  /** Moves the clock on by `step` and waits for the file calls and renewal that starts to finish. */
  const advance = ({ work }: Pick<Prepared, 'work'>, step: '10 seconds' | '1 minute') =>
    Effect.gen(function* () {
      yield* TestClock.adjust(step)
      yield* settled(work)
    })

  /** Moves the clock on until `file` holds `text`, in steps shorter than the 30 seconds a renewal may take. */
  const untilFileHolds = (pi: Pick<Prepared, 'fs' | 'work'>, file: string, text: string) =>
    Effect.gen(function* () {
      for (let tries = 0; tries < 1200; tries += 1) {
        if ((yield* pi.fs.readFileString(file)).includes(text)) return true
        yield* advance(pi, '10 seconds')
      }

      return false
    })

  it.effect('renews the login while the Step runs, once its token is near expiry', () =>
    Effect.gen(function* () {
      const { fs, home, directory, work } = yield* prepared(true, { expires: 17 * oneMinute })
      const login = yield* fs.readLink(`${directory}/auth.json`)

      expect(yield* fs.exists(`${home}/.pi/agent/refreshes`)).toBe(false)
      expect(yield* fs.readFileString(login)).toContain('"access":"old"')

      yield* advance({ work }, '1 minute')
      yield* advance({ work }, '1 minute')
      expect(yield* fs.exists(`${home}/.pi/agent/refreshes`)).toBe(false)

      expect(yield* untilFileHolds({ fs, work }, login, '"access":"fresh"')).toBe(true)
      expect(yield* fs.readFileString(login)).not.toContain('rotated')
      expect(yield* fs.readDirectory(login.slice(0, login.lastIndexOf('/')))).toEqual(['auth.json'])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect("takes up a token the operator's own Pi renewed", () =>
    Effect.gen(function* () {
      const { fs, home, directory, work } = yield* prepared(true, { expires: 600 * oneMinute })
      const login = yield* fs.readLink(`${directory}/auth.json`)
      const operator = `${home}/.pi/agent/auth.json`

      yield* fs.writeFileString(
        operator,
        (yield* fs.readFileString(operator)).replace('"old"', '"theirs"').replace('operator-refresh', 'rotated')
      )

      expect(yield* untilFileHolds({ fs, work }, login, '"access":"theirs"')).toBe(true)
      expect(yield* fs.readFileString(login)).not.toContain('rotated')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('leaves the Step its login when a renewal fails, and tries again', () =>
    Effect.gen(function* () {
      const { fs, home, directory, work } = yield* prepared(true, { refreshFails: true })
      const login = yield* fs.readLink(`${directory}/auth.json`)
      const refreshes = `${home}/.pi/agent/refreshes`

      expect(yield* untilFileHolds({ fs, work }, refreshes, 'subscription\nauth')).toBe(true)
      expect(yield* fs.readFileString(login)).toContain('"access":"old"')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  /**
   * Moves the clock on until a renewal starts, in steps shorter than the 30 seconds it may take, and then waits for the
   * stand-in pi to write `refreshing`.
   */
  const untilRefreshing = ({ fs, home, work }: Prepared) =>
    Effect.gen(function* () {
      while (work.spawned() === 0) {
        yield* TestClock.adjust('10 seconds')
        yield* wall(10)
      }

      while (!(yield* fs.exists(`${home}/.pi/agent/refreshing`))) yield* wall(10)
    })

  const refreshing = 'touch "$PI_CODING_AGENT_DIR/refreshing"'

  it.effect('lets a renewal finish saving when the Step ends during it', () =>
    Effect.gen(function* () {
      const step = yield* Scope.make()

      const pi = yield* prepared(true, {
        expires: 17 * oneMinute,
        beforeSaving: `${refreshing}; sleep 0.3`,
        step
      })

      yield* untilRefreshing(pi)
      yield* Scope.close(step, Exit.void)

      expect(yield* pi.fs.readFileString(`${pi.home}/.pi/agent/auth.json`)).toContain('rotated')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('does not wait past the timeout for a renewal that hangs when the Step ends', () =>
    Effect.gen(function* () {
      const step = yield* Scope.make()

      const pi = yield* prepared(true, {
        expires: 17 * oneMinute,
        beforeSaving: `${refreshing}; exec sleep 60`,
        step
      })

      yield* untilRefreshing(pi)
      const closing = yield* Effect.forkChild(Scope.close(step, Exit.void))

      yield* TestClock.adjust('30 seconds')
      // Waiting out the renewal's 60 seconds would run past this file's test timeout.
      yield* Fiber.join(closing)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  const warnings = (logged: unknown[]) => logged.flat().filter(message => message === 'harness_login_near_expiry')

  const logTo = (logged: unknown[]) =>
    Effect.provideService(Logger.CurrentLoggers, new Set([Logger.make(({ message }) => void logged.push(message))]))

  it.effect('counts a token Pi saved as renewed, though it exits non-zero for a short lifetime', () => {
    const logged: unknown[] = []

    return Effect.gen(function* () {
      const { fs, directory } = yield* prepared(true, {
        expires: oneMinute,
        renewedExpires: 10 * oneMinute,
        afterSaving: 'exit 1'
      })

      expect(yield* fs.readFileString(`${directory}/auth.json`)).toContain('"access":"fresh"')
      expect(warnings(logged)).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer), logTo(logged))
  })

  const refreshCount = (fs: FileSystem.FileSystem, home: string) =>
    Effect.map(fs.readFileString(`${home}/.pi/agent/refreshes`), text => text.trim().split('\n').length)

  /** Moves the clock on a minute at a time, expecting as many tries after each as `triedBy` says, launch's included. */
  const passMinutes = (pi: Pick<Prepared, 'fs' | 'home' | 'work'>, triedBy: readonly number[]) =>
    Effect.gen(function* () {
      for (const tries of triedBy) {
        yield* advance(pi, '1 minute')
        expect(yield* refreshCount(pi.fs, pi.home)).toBe(tries)
      }
    })

  it.effect('tries an expired login that will not renew less and less often', () => {
    const logged: unknown[] = []

    return Effect.gen(function* () {
      yield* TestClock.adjust('1 hour')
      const { fs, home, work } = yield* prepared(true, { refreshFails: true })

      // Tries at launch, then 2, 6 and 14 minutes on.
      yield* passMinutes({ fs, home, work }, [1, 2, 2, 2, 2, 3, 3, 3, 3, 3, 3, 3, 3, 4, 4])

      expect(warnings(logged)).toHaveLength(4)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer), logTo(logged))
  })

  it.effect('tries every minute while the failing token is still valid', () =>
    Effect.gen(function* () {
      const { fs, home, work } = yield* prepared(true, { refreshFails: true, expires: 10 * oneMinute })

      yield* passMinutes({ fs, home, work }, [2, 3, 4, 5, 6])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('still starts the Step on the login it has when the refresh fails', () =>
    Effect.gen(function* () {
      const { fs, directory } = yield* prepared(true, { refreshFails: true })
      const login = yield* fs.readFileString(`${directory}/auth.json`)

      expect(login).toContain('"access":"old"')
      expect(login).not.toContain('operator-refresh')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect("carries none of the operator's files where the Harness does not run on their filesystem", () =>
    Effect.gen(function* () {
      const { fs, home, directory } = yield* prepared(false)

      expect((yield* fs.readDirectory(directory)).toSorted()).toEqual(['mcp.json'])
      expect(yield* fs.readFileString(`${directory}/mcp.json`)).not.toContain('operator')
      expect(yield* fs.exists(`${home}/.pi/agent/refreshes`)).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

describe("a Step's logins held by reference", () => {
  const farOff = 4_102_444_800_000

  /** An unsigned ChatGPT access token's header and claims, which name its account. */
  const chatgptJwt = (accountId: string) =>
    [
      Buffer.from('{"alg":"RS256"}'),
      Buffer.from(encodeUnknownJsonStringSync({ 'https://api.openai.com/auth': { chatgpt_account_id: accountId } }))
    ]
      .map(part => part.toString('base64url'))
      .join('.')

  const Credential = Schema.Struct({
    type: Schema.optionalKey(Schema.String),
    access: Schema.optionalKey(Schema.String),
    refresh: Schema.optionalKey(Schema.String),
    key: Schema.optionalKey(Schema.String),
    expires: Schema.optionalKey(Schema.Finite),
    env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    metadata: Schema.optionalKey(Schema.Record(Schema.String, Schema.String))
  })

  const decodeLogin = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Record(Schema.String, Credential)))

  const Headers = Schema.Record(Schema.String, Schema.String)

  const decodeProviders = Schema.decodeUnknownEffect(
    Schema.fromJsonString(
      Schema.Struct({
        providers: Schema.Record(
          Schema.String,
          Schema.Struct({
            apiKey: Schema.optionalKey(Schema.String),
            headers: Schema.optionalKey(Headers),
            models: Schema.optionalKey(
              Schema.Array(
                Schema.Struct({ apiKey: Schema.optionalKey(Schema.String), headers: Schema.optionalKey(Headers) })
              )
            ),
            modelOverrides: Schema.optionalKey(
              Schema.Record(Schema.String, Schema.Struct({ headers: Schema.optionalKey(Headers) }))
            )
          })
        )
      })
    )
  )

  /** Every file the agent can read under `directory`, following the links to its logins. */
  const readable = (directory: string) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const texts: Record<string, string> = {}

      for (const file of yield* fs.readDirectory(directory, { recursive: true }))
        if ((yield* fs.stat(`${directory}/${file}`)).type === 'File')
          texts[file] = yield* fs.readFileString(`${directory}/${file}`)

      return texts
    })

  /** The launch as production resolves it, with `binary` in place of the Harness's installed one. */
  const launched = (harness: string, home: string, configDir: string, binary?: string) => {
    const adapter = harnessAdapter(harness)

    if (adapter === undefined) throw new Error(`missing ${harness}`)

    return sandboxedLaunch(
      resolveHarnessLaunch({
        adapter: binary === undefined ? adapter : { ...adapter, binary },
        mcp: { command: 'kitman', args: ['mcp'], environment: [] },
        configDir,
        home
      }),
      'srt'
    )
  }

  it.effect(
    "gives Pi placeholders its providers' tokens and keys stand behind, each only for its provider's hosts",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-operator-' })
        const configDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-harness-' })
        const codex = chatgptJwt('account-1')

        yield* fs.makeDirectory(`${home}/.pi/agent`, { recursive: true })
        yield* fs.writeFileString(
          `${home}/.pi/agent/auth.json`,
          encodeUnknownJsonStringSync({
            anthropic: { type: 'oauth', access: 'sk-ant-oat01-PLANTED-a', refresh: 'PLANTED-r1', expires: farOff },
            'openai-codex': {
              type: 'oauth',
              access: `${codex}.PLANTED-signature`,
              refresh: 'PLANTED-r2',
              expires: farOff,
              accountId: 'account-1'
            },
            openai: {
              type: 'api_key',
              key: 'sk-proj-PLANTED-k',
              env: { AWS_SECRET_ACCESS_KEY: 'PLANTED-aws', GOOGLE_CLOUD_PROJECT: 'project-1' }
            },
            // pi reads the variable from the credential's own `env` before the process environment.
            xai: { type: 'api_key', key: 'xai-${XAI_KEY}', env: { XAI_KEY: 'PLANTED-x', AWS_REGION: 'eu-west-1' } },
            // pi would run the command inside the sandbox, so its provider is left out; pi reads the variable itself.
            google: { type: 'api_key', key: '!printf PLANTED-g', env: { GEMINI_TOKEN: 'PLANTED-g' } },
            openrouter: { type: 'api_key', key: '${OPENROUTER_KEY}' },
            // pi reads the Copilot endpoint from the token.
            'github-copilot': {
              type: 'oauth',
              access: 'tid=PLANTED-tid;exp=1;proxy-ep=proxy.business.githubcopilot.com;st=dotcom;8kp=1:PLANTEDsig',
              refresh: 'ghu_PLANTED-r4',
              expires: farOff
            },
            // Logins for the operator's own providers, which go where models.json sends them.
            corp: { type: 'api_key', key: 'PLANTED-stored' },
            local: { type: 'api_key', key: 'PLANTED-local-stored' },
            'no-such-provider': { type: 'oauth', access: 'PLANTED-u', refresh: 'PLANTED-r3', expires: farOff }
          })
        )
        yield* fs.writeFileString(
          `${home}/.pi/agent/models.json`,
          encodeUnknownJsonStringSync({
            providers: {
              corp: {
                baseUrl: 'https://llm.corp.example/v1',
                apiKey: 'PLANTED-m',
                // pi reads a plain upper-case value as a literal, and `$$` as `$`.
                headers: {
                  'X-Org': 'PLANTED-h',
                  'X-Env': '$CORP_ENV',
                  'X-Caps': 'PLANTEDCAPS',
                  'X-Cost': 'PLANTED$$1'
                },
                models: [
                  {
                    id: 'own',
                    baseUrl: 'https://own.corp.example/v1',
                    headers: { Authorization: 'Bearer PLANTED-mh' }
                  },
                  { id: 'shared', headers: { 'X-Model': 'PLANTED-sh' } }
                ],
                modelOverrides: { 'corp-large': { headers: { 'X-Override': 'PLANTED-oh' } } }
              },
              byCommand: {
                baseUrl: 'https://cmd.example/v1',
                apiKey: '!printf PLANTED-cmd',
                headers: { 'X-Cmd': '!printf PLANTED-cmd-h' },
                models: [{ id: 'm', apiKey: '!printf PLANTED-cmd-m' }],
                modelOverrides: { o: { headers: { 'X-Cmd': '!printf PLANTED-cmd-o' } } }
              },
              local: {
                baseUrl: 'http://localhost:11434/v1',
                apiKey: 'PLANTED-LOCAL-KEY',
                models: [{ id: 'llama', headers: { 'X-Local': 'PLANTED-local-h' } }]
              },
              // Their values' fields name the same path once joined with hyphens.
              'a-model-0': { baseUrl: 'https://one.example/v1', apiKey: 'PLANTED-one' },
              a: { baseUrl: 'https://two.example/v1', models: [{ id: 'm', apiKey: 'PLANTED-two' }] },
              clear: { baseUrl: 'http://llm.example/v1', apiKey: 'PLANTED-e' },
              anthropic: { apiKey: 'sk-ant-api03-PLANTED-o' }
            }
          })
        )

        const held: string[] = []
        const registry: Record<string, SecretRegistryEntry> = {}

        yield* writeHarnessFiles({
          launch: launched('pi', home, configDir),
          configDir,
          carryOperatorFiles: true,
          loginReference: holding(held, registry)
        })

        const files = yield* readable(configDir)

        expect(Object.values(files).join('\n')).not.toContain('PLANTED')

        const auth = yield* decodeLogin(files['agent/auth.json'])
        const { providers } = yield* decodeProviders(files['agent/models.json'])

        expect(Object.keys(auth).toSorted()).toEqual([
          'anthropic',
          'corp',
          'github-copilot',
          'local',
          'openai',
          'openai-codex',
          'openrouter',
          'xai'
        ])
        // Only what configures a provider stays in its `env`.
        expect(auth.openai?.env).toEqual({ GOOGLE_CLOUD_PROJECT: 'project-1' })
        expect(auth.xai?.env).toEqual({ AWS_REGION: 'eu-west-1' })
        expect(auth.openrouter?.key).toBe('${OPENROUTER_KEY}')
        expect(auth.anthropic?.access).toMatch(/^sk-ant-oat01-kitmanref[0-9a-f]+$/)
        expect(auth.anthropic?.refresh).toBe('')
        // pi reads the ChatGPT account from the token's claims, which the placeholder keeps.
        expect(auth['openai-codex']?.access?.startsWith(`${codex}.kitmanref`)).toBe(true)
        expect(auth.openai?.key).toMatch(/^sk-proj-kitmanref/)
        expect(providers.corp?.headers?.['X-Env']).toBe('$CORP_ENV')
        expect(providers.byCommand).not.toHaveProperty('apiKey')
        expect(providers.byCommand?.headers).toEqual({})
        expect(providers.byCommand?.models?.[0]).not.toHaveProperty('apiKey')
        expect(providers.byCommand?.modelOverrides?.o?.headers).toEqual({})
        // The proxy cannot swap a key sent in the clear to loopback, so it gets a placeholder held nowhere.
        expect(providers.local?.apiKey).toMatch(/^kitmanref/)
        expect(providers.local?.models?.[0]?.headers?.['X-Local']).toMatch(/^kitmanref/)
        expect(auth.local?.key).toMatch(/^kitmanref/)
        expect(held.filter(value => value.includes('local') || value.includes('LOCAL'))).toEqual([])
        expect(auth['github-copilot']?.access).toMatch(
          /^proxy-ep=proxy\.business\.githubcopilot\.com;kitmanref[0-9a-f]+$/
        )
        expect(providers.clear).not.toHaveProperty('apiKey')
        expect(providers.anthropic?.apiKey).toMatch(/^sk-ant-api03-kitmanref/)

        const at = (placeholder: string | undefined) => registry[secretReferencesIn(placeholder ?? '')[0] ?? '']

        expect(at(auth.anthropic?.access)).toEqual({ value: 'sk-ant-oat01-PLANTED-a', hosts: ['api.anthropic.com'] })
        expect(at(auth['openai-codex']?.access)).toEqual({
          value: `${codex}.PLANTED-signature`,
          hosts: ['chatgpt.com']
        })
        expect(at(auth.openai?.key)).toEqual({ value: 'sk-proj-PLANTED-k', hosts: ['api.openai.com'] })
        expect(at(auth.xai?.key)).toEqual({ value: 'xai-PLANTED-x', hosts: ['api.x.ai'] })
        expect(at(providers['a-model-0']?.apiKey)).toEqual({ value: 'PLANTED-one', hosts: ['one.example'] })
        expect(at(providers.a?.models?.[0]?.apiKey)).toEqual({ value: 'PLANTED-two', hosts: ['two.example'] })
        // A provider's key and headers go where its models are too, which inherit them.
        const corpHosts = ['llm.corp.example', 'own.corp.example']

        expect(at(providers.corp?.apiKey)).toEqual({ value: 'PLANTED-m', hosts: corpHosts })
        expect(at(providers.corp?.headers?.['X-Org'])).toEqual({ value: 'PLANTED-h', hosts: corpHosts })
        expect(at(providers.corp?.headers?.['X-Caps'])).toEqual({ value: 'PLANTEDCAPS', hosts: corpHosts })
        expect(at(providers.corp?.headers?.['X-Cost'])).toEqual({ value: 'PLANTED$1', hosts: corpHosts })
        expect(at(auth.corp?.key)).toEqual({ value: 'PLANTED-stored', hosts: corpHosts })
        expect(at(auth['github-copilot']?.access)).toEqual({
          value: 'tid=PLANTED-tid;exp=1;proxy-ep=proxy.business.githubcopilot.com;st=dotcom;8kp=1:PLANTEDsig',
          hosts: ['api.githubcopilot.com', '*.githubcopilot.com']
        })
        expect(auth['github-copilot']?.refresh).toBe('')
        // A model's own headers go where the model is, an override's where its provider is.
        expect(at(providers.corp?.models?.[0]?.headers?.Authorization)).toEqual({
          value: 'Bearer PLANTED-mh',
          hosts: ['own.corp.example']
        })
        expect(at(providers.corp?.models?.[1]?.headers?.['X-Model'])).toEqual({
          value: 'PLANTED-sh',
          hosts: ['llm.corp.example']
        })
        expect(at(providers.corp?.modelOverrides?.['corp-large']?.headers?.['X-Override'])).toEqual({
          value: 'PLANTED-oh',
          hosts: ['llm.corp.example']
        })
        expect(at(providers.anthropic?.apiKey)).toEqual({
          value: 'sk-ant-api03-PLANTED-o',
          hosts: ['api.anthropic.com']
        })
        expect(held).not.toContain('PLANTED-u')
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect("gives OpenCode placeholders for its logins, no refresh token, and takes up the operator's refresh", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-operator-' })
      const configDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-harness-' })
      const operator = `${home}/.local/share/opencode/auth.json`

      const login = (access: string) =>
        encodeUnknownJsonStringSync({
          anthropic: { type: 'oauth', access, refresh: 'PLANTED-r', expires: farOff },
          opencode: { type: 'api', key: 'PLANTED-k' },
          // OpenCode sends Copilot's GitHub OAuth token, held as `refresh`.
          'github-copilot': { type: 'oauth', access: '', refresh: 'gho_PLANTED_COPILOT_CREDENTIAL', expires: 0 },
          elsewhere: { type: 'api', key: 'PLANTED-u' }
        })

      yield* fs.makeDirectory(`${home}/.local/share/opencode`, { recursive: true })
      yield* fs.writeFileString(operator, login('sk-ant-oat01-PLANTED-a'))

      const held: string[] = []
      const registry: Record<string, SecretRegistryEntry> = {}
      const work = makeRealWork()

      yield* work.of(
        writeHarnessFiles({
          launch: launched('opencode', home, configDir),
          configDir,
          carryOperatorFiles: true,
          loginReference: holding(held, registry)
        })
      )

      const copy = `${configDir}/data/opencode/auth.json`
      const files = yield* readable(configDir)

      expect(Object.values(files).join('\n')).not.toContain('PLANTED')

      const auth = yield* decodeLogin(yield* fs.readFileString(copy))

      expect(Object.keys(auth).toSorted()).toEqual(['anthropic', 'github-copilot', 'opencode'])
      expect(auth['github-copilot']).toMatchObject({ type: 'oauth', access: '', expires: 0 })
      expect(auth['github-copilot']?.refresh).toMatch(/^gho_kitmanref/)
      expect(registry[secretReferencesIn(auth['github-copilot']?.refresh ?? '')[0] ?? '']).toEqual({
        value: 'gho_PLANTED_COPILOT_CREDENTIAL',
        hosts: ['api.githubcopilot.com', '*.githubcopilot.com', 'api.github.com']
      })
      expect(auth.anthropic).toMatchObject({ type: 'oauth', refresh: '', expires: 253_402_300_799_000 })
      expect(auth.anthropic?.access).toMatch(/^sk-ant-oat01-kitmanref/)
      expect(registry[secretReferencesIn(auth.anthropic?.access ?? '')[0] ?? '']).toEqual({
        value: 'sk-ant-oat01-PLANTED-a',
        hosts: ['api.anthropic.com', 'console.anthropic.com', 'claude.ai']
      })
      expect(registry[secretReferencesIn(auth.opencode?.key ?? '')[0] ?? '']).toEqual({
        value: 'PLANTED-k',
        hosts: ['opencode.ai']
      })

      yield* fs.writeFileString(operator, login('sk-ant-oat01-PLANTED-theirs'))
      yield* TestClock.adjust('5 seconds')
      yield* settled(work)

      expect(held).toContain('sk-ant-oat01-PLANTED-theirs')
      expect(yield* fs.readFileString(copy)).not.toContain('PLANTED')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect(
    'renews an expired OpenCode login on the host, so the Step authenticates through its unchanged placeholder',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-operator-' })
        const configDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-harness-' })
        const operator = `${home}/.local/share/opencode/auth.json`
        const sent: string[] = []

        // Anthropic's token endpoint, as the Runner reaches it outside the sandbox.
        const anthropic = HttpClient.make((request, url) => {
          sent.push(`${request.method} ${url.toString()}`)

          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({
                access_token: 'sk-ant-oat01-PLANTED-fresh',
                refresh_token: 'PLANTED-rotated',
                expires_in: 3600
              })
            )
          )
        })

        yield* TestClock.adjust('1 hour')
        yield* fs.makeDirectory(`${home}/.local/share/opencode`, { recursive: true })
        // Expired, with no operator session to renew it.
        yield* fs.writeFileString(
          operator,
          encodeUnknownJsonStringSync({
            anthropic: { type: 'oauth', access: 'sk-ant-oat01-PLANTED-expired', refresh: 'PLANTED-r', expires: 1 }
          })
        )

        const held: string[] = []
        const registry: Record<string, SecretRegistryEntry> = {}
        const work = makeRealWork()

        yield* work.of(
          writeHarnessFiles({
            launch: launched('opencode', home, configDir),
            configDir,
            carryOperatorFiles: true,
            loginReference: holding(held, registry),
            loginHttp: anthropic
          })
        )

        expect(sent).toEqual(['POST https://platform.claude.com/v1/oauth/token'])
        expect(yield* fs.readFileString(operator)).toContain('PLANTED-rotated')

        const copy = yield* fs.readFileString(`${configDir}/data/opencode/auth.json`)
        const auth = yield* decodeLogin(copy)

        expect(copy).not.toContain('PLANTED')
        // The Step's OpenCode never renews it, which would fail without a refresh token.
        expect(auth.anthropic).toMatchObject({ type: 'oauth', refresh: '', expires: 253_402_300_799_000 })

        const placeholder = auth.anthropic?.access ?? ''

        expect(
          decideSecretRequest(
            {
              headers: [['authorization', `Bearer ${placeholder}`]],
              host: 'api.anthropic.com',
              port: 443,
              target: '/v1/messages',
              scheme: 'https'
            },
            () => registry
          )
        ).toEqual({ action: 'allow', setHeaders: [['authorization', 'Bearer sk-ant-oat01-PLANTED-fresh']] })
        expect(held).not.toContain('sk-ant-oat01-PLANTED-expired')

        // Ten minutes before the renewed token expires, while the Step still runs, the Runner renews it again.
        yield* TestClock.adjust('49 minutes')
        yield* settled(work)
        expect(sent).toHaveLength(1)

        for (const _minute of [1, 2]) {
          yield* TestClock.adjust('1 minute')
          yield* settled(work)
        }

        expect(sent).toHaveLength(2)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
  it.effect("renews an expired OpenCode xAI login on the host, so the Step authenticates toward xAI's API alone", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-operator-' })
      const configDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-harness-' })
      const operator = `${home}/.local/share/opencode/auth.json`
      const sent: string[] = []

      const xai = HttpClient.make((request, url) => {
        sent.push(`${request.method} ${url.toString()}`)

        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json({ access_token: 'xai-PLANTED-fresh', refresh_token: 'PLANTED-rotated', expires_in: 3600 })
          )
        )
      })

      yield* TestClock.adjust('1 hour')
      yield* fs.makeDirectory(`${home}/.local/share/opencode`, { recursive: true })
      yield* fs.writeFileString(
        operator,
        encodeUnknownJsonStringSync({
          xai: { type: 'oauth', access: 'xai-PLANTED-expired', refresh: 'PLANTED-r', expires: 1 }
        })
      )

      const held: string[] = []
      const registry: Record<string, SecretRegistryEntry> = {}

      yield* writeHarnessFiles({
        launch: launched('opencode', home, configDir),
        configDir,
        carryOperatorFiles: true,
        loginReference: holding(held, registry),
        loginHttp: xai
      })

      expect(sent).toEqual(['POST https://auth.x.ai/oauth2/token'])
      expect(yield* fs.readFileString(operator)).toContain('PLANTED-rotated')

      const copy = yield* fs.readFileString(`${configDir}/data/opencode/auth.json`)
      const auth = yield* decodeLogin(copy)

      expect(copy).not.toContain('PLANTED')
      expect(auth.xai).toMatchObject({ type: 'oauth', refresh: '', expires: 253_402_300_799_000 })

      const request = (host: string) =>
        decideSecretRequest(
          {
            headers: [['authorization', `Bearer ${auth.xai?.access ?? ''}`]],
            host,
            port: 443,
            target: '/v1/responses',
            scheme: 'https'
          },
          () => registry
        )

      expect(request('api.x.ai')).toEqual({
        action: 'allow',
        setHeaders: [['authorization', 'Bearer xai-PLANTED-fresh']]
      })
      expect(request('api.openai.com')).toMatchObject({ action: 'deny' })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  const consoleMetadata = { server: 'https://console.example.com', orgID: 'org_1', accountID: 'acc_1' }

  /** The Step's copy of an operator's OpenCode 2.x Console login, and what the proxy holds for it. */
  const consoleStep = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-operator-' })
    const configDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-harness-' })
    const access = 'PLANTED-console'

    const binary = yield* openCode2Exporting(home, [
      {
        id: 'cred_console',
        integrationID: 'opencode',
        label: 'Team',
        active: true,
        value: { type: 'oauth', access, refresh: 'PLANTED-r', expires: farOff, metadata: consoleMetadata }
      }
    ])

    const launch = launched('opencode', home, configDir, binary)
    const registry: Record<string, SecretRegistryEntry> = {}

    yield* writeHarnessFiles({ launch, configDir, carryOperatorFiles: true, loginReference: holding([], registry) })

    return { configDir, launch, registry, copy: yield* fs.readFileString(`${configDir}/data/opencode/auth.json`) }
  })

  it.effect(
    "gives OpenCode 2.x's Console login a placeholder key that keeps its server and organization, for that server",
    () =>
      Effect.gen(function* () {
        const { copy, launch, registry } = yield* consoleStep
        const auth = yield* decodeLogin(copy)

        expect(copy).not.toContain('PLANTED')
        // 2.x imports 1.x's OAuth login without its metadata, which routes it to the operator's server and organization.
        expect(auth.opencode).toEqual({ type: 'api', key: expect.any(String), metadata: consoleMetadata })

        const request = (host: string) =>
          decideSecretRequest(
            {
              headers: [
                ['authorization', `Bearer ${auth.opencode?.key ?? ''}`],
                ['x-org-id', 'org_1']
              ],
              host,
              port: 443,
              target: '/api/v2/config',
              scheme: 'https'
            },
            () => registry
          )

        expect(request('console.example.com')).toEqual({
          action: 'allow',
          setHeaders: [['authorization', 'Bearer PLANTED-console']]
        })
        expect(request('opencode.ai')).toMatchObject({ action: 'allow' })
        expect(request('api.anthropic.com')).toMatchObject({ action: 'deny' })
        expect(launch.binary).toBe('sh')
        expect(yield* carriedLoginHosts(launch)).toEqual(['console.example.com'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect(
    "renews an expired OpenCode 2.x Console login kept only in its database, writing it back through OpenCode's import",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-operator-' })
        const configDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-harness-' })
        const sent: string[] = []

        const console = HttpClient.make((request, url) => {
          sent.push(`${request.method} ${url.toString()}`)

          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({ access_token: 'PLANTED-fresh', refresh_token: 'PLANTED-rotated', expires_in: 3600 })
            )
          )
        })

        yield* TestClock.adjust('1 hour')

        const binary = yield* openCode2Exporting(home, [
          {
            id: 'cred_console',
            integrationID: 'opencode',
            label: 'Team',
            active: true,
            value: {
              type: 'oauth',
              access: 'PLANTED-expired',
              refresh: 'PLANTED-r',
              expires: 1,
              metadata: consoleMetadata
            }
          }
        ])

        const launch = launched('opencode', home, configDir, binary)
        const registry: Record<string, SecretRegistryEntry> = {}

        expect(yield* fs.exists(`${home}/.local/share/opencode/auth.json`)).toBe(false)
        expect(yield* carriedLoginHosts(launch)).toEqual(['console.example.com'])

        yield* writeHarnessFiles({
          launch,
          configDir,
          carryOperatorFiles: true,
          loginReference: holding([], registry),
          loginHttp: console
        })

        expect(sent).toEqual(['POST https://console.example.com/auth/device/token'])

        const calls = (yield* fs.readFileString(`${home}/opencode.log`)).trim().split('\n')

        expect(calls).toEqual(
          expect.arrayContaining([
            expect.stringMatching(/^auth import \S+ --standalone$/),
            expect.stringMatching(/^api credential\.activate --param credentialID=cred_kitman\S+ --standalone$/),
            'api credential.remove --param credentialID=cred_console --standalone'
          ])
        )
        expect(yield* fs.readFileString(`${home}/stored.json`)).toContain('PLANTED-fresh')

        const copy = yield* fs.readFileString(`${configDir}/data/opencode/auth.json`)
        const auth = yield* decodeLogin(copy)

        expect(copy).not.toContain('PLANTED')
        expect(
          decideSecretRequest(
            {
              headers: [['authorization', `Bearer ${auth.opencode?.key ?? ''}`]],
              host: 'console.example.com',
              port: 443,
              target: '/api/v2/config',
              scheme: 'https'
            },
            () => registry
          )
        ).toEqual({ action: 'allow', setHeaders: [['authorization', 'Bearer PLANTED-fresh']] })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  describe.runIf(realOpenCode2)('on OpenCode 2.x', () => {
    it.effect(
      "imports the Console login's server and organization with only its placeholder",
      () =>
        Effect.gen(function* () {
          const { configDir, copy } = yield* consoleStep
          const auth = yield* decodeLogin(copy)

          const exported = yield* runCommand('opencode', ['auth', 'export', '--standalone'], {
            cwd: configDir,
            env: { XDG_DATA_HOME: `${configDir}/data`, XDG_STATE_HOME: `${configDir}/state` },
            timeout: '60 seconds'
          })

          expect(exported).not.toContain('PLANTED')
          expect(Option.getOrUndefined(decodeJsonStringOption(exported))).toEqual([
            expect.objectContaining({
              integrationID: 'opencode',
              active: true,
              value: { type: 'key', key: auth.opencode?.key, metadata: consoleMetadata }
            })
          ])
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
      90_000
    )
  })
})

describe("a Claude Code attempt's login", () => {
  // The test clock starts at 0.
  const eightHours = 8 * 60 * 60_000

  const prepared = (options: {
    readonly expiresAt: number
    readonly renews?: boolean | 'slowly'
    readonly held?: string[]
  }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-operator-' })
      const configDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-harness-' })
      const adapter = harnessAdapter('claude')

      if (adapter === undefined) return expect.unreachable()
      const operator = `${home}/.claude/.credentials.json`

      yield* fs.makeDirectory(`${home}/.claude`, { recursive: true })
      yield* fs.writeFileString(
        operator,
        `{"claudeAiOauth":{"accessToken":"old","refreshToken":"operator-refresh","expiresAt":${options.expiresAt}},"mcpOAuth":{"grafana|1":{"accessToken":"mcp-access","refreshToken":"mcp-refresh"}}}`
      )

      // Stands in for the operator's Claude Code, whose `/usage` call refreshes a token near expiry; it exits 0 either way.
      const claude = `${home}/claude`
      yield* fs.writeFileString(
        claude,
        [
          '#!/bin/sh',
          `echo "$@" >> "${home}/refreshes"`,
          options.renews === undefined || options.renews === false
            ? ''
            : `sed -i 's/"old"/"fresh"/; s/operator-refresh/rotated/; s/"expiresAt":[0-9]*/"expiresAt":${options.expiresAt + eightHours}/' "${operator}"`,
          options.renews === 'slowly' ? 'sleep 2' : ''
        ].join('\n')
      )
      yield* fs.chmod(claude, 0o755)

      const launch = resolveHarnessLaunch({
        adapter: { ...adapter, binary: claude },
        mcp: { command: 'kitman', args: ['mcp'], environment: [] },
        configDir,
        home
      })

      const held = options.held
      const work = makeRealWork()

      yield* work.of(
        writeHarnessFiles({
          launch,
          configDir,
          carryOperatorFiles: true,
          ...(held === undefined
            ? undefined
            : {
                loginReference: holding(held)
              })
        })
      )

      return { fs, home, configDir, operator, launch, work, login: `${configDir}/login/.credentials.json` }
    })

  /** Real time, for the subprocess a renewal runs; the test's clock is stopped. */
  const wall = (ms: number) => TestClock.withLive(Effect.sleep(ms))

  it.effect(
    "points Claude Code at a copy without the refresh token, outside the agent's config and the operator's",
    () =>
      Effect.gen(function* () {
        const { fs, home, configDir, launch, login } = yield* prepared({ expiresAt: eightHours })
        const directory = yield* fs.readLink(`${configDir}/login`)

        expect(launch.env.CLAUDE_SECURESTORAGE_CONFIG_DIR).toBe(`${configDir}/login`)
        expect(directory.startsWith(`${configDir}/`)).toBe(false)
        expect(directory.startsWith(`${home}/`)).toBe(false)
        // Claude Code refuses a linked credentials file, so only its directory is linked.
        expect((yield* fs.stat(`${directory}/.credentials.json`)).type).toBe('File')
        expect(yield* fs.readFileString(login)).toBe(
          `{"claudeAiOauth":{"accessToken":"old","refreshToken":"","expiresAt":${eightHours}}}`
        )
        expect(yield* fs.readFileString(login)).not.toContain('mcp-')
        expect(yield* fs.exists(`${home}/refreshes`)).toBe(false)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('holds a reference in place of the access token, giving each token it copies to the proxy instead', () =>
    Effect.gen(function* () {
      const held: string[] = []
      const { fs, operator, login, work } = yield* prepared({ expiresAt: eightHours, held })

      expect(yield* fs.readFileString(login)).toBe(
        `{"claudeAiOauth":{"accessToken":"secret://runner/claude-code-login","refreshToken":"","expiresAt":${eightHours}}}`
      )
      expect(held).toEqual(['old'])

      yield* fs.writeFileString(operator, (yield* fs.readFileString(operator)).replace('"old"', '"theirs"'))
      yield* TestClock.adjust('5 seconds')
      yield* settled(work)

      expect(held).toEqual(['old', 'theirs'])
      expect(yield* fs.readFileString(login)).not.toContain('theirs')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect("takes up within seconds a token the operator's own Claude Code refreshed", () =>
    Effect.gen(function* () {
      const { fs, operator, login, work } = yield* prepared({ expiresAt: eightHours })

      yield* fs.writeFileString(
        operator,
        (yield* fs.readFileString(operator)).replace('"old"', '"theirs"').replace('operator-refresh', 'rotated')
      )
      yield* TestClock.adjust('5 seconds')
      yield* settled(work)

      expect(yield* fs.readFileString(login)).toContain('"accessToken":"theirs"')
      expect(yield* fs.readFileString(login)).not.toContain('rotated')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect("takes up a refreshed token as soon as the operator's file changes", () =>
    Effect.gen(function* () {
      const { fs, operator, login } = yield* prepared({ expiresAt: eightHours })

      yield* fs.writeFileString(operator, (yield* fs.readFileString(operator)).replace('"old"', '"theirs"'))

      for (let tries = 0; tries < 100 && !(yield* fs.readFileString(login)).includes('theirs'); tries += 1)
        yield* wall(10)

      expect(yield* fs.readFileString(login)).toContain('"accessToken":"theirs"')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect("copies the Runner's own refresh while the refreshing command still runs", () =>
    Effect.gen(function* () {
      const { fs, home, login } = yield* prepared({ expiresAt: 270_000, renews: 'slowly' })

      expect(yield* fs.exists(`${home}/refreshes`)).toBe(false)
      yield* TestClock.adjust('1 minute')

      for (let tries = 0; tries < 100 && !(yield* fs.readFileString(login)).includes('"fresh"'); tries += 1)
        yield* wall(10)

      expect(yield* fs.readFileString(`${home}/refreshes`)).not.toBe('')
      expect(yield* fs.readFileString(login)).toContain('"accessToken":"fresh"')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect(
    'leaves Claude Code its own store when the operator has no credentials file, as with the macOS Keychain',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-operator-' })
        const adapter = harnessAdapter('claude')

        if (adapter === undefined) return expect.unreachable()

        const launch = resolveHarnessLaunch({
          adapter,
          mcp: { command: 'kitman', args: ['mcp'], environment: [] },
          configDir: `${home}/config`,
          home
        })

        const kept = yield* withCopyableLogin(adapter, launch)

        expect(launch.env.CLAUDE_SECURESTORAGE_CONFIG_DIR).toBe(`${home}/config/login`)
        expect(kept.env.CLAUDE_SECURESTORAGE_CONFIG_DIR).toBeUndefined()
        expect(kept.renewedLogin).toBeUndefined()
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('refreshes the operator’s login on the host when no session of theirs did, as it nears expiry', () =>
    Effect.gen(function* () {
      const { fs, home, login } = yield* prepared({ expiresAt: 2 * 60_000, renews: true })

      expect(yield* fs.readFileString(`${home}/refreshes`)).toBe(
        '-p /usage --setting-sources  --no-session-persistence\n'
      )
      expect(yield* fs.readFileString(login)).toContain('"accessToken":"fresh"')
      expect(yield* fs.readFileString(login)).not.toContain('rotated')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('tries again a refresh that exited 0 without renewing', () =>
    Effect.gen(function* () {
      const { fs, home, work } = yield* prepared({ expiresAt: 3 * 60_000 })

      const refreshes = () =>
        Effect.map(fs.readFileString(`${home}/refreshes`), text => text.split('\n').filter(Boolean))

      expect(yield* refreshes()).toHaveLength(1)

      for (let tries = 0; tries < 200 && (yield* refreshes()).length < 2; tries += 1) {
        yield* TestClock.adjust('1 minute')
        yield* settled(work)
      }

      expect(yield* refreshes()).toHaveLength(2)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

describe('stepSandboxPolicy', () => {
  it('lets the Harness write only its workspace and config directory, and denies other Harnesses’ logins', () => {
    const adapter = harnessAdapter('codex')

    if (adapter === undefined) throw new Error('codex has an adapter row')

    const policy = stepSandboxPolicy({
      policy: runnerAgentSandboxPolicy(),
      adapter,
      workspace: '/runner/worktree/task-1',
      configDir: '/tmp/kitman-harness-1',
      environment: { KITMAN_STEP_CREDENTIAL: 'ksa1.credential' }
    })

    expect(policy.writablePaths).toEqual(['/runner/worktree/task-1', '/tmp/kitman-harness-1'])
    expect(policy.readDeniedPaths).toEqual(expect.arrayContaining(['~/.ssh', '~/.aws', '~/.claude', '~/.pi']))
    expect(policy.readDeniedPaths).not.toContain('~/.codex')
    expect(policy.environment).toEqual({
      GIT_TERMINAL_PROMPT: '0',
      SSH_ASKPASS_REQUIRE: 'force',
      SSH_ASKPASS: 'false',
      KITMAN_STEP_CREDENTIAL: 'ksa1.credential'
    })
    expect(policy.network).toEqual({ hosts: [] })
  })

  it('keeps the operator’s Claude refresh token from a Step, which reads its own copy', () => {
    const adapter = harnessAdapter('claude')

    if (adapter === undefined) throw new Error('claude has an adapter row')

    const policy = stepSandboxPolicy({
      policy: runnerAgentSandboxPolicy(),
      adapter,
      workspace: '/work',
      configDir: '/config',
      environment: {}
    })

    expect(policy.readAllowedPaths).not.toContain('~/.claude/.credentials.json')
    expect(policy.readAllowedPaths).toContain('~/.claude.json')
    expect(policy.readDeniedPaths).toContain('~/.claude/.credentials.json')
  })

  it('keeps explicit policy and attempt Git credential commands', () => {
    const adapter = harnessAdapter('codex')

    if (adapter === undefined) throw new Error('codex has an adapter row')
    const policy = runnerAgentSandboxPolicy()
    const input = { adapter, workspace: '/work', configDir: '/config', environment: {} }

    expect(
      stepSandboxPolicy({ ...input, policy: { ...policy, environment: { GIT_SSH_COMMAND: 'ssh -i /key' } } })
        .environment.GIT_SSH_COMMAND
    ).toBe('ssh -i /key')
    expect(
      stepSandboxPolicy({ ...input, policy, environment: { GIT_SSH_COMMAND: 'ssh -i /attempt-key' } }).environment
        .GIT_SSH_COMMAND
    ).toBe('ssh -i /attempt-key')
  })

  it.effect('keeps Git’s configured SSH command instead of replacing its credentials', () =>
    Effect.gen(function* () {
      const adapter = harnessAdapter('codex')

      if (adapter === undefined) throw new Error('codex has an adapter row')

      const fs = yield* FileSystem.FileSystem
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-git-credentials-' })

      const { environment } = stepSandboxPolicy({
        adapter,
        policy: runnerAgentSandboxPolicy(),
        workspace: '/work',
        configDir: '/config',
        environment: {}
      })

      const ran = yield* runProcess(
        ['git', '-c', 'core.sshCommand=echo configured-ssh >&2; exit 1', 'ls-remote', 'ssh://example.invalid/repo'],
        // Not the Runner's own environment, where an outer sandbox may set GIT_SSH_COMMAND.
        {
          cwd,
          env: { PATH: '/usr/local/bin:/usr/bin:/bin', ...environment, GIT_CONFIG_GLOBAL: '/dev/null' },
          extendEnv: false,
          timeout: '5 seconds'
        }
      )

      expect(ran.exitCode).toBe(128)
      expect(ran.output).toContain('configured-ssh')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it('keeps every directory a sandboxed OpenCode writes inside the paths scoped to its attempt', () => {
    const adapter = harnessAdapter('opencode')

    if (adapter === undefined) throw new Error('opencode has an adapter row')
    const configDir = '/tmp/kitman-harness-1'

    const { env } = sandboxedLaunch(
      resolveHarnessLaunch({
        adapter,
        mcp: { command: 'kitman', args: ['mcp', 'run'], environment: [] },
        configDir,
        home: '/home/operator'
      }),
      'srt'
    )

    const policy = stepSandboxPolicy({
      policy: runnerAgentSandboxPolicy(),
      adapter,
      workspace: '/runner/worktree/task-1',
      configDir,
      environment: env
    })

    expect(policy.writablePaths).toEqual(['/runner/worktree/task-1', configDir])

    for (const variable of ['XDG_DATA_HOME', 'XDG_STATE_HOME', 'CLAUDE_CODE_TMPDIR'])
      expect(policy.environment[variable]).toMatch(/^\/tmp\/kitman-harness-1\//u)
    expect(policy.environment.XDG_CONFIG_HOME).toBe('/home/operator/.config')
  })

  it('denies a Harness with its own agent directory the original login, which holds the refresh tokens', () => {
    const adapter = harnessAdapter('pi')

    if (adapter === undefined) throw new Error('pi has an adapter row')

    const policy = stepSandboxPolicy({
      policy: runnerAgentSandboxPolicy(),
      adapter,
      workspace: '/runner/worktree/task-1',
      configDir: '/tmp/kitman-harness-1',
      environment: {}
    })

    expect(policy.readDeniedPaths).toContain('~/.pi/agent/auth.json')
  })

  it("denies an OpenCode Step the operator's data directory, where 2.x's database holds their login", () => {
    const adapter = harnessAdapter('opencode')

    if (adapter === undefined) throw new Error('opencode has an adapter row')

    const policy = stepSandboxPolicy({
      policy: runnerAgentSandboxPolicy(),
      adapter,
      workspace: '/runner/worktree/task-1',
      configDir: '/tmp/kitman-harness-1',
      environment: {}
    })

    expect(policy.readDeniedPaths).toContain('~/.local/share/opencode')
  })

  it('in srt, denies the Runner’s state and allows back only the Step’s workspace, clone and Harness config', () => {
    const adapter = harnessAdapter('pi')

    if (adapter === undefined) throw new Error('pi has an adapter row')

    const runner = {
      workRoot: '/runner/.kitman',
      bundleCache: '/opt/kitman/agent-runtime/.bundles',
      kitmanConfigDir: '/srv/xdg/kitman',
      authStore: '/srv/xdg/kitman/auth.json'
    }

    const work = {
      kind: 'agent_step',
      id: 'attempt-1',
      runId: 'run-1',
      stepKey: 'draft',
      attempt: 1,
      lease: {
        leaseOwnerId: 'runner-1',
        runnerReplicaId: 'replica-1',
        leaseId: 'lease-1',
        attempt: 1,
        fencingToken: '1',
        capacitySlot: 'slot-1',
        leaseExpiresAt: '2999-01-01T00:00:00.000Z',
        lastHeartbeatAt: '2999-01-01T00:00:00.000Z'
      },
      brief: { stepAttemptId: 'attempt-1', harness: 'pi', prompt: 'Draft it', outputSchema: { type: 'object' } },
      stepCredential: 'credential',
      checkout: 'read',
      repoBinding: {
        id: 'repo-1',
        provider: 'github',
        host: 'github.com',
        owner: 'kitman',
        name: 'demo',
        repositoryUrl: 'https://github.com/kitman/demo.git',
        defaultTargetBranch: 'main'
      }
    } as const

    const settings = srtSettings(
      stepSandboxPolicy({
        policy: agentStepSandboxPolicy(work, 'https://kitman.test', runner),
        adapter,
        workspace: '/runner/.kitman/runs/run-1/attempt-1',
        configDir: '/tmp/kitman-harness-1',
        environment: {}
      })
    )

    expect(settings?.filesystem.denyRead).toEqual(
      expect.arrayContaining([
        '/runner/.kitman',
        '/opt/kitman/agent-runtime/.bundles',
        '/srv/xdg/kitman',
        '/srv/xdg/kitman/auth.json',
        '~/.ssh',
        '~/.config/kitman/auth.json'
      ])
    )
    expect(settings?.filesystem.denyRead).toContain('~')
    expect(settings?.filesystem.denyRead).toContain('~/.pi/agent/auth.json')
    expect(settings?.filesystem.allowRead).toEqual(
      expect.arrayContaining([
        '~/.bun',
        '~/.local/share/mise',
        '/runner/.kitman/repos/repo-1',
        '/runner/.kitman/runs/run-1/attempt-1',
        '/tmp/kitman-harness-1'
      ])
    )
    expect(settings?.filesystem.allowRead).not.toContain('~/.cargo')
    // Pi's login is copied into its config directory, so nothing of `~/.pi` is allowed back.
    expect(settings?.filesystem.allowRead).not.toEqual(expect.arrayContaining([expect.stringMatching(/^~\/\.pi/)]))
  })

  it('in srt, allows back only Claude Code’s login of its home directory, not its sessions or history', () => {
    const adapter = harnessAdapter('claude')

    if (adapter === undefined) throw new Error('claude has an adapter row')

    const settings = srtSettings(
      stepSandboxPolicy({
        policy: runnerAgentSandboxPolicy(),
        adapter,
        workspace: '/runner/.kitman/runs/run-1/attempt-1',
        configDir: '/tmp/kitman-harness-1',
        environment: {}
      })
    )

    // Its tokens come from the copy the Runner renews, so the operator's refresh token stays out of reach.
    expect(settings?.filesystem.allowRead).toContain('~/.claude.json')
    expect(settings?.filesystem.allowRead).not.toContain('~/.claude/.credentials.json')
    expect(settings?.filesystem.allowRead).not.toContain('~/.claude')
  })

  it('reads a path srt would take for a glob literally', () => {
    const settings = srtSettings({
      writablePaths: [],
      readDeniedPaths: ['~'],
      readAllowedPaths: ['/work/[1]', '/work/plain'],
      network: { hosts: [] },
      environment: {}
    })

    expect(settings?.filesystem.allowRead).toEqual([{ path: '/work/[1]', literal: true }, '/work/plain'])
  })
})
