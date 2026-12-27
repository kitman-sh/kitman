import { Atom } from '@effect/atom-vue'
import type {
  MilestoneMapping,
  TeamCreate,
  TeamList,
  TeamUpdate,
  TriageRuleDraft,
  WorkflowStateAdd,
  WorkflowStateOrder,
  WorkflowStateUpdate
} from '@kitman-sh/sdk/effect'
import * as Effect from 'effect/Effect'
import * as Reactivity from 'effect/reactivity/Reactivity'
import { innerFamily } from './inner-family'
import { withApi, kitmanRuntime } from './kitman-atoms'
import { taskKeys } from './task-atoms'

/** The invalidation keys Team reads are tagged with. */
export const teamKeys = {
  list: (workspaceId: string) => `teams:${workspaceId}`,
  team: (teamId: string) => `team:${teamId}`,
  triageRules: (teamId: string) => `triage-rules:${teamId}`
}

/** The Workspace's Teams; none for an empty id. */
export const teamsAtom = Atom.family((workspaceId: string) =>
  kitmanRuntime
    .atom(workspaceId === '' ? Effect.succeed<TeamList>({ items: [] }) : withApi(api => api.listTeams(workspaceId)))
    .pipe(Atom.withReactivity([teamKeys.list(workspaceId)]))
)

/** The Teams page's list, read again when a Task changes so its open Task counts stay current. */
export const teamDirectoryAtom = Atom.family((workspaceId: string) =>
  kitmanRuntime
    .atom(withApi(api => api.listTeams(workspaceId)))
    .pipe(Atom.withReactivity([teamKeys.list(workspaceId), taskKeys.anyTask(workspaceId)]))
)

/** A Team; it waits while the id is empty, as before one is chosen. */
export const teamAtom = Atom.family((workspaceId: string) =>
  innerFamily((teamId: string) =>
    kitmanRuntime
      .atom(teamId === '' ? Effect.never : withApi(api => api.getTeam(workspaceId, teamId)))
      .pipe(Atom.withReactivity([teamKeys.team(teamId)]))
  )
)

type TeamRef = { readonly workspaceId: string; readonly teamId: string }

const changesTeam = ({ workspaceId, teamId }: TeamRef) =>
  Reactivity.mutation([teamKeys.list(workspaceId), teamKeys.team(teamId)])

export const createTeamAtom = kitmanRuntime.fn((input: { readonly workspaceId: string; readonly team: TeamCreate }) =>
  withApi(api => api.createTeam(input.workspaceId, input.team)).pipe(
    Reactivity.mutation([teamKeys.list(input.workspaceId)])
  )
)

export const updateTeamAtom = kitmanRuntime.fn((input: TeamRef & { readonly change: TeamUpdate }) =>
  withApi(api => api.updateTeam(input.workspaceId, input.teamId, input.change)).pipe(changesTeam(input))
)

export const joinTeamAtom = kitmanRuntime.fn((input: TeamRef) =>
  withApi(api => api.joinTeam(input.workspaceId, input.teamId)).pipe(changesTeam(input))
)

export const leaveTeamAtom = kitmanRuntime.fn((input: TeamRef) =>
  withApi(api => api.leaveTeam(input.workspaceId, input.teamId)).pipe(changesTeam(input))
)

export const addTeamMemberAtom = kitmanRuntime.fn((input: TeamRef & { readonly userId: string }) =>
  withApi(api => api.addTeamMember(input.workspaceId, input.teamId, { userId: input.userId })).pipe(changesTeam(input))
)

export const removeTeamMemberAtom = kitmanRuntime.fn((input: TeamRef & { readonly userId: string }) =>
  withApi(api => api.removeTeamMember(input.workspaceId, input.teamId, input.userId)).pipe(changesTeam(input))
)

/** A workflow change also changes how the Team's Tasks are listed. */
const changesWorkflow = (ref: TeamRef) =>
  Reactivity.mutation([teamKeys.list(ref.workspaceId), teamKeys.team(ref.teamId), taskKeys.teamTasks(ref.teamId)])

export const addWorkflowStateAtom = kitmanRuntime.fn((input: TeamRef & { readonly state: WorkflowStateAdd }) =>
  withApi(api => api.addWorkflowState(input.workspaceId, input.teamId, input.state)).pipe(changesWorkflow(input))
)

export const updateWorkflowStateAtom = kitmanRuntime.fn(
  (input: TeamRef & { readonly stateId: string; readonly change: WorkflowStateUpdate }) =>
    withApi(api => api.updateWorkflowState(input.workspaceId, input.teamId, input.stateId, input.change)).pipe(
      changesWorkflow(input)
    )
)

export const reorderWorkflowStatesAtom = kitmanRuntime.fn((input: TeamRef & { readonly order: WorkflowStateOrder }) =>
  withApi(api => api.reorderWorkflowStates(input.workspaceId, input.teamId, input.order)).pipe(changesWorkflow(input))
)

export const deleteWorkflowStateAtom = kitmanRuntime.fn(
  (input: TeamRef & { readonly stateId: string; readonly replacementStateId: string }) =>
    withApi(api =>
      api.deleteWorkflowState(input.workspaceId, input.teamId, input.stateId, {
        replacementStateId: input.replacementStateId
      })
    ).pipe(changesWorkflow(input))
)

export const setDefaultWorkflowStateAtom = kitmanRuntime.fn((input: TeamRef & { readonly stateId: string }) =>
  withApi(api => api.setDefaultWorkflowState(input.workspaceId, input.teamId, input.stateId)).pipe(
    changesWorkflow(input)
  )
)

export const setMilestoneMappingAtom = kitmanRuntime.fn((input: TeamRef & { readonly mapping: MilestoneMapping }) =>
  withApi(api => api.setMilestoneMapping(input.workspaceId, input.teamId, input.mapping)).pipe(changesWorkflow(input))
)

export const setTeamTriageAtom = kitmanRuntime.fn((input: TeamRef & { readonly enabled: boolean }) =>
  withApi(api => api.setTeamTriage(input.workspaceId, input.teamId, input.enabled)).pipe(
    changesWorkflow(input),
    Reactivity.mutation([taskKeys.triage(input.workspaceId)])
  )
)

export const setTriageRotationAtom = kitmanRuntime.fn((input: TeamRef & { readonly memberIds: readonly string[] }) =>
  withApi(api => api.setTeamTriageRotation(input.workspaceId, input.teamId, input.memberIds)).pipe(
    changesTeam(input),
    Reactivity.mutation([taskKeys.triage(input.workspaceId)])
  )
)

export const triageRulesAtom = Atom.family((workspaceId: string) =>
  innerFamily((teamId: string) =>
    kitmanRuntime
      .atom(withApi(api => api.listTriageRules(workspaceId, teamId)))
      .pipe(Atom.withReactivity([teamKeys.triageRules(teamId)]))
  )
)

const changesRules = (ref: TeamRef) => Reactivity.mutation([teamKeys.triageRules(ref.teamId)])

export const createTriageRuleAtom = kitmanRuntime.fn((input: TeamRef & { readonly rule: TriageRuleDraft }) =>
  withApi(api => api.createTriageRule(input.workspaceId, input.teamId, input.rule)).pipe(changesRules(input))
)

export const updateTriageRuleAtom = kitmanRuntime.fn(
  (input: TeamRef & { readonly ruleId: string; readonly rule: TriageRuleDraft }) =>
    withApi(api => api.updateTriageRule(input.workspaceId, input.teamId, input.ruleId, input.rule)).pipe(
      changesRules(input)
    )
)

export const setTriageRuleEnabledAtom = kitmanRuntime.fn(
  (input: TeamRef & { readonly ruleId: string; readonly enabled: boolean }) =>
    withApi(api => api.setTriageRuleEnabled(input.workspaceId, input.teamId, input.ruleId, input.enabled)).pipe(
      changesRules(input)
    )
)

export const reorderTriageRulesAtom = kitmanRuntime.fn((input: TeamRef & { readonly ruleIds: readonly string[] }) =>
  withApi(api => api.reorderTriageRules(input.workspaceId, input.teamId, input.ruleIds)).pipe(changesRules(input))
)

export const deleteTriageRuleAtom = kitmanRuntime.fn((input: TeamRef & { readonly ruleId: string }) =>
  withApi(api => api.deleteTriageRule(input.workspaceId, input.teamId, input.ruleId)).pipe(changesRules(input))
)
