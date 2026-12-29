import { Atom } from '@effect/atom-vue'
import type { Release, ReleaseChangeRequest, ReleaseListItem, UnreleasedBranch } from '@kitman/core'
import { changeRequestReference, releaseDeployState, releaseTasks } from '@kitman/core/browser'
import * as Effect from 'effect/Effect'
import { kitmanRuntime, taggedWith, withApi } from './kitman-atoms'
import { readPages } from './task-atoms'

export const releasesKey = (workspaceId: string) => `workspace:${workspaceId}:releases`

/** The repositories the person may read, for choosing one's Releases. */
export const releaseRepositoriesAtom = Atom.family((workspaceId: string) =>
  kitmanRuntime.atom(withApi(api => api.listRepoBindings(workspaceId))).pipe(taggedWith([releasesKey(workspaceId)]))
)

/** Which of a repository's Releases its page lists: `full` leaves prereleases out. */
export type ReleaseFilter = 'all' | 'full'

// Keys are joined into one family each: a family holds its values weakly, so an inner family is lost to a garbage collection.

/** How many pages of a repository's Releases are loaded, keyed `<workspace>/<repository>/<filter>`. */
export const repositoryReleasePagesAtom = Atom.family((_key: `${string}/${string}/${ReleaseFilter}`) => Atom.make(1))

/**
 * A repository's Releases newest first, each with what it contains, as many pages as are loaded, keyed
 * `<workspace>/<repository>/<filter>`.
 */
export const repositoryReleasesAtom = Atom.family((key: `${string}/${string}/${ReleaseFilter}`) => {
  const [workspaceId = '', repoBindingId = '', filter] = key.split('/')

  return kitmanRuntime
    .atom(get =>
      readPages(get(repositoryReleasePagesAtom(key)), cursor =>
        withApi(api =>
          api.listReleases(workspaceId, {
            repoBindingId,
            ...(filter === 'full' ? { prereleases: false } : undefined),
            ...(cursor === undefined ? undefined : { cursor }),
            limit: 100
          })
        )
      )
    )
    .pipe(taggedWith([releasesKey(workspaceId)]))
})

/** Per branch of a repository, what is merged and in no Release yet, keyed `<workspace>/<repository>`. */
export const unreleasedAtom = Atom.family((key: `${string}/${string}`) => {
  const [workspaceId = '', repoBindingId = ''] = key.split('/')

  return kitmanRuntime
    .atom(withApi(api => api.listUnreleased(workspaceId, repoBindingId)))
    .pipe(taggedWith([releasesKey(workspaceId)]))
})

/** A ChangeRequest, keyed `<workspace>/<ChangeRequest>`; none for an empty id. */
export const changeRequestAtom = Atom.family((key: `${string}/${string}`) => {
  const [workspaceId = '', changeRequestId = ''] = key.split('/')

  return kitmanRuntime
    .atom(changeRequestId === '' ? Effect.undefined : withApi(api => api.getChangeRequest(changeRequestId)))
    .pipe(taggedWith([releasesKey(workspaceId)]))
})

/** Two Releases compared, keyed `<workspace>/<from>/<to>`. */
export const releaseComparisonAtom = Atom.family((key: `${string}/${string}/${string}`) => {
  const [workspaceId = '', from = '', to = ''] = key.split('/')

  return kitmanRuntime
    .atom(withApi(api => api.compareReleases(workspaceId, to, from)))
    .pipe(taggedWith([releasesKey(workspaceId)]))
})

const counted = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`

/** How many ChangeRequests and distinct Tasks a change holds, in words. */
export const contentsSummary = (changeRequests: readonly ReleaseChangeRequest[]) => {
  if (changeRequests.length === 0) return 'No ChangeRequests'

  return `${counted(changeRequests.length, 'ChangeRequest')} · ${counted(releaseTasks(changeRequests).length, 'Task')}`
}

export { changeRequestReference, releaseDeployState, releaseTasks }

/** That a revert took a ChangeRequest's change back out, and in which later Release, in words. */
export const revertedWords = (changeRequest: ReleaseChangeRequest) => {
  const reverted = changeRequest.reverted

  if (reverted === undefined) return undefined

  return reverted.release === undefined ? 'reverted, in no Release yet' : `reverted in ${reverted.release.tag}`
}

const contentsStates = { pending: 'not read yet', unreadable: 'unreadable' } as const

/** What a Release's row names besides its tag: branch, revision, previous full version and an unread state. */
export const releaseFacts = (release: ReleaseListItem) => [
  ...(release.branch === undefined ? [] : [{ label: 'Branch', value: release.branch }]),
  { label: 'Revision', value: release.revision?.slice(0, 12) ?? 'unknown' },
  ...(release.previousTag === undefined ? [] : [{ label: 'Since', value: release.previousTag }]),
  ...(release.state === 'read' ? [] : [{ label: 'Contents', value: contentsStates[release.state] }])
]

/** How a branch's waiting list names the Release it counts from. */
export const unreleasedSince = (branch: UnreleasedBranch) =>
  branch.since !== undefined
    ? `Since ${branch.since}, the last Release cut from it`
    : branch.sinceHidden
      ? 'Since a Release you may not see'
      : 'No Release cut from it yet'

/**
 * The Releases to compare: those chosen where both are, listed or not, else the newest with the Release of its previous full version,
 * or the next full version listed after it; none with fewer than two.
 */
export const comparedPair = (items: readonly ReleaseListItem[], from: string | undefined, to: string | undefined) => {
  if (from !== undefined && to !== undefined && from !== to) return { from, to }

  const [newest, ...older] = items

  if (newest === undefined || older[0] === undefined) return undefined

  const previous =
    older.find(item => item.tag === newest.previousTag) ?? older.find(item => !item.prerelease) ?? older[0]

  return { from: previous.id, to: newest.id }
}

/** The Releases to choose from in a comparison: those listed, then the compared ones a shared link names beyond them. */
export const comparisonChoices = (items: readonly Release[], compared: readonly Release[]) =>
  [...items, ...compared.filter(release => !items.some(item => item.id === release.id))].map(release => ({
    label: release.tag,
    value: release.id
  }))
