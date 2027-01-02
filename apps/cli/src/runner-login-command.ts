import { type RunnerLogin, type RunnerLoginHarness, RunnerLoginHarnesses, sharedRunnerLoginRefusal } from '@kitman/core'
import { GiB } from '@kitman/agent-runtime/environment/engine'
import { engineFiles } from '@kitman/agent-runtime/environment/engine-files'
import { environmentExec } from '@kitman/agent-runtime/environment/environment-exec'
import { defaultEnvironmentImage } from '@kitman/agent-runtime/environment/environment-image'
import { runnerAuthority, runnerAuthorityDirectory } from '@kitman/agent-runtime/runner-authority'
import {
  claudeLoginIn,
  claudeLoginKind,
  type CodexLogin,
  codexLoginIn,
  hasRunnerLogin,
  keepClaudeLogin,
  keepCodexLogin,
  removeRunnerLogin,
  type RunnerLoginInvalid
} from '@kitman/agent-runtime/runner-logins'
import { resolveRunnerDataDir } from '@kitman/agent-runtime/runner-storage'
import type { KitmanEffectClient } from '@kitman-sh/sdk/effect'
import * as Console from 'effect/Console'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import type * as Path from 'effect/Path'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import * as Redacted from 'effect/Redacted'
import { Prompt } from 'effect/cli'
import {
  activeWorkspaceId,
  clientFor,
  type CommandFlags,
  printRows,
  promptLine,
  requiredSessionForApi,
  resolveRunnerForCommand
} from './commands'
import { CliError } from './errors'
import { storedHerdrRunnerCredential } from './herdr-runner-credential'
import { onlyMachineRunnerId } from './machine-runners'
import { printJson } from './output'
import { OpenRunnerEngine, runnerHarnesses } from './runner-engine'
import { howToRevokeCodexLogin, howToRevokeLogin, loginKindNames } from './runner-login-text'

const displayName: Record<RunnerLoginHarness, string> = {
  claude: 'Claude',
  codex: 'Codex'
}

const revokeAdvice: Record<RunnerLoginHarness, string> = {
  claude: howToRevokeLogin,
  codex: howToRevokeCodexLogin
}

const claudeRiskOf = (name: string) =>
  [
    `Before you put your Claude subscription login on Runner ${name}:`,
    '',
    '- The code of a project it works on can read the login, and could send it to any address on the list of hosts that work may reach.',
    '- A thief could use your subscription until you revoke the login.',
    '- It gives them nothing else of Kitman or of this computer.',
    '',
    'Use a login made for scripts: run `claude setup-token` in another terminal. It cannot open the connections to your mail and files that your Claude account has. A normal login can, and works here too.',
    'The login stays in a file on this computer that only your user reads. Kitman is told that the Runner has one, its kind and when you accepted this. It does not renew the login.',
    ''
  ].join('\n')

const codexRiskOf = (name: string) =>
  [
    `Before you put your ChatGPT login for Codex on Runner ${name}:`,
    '',
    '- The code of a project it works on can read the login, and could send it to any address on the list of hosts that work may reach.',
    '- The file itself holds your name, email, account and user ids, plan, organizations and groups.',
    '- With the token (scopes openid, profile, email, offline_access, api.connectors.read, api.connectors.invoke), a thief could reach your account, profile, settings, workspace messages, transcription, usage analytics and rate-limit reset credits, file uploads for hosted apps, plugins, connectors and hosted apps (likely connected services such as Google Drive or Slack), and Codex cloud environments and threads.',
    '- With offline_access, a thief can keep renewing until you revoke the login or the token expires or is reused (which leaves your Runner with a used token).',
    '- It gives them nothing else of Kitman or of this computer.',
    '',
    "This runs Codex's own sign-in in a throwaway Environment. Your daily ~/.codex/auth.json is neither read nor copied.",
    'The login stays in a writable directory on this computer that only your user reads, so Codex itself can write a temp file and rename it when renewing. Kitman never copies, swaps, renews or uploads it.',
    'Because Codex uses single-use refresh tokens, this Runner runs one Codex Step on this login at a time (strictly in turn).',
    ''
  ].join('\n')

const guestCodexLogin = '/opt/kitman-login' as const

/** Runs Codex's own device sign-in in a throwaway Environment, never touching `~/.codex/auth.json`. */
const runCodexDeviceSignIn = ({ runnerId, dataDir }: { readonly runnerId: string; readonly dataDir: string }) =>
  Effect.gen(function* () {
    const engine = yield* (yield* OpenRunnerEngine)(runnerId).pipe(
      Effect.mapError(error => new CliError({ message: `Could not open the Runner's Engine: ${error.message}` }))
    )

    if (engine === undefined)
      return yield* new CliError({
        message: `Runner ${runnerId} has no Environment Engine installed. Run \`kitman runner engine install\` first.`
      })

    const fs = yield* FileSystem.FileSystem
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const files = engineFiles(dataDir, runnerId)
    const image = yield* defaultEnvironmentImage(files)
    const authority = yield* runnerAuthority(runnerAuthorityDirectory(dataDir, runnerId))
    const given = yield* runnerHarnesses(engine, files, Effect.succeed([]))(['codex'])
    const codexBinary = given.harnesses.codex?.program

    if (codexBinary === undefined)
      return yield* new CliError({ message: 'Codex is not available for Environments on this Runner.' })

    const staging = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-codex-signin-' })
    yield* fs.chmod(staging, 0o700)

    const environment = yield* Effect.acquireRelease(
      engine.create({
        runnerId,
        work: { kind: 'other' },
        image,
        cpus: 1,
        memory: GiB.make(2),
        mounts: [...given.mounts, { source: staging, target: guestCodexLogin, writable: true }],
        env: { ...given.env, CODEX_HOME: guestCodexLogin },
        network: { allowed: ['auth.openai.com'], blocked: [] }
      }),
      ({ id }) => Effect.ignore(engine.remove(id))
    )

    yield* engine.start(environment.id)
    yield* engine.trust(environment.id, authority.certificate)

    const [command, args] = environmentExec(files, environment.id, [
      codexBinary,
      '-c',
      'cli_auth_credentials_store="file"',
      'login',
      '--device-auth'
    ])

    const handle = yield* spawner.spawn(
      ChildProcess.make(command, args, { stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' })
    )

    const exitCode = yield* handle.exitCode

    if (exitCode !== 0)
      return yield* new CliError({ message: `Codex sign-in did not finish (exit code ${exitCode}). Nothing stored.` })

    const text = yield* fs
      .readFileString(`${staging}/auth.json`)
      .pipe(Effect.mapError(() => new CliError({ message: 'Codex did not write a login file. Nothing stored.' })))

    return yield* Effect.fromResult(codexLoginIn(text))
  }).pipe(
    Effect.scoped,
    Effect.mapError(error =>
      error instanceof CliError ? error : new CliError({ message: `Codex sign-in failed: ${error.message}` })
    )
  )

/** Runs Codex's own device sign-in in a throwaway Environment; tests substitute one without KVM. */
export const CodexDeviceSignIn = Context.Reference<
  (input: {
    readonly runnerId: string
    readonly dataDir: string
  }) => Effect.Effect<
    CodexLogin,
    CliError | RunnerLoginInvalid,
    FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
  >
>('kitman/cli/CodexDeviceSignIn', {
  defaultValue: () => runCodexDeviceSignIn
})

type LoginCommand = {
  readonly args: readonly string[]
  readonly apiUrl: string
  readonly flags: CommandFlags
}

const connect = (apiUrl: string) => Effect.flatMap(requiredSessionForApi(apiUrl), session => clientFor(apiUrl, session))

/** The Runner a person named, else the only one this machine runs as a service. */
const chosenRunner = (client: KitmanEffectClient, command: LoginCommand, ref: string | undefined) =>
  Effect.gen(function* () {
    if (ref === undefined) return yield* client.getRunner(yield* onlyMachineRunnerId)

    return yield* resolveRunnerForCommand(client, yield* activeWorkspaceId(command.flags), ref)
  })

const runsHere = (apiUrl: string, runnerId: string) =>
  Effect.map(storedHerdrRunnerCredential(apiUrl, runnerId), credential => credential !== undefined)

const notHere = (name: string) =>
  new CliError({ message: `This machine does not run ${name}. Run this on the machine that does.` })

const readClaudeLoginInput = (loginFile: string | undefined) =>
  Effect.gen(function* () {
    const text =
      loginFile === undefined
        ? Redacted.value(yield* Prompt.run(Prompt.Hidden({ message: 'Paste the login (it stays hidden):' })))
        : yield* Effect.flatMap(FileSystem.FileSystem, fs => fs.readFileString(loginFile)).pipe(
            // Its path may be a login typed in the wrong place, so it is not repeated.
            Effect.mapError(() => new CliError({ message: 'The file --login-file names cannot be read' }))
          )

    return yield* Effect.fromResult(claudeLoginIn(text))
  })

const add = (command: LoginCommand, harness: RunnerLoginHarness, ref: string | undefined) =>
  Effect.gen(function* () {
    const { apiUrl } = command

    if (harness === 'codex' && command.flags.loginFile !== undefined)
      return yield* new CliError({
        message:
          "`kitman runner login add codex` runs Codex's own sign-in in a throwaway Environment and does not take --login-file."
      })

    const client = yield* connect(apiUrl)
    const runner = yield* chosenRunner(client, command, ref)

    if (runner.ownership.kind !== 'personal')
      return yield* new CliError({ message: sharedRunnerLoginRefusal(runner.name) })
    const me = yield* client.whoami()

    if (me.actorType !== 'human' || me.userId !== runner.ownership.ownerUserId)
      return yield* new CliError({ message: `Only ${runner.name}'s owner can put a login on it` })

    if (!(yield* runsHere(apiUrl, runner.id))) return yield* notHere(runner.name)

    yield* Console.log(harness === 'codex' ? codexRiskOf(runner.name) : claudeRiskOf(runner.name))

    const answer = (yield* promptLine('Do you accept this? [y/N] ')).trim().toLowerCase()

    if (answer !== 'y' && answer !== 'yes') return yield* Console.log('Nothing stored')

    const { dataDir } = yield* resolveRunnerDataDir

    if (harness === 'codex') {
      const signIn = yield* CodexDeviceSignIn
      const login = yield* signIn({ runnerId: runner.id, dataDir })

      yield* keepCodexLogin(
        { dataDir, runnerId: runner.id },
        login,
        client.setRunnerLogin(runner.id, 'codex', { kind: 'normal' })
      )

      return yield* Console.log(
        `Runner ${runner.name} now has your ChatGPT login for Codex. Codex Steps of yours in \`vm\` use it, strictly one at a time.\nRemove it with \`kitman runner login remove codex ${runner.id}\`.`
      )
    }

    const login = yield* readClaudeLoginInput(command.flags.loginFile)
    const kind = claudeLoginKind(login)

    yield* keepClaudeLogin(
      { dataDir, runnerId: runner.id },
      login,
      client.setRunnerLogin(runner.id, 'claude', { kind })
    )

    return yield* Console.log(
      `Runner ${runner.name} now has your Claude login, ${loginKindNames[kind]}. Claude Code Steps of yours in \`vm\` use it.\nRemove it with \`kitman runner login remove claude ${runner.id}\`.`
    )
  }).pipe(Effect.catchTag('QuitError', () => Console.log('Nothing stored')))

const loginRow = ({ harness: maker, kind, acceptedAt }: RunnerLogin) => ({ login: maker, kind, acceptedAt })

const list = (command: LoginCommand, ref: string | undefined) =>
  Effect.gen(function* () {
    const client = yield* connect(command.apiUrl)
    const runner = yield* chosenRunner(client, command, ref)
    const { items } = yield* client.listRunnerLogins(runner.id)

    yield* printRows(items.map(loginRow), command.flags.json)

    if (!(yield* runsHere(command.apiUrl, runner.id))) return
    const { dataDir } = yield* resolveRunnerDataDir

    for (const harness of RunnerLoginHarnesses) {
      const kept = yield* hasRunnerLogin({ dataDir, runnerId: runner.id, harness })
      const recorded = items.some(item => item.harness === harness)

      if (kept && !recorded)
        yield* Console.error(
          `This machine keeps a ${displayName[harness]} login for ${runner.name} that Kitman has no record of. Delete it with \`kitman runner login remove ${harness} ${runner.id}\`.`
        )

      if (recorded && !kept)
        yield* Console.error(
          `The file with ${runner.name}'s ${displayName[harness]} login is gone from this machine. Add the login again, or remove the record with \`kitman runner login remove ${harness} ${runner.id}\`.`
        )
    }
  })

/** The id of the Runner to take the login from; one whose file is here needs no answer from Kitman. */
const runnerToClear = (command: LoginCommand, harness: RunnerLoginHarness, ref: string | undefined, dataDir: string) =>
  Effect.gen(function* () {
    if (ref === undefined) return yield* onlyMachineRunnerId

    const isDirectoryName = /^[\w-]+$/u.test(ref)

    if (isDirectoryName && (yield* hasRunnerLogin({ dataDir, runnerId: ref, harness }))) return ref
    const runner = yield* chosenRunner(yield* connect(command.apiUrl), command, ref)

    return (yield* runsHere(command.apiUrl, runner.id)) ? runner.id : yield* notHere(runner.name)
  })

/** Deletes the file before it asks Kitman to forget the login, so none outlives a Runner that Kitman no longer has. */
const remove = (command: LoginCommand, harness: RunnerLoginHarness, ref: string | undefined) =>
  Effect.gen(function* () {
    const { dataDir } = yield* resolveRunnerDataDir
    const runnerId = yield* runnerToClear(command, harness, ref, dataDir)
    const deleted = yield* removeRunnerLogin({ dataDir, runnerId, harness })
    const name = displayName[harness]
    const revoke = revokeAdvice[harness]

    if (deleted && !command.flags.json)
      yield* Console.log(`Deleted the ${name} login of Runner ${runnerId} from this machine. ${revoke}`)

    const { removed } = yield* (yield* connect(command.apiUrl)).removeRunnerLogin(runnerId, harness).pipe(
      Effect.catchIf(
        // The Runner is gone or no longer this person's, and the record went with that.
        error => deleted && [403, 404, 409].includes(error.status ?? 0),
        () => Effect.succeed({ removed: false })
      )
    )

    if (command.flags.json) return yield* printJson({ runnerId, login: harness, deleted, removed })

    if (removed)
      return yield* Console.log(`Kitman no longer records a ${name} login on it.${deleted ? '' : ` ${revoke}`}`)

    return yield* deleted ? Effect.void : Console.log(`Runner ${runnerId} has no ${name} login`)
  })

const usage =
  'runner login takes add claude [<runner>] [--login-file <path>], add codex [<runner>], list [<runner>] or remove claude|codex [<runner>]. It never takes the login itself as an argument.'

const isLoginHarness = (value: string): value is RunnerLoginHarness =>
  RunnerLoginHarnesses.some(known => known === value)

/** `kitman runner login add | list | remove`: the owner's Claude or Codex subscription login on this machine's Runner. */
export const runnerLoginCommand = (command: LoginCommand) =>
  Effect.gen(function* () {
    const [action, ...rest] = command.args

    if (action === 'list' && rest.length <= 1) return yield* list(command, command.flags.runnerId ?? rest[0])

    const [maker, ref, ...extra] = rest

    // What was typed may be the login, so no message repeats it.
    if ((action !== 'add' && action !== 'remove') || maker === undefined || extra.length > 0)
      return yield* new CliError({ message: usage })

    if (!isLoginHarness(maker) || ref?.startsWith('sk-') === true)
      return yield* new CliError({ message: `Kitman takes only a Claude or Codex login on a Runner. ${usage}` })

    return yield* action === 'add'
      ? add(command, maker, command.flags.runnerId ?? ref)
      : remove(command, maker, command.flags.runnerId ?? ref)
  })
