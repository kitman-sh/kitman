import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import { pinnedHarnesses } from '@kitman/agent-runtime/environment/harness-releases'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { egressDeciderTo } from './egress-decider.test-support'
import { fakeModelServer } from './fake-model-server.test-support'
import { fakeLoginFile, fakeSignIn } from './fake-sign-in.test-support'
import { type HarnessUnderTest, harnessesUnderTest } from './harnesses.test-support'
import { Machines, dockerObstacle, environmentWith, kitmanImage, realEngineTests } from './environments.test-support'
import { runnerHarnesses } from './runner-harnesses.test-support'

/** Starts OpenCode's terminal, as only that looks for updates, and prints what it logs about them. */
const updateCheckOf = (opencode: string | undefined) => `mkdir -p ~/.config/opencode
echo '{"update":"auto"}' >~/.config/opencode/opencode.json
timeout 90 script -qec '${opencode} --standalone' /dev/null </dev/null >/dev/null 2>&1 &
i=0
until grep -h 'update check' ~/.local/share/opencode/log/opencode.log 2>/dev/null; do i=$((i + 1)); [ $i -lt 60 ] || exit 9; sleep 1; done`

const modelAddress = '192.0.2.20:80'

const modelKey = 'kitman-planted-model-key-5b1e'

const runsTheTest = 'sh test.sh'

const fixesTheTest = `sed -i s/helo/hello/ greeting.sh && ${runsTheTest}`

/** Makes a repository in the home directory whose one test fails. */
const failingRepository = `mkdir ~/repository && cd ~/repository && git init -q
echo 'echo helo' >greeting.sh
echo 'if [ "$(sh greeting.sh)" = hello ]; then echo greeting passed; else echo greeting failed; exit 1; fi' >test.sh
! ${runsTheTest}`

/** An Environment of Kitman's image with `harness` mounted and set up, which reaches only a fake model server. */
const machineWithHarness = Effect.fnUntraced(function* (harness: HarnessUnderTest) {
  const machines = yield* Machines

  const { port, requests } = yield* fakeModelServer({
    shell: harness.shell,
    commands: [runsTheTest, fixesTheTest]
  })

  const { address } = yield* egressDeciderTo({ destination: modelAddress, port })
  const { env, harnesses, mounts } = yield* (yield* runnerHarnesses())([harness.id])

  const machine = yield* machines.create(yield* kitmanImage, {
    allowedHosts: [],
    cpus: 2,
    memoryMb: 2048,
    env,
    mounts: mounts.map(mount => ({ ...mount, readonly: true }))
  })

  yield* machines.start(machine, { address, token: 'd'.repeat(64), mediated: true })

  const { path, content } = harness.settings(`http://${modelAddress}/v1`)
  yield* machines.shell(
    machine,
    `mkdir -p "$(dirname ~/${path})"
cat >~/${path} <<'EOF'
${content}
EOF`
  )

  return {
    requests,
    shell: (script: string) => machines.shell(machine, script),
    /** What `harness` prints when it is run with `args` in the repository, signed in with the key in its environment. */
    run: (args: string) =>
      machines.shell(
        machine,
        `cd ~/repository && OPENAI_API_KEY=${modelKey} ${harnesses[harness.id]?.program} ${args} </dev/null 2>&1`
      )
  }
})

const loginDirectory = '/opt/codex-login'

/** Settings that send all Codex asks of its maker to `server`. */
const signedInCodexSettings = (server: string) => `model = "fake-model"
model_provider = "fake"
chatgpt_base_url = "${server}/backend-api"

[model_providers.fake]
name = "Fake"
base_url = "${server}/v1"
wire_api = "responses"
requires_openai_auth = true
supports_websockets = false
`

const codexWorked = /\ndone\nexit 0\n$/u

const codexSignedOut = (why: 'already used' | 'revoked') =>
  new RegExp(`because your refresh token was ${why}\\. Please log out and sign in again\\.\nexit 1\n$`, 'u')

/**
 * Two Environments with Codex signed in to one fake login, which reach only its server. The login's file is in a
 * directory both may write, or each has a copy of it. Each has a Codex home of its own, which links to the file.
 */
const environmentsWithOneLogin = Effect.fnUntraced(function* (login: 'shared' | 'copied') {
  const fs = yield* FileSystem.FileSystem
  const machines = yield* Machines
  const signIn = fakeSignIn()
  const { port } = yield* fakeModelServer({ shell: { name: 'exec_command', argument: 'cmd' }, commands: [], signIn })
  const { address } = yield* egressDeciderTo({ destination: modelAddress, port })
  const { env, harnesses, mounts } = yield* (yield* runnerHarnesses())(['codex'])
  const image = yield* kitmanImage
  const server = `http://${modelAddress}`

  const directoryWithLogin = Effect.gen(function* () {
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-login-' })
    yield* fs.writeFileString(`${directory}/auth.json`, fakeLoginFile, { mode: 0o600 })

    return directory
  })

  const environmentWithLogin = Effect.fnUntraced(function* (source: string) {
    const machine = yield* machines.create(image, {
      allowedHosts: [],
      cpus: 2,
      memoryMb: 2048,
      env: { ...env, CODEX_REFRESH_TOKEN_URL_OVERRIDE: `${server}/oauth/token` },
      mounts: [
        ...mounts.map(mount => ({ ...mount, readonly: true })),
        { source, target: loginDirectory, readonly: false }
      ]
    })

    yield* machines.start(machine, { address, token: 'e'.repeat(64), mediated: true })
    yield* machines.shell(
      machine,
      `mkdir -p ~/.codex && ln -s ${loginDirectory}/auth.json ~/.codex/auth.json
cat >~/.codex/config.toml <<'EOF'
${signedInCodexSettings(server)}
EOF`
    )

    return {
      /** What Codex prints when it is given work, and then how it exits. */
      codex: machines.shell(
        machine,
        `${harnesses.codex?.program} exec --skip-git-repo-check 'Say done' </dev/null 2>&1; echo "exit $?"`
      )
    }
  })

  const first = yield* directoryWithLogin
  const second = login === 'shared' ? first : yield* directoryWithLogin

  const { codex: codexInFirst } = yield* environmentWithLogin(first)
  const { codex: codexInSecond } = yield* environmentWithLogin(second)

  return { signIn, codexInFirst, codexInSecond }
})

realEngineTests(it => {
  it.effect(
    'starts OpenCode without a look for an update, even for a user whose settings ask for updates',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const given = yield* (yield* runnerHarnesses())(['opencode'])
        const shell = yield* environmentWith(yield* kitmanImage, given)
        const { exit, output } = yield* shell(updateCheckOf(given.harnesses.opencode?.program))

        expect(output).toContain('update check skipped')
        expect(exit).toMatchObject({ exitCode: 0 })
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )

  it.effect(
    `starts Antigravity ${pinnedHarnesses.antigravity.current.version} in an Environment without a login, where it refuses a broken settings file and asks to sign in with a valid one`,
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const given = yield* (yield* runnerHarnesses())(['antigravity'])
        const shell = yield* environmentWith(yield* kitmanImage, given)
        const agy = given.harnesses.antigravity?.program

        const promptWith = (settings: string) =>
          shell(`echo '${settings}' >/tmp/settings.json
timeout 20 ${agy} --settings /tmp/settings.json -p hello </dev/null 2>&1`)

        expect(yield* shell(`${agy} --version`)).toMatchObject({
          output: `${pinnedHarnesses.antigravity.current.version}\n`,
          exit: { exitCode: 0 }
        })
        expect(yield* shell(`${agy} login --status 2>&1`)).toMatchObject({
          output: expect.stringContaining('not signed in'),
          exit: { exitCode: 1 }
        })

        expect(yield* promptWith('{')).toMatchObject({
          output: expect.stringContaining('--settings must be a JSON object'),
          exit: { exitCode: 1 }
        })
        expect(yield* promptWith('{"colorScheme":"nonsense"}')).toMatchObject({
          output: expect.stringContaining('unrecognized value "nonsense"'),
          exit: { exitCode: 1 }
        })

        // It would wait a minute for the sign-in; `timeout` ends it with 124.
        expect(yield* promptWith('{"colorScheme":"dark"}')).toMatchObject({
          output: expect.stringMatching(/^Authentication required/u),
          exit: { exitCode: 124 }
        })
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )

  for (const harness of harnessesUnderTest)
    it.effect(
      `has ${pinnedHarnesses[harness.id].name} ${pinnedHarnesses[harness.id].current.version} fix a failing test in an Environment with an API key and a fake model`,
      ({ skip }) =>
        Effect.gen(function* () {
          skip(dockerObstacle !== undefined, dockerObstacle)

          const { requests, run, shell } = yield* machineWithHarness(harness)
          yield* shell(failingRepository)

          expect(yield* run('--version')).toContain(pinnedHarnesses[harness.id].current.version)
          yield* run(`${harness.args} 'Fix the failing test'`)

          const last = requests.findLast(({ toolOutputs }) => toolOutputs.length > 0)
          expect(last?.toolOutputs).toEqual([
            expect.stringContaining('greeting failed'),
            expect.stringContaining('greeting passed')
          ])
          expect(new Set(requests.map(({ authorization }) => authorization))).toEqual(new Set([`Bearer ${modelKey}`]))
          expect(yield* shell(`cd ~/repository && ${runsTheTest}`)).toBe('greeting passed\n')
        }).pipe(Effect.provide(BunServices.layer)),
      { timeout: 900_000 }
    )

  it.effect(
    'renews one Codex login from two Environments that share its file and take turns, against a fake sign-in server',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const { signIn, codexInFirst, codexInSecond } = yield* environmentsWithOneLogin('shared')

        for (const codex of [codexInFirst, codexInSecond, codexInFirst]) {
          signIn.expireAccess()
          expect(yield* codex).toMatch(codexWorked)
        }

        expect(signIn.renewals).toEqual([
          { presented: 'fake-refresh-0', answer: 'renewed' },
          { presented: 'fake-refresh-1', answer: 'renewed' },
          { presented: 'fake-refresh-2', answer: 'renewed' }
        ])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )

  it.effect(
    'loses a Codex login that two Environments renew at once from one shared file, against a fake sign-in server',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const { signIn, codexInFirst, codexInSecond } = yield* environmentsWithOneLogin('shared')
        signIn.expireAccess()
        signIn.holdRenewalsUntil(2)
        const atOnce = yield* Effect.all([codexInFirst, codexInSecond], { concurrency: 2 })

        expect(signIn.renewals.slice(0, 2)).toEqual([
          { presented: 'fake-refresh-0', answer: 'renewed' },
          { presented: 'fake-refresh-0', answer: 'refresh_token_reused' }
        ])
        // The other one works too if it reads the file after the first has written it.
        expect(atOnce).toContainEqual(expect.stringMatching(codexWorked))

        signIn.expireAccess()

        for (const codex of [codexInFirst, codexInSecond]) expect(yield* codex).toMatch(codexSignedOut('revoked'))
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )

  it.effect(
    'loses a Codex login that two Environments renew from a copy each, against a fake sign-in server',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const { signIn, codexInFirst, codexInSecond } = yield* environmentsWithOneLogin('copied')
        signIn.expireAccess()

        expect(yield* codexInFirst).toMatch(codexWorked)
        expect(yield* codexInSecond).toMatch(codexSignedOut('already used'))

        signIn.expireAccess()

        expect(yield* codexInFirst).toMatch(codexSignedOut('revoked'))
        expect(signIn.renewals).toEqual([
          { presented: 'fake-refresh-0', answer: 'renewed' },
          { presented: 'fake-refresh-0', answer: 'refresh_token_reused' },
          { presented: 'fake-refresh-1', answer: 'refresh_token_invalidated' }
        ])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )
})
