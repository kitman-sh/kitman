import type { RepoBinding } from '@kitman/core'
import { mergeTurnResource, type ResourceClaim, type ResourceHold } from '@kitman/core/resource-claim'

/** A branch's merge turn a person holds, so Conductor merges nothing into it but what they let through. */
export type HeldMergeTurn = {
  readonly resource: string
  readonly repository: string
  readonly branch: string
  readonly heldBy: ResourceHold
  readonly waiting: number
}

/** The held claims that are a bound repository's merge turns, by repository and branch. */
export const heldMergeTurns = (
  claims: readonly ResourceClaim[],
  repoBindings: readonly RepoBinding[]
): readonly HeldMergeTurn[] =>
  claims.flatMap(claim => {
    if (claim.heldBy === undefined) return []

    const binding = repoBindings.find(candidate => claim.resource.startsWith(mergeTurnResource(candidate.id, '')))

    if (binding === undefined) return []

    return [
      {
        resource: claim.resource,
        repository: `${binding.owner}/${binding.name}`,
        branch: claim.resource.slice(mergeTurnResource(binding.id, '').length),
        heldBy: claim.heldBy,
        waiting: claim.waiting.length
      }
    ]
  })
