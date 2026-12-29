import {
  type ActionSubjectType,
  proposeMission,
  reviseMissionProposal,
  proposalGrounds,
  type ProposalGrounds,
  recordProposalRound,
  withdrawMissionProposal
} from '@kitman-sh/sdk/loop'
import type { PmCause, PmFact } from '@kitman/core'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { pm } from './agents'
import { action } from './pm-action'

const ProposedFields = {
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
  promise: Schema.String.annotate({ description: 'One sentence that says what is true once the Mission is done.' }),
  scope: Schema.Struct({ in: Schema.Array(Schema.String), out: Schema.Array(Schema.String) }),
  rationale: Schema.String.annotate({ description: 'Why it ranks where it does, naming the measures it serves.' }),
  measureIds: Schema.NonEmptyArray(Schema.String).annotate({
    description: "The ids of the Vision's measures it serves."
  }),
  rank: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({ description: '1 is first.' }),
  teamId: Schema.String.annotate({ description: 'The Team whose Plan would plan it.' })
}

export const NewMission = Schema.TaggedStruct('New', ProposedFields)

export const ReviseMission = Schema.TaggedStruct('Revise', {
  proposalId: Schema.String.annotate({ description: 'An open mission Proposal this PM filed.' }),
  ...ProposedFields
})

export const WithdrawMission = Schema.TaggedStruct('Withdraw', {
  proposalId: Schema.String.annotate({ description: 'An open mission Proposal this PM filed and no longer ranks.' }),
  reason: Schema.String.check(Schema.isMinLength(1))
})

export const RankedMissions = Schema.Struct({
  entries: Schema.Array(Schema.Union([NewMission, ReviseMission, WithdrawMission])).annotate({
    description: 'As many Missions as serve the measures, ranked; none when nothing would.'
  })
})

export type RankedMissions = typeof RankedMissions.Type

const json = (proposals: ProposalGrounds['proposals']) =>
  ['```json', JSON.stringify(proposals, null, 2), '```'].join('\n')

/** The shape Step's prompt: the Vision's measures and Proposals, and what else to read of Kitman's own data. */
export const proposalPrompt = (grounds: ProposalGrounds, reason: string) =>
  [
    `Shape the Vision ${grounds.vision.name} (${grounds.vision.id}): propose, ranked, the Missions you judge serve its measures. You shape now because ${reason}.`,
    '## Measures',
    grounds.measures.length === 0
      ? 'It has no measures.'
      : grounds.measures
          .map(
            measure =>
              `- ${measure.name} (${measure.id}): target ${measure.target} ${measure.unit}, ${measure.direction === 'up' ? 'higher' : 'lower'} is better${measure.baseline === undefined ? '' : `, baseline ${measure.baseline}`}; newest values ${measure.values.length === 0 ? 'none' : measure.values.map(value => `${value.value} at ${value.at}`).join(', ')}`
          )
          .join('\n'),
    '## Missions',
    grounds.missions.length === 0
      ? 'It has no Missions.'
      : grounds.missions
          .map(
            mission =>
              `- ${mission.name} (${mission.id}), ${mission.status}${mission.promise === undefined ? '' : `: ${mission.promise}`}`
          )
          .join('\n'),
    '## Open mission Proposals',
    grounds.proposals.length === 0 ? 'None.' : json(grounds.proposals),
    '## Teams',
    grounds.teams.length === 0
      ? 'No Team you can name.'
      : ['Name one of these as teamId:', ...grounds.teams.map(team => `- ${team.name} (${team.id})`)].join('\n'),
    '## Read',
    [
      "Read the rest from Kitman's own data with the Kitman MCP:",
      `- its Runs and Builds ${grounds.since === undefined ? 'so far' : `since ${grounds.since}`}, with their failures and spend;`,
      '- open Bug Tasks and Firewatch Runs, and Releases;',
      '- Tasks in no Mission;',
      "- the Vision owner's open Inbox items."
    ].join('\n'),
    '## Answer',
    [
      'Follow the standing orders in your brief.',
      'Give as many entries as you judge serve its measures, ranked from 1, and none when nothing would. A fixed number is never the aim.',
      "Each New or Revise entry's rationale names the measures it serves, by name, and lists their ids in measureIds.",
      'Revise an open Proposal that is ours, by its proposalId, rather than proposing it again; Withdraw one of ours you no longer rank, with why. Leave every Proposal that is not ours alone.'
    ].join('\n')
  ].join('\n\n')

const missionOf = (entry: typeof NewMission.Type | typeof ReviseMission.Type) => ({
  name: entry.name,
  promise: entry.promise,
  scope: entry.scope,
  rationale: entry.rationale,
  measureIds: entry.measureIds,
  rank: entry.rank,
  teamId: entry.teamId
})

/**
 * One shape of the Vision, journaled under `key`: it reads what to shape from and, while the Vision is active and has
 * measures, asks the PM, files each New entry, revising an open Proposal of ours with the same name instead, revises each
 * Revise entry and withdraws each Withdraw, then records the shape. A Vision without measures is journaled as
 * shape_skipped and a shape with no entries as proposed_nothing. A shape that fails, and an entry Kitman refuses, are
 * journaled and leave the PM driving; a failed shape records nothing, so the next one reads since the last that finished.
 */
export const proposeMissions = (visionId: string, key: string, reason: string, at?: string) =>
  Effect.gen(function* () {
    const read = yield* proposalGrounds(`shape_context:${key}`, visionId)

    if (read.vision.status !== 'active') return read

    /** `why` is what the pm agent said for it. */
    const journal = (
      name: string,
      subject: { type: ActionSubjectType; id: string },
      fact: PmFact,
      { why, kind = fact.kind }: { readonly why?: string; readonly kind?: string } = {}
    ) =>
      action(name, {
        v: 1,
        kind,
        subject,
        fact,
        ...(why === undefined ? undefined : { reason: why }),
        ...(at === undefined ? undefined : { at })
      })

    const vision = { type: 'vision', id: visionId } as const

    if (read.measures.length === 0) {
      yield* journal(
        `shape_skipped:${key}`,
        vision,
        { kind: 'proposals_skipped', visionId, cause: { kind: 'no-measures' } },
        { kind: 'shape_skipped' }
      )

      return read
    }

    const proposal = (id: string) => ({ type: 'proposal', id }) as const

    const recordFailure = (detail: string) =>
      journal(
        `shape_failed:${key}`,
        vision,
        { kind: 'proposals_failed', visionId, cause: { kind: 'step-failed', detail } },
        { kind: 'shape_failed' }
      )

    const ranked = yield* pm(`shape:${key}`, { prompt: proposalPrompt(read, reason), output: RankedMissions }).pipe(
      Effect.asSome,
      Effect.catchTags({
        StepFailed: failed => Effect.as(recordFailure(failed.reason), Option.none()),
        OutputInvalid: invalid => Effect.as(recordFailure(invalid.message), Option.none())
      })
    )

    if (Option.isNone(ranked)) return read

    if (ranked.value.entries.length === 0)
      yield* journal(`proposed_nothing:${key}`, vision, { kind: 'proposed_nothing', visionId })

    const ours = new Map(read.proposals.filter(open => open.ours).map(open => [open.mission.name, open.proposalId]))

    /** What each entry acts on: its Proposal, or the name of a New one; a second entry for the same one is dropped. */
    const handled = new Set<string>()

    const refused = (name: string, failed: { readonly reason: string }, proposalId?: string) => {
      const cause: PmCause = { kind: 'refused', detail: failed.reason }

      return journal(`refused:${name}`, proposalId === undefined ? vision : proposal(proposalId), {
        kind: 'refused',
        visionId,
        ...(proposalId === undefined ? undefined : { proposalId }),
        cause
      })
    }

    for (const entry of ranked.value.entries.toSorted(
      (a, b) => ('rank' in a ? a.rank : 0) - ('rank' in b ? b.rank : 0)
    )) {
      const proposalId = entry._tag === 'New' ? ours.get(entry.name) : entry.proposalId
      const target = proposalId ?? `name:${entry._tag === 'Withdraw' ? '' : entry.name}`

      if (handled.has(target)) continue

      handled.add(target)

      if (entry._tag === 'Withdraw') {
        const name = `withdraw:${key}:${entry.proposalId}`

        yield* withdrawMissionProposal(name, visionId, entry.proposalId, entry.reason).pipe(
          Effect.andThen(
            journal(
              `withdrawn:${key}:${entry.proposalId}`,
              proposal(entry.proposalId),
              { kind: 'withdrawn', proposalId: entry.proposalId },
              { why: entry.reason }
            )
          ),
          Effect.catchTag('StepFailed', failed => refused(name, failed, entry.proposalId))
        )

        continue
      }

      const { name: missionName, rank, rationale } = entry

      if (proposalId !== undefined) {
        const name = `revise:${key}:${proposalId}`

        yield* reviseMissionProposal(name, visionId, proposalId, missionOf(entry)).pipe(
          Effect.andThen(() => {
            ours.set(entry.name, proposalId)
            handled.add(`name:${entry.name}`)

            return journal(
              `revised:${key}:${proposalId}`,
              proposal(proposalId),
              { kind: 'revised', proposalId, name: missionName, rank },
              { why: rationale }
            )
          }),
          Effect.catchTag('StepFailed', failed => refused(name, failed, proposalId))
        )

        continue
      }

      const name = `propose:${key}:${entry.rank}:${entry.name}`

      yield* proposeMission(name, visionId, missionOf(entry)).pipe(
        Effect.andThen(filed => {
          const kind = filed.revised ? 'revised' : 'proposed'

          ours.set(entry.name, filed.proposalId)
          handled.add(filed.proposalId)

          return journal(
            `${kind}:${key}:${rank}:${missionName}`,
            proposal(filed.proposalId),
            { kind, proposalId: filed.proposalId, name: missionName, rank },
            { why: rationale }
          )
        }),
        Effect.catchTag('StepFailed', failed => refused(name, failed))
      )
    }

    yield* recordProposalRound(`shaped:${key}`, visionId, read.at).pipe(
      Effect.catchTag('StepFailed', failed => refused(`shaped:${key}`, failed))
    )

    return read
  })
