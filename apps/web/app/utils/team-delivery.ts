import type { TeamDeliverySettings, TeamDeliverySettingsUpdate } from '@kitman/core'

export const NoDefaultRepository = 'none'

export type TeamDeliveryDraft = Pick<
  TeamDeliverySettings,
  | 'standardBranchTemplate'
  | 'epicBranchTemplate'
  | 'isolatedChildBranchTemplate'
  | 'hoursPerPriorityLevel'
  | 'agentsStateScope'
> & { readonly defaultRepoBindingId: string }

type TeamDeliveryEdit = Omit<TeamDeliverySettingsUpdate, 'expectedRevision'>

/** What the draft changes about the settings it was opened with. */
export const teamDeliveryEdit = (opened: TeamDeliverySettings, draft: TeamDeliveryDraft): TeamDeliveryEdit => ({
  ...(draft.defaultRepoBindingId === (opened.defaultRepoBindingId ?? NoDefaultRepository)
    ? undefined
    : {
        defaultRepoBindingId: draft.defaultRepoBindingId === NoDefaultRepository ? null : draft.defaultRepoBindingId
      }),
  ...(draft.standardBranchTemplate === opened.standardBranchTemplate
    ? undefined
    : { standardBranchTemplate: draft.standardBranchTemplate }),
  ...(draft.epicBranchTemplate === opened.epicBranchTemplate
    ? undefined
    : { epicBranchTemplate: draft.epicBranchTemplate }),
  ...(draft.isolatedChildBranchTemplate === opened.isolatedChildBranchTemplate
    ? undefined
    : { isolatedChildBranchTemplate: draft.isolatedChildBranchTemplate }),
  ...(draft.hoursPerPriorityLevel === opened.hoursPerPriorityLevel
    ? undefined
    : { hoursPerPriorityLevel: draft.hoursPerPriorityLevel }),
  ...(draft.agentsStateScope === opened.agentsStateScope ? undefined : { agentsStateScope: draft.agentsStateScope })
})
