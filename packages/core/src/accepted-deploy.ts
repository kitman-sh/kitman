import * as Schema from 'effect/Schema'
import { DeployTargetName } from './deploy'

const hostName = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[0-9]{1,5})?$/u

const repositoryPath = /^(?!\.\.?(?:\/|$))[\w.~+-]+(?:\/(?!\.\.?(?:\/|$))[\w.~+-]+)+$/u

/** A forge or model provider token, or a JWT: what a Runner reports of its machine must hold none. */
const providerToken =
  /(?:^|[^A-Za-z0-9])(?:sk-(?:ant-|proj-|(?:svcacct|admin)-[\w-]{32}|or-v[0-9]|[A-Za-z0-9]{20})|gh[opsur]_[A-Za-z0-9]{16}|github_pat_\w{16}|glpat-[\w-]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+)/u

const holdsNoToken = Schema.makeFilter((text: string) => !providerToken.test(text) || 'a name that holds no credential')

/** A repository by its forge's lower-case host, with a port other than 443, and its path there as the forge writes it. */
export const RepositoryOnForge = Schema.Struct({
  host: Schema.String.check(Schema.isMaxLength(260), Schema.isPattern(hostName)),
  path: Schema.String.check(Schema.isMaxLength(500), Schema.isPattern(repositoryPath), holdsNoToken)
})

export type RepositoryOnForge = typeof RepositoryOnForge.Type

/** The variable a deploy reads its Deploy Target from. */
export const deployTargetVariable = 'KITMAN_DEPLOY_TARGET'

/** The most variables one accepted deploy may set. */
export const deployVariableMax = 200

/** One variable's exact name; a shell reads a function from a name with other characters. */
export const DeployVariableName = Schema.String.check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u), holdsNoToken)

/**
 * A repository and Deploy Target a Runner's machine accepts deploys for, recorded there and not by Kitman. Its deploys
 * may set `variables`, from their Loop or from Secrets, and besides them only their Deploy Target.
 */
export const AcceptedDeploy = Schema.Struct({
  ...RepositoryOnForge.fields,
  target: DeployTargetName.check(holdsNoToken),
  variables: Schema.optionalKey(Schema.Array(DeployVariableName).check(Schema.isMaxLength(deployVariableMax)))
})

export type AcceptedDeploy = typeof AcceptedDeploy.Type

/** The most deploys one machine accepts, all of which its Runner reports. */
export const acceptedDeployMax = 200

export const AcceptedDeploys = Schema.Array(AcceptedDeploy).check(Schema.isMaxLength(acceptedDeployMax))

export const repositoryOnForgeText = ({ host, path }: RepositoryOnForge) => `${host}/${path}`

export const acceptedDeployText = ({ variables = [], ...deploy }: AcceptedDeploy) =>
  `${repositoryOnForgeText(deploy)} to ${deploy.target}${variables.length === 0 ? '' : ` with ${variables.join(', ')}`}`

const isAcceptedDeploy = Schema.is(AcceptedDeploy)

/** Deploys of a repository to `target` as a machine accepts them; undefined when an invalid name keeps every machine from it. */
export const acceptableDeploy = (
  { host, owner, name }: { readonly host: string; readonly owner: string; readonly name: string },
  target: string
): AcceptedDeploy | undefined => {
  const deploy = { host: host.toLowerCase(), path: `${owner}/${name}`, target }

  return isAcceptedDeploy(deploy) ? deploy : undefined
}

/** The command that has the machine it runs on accept deploys of `repository`, as `<host>/<path>`, that set `variables`. */
export const acceptDeployCommand = (deploy: {
  readonly repository: string
  readonly target: string
  readonly variables: readonly string[]
}) =>
  [
    `kitman runner deploys accept ${deploy.repository} ${deploy.target}`,
    ...(deploy.variables.length === 0 ? [] : [`--allow ${deploy.variables.join(',')}`])
  ].join(' ')

const isRepositoryOnForge = Schema.is(RepositoryOnForge)

const repositoryOnForge = (host = '', path = ''): RepositoryOnForge | undefined => {
  const repository = {
    host: host.toLowerCase().replace(/:443$/u, ''),
    path: path.replace(/\/$/u, '').replace(/\.git$/u, '')
  }

  return isRepositoryOnForge(repository) ? repository : undefined
}

const httpsAddress = /^https:\/\/([^/@\s]+)\/(\S+)$/iu

const sshAddress = /^ssh:\/\/(?:\w[\w.-]*@)?([^/@:\s]+)(?::[0-9]{1,5})?\/(\S+)$/iu

const scpAddress = /^(?:\w[\w.-]*@)?([^/@:\s]+):([^/\s]\S*)$/u

const overHttps = (address: string) => {
  const [, host, path] = httpsAddress.exec(address) ?? []

  return repositoryOnForge(host, path)
}

const overSsh = (address: string) => {
  const [, host, path] = sshAddress.exec(address) ?? (address.includes('://') ? [] : (scpAddress.exec(address) ?? []))

  return repositoryOnForge(host, path)
}

/** The repository a person names as `<host>/<path>` or by its HTTPS or SSH clone address; undefined without its host. */
export const namedRepository = (named: string): RepositoryOnForge | undefined => {
  const [, host = '', path] = /^([^/@\s]+)\/(\S+)$/u.exec(named) ?? []
  const bare = /[.:]|^localhost$/u.test(host) ? repositoryOnForge(host, path) : undefined

  return overHttps(named) ?? bare ?? overSsh(named)
}

/**
 * Whether git reaches `repository` at `address`. An SSH address matches on the host's name, whatever its port, as a
 * forge serves SSH on another port than HTTPS.
 */
export const isCloneAddressOf = (repository: RepositoryOnForge, address: string) => {
  const https = overHttps(address)

  if (https !== undefined) return https.host === repository.host && https.path === repository.path

  const ssh = overSsh(address)

  return ssh !== undefined && ssh.host === repository.host.replace(/:\d+$/u, '') && ssh.path === repository.path
}

/** Whether both are of one repository to one target, whatever variables each may set. */
export const isSameDeploy = (a: AcceptedDeploy, b: AcceptedDeploy) =>
  a.host === b.host && a.path === b.path && a.target === b.target
