import {
  type CommandWork,
  defaultDeployTarget,
  deployCommandName,
  type VerificationWorkUnit,
  type WorkUnit
} from '@kitman/core'
import { AcceptedDeploy, repositoryOnForgeText, isCloneAddressOf, isSameDeploy } from '@kitman/core/accepted-deploy'
import { redactCredentials } from '@kitman/core/redaction'
import * as Schema from 'effect/Schema'
import { repositoryUrl } from './repo-materializer'
import { isNamedDeploy } from './runner-replica'

const deployTarget = 'KITMAN_DEPLOY_TARGET'

/** Variables that make a shell, linker, interpreter or git run other code than the deploy command's. */
const loadsCode =
  /^(?:PATH|ENV|BASH_ENV|(?:LD|DYLD)_\w+|(?:NODE|BUN)_OPTIONS|PYTHON(?:PATH|HOME|STARTUP)|PERL5(?:OPT|LIB)|RUBY(?:OPT|LIB)|JAVA_TOOL_OPTIONS|GIT_(?:SSH|SSH_COMMAND|ASKPASS|EXEC_PATH|EXTERNAL_DIFF|CONFIG\w*))$/u

const isAcceptable = Schema.is(AcceptedDeploy)

/** The command a deploy runs; undefined for work that does anything else, whatever else it says it does. */
const deployOf = (work: VerificationWorkUnit): Pick<CommandWork, 'env' | 'secrets' | 'secretValues'> | undefined => {
  const { resolve, versions, compare, train, measure, deploy, command } = work

  if ([resolve, versions, compare, train, measure].some(other => other !== undefined)) return undefined

  if (deploy !== undefined) return command === undefined ? {} : undefined

  return command?.run === deployCommandName ? command : undefined
}

const workWords = {
  agent_step: 'an agent Step',
  orchestration: 'a Loop program',
  verification: 'a check or command that is no deploy'
} as const

/**
 * Why this machine refuses `work`, or undefined when it may run. A deploy Runner, which `deploysOnly`, runs only the
 * deploys its machine accepts; any other Runner needs the same consent only for a deploy to a target that names it.
 */
export const deployRefusal = (
  work: WorkUnit,
  machine: { readonly deploysOnly: boolean; readonly accepted: readonly AcceptedDeploy[] }
): string | undefined => {
  if (!machine.deploysOnly && !isNamedDeploy(work)) return undefined

  const deploy = work.kind === 'verification' ? deployOf(work) : undefined

  if (work.kind !== 'verification' || deploy === undefined)
    return `This machine runs only the deploys it accepts, so its Runner refused ${workWords[work.kind]}.`

  const { repoBinding } = work

  const asked = {
    host: repoBinding.host.toLowerCase(),
    path: `${repoBinding.owner}/${repoBinding.name}`,
    target: deploy.env?.[deployTarget] || defaultDeployTarget
  }

  // Only words that cannot carry another command go into the one a person may paste.
  if (!isAcceptable(asked))
    return 'This machine refused a deploy whose repository or Deploy Target has an invalid name.'

  const named = `${repositoryOnForgeText(asked)} to ${asked.target}`

  if (!machine.accepted.some(accepted => isSameDeploy(accepted, asked)))
    return `This machine does not accept deploys of ${named}. To accept them, run \`kitman runner deploys accept ${repositoryOnForgeText(asked)} ${asked.target}\` on it.`

  const address = repositoryUrl(repoBinding)

  if (!isCloneAddressOf(asked, address))
    return `This machine accepts deploys of ${named}, but this one clones from another address: ${redactCredentials(address).slice(0, 500)}`

  const variables = [
    ...Object.keys(deploy.env ?? {}).filter(name => name !== deployTarget),
    ...[...(deploy.secrets ?? []), ...Object.keys(deploy.secretValues ?? {})].filter(
      name => name === deployTarget || loadsCode.test(name)
    )
  ]

  return variables.length === 0
    ? undefined
    : `This machine accepts deploys of ${named}, but not with ${[...new Set(variables)].join(', ').slice(0, 500)} set, which could make it run something else.`
}
