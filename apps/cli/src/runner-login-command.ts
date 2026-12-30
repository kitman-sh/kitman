import { type RunnerLogin, type RunnerLoginKind, sharedRunnerLoginRefusal } from '@kitman/core'
import {
  claudeLoginIn,
  hasRunnerLogin,
  keepClaudeLogin,
  removeRunnerLogin,
  runnerClaudeLogin
} from '@kitman/agent-runtime/runner-logins'
import { resolveRunnerDataDir } from '@kitman/agent-runtime/runner-storage'
import type { KitmanEffectClient } from '@kitman-sh/sdk/effect'
import * as Console from 'effect/Console'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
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

const harness = 'claude'

const kindNames: Record<RunnerLoginKind, string> = {
  setup_token: 'a setup token',
  normal: 'a normal login'
}

const riskOf = (name: string) =>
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

const howToRevoke =
  'The login still works until you revoke it at Anthropic: on claude.ai, open Settings > Account and log it out under "Where you\'re logged in". If it is not there, delete it under Settings > Claude Code.'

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

const readLogin = (loginFile: string | undefined) =>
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

const add = (command: LoginCommand, ref: string | undefined) =>
  Effect.gen(function* () {
    const { apiUrl } = command
    const client = yield* connect(apiUrl)
    const runner = yield* chosenRunner(client, command, ref)

    if (runner.ownership.kind !== 'personal')
      return yield* new CliError({ message: sharedRunnerLoginRefusal(runner.name) })
    const me = yield* client.whoami()

    if (me.actorType !== 'human' || me.userId !== runner.ownership.ownerUserId)
      return yield* new CliError({ message: `Only ${runner.name}'s owner can put a login on it` })

    if (!(yield* runsHere(apiUrl, runner.id))) return yield* notHere(runner.name)

    yield* Console.log(riskOf(runner.name))

    const answer = (yield* promptLine('Do you accept this? [y/N] ')).trim().toLowerCase()

    if (answer !== 'y' && answer !== 'yes') return yield* Console.log('Nothing stored')

    const login = yield* readLogin(command.flags.loginFile)
    const { dataDir } = yield* resolveRunnerDataDir

    yield* keepClaudeLogin(
      { dataDir, runnerId: runner.id },
      login,
      client.setRunnerLogin(runner.id, harness, { kind: login.kind })
    )

    return yield* Console.log(
      `Runner ${runner.name} now has your Claude login, ${kindNames[login.kind]}. Claude Code Steps of your own Runs use it where the Runner's sandbox is vm.\nRemove it with \`kitman runner login remove claude ${runner.id}\`.`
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
    const kept = yield* hasRunnerLogin({ dataDir, runnerId: runner.id, harness })
    const recorded = items.some(item => item.harness === harness)

    if (kept && !recorded)
      yield* Console.error(
        `This machine keeps a Claude login for ${runner.name} that Kitman has no record of. Delete it with \`kitman runner login remove claude ${runner.id}\`.`
      )

    const usable = yield* runnerClaudeLogin({ dataDir, runnerId: runner.id }).pipe(Effect.orElseSucceed(() => undefined))

    if (recorded && kept && usable === undefined)
      yield* Console.error(
        `${runner.name}'s Claude login no longer works: Claude Code signed it out. Add the login again with \`kitman runner login add claude ${runner.id}\`.`
      )

    if (recorded && !kept)
      yield* Console.error(
        `The file with ${runner.name}'s Claude login is gone from this machine. Add the login again, or remove the record with \`kitman runner login remove claude ${runner.id}\`.`
      )
  })

/** The id of the Runner to take the login from; one whose file is here needs no answer from Kitman. */
const runnerToClear = (command: LoginCommand, ref: string | undefined, dataDir: string) =>
  Effect.gen(function* () {
    if (ref === undefined) return yield* onlyMachineRunnerId

    const isDirectoryName = /^[\w-]+$/u.test(ref)

    if (isDirectoryName && (yield* hasRunnerLogin({ dataDir, runnerId: ref, harness }))) return ref
    const runner = yield* chosenRunner(yield* connect(command.apiUrl), command, ref)

    return (yield* runsHere(command.apiUrl, runner.id)) ? runner.id : yield* notHere(runner.name)
  })

/** Deletes the file before it asks Kitman to forget the login, so none outlives a Runner that Kitman no longer has. */
const remove = (command: LoginCommand, ref: string | undefined) =>
  Effect.gen(function* () {
    const { dataDir } = yield* resolveRunnerDataDir
    const runnerId = yield* runnerToClear(command, ref, dataDir)
    const deleted = yield* removeRunnerLogin({ dataDir, runnerId, harness })

    if (deleted && !command.flags.json)
      yield* Console.log(`Deleted the Claude login of Runner ${runnerId} from this machine. ${howToRevoke}`)

    const { removed } = yield* (yield* connect(command.apiUrl)).removeRunnerLogin(runnerId, harness).pipe(
      Effect.catchIf(
        // The Runner is gone or no longer this person's, and the record went with that.
        error => deleted && [403, 404, 409].includes(error.status ?? 0),
        () => Effect.succeed({ removed: false })
      )
    )

    if (command.flags.json) return yield* printJson({ runnerId, login: harness, deleted, removed })

    if (removed)
      return yield* Console.log(`Kitman no longer records a Claude login on it.${deleted ? '' : ` ${howToRevoke}`}`)

    return yield* deleted ? Effect.void : Console.log(`Runner ${runnerId} has no Claude login`)
  })

const usage =
  'runner login takes add claude [<runner>] [--login-file <path>], list [<runner>] or remove claude [<runner>]. It never takes the login itself as an argument.'

/** `kitman runner login add | list | remove`: the owner's Claude subscription login on this machine's Runner. */
export const runnerLoginCommand = (command: LoginCommand) =>
  Effect.gen(function* () {
    const [action, ...rest] = command.args

    if (action === 'list' && rest.length <= 1) return yield* list(command, command.flags.runnerId ?? rest[0])

    const [maker, ref, ...extra] = rest

    // What was typed may be the login, so no message repeats it.
    if ((action !== 'add' && action !== 'remove') || maker === undefined || extra.length > 0)
      return yield* new CliError({ message: usage })

    if (maker !== harness || ref?.startsWith('sk-') === true)
      return yield* new CliError({ message: `Kitman takes only a Claude login on a Runner. ${usage}` })

    return yield* action === 'add'
      ? add(command, command.flags.runnerId ?? ref)
      : remove(command, command.flags.runnerId ?? ref)
  })
