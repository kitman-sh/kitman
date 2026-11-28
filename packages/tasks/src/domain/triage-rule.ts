import * as Result from 'effect/Result'
import type { Actor } from './actor'
import type { TeamId } from './ids'
import {
  AcceptTask,
  AddTaskLabels,
  AssignTask,
  decideTask,
  evolveTask,
  MoveTaskToTeam,
  SetTaskPriority,
  SetTaskRepository,
  SetTaskType,
  type Task,
  type TaskChangeCause,
  type TaskEvent,
  TriageRuleApplied
} from './task'
import type { Team } from './team'
import type { TriageAction, TriageCondition, TriageRule } from './triage'

/** A Team a Task may pass through in Triage: its workflow, its members and its rules. */
export type TriageTeam = {
  readonly team: Team
  readonly members: ReadonlySet<string>
  readonly rules: readonly TriageRule[]
}

export type TriageIntakeFacts = {
  readonly teams: ReadonlyMap<string, TriageTeam>
  /** The Task's number in the Team a rule would hand it to, asked in the same order for the same Task and rules. */
  readonly number: (teamId: TeamId) => number
  readonly workspaceMembers: ReadonlySet<string>
  readonly workspaceLabels: ReadonlySet<string>
  readonly workspaceTypes: ReadonlySet<string>
  readonly repositories: ReadonlySet<string>
  readonly at: Date
}

const holds = (condition: TriageCondition, task: Task, members: ReadonlySet<string>) => {
  const creator = task.creator.type === 'human' ? task.creator.id : undefined

  switch (condition.field) {
    case 'creator':
      return condition.userIds.some(userId => userId === creator)
    case 'creatorIsMember':
      return creator !== undefined && members.has(creator)
    case 'origin':
      return condition.kinds.includes(task.origin.kind)
    case 'labels':
      return condition.match === 'any'
        ? condition.labelIds.some(labelId => task.labelIds.includes(labelId))
        : condition.labelIds.every(labelId => task.labelIds.includes(labelId))
    case 'priority':
      return condition.priorities.includes(task.priority)
    case 'repository':
      return task.repoBindingId === undefined ? condition.none : condition.repoBindingIds.includes(task.repoBindingId)
    case 'text': {
      const text = condition.text.toLowerCase()

      return [task.title, task.description ?? ''].some(field => field.toLowerCase().includes(text))
    }
  }
}

/** Whether the Task meets all, or any, of the rule's conditions; `members` are those of the rule's Team. */
export const ruleMatches = (rule: TriageRule, task: Task, members: ReadonlySet<string>) => {
  const met = rule.conditions.map(condition => holds(condition, task, members) !== condition.negate)

  return rule.match === 'all' ? met.every(Boolean) : met.some(Boolean)
}

type RuleChange = {
  readonly taskId: Task['id']
  readonly workspaceId: string
  readonly actor: Actor
  readonly cause: TaskChangeCause
  readonly at: Date
}

const commandFor = (action: TriageAction, change: RuleChange) => {
  switch (action.kind) {
    case 'setTeam':
      return new MoveTaskToTeam({ ...change, teamId: action.teamId })
    case 'setType':
      return new SetTaskType({ ...change, typeId: action.typeId })
    case 'assign':
      return new AssignTask({ ...change, assigneeId: action.assigneeId })
    case 'addLabels':
      return new AddTaskLabels({ ...change, labelIds: action.labelIds })
    case 'setPriority':
      return new SetTaskPriority({ ...change, priority: action.priority })
    case 'setRepository':
      return new SetTaskRepository({
        ...change,
        ...(action.repoBindingId === undefined ? undefined : { repoBindingId: action.repoBindingId })
      })
    case 'accept':
      return new AcceptTask({ ...change, stateId: action.stateId })
  }
}

/** The rule's actions on the Task, each caused by the rule, then TriageRuleApplied; none when one is refused. */
const applyRule = (task: Task, rule: TriageRule, here: TriageTeam, facts: TriageIntakeFacts) => {
  const actor: Actor = { type: 'system', id: `triage_rule:${rule.id}` }
  const cause: TaskChangeCause = { kind: 'triage_rule', ruleId: rule.id, ruleName: rule.name }
  const events: TaskEvent[] = []
  const applied: TriageAction[] = []
  let current = task

  for (const action of rule.actions) {
    const destination = action.kind === 'setTeam' ? facts.teams.get(action.teamId) : undefined

    const decided = decideTask(
      current,
      commandFor(action, { taskId: current.id, workspaceId: current.workspaceId, actor, cause, at: facts.at }),
      {
        team: here.team,
        number: current.number,
        workspaceMembers: facts.workspaceMembers,
        workspaceLabels: facts.workspaceLabels,
        workspaceTypes: facts.workspaceTypes,
        repositoryExists:
          action.kind === 'setRepository' &&
          action.repoBindingId !== undefined &&
          facts.repositories.has(action.repoBindingId),
        ...(destination === undefined || destination.team.id === current.teamId
          ? undefined
          : {
              destination: {
                team: destination.team,
                members: destination.members,
                number: facts.number(destination.team.id)
              }
            })
      }
    )

    if (Result.isFailure(decided)) return []

    if (decided.success.length > 0) applied.push(action)

    events.push(...decided.success)
    current = decided.success.reduce(evolveTask, current) ?? current
  }

  if (events.length === 0) return []

  return [
    ...events,
    new TriageRuleApplied({
      task: current,
      actor,
      cause,
      at: facts.at,
      ruleId: rule.id,
      ruleName: rule.name,
      teamId: here.team.id,
      actions: applied
    })
  ]
}

/**
 * Runs the enabled rules of the Team whose Triage the Task is in, in order, while it stays there. A rule that hands it
 * to another Team's Triage runs that Team's rules next; no Team's rules run twice in one intake.
 */
export const triageIntake = (task: Task, facts: TriageIntakeFacts): readonly TaskEvent[] => {
  const visited = new Set<string>()
  const events: TaskEvent[] = []
  let current = task

  for (
    let here = facts.teams.get(current.teamId);
    here !== undefined && current.stateCategory === 'triage' && !visited.has(here.team.id);
    here = facts.teams.get(current.teamId)
  ) {
    const team = here
    visited.add(team.team.id)

    for (const rule of team.rules
      .filter(candidate => candidate.enabled)
      .toSorted((left, right) => left.position - right.position)) {
      if (current.stateCategory !== 'triage' || current.teamId !== team.team.id) break

      if (!ruleMatches(rule, current, team.members)) continue

      const applied = applyRule(current, rule, team, facts)

      events.push(...applied)
      current = applied.reduce(evolveTask, current) ?? current
    }
  }

  return events
}
