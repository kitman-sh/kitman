import type {
  AcceptedDeploy,
  PairingCredentials,
  PairingRedeem,
  RepoBinding,
  RepositoryFrontend,
  RunnerCredentialProvisionInput,
  RunnerRole
} from '@kitman/core'
import { acceptedDeployText } from '@kitman/core/accepted-deploy'
import { onboardingTask } from '@kitman/core/repository-onboarding'
import { repositoryKey } from '@kitman/core/run-launch'
import { CommandFailed, runCommand } from '@kitman/agent-runtime/command'
import { detectHarnesses } from '@kitman/agent-runtime/harness-detection'
import { deployRunnerCapabilities, herdrRunnerCapabilities } from '@kitman/agent-runtime/herdr-capabilities'
import { detectChecks, readConventions } from '@kitman/agent-runtime/repository-conventions'
import { localFrontends } from '@kitman/agent-runtime/repository-readiness'
import { runnerSliceName } from '@kitman/agent-runtime/runner-slice'
import { KitmanEffectClient } from '@kitman-sh/sdk/effect'
import {
  declaredSurfaceNames,
  evaluateRepositoryConfig,
  findRepositoryConfig,
  repositoryConfigFile
} from '@kitman-sh/sdk/repository/evaluate'
import * as Config from 'effect/Config'
import * as Console from 'effect/Console'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import * as Result from 'effect/Result'
import type * as Terminal from 'effect/Terminal'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { hostname } from 'node:os'
import { acceptDeploy, dockerRootWarning, keepToDeploys, namedDeploy, withAcceptedDeploy } from './accepted-deploys'
import { normalizeApiUrl, readAuthStore, storeAgentCredential, storeSession, type StoredSession } from './auth'
import {
  browserSession,
  clientFor,
  harnessSync,
  promptLine,
  requireOpenApi,
  resolveApiUrl,
  sessionForApiWithRefresh
} from './commands'
import { localConfigPath, readUserConfig, userHarnessSyncPath, writeUserConfig } from './config'
import { CliError } from './errors'
import {
  herdrRunnerCredentialCheck,
  herdrRunnerCredentialName,
  provisionHerdrRunnerCredential,
  writeRunnerCredentialFile
} from './herdr-runner-credential'
import { rememberMachine } from './joined-machine'
import { installManagedKitman, managedKitmanPath, runningManagedInstall } from './managed-install'
import { adoptRunnerServices } from './machine-runners'
import { generateAgentKeyPair } from './mcp-auth'
import { toStoredSession } from './oauth'
import { type RunnerStart, serviceRunnerStart } from './runner-service-command'
import { joinForVms, rememberSpentPairing, spentPairing } from './vm-joining'
import { Git, parseGitRemote, repoBindingInputFromCurrentRepo } from './repo-binding-setup'

type Outcome = 'set_up' | 'already' | 'repaired' | 'skipped'

type Ask = (prompt: string, fallback: string) => Effect.Effect<string, Error, Terminal.Terminal>

type Confirm = (prompt: string, fallback: boolean) => Effect.Effect<boolean, Error, Terminal.Terminal>

type Step = { readonly name: string; readonly outcome: Outcome; readonly detail: string }

/** Prints what one step of setting up a machine came to. */
export type StepReport = (name: string, outcome: Outcome, detail: string) => Effect.Effect<void>

/** The person signed in on this machine, and the Workspace its Runner is for. */
type Pairing = { readonly session: StoredSession; readonly workspaceId: string; readonly userId: string }

type RunnerServiceSpec = {
  readonly runnerId: string
  readonly name: string
  /** The systemd slice it runs in, which holds its Step scopes too. */
  readonly slice: string
  readonly command: readonly string[]
  readonly workingDirectory: string
  readonly path: string
}

/** This machine's user-service manager: systemd on Linux, launchd on macOS; tests substitute a fake. */
export const ServiceManager = Context.Reference<{
  readonly platform: NodeJS.Platform
  readonly run: (
    command: string,
    args: readonly string[]
  ) => Effect.Effect<string, Error, ChildProcessSpawner.ChildProcessSpawner>
  /** Runs a command on this terminal, such as a log that follows. */
  readonly attach: (
    command: string,
    args: readonly string[]
  ) => Effect.Effect<void, Error, ChildProcessSpawner.ChildProcessSpawner>
}>('kitman/cli/ServiceManager', {
  defaultValue: () => ({
    platform: process.platform,
    run: (command, args) => runCommand(command, args),
    attach: (command, args) =>
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

        const handle = yield* spawner.spawn(
          ChildProcess.make(command, args, { stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' })
        )

        const exitCode = yield* handle.exitCode

        if (exitCode !== 0) return yield* new CommandFailed({ command, reason: `exit code ${exitCode}` })
      }).pipe(Effect.scoped)
  })
})

/** Logs a person in; tests substitute a session. */
export const Login = Context.Reference<(apiUrl: string) => ReturnType<typeof browserSession>>('kitman/cli/Login', {
  defaultValue: () => browserSession
})

const outcomeLabel: Record<Outcome, string> = {
  set_up: 'set up',
  already: 'already set up',
  repaired: 'repaired',
  skipped: 'skipped'
}

/** `kitman init`: sets up, or repairs, everything a developer needs to run work from this repository. */
export function initCommand(args: readonly string[]) {
  return Effect.gen(function* () {
    const flags = parseInitFlags(args)
    const apiUrl = yield* resolveApiUrl(flags.apiUrl)
    const steps: Step[] = []

    const step = (name: string, outcome: Outcome, detail: string) =>
      Effect.andThen(
        Effect.sync(() => steps.push({ name, outcome, detail })),
        Console.log(`${name}: ${outcomeLabel[outcome]} (${detail})`)
      )

    const ask: Ask = (prompt, fallback) =>
      flags.yes
        ? Effect.succeed(fallback)
        : promptLine(fallback === '' ? `${prompt}: ` : `${prompt} [${fallback}]: `).pipe(
            Effect.map(answer => answer.trim() || fallback)
          )

    const confirm: Confirm = (prompt, fallback) =>
      Effect.map(ask(`${prompt} (y/n)`, fallback ? 'y' : 'n'), answer => /^y(es)?$/i.test(answer))

    const existingSession = yield* sessionForApiWithRefresh(apiUrl)
    const session: StoredSession = existingSession ?? (yield* (yield* Login)(apiUrl))
    yield* step('Login', existingSession === undefined ? 'set_up' : 'already', apiUrl)

    const client = yield* clientFor(apiUrl, session)
    const me = yield* client.whoami()

    if (me.actorType !== 'human') return yield* new CliError({ message: 'kitman init needs a person logged in' })

    const remoteUrl = yield* (yield* Git)(['remote', 'get-url', 'origin']).pipe(Effect.orElseSucceed(() => ''))

    if (remoteUrl === '')
      return yield* new CliError({ message: 'Run kitman init inside a git checkout with an origin' })
    const remote = parseGitRemote(remoteUrl)
    const user = yield* readUserConfig()
    const local = yield* readUserConfig(yield* localConfigPath)
    const workspaces = (yield* client.listWorkspaces()).items
    const configured = local?.activeWorkspaceId ?? user?.activeWorkspaceId
    const current = workspaces.find(workspace => workspace.id === configured)

    const workspace =
      current ??
      (workspaces.length === 1
        ? workspaces[0]
        : workspaces.length > 1
          ? yield* pickWorkspace(workspaces, ask)
          : yield* client.createWorkspace({
              name: yield* ask('Name your new Workspace', remote.owner.split('/')[0] ?? remote.owner)
            }))

    if (workspace === undefined) return yield* new CliError({ message: 'No Workspace to use' })
    yield* writeUserConfig({ ...user, apiUrl, activeWorkspaceId: workspace.id })
    yield* step('Workspace', current === undefined ? 'set_up' : 'already', workspace.name)

    yield* writeUserConfig({ ...local, apiUrl, activeWorkspaceId: workspace.id }, yield* localConfigPath)

    const bindings = (yield* client.listRepoBindings(workspace.id)).items
    const bound = bindings.find(binding => matchesRemote(binding, remoteUrl))

    const binding = bound ?? (yield* client.createRepoBinding(workspace.id, yield* repoBindingInputFromCurrentRepo))
    yield* step(
      'Repository',
      bound === undefined ? (current === undefined ? 'set_up' : 'repaired') : 'already',
      `${remote.owner}/${remote.name}`
    )

    yield* runnerStep(client, { apiUrl, session, workspaceId: workspace.id, userId: me.userId }, step)

    const detected = yield* detectHarnesses

    if (detected.harnesses.length === 0)
      yield* step(
        'Harness',
        'skipped',
        `none logged in: ${detected.unavailable.map(harness => harness.missing.join(', ')).join('; ')}`
      )
    else {
      const syncPath = yield* userHarnessSyncPath
      const before = yield* readText(syncPath)

      yield* harnessSync(['sync'])

      const after = yield* readText(syncPath)

      yield* step('Harness', before === undefined ? 'set_up' : before === after ? 'already' : 'repaired', 'synced')
    }

    const { checksMissing, configPath } = yield* verificationStep(confirm, step)

    const surface = yield* surfaceOfferStep(client, workspace.id, binding, bound !== undefined, configPath)

    if (checksMissing || surface.offerSurface)
      yield* onboardingStep(
        client,
        workspace.id,
        binding,
        { checksMissing, offerSurface: surface.offerSurface, frontends: surface.frontends },
        { ask, confirm },
        step
      )

    const changed = steps.filter(entry => entry.outcome === 'set_up' || entry.outcome === 'repaired')

    yield* Console.log(
      changed.length === 0
        ? 'Nothing to change: Kitman is already set up here.'
        : `Set up ${changed.map(entry => entry.name).join(', ')}. Start work with kitman run start build "<what to build>".`
    )
  })
}

/**
 * `kitman pair [<code>] [--vm] [--credential-file <path>]`: signs this machine in with a Pairing Code, or resumes with its
 * stored session, keeps its Runner running and syncs its Harnesses. A code minted for a Runner pairs that Runner alone.
 * With `--deploy <repository> <target> [--allow <name>,<name>]` that Runner has the role deploy, and this machine accepts
 * that deploy, setting those variables. With `--vm` the machine is first checked for VMs, and then runs its checks in them.
 */
export function pairCommand(given: readonly string[]) {
  return Effect.gen(function* () {
    const args = given.filter(arg => arg !== '--vm')
    const vm = args.length < given.length
    const code = args[0]?.startsWith('-') === false ? args[0] : undefined
    const deployFlag = yield* deployOfFlag(code === undefined ? args : args.slice(1))
    const { deploy } = deployFlag
    const { credentialFile, rest } = credentialFileFlag(deployFlag.rest)
    const flags = parseInitFlags(rest)

    if (vm && (deploy !== undefined || credentialFile !== undefined))
      return yield* new CliError({
        message:
          deploy === undefined
            ? '--vm installs the Runner on this machine, and --credential-file starts it elsewhere; use one of them'
            : '--vm runs checks and agents in VMs, and --deploy joins a machine that runs none; use one of them'
      })

    if (deploy !== undefined) {
      if (credentialFile !== undefined)
        return yield* new CliError({
          message:
            '--deploy records what this machine accepts, and --credential-file starts the Runner elsewhere; run kitman runner deploys accept <repository> <target> [--allow <name>,<name>] where it runs'
        })

      // What the record cannot take fails here, before the code is spent.
      yield* withAcceptedDeploy(deploy)
    }

    const apiUrl = yield* resolveApiUrl(flags.apiUrl)

    const step = (name: string, outcome: Outcome, detail: string) =>
      Console.log(`${name}: ${outcomeLabel[outcome]} (${detail})`)

    if (vm) return yield* pairForVms(apiUrl, code, step)

    if (code === undefined) {
      if (credentialFile !== undefined)
        return yield* new CliError({ message: '--credential-file needs a Pairing Code minted for a Runner' })

      return yield* pairAsOwner(apiUrl, yield* storedPairing(apiUrl), 'already', deploy, step)
    }

    yield* requireOpenApi(apiUrl)

    const { redeemed, keys } = yield* redeemPairingCode(apiUrl, code, deploy === undefined ? {} : { role: 'deploy' })

    if ('runnerId' in redeemed) {
      const credential = { agentId: redeemed.agentIdentityId, hostId: redeemed.credentialHostId, ...keys }

      if (credentialFile !== undefined) {
        yield* writeRunnerCredentialFile(credentialFile, { apiUrl, runnerId: redeemed.runnerId, ...credential })

        return yield* step(
          'Runner credential',
          'set_up',
          `${credentialFile}; start each replica with kitman runner start --credential-file ${credentialFile}`
        )
      }

      yield* rememberMachine()
      yield* storeAgentCredential(apiUrl, herdrRunnerCredentialName(redeemed.runnerId), credential)
      yield* writeUserConfig({ ...(yield* readUserConfig()), apiUrl })
      yield* step('Runner', 'set_up', redeemed.runnerId)

      if (deploy !== undefined || redeemed.role === 'deploy') yield* joinForDeploys(redeemed.runnerId, deploy, step)

      return yield* runnerServiceStep(apiUrl, redeemed.runnerId, { fresh: true, keyed: true }, step)
    }

    const pairing = yield* storeRedeemedSession(apiUrl, redeemed)

    if (credentialFile !== undefined)
      return yield* new CliError({
        message:
          'This Pairing Code signed you in here and pairs no Runner, so there is no Runner credential to write. Run kitman pair to pair this machine as you, or mint a code with Pair a shared Runner.'
      })

    yield* pairAsOwner(apiUrl, pairing, 'set_up', deploy, step)
  })
}

/** Spends `code`, giving Kitman the public key of `keys` for a Runner it may name. */
export const redeemPairingCode = (apiUrl: string, code: string, asked: Pick<PairingRedeem, 'role' | 'sandbox'>) =>
  Effect.gen(function* () {
    const keys = yield* generateAgentKeyPair
    const anonymous = new KitmanEffectClient({ baseUrl: apiUrl, fetch: yield* FetchHttpClient.Fetch })

    const redeemed = yield* anonymous.redeemPairingCode({
      code,
      // SAFETY: generateAgentKeyPair returns an Ed25519 public JWK.
      publicKey: keys.publicKeyJwk as RunnerCredentialProvisionInput['publicKey'],
      ...asked
    })

    return { redeemed, keys }
  })

/** `kitman pair [<code>] --vm`. The code is only spent once this machine has started a VM. */
const pairForVms = (apiUrl: string, code: string | undefined, step: StepReport) =>
  Effect.gen(function* () {
    if ((yield* ServiceManager).platform !== 'linux')
      return yield* new CliError({ message: 'kitman pair --vm needs Linux: only there does Kitman start VMs' })

    // What no check of the machine would change fails first.
    const signedIn = code === undefined ? yield* storedPairing(apiUrl) : undefined

    if (code !== undefined) yield* requireOpenApi(apiUrl)

    const asOwner = (pairing: Pairing, login: Outcome) =>
      Effect.gen(function* () {
        yield* step('Login', login, apiUrl)
        const client = yield* clientFor(apiUrl, pairing.session)
        const { runnerId, role } = yield* registeredRunner(client, { apiUrl, ...pairing }, step)

        return { runnerId, role, owner: client }
      })

    const asRunner = (runnerId: string, role: RunnerRole | undefined, outcome: Outcome) =>
      Effect.as(step('Runner', outcome, runnerId), { runnerId, role, owner: undefined })

    const register = Effect.gen(function* () {
      if (code === undefined) return yield* asOwner(signedIn ?? (yield* storedPairing(apiUrl)), 'already')
      const before = yield* spentPairing(code)

      if (before !== undefined)
        return before.runnerId === undefined
          ? yield* asOwner(yield* storedPairing(apiUrl), 'already')
          : yield* asRunner(before.runnerId, undefined, 'already')

      const { redeemed, keys } = yield* redeemPairingCode(apiUrl, code, { sandbox: 'vm' })

      if ('runnerId' in redeemed) {
        const { agentIdentityId: agentId, credentialHostId: hostId, runnerId, role } = redeemed

        yield* rememberMachine()
        yield* storeAgentCredential(apiUrl, herdrRunnerCredentialName(runnerId), { agentId, hostId, ...keys })
        yield* writeUserConfig({ ...(yield* readUserConfig()), apiUrl })

        if (role !== 'deploy') yield* rememberSpentPairing(code, runnerId)

        return yield* asRunner(runnerId, role, 'set_up')
      }

      const pairing = yield* storeRedeemedSession(apiUrl, redeemed)
      yield* rememberSpentPairing(code, undefined)

      return yield* asOwner(pairing, 'set_up')
    })

    yield* joinForVms({
      apiUrl,
      code,
      register,
      startService: ({ runnerId, owner }) =>
        Effect.gen(function* () {
          const skipped = yield* runnerServiceStep(apiUrl, runnerId, { fresh: true, keyed: true }, step)

          if (skipped !== undefined) return yield* new CliError({ message: `The Runner has no service: ${skipped}` })

          if (owner === undefined) return
          yield* adoptRunnerServices(apiUrl)

          if ((yield* detectHarnesses).harnesses.length > 0)
            yield* step('Harness', 'set_up', `${(yield* harnessSync(['sync'])).join(', ')} synced`)
        }),
      step
    })
  })

/** Keeps the Runner to deploys on this machine, which accepts `deploy`, and says when its user is root here. */
const joinForDeploys = (
  runnerId: string,
  deploy: AcceptedDeploy | undefined,
  step: (name: string, outcome: Outcome, detail: string) => Effect.Effect<void>
) =>
  Effect.gen(function* () {
    yield* keepToDeploys(runnerId)

    if (deploy !== undefined) {
      const now = yield* acceptDeploy(deploy)

      yield* step('Deploys', now.added ? 'set_up' : 'already', `accepts ${acceptedDeployText(now.deploy)}`)
    }

    const warning = yield* dockerRootWarning

    if (warning !== undefined) yield* Console.log(warning)
  })

/** Keeps the owner's Runner on this machine running and syncs its Harnesses, which one that only deploys needs none of. */
const pairAsOwner = (
  apiUrl: string,
  pairing: Pairing,
  login: Outcome,
  deploy: AcceptedDeploy | undefined,
  step: (name: string, outcome: Outcome, detail: string) => Effect.Effect<void>
) =>
  Effect.gen(function* () {
    yield* step('Login', login, apiUrl)
    yield* runnerStep(yield* clientFor(apiUrl, pairing.session), { apiUrl, deploy, ...pairing }, step)
    yield* adoptRunnerServices(apiUrl)

    if (deploy !== undefined) return

    const detected = yield* detectHarnesses

    if (detected.harnesses.length === 0)
      return yield* step(
        'Harness',
        'skipped',
        `none logged in: ${detected.unavailable.map(harness => harness.missing.join(', ')).join('; ')}`
      )

    const synced = yield* harnessSync(['sync'])

    yield* step('Harness', 'set_up', `${synced.join(', ')} synced`)
  })

/** What `--deploy <repository> <target> [--allow <name>,<name>]` names, and the other arguments. */
const deployOfFlag = (args: readonly string[]) =>
  Effect.gen(function* () {
    const at = args.indexOf('--deploy')

    if (at === -1) return { deploy: undefined, rest: args }

    const others = [...args.slice(0, at), ...args.slice(at + 3)]

    if (others.at(-1) === '--allow') return yield* new CliError({ message: '--allow requires variable names' })

    const allowed = others.filter((_, index) => others[index - 1] === '--allow')
    const rest = others.filter((arg, index) => arg !== '--allow' && others[index - 1] !== '--allow')

    return { deploy: yield* namedDeploy(args[at + 1], args[at + 2], allowed), rest }
  })

const credentialFileFlag = (args: readonly string[]) => {
  const at = args.indexOf('--credential-file')

  if (at === -1) return { credentialFile: undefined, rest: args }
  const credentialFile = args[at + 1]

  if (!credentialFile) throw new Error('--credential-file requires a path')

  return { credentialFile, rest: [...args.slice(0, at), ...args.slice(at + 2)] }
}

/** Stores the owner's session and Workspace a redeemed code gave, before anything else can fail. */
const storeRedeemedSession = (apiUrl: string, credentials: PairingCredentials) =>
  Effect.gen(function* () {
    const session = toStoredSession({
      access_token: credentials.accessToken,
      ...(credentials.refreshToken === undefined ? undefined : { refresh_token: credentials.refreshToken }),
      ...(credentials.expiresIn === undefined ? undefined : { expires_in: credentials.expiresIn })
    })

    const { sessions } = yield* readAuthStore()
    yield* rememberMachine(sessions[normalizeApiUrl(apiUrl)] === undefined ? normalizeApiUrl(apiUrl) : undefined)
    yield* storeSession(apiUrl, session)
    yield* writeUserConfig({ ...(yield* readUserConfig()), apiUrl, activeWorkspaceId: credentials.workspaceId })

    return { session, workspaceId: credentials.workspaceId, userId: credentials.userId }
  })

/** The owner signed in on this machine, to finish a pairing without a new code. */
const storedPairing = (apiUrl: string) =>
  Effect.gen(function* () {
    const session = yield* sessionForApiWithRefresh(apiUrl)

    if (session === undefined)
      return yield* new CliError({
        message: `kitman pair needs a Pairing Code: nobody is signed in to ${apiUrl} here. Copy the pairing command from the Runners page in Kitman; it carries a new code.`
      })
    const me = yield* (yield* clientFor(apiUrl, session)).whoami()

    if (me.actorType !== 'human') return yield* new CliError({ message: 'kitman pair needs a person signed in' })
    const workspaceId = (yield* readUserConfig())?.activeWorkspaceId ?? me.activeWorkspaceId ?? me.workspaceId

    if (workspaceId === undefined)
      return yield* new CliError({ message: 'No active Workspace. Run kitman workspace use <workspace>.' })

    return { session, workspaceId, userId: me.userId }
  })

type InitFlags = { apiUrl?: string; yes: boolean }

const parseInitFlags = (args: readonly string[]) => {
  const flags: InitFlags = { yes: false }

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]

    if (arg === '--yes' || arg === '-y') flags.yes = true
    else if (arg === '--api-url') {
      const value = args[++index]

      if (!value) throw new Error('--api-url requires a value')
      flags.apiUrl = value
    } else throw new Error(`Unknown option: ${arg}`)
  }

  return flags
}

const pickWorkspace = <W extends { readonly name: string; readonly slug: string }>(
  workspaces: readonly W[],
  ask: Ask
) =>
  Effect.gen(function* () {
    const first = workspaces[0]

    if (first === undefined) return undefined
    const answer = yield* ask(`Workspace (${workspaces.map(workspace => workspace.slug).join(', ')})`, first.slug)

    return workspaces.find(workspace => workspace.slug === answer || workspace.name === answer) ?? first
  })

const matchesRemote = (binding: RepoBinding, remoteUrl: string) =>
  binding.status === 'active' &&
  repositoryKey(binding.repositoryUrl ?? `https://${binding.host}/${binding.owner}/${binding.name}`) ===
    repositoryKey(remoteUrl)

type RunnerRegistration = Pairing & { readonly apiUrl: string; readonly deploy?: AcceptedDeploy | undefined }

const runnerStep = (client: KitmanEffectClient, input: RunnerRegistration, step: StepReport) =>
  Effect.gen(function* () {
    const { runnerId, role, fresh, keyed } = yield* registeredRunner(client, input, step)

    if (role === 'deploy') yield* joinForDeploys(runnerId, input.deploy, step)

    yield* runnerServiceStep(input.apiUrl, runnerId, { fresh, keyed }, step)
  })

/** This machine's Runner, registered unless it is, with a credential Kitman accepts. */
const registeredRunner = (client: KitmanEffectClient, input: RunnerRegistration, step: StepReport) =>
  Effect.gen(function* () {
    const name = yield* machineName
    const role: RunnerRole | undefined = input.deploy === undefined ? undefined : 'deploy'
    const runners = (yield* client.listRunners(input.workspaceId)).items

    const owned = runners.filter(
      runner =>
        runner.ownership.kind === 'personal' &&
        runner.ownership.ownerUserId === input.userId &&
        runner.name === name &&
        runner.status === 'active'
    )

    // Without `--deploy` a machine that joined only to deploy keeps that Runner, rather than gain one that runs agents.
    const listed = owned.find(runner => runner.role === role) ?? (role === undefined ? owned[0] : undefined)

    const check = listed === undefined ? undefined : yield* herdrRunnerCredentialCheck(input.apiUrl, listed.id)

    const runner =
      listed ??
      (yield* client.registerRunner(input.workspaceId, {
        name,
        ...(role === undefined ? undefined : { role }),
        capabilities:
          role === undefined
            ? herdrRunnerCapabilities({ harnesses: yield* detectHarnesses })
            : deployRunnerCapabilities(),
        labels: ['kitman-runner', 'kitman-loop', 'herdr']
      })).runner

    const keyed = check !== 'accepted'

    if (keyed) {
      yield* rememberMachine()
      yield* provisionHerdrRunnerCredential({ apiUrl: input.apiUrl, accessToken: input.session.accessToken, runner })
    }

    yield* step(
      'Runner',
      check === undefined ? 'set_up' : keyed ? 'repaired' : 'already',
      `${name}${check === undefined ? '' : credentialNote[check]}`
    )

    return { runnerId: runner.id, role: listed?.role ?? role, fresh: listed === undefined, keyed }
  })

/**
 * Installs the managed `kitman` and keeps Runner `runnerId`'s service running, restarting it onto a new key. Gives why
 * it left the service out, if it did.
 */
const runnerServiceStep = (
  apiUrl: string,
  runnerId: string,
  change: { readonly fresh: boolean; readonly keyed: boolean },
  step: StepReport
) =>
  Effect.gen(function* () {
    const manager = yield* ServiceManager
    const skipped = (why: string) => Effect.as(step('Runner service', 'skipped', why), why)

    if (manager.platform === 'linux' || manager.platform === 'darwin') {
      const managed = (yield* runningManagedInstall(manager.platform))
        ? 'running'
        : yield* installManagedKitman(apiUrl, manager.platform)

      if (managed === undefined)
        return yield* skipped(
          `${apiUrl} serves no kitman to install; start it yourself with kitman runner start --runner ${runnerId}`
        )

      if (managed !== 'running') yield* step('kitman', managed.installed ? 'set_up' : 'already', managed.version)
    }

    const spec = yield* managedRunnerService(runnerId, apiUrl)
    const service = yield* runnerService(spec)

    if (service.state === 'unsupported') return yield* skipped(`start it yourself with kitman runner start ${runnerId}`)

    if (service.state === 'foreign')
      return yield* skipped(
        `${foreignRunnerServiceNote(service.file, runnerId)}; remove it and run this again, or start the Runner yourself with kitman runner start ${runnerId}`
      )

    if (service.state === 'running' && !change.keyed) {
      yield* step('Runner service', 'already', 'running')

      return undefined
    }

    if (service.state === 'running') yield* restartRunnerService(spec.name)
    yield* step('Runner service', change.fresh ? 'set_up' : 'repaired', 'started')

    return undefined
  })

const credentialNote = { missing: ', credential restored', refused: ', credential re-keyed', accepted: '' } as const

/** The hostname names this machine's personal Runner. */
const machineName = Effect.map(Config.option(Config.String('KITMAN_RUNNER_NAME')), name =>
  Option.getOrElse(name, () => hostname())
)

/**
 * The service that runs Runner `runnerId` from the managed `kitman`, with this process's PATH behind the managed bin
 * directory, so the `kitman` its agents launch by name is that one.
 */
export const managedRunnerService = (runnerId: string, apiUrl: string) =>
  Effect.gen(function* () {
    const kitman = yield* managedKitmanPath
    const bin = (yield* Path.Path).dirname(kitman)
    const path = Option.getOrElse(yield* Config.option(Config.String('PATH')), () => '/usr/local/bin:/usr/bin:/bin')

    return {
      runnerId,
      name: runnerServiceName(runnerId),
      slice: runnerSliceName(runnerId),
      command: [kitman, 'runner', 'start', '--runner', runnerId, '--api-url', apiUrl],
      workingDirectory: yield* Config.String('HOME'),
      path: [bin, ...path.split(':').filter(entry => entry !== bin)].join(':')
    }
  })

const readText = (path: string) =>
  Effect.flatMap(FileSystem.FileSystem, fs => fs.readFileString(path)).pipe(Effect.orElseSucceed(() => undefined))

/**
 * Reports the checks the repository's `kitman.config.ts` or task runners give, which its verifications run. Where
 * neither gives any, writes a `kitman.config.ts` of the checks it detects, once confirmed, for the person to commit.
 */
const verificationStep = (
  confirm: Confirm,
  step: (name: string, outcome: Outcome, detail: string) => Effect.Effect<void>
): Effect.Effect<
  { readonly checksMissing: boolean; readonly configPath: string | undefined },
  Error,
  Terminal.Terminal | FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
> =>
  Effect.gen(function* () {
    const root = yield* checkoutRoot

    const config = yield* findRepositoryConfig(root, '').pipe(
      Effect.tap(found => (Option.isSome(found) ? evaluateRepositoryConfig(root, found.value) : Effect.void)),
      Effect.result
    )

    if (Result.isFailure(config)) {
      yield* step('Verifications', 'skipped', `${config.failure.message}; fix it, then run kitman validate`)

      return { checksMissing: false, configPath: config.failure.file }
    }

    const configPath = Option.getOrUndefined(config.success)

    if (configPath !== undefined) {
      yield* step('Verifications', 'already', configPath)

      return { checksMissing: false, configPath }
    }

    const conventional = (yield* readConventions(root, '')).checks

    if (conventional.length > 0) {
      yield* step(
        'Verifications',
        'already',
        conventional.map(check => `${check.name} from ${check.source}`).join(', ')
      )

      return { checksMissing: false, configPath: undefined }
    }

    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const file = path.join(root, repositoryConfigFile)
    const draft = repositoryConfigDraft(yield* detectChecks(root, ''))
    // A Kit's own kitman.config.ts is no repository config, and is never overwritten.
    const taken = yield* fs.exists(file).pipe(Effect.orElseSucceed(() => true))

    const noChecks = (prefix: string) =>
      Effect.as(
        step(
          'Verifications',
          'skipped',
          `${prefix}no lint, typecheck, test or check task found; add one to the task runner`
        ),
        { checksMissing: true, configPath: undefined }
      )

    if (draft.entries.length === 0 || taken) return yield* noChecks('')

    for (const entry of draft.entries) yield* Console.log(`  ${entry.name}: ${entry.command} (${entry.source})`)

    if (!(yield* confirm(`Write ${repositoryConfigFile} with these`, true))) {
      yield* step('Verifications', 'skipped', `${repositoryConfigFile} not written`)

      return { checksMissing: true, configPath: undefined }
    }

    yield* fs.writeFileString(file, draft.text)
    yield* step(
      'Verifications',
      'set_up',
      `${repositoryConfigFile} with ${draft.entries.map(entry => entry.name).join(', ')}; commit it`
    )

    return { checksMissing: false, configPath: repositoryConfigFile }
  })

/**
 * Determines whether to offer adding a Surface. When the checkout's remote matched an existing RepoBinding of the
 * signed-in Workspace, asks the API for its readiness read so any recorded refusal is respected; otherwise detects
 * frontends and Surface declarations locally in the checkout.
 */
const surfaceOfferStep = (
  client: KitmanEffectClient,
  workspaceId: string,
  binding: RepoBinding,
  matchedExisting: boolean,
  configPath: string | undefined
): Effect.Effect<
  { readonly offerSurface: boolean; readonly frontends: readonly RepositoryFrontend[] },
  never,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
> =>
  Effect.gen(function* () {
    if (matchedExisting) {
      return yield* client.getRepositoryReadiness(workspaceId, binding.id).pipe(
        Effect.map(readiness => ({
          offerSurface: readiness.offerSurface === true,
          frontends: readiness.frontends ?? []
        })),
        Effect.orElseSucceed(() => ({ offerSurface: false, frontends: Array<RepositoryFrontend>() }))
      )
    }

    const root = yield* checkoutRoot
    const frontends = yield* localFrontends(root, binding.pathPrefix ?? '')

    if (frontends.length === 0) return { offerSurface: false, frontends }

    const hasSurface =
      configPath === undefined
        ? false
        : yield* evaluateRepositoryConfig(root, configPath).pipe(
            Effect.map(profile => Object.keys(profile.surfaces ?? {}).length > 0),
            Effect.catch(() =>
              declaredSurfaceNames(root, configPath).pipe(
                Effect.map(names => names.length > 0),
                Effect.orElseSucceed(() => false)
              )
            )
          )

    return { offerSurface: !hasSurface, frontends }
  })

/**
 * Offers the Task that makes a repository with no checks ready for agents, or adds a Surface for detected frontends,
 * and files it only once the person accepts.
 */
const onboardingStep = (
  client: KitmanEffectClient,
  workspaceId: string,
  binding: RepoBinding,
  state: {
    readonly checksMissing: boolean
    readonly offerSurface: boolean
    readonly frontends: readonly RepositoryFrontend[]
  },
  prompts: { readonly ask: Ask; readonly confirm: Confirm },
  step: (name: string, outcome: Outcome, detail: string) => Effect.Effect<void>
) =>
  Effect.gen(function* () {
    const repository = `${binding.owner}/${binding.name}`

    if (state.offerSurface) {
      const detected = state.frontends
        .map(frontend => `${frontend.directory === '' ? '.' : frontend.directory} (${frontend.kind})`)
        .join(', ')

      yield* Console.log(
        `Surface: frontend detected at ${detected} with no Surface declared; you can add one in kitman.config.ts`
      )
    }

    const prompt =
      state.offerSurface && !state.checksMissing
        ? `File a Task to add a Surface to ${repository}`
        : `File a Task to make ${repository} ready for agents`

    if (!(yield* prompts.confirm(prompt, false)))
      return yield* step('Onboarding', 'skipped', 'not filed; kitman init offers it again')

    const teams = binding.teamId === undefined ? (yield* client.listTeams(workspaceId)).items : []

    if (binding.teamId === undefined && teams.length === 0)
      return yield* step('Onboarding', 'skipped', 'no Team to file it in')

    const picked = binding.teamId === undefined && teams.length > 1 ? yield* pickTeam(teams, prompts.ask) : undefined

    if (picked !== undefined && picked.team === undefined)
      return yield* step('Onboarding', 'skipped', `no Team ${picked.answer}; not filed`)

    const teamId = binding.teamId ?? picked?.team?.id ?? teams[0]?.id

    if (teamId === undefined) return yield* step('Onboarding', 'skipped', 'no Team to file it in')

    const task = yield* client.createTeamTask(workspaceId, {
      teamId,
      repoBindingId: binding.id,
      ...onboardingTask(binding, state)
    })

    return yield* step('Onboarding', 'set_up', `${task.key} filed; a Build of it makes ${repository} ready`)
  })

const pickTeam = (teams: readonly { readonly id: string; readonly key: string; readonly name: string }[], ask: Ask) =>
  Effect.gen(function* () {
    const answer = yield* ask(`Team to file it in (${teams.map(team => team.key).join(', ')})`, teams[0]?.key ?? '')

    return { answer, team: teams.find(team => team.key === answer || team.name === answer) }
  })

/** The root of the checkout init runs in, or the working directory outside one. */
const checkoutRoot = Effect.gen(function* () {
  const path = yield* Path.Path
  const top = yield* (yield* Git)(['rev-parse', '--show-toplevel']).pipe(Effect.orElseSucceed(() => ''))

  return top === '' ? path.resolve('.') : top
})

const quoted = (text: string) => `'${text.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`

const propertyName = (name: string) => (/^[A-Za-z_$][\w$]*$/u.test(name) ? name : quoted(name))

type DraftEntry = {
  readonly name: string
  readonly command: string
  readonly changedCommand?: string
  readonly source: string
}

const entryValue = (entry: DraftEntry) =>
  entry.changedCommand === undefined
    ? quoted(entry.command)
    : `{ command: ${quoted(entry.command)}, changedCommand: ${quoted(entry.changedCommand)} }`

/** A `kitman.config.ts` declaring the detected checks, which a committed config replaces. */
const repositoryConfigDraft = (detected: readonly DraftEntry[]) => {
  const entries = detected.map(check => ({ ...check, source: `from ${check.source}` }))

  const text = [
    "import { defineRepository } from '@kitman-sh/sdk/repository'",
    '',
    'export default defineRepository({',
    ...(entries.length === 0
      ? []
      : [
          [
            '  checks: {',
            entries.map(entry => `    ${propertyName(entry.name)}: ${entryValue(entry)}`).join(',\n'),
            '  }'
          ].join('\n')
        ]),
    '})',
    ''
  ].join('\n')

  return { text, entries }
}

const systemdUnit = (spec: RunnerServiceSpec) =>
  [
    '[Unit]',
    'Description=Kitman Runner',
    'After=network-online.target',
    '',
    '[Service]',
    `Slice=${spec.slice}`,
    `ExecStart=${spec.command.map(word => (/\s/.test(word) ? `"${word}"` : word)).join(' ')}`,
    `WorkingDirectory=${spec.workingDirectory}`,
    `Environment="PATH=${spec.path}"`,
    'Restart=on-failure',
    'RestartSec=5',
    'RestartSteps=10',
    'RestartMaxDelaySec=300',
    // A Runner interrupted by its stop exits 130, as Bun's runMain does for an interrupt.
    'SuccessExitStatus=130',
    `TimeoutStopSec=${RunnerStopTimeout}`,
    '',
    '[Install]',
    'WantedBy=default.target',
    ''
  ].join('\n')

const launchdPlist = (label: string, spec: RunnerServiceSpec, log: string) =>
  [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0"><dict>',
    `<key>Label</key><string>${label}</string>`,
    `<key>ProgramArguments</key><array>${spec.command.map(word => `<string>${escapeXml(word)}</string>`).join('')}</array>`,
    `<key>WorkingDirectory</key><string>${escapeXml(spec.workingDirectory)}</string>`,
    `<key>EnvironmentVariables</key><dict><key>PATH</key><string>${escapeXml(spec.path)}</string></dict>`,
    `<key>StandardOutPath</key><string>${escapeXml(log)}</string>`,
    `<key>StandardErrorPath</key><string>${escapeXml(log)}</string>`,
    '<key>RunAtLoad</key><true/>',
    '<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>',
    '</dict></plist>',
    ''
  ].join('\n')

const escapeXml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

export const runnerServiceName = (runnerId: string) => `kitman-runner-${runnerId}`

const launchdLabel = (name: string) => `dev.kitman.${name}`

/** Where a user service `name` is defined on `platform`. */
export const runnerServiceFile = (platform: NodeJS.Platform, name: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const home = yield* Config.String('HOME')

    return platform === 'darwin'
      ? path.join(home, 'Library', 'LaunchAgents', `${launchdLabel(name)}.plist`)
      : path.join(home, '.config', 'systemd', 'user', `${name}.service`)
  })

/** The file launchd writes a user service's output to. */
export const runnerServiceLog = (name: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path

    return path.join(yield* Config.String('HOME'), 'Library', 'Logs', 'kitman', `${name}.log`)
  })

/** The text of `path`, or `undefined` when there is no such file; fails when it cannot be read. */
const readIfPresent = (path: string) =>
  Effect.flatMap(FileSystem.FileSystem, fs => fs.readFileString(path)).pipe(
    Effect.catchReason('PlatformError', 'NotFound', () => Effect.undefined)
  )

/** The texts of the systemd unit `file`'s own drop-ins, in the order systemd applies them. */
const runnerServiceDropIns = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = `${file}.d`

    const names = yield* fs
      .readDirectory(directory)
      .pipe(Effect.catchReason('PlatformError', 'NotFound', () => Effect.succeed<string[]>([])))

    const dropIns = names.filter(name => name.endsWith('.conf')).sort()
    const texts = yield* Effect.forEach(dropIns, name => readIfPresent(path.join(directory, name)))

    return texts.map(text => text ?? '')
  })

/** A service definition with its drop-ins; the blank line ends a directive that the file before leaves continued. */
const definitionWithDropIns = (definition: string, dropIns: readonly string[]) => [definition, ...dropIns].join('\n\n')

/**
 * The user service definition `file`, with a systemd unit's own drop-ins after it, or `undefined` when there is no such
 * file; fails when any of them cannot be read.
 */
export const runnerServiceDefinition = (file: string) =>
  Effect.gen(function* () {
    const definition = yield* readIfPresent(file)

    return definition === undefined ? undefined : definitionWithDropIns(definition, yield* runnerServiceDropIns(file))
  })

/** Whether a drop-in of the systemd unit `file` sets its command, so rewriting `file` would not change what it runs. */
export const runnerServiceCommandInDropIn = (file: string) =>
  runnerServiceDropIns(file).pipe(
    Effect.map(texts => texts.some(text => unitLines(text, ['ExecStart']).some(line => line.assigns))),
    Effect.orElseSucceed(() => true)
  )

/** The files the service manager loaded a service from; `held` when it holds a service of that name at all. */
type LoadedFiles = {
  readonly held: boolean
  readonly fragment: string | undefined
  readonly dropIns: readonly string[]
}

const startsRunner = (platform: NodeJS.Platform, definition: string, runnerId: string) =>
  serviceRunnerStart(platform, definition)?.runnerId === runnerId

/** The file Kitman writes Runner `runnerId`'s service to, when what is there is unreadable or does not start it. */
const foreignInstalledFile = (runnerId: string) =>
  Effect.gen(function* () {
    const { platform } = yield* ServiceManager
    const file = yield* runnerServiceFile(platform, runnerServiceName(runnerId))

    const ours = yield* runnerServiceDefinition(file).pipe(
      Effect.map(definition => definition === undefined || startsRunner(platform, definition, runnerId)),
      Effect.orElseSucceed(() => false)
    )

    return ours ? undefined : file
  })

/**
 * The file the service manager loaded the service of Runner `runnerId`'s name from, in whichever directory, when it or
 * a drop-in it loaded is unreadable or gone, or it does not start the Runner; the service's name when it has no file,
 * as one started with `systemd-run`. One since deleted from where Kitman writes it is not foreign, so that Kitman can
 * write it again.
 */
const foreignLoadedFile = (runnerId: string, loaded: LoadedFiles | undefined) =>
  Effect.gen(function* () {
    if (loaded === undefined) return undefined
    const { fragment, dropIns } = loaded

    if (fragment === undefined) return loaded.held ? runnerServiceName(runnerId) : undefined
    const { platform } = yield* ServiceManager
    const installed = yield* runnerServiceFile(platform, runnerServiceName(runnerId))

    const ours = yield* Effect.gen(function* () {
      const definition = yield* readIfPresent(fragment)

      if (definition === undefined) return fragment === installed
      const texts = (yield* Effect.forEach(dropIns, readIfPresent)).filter(text => text !== undefined)

      return (
        texts.length === dropIns.length && startsRunner(platform, definitionWithDropIns(definition, texts), runnerId)
      )
    }).pipe(Effect.orElseSucceed(() => false))

    return ours ? undefined : fragment
  })

/**
 * The file that defines a service of Runner `runnerId`'s name, installed or loaded, that Kitman does not recognise as
 * starting it, if there is one. Only the installed file is judged when the service manager cannot be asked.
 */
export const foreignRunnerServiceFile = (runnerId: string) =>
  Effect.gen(function* () {
    const { platform } = yield* ServiceManager

    if (platform !== 'linux' && platform !== 'darwin') return undefined
    const installed = yield* foreignInstalledFile(runnerId)

    if (installed !== undefined) return installed
    const name = runnerServiceName(runnerId)

    const loaded: LoadedFiles | undefined =
      platform === 'darwin'
        ? yield* loadedLaunchAgent(name).pipe(Effect.orElseSucceed(() => undefined))
        : yield* loadedRunnerService(name).pipe(Effect.orElseSucceed(() => undefined))

    return yield* foreignLoadedFile(runnerId, loaded)
  })

/** Whether a systemd drop-in sets `KITMAN_API_URL`, or takes an environment from a file, which is not read. */
const mayNameControlPlane = (dropIn: string) =>
  unitLines(dropIn, ['EnvironmentFile']).some(line => line.assigns) ||
  unitLines(dropIn, ['Environment', 'PassEnvironment']).some(
    line => line.assigns && line.text.includes('KITMAN_API_URL')
  )

/**
 * Whether a drop-in systemd loaded for the unit `file` from outside its own drop-in directory may change its command, or
 * the control plane when the command, `start`, names none, neither of which `runnerServiceDefinition` then shows; so
 * too when systemd cannot be asked.
 */
export const runnerServiceChangedElsewhere = ({ runnerId, apiUrl }: RunnerStart, file: string) =>
  Effect.gen(function* () {
    if ((yield* ServiceManager).platform !== 'linux') return false
    const { dropIns } = yield* loadedRunnerService(runnerServiceName(runnerId))
    const elsewhere = dropIns.filter(dropIn => !dropIn.startsWith(`${file}.d/`))
    const texts = yield* Effect.forEach(elsewhere, readIfPresent)

    return texts.some(
      text =>
        text === undefined ||
        unitLines(text, ['ExecStart']).some(line => line.assigns) ||
        (apiUrl === undefined && mayNameControlPlane(text))
    )
  }).pipe(Effect.orElseSucceed(() => true))

export const foreignRunnerServiceNote = (file: string, runnerId: string) =>
  `${file} is not a service Kitman recognises as starting Runner ${runnerId}, so it is left as it is`

/**
 * Restarts Runner `runnerId`'s systemd service from inside it; not one of its name that Kitman does not recognise, unless
 * systemd runs `servicePid`, this Runner's first process, as it.
 */
export const restartOwnRunnerService = (runnerId: string, servicePid: number) =>
  Effect.gen(function* () {
    const name = runnerServiceName(runnerId)

    const loaded = yield* loadedRunnerService(name)

    const foreign = (yield* foreignInstalledFile(runnerId)) ?? (yield* foreignLoadedFile(runnerId, loaded))

    if (foreign !== undefined && loaded.mainPid !== String(servicePid)) return

    yield* restartRunnerService(name)
  })

export const restartRunnerService = (name: string) =>
  Effect.gen(function* () {
    const manager = yield* ServiceManager

    if (manager.platform === 'darwin')
      return yield* manager.run('launchctl', ['kickstart', '-k', `${yield* launchdDomain}/${launchdLabel(name)}`])

    return yield* manager.run('systemctl', ['--user', 'restart', `${name}.service`])
  })

/** Shows the user service's log: its journal on Linux, the file launchd writes on macOS. */
export const showRunnerServiceLog = (name: string, follow: boolean) =>
  Effect.gen(function* () {
    const manager = yield* ServiceManager

    if (manager.platform === 'darwin')
      return yield* manager.attach('tail', ['-n', '200', ...(follow ? ['-f'] : []), yield* runnerServiceLog(name)])

    return yield* manager.attach('journalctl', [
      '--user',
      '--unit',
      `${name}.service`,
      ...(follow ? ['--follow'] : ['--no-pager'])
    ])
  })

export const removeRunnerService = (name: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const manager = yield* ServiceManager
    const file = yield* runnerServiceFile(manager.platform, name)

    if (manager.platform === 'darwin')
      yield* Effect.ignore(manager.run('launchctl', ['bootout', `${yield* launchdDomain}/${launchdLabel(name)}`]))
    else yield* Effect.ignore(manager.run('systemctl', ['--user', 'disable', '--now', `${name}.service`]))

    yield* fs.remove(file, { force: true })

    if (manager.platform !== 'darwin') yield* Effect.ignore(manager.run('systemctl', ['--user', 'daemon-reload']))
  })

const launchdDomain = Effect.gen(function* () {
  const manager = yield* ServiceManager

  return `gui/${(yield* manager.run('id', ['-u'])).trim()}`
})

/** What launchd has loaded of the user agent `name`: its state and the file it loaded it from; `undefined` when nothing. */
const loadedLaunchAgent = (name: string) =>
  Effect.gen(function* () {
    const manager = yield* ServiceManager

    return yield* manager.run('launchctl', ['print', `${yield* launchdDomain}/${launchdLabel(name)}`]).pipe(
      Effect.map(printed => ({
        state: /^\s*state = (\S+)/mu.exec(printed)?.[1] ?? 'loaded',
        held: true,
        fragment: /^\s*path = (.+)$/mu.exec(printed)?.[1]?.trim(),
        dropIns: []
      })),
      Effect.orElseSucceed(() => undefined)
    )
  })

/** The state the service manager reports for the user service `name`, or `undefined` off Linux and macOS. */
export function runnerServiceState(name: string) {
  return Effect.gen(function* () {
    const manager = yield* ServiceManager

    if (manager.platform === 'linux')
      return yield* manager.run('systemctl', ['--user', 'is-active', `${name}.service`]).pipe(
        Effect.map(state => `systemd: ${state.trim()}`),
        Effect.orElseSucceed(() => 'systemd: not running')
      )

    if (manager.platform === 'darwin') return `launchd: ${(yield* loadedLaunchAgent(name))?.state ?? 'not installed'}`

    return undefined
  })
}

/**
 * A Runner stopping with checks still held is never killed: it hands them back and removes their containers itself,
 * however long that takes, rather than leaving them half-stopped. `systemctl --user kill --signal=SIGKILL` forces it, losing
 * its running work.
 */
export const RunnerStopTimeout = 'infinity'

/** A systemd unit with its `[Service]` `Slice=` set to `slice`, every other line as the person left it. */
export const unitInSlice = (definition: string, slice: string) =>
  unitWithServiceSetting(definition, 'Slice', slice, 'first')

/** `TimeoutSec=` sets the stop timeout too. */
const stopTimeoutKeys = ['TimeoutStopSec', 'TimeoutSec']

const ownStopTimeout = `TimeoutStopSec=${RunnerStopTimeout}`

/** A systemd unit with the stop timeout a Runner needs, placed where `kitman init` writes it, every other line kept. */
export const unitWithStopTimeout = (definition: string) =>
  unitWithServiceSetting(definition, 'TimeoutStopSec', RunnerStopTimeout, 'last')

/** Whether the unit's `[Service]` section sets a stop timeout. */
export const setsStopTimeout = (definition: string) => unitLines(definition, stopTimeoutKeys).some(line => line.assigns)

/** The unit without its `[Service]` stop timeout assignments. */
const unitWithoutStopTimeout = (definition: string) =>
  unitLines(definition, stopTimeoutKeys)
    .filter(line => !line.assigns)
    .map(line => line.text)
    .join('\n')

/** Whether the unit's stop timeout, if it sets one, is anything but the one Kitman writes. */
const setsOtherStopTimeout = (definition: string) => {
  const assigned = unitLines(definition, stopTimeoutKeys)
    .filter(line => line.assigns)
    .map(line => line.text.replace(/\s/gu, ''))
    .join('')

  return assigned !== '' && assigned !== ownStopTimeout
}

type UnitLine = {
  readonly text: string
  readonly section: string
  readonly header: boolean
  /** Part of a `[Service]` assignment of one of the keys asked about, its continuation lines included. */
  readonly assigns: boolean
  /** The directive this line is part of goes on past it. */
  readonly continues: boolean
}

/**
 * The lines of a systemd unit, each with its section and whether it assigns one of `[Service]` `keys`. A line ending
 * in a backslash continues on the next, comment lines inside a continuation do not end it, and a blank line does.
 */
export const unitLines = (definition: string, keys: readonly string[]) => {
  const assignment = new RegExp(`^\\s*(?:${keys.join('|')})\\s*=`, 'u')
  const lines: UnitLine[] = []
  let section = ''
  let continued = false
  let inAssignment = false

  for (const text of definition.split('\n')) {
    const comment = /^\s*[#;]/u.test(text)
    const header = continued || comment ? undefined : /^\s*(\[[^\]]*\])\s*$/u.exec(text)?.[1]

    if (header !== undefined) section = header

    if (!continued && !comment) inAssignment = section === '[Service]' && assignment.test(text)

    if (!comment) continued = text.trimEnd().endsWith('\\')

    lines.push({ text, section, header: header !== undefined, assigns: inAssignment && !comment, continues: continued })
  }

  return lines
}

/**
 * A systemd unit with its `[Service]` `key=` set to `value`, every other line as the person left it: `first` in its
 * `[Service]` section, or `last`, after its last directive.
 */
const unitWithServiceSetting = (definition: string, key: string, value: string, at: 'first' | 'last') => {
  const kept = unitLines(definition, [key]).filter(line => !line.assigns)
  const service = kept.findIndex(line => line.header && line.section === '[Service]')

  if (service === -1) return [...kept.map(line => line.text), '[Service]', `${key}=${value}`, ''].join('\n')

  let after = service

  if (at === 'last')
    for (let index = service + 1; index < kept.length && !kept[index]?.header; index += 1)
      if (kept[index]?.text.trim() !== '') after = index

  while (at === 'last' && kept[after]?.continues === true && after + 1 < kept.length) after += 1

  const setting = kept[after]?.continues === true ? ['', `${key}=${value}`] : [`${key}=${value}`]
  const texts = kept.map(line => line.text)

  return [...texts.slice(0, after + 1), ...setting, ...texts.slice(after + 1)].join('\n')
}

/** Replaces `file` with `content` whole, so a failed write leaves it as it was. */
const replaceFile = (file: string, content: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const { mode } = yield* fs.stat(file)
    const temporary = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`)

    yield* fs.writeFileString(temporary, content, { mode: mode & 0o7777 }).pipe(
      Effect.andThen(fs.rename(temporary, file)),
      Effect.tapError(() => Effect.ignore(fs.remove(temporary, { force: true })))
    )
  })

/**
 * What systemd has loaded of the user unit `name`: whether it is active, whether its files changed since, the slice
 * its loaded definition names, the slice it runs in now, the files it loaded it from and its main process. `Slice`
 * changes on a reload; the process moves only on a restart.
 */
const loadedRunnerService = (name: string) =>
  Effect.gen(function* () {
    const shown = yield* (yield* ServiceManager).run('systemctl', [
      '--user',
      'show',
      `${name}.service`,
      '--property=ActiveState,NeedDaemonReload,Slice,ControlGroup,FragmentPath,DropInPaths,MainPID'
    ])

    const property = (key: string) => new RegExp(`^${key}=(.*)$`, 'mu').exec(shown)?.[1]?.trim()

    return {
      active: property('ActiveState') === 'active',
      held: !['inactive', 'failed', '', undefined].includes(property('ActiveState')),
      needsReload: property('NeedDaemonReload') === 'yes',
      slice: property('Slice'),
      runsIn: property('ControlGroup')?.split('/').at(-2),
      fragment: property('FragmentPath') || undefined,
      // A path may itself hold spaces, but each is absolute.
      dropIns:
        property('DropInPaths')
          ?.split(/ (?=\/)/u)
          .filter(Boolean) ?? [],
      mainPid: property('MainPID')
    }
  })

/**
 * Whether systemd loaded Runner `runnerId`'s unit from `file`, where Kitman writes it, and `definition`, its text, is
 * one Kitman wrote and recognises as starting the Runner.
 */
const isManagedUnit = (runnerId: string, file: string, definition: string, loaded: LoadedFiles) =>
  Effect.gen(function* () {
    if (loaded.fragment !== file || !/^Description=Kitman Runner\b/mu.test(definition)) return false

    return ((yield* foreignInstalledFile(runnerId)) ?? (yield* foreignLoadedFile(runnerId, loaded))) === undefined
  })

/**
 * Moves Runner `runnerId`'s existing systemd unit into `slice`, changing only its `Slice=` line, and restarts it unless it
 * already runs there. `overridden`: once loaded, it still names another slice, as a drop-in sets it, so it is left
 * as it runs. `enable` also starts it at login. `managedOnly`: `unmanaged`, untouched, unless systemd loaded it from
 * the file Kitman writes and that file is one Kitman wrote and recognises as starting the Runner.
 */
export const runnerServiceIntoSlice = (
  runnerId: string,
  slice: string,
  options: { readonly enable: boolean; readonly managedOnly?: boolean }
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const manager = yield* ServiceManager
    const name = runnerServiceName(runnerId)
    const file = yield* runnerServiceFile(manager.platform, name)
    const definition = yield* fs.readFileString(file)
    const rewritten = unitInSlice(definition, slice)
    const changed = rewritten !== definition
    const before = yield* loadedRunnerService(name)

    if (options.managedOnly === true && !(yield* isManagedUnit(runnerId, file, definition, before)))
      return 'unmanaged' as const

    if (changed) yield* replaceFile(file, rewritten)

    const reload = changed || before.needsReload

    if (reload) yield* manager.run('systemctl', ['--user', 'daemon-reload'])

    const loaded = reload ? yield* loadedRunnerService(name) : before

    if (loaded.slice !== slice) return 'overridden' as const

    if (loaded.active && loaded.runsIn === slice) return 'running' as const

    if (options.enable) yield* manager.run('systemctl', ['--user', 'enable', `${name}.service`])

    yield* manager.run('systemctl', ['--user', 'restart', `${name}.service`])

    return changed ? ('rewritten' as const) : loaded.active ? ('restarted' as const) : ('started' as const)
  })

/**
 * Gives Runner `runnerId`'s systemd unit, one Kitman wrote and systemd loaded from its file, the stop timeout a Runner needs if
 * it sets none, and reloads it, as it does a unit whose file changed since systemd loaded it; the stop timeout applies
 * from the next stop, so the running Runner is not restarted. A unit that sets one, as a person may, is left as it is.
 * `unmanaged` when Kitman does not recognise it as starting the Runner, or, given `ownPid`, that is not its main process.
 */
export const runnerServiceStopTimeout = (runnerId: string, options: { readonly ownPid?: number } = {}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const manager = yield* ServiceManager
    const name = runnerServiceName(runnerId)
    const file = yield* runnerServiceFile(manager.platform, name)
    const definition = yield* fs.readFileString(file)
    const loaded = yield* loadedRunnerService(name)

    if (
      (options.ownPid !== undefined && loaded.mainPid !== String(options.ownPid)) ||
      !(yield* isManagedUnit(runnerId, file, definition, loaded))
    )
      return 'unmanaged' as const

    const set = setsStopTimeout(definition)

    if (set && !loaded.needsReload) return 'set' as const

    if (!set) yield* replaceFile(file, unitWithStopTimeout(definition))
    yield* manager.run('systemctl', ['--user', 'daemon-reload'])

    return set ? ('reloaded' as const) : ('added' as const)
  })

/**
 * Writes the service definition, and (re)starts it when the definition changed or it is not running. A stop timeout
 * the unit sets is kept, and one it lacks is added to a running unit with a reload only. `foreign`: `file`, of
 * that name, installed or loaded, is not recognised as starting the Runner, so the service is left as it is.
 */
export function runnerService(spec: RunnerServiceSpec) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const manager = yield* ServiceManager

    if (manager.platform !== 'linux' && manager.platform !== 'darwin') return { state: 'unsupported' as const }
    const installed = yield* foreignInstalledFile(spec.runnerId)

    if (installed !== undefined) return { state: 'foreign' as const, file: installed }

    const define = (file: string, content: string) =>
      Effect.gen(function* () {
        if ((yield* readText(file)) === content) return false
        yield* fs.makeDirectory(path.dirname(file), { recursive: true })
        yield* fs.writeFileString(file, content)

        return true
      })

    if (manager.platform === 'linux') {
      const loaded = yield* loadedRunnerService(spec.name)
      const foreign = yield* foreignLoadedFile(spec.runnerId, loaded)

      if (foreign !== undefined) return { state: 'foreign' as const, file: foreign }
      const unit = `${spec.name}.service`
      const file = yield* runnerServiceFile(manager.platform, spec.name)
      const content = systemdUnit(spec)
      const existing = yield* readText(file)

      const differsOnlyInStopTimeout =
        existing !== undefined && unitWithoutStopTimeout(existing) === unitWithoutStopTimeout(content)

      const wanted = differsOnlyInStopTimeout && setsOtherStopTimeout(existing) ? existing : content

      // The stop timeout applies from the next stop, so a running Runner is reloaded for it, not restarted.
      if (differsOnlyInStopTimeout && loaded.active) {
        const changed = existing !== wanted

        if (changed) yield* replaceFile(file, wanted)

        if (changed || loaded.needsReload) yield* manager.run('systemctl', ['--user', 'daemon-reload'])

        return { state: 'running' as const }
      }

      const changed = yield* define(file, wanted)

      yield* manager.run('systemctl', ['--user', 'daemon-reload'])
      yield* manager.run('systemctl', ['--user', 'enable', unit])
      yield* manager.run('systemctl', ['--user', 'restart', unit])

      return { state: changed ? ('installed' as const) : ('started' as const) }
    }

    const loaded = yield* loadedLaunchAgent(spec.name)
    const foreign = yield* foreignLoadedFile(spec.runnerId, loaded)

    if (foreign !== undefined) return { state: 'foreign' as const, file: foreign }
    const label = launchdLabel(spec.name)
    const file = yield* runnerServiceFile(manager.platform, spec.name)
    const log = yield* runnerServiceLog(spec.name)
    yield* fs.makeDirectory(path.dirname(log), { recursive: true })
    const changed = yield* define(file, launchdPlist(label, spec, log))

    if (!changed && loaded?.state === 'running') return { state: 'running' as const }
    const domain = yield* launchdDomain
    yield* Effect.ignore(manager.run('launchctl', ['bootout', `${domain}/${label}`]))
    yield* manager.run('launchctl', ['bootstrap', domain, file])

    return { state: changed ? ('installed' as const) : ('started' as const) }
  })
}
