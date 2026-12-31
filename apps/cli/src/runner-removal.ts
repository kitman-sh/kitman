import { endProgramsOf } from '@kitman/agent-runtime/environment/directory-processes'
import { environmentRuns } from '@kitman/agent-runtime/environment/engine-pause'
import { ClaudeLogin, claudeLoginKind, runnerLoginFile } from '@kitman/agent-runtime/runner-logins'
import { runnerSliceName } from '@kitman/agent-runtime/runner-slice'
import { resolveRunnerDataDir, runnerDataLayout } from '@kitman/agent-runtime/runner-storage'
import { runCommand } from '@kitman/agent-runtime/command'
import type { RunnerRemoveResult } from '@kitman/core'
import type { KitmanClientError } from '@kitman-sh/sdk/effect'
import * as Config from 'effect/Config'
import * as Console from 'effect/Console'
import type * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import * as Schema from 'effect/Schema'
import { userInfo } from 'node:os'
import { forgetSignIn, normalizeApiUrl, readAuthStore, removeAgentCredential } from './auth'
import { clientFor, promptLine, sessionForApiWithRefresh } from './commands'
import {
  acceptedDeploysPath,
  bundleCacheDir,
  deployOnlyRunnerPath,
  joinedPath,
  joiningPath,
  kitSetupCacheDir,
  readJsonFile,
  runnerReleaseChannelPath,
  userAuthPath,
  userConfigPath,
  userHarnessSyncPath
} from './config'
import { CliError } from './errors'
import {
  createHerdrRunnerClient,
  readRunnerCredentialFile,
  storedHerdrRunnerCredential
} from './herdr-runner-credential'
import {
  foreignRunnerServiceFile,
  foreignRunnerServiceNote,
  removeRunnerService,
  runnerServiceDefinition,
  runnerServiceFile,
  runnerServiceLog,
  runnerServiceName,
  ServiceManager
} from './init'
import { joinedMachine } from './joined-machine'
import { machineRunnerServices, serviceApiUrl, serviceNamed } from './machine-runners'
import { managedKitman } from './managed-install'
import {
  beginRemoval,
  claimsEndWithin,
  forgetRemoval,
  type RemovalNote,
  removalNote,
  runnersBeingRemoved,
  workHeld,
  writeRemovalNote
} from './removal-note'
import { egressOf } from './runner-egress'
import { engineOf, engineVmsRun, OpenRunnerEngine } from './runner-engine'
import { howToRevokeCodexLogin, howToRevokeLogin, loginKindNames } from './runner-login-text'
import {
  endRunnerProcesses,
  recordedRunners,
  type RunnerRecord,
  runnerProcesses,
  runnerRecord,
  runnerRecordPath
} from './runner-record'
import { serviceEnvironment } from './runner-service-command'
import { type LeftOver, RunnerWork } from './runner-work'
import { systemctl } from './user-unit'

const credentialPrefix = 'herdr-runner:'

/** Whether `runnerId` can name a unit and a file. */
const isRunnerId = (runnerId: string) => /^[\w-]+$/u.test(runnerId)

/** The Runners this machine has a service of any kind for, by the names of their files alone. */
const runnersWithServices = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const { platform } = yield* ServiceManager
  const directory = path.dirname(yield* runnerServiceFile(platform, runnerServiceName('')))
  const files = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []))

  return files.flatMap(
    file => /^(?:dev\.kitman\.)?kitman-(?:runner|engine|egress)-([\w-]+)\.(?:service|plist)$/u.exec(file)?.[1] ?? []
  )
})

/** The Runners this machine holds a credential of, each with its control plane. */
const runnersWithCredentials = Effect.map(readAuthStore(), ({ agentCredentials = {} }) =>
  Object.entries(agentCredentials).flatMap(([apiUrl, byName]) =>
    Object.keys(byName).flatMap(name => {
      const runnerId = name.slice(credentialPrefix.length)

      return name.startsWith(credentialPrefix) && isRunnerId(runnerId) ? [{ apiUrl, runnerId }] : []
    })
  )
)

/** Every Runner this machine has something of but its data. */
const runnersHere = Effect.gen(function* () {
  const credentials = (yield* runnersWithCredentials).map(({ runnerId }) => runnerId)

  return new Set([
    ...(yield* runnersWithServices),
    ...(yield* runnersBeingRemoved),
    ...(yield* recordedRunners),
    ...credentials
  ])
})

/** The id of the Runner to remove: the one `given` names, by its id or as Kitman shows it, else this machine's only one. */
const chosenRunner = (apiUrl: string, given: string | undefined) =>
  Effect.gen(function* () {
    if (given !== undefined) {
      if ((yield* runnersHere).has(given)) return given
      const named = yield* serviceNamed(yield* machineRunnerServices, apiUrl, given)

      if (named !== undefined) return named.runnerId

      return isRunnerId(given) ? given : yield* new CliError({ message: `No Runner ${given} runs on this machine` })
    }

    const served = new Set([...(yield* runnersWithServices), ...(yield* runnersBeingRemoved)])
    const [only, ...others] = served.size > 0 ? served : yield* runnersHere

    if (only === undefined) return yield* new CliError({ message: 'No Runner service runs on this machine' })

    if (others.length > 0)
      return yield* new CliError({
        message: `This machine runs several Runners; choose one with ${[only, ...others].map(id => `--runner ${id}`).join(' or ')}`
      })

    return only
  })

/** The data directory a Runner's service sets for it, which this command may not have in its own environment. */
const dataDirOfService = (platform: NodeJS.Platform, definition: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const environment = serviceEnvironment(platform, definition, yield* Config.String('HOME'))
    const root = environment.get('KITMAN_HERDR_ROOT_DIR')?.trim()
    const home = environment.get('KITMAN_HOME')?.trim()

    if (root) return path.join(path.resolve(root), '.kitman')

    return home ? path.join(path.resolve(home), 'runner', 'data') : undefined
  })

/** Where Runner `runnerId` keeps its data: where it last started, or its services say, else where one started now would. */
const dataDirOf = (runnerId: string) =>
  Effect.gen(function* () {
    const { platform } = yield* ServiceManager
    const record = yield* runnerRecord(runnerId)

    if (record !== undefined) return record.dataDir

    if (platform === 'linux') {
      const engine = yield* engineOf(runnerId)

      if (engine.definition !== undefined) return engine.files.directory.replace(/\/engines\/[^/]+$/u, '')
      const egress = yield* egressOf(runnerId)

      if (egress.definition !== undefined) return egress.files.directory.replace(/\/egress\/[^/]+$/u, '')
    }

    const definition = yield* runnerServiceDefinition(
      yield* runnerServiceFile(platform, runnerServiceName(runnerId))
    ).pipe(Effect.orElseSucceed(() => undefined))

    const ofService = definition === undefined ? undefined : yield* dataDirOfService(platform, definition)

    return ofService ?? (yield* resolveRunnerDataDir).dataDir
  })

/** Where a data directory that Runners share keeps something of each, and what its name ends in after the Runner's id. */
const dataByRunner = (dataDir: string) => {
  const layout = runnerDataLayout(dataDir)

  return [
    { directory: layout.engines, suffix: '' },
    { directory: layout.egress, suffix: '' },
    { directory: layout.sizes, suffix: '.json' },
    { directory: layout.environmentReports, suffix: '' },
    { directory: layout.authorities, suffix: '' },
    { directory: layout.logins, suffix: '' },
    { directory: layout.logins, suffix: '.codex' }
  ]
}

/** What a data directory that Runners share has of Runner `runnerId` alone. */
const ownDataOf = (dataDir: string, runnerId: string) =>
  dataByRunner(dataDir).map(({ directory, suffix }) => `${directory}/${runnerId}${suffix}`)

/** The Runners `dataDir` has something of, such as one that nothing else on this machine tells of. */
const runnersWithDataIn = (dataDir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    const found = yield* Effect.forEach(dataByRunner(dataDir), ({ directory, suffix }) =>
      fs.readDirectory(directory).pipe(
        Effect.map(names =>
          names
            .filter(name => name.endsWith(suffix))
            .map(name => name.slice(0, name.length - suffix.length))
            .filter(isRunnerId)
        ),
        Effect.orElseSucceed(() => [])
      )
    )

    return found.flat()
  })

const reasonOf = (error: Error) => error.message.trim() || error.name

/** What a removal deleted and what it could not, written down as it goes. */
const makeLedger = (runnerId: string, begun: Omit<RemovalNote, 'process'>) => {
  let note = begun
  const left: LeftOver[] = []

  const update = (changes: Partial<RemovalNote>) =>
    Effect.suspend(() => writeRemovalNote(runnerId, (note = { ...note, ...changes })))

  const deleted = (what: string) =>
    Effect.suspend(() => (note.deleted.includes(what) ? Effect.void : update({ deleted: [...note.deleted, what] })))

  return {
    note: () => note,
    left,
    update,
    deleted,
    /** Notes what comes of `removing`, which says whether there was anything to delete. */
    attempt: <E extends Error, R>(what: string, removing: Effect.Effect<boolean, E, R>) =>
      removing.pipe(
        Effect.flatMap(existed => (existed ? deleted(what) : Effect.void)),
        Effect.catch(error => Effect.sync(() => void left.push({ what, why: reasonOf(error) })))
      )
  }
}

type Ledger = ReturnType<typeof makeLedger>

/** Whether something is at `file`, also a link to nothing. */
const isThere = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    return (
      (yield* fs.exists(file)) ||
      (yield* fs.readLink(file).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false)
      ))
    )
  })

/** Deletes `file` with all in it, also what a package manager made read-only; whether it was there. */
const deletePath = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    if (!(yield* isThere(file))) return false
    const removing = fs.remove(file, { recursive: true, force: true })

    yield* removing.pipe(
      Effect.catch(() =>
        Effect.andThen(Effect.ignore(runCommand('chmod', ['-R', 'u+rwX', file], { timeout: '5 minutes' })), removing)
      )
    )

    return true
  })

const deleteIfEmpty = (directory: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    if ((yield* fs.readDirectory(directory)).length === 0) yield* fs.remove(directory, { recursive: true })
  }).pipe(Effect.ignore)

/** What a Runner puts in its data directory, for one that may hold files of others too. */
const dataEntries = [...Object.values(runnerDataLayout('')).map(entry => entry.replace(/^\/+/u, '')), 'locks'].filter(
  entry => entry !== ''
)

/** Deletes a data directory no other Runner uses. One that `KITMAN_HERDR_ROOT_DIR` names can hold a project's own files. */
const deleteDataDirectory = (ledger: Ledger, dataDir: string, kept: string[]) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    const legacy = path.join(yield* Config.String('HOME'), '.kitman-herdr-runner')
    const ofRunners = dataDir.endsWith('/runner/data')
    const directory = dataDir === `${legacy}/.kitman` ? legacy : dataDir
    const wasThere = yield* isThere(directory)
    const held = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []))
    const entries = ofRunners || directory === legacy ? held : held.filter(entry => dataEntries.includes(entry))
    const target = yield* fs.realPath(directory).pipe(Effect.orElseSucceed(() => directory))
    const before = ledger.left.length

    if (wasThere) yield* Console.log(`Deleting ${directory}, which can take a while`)

    yield* Effect.forEach(
      entries,
      entry => {
        const file = path.join(directory, entry)

        return deletePath(file).pipe(
          Effect.asVoid,
          Effect.catch(error => Effect.sync(() => void ledger.left.push({ what: file, why: reasonOf(error) })))
        )
      },
      { discard: true }
    )

    if (wasThere && ledger.left.length === before) {
      // A link to another disk goes with the directory it names.
      yield* deleteIfEmpty(target)

      if (target !== directory && !(yield* fs.exists(target))) yield* Effect.ignore(fs.remove(directory))
      const emptied = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []))

      if ((yield* isThere(directory)) && emptied.length === 0)
        // Such as one the user mounted there.
        kept.push(`${directory}, which is empty now and which this user may not delete`)
      yield* ledger.deleted(`${directory}: snapshots, images, Harnesses, certificates, logins and logs`)
    }

    if (!ofRunners) return
    yield* deleteIfEmpty(path.dirname(dataDir))
    const home = path.join(yield* Config.String('HOME'), '.kitman')

    if (path.dirname(path.dirname(dataDir)) === home) yield* deleteIfEmpty(home)
  })

/** Stops systemd's `unit` with every process in it, and deletes its definition with its drop-ins. */
const removeUnit = (unit: string, file: string, options: { readonly within: Duration.Input; readonly vms: boolean }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    if (!(yield* fs.exists(file)) && !(yield* fs.exists(`${file}.d`))) return false

    const runs = Effect.map(systemctl('show', unit, '--property=ActiveState'), shown =>
      /^ActiveState=(?!inactive|failed)/mu.test(shown)
    )

    yield* systemctl('disable', '--now', unit).pipe(Effect.timeout(options.within), Effect.ignore)
    const stillRuns = yield* runs

    // Its VMs outlive an Engine that stopped; with nothing left in the unit, systemd refuses this.
    if (options.vms || stillRuns) yield* Effect.ignore(systemctl('kill', '--signal=SIGKILL', unit))

    if (stillRuns) yield* systemctl('stop', unit).pipe(Effect.timeout('10 seconds'), Effect.ignore)

    if (stillRuns && (yield* runs))
      return yield* new CliError({ message: 'systemd did not stop it, not even with SIGKILL' })

    yield* fs.remove(file, { force: true })
    yield* fs.remove(`${file}.d`, { recursive: true, force: true })
    yield* Effect.ignore(systemctl('daemon-reload'))
    yield* Effect.ignore(systemctl('reset-failed', unit))

    return true
  })

type KitmanAnswer =
  | { readonly outcome: 'removed' | 'refused' | 'unasked' }
  | { readonly outcome: 'unanswered'; readonly why: string }

/** The credential Runner `runnerId` starts with here: a stored one, else that in the file it was given. */
const credentialOf = (apiUrl: string, runnerId: string, record: RunnerRecord | undefined) =>
  Effect.gen(function* () {
    const stored = yield* storedHerdrRunnerCredential(apiUrl, runnerId)

    if (stored !== undefined || record?.credentialFile === undefined) return stored
    const given = yield* readRunnerCredentialFile(record.credentialFile).pipe(Effect.orElseSucceed(() => undefined))

    return given?.runnerId === runnerId ? given.credential : undefined
  })

/** Has Kitman remove Runner `runnerId`, as the person signed in here, else as the Runner itself. */
const removeAtKitman = (apiUrl: string, runnerId: string, record: RunnerRecord | undefined) =>
  Effect.gen(function* () {
    const session = yield* sessionForApiWithRefresh(apiUrl).pipe(Effect.orElseSucceed(() => undefined))

    const removedBy = (removing: Effect.Effect<RunnerRemoveResult, KitmanClientError>) =>
      Effect.match(removing, {
        onSuccess: (): KitmanAnswer => ({ outcome: 'removed' }),
        onFailure: (error): KitmanAnswer => {
          if (error.status === 404) return { outcome: 'removed' }

          return error.status === 401 || error.status === 403
            ? { outcome: 'refused' }
            : { outcome: 'unanswered', why: reasonOf(error) }
        }
      })

    const asOwner =
      session === undefined ? undefined : yield* removedBy((yield* clientFor(apiUrl, session)).removeRunner(runnerId))

    if (asOwner !== undefined && asOwner.outcome !== 'refused') return asOwner
    const credential = yield* credentialOf(apiUrl, runnerId, record)

    if (credential === undefined) return asOwner ?? ({ outcome: 'unasked' } satisfies KitmanAnswer)

    return yield* removedBy(
      (yield* createHerdrRunnerClient({ apiUrl, runnerId, credential })).client.removeRunner(runnerId)
    )
  }).pipe(
    Effect.timeout('20 seconds'),
    Effect.catch(error => Effect.succeed<KitmanAnswer>({ outcome: 'unanswered', why: reasonOf(error) }))
  )

const stillListed = 'if the Runners page lists it, remove it there'

const kitmanNote = (answer: KitmanAnswer) => {
  if (answer.outcome === 'removed') return undefined

  if (answer.outcome === 'unanswered') return `Kitman could not be asked to remove it (${answer.why}): ${stillListed}.`

  return answer.outcome === 'refused'
    ? `Kitman refused this machine's credential for it, so it may still exist: ${stillListed}.`
    : `This machine holds no credential to remove it from Kitman with: ${stillListed}.`
}

/** The kinds of the subscription logins Runner `runnerId` has on this machine. */
const loginsOf = (dataDir: string, runnerId: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const found: RemovalNote['logins'][number][] = []
    const claudeFile = runnerLoginFile({ dataDir, runnerId, harness: 'claude' })

    if (yield* fs.exists(claudeFile)) {
      const login = Schema.decodeUnknownOption(ClaudeLogin)(
        yield* readJsonFile(claudeFile).pipe(Effect.orElseSucceed(() => undefined))
      )

      found.push(Option.isSome(login) ? claudeLoginKind(login.value) : 'unknown')
    }

    if (yield* fs.exists(runnerLoginFile({ dataDir, runnerId, harness: 'codex' }))) found.push('codex')

    return found
  })

const loginNote = (kind: RemovalNote['logins'][number]) =>
  kind === 'codex'
    ? `It had your ChatGPT login for Codex. ${howToRevokeCodexLogin}`
    : `It had your Claude login, ${kind === 'unknown' ? 'of a kind that could not be read' : loginKindNames[kind]}. ${howToRevokeLogin}`

/** What an Engine that answers in time has. */
const environmentsOf = (runnerId: string) =>
  Effect.gen(function* () {
    if ((yield* ServiceManager).platform !== 'linux') return undefined
    const { definition, files } = yield* engineOf(runnerId)

    if (definition === undefined || !(yield* (yield* FileSystem.FileSystem).exists(files.socket))) return undefined
    const engine = yield* (yield* OpenRunnerEngine)(runnerId)

    return engine === undefined ? undefined : { engine, environments: yield* engine.list({}) }
  }).pipe(
    Effect.timeout('5 seconds'),
    Effect.orElseSucceed(() => undefined)
  )

const counted = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`

/** What Runner `runnerId` works on now, in words; undefined when it does nothing. */
const workUnderWay = (runnerId: string) =>
  Effect.gen(function* () {
    const listed = yield* environmentsOf(runnerId)

    const environments = listed?.environments.filter(
      environment => environmentRuns(environment) && environment.work.kind !== 'spare'
    ).length

    const unlisted =
      environments === undefined && (yield* engineVmsRun(runnerId).pipe(Effect.orElseSucceed(() => false)))

    const programs = yield* (yield* RunnerWork).running(runnerId)
    // Claimed work runs nothing yet while it makes its checkout or Environment.
    const held = yield* workHeld(runnerId)

    const running = [
      ...(environments === undefined || environments === 0
        ? []
        : [counted(environments, 'Environment', 'Environments')]),
      ...(unlisted ? ['Environments its Engine does not list'] : []),
      ...(programs === 0
        ? []
        : [counted(programs, 'program of its Steps and checks', 'programs of its Steps and checks')])
    ]

    if (running.length > 0) return `${running.join(' and ')} running`

    return held === 0 ? undefined : `${counted(held, 'Step or check', 'Steps and checks')} claimed`
  })

/** Whether the person agrees to end the work under way. */
const mayEndWork = (runnerId: string) =>
  Effect.gen(function* () {
    const work = yield* workUnderWay(runnerId)

    if (work === undefined) return true
    yield* Console.log(`Runner ${runnerId} is at work, with ${work}. Removing it ends that work.`)

    const answer = yield* promptLine('End it and remove the Runner? [y/N] ').pipe(
      Effect.catchTag(
        'QuitError',
        () =>
          new CliError({
            message: `Nothing removed. \`kitman runner remove --runner ${runnerId} --force\` ends its work without asking.`
          })
      )
    )

    return ['y', 'yes'].includes(answer.trim().toLowerCase())
  })

/** Has the Engine delete its Environments: how many it listed, and how many of them it deleted. */
const deleteEnvironments = (runnerId: string) =>
  Effect.gen(function* () {
    const listed = yield* environmentsOf(runnerId)

    if (listed === undefined) return { listed: 0, deleted: 0 }
    let deleted = 0

    yield* Effect.forEach(
      listed.environments,
      ({ id }) => listed.engine.remove(id).pipe(Effect.andThen(Effect.sync(() => (deleted += 1))), Effect.ignore),
      { concurrency: 4, discard: true }
    ).pipe(Effect.timeout('30 seconds'), Effect.ignore)

    return { listed: listed.environments.length, deleted }
  })

/** Deletes the Environments, then the services they run in, which end those the Engine did not delete. */
const removeEnvironments = (ledger: Ledger, runnerId: string, foreign: boolean) =>
  Effect.gen(function* () {
    const environments = yield* deleteEnvironments(runnerId)
    const before = ledger.left.length
    yield* removeEngineServices(ledger, runnerId, foreign)
    const gone = ledger.left.length === before ? environments.listed : environments.deleted

    if (gone > 0) yield* ledger.deleted(counted(gone, 'Environment', 'Environments'))
  })

const removeServices = (ledger: Ledger, runnerId: string, foreign: boolean) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const { platform } = yield* ServiceManager
    const name = runnerServiceName(runnerId)
    const file = yield* runnerServiceFile(platform, name)

    if (platform !== 'linux') {
      if (foreign) return
      yield* ledger.attempt(
        `the service ${name}`,
        Effect.gen(function* () {
          const existed = yield* fs.exists(file)
          yield* removeRunnerService(name)

          return existed
        })
      )

      const log = yield* runnerServiceLog(name)
      yield* ledger.attempt(log, deletePath(log))

      return yield* deleteIfEmpty((yield* Path.Path).dirname(log))
    }

    if (!foreign)
      // A Runner hands its work back as it stops, which takes as long as that takes.
      yield* ledger.attempt(
        `the service ${name}.service`,
        removeUnit(`${name}.service`, file, { within: '30 seconds', vms: false })
      )
  })

const removeEngineServices = (ledger: Ledger, runnerId: string, foreign: boolean) =>
  Effect.gen(function* () {
    if ((yield* ServiceManager).platform !== 'linux') return
    const engine = yield* engineOf(runnerId)
    const egress = yield* egressOf(runnerId)

    for (const { unit, unitFile, files } of [engine, egress]) {
      yield* ledger.attempt(
        `the service ${unit}`,
        removeUnit(unit, unitFile, { within: '10 seconds', vms: unit === engine.unit })
      )

      const running = yield* endProgramsOf(files.directory)

      if (running.length > 0)
        ledger.left.push({ what: `processes ${running.join(', ')} of ${unit}`, why: 'they did not end when killed' })
    }

    if (foreign) return
    const slice = runnerSliceName(runnerId)
    yield* Effect.ignore(systemctl('stop', slice))
    // Deletes the weights a running Runner gave it.
    yield* Effect.ignore(systemctl('revert', slice))
  })

/** Ends a Runner that no service of its own ran, such as one started at a terminal. */
const endRunner = (ledger: Ledger, record: RunnerRecord | undefined) =>
  Effect.gen(function* () {
    const processes = yield* runnerProcesses(record)

    if (processes.length === 0) return
    const left = yield* endRunnerProcesses(processes)

    if (left.length === 0) return yield* ledger.deleted('the Runner that ran outside a service')
    ledger.left.push({ what: `process ${left.join(', ')} of the Runner`, why: 'it did not end when killed' })
  })

/** Deletes what this machine keeps in the user's Kitman config for its last Runner, and what joining put there. */
const deleteSharedConfig = (ledger: Ledger, kept: string[]) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const joined = yield* joinedMachine

    for (const file of [yield* acceptedDeploysPath, yield* bundleCacheDir, yield* kitSetupCacheDir, yield* joiningPath])
      yield* ledger.attempt(file, deletePath(file))

    for (const url of joined?.signedInTo ?? [])
      if ((yield* readAuthStore()).sessions[url] !== undefined)
        yield* ledger.attempt(`the sign-in to ${url} that joining made`, Effect.as(forgetSignIn(url), true))

    const synced = yield* userHarnessSyncPath

    if (yield* fs.exists(synced))
      kept.push(`${synced}, which names what \`kitman sync\` put in your Harnesses' own settings, kept too`)

    const { sessions, agentCredentials = {} } = yield* readAuthStore()
    const auth = yield* userAuthPath

    if (Object.keys(sessions).length === 0 && Object.keys(agentCredentials).length === 0) {
      for (const file of [auth, `${auth}.lock`, `${auth}.lock.holder`]) yield* fs.remove(file, { force: true })
      const config = yield* userConfigPath
      const settings = Object.keys((yield* readJsonFile(config)) ?? {})

      if (joined?.wroteConfig === true && settings.every(key => key === 'apiUrl' || key === 'activeWorkspaceId'))
        yield* ledger.attempt(config, deletePath(config))
    }

    const home = yield* Config.String('HOME')
    const cacheHome = Option.getOrUndefined(yield* Config.option(Config.String('XDG_CACHE_HOME')))

    for (const cache of new Set([path.join(home, '.cache'), cacheHome || path.join(home, '.cache')]))
      yield* ledger.attempt(path.join(cache, 'kitman'), deletePath(path.join(cache, 'kitman')))
  })

/** Services of this user that run while they are signed out, as joining asked for. */
const lingers = Effect.gen(function* () {
  const { platform, run } = yield* ServiceManager

  if (platform !== 'linux') return false
  const shown = yield* run('loginctl', ['show-user', userInfo().username, '--property=Linger'])

  return /^Linger=yes$/mu.test(shown)
}).pipe(Effect.orElseSucceed(() => false))

/** Deletes the last files of this machine's Kitman, its program among them, with the note that would have it go on. */
const deleteProgram = (ledger: Ledger, runnerId: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const joined = yield* joinedMachine
    const config = path.dirname(yield* joinedPath)

    for (const file of yield* managedKitman((yield* ServiceManager).platform))
      yield* ledger.attempt(file, deletePath(file))

    if (ledger.left.length > 0) return
    yield* deletePath(yield* joinedPath)
    yield* forgetRemoval(runnerId)
    yield* deleteIfEmpty(config)

    for (const directory of [...(joined?.madeDirectories ?? [])].reverse()) yield* deleteIfEmpty(directory)
  }).pipe(Effect.uninterruptible)

const list = (title: string, items: readonly string[]) =>
  items.length === 0 ? [] : [`${title}:`, ...items.map(item => `- ${item}`)]

/** What stays because Runners `others` may use it, and how to remove those that are no longer wanted. */
const keptForOthers = (dataDir: string | undefined, others: readonly string[], sharing: readonly string[]) => {
  const may = (runners: readonly string[]) => `which Runner ${runners.join(' and ')} may use`
  const removing = others.map(id => `\`kitman runner remove --runner ${id}\``).join(' and ')

  return [
    ...(dataDir === undefined ? [] : [`${dataDir}, ${may(sharing)}`]),
    `the kitman program, ${may(others)}. If you no longer want ${others.length === 1 ? 'that Runner' : 'those Runners'} here, run ${removing}`
  ]
}

/** `kitman runner remove`: takes everything Runner `given`, or this machine's only one, made off the machine. */
export const removeMachineRunner = (
  givenApiUrl: string,
  options: { readonly runnerId?: string; readonly force: boolean }
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const runnerId = yield* chosenRunner(givenApiUrl, options.runnerId)
    const before = yield* removalNote(runnerId)
    const credential = (yield* runnersWithCredentials).find(held => held.runnerId === runnerId)
    const service = (yield* machineRunnerServices).find(found => found.runnerId === runnerId)
    const record = yield* runnerRecord(runnerId)

    const apiUrl =
      service === undefined
        ? normalizeApiUrl(before?.apiUrl ?? credential?.apiUrl ?? record?.apiUrl ?? givenApiUrl)
        : serviceApiUrl(service, givenApiUrl)

    const dataDir = before?.dataDir ?? (yield* dataDirOf(runnerId))
    const ownData = ownDataOf(dataDir, runnerId)

    const isHere =
      (yield* runnersHere).has(runnerId) || (yield* Effect.filter(ownData, file => fs.exists(file))).length > 0

    if (!isHere) {
      const answer = yield* removeAtKitman(apiUrl, runnerId, record)

      if (answer.outcome !== 'removed')
        return yield* new CliError({
          message: `This machine has nothing of Runner ${runnerId}. ${kitmanNote(answer)} To remove it from here, sign in with \`kitman login --api-url ${apiUrl}\` and run this again.`
        })

      return yield* Console.log(`Removed Runner ${runnerId} from Kitman; this machine had nothing of it`)
    }

    const foreign = yield* foreignRunnerServiceFile(runnerId)

    const logins = new Set([...(before?.logins ?? []), ...(yield* loginsOf(dataDir, runnerId))])
    const ledger = makeLedger(runnerId, { ...(before ?? { apiUrl, dataDir, deleted: [] }), logins: [...logins] })

    // From here on its Runner claims no more.
    yield* beginRemoval(runnerId, ledger.note())

    if (!options.force) {
      const agreed = yield* Effect.gen(function* () {
        if (service !== undefined || (yield* runnerProcesses(record)).length > 0) yield* Effect.sleep(claimsEndWithin)

        return yield* mayEndWork(runnerId)
      }).pipe(Effect.onError(() => (before === undefined ? Effect.ignore(forgetRemoval(runnerId)) : Effect.void)))

      if (!agreed) {
        if (before === undefined) yield* forgetRemoval(runnerId)

        return yield* Console.log('Nothing removed')
      }
    }

    yield* removeServices(ledger, runnerId, foreign !== undefined)

    if (foreign === undefined) yield* endRunner(ledger, record)

    const answer: KitmanAnswer =
      ledger.note().gone === true ? { outcome: 'removed' } : yield* removeAtKitman(apiUrl, runnerId, record)

    if (answer.outcome === 'removed') yield* ledger.update({ gone: true })

    if (foreign === undefined) ledger.left.push(...(yield* (yield* RunnerWork).end(runnerId)))

    yield* removeEnvironments(ledger, runnerId, foreign !== undefined)

    const withData = new Set(yield* runnersWithDataIn(dataDir))
    const others = [...new Set([...(yield* runnersHere), ...withData])].filter(id => id !== runnerId)

    const sharing = yield* Effect.filter(others, id =>
      withData.has(id) ? Effect.succeed(true) : Effect.map(dataDirOf(id), directory => directory === dataDir)
    )

    const kept: string[] = []

    if (sharing.length === 0 && foreign === undefined) yield* deleteDataDirectory(ledger, dataDir, kept)
    else {
      yield* Effect.forEach(ownData, file => ledger.attempt(file, deletePath(file)), { discard: true })

      if (sharing.length === 0 && (yield* fs.exists(dataDir))) kept.push(`${dataDir}, which that service may use`)
    }

    if (others.length > 0) {
      const isShared = sharing.length > 0 && (yield* fs.exists(dataDir))
      kept.push(...keptForOthers(isShared ? dataDir : undefined, others, sharing))
    }

    if (record?.credentialFile !== undefined && (yield* fs.exists(record.credentialFile)))
      kept.push(`${record.credentialFile}, the credential you gave the Runner`)

    for (const file of [
      yield* runnerReleaseChannelPath(runnerId),
      yield* deployOnlyRunnerPath(runnerId),
      // Another run of a removal that left something ends the Runner it names again.
      ...(foreign === undefined && ledger.left.length === 0 ? [yield* runnerRecordPath(runnerId)] : [])
    ]) {
      yield* ledger.attempt(file, deletePath(file))
      yield* deleteIfEmpty((yield* Path.Path).dirname(file))
    }

    if (credential !== undefined)
      yield* ledger.attempt(
        'its credential',
        Effect.as(removeAgentCredential(credential.apiUrl, `${credentialPrefix}${runnerId}`), true)
      )

    const isLast = others.length === 0 && foreign === undefined

    if (isLast) yield* deleteSharedConfig(ledger, kept)

    if (ledger.left.length === 0) {
      if (isLast) yield* deleteProgram(ledger, runnerId)
      else yield* forgetRemoval(runnerId)
    }

    const { deleted } = ledger.note()
    const places = answer.outcome === 'removed' ? 'Kitman and this machine' : 'this machine'
    const wasLast = isLast && ledger.left.length === 0

    yield* Console.log(
      [
        `${ledger.left.length === 0 ? 'Removed' : 'Partly removed'} Runner ${runnerId} from ${places}${foreign === undefined ? '.' : `, while ${foreign} is still installed`}`,
        ...(answer.outcome === 'removed' ? [] : [kitmanNote(answer)]),
        ...list('Deleted', deleted),
        ...list('Kept', [...(foreign === undefined ? [] : [foreignRunnerServiceNote(foreign, runnerId)]), ...kept]),
        ...list(
          'Could not delete',
          ledger.left.map(({ what, why }) => `${what}: ${why}`)
        ),
        ...[...logins].map(loginNote),
        ...(wasLast && (yield* lingers)
          ? [
              'Your services still run while you are signed out, as Runners need. If nothing else here needs that, run: loginctl disable-linger'
            ]
          : [])
      ].join('\n')
    )

    if (ledger.left.length > 0)
      return yield* new CliError({
        message: `Some of Runner ${runnerId} is still on this machine. Fix what the list names, then run \`kitman runner remove --runner ${runnerId}\` again.`
      })
  })
