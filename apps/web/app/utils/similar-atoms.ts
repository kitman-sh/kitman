import { Atom } from '@effect/atom-vue'
import type { SimilarClickInput, SimilarKind } from '@kitman/core'
import { innerFamily } from './inner-family'
import { kitmanRuntime, withApi } from './kitman-atoms'
import { similarPaletteKinds } from './similar'

const kindByValue = new Map<string, SimilarKind>(similarPaletteKinds.map(kind => [kind, kind]))

export function similarSourceKey(kind: SimilarKind, id: string, scopeTeamId?: string): string {
  return `${kind}\0${id}\0${scopeTeamId && scopeTeamId.length > 0 ? scopeTeamId : 'workspace'}`
}

export const similarAtom = Atom.family((workspaceId: string) =>
  innerFamily((key: string) => {
    const [rawKind = 'task', id = '', scopePart = 'workspace'] = key.split('\0')
    const kind = kindByValue.get(rawKind) ?? 'task'

    return kitmanRuntime.atom(
      withApi(api =>
        api.findSimilar(workspaceId, {
          scope: scopePart === 'workspace' ? 'workspace' : { teamId: scopePart },
          to: { kind, id },
          kinds: [...similarPaletteKinds],
          callSite: 'related'
        })
      )
    )
  })
)

export const taskFeedbackAtom = Atom.family((taskId: string) =>
  kitmanRuntime.atom(withApi(api => api.getTaskFeedback(taskId)))
)

export function feedbackSimilarKey(feedbackId: string, destinationTeamId: string): string {
  return `${feedbackId}\0${destinationTeamId}`
}

export const feedbackSimilarAtom = Atom.family((workspaceId: string) =>
  innerFamily((key: string) => {
    const [feedbackId = '', destinationTeamId = ''] = key.split('\0')

    return kitmanRuntime.atom(
      withApi(api =>
        api.findSimilar(workspaceId, {
          scope: { teamId: destinationTeamId },
          to: { kind: 'kitman_feedback', id: feedbackId },
          kinds: ['kitman_feedback', 'task'],
          callSite: 'dedupe'
        })
      )
    )
  })
)

export const recordSimilarClickAtom = kitmanRuntime.fn(
  (input: { readonly workspaceId: string; readonly click: SimilarClickInput }) =>
    withApi(api => api.recordSimilarClick(input.workspaceId, input.click))
)
