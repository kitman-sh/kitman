import { Atom } from '@effect/atom-vue'
import type { MissionProposalList } from '@kitman-sh/sdk/effect'
import * as Effect from 'effect/Effect'
import * as Reactivity from 'effect/reactivity/Reactivity'
import { kitmanRuntime, taggedWith, withApi } from './kitman-atoms'
import { missionsKey } from './missions'
import { visionsKey } from './visions'

export type MissionProposalItem = MissionProposalList['items'][number]

const missionProposalsKey = (visionId: string) => `vision:${visionId}:mission-proposals`

/** The Vision's open mission Proposals, by rank. */
export const missionProposalsAtom = Atom.family((visionId: string) =>
  kitmanRuntime
    .atom(withApi(api => api.listMissionProposals(visionId)))
    .pipe(taggedWith([missionProposalsKey(visionId)]))
)

/** One revision of a Proposal, keyed `<proposalId>@<revision>`. */
export const proposalRevisionAtom = Atom.family((key: string) => {
  const at = key.lastIndexOf('@')

  return kitmanRuntime.atom(withApi(api => api.getProposal(key.slice(0, at), { revision: Number(key.slice(at + 1)) })))
})

type Decision = { readonly workspaceId: string; readonly visionId: string; readonly item: MissionProposalItem }

const decided = (input: Decision) =>
  Reactivity.mutation([
    missionProposalsKey(input.visionId),
    visionsKey(input.workspaceId),
    missionsKey(input.workspaceId)
  ])

/** Accepting approves the Proposal, unless it already is, and applies its latest revision, which creates the Mission. */
export const acceptMissionProposalAtom = kitmanRuntime.fn((input: Decision) =>
  withApi(api =>
    Effect.gen(function* () {
      if (input.item.proposal.status !== 'approved')
        yield* api.approveProposal(input.item.proposal.id, { revisionId: input.item.revision.id })

      return yield* api.applyProposal(input.item.proposal.id, { revisionId: input.item.revision.id })
    })
  ).pipe(decided(input))
)

export const rejectMissionProposalAtom = kitmanRuntime.fn((input: Decision) =>
  withApi(api => api.rejectProposal(input.item.proposal.id, { revisionId: input.item.revision.id })).pipe(
    decided(input)
  )
)
