import * as Schema from 'effect/Schema'
import { DeployTargetName } from './deploy'

const hostName = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[0-9]{1,5})?$/u

const repositoryPath = /^(?!\.\.?(?:\/|$))[\w.~+-]+(?:\/(?!\.\.?(?:\/|$))[\w.~+-]+)+$/u

/** A repository by its forge's lower-case host, with a port other than 443, and its path there as the forge writes it. */
export const RepositoryOnForge = Schema.Struct({
  host: Schema.String.check(Schema.isMaxLength(260), Schema.isPattern(hostName)),
  path: Schema.String.check(Schema.isMaxLength(500), Schema.isPattern(repositoryPath))
})

export type RepositoryOnForge = typeof RepositoryOnForge.Type

/** A repository and Deploy Target a Runner's machine accepts deploys for, recorded there and not by Kitman. */
export const AcceptedDeploy = Schema.Struct({ ...RepositoryOnForge.fields, target: DeployTargetName })

export type AcceptedDeploy = typeof AcceptedDeploy.Type

/** The most deploys one machine accepts, all of which its Runner reports. */
export const acceptedDeployMax = 200

export const AcceptedDeploys = Schema.Array(AcceptedDeploy).check(Schema.isMaxLength(acceptedDeployMax))

export const repositoryOnForgeText = ({ host, path }: RepositoryOnForge) => `${host}/${path}`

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

export const isSameDeploy = (a: AcceptedDeploy, b: AcceptedDeploy) =>
  a.host === b.host && a.path === b.path && a.target === b.target
