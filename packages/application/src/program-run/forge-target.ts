import type { ForgeKind } from '@kitman/core'
import type { repoBindings } from '@kitman/db'

/** Where a ChangeRequest lives on its forge. */
export type ChangeRequestRepository = {
  readonly workspaceId: string
  readonly repoBindingId: string
  readonly provider: ForgeKind
  readonly host: string
  readonly owner: string
  readonly name: string
  readonly providerRepositoryId: string
}

/** A repository as its forge names it; none for a plain git remote. */
export const forgeTarget = (row: typeof repoBindings.$inferSelect): ChangeRequestRepository | undefined => {
  const { provider } = row

  return provider === 'generic_git'
    ? undefined
    : {
        workspaceId: row.workspaceId,
        repoBindingId: row.id,
        provider,
        host: row.host,
        owner: row.owner,
        name: row.name,
        // The path names the repository on both hosts; a ChangeRequest is recorded under the id opening it reads.
        providerRepositoryId: `${row.owner}/${row.name}`
      }
}
