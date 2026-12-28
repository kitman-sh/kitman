import type { IntegrationBranch } from '@kitman-sh/sdk/loop'

/** An integration head to build on, and how many tickets' merges into its repository were known when it was read. */
export type BuildHead = { readonly head: IntegrationBranch; readonly landings: number }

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
}

/**
 * What the plan knows of each repository's integration branch: what merged there, which merges are still to be verified
 * together, and which head a ticket may build on.
 */
export const integrationHeads = () => {
  const repositories = new Map<string, Repository>()
  /** The Team's default RepoBinding, which a ticket that names none builds in. */
  let byDefault: string | undefined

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
          verified: undefined
        })
      else repository.branch = head.branch

      return { head, landings: repository?.landings ?? 0 }
    },

    /**
     * The head a ticket with these blockers, all merged, may build on now: the branch's own, read afresh, while nothing
     * there waits to be verified; otherwise the last verified one, when it has the blockers' changes; otherwise none yet.
     */
    headFor: (repoBindingId: string | undefined, blockedBy: readonly string[]): BuildHead | 'fresh' | undefined => {
      const repository = repositoryOf(repoBindingId)

      if (repository === undefined || (!repository.due && repository.checking === undefined)) return 'fresh'
      const unverified = [...(repository.checking?.merged ?? []), ...repository.merged]

      return blockedBy.some(key => unverified.includes(key)) ? undefined : repository.verified
    },

    /** How many merges into a repository whose head was read are known. */
    landings: (repoBindingId: string) => known(repoBindingId).landings,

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
