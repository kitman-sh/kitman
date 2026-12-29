type DeployGrant = {
  readonly ceiling: 'merge' | 'tag' | 'deploy'
  readonly deployTargets: readonly string[]
}

/** The deploy a delivery grant settles on for a repository, or why only a person can say where to deploy. */
export type GrantDeployPlan =
  | { readonly kind: 'plan'; readonly deploy: false }
  | {
      readonly kind: 'plan'
      readonly deploy: true
      readonly deployTarget: string
      /** Goes through the repository's Deploy Targets in order up to `deployTarget`. */
      readonly deployPromote: boolean
    }
  | { readonly kind: 'ask'; readonly reason: string }

const deployTo = (deployTarget: string, deployPromote: boolean): GrantDeployPlan => ({
  kind: 'plan',
  deploy: true,
  deployTarget,
  deployPromote
})

/** How far along `order`, the repository's Deploy Targets, the grant lets a release go, skipping none of them. */
export const deriveGrantDeployPlan = (grant: DeployGrant, order: readonly string[]): GrantDeployPlan => {
  if (grant.ceiling !== 'deploy') return { kind: 'plan', deploy: false }

  const [first] = order

  if (first === undefined) {
    const [only, ...others] = grant.deployTargets

    return only !== undefined && others.length === 0
      ? deployTo(only, false)
      : {
          kind: 'ask',
          reason: `the grant names ${grant.deployTargets.join(', ') || 'no Deploy Target'}, and the repository lists no order of its Deploy Targets`
        }
  }

  const beyond = order.findIndex(target => !grant.deployTargets.includes(target))
  const covered = beyond === -1 ? order : order.slice(0, beyond)
  const last = covered.at(-1)

  return last === undefined
    ? { kind: 'ask', reason: `the grant does not cover ${first}, the repository's first Deploy Target` }
    : deployTo(last, covered.length > 1)
}
