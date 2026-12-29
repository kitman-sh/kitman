import { IntegrationBranch } from '@kitman-sh/sdk/loop'
import * as Schema from 'effect/Schema'

/**
 * An integration head to build on, and how many merges into its branch it is known to have, of tickets and of the
 * branch it is made from.
 */
export const BuildHead = Schema.Struct({ head: IntegrationBranch, landings: Schema.Int })

export type BuildHead = typeof BuildHead.Type

/** The tickets merged into one repository since its last verified head, for one run of the checks to cover. */
export type MergedBatch = {
  readonly repoBindingId: string
  readonly merged: readonly string[]
  readonly verified: string | undefined
}

type Repository = {
  branch: string
  landings: number
  /** Tickets merged since the last verified head, without those in `checking`. */
  merged: readonly string[]
  /** What the run of the checks now going covers. */
  checking: { readonly merged: readonly string[]; readonly landings: number } | undefined
  /** Some of `merged` landed beside another ticket, so no run of the checks covers the two together. */
  due: boolean
  /** The checks could not run on some of `merged`, so the next merge has them run again. */
  unchecked: boolean
  /** A person stopped the plan at checks that fail, so they are not run again. */
  broken: boolean
  verified: BuildHead | undefined
  /** Its head before any ticket merged. */
  readonly initial: BuildHead
}

const isVerifying = ({ due, checking }: Repository) => due || checking !== undefined

const unverifiedOf = ({ checking, merged }: Repository) => [...(checking?.merged ?? []), ...merged]

/**
 * What the plan knows of each repository's integration branch: what merged there, which merges are still to be verified
 * together, and which head a ticket may build on.
 */
export const integrationHeads = () => {
  const repositories = new Map<string, Repository>()
  /** The Team's default RepoBinding, which a ticket that names none builds in. */
  let byDefault: string | undefined
  /** The merges known in a repository when a ticket was found to need no change there, which may be what it needed. */
  const unchanged = new Map<string, { readonly repoBindingId: string; readonly landings: number }>()

  const repositoryOf = (repoBindingId: string | undefined) => repositories.get(repoBindingId ?? byDefault ?? '')

  const known = (repoBindingId: string) => {
    const repository = repositories.get(repoBindingId)

    if (repository === undefined) throw new Error(`No integration head of ${repoBindingId} was read`)

    return repository
  }

  return {
    /** Takes a head just read, as one to build on. */
    read: (repoBindingId: string | undefined, head: IntegrationBranch): BuildHead => {
      const repository = repositories.get(head.repoBindingId)

      if (repoBindingId === undefined) byDefault = head.repoBindingId

      if (repository === undefined)
        repositories.set(head.repoBindingId, {
          branch: head.branch,
          landings: 0,
          merged: [],
          checking: undefined,
          due: false,
          unchecked: false,
          broken: false,
          verified: undefined,
          initial: { head, landings: 0 }
        })
      else repository.branch = head.branch

      return { head, landings: repository?.landings ?? 0 }
    },

    /**
     * The head a ticket with these blockers, direct and transitive and all merged, may build on now. None while the merge
     * of one waits to be verified, in whichever repository. Otherwise the branch's own, read afresh, while nothing there
     * waits to be verified, or else the last verified one, once it has what the blockers need. Before the first is
     * verified, a `first` Build may start from the head before any ticket merged, while a retry waits for it.
     */
    headFor: (
      build: 'first' | 'retry',
      repoBindingId: string | undefined,
      blockedBy: readonly string[]
    ): BuildHead | 'fresh' | undefined => {
      const awaited = [...repositories.values()].filter(isVerifying).flatMap(unverifiedOf)

      if (blockedBy.some(key => awaited.includes(key))) return undefined
      const repository = repositoryOf(repoBindingId)

      if (repository === undefined || !isVerifying(repository)) return 'fresh'
      const earlier = repository.verified ?? (build === 'first' ? repository.initial : undefined)

      if (earlier === undefined) return undefined

      const isBehind = blockedBy.some(key => {
        const found = unchanged.get(key)

        return found?.repoBindingId === earlier.head.repoBindingId && found.landings > earlier.landings
      })

      return isBehind ? undefined : earlier
    },

    /** How many merges into a repository whose head was read are known. */
    landings: (repoBindingId: string) => known(repoBindingId).landings,

    /** Takes a merge of the branch the integration branch is made from, which the checks of a Build going now lack. */
    caughtUp: (repoBindingId: string) => {
      known(repoBindingId).landings += 1
    },

    /** Takes a ticket's merge, whose Build started when `landings` merges were known. */
    landed: (
      key: string,
      { repoBindingId, caughtUp }: { readonly repoBindingId: string; readonly caughtUp?: true },
      landings: number
    ) => {
      const repository = known(repoBindingId)
      // Alone on the head it was built on, or caught up with what had merged, its own checks cover the merged result.
      const isCovered = caughtUp === true || repository.landings === landings

      repository.landings += 1
      repository.merged = [...repository.merged, key]
      repository.due ||= !repository.broken && (repository.unchecked || !isCovered)
    },

    /** Takes a ticket whose Build found the branch already had its change. */
    foundUnchanged: (key: string, repoBindingId: string) => {
      unchanged.set(key, { repoBindingId, landings: known(repoBindingId).landings })
    },

    /** The merges to verify now, at most one batch a repository at a time, each taken as being verified. */
    takeDue: (): readonly MergedBatch[] =>
      [...repositories].flatMap(([repoBindingId, repository]) => {
        if (!repository.due || repository.checking !== undefined) return []
        const { merged, landings } = repository

        repository.checking = { merged, landings }
        repository.merged = []
        repository.due = false
        repository.unchecked = false

        return [{ repoBindingId, merged, verified: repository.verified?.head.revision }]
      }),

    /** Takes how the batch being verified ended: at a verified head, with checks that could not run, or broken. */
    checked: (
      repoBindingId: string,
      outcome:
        | { readonly _tag: 'BranchVerified'; readonly revision: string }
        | { readonly _tag: 'BranchUnverified' | 'BranchBroken' }
    ) => {
      const repository = known(repoBindingId)
      const { branch, checking } = repository

      repository.checking = undefined

      if (checking === undefined) return

      if (outcome._tag === 'BranchVerified') {
        repository.verified = {
          head: { repoBindingId, branch, revision: outcome.revision },
          landings: checking.landings
        }

        return
      }

      repository.merged = [...checking.merged, ...repository.merged]
      repository.unchecked = true

      if (outcome._tag === 'BranchBroken') {
        repository.broken = true
        repository.due = false
      }
    },

    branches: () => [...repositories].map(([repoBindingId, { branch }]) => ({ repoBindingId, branch }))
  }
}
