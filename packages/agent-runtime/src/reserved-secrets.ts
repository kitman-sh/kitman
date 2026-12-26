import { claudeSubscriptionVariable } from './env'
import { threadBudgetCollision } from './thread-budget'

/**
 * Why Secrets with these names are refused, or undefined when none is. Only a docker agent Step, which has no login but
 * its Secrets, may take a Claude subscription as one.
 */
export const reservedSecretRefusal = (
  names: readonly string[],
  allowed: { readonly claudeSubscription: boolean } = { claudeSubscription: false }
) =>
  threadBudgetCollision('Secrets', names) ??
  (allowed.claudeSubscription || !names.includes(claudeSubscriptionVariable)
    ? undefined
    : `${claudeSubscriptionVariable} is a Claude subscription login, which Kitman does not keep or swap as a Secret; a Claude Code Step gets it from the Runner's environment instead.`)
