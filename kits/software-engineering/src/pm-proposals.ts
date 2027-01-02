import {
  type ActionSubjectType,
  proposalComments,
  type ProposalCommentEntry,
  proposeMission,
  replyToProposal,
  reviseMissionProposal,
  proposalGrounds,
  type ProposalGrounds,
  recordProposalRound,
  type VisionRecordKind,
  withdrawMissionProposal,
  withProposalWriting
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

export const ProposalReplyOutput = Schema.Struct({
  words: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4000)).annotate({
    description: 'Your reply to the person in the Proposal conversation.'
  }),
  revise: Schema.optionalKey(Schema.Struct(ProposedFields)).annotate({
    description: 'Revised Mission fields when your reply changes the Proposal.'
  })
})

export type ProposalReplyOutput = typeof ProposalReplyOutput.Type

export const proposalCouldNotAnswerWords = 'The PM could not answer this reply.'

/**
 * The most characters each part that grows with the Vision takes. With the fixed text they stay under 60,000: a tenth of
 * a 200,000-token context, at 3 characters a token.
 */
const shares = {
  description: 8_000,
  measures: 10_000,
  missions: 12_000,
  proposals: 12_000,
  teams: 4_000
} as const satisfies Partial<Record<VisionRecordKind, number>>

/** The most characters that name the Proposals its share leaves out. */
const unshownProposals = 4_000

const lineCharacters = 2_000

/** What the PM's Step reads with `vision_record`, by its `read`. */
const readable: Record<VisionRecordKind, (since: string) => string> = {
  runs: since => `its Runs and Builds ${since}, with their failures and spend`,
  bug_tasks: () => 'open Bug Tasks',
  firewatch_runs: since => `Firewatch Runs ${since}`,
  releases: since => `Releases ${since}`,
  unplanned_tasks: () => 'open Tasks in no Mission',
  inbox: () => "your Delivery Owner's open Inbox items",
  description: () => "the Vision's whole description",
  measures: () => 'its measures',
  missions: () => 'its Missions',
  proposals: () => 'its open mission Proposals',
  teams: () => 'the Teams you can name'
}

/** The text within `characters`, a cut one ending in `note` and never in half a character, which Postgres refuses in JSON. */
const clip = (text: string, characters: number, note = '…') =>
  text.length <= characters ? text : `${text.slice(0, characters - note.length).replace(/[\uD800-\uDBFF]$/, '')}${note}`

const more = (left: number, read: keyof typeof shares) => `${left} more: read them with vision_record, read ${read}.`

type Listed = { readonly id: string; readonly text: string }

const listOf = (read: keyof typeof shares, items: readonly Listed[], share: number = shares[read]) => {
  const lines = items.map(({ id, text }) =>
    clip(`- ${text}`, lineCharacters, `… [cut: read it whole with vision_record, read ${read}, id ${id}]`)
  )

  let characters = 0

  const past = lines.findIndex(line => {
    characters += line.length + 1

    return characters > share
  })

  const fit = past === -1 ? lines.length : past

  return [...lines.slice(0, fit), ...(fit === lines.length ? [] : [more(lines.length - fit, read)])].join('\n')
}

const jsonOf = (proposals: ProposalGrounds['proposals']) => {
  // Its own first: those it must revise rather than propose again.
  const ordered = proposals.toSorted((a, b) => Number(b.ours) - Number(a.ours))
  const shown: string[] = []
  const unshown: Listed[] = []
  let characters = 0

  for (const proposal of ordered) {
    const entry = JSON.stringify(proposal, null, 2)

    if (characters + entry.length + 2 > shares.proposals) {
      const { proposalId: id, ours, mission } = proposal

      unshown.push({ id, text: `${mission.name} (${id}), ${ours ? 'ours' : 'not ours'}` })
      continue
    }

    characters += entry.length + 2
    shown.push(entry)
  }

  return [
    ...(shown.length === 0 ? [] : ['```json', `[${shown.join(',\n')}]`, '```']),
    ...(unshown.length === 0
      ? []
      : [
          'Not shown here: read one whole with vision_record, read proposals, by its id.',
          listOf('proposals', unshown, unshownProposals)
        ])
  ].join('\n')
}

type Measure = ProposalGrounds['measures'][number]

const noValue: Record<NonNullable<Measure['noValue']>, string> = {
  unrecorded: 'none, as people record this measure and nobody has yet',
  no_change: 'none yet, as no change it counts has happened; it is not broken',
  awaiting_schedule: 'none yet, as its recording Schedule has not fired; it is not broken',
  overdue: 'none, though a change it counts has happened, so Kitman should have recorded one',
  hidden: 'none you may see, as they come from work not every reader of the Vision may see'
}

const valuesOf = (measure: Measure) => {
  if (measure.values.length > 0) return measure.values.map(value => `${value.value} at ${value.at}`).join(', ')

  if (measure.overdueReason !== undefined) return `none, and it is overdue: ${measure.overdueReason}`

  return measure.noValue === undefined ? 'none' : noValue[measure.noValue]
}

const measureLine = (measure: Measure) => ({
  id: measure.id,
  text: `${measure.name} (${measure.id}): target ${measure.target} ${measure.unit}, ${measure.direction === 'up' ? 'higher' : 'lower'} is better${measure.baseline === undefined ? '' : `, baseline ${measure.baseline}`}; newest values ${valuesOf(measure)}${measure.counts === undefined ? '' : `${measure.overdueReason === undefined ? '.' : ''} It counts: ${measure.counts}`}`
})

const descriptionOf = ({ description, descriptionCut }: ProposalGrounds['vision']) => {
  if (description === undefined) return 'It has no description.'

  const shown = clip(description, shares.description)

  return shown === description && descriptionCut === undefined
    ? description
    : `${shown}\n\nThis is only its start: read the whole with vision_record, read description.`
}

const totalsOf = (record: NonNullable<ProposalGrounds['record']>, since: string) => {
  const { outcomes, spend } = record.runs

  return [
    `Runs and Builds ${since}: ${outcomes.succeeded} succeeded, ${outcomes.partial} partial, ${outcomes.failed} failed, ${outcomes.stopped} stopped, ${outcomes.running} running.`,
    `They spent ${spend.unreportedAttempts === 0 ? '' : 'at least '}${spend.tokens.input} input, ${spend.tokens.cached} cached and ${spend.tokens.output} output tokens.`,
    `Firewatch Runs ${since}: ${record.firewatchRuns}. Releases ${since}: ${record.releases}.`,
    `Open now: ${record.bugTasks} Bug Tasks, ${record.unplannedTasks} Tasks in no Mission.`
  ].join('\n')
}

/**
 * The shape Step's prompt: the Vision, its measures and Proposals, and what else to read of Kitman's own data. However
 * much the Vision holds, each part keeps to its share and says how to read what it leaves out.
 */
export const proposalPrompt = (grounds: ProposalGrounds, reason: string) => {
  const { vision } = grounds
  const since = grounds.since === undefined ? 'so far' : `since ${grounds.since}`

  return [
    `Shape the Vision ${vision.name} (${vision.id}): propose, ranked, the Missions you judge serve its measures. You shape now because ${reason}.`,
    ...(vision.activeSince === undefined
      ? []
      : [`The Vision became active at ${vision.activeSince}. What is below was read at ${grounds.at}.`]),
    '## Description',
    descriptionOf(vision),
    '## Measures',
    grounds.measures.length === 0 ? 'It has no measures.' : listOf('measures', grounds.measures.map(measureLine)),
    '## Missions',
    grounds.missions.length === 0
      ? 'It has no Missions.'
      : listOf(
          'missions',
          grounds.missions.map(({ id, name, status, promise }) => ({
            id,
            text: `${name} (${id}), ${status}${promise === undefined ? '' : `: ${promise}`}`
          }))
        ),
    '## Open mission Proposals',
    grounds.proposals.length === 0 ? 'None.' : jsonOf(grounds.proposals),
    '## Teams',
    grounds.teams.length === 0
      ? 'No Team you can name.'
      : `Name one of these as teamId:\n${listOf(
          'teams',
          grounds.teams.map(({ id, name }) => ({ id, text: `${name} (${id})` }))
        )}`,
    ...(grounds.record === undefined ? [] : ['## Record', totalsOf(grounds.record, since)]),
    '## Read',
    [
      "Read the rest from Kitman's own data with the Kitman MCP's vision_record tool, which only reads. Its `read` is one of:",
      ...Object.entries(readable).map(([read, what]) => `- ${read}: ${what(since)}`),
      'It answers a page at a time, newest first: pass its next as cursor for more, an id for one item whole, and since, outcome or loop for fewer Runs.'
    ].join('\n'),
    '## Answer',
    [
      'Follow the standing orders in your brief.',
      'Give as many entries as you judge serve its measures, ranked from 1, and none when nothing would. A fixed number is never the aim.',
      "Each New or Revise entry's rationale names the measures it serves, by name, and lists their ids in measureIds.",
      'Revise an open Proposal that is ours, by its proposalId, rather than proposing it again; Withdraw one of ours you no longer rank, with why. Leave every Proposal that is not ours alone.'
    ].join('\n')
  ].join('\n\n')
}

const missionOf = (entry: Omit<typeof NewMission.Type, '_tag'>) => ({
  name: entry.name,
  promise: entry.promise,
  scope: entry.scope,
  rationale: entry.rationale,
  measureIds: entry.measureIds,
  rank: entry.rank,
  teamId: entry.teamId
})

/**
 * The proposal reply Step's prompt: the Proposal's current revision, its comments, the Vision's measures and
 * `proposalGrounds`.
 */
export const proposalReplyPrompt = (
  grounds: ProposalGrounds,
  current: ProposalGrounds['proposals'][number],
  comments: readonly ProposalCommentEntry[]
) => {
  const { vision } = grounds
  const since = grounds.since === undefined ? 'so far' : `since ${grounds.since}`

  return [
    `Answer a person's reply on mission Proposal ${current.proposalId} (revision ${current.revision}) for Vision ${vision.name} (${vision.id}).`,
    '## Current revision',
    '```json',
    JSON.stringify(current, null, 2),
    '```',
    '## Comments',
    comments.length === 0
      ? 'None.'
      : comments.map(comment => `- ${comment.author === 'person' ? 'Person' : 'PM'}: ${comment.words}`).join('\n'),
    '## Description',
    descriptionOf(vision),
    '## Measures',
    grounds.measures.length === 0 ? 'It has no measures.' : listOf('measures', grounds.measures.map(measureLine)),
    '## Missions',
    grounds.missions.length === 0
      ? 'It has no Missions.'
      : listOf(
          'missions',
          grounds.missions.map(({ id, name, status, promise }) => ({
            id,
            text: `${name} (${id}), ${status}${promise === undefined ? '' : `: ${promise}`}`
          }))
        ),
    '## Open mission Proposals',
    grounds.proposals.length === 0 ? 'None.' : jsonOf(grounds.proposals),
    '## Teams',
    grounds.teams.length === 0
      ? 'No Team you can name.'
      : `Name one of these as teamId:\n${listOf(
          'teams',
          grounds.teams.map(({ id, name }) => ({ id, text: `${name} (${id})` }))
        )}`,
    ...(grounds.record === undefined ? [] : ['## Record', totalsOf(grounds.record, since)]),
    '## Answer',
    [
      'Reply directly to the latest comment in `words`.',
      'If your reply changes the Proposal, set `revise` to the complete revised Mission fields (`name`, `promise`, `scope`, `rationale`, `measureIds`, `rank`, `teamId`).'
    ].join('\n')
  ].join('\n\n')
}

const notOwnOrClosed: ReadonlySet<string> = new Set(['NotYourProposal', 'proposal_not_open'])

/**
 * Answers one `proposal.replied` Event for a mission Proposal this PM Run authored: reads its comments and grounds,
 * runs `proposal_reply:<proposalId>:<replyNumber>` while recording `decision.asker_writing` for the Proposal's ref,
 * applies any `revise` via `reviseMissionProposal`, and posts `words` (or a fallback message when the Step fails) with
 * `replyToProposal`. A failure never fails the PM Run.
 */
export const answerProposalReply = (visionId: string, proposalId: string, replyNumber: number, at?: string) =>
  Effect.gen(function* () {
    const proposal = { type: 'proposal', id: proposalId } as const
    const key = `${proposalId}:${replyNumber}`
    const replyStep = `proposal_reply:${key}`

    const journal = (
      name: string,
      fact: PmFact,
      { why, kind = fact.kind }: { readonly why?: string; readonly kind?: string } = {}
    ) =>
      action(name, {
        v: 1,
        kind,
        subject: proposal,
        fact,
        ...(why === undefined ? undefined : { reason: why }),
        ...(at === undefined ? undefined : { at })
      })

    const postFallback = () =>
      replyToProposal(`reply_to_proposal:${key}`, proposalId, proposalCouldNotAnswerWords).pipe(
        Effect.catchTag('StepFailed', () => Effect.void)
      )

    const commentsRead = yield* proposalComments(`proposal_comments:${key}`, proposalId).pipe(
      Effect.catchTag('StepFailed', failed => Effect.succeed(failed))
    )

    if (!('comments' in commentsRead)) {
      if (commentsRead.code !== undefined && notOwnOrClosed.has(commentsRead.code)) return

      yield* postFallback()

      return
    }

    const grounds = yield* proposalGrounds(`proposal_reply_context:${key}`, visionId).pipe(
      Effect.asSome,
      Effect.catchTag('StepFailed', () => Effect.succeedNone)
    )

    if (Option.isNone(grounds)) {
      yield* postFallback()

      return
    }

    const read = grounds.value

    if (read.vision.status !== 'active') return

    const current = read.proposals.find(open => open.proposalId === proposalId)

    if (current === undefined) return

    const answered = yield* withProposalWriting(
      replyStep,
      proposalId,
      pm(replyStep, {
        prompt: proposalReplyPrompt(read, current, commentsRead.comments),
        output: ProposalReplyOutput
      })
    ).pipe(
      Effect.asSome,
      Effect.catchTags({
        StepFailed: () => Effect.succeedNone,
        OutputInvalid: () => Effect.succeedNone
      })
    )

    if (Option.isNone(answered)) {
      yield* postFallback()

      return
    }

    const { words, revise } = answered.value

    if (revise !== undefined) {
      const reviseStep = `revise:${proposalId}:reply:${replyNumber}`

      yield* reviseMissionProposal(reviseStep, visionId, proposalId, missionOf(revise)).pipe(
        Effect.andThen(
          journal(
            `revised:${proposalId}:reply:${replyNumber}`,
            { kind: 'revised', proposalId, name: revise.name, rank: revise.rank },
            { why: revise.rationale }
          )
        ),
        Effect.catchTag('StepFailed', failed =>
          journal(`refused:${reviseStep}`, {
            kind: 'refused',
            visionId,
            proposalId,
            cause: { kind: 'refused', detail: failed.reason }
          })
        )
      )
    }

    yield* replyToProposal(`reply_to_proposal:${key}`, proposalId, words).pipe(
      Effect.catchTag('StepFailed', failed =>
        journal(`refused:reply_to_proposal:${key}`, {
          kind: 'refused',
          visionId,
          proposalId,
          cause: { kind: 'refused', detail: failed.reason }
        })
      )
    )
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

    const journalFailure = (detail: string) =>
      Effect.as(
        journal(
          `shape_failed:${key}`,
          vision,
          { kind: 'proposals_failed', visionId, cause: { kind: 'step-failed', detail } },
          { kind: 'shape_failed' }
        ),
        Option.none()
      )

    const grounds = yield* proposalGrounds(`shape_context:${key}`, visionId).pipe(
      Effect.asSome,
      Effect.catchTag('StepFailed', failed => journalFailure(failed.reason))
    )

    if (Option.isNone(grounds)) return

    const read = grounds.value

    if (read.vision.status !== 'active') return

    if (read.measures.length === 0) {
      yield* journal(
        `shape_skipped:${key}`,
        vision,
        { kind: 'proposals_skipped', visionId, cause: { kind: 'no-measures' } },
        { kind: 'shape_skipped' }
      )

      return
    }

    const proposal = (id: string) => ({ type: 'proposal', id }) as const

    const ranked = yield* pm(`shape:${key}`, { prompt: proposalPrompt(read, reason), output: RankedMissions }).pipe(
      Effect.asSome,
      Effect.catchTags({
        StepFailed: failed => journalFailure(failed.reason),
        OutputInvalid: invalid => journalFailure(invalid.message)
      })
    )

    if (Option.isNone(ranked)) return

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
  })
