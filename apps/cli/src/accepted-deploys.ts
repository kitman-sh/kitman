import {
  AcceptedDeploy,
  acceptedDeployMax,
  AcceptedDeploys,
  acceptedDeployText,
  deployTargetVariable,
  deployVariableMax,
  DeployVariableName,
  isSameDeploy,
  namedRepository
} from '@kitman/core/accepted-deploy'
import { reachedRootDockerSocket } from '@kitman/agent-runtime/runner-slice'
import * as Console from 'effect/Console'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import * as Schema from 'effect/Schema'
import { acceptedDeploysPath, deployOnlyRunnerPath, readJsonFile, writePrivateJsonFile } from './config'
import { CliError } from './errors'
import { printJson } from './output'

const AcceptedDeploysFile = Schema.Struct({ version: Schema.Literal(1), deploys: AcceptedDeploys })

const isTargetName: (name: string) => boolean = Schema.is(AcceptedDeploy.fields.target)

const isVariableName: (name: string) => boolean = Schema.is(DeployVariableName)

/** What a person names on this machine as `<repository> <target>`, with the variables of each `--allow`. */
export const namedDeploy = (
  repository: string | undefined,
  target: string | undefined,
  allowed: readonly string[] = []
) =>
  Effect.gen(function* () {
    if (repository === undefined || target === undefined || repository.startsWith('-') || target.startsWith('-'))
      return yield* new CliError({
        message: 'Name a repository and a Deploy Target, as in github.com/acme/app production'
      })

    const named = namedRepository(repository)

    if (named === undefined)
      return yield* new CliError({
        message: 'Name the repository with its forge, as in github.com/acme/app, or by its HTTPS or SSH clone address'
      })

    if (!isTargetName(target))
      return yield* new CliError({
        message: `${target} is no Deploy Target name; one is like production or eu/staging`
      })

    const variables = [...new Set(allowed.flatMap(names => names.split(',')).map(name => name.trim()))]

    if (variables.includes(deployTargetVariable))
      return yield* new CliError({ message: `${deployTargetVariable} is accepted without --allow` })

    const invalid = variables.find(name => !isVariableName(name))

    if (invalid !== undefined)
      return yield* new CliError({
        message: `--allow takes exact variable names, as in NPM_TOKEN,REGION, not '${invalid}'`
      })

    return { ...named, target, ...(variables.length === 0 ? undefined : { variables }) } satisfies AcceptedDeploy
  })

const changeableByOthers = (info: FileSystem.File.Info) => {
  const user = process.getuid?.()
  const owner = Option.getOrUndefined(info.uid)

  return (info.mode & 0o022) !== 0 || (user !== undefined && owner !== undefined && owner !== user && owner !== 0)
}

/** The deploys this machine accepts; fails for a file another user may change or that does not read as one. */
export const acceptedDeploys = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const file = yield* acceptedDeploysPath
  const value = yield* readJsonFile(file)

  if (value === undefined) return []

  for (const path of [file, (yield* Path.Path).dirname(file)])
    if (changeableByOthers(yield* fs.stat(path)))
      return yield* new CliError({ message: `${path} may be changed by another user; make it yours alone` })

  return (yield* Schema.decodeUnknownEffect(AcceptedDeploysFile)(value)).deploys
}).pipe(
  Effect.catchTag('SchemaError', () =>
    Effect.fail(new CliError({ message: 'accepted-deploys.json does not read as the deploys this machine accepts' }))
  )
)

const writeAcceptedDeploys = (deploys: readonly AcceptedDeploy[]) =>
  Effect.flatMap(acceptedDeploysPath, file => writePrivateJsonFile(file, { version: 1, deploys }))

/** What accepting `deploy` too would record, its variables added to those accepted before; fails when it cannot be. */
export const withAcceptedDeploy = (deploy: AcceptedDeploy) =>
  Effect.gen(function* () {
    const accepted = yield* acceptedDeploys

    const before = accepted.find(other => isSameDeploy(other, deploy))
    const variables = [...new Set([...(before?.variables ?? []), ...(deploy.variables ?? [])])]

    if (variables.length > deployVariableMax)
      return yield* new CliError({
        message: `A deploy may set at most ${deployVariableMax} variables; revoke it and accept it with fewer`
      })

    if (before !== undefined) {
      if (variables.length === (before.variables ?? []).length)
        return { added: false, deploy: before, deploys: accepted }
      const widened = { ...before, variables }

      return {
        added: true,
        deploy: widened,
        deploys: accepted.map(other => (other === before ? widened : other))
      }
    }

    if (accepted.length >= acceptedDeployMax)
      return yield* new CliError({
        message: `This machine accepts ${acceptedDeployMax} deploys already; revoke one first`
      })

    return { added: true, deploy, deploys: [...accepted, deploy] }
  })

/** Records that this machine accepts `deploy`; what it accepts then. */
export const acceptDeploy = (deploy: AcceptedDeploy) =>
  Effect.gen(function* () {
    const next = yield* withAcceptedDeploy(deploy)

    if (next.added) yield* writeAcceptedDeploys(next.deploys)

    return next
  })

/** `kitman runner deploys accept|list|revoke`: what this machine accepts, without asking Kitman. */
export const runnerDeploysCommand = (
  args: readonly string[],
  { json, allowed }: { readonly json: boolean; readonly allowed: readonly string[] }
) =>
  Effect.gen(function* () {
    const [action, repository, target, ...extra] = args

    if (allowed.length > 0 && action !== 'accept')
      return yield* new CliError({ message: '--allow goes with runner deploys accept' })

    if (action === 'list' && repository === undefined) {
      const accepted = yield* acceptedDeploys

      if (json) return yield* printJson({ items: accepted })

      return yield* Console.log(
        accepted.length === 0 ? 'This machine accepts no deploys' : accepted.map(acceptedDeployText).join('\n')
      )
    }

    if ((action !== 'accept' && action !== 'revoke') || extra.length > 0)
      return yield* new CliError({
        message:
          'runner deploys takes accept <repository> <target> [--allow <name>,<name>], revoke <repository> <target> or list'
      })

    const deploy = yield* namedDeploy(repository, target, allowed)

    if (action === 'accept') {
      const now = yield* acceptDeploy(deploy)

      return yield* Console.log(
        `This machine ${now.added ? 'now' : 'already'} accepts deploys of ${acceptedDeployText(now.deploy)}`
      )
    }

    const accepted = yield* acceptedDeploys
    const kept = accepted.filter(other => !isSameDeploy(other, deploy))

    if (kept.length === accepted.length)
      return yield* new CliError({ message: `This machine does not accept deploys of ${acceptedDeployText(deploy)}` })

    yield* writeAcceptedDeploys(kept)
    yield* Console.log(`This machine no longer accepts deploys of ${acceptedDeployText(deploy)}`)
  })

/** Keeps Runner `runnerId` to deploys on this machine from now on, though Kitman may later say it has no role. */
export const keepToDeploys = (runnerId: string) =>
  Effect.flatMap(deployOnlyRunnerPath(runnerId), file => writePrivateJsonFile(file, { role: 'deploy' }))

/** Whether this machine keeps Runner `runnerId` to deploys; one it cannot tell of, it does. */
export const isKeptToDeploys = (runnerId: string) =>
  Effect.gen(function* () {
    const file = yield* deployOnlyRunnerPath(runnerId).pipe(Effect.option)

    // Without a config directory this machine never recorded anything.
    if (Option.isNone(file)) return false

    return yield* (yield* FileSystem.FileSystem).exists(file.value).pipe(Effect.orElseSucceed(() => true))
  })

/** The socket through which this user is root on this machine; tests substitute one. */
export const RootDockerSocket = Context.Reference<ReturnType<typeof reachedRootDockerSocket>>(
  'kitman/cli/RootDockerSocket',
  { defaultValue: () => reachedRootDockerSocket() }
)

/** What joining or starting as a deploy Runner says when its user can reach the Docker socket. */
export const dockerRootWarning = Effect.gen(function* () {
  const socket = yield* yield* RootDockerSocket

  return socket === undefined
    ? undefined
    : `Warning: this user can reach the Docker socket ${socket}, so it is root on this machine, and so is every deploy it runs. Nothing sandboxes them.`
})
