import { detectHarnesses } from '@kitman/agent-runtime/harness-detection'
import { harnessAdapter, resolveHarnessLaunch } from '@kitman/agent-runtime/harness-adapters'
import { harnessKeysIn, storedKeysIn } from '@kitman/agent-runtime/harness-keys'
import { harnessNames, materializeKitSetup } from '@kitman/agent-runtime/kit-setup-materializer'
import {
  claudeSubscriptionVariable,
  policyLevelNames,
  type RunConversation,
  type RunConversationLease
} from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { KitmanClientError, KitmanEffectClient } from '@kitman-sh/sdk/effect'
import * as Clock from 'effect/Clock'
import * as Config from 'effect/Config'
import * as Console from 'effect/Console'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { tmpdir } from 'node:os'
import { loadConfig } from './config'
import { CliError } from './errors'
import { kitSetupEntries } from './harness-sync'
import { managedKitmanPath, runningManagedInstall } from './managed-install'

/** The Harnesses a person can attach with, in the order one is chosen when they prefer none. */
export const attachHarnesses = ['claude', 'codex', 'pi'] as const

type AttachHarness = (typeof attachHarnesses)[number]

const isAttachHarness = (id: string | undefined): id is AttachHarness => attachHarnesses.some(known => known === id)

/** A Harness session as attach starts it, in the person's terminal. */
export type HarnessSession = {
  readonly binary: string
  readonly args: readonly string[]
  /** Set over the CLI's own environment; an `undefined` value removes the variable. */
  readonly env: Readonly<Record<string, string | undefined>>
  readonly cwd: string
}

/** Runs a Harness session on this terminal until it exits; tests substitute a stub Harness. */
export const HarnessSessionLauncher = Context.Reference<
  (session: HarnessSession) => Effect.Effect<void, CliError, ChildProcessSpawner.ChildProcessSpawner>
>('kitman/cli/HarnessSessionLauncher', {
  defaultValue: () => session =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

      const handle = yield* spawner.spawn(
        ChildProcess.make(session.binary, [...session.args], {
          cwd: session.cwd,
          env: { ...session.env },
          extendEnv: true,
          stdin: 'inherit',
          stdout: 'inherit',
          stderr: 'inherit'
        })
      )

      yield* handle.exitCode
    }).pipe(
      Effect.scoped,
      Effect.mapError(
        error =>
          new CliError({
            message: `Could not run ${session.binary}: ${String(error)}`
          })
      )
    )
})

const listed = (names: readonly string[]) => `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`

const attachHarnessNames = listed(attachHarnesses.map(id => harnessNames[id]))

const homeDirectory = Effect.map(Config.option(Config.String('HOME')), home => Option.getOrElse(home, () => '/'))

/**
 * The person's preferred Harness, else the first of Claude Code, Codex and Pi installed and logged in here, with an API
 * key while the Run may use no subscription login.
 */
const chooseHarness = ({ policies }: Pick<RunConversation, 'policies'>) =>
  Effect.gen(function* () {
    const preferred = (yield* loadConfig).config.userAgentPreferences?.defaultHarness
    const detected = yield* detectHarnesses
    const blocked = policies?.subscriptions
    const keyed = blocked === undefined ? undefined : Object.keys(yield* harnessKeysIn('host', yield* homeDirectory))

    const usable = (id: AttachHarness) =>
      detected.harnesses.some(harness => harness === id) && keyed?.includes(id) !== false

    if (isAttachHarness(preferred) && usable(preferred)) return preferred

    const found = attachHarnesses.find(usable)

    if (found !== undefined) return found

    return yield* new CliError({
      message:
        blocked === undefined
          ? `Kitman found none of ${attachHarnessNames} installed and logged in here. Install and log in to one, then attach again.`
          : `Subscription logins are blocked by ${policyLevelNames[blocked.level]} (policy "subscriptions"), and Kitman found none of ${attachHarnessNames} signed in here with an API key. Set one up, and approve it in Claude Code if you use that, then attach again.`
    })
  })

const agentSkills = (agent: RunConversation['agent']) =>
  Array.isArray(agent.skills) ? agent.skills.filter(RuntimeType.isString) : []

/** The person's own files a Harness's agent directory needs, such as Pi's login, linked or copied from their home. */
const carryOperatorFiles = (launch: ReturnType<typeof resolveHarnessLaunch>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const files = launch.operatorFiles

    if (files === undefined) return

    const place = (target: string, source: string, link: boolean) =>
      Effect.gen(function* () {
        if (!(yield* fs.exists(source))) return
        yield* fs.makeDirectory(path.dirname(target), { recursive: true })
        yield* link ? fs.symlink(source, target) : fs.copyFile(source, target)
      })

    for (const copy of files.copies) yield* place(copy.path, copy.source, false)
    yield* place(files.settings.path, files.settings.source, false)

    if (files.login.keysOnly !== true) return yield* place(files.login.path, files.login.source, true)

    yield* fs.makeDirectory(path.dirname(files.login.path), { recursive: true })
    yield* fs.writeFileString(files.login.path, encodeJsonStringSync(yield* storedKeysIn(files.login.source)), {
      mode: 0o600
    })
  })

/** The Harness launch for a session: Kitman's MCP server with the converse credential, the Agent's skills, the prompt. */
const sessionLaunch = (input: {
  readonly client: KitmanEffectClient
  readonly workspaceId: string
  readonly apiUrl: string
  readonly harness: AttachHarness
  readonly open: RunConversation
  readonly credential: string
  readonly directory: string
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const adapter = harnessAdapter(input.harness)

    if (adapter === undefined)
      return yield* new CliError({
        message: `Kitman has no adapter for ${input.harness}`
      })

    const kits = yield* kitSetupEntries(input.client, input.workspaceId)
    const kitman = (yield* runningManagedInstall(process.platform)) ? yield* managedKitmanPath : 'kitman'
    const home = yield* homeDirectory

    const launch = resolveHarnessLaunch({
      // Without the Runner's sandbox, the person's Harness asks before it acts, as it does on its own.
      adapter: { ...adapter, autoPermissionArgs: [] },
      configDir: input.directory,
      home,
      operatorPlugins: true,
      kitSetup: materializeKitSetup(input.harness, kits, agentSkills(input.open.agent)),
      webSearchOff: input.open.policies?.webSearch !== undefined,
      keysOnly: input.open.policies?.subscriptions !== undefined,
      mcp: {
        command: kitman,
        args: ['mcp', 'run'],
        environment: ['KITMAN_API_URL', 'KITMAN_CONVERSE_CREDENTIAL', 'KITMAN_CONVERSE_WORKSPACE']
      }
    })

    for (const file of launch.files) {
      yield* fs.makeDirectory(path.dirname(file.path), { recursive: true })
      yield* file.content instanceof Uint8Array
        ? fs.writeFile(file.path, file.content)
        : fs.writeFileString(file.path, file.content)
    }

    yield* carryOperatorFiles(launch)

    return {
      binary: launch.binary,
      // After `--`, so a variadic flag such as Claude Code's --mcp-config or --add-dir cannot take the prompt.
      args: [...launch.args, '--', input.open.prompt],
      env: {
        ...launch.env,
        ...(input.open.policies?.subscriptions === undefined ? undefined : { [claudeSubscriptionVariable]: undefined }),
        KITMAN_API_URL: input.apiUrl,
        KITMAN_CONVERSE_CREDENTIAL: input.credential,
        KITMAN_CONVERSE_WORKSPACE: input.workspaceId,
        // Kitman's MCP server would act as a Step or an AgentCredential with these, never as the session.
        KITMAN_STEP_CREDENTIAL: undefined,
        KITMAN_MCP_CREDENTIAL_NAME: undefined
      },
      cwd: input.directory
    } satisfies HarnessSession
  })

const refusedAs = (code: string) => (error: KitmanClientError) => error.code === code

/** Renews the lease before it expires, halfway through what is left of it, until interrupted or refused. */
const renewLease = (client: KitmanEffectClient, first: RunConversationLease) =>
  Effect.gen(function* () {
    let lease = first

    while (true) {
      const now = yield* Clock.currentTimeMillis
      const left = Date.parse(lease.expiresAt) - now
      yield* Effect.sleep(Math.max(Math.floor(left / 2), 1_000))
      lease = yield* client.renewRunConversation({ lease: lease.lease })
    }
  }).pipe(Effect.catch(error => Console.error(`Kitman stopped renewing the session's lease: ${error.message}`)))

export type AttachInput = {
  readonly client: KitmanEffectClient
  readonly apiUrl: string
  readonly workspaceId: string
  readonly runId: string
  readonly takeOver: boolean
}

/**
 * `kitman run attach`: claims the Run's open converse Step and runs it as the person's own Harness in this terminal,
 * renewing the lease while it runs. A session that exits without submitting settles the Step as Ended.
 */
export const attachConversation = (input: AttachInput) =>
  Effect.gen(function* () {
    const { client } = input
    const open = yield* client.openRunConversation(input.runId)

    if (open.attached && !input.takeOver)
      return yield* new CliError({
        message: `A session is attached to Run ${input.runId}'s conversation. Take it over with --take-over.`
      })

    const harness = yield* chooseHarness(open)

    const claimed = yield* client.claimRunConversation(input.runId, {
      step: open.step,
      ...(input.takeOver ? { takeOver: true } : undefined)
    })

    if (claimed.credential === undefined)
      return yield* new CliError({
        message: 'Kitman gave the claim no converse credential'
      })

    const fs = yield* FileSystem.FileSystem

    const directory = yield* fs.makeTempDirectoryScoped({
      directory: tmpdir(),
      prefix: 'kitman-converse-'
    })

    const session = yield* sessionLaunch({
      client,
      workspaceId: input.workspaceId,
      apiUrl: input.apiUrl,
      harness,
      open,
      credential: claimed.credential,
      directory
    })

    yield* Console.log(`Attached to Run ${input.runId}'s ${open.step} with ${harnessNames[harness]}`)

    const renewing = yield* Effect.forkChild(renewLease(client, claimed))
    yield* (yield* HarnessSessionLauncher)(session).pipe(Effect.ensuring(Fiber.interrupt(renewing)))

    // A session that submitted settled the Step, so its lease is no longer live and `ended` is refused.
    const ended = yield* client.completeRunConversation({ lease: claimed.lease, ended: true }).pipe(
      Effect.as(true),
      Effect.catchIf(refusedAs('conversation_lease_stale'), () => Effect.succeed(false))
    )

    yield* Console.log(
      ended
        ? `The session ended without an Output; Run ${input.runId}'s ${open.step} is Ended`
        : `The session is over; Run ${input.runId}'s ${open.step} was submitted or taken over`
    )
  }).pipe(Effect.scoped)

/** `kitman run attach --end`: ends the Run's open, unattached converse Step without launching a Harness. */
export const endConversation = (input: { readonly client: KitmanEffectClient; readonly runId: string }) =>
  Effect.gen(function* () {
    const open = yield* input.client.openRunConversation(input.runId)

    const ended = yield* input.client.endRunConversation(input.runId, {
      step: open.step
    })

    yield* Console.log(`Ended Run ${input.runId}'s ${ended.step}`)

    return ended
  })
