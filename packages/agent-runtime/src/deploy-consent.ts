import {
  type CommandWork,
  defaultDeployTarget,
  deployCommandName,
  type VerificationWorkUnit,
  type WorkUnit
} from '@kitman/core'
import {
  acceptableDeploy,
  acceptDeployCommand,
  type AcceptedDeploy,
  deployTargetVariable,
  DeployVariableName,
  isCloneAddressOf,
  isSameDeploy,
  repositoryOnForgeText
} from '@kitman/core/accepted-deploy'
import { redactCredentials } from '@kitman/core/redaction'
import * as Schema from 'effect/Schema'
import { repositoryUrl } from './repo-materializer'
import { isNamedDeploy } from './runner-replica'

const isVariableName = Schema.is(DeployVariableName)

/** The most characters of variable names a refusal repeats, so that it fits what a Work Unit reports. */
const namesMax = 500

/** The command a deploy runs; undefined for work that does anything else, whatever else it says it does. */
const deployOf = (
  work: VerificationWorkUnit
): Pick<CommandWork, 'env' | 'secrets' | 'secretValues' | 'deploySecrets'> | undefined => {
  const { resolve, versions, compare, train, measure, deploy, command } = work

  if ([resolve, versions, compare, train, measure].some(other => other !== undefined)) return undefined

  if (deploy !== undefined) return command === undefined ? { deploySecrets: deploy.deploySecrets ?? {} } : undefined

  return command?.run === deployCommandName ? command : undefined
}

/** Every variable the deploy sets beside its target; a Secret named like the target's would replace the one checked. */
const variablesOf = ({
  env = {},
  secrets = [],
  secretValues = {},
  deploySecrets = {}
}: ReturnType<typeof deployOf> & {}) => [
  ...new Set([
    ...Object.keys(env).filter(name => name !== deployTargetVariable),
    ...secrets,
    ...Object.keys(secretValues),
    ...Object.keys(deploySecrets)
  ])
]

const workWords = {
  agent_step: 'an agent Step',
  capture: 'a capture of a Surface',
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

  // Only words that cannot carry another command go into the one a person may paste.
  const asked = acceptableDeploy(repoBinding, deploy.env?.[deployTargetVariable] || defaultDeployTarget)

  if (asked === undefined) return 'This machine refused a deploy whose repository or Deploy Target has an invalid name.'

  const named = `${repositoryOnForgeText(asked)} to ${asked.target}`
  const variables = variablesOf(deploy)

  if (variables.some(name => name === deployTargetVariable || !isVariableName(name)))
    return `This machine refused a deploy of ${named} with a Secret or variable that no deploy may set: ${deployTargetVariable} as a Secret, or one with an invalid name.`

  const accepted = machine.accepted.find(other => isSameDeploy(other, asked))
  const unnamed = variables.filter(name => accepted?.variables?.includes(name) !== true)
  const names = unnamed.join(',')

  const command = acceptDeployCommand({
    repository: repositoryOnForgeText(asked),
    target: asked.target,
    variables: names.length > namesMax ? ['<name>', '<name>'] : unnamed
  })

  const toAccept = `run \`${command}\` on it.`

  const readFirst =
    names === ''
      ? ''
      : ' Kitman chooses the values, so accept only names that cannot change which code the deploy runs.'

  if (accepted === undefined)
    return `This machine does not accept deploys of ${named}. To accept them, ${toAccept}${readFirst}`

  const address = repositoryUrl(repoBinding)

  if (!isCloneAddressOf(asked, address))
    return `This machine accepts deploys of ${named}, but this one clones from another address: ${redactCredentials(address).slice(0, 500)}`

  return unnamed.length === 0
    ? undefined
    : `This machine accepts deploys of ${named}, but not with ${unnamed.join(', ').slice(0, namesMax)} set. To accept that too, ${toAccept}${readFirst}`
}
