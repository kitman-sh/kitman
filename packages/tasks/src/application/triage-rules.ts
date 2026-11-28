import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import {
  TeamId,
  TeamNotFound,
  TriageAction,
  TriageCondition,
  TriageRule,
  TriageRuleDraft,
  TriageRuleId,
  TriageRuleInvalid,
  TriageRuleNotFound,
  type Actor,
  type Team
} from '../domain'
import {
  AuditLog,
  Ids,
  LabelRepository,
  TaskRepository,
  TaskTypeRepository,
  TeamDirectory,
  TeamRepository,
  TriageRuleRepository,
  WorkTransaction
} from './ports'

export const TriageRuleView = Schema.Struct({
  id: TriageRuleId,
  teamId: TeamId,
  position: Schema.Int,
  name: Schema.String,
  enabled: Schema.Boolean,
  match: Schema.Literals(['all', 'any']),
  conditions: Schema.Array(TriageCondition),
  actions: Schema.Array(TriageAction)
})

export type TriageRuleView = typeof TriageRuleView.Type

export const TriageRuleList = Schema.Struct({ items: Schema.Array(TriageRuleView) })

export type TriageRuleList = typeof TriageRuleList.Type

export const TriageRuleEnabled = Schema.Struct({ enabled: Schema.Boolean })

/** The Team's rules in their new order, each named once. */
export const TriageRuleOrder = Schema.Struct({ ruleIds: Schema.Array(TriageRuleId) })

export const triageRuleView = (rule: TriageRule): TriageRuleView => ({
  id: rule.id,
  teamId: rule.teamId,
  position: rule.position,
  name: rule.name,
  enabled: rule.enabled,
  match: rule.match,
  conditions: rule.conditions,
  actions: rule.actions
})

type TeamRef = { readonly workspaceId: string; readonly teamId: TeamId }

type TeamChange = TeamRef & { readonly actor: Actor }

type RuleRef = TeamChange & { readonly ruleId: TriageRuleId }

export class TriageRules extends Context.Service<
  TriageRules,
  {
    readonly list: (input: TeamRef) => Effect.Effect<TriageRuleList, TeamNotFound>
    /** Adds a rule at the end of the Team's; what it does must name the Workspace's records. */
    readonly create: (
      input: TeamChange & { readonly rule: TriageRuleDraft }
    ) => Effect.Effect<TriageRuleView, TeamNotFound | TriageRuleInvalid>
    readonly update: (
      input: RuleRef & { readonly rule: TriageRuleDraft }
    ) => Effect.Effect<TriageRuleView, TeamNotFound | TriageRuleNotFound | TriageRuleInvalid>
    readonly setEnabled: (
      input: RuleRef & { readonly enabled: boolean }
    ) => Effect.Effect<TriageRuleView, TeamNotFound | TriageRuleNotFound>
    readonly reorder: (
      input: TeamChange & { readonly ruleIds: readonly TriageRuleId[] }
    ) => Effect.Effect<TriageRuleList, TeamNotFound | TriageRuleInvalid>
    readonly delete: (input: RuleRef) => Effect.Effect<void, TeamNotFound | TriageRuleNotFound>
  }
>()('@kitman/tasks/TriageRules') {}

export const TriageRulesLive = Layer.effect(
  TriageRules,
  Effect.gen(function* () {
    const rules = yield* TriageRuleRepository
    const teams = yield* TeamRepository
    const directory = yield* TeamDirectory
    const labels = yield* LabelRepository
    const taskTypes = yield* TaskTypeRepository
    const tasks = yield* TaskRepository
    const transaction = yield* WorkTransaction
    const ids = yield* Ids
    const audit = yield* AuditLog

    const recorded = (input: TeamChange, action: string, entity: { readonly type: string; readonly id: string }) =>
      audit.record({ workspaceId: input.workspaceId, actor: input.actor, action, entity })

    const teamIn = (input: TeamRef) =>
      Effect.flatMap(teams.find(input.teamId), found =>
        Option.isSome(found) && found.value.workspaceId === input.workspaceId
          ? Effect.succeed(found.value)
          : Effect.fail(new TeamNotFound({ teamId: input.teamId }))
      )

    const ruleIn = (input: RuleRef) =>
      Effect.flatMap(rules.find(input.ruleId), found =>
        Option.isSome(found) && found.value.teamId === input.teamId && found.value.workspaceId === input.workspaceId
          ? Effect.succeed(found.value)
          : Effect.fail(new TriageRuleNotFound({ ruleId: input.ruleId }))
      )

    const invalid = (reason: string) => Effect.fail(new TriageRuleInvalid({ reason }))

    /** Decodes what was written, and checks each action names something the Team can use. */
    const validated = (team: Team, written: TriageRuleDraft) =>
      Effect.gen(function* () {
        const draft = yield* Schema.decodeEffect(TriageRuleDraft)(written).pipe(
          Effect.mapError(error => new TriageRuleInvalid({ reason: error.message }))
        )

        for (const action of draft.actions)
          switch (action.kind) {
            case 'setTeam': {
              const target = Option.getOrUndefined(yield* teams.find(action.teamId))

              if (target === undefined || target.workspaceId !== team.workspaceId || target.id === team.id)
                return yield* invalid('A rule hands Tasks to another Team of the Workspace')
              break
            }

            case 'setType':
              if (!(yield* taskTypes.inWorkspace(team.workspaceId)).some(type => type.id === action.typeId))
                return yield* invalid('The Task Type is not in the Workspace')

              break
            case 'assign':
              if ((yield* directory.peopleAmong(team.workspaceId, [action.assigneeId])).length === 0)
                return yield* invalid('Only Workspace members can be assigned')

              break
            case 'addLabels': {
              const known = new Set<string>(
                (yield* labels.among(team.workspaceId, action.labelIds)).map(label => label.id)
              )

              if (action.labelIds.some(labelId => !known.has(labelId)))
                return yield* invalid('The Labels must be the Workspace’s')
              break
            }

            case 'setRepository':
              if (
                action.repoBindingId !== undefined &&
                !(yield* tasks.repositoryInWorkspace(team.workspaceId, action.repoBindingId))
              )
                return yield* invalid('The Repository is not in the Workspace')

              break
            case 'accept': {
              const state = team.states.find(candidate => candidate.id === action.stateId)

              if (state === undefined || state.category === 'triage')
                return yield* invalid('A rule accepts Tasks into one of the Team’s states outside Triage')
              break
            }

            case 'setPriority':
              break
          }

        return draft
      })

    const saved = (rule: TriageRule, fields: Partial<TriageRule>) => {
      const { ...current } = rule

      return new TriageRule({ ...current, ...fields })
    }

    return TriageRules.of({
      list: Effect.fn('TriageRules.list')(function* (input) {
        yield* teamIn(input)

        return { items: (yield* rules.ofTeam(input.teamId)).map(triageRuleView) }
      }),
      create: Effect.fn('TriageRules.create')(function* (input) {
        return yield* transaction.run(
          Effect.gen(function* () {
            const team = yield* teamIn(input)
            const draft = yield* validated(team, input.rule)
            const existing = yield* rules.ofTeam(team.id)

            const rule = new TriageRule({
              ...draft,
              id: TriageRuleId.make(yield* ids.next),
              workspaceId: team.workspaceId,
              teamId: team.id,
              position: Math.max(-1, ...existing.map(other => other.position)) + 1
            })

            yield* rules.insert(rule)
            yield* recorded(input, 'triage_rule.created', { type: 'triage_rule', id: rule.id })

            return triageRuleView(rule)
          })
        )
      }),
      update: Effect.fn('TriageRules.update')(function* (input) {
        return yield* transaction.run(
          Effect.gen(function* () {
            const team = yield* teamIn(input)
            const rule = yield* ruleIn(input)
            const changed = saved(rule, yield* validated(team, input.rule))

            yield* rules.update(changed)
            yield* recorded(input, 'triage_rule.updated', { type: 'triage_rule', id: changed.id })

            return triageRuleView(changed)
          })
        )
      }),
      setEnabled: Effect.fn('TriageRules.setEnabled')(function* (input) {
        return yield* transaction.run(
          Effect.gen(function* () {
            yield* teamIn(input)
            const changed = saved(yield* ruleIn(input), { enabled: input.enabled })

            yield* rules.update(changed)
            yield* recorded(input, 'triage_rule.updated', { type: 'triage_rule', id: changed.id })

            return triageRuleView(changed)
          })
        )
      }),
      reorder: Effect.fn('TriageRules.reorder')(function* (input) {
        return yield* transaction.run(
          Effect.gen(function* () {
            const team = yield* teamIn(input)
            const current = yield* rules.ofTeam(team.id)
            const requested = new Set(input.ruleIds)

            if (
              requested.size !== input.ruleIds.length ||
              requested.size !== current.length ||
              current.some(rule => !requested.has(rule.id))
            )
              return yield* invalid('A new order names each of the Team’s rules once')

            const reordered = current
              .map(rule => saved(rule, { position: input.ruleIds.indexOf(rule.id) }))
              .toSorted((left, right) => left.position - right.position)

            yield* Effect.forEach(reordered, rules.update, { discard: true })
            yield* recorded(input, 'triage_rule.reordered', { type: 'team', id: team.id })

            return { items: reordered.map(triageRuleView) }
          })
        )
      }),
      delete: Effect.fn('TriageRules.delete')(function* (input) {
        yield* transaction.run(
          Effect.gen(function* () {
            yield* teamIn(input)

            const rule = yield* ruleIn(input)

            yield* rules.delete(rule.id)
            yield* recorded(input, 'triage_rule.deleted', { type: 'triage_rule', id: rule.id })
          })
        )
      })
    })
  })
)
