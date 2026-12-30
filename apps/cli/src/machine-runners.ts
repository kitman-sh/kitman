import type { Runner } from '@kitman/core'
import { KitmanClientError } from '@kitman-sh/sdk/effect'
import * as Console from 'effect/Console'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import { normalizeApiUrl, removeAgentCredential } from './auth'
import { clientFor, sessionForApiWithRefresh } from './commands'
import { CliError } from './errors'
import { createHerdrRunnerClient, storedHerdrRunnerCredential } from './herdr-runner-credential'
import {
  foreignRunnerServiceFile,
  foreignRunnerServiceNote,
  managedRunnerService,
  removeRunnerService,
  restartRunnerService,
  runnerService,
  runnerServiceChangedElsewhere,
  runnerServiceCommandInDropIn,
  runnerServiceDefinition,
  runnerServiceFile,
  runnerServiceIntoSlice,
  runnerServiceName,
  runnerServiceState,
  ServiceManager,
  showRunnerServiceLog
} from './init'
import { installedKitmanVersion, managedKitmanPath } from './managed-install'
import { type EngineAction, engineInstalled, runnerEngineCommand } from './runner-engine'
import { type RunnerStart, serviceRunnerStart } from './runner-service-command'
import { runnerSliceName, runnerSliceTitle } from '@kitman/agent-runtime/runner-slice'

const serviceFilePattern = (platform: NodeJS.Platform) =>
  platform === 'darwin' ? /^dev\.kitman\.kitman-runner-(.+)\.plist$/u : /^kitman-runner-(.+)\.service$/u

/**
 * This user's Kitman Runner services: a systemd unit or launchd plist per Runner. One that is only named like them, and
 * does not start the Runner its name gives, or whose name another loaded service holds, is not among them.
 */
const machineRunnerServices = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const { platform } = yield* ServiceManager
  const directory = path.dirname(yield* runnerServiceFile(platform, runnerServiceName('')))
  const pattern = serviceFilePattern(platform)
  const files = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed((): string[] => []))

  const started = yield* Effect.forEach(
    files.flatMap(file => {
      const runnerId = pattern.exec(file)?.[1]

      return runnerId === undefined ? [] : [{ runnerId, file: path.join(directory, file) }]
    }),
    ({ runnerId, file }) =>
      Effect.gen(function* () {
        const definition = yield* runnerServiceDefinition(file).pipe(Effect.orElseSucceed(() => undefined))
        const start = definition === undefined ? undefined : serviceRunnerStart(platform, definition)

        if (start?.runnerId !== runnerId || (yield* foreignRunnerServiceFile(runnerId)) !== undefined) return []

        return [{ ...start, apiUrlUnread: start.apiUrlUnread || (yield* runnerServiceChangedElsewhere(start, file)) }]
      })
  )

  return started.flat()
})

const serviceApiUrl = (service: RunnerStart, fallback: string) => normalizeApiUrl(service.apiUrl ?? fallback)

/** The owner's Runners in each of their Workspaces, or undefined unless every list could be read. */
const ownersRunners = (apiUrl: string) =>
  Effect.gen(function* () {
    const session = yield* sessionForApiWithRefresh(apiUrl)

    if (session === undefined) return undefined
    const client = yield* clientFor(apiUrl, session)
    const workspaces = (yield* client.listWorkspaces()).items

    const lists = yield* Effect.forEach(workspaces, workspace =>
      Effect.map(client.listRunners(workspace.id), list => list.items)
    )

    return new Map(lists.flat().map(runner => [runner.id, runner]))
  }).pipe(Effect.orElseSucceed(() => undefined))

/**
 * Runner `runnerId` as Kitman shows it to the Runner's own credential: `gone` when Kitman refuses that credential or
 * has no such Runner, undefined when it could not be asked.
 */
const runnerAsItself = (apiUrl: string, runnerId: string) =>
  Effect.gen(function* () {
    const credential = yield* storedHerdrRunnerCredential(apiUrl, runnerId)

    if (credential === undefined) return undefined
    const { client } = yield* createHerdrRunnerClient({ apiUrl, runnerId, credential })

    return yield* client.getRunner(runnerId).pipe(
      Effect.catchIf(
        error => error instanceof KitmanClientError && [401, 403, 404].includes(error.status ?? 0),
        () => Effect.succeed('gone' as const)
      )
    )
  }).pipe(Effect.orElseSucceed(() => undefined))

/**
 * Removes Runner `runnerId` with its own credential. `refused` when Kitman refuses that credential, which it does both
 * once the Runner is gone and once it is re-keyed or revoked; undefined when this machine holds no credential for it.
 */
const removeAsItself = (apiUrl: string, runnerId: string) =>
  Effect.gen(function* () {
    const credential = yield* storedHerdrRunnerCredential(apiUrl, runnerId)

    if (credential === undefined) return undefined
    const { client } = yield* createHerdrRunnerClient({ apiUrl, runnerId, credential })

    return yield* client.removeRunner(runnerId).pipe(
      Effect.as('removed' as const),
      Effect.catchIf(
        error => error.status === 404,
        () => Effect.succeed('removed' as const)
      ),
      Effect.catchIf(
        error => error.status === 401 || error.status === 403,
        () => Effect.succeed('refused' as const)
      )
    )
  })

/** Says how to remove the Engine a removed Runner leaves, which is a service of its own. */
const noteEngineLeft = (runnerId: string) =>
  Effect.gen(function* () {
    if ((yield* ServiceManager).platform === 'linux' && (yield* engineInstalled(runnerId)))
      yield* Console.log(
        `Its Engine still runs here; remove it with \`kitman runner engine remove --runner ${runnerId}\``
      )
  })

/**
 * Moves this user's Runner services onto the managed `kitman`, and removes the service and stored credential of each
 * Runner Kitman no longer has. A service is removed only when the Runners of every control plane a service names
 * could be listed, and one whose control plane is unread is left as it is. One whose command a drop-in sets is not
 * moved. Returns the owner's Runners on `apiUrl`, when they could be listed.
 */
export const adoptRunnerServices = (apiUrl: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const { platform } = yield* ServiceManager
    const services = (yield* machineRunnerServices).filter(service => !service.apiUrlUnread)
    const managed = yield* managedKitmanPath
    const installed = yield* fs.exists(managed)
    const known = new Map<string, Map<string, Runner> | undefined>()

    for (const service of services) {
      const url = serviceApiUrl(service, apiUrl)

      if (!known.has(url)) known.set(url, yield* ownersRunners(url))
    }

    const everyListRead = Array.from(known.values()).every(runners => runners !== undefined)

    for (const service of services) {
      const url = serviceApiUrl(service, apiUrl)
      const runners = known.get(url)
      const name = runnerServiceName(service.runnerId)

      if (everyListRead && runners?.has(service.runnerId) === false) {
        yield* removeRunnerService(name)
        yield* removeAgentCredential(url, `herdr-runner:${service.runnerId}`)
        yield* Console.log(`Runner service: removed ${name} (Kitman no longer has Runner ${service.runnerId})`)
        yield* noteEngineLeft(service.runnerId)
      } else if (
        installed &&
        service.program !== managed &&
        !(yield* runnerServiceCommandInDropIn(yield* runnerServiceFile(platform, name))) &&
        (yield* storedHerdrRunnerCredential(url, service.runnerId)) !== undefined
      ) {
        const moved = yield* runnerService(yield* managedRunnerService(service.runnerId, url))

        yield* Console.log(
          moved.state === 'foreign'
            ? `Runner service: ${foreignRunnerServiceNote(moved.file, service.runnerId)}`
            : `Runner service: moved ${name} onto ${managed}`
        )
      }
    }

    return known.get(normalizeApiUrl(apiUrl)) ?? (yield* ownersRunners(apiUrl))
  })

const stateText = (state: Runner['state']) => {
  if (state.kind === 'needs_attention') return 'needs attention'

  return state.kind === 'offline' && state.since !== undefined ? `offline since ${state.since}` : state.kind
}

/** The service of Runner `runnerId`, else this machine's only Runner service. */
const chosenService = (services: readonly RunnerStart[], runnerId: string | undefined) => {
  if (runnerId !== undefined) return Effect.succeed(services.find(service => service.runnerId === runnerId))

  const [only, ...others] = services

  if (only === undefined) return Effect.fail(new CliError({ message: 'No Runner service runs on this machine' }))

  if (others.length > 0)
    return Effect.fail(
      new CliError({
        message: `This machine runs several Runners; choose one with ${services.map(service => `--runner ${service.runnerId}`).join(' or ')}`
      })
    )

  return Effect.succeed(only)
}

/** The Runner this machine runs, when its services are of only one. */
export const onlyMachineRunnerId = Effect.gen(function* () {
  const [only, ...others] = yield* machineRunnerServices

  if (only !== undefined && others.length === 0) return only.runnerId

  return yield* new CliError({
    message:
      only === undefined
        ? 'No Runner service runs on this machine; name the Runner'
        : `This machine runs several Runners; name one: ${[only, ...others].map(({ runnerId }) => runnerId).join(' or ')}`
  })
})

/** The service of the Runner whose name, as `kitman runner status` shows it, is `name`. */
const serviceNamed = (services: readonly RunnerStart[], apiUrl: string, name: string) =>
  Effect.gen(function* () {
    const listed = new Map<string, Map<string, Runner> | undefined>()

    for (const service of services) {
      const url = serviceApiUrl(service, apiUrl)

      if (!listed.has(url)) listed.set(url, yield* ownersRunners(url))

      const shown = listed.get(url)?.get(service.runnerId) ?? (yield* runnerAsItself(url, service.runnerId))

      if (shown !== undefined && shown !== 'gone' && shown.name === name) return service
    }

    return undefined
  })

const serviceFor = (runnerId: string | undefined, apiUrl: string) =>
  Effect.gen(function* () {
    const services = yield* machineRunnerServices

    const service =
      (yield* chosenService(services, runnerId)) ??
      (runnerId === undefined ? undefined : yield* serviceNamed(services, apiUrl, runnerId))

    if (service === undefined)
      return yield* new CliError({ message: `No service for Runner ${runnerId} runs on this machine` })

    return service
  })

/**
 * Moves the service of this machine's Runner `runnerId` into the Runner's slice, keeping everything else in it, and
 * restarts it unless it already runs there.
 */
const reinstallRunnerService = (runnerId: string | undefined, apiUrl: string) =>
  Effect.gen(function* () {
    const service = yield* serviceFor(runnerId, apiUrl)
    const slice = runnerSliceTitle(service.runnerId)

    if ((yield* ServiceManager).platform !== 'linux')
      return yield* Console.log(
        `Runner ${service.runnerId}: only a systemd service on Linux runs in a slice, so its service is left as it is`
      )

    const outcome = yield* runnerServiceIntoSlice(service.runnerId, runnerSliceName(service.runnerId), { enable: true })

    const said = {
      running: `its service already runs in its slice ${slice}`,
      rewritten: `moved its service into its slice ${slice} and restarted it`,
      restarted: `restarted its service into its slice ${slice}, which it already named`,
      started: `started its service, already in its slice ${slice}`,
      unmanaged: `its service is not one Kitman installed, so it is left as it is`,
      overridden: `its service names its slice ${slice}, but a drop-in sets another Slice=, so it is left as it is: remove that line from the drop-in \`systemctl --user cat ${runnerServiceName(service.runnerId)}.service\` shows, then run this again`
    }

    return yield* Console.log(`Runner ${service.runnerId}: ${said[outcome]}`)
  })

const engineActions: readonly string[] = ['install', 'status', 'remove'] satisfies EngineAction[]

const isEngineAction = (action: string | undefined): action is EngineAction =>
  action !== undefined && engineActions.includes(action)

/** `kitman runner engine <action>`: the Engine of a Runner this machine runs, or, but for install, of one it ran. */
export const machineEngineCommand = (action: string | undefined, apiUrl: string, runnerId: string | undefined) =>
  Effect.gen(function* () {
    if (!isEngineAction(action))
      return yield* new CliError({ message: 'runner engine requires install, status or remove' })

    const outlivedRunner = action !== 'install' && runnerId !== undefined && (yield* engineInstalled(runnerId))

    return yield* runnerEngineCommand(
      action,
      outlivedRunner ? runnerId : (yield* serviceFor(runnerId, apiUrl)).runnerId
    )
  })

/** `kitman runner status | logs | restart | remove | install`: the Runners this machine runs as services. */
export const machineRunnerCommand = (
  action: 'status' | 'logs' | 'restart' | 'remove' | 'install',
  apiUrl: string,
  options: { readonly runnerId?: string; readonly follow: boolean }
) =>
  Effect.gen(function* () {
    if (action === 'logs')
      return yield* showRunnerServiceLog(
        runnerServiceName((yield* serviceFor(options.runnerId, apiUrl)).runnerId),
        options.follow
      )

    if (action === 'install') return yield* reinstallRunnerService(options.runnerId, apiUrl)

    if (action === 'restart') {
      const { runnerId } = yield* serviceFor(options.runnerId, apiUrl)
      yield* restartRunnerService(runnerServiceName(runnerId))

      return yield* Console.log(`Restarted Runner ${runnerId}`)
    }

    if (action === 'remove') {
      const service = yield* chosenService(yield* machineRunnerServices, options.runnerId)
      const runnerId = options.runnerId ?? service?.runnerId

      if (runnerId === undefined) return yield* new CliError({ message: 'runner remove requires --runner <runner-id>' })
      const url = service === undefined ? normalizeApiUrl(apiUrl) : serviceApiUrl(service, apiUrl)
      const foreign = yield* foreignRunnerServiceFile(runnerId)

      if (foreign !== undefined) yield* Console.log(foreignRunnerServiceNote(foreign, runnerId))
      const session = yield* sessionForApiWithRefresh(url)

      const removal =
        session === undefined
          ? yield* removeAsItself(url, runnerId)
          : yield* (yield* clientFor(url, session)).removeRunner(runnerId).pipe(
              Effect.as('removed' as const),
              Effect.catchIf(
                error => error instanceof KitmanClientError && error.status === 404,
                () => Effect.succeed('removed' as const)
              )
            )

      if (removal === undefined)
        return yield* new CliError({
          message: `This machine holds no credential for Runner ${runnerId}, and nobody is signed in to ${url} here to remove it. Remove it on the Runners page, or sign in with \`kitman login --api-url ${url}\`, then run this again.`
        })

      if (service !== undefined) yield* removeRunnerService(runnerServiceName(runnerId))
      yield* removeAgentCredential(url, `herdr-runner:${runnerId}`)
      yield* noteEngineLeft(runnerId)

      const here =
        foreign === undefined
          ? 'this machine'
          : `this machine's stored credentials, while ${foreign} is still installed`

      if (removal === 'refused')
        return yield* Console.log(
          `Removed Runner ${runnerId} from ${here}. Kitman refused this machine's credential for it, so it may still exist: if the Runners page lists it, remove it there.`
        )

      return yield* Console.log(`Removed Runner ${runnerId} from Kitman and ${here}`)
    }

    const runners = yield* adoptRunnerServices(apiUrl)
    const services = yield* machineRunnerServices

    if (services.length === 0)
      return yield* Console.log(
        'No Runner service runs on this machine. Pair one with the command the Runners page shows.'
      )

    const version = yield* installedKitmanVersion

    for (const service of services) {
      const { runnerId } = service
      const shown = runners?.get(runnerId) ?? (yield* runnerAsItself(serviceApiUrl(service, apiUrl), runnerId))
      const runner = shown === 'gone' ? undefined : shown
      const problems = runner?.state.kind === 'needs_attention' ? runner.state.problems : []

      const state =
        shown === 'gone'
          ? 'Kitman refuses its credential; run `kitman pair` here, or `kitman runner remove` to clean up'
          : runner === undefined
            ? 'unknown; Kitman could not be asked'
            : stateText(runner.state)

      yield* Console.log(
        [
          `${runner?.name ?? 'Runner'} (${runnerId})`,
          `  state: ${state}`,
          ...problems.flatMap(problem => [`  ${problem.code}: ${problem.message}`, `    fix: ${problem.fix}`]),
          `  kitman: ${version ?? 'not installed'}`,
          ...(runner?.releaseChannel === undefined ? [] : [`  release channel: ${runner.releaseChannel}`]),
          `  service: ${(yield* runnerServiceState(runnerServiceName(runnerId))) ?? 'unsupported'}`
        ].join('\n')
      )
    }
  })
